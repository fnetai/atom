// #297 (Part 6a): `GET /api/v1/me/shares` — session-only, read-only list of atoms in the caller's
// own directory shared with someone else (other than the caller and the built-in administrators).
// Scans at most 10,000 grant-listed atoms under the caller's directory (`SHARES_SCAN_LIMIT`),
// reporting `truncated: true` if stopped at that bound. Every named atom requires live `atom.get`
// + `atom.share` (W3, W14, W16), and non-builtin principal names are returned only where readable.

import type { Id } from "../../../contract/model";
import { may } from "../asker";
import { readable } from "../atoms";
import { directoryOf } from "../directory";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { adminGroupId } from "../store/users";
import { withSession } from "./shared";

export const SHARES_SCAN_LIMIT = 10_000;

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

const BUILTIN_ROLE_NAMES: Record<string, string> = {
  "role/viewer": "viewer",
  "role/editor": "editor",
  "role/owner": "owner",
};

/** #297 (Part 6a): session-only list of atoms the caller shares inside their own directory. */
export const listMyShares = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, false);
  return kernel.reading(async tx => {
    const dir = await directoryOf(tx, asker.user);
    if (dir === null) {
      return answer({ shares: [], truncated: false, limit: SHARES_SCAN_LIMIT });
    }

    const listed = await tx.listedBelow(dir.id, SHARES_SCAN_LIMIT);
    const truncated = listed.length >= SHARES_SCAN_LIMIT;
    const bounded = listed;
    if (bounded.length === 0) {
      return answer({ shares: [], truncated, limit: SHARES_SCAN_LIMIT });
    }

    const [grants, adminsId] = await Promise.all([tx.binGrantSnapshot(bounded), adminGroupId(tx)]);
    const grantsByAtom = new Map<Id, typeof grants>();
    const principalIds = new Set<Id>();
    const roleIds = new Set<Id>();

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
      principalIds.add(g.principalId);
      if (g.roleId !== "") roleIds.add(g.roleId);
    }

    if (grantsByAtom.size === 0) {
      return answer({ shares: [], truncated, limit: SHARES_SCAN_LIMIT });
    }

    const candidateAtomIds = [...grantsByAtom.keys()];
    const [candidateAtoms, extraAtoms] = await Promise.all([
      tx.getMany(candidateAtomIds),
      tx.getMany([...principalIds, ...roleIds]),
    ]);
    const atomById = new Map(candidateAtoms.map(a => [a.id, a]));
    const extraById = new Map(extraAtoms.map(a => [a.id, a]));

    const principalCache = new Map<Id, { name: string | null; builtin?: "authenticated" | "unauthenticated" }>();
    const resolvePrincipal = async (id: Id): Promise<{ name: string | null; builtin?: "authenticated" | "unauthenticated" }> => {
      const cached = principalCache.get(id);
      if (cached !== undefined) return cached;
      const atom = extraById.get(id) ?? null;
      if (atom === null) {
        const res = { name: null };
        principalCache.set(id, res);
        return res;
      }
      if (atom.urn === "group/authenticated") {
        const res = { name: null, builtin: "authenticated" as const };
        principalCache.set(id, res);
        return res;
      }
      if (atom.urn === "group/unauthenticated") {
        const res = { name: null, builtin: "unauthenticated" as const };
        principalCache.set(id, res);
        return res;
      }
      const seen = await readable(tx, asker, atom);
      const res = { name: seen !== null ? seen.name : null };
      principalCache.set(id, res);
      return res;
    };

    const roleCache = new Map<Id, string>();
    const resolveRole = async (id: Id): Promise<string> => {
      if (id === "") return "custom";
      const cached = roleCache.get(id);
      if (cached !== undefined) return cached;
      const atom = extraById.get(id) ?? null;
      let label = "custom";
      if (atom !== null) {
        if (atom.urn !== null && atom.urn in BUILTIN_ROLE_NAMES) {
          label = BUILTIN_ROLE_NAMES[atom.urn]!;
        } else {
          const seen = await readable(tx, asker, atom);
          if (seen !== null) label = seen.name;
        }
      }
      roleCache.set(id, label);
      return label;
    };

    const shares: SharedAtomSummary[] = [];
    for (const atomId of candidateAtomIds) {
      const raw = atomById.get(atomId) ?? null;
      if (raw === null) continue;
      // W3, W14, W16: only name atoms the caller may currently read and share.
      const seen = await readable(tx, asker, raw);
      if (seen === null) continue;
      if (!(await may(tx, asker, "atom.share", seen.id))) continue;

      const rows = grantsByAtom.get(atomId)!;
      const recipients: ShareRecipient[] = [];
      for (const g of rows) {
        if (g.kind !== "user" && g.kind !== "group") continue;
        const principal = await resolvePrincipal(g.principalId);
        const role = await resolveRole(g.roleId);
        recipients.push({
          kind: g.kind,
          name: principal.name,
          ...(principal.builtin !== undefined ? { builtin: principal.builtin } : {}),
          role,
        });
      }
      if (recipients.length === 0) continue;
      shares.push({
        id: seen.id,
        name: seen.name,
        type: seen.type,
        is_directory: seen.id === dir.id,
        with: recipients,
      });
    }

    shares.sort((a, b) => {
      if (a.is_directory !== b.is_directory) return a.is_directory ? -1 : 1;
      const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      return cmp !== 0 ? cmp : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    return answer({ shares, truncated, limit: SHARES_SCAN_LIMIT });
  });
};
