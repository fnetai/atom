// #297 (Part 6a): `GET /api/v1/me/shares` — session-only, read-only list of atoms in the caller's
// own directory shared with someone else (other than the caller and the built-in administrators).
// Inspects at most 10,000 atoms in the caller's directory (`SHARES_SCAN_LIMIT`, counting the
// directory itself + descendants via bounded `scanPlacesAs`), reporting `truncated: true` if
// stopped at that bound. Every named atom requires live `atom.get` + `atom.share` (W3, W14, W16),
// and non-builtin principal/role names are resolved via metadata-only batched `places` + `canMany`
// (never loading `doc`/`config` blobs and never exceeding `getMany`'s 1,000-ID cap).

import type { Id } from "../../../contract/model";
import { sortByName } from "../../shared/sort-key";
import { out } from "../atoms";
import { directoryOf } from "../directory";
import { ListingGate, listingGateParams, withListingGate } from "../list-gate";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { administratorsGroup } from "../store/users";
import { withSession } from "./shared";

const FALLBACK_LIST_GATE = new ListingGate();

export const SHARES_SCAN_LIMIT = 10_000;
export const SHARES_RESPONSE_LIMIT = 200;

export interface ShareRecipient {
  kind: "user" | "group";
  name: string | null;
  builtin?: "authenticated" | "unauthenticated";
  role: string;
}

export interface SharedAtomSummary {
  id: Id;
  name: string;
  type: string;
  is_directory: boolean;
  with: ShareRecipient[];
}

interface PlaceMeta {
  id: Id;
  name: string;
  type: string;
  path: Id[];
}

/** #297 (Part 6a): session-only list of atoms the caller shares inside their own directory. */
export const listMyShares = (gate: Gate, listGate?: ListingGate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, false);
  return withListingGate(
    listGate ?? FALLBACK_LIST_GATE,
    listingGateParams(asker),
    req.signal,
    () => kernel.reading(async tx => {
    const dir = await directoryOf(tx, asker.user);
    if (dir === null) {
      return answer({ shares: [], total: 0, truncated: false, limit: SHARES_SCAN_LIMIT });
    }

    // Bounded scan of the caller's directory + up to 9,999 descendants (10,000 atoms inspected total).
    const maxDescendants = SHARES_SCAN_LIMIT - 1;
    const scan = await tx.scanPlacesAs(asker.user, dir.id, {
      permission: "atom.list",
      order: "path",
      limit: maxDescendants,
      maxVisited: maxDescendants,
    });
    const truncated = scan.truncated;

    const placeById = new Map<Id, PlaceMeta>();
    placeById.set(dir.id, { id: dir.id, name: dir.name, type: dir.type, path: dir.path });
    const inspectedIds: Id[] = [dir.id];
    for (const p of scan.places) {
      placeById.set(p.id, { id: p.id, name: p.name, type: p.type, path: p.path.split("/") });
      inspectedIds.push(p.id);
    }

    const [grants, adminsId, authPlace, unauthPlace, viewerPlace, editorPlace, ownerPlace, hidden] = await Promise.all([
      tx.binGrantSnapshot(inspectedIds),
      administratorsGroup(tx),
      tx.placeByUrn("group/authenticated"),
      tx.placeByUrn("group/unauthenticated"),
      tx.placeByUrn("role/viewer"),
      tx.placeByUrn("role/editor"),
      tx.placeByUrn("role/owner"),
      out(tx),
    ]);

    const authId = authPlace?.id ?? null;
    const unauthId = unauthPlace?.id ?? null;
    const builtinRoleNames = new Map<Id, string>();
    if (viewerPlace !== null) builtinRoleNames.set(viewerPlace.id, "viewer");
    if (editorPlace !== null) builtinRoleNames.set(editorPlace.id, "editor");
    if (ownerPlace !== null) builtinRoleNames.set(ownerPlace.id, "owner");

    const grantsByAtom = new Map<Id, typeof grants>();
    const extraIds = new Set<Id>();

    for (const g of grants) {
      if (g.kind !== "user" && g.kind !== "group") continue;
      if (g.kind === "user" && g.principalId === asker.user) continue;
      if (g.kind === "group" && adminsId !== null && g.principalId === adminsId) continue;
      let list = grantsByAtom.get(g.atomId);
      if (list === undefined) {
        list = [];
        grantsByAtom.set(g.atomId, list);
      }
      list.push(g);
      if (g.principalId !== authId && g.principalId !== unauthId) {
        extraIds.add(g.principalId);
      }
      if (g.roleId !== "" && !builtinRoleNames.has(g.roleId)) {
        extraIds.add(g.roleId);
      }
    }

    if (grantsByAtom.size === 0) {
      return answer({ shares: [], total: 0, truncated, limit: SHARES_SCAN_LIMIT });
    }

    const candidateAtomIds = [...grantsByAtom.keys()];
    const extraIdList = [...extraIds];
    const [atomPerms, extraPlaces, extraPerms] = await Promise.all([
      tx.canMany(asker.user, ["atom.get", "atom.share"], candidateAtomIds),
      extraIdList.length > 0 ? tx.places(extraIdList) : Promise.resolve(new Map()),
      extraIdList.length > 0 ? tx.canMany(asker.user, ["atom.get"], extraIdList) : Promise.resolve(new Map()),
    ]);

    const extraReachable = new Map<Id, string | null>();
    const resolveReadableName = async (id: Id): Promise<string | null> => {
      if (extraReachable.has(id)) return extraReachable.get(id)!;
      const p = extraPlaces.get(id) ?? null;
      if (p === null) {
        extraReachable.set(id, null);
        return null;
      }
      const held = extraPerms.get(id);
      if (!held || !held.has("atom.get")) {
        extraReachable.set(id, null);
        return null;
      }
      const meta: PlaceMeta = { id: p.id, name: p.name, type: p.type, path: p.path.split("/") };
      if (await hidden.ofReach(meta)) {
        extraReachable.set(id, null);
        return null;
      }
      extraReachable.set(id, p.name);
      return p.name;
    };

    const shares: SharedAtomSummary[] = [];
    for (const atomId of candidateAtomIds) {
      const meta = placeById.get(atomId) ?? null;
      if (meta === null) continue;
      // W3, W14, W16: only name atoms the caller may currently read and share (and never under secret folders).
      const held = atomPerms.get(atomId);
      if (!held || !held.has("atom.get") || !held.has("atom.share")) continue;
      if (await hidden.ofReach(meta)) continue;

      const rows = grantsByAtom.get(atomId)!;
      const recipients: ShareRecipient[] = [];
      for (const g of rows) {
        if (g.kind !== "user" && g.kind !== "group") continue;
        let principalName: string | null = null;
        let builtin: "authenticated" | "unauthenticated" | undefined;
        if (authId !== null && g.principalId === authId) {
          builtin = "authenticated";
        } else if (unauthId !== null && g.principalId === unauthId) {
          builtin = "unauthenticated";
        } else {
          principalName = await resolveReadableName(g.principalId);
        }

        let role = "custom";
        if (g.roleId !== "") {
          const builtinRole = builtinRoleNames.get(g.roleId);
          if (builtinRole !== undefined) {
            role = builtinRole;
          } else {
            const roleName = await resolveReadableName(g.roleId);
            if (roleName !== null) role = roleName;
          }
        }

        recipients.push({
          kind: g.kind,
          name: principalName,
          ...(builtin !== undefined ? { builtin } : {}),
          role,
        });
      }
      if (recipients.length === 0) continue;
      shares.push({
        id: meta.id,
        name: meta.name,
        type: meta.type,
        is_directory: meta.id === dir.id,
        with: recipients,
      });
    }

    sortByName(shares, s => s.name, s => s.id, {
      before: (a, b) => (a.is_directory === b.is_directory ? 0 : a.is_directory ? -1 : 1),
    });

    const total = shares.length;
    const page = total > SHARES_RESPONSE_LIMIT ? shares.slice(0, SHARES_RESPONSE_LIMIT) : shares;
    return answer({ shares: page, total, truncated, limit: SHARES_SCAN_LIMIT });
  }),
  );
};
