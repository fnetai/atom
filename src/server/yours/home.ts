// #297 (Part 6b): `GET /api/v1/me/home` — session-only (keys get 403), single read transaction,
// zero user-atom `doc` reads, answering Home in one request: Waiting for you (<= 3 + more),
// Carry on (<= 6, merged listOpened + listDraftMetas, draft wins), While you were away (<= 5
// groups of the caller's own agents' trail since start of previous day), What you can start
// (`can_create`, `has_agent`), and `first_day`. Every named atom is checked against live `atom.get`,
// live existence (excluding Bin and permanent deletes), and W14 secret-folder exclusions; omitted
// items are never counted or hinted.

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import { out } from "../atoms";
import { directoryOf } from "../directory";
import { listAsksInTx, type Asking } from "../runs/asks";
import { answer, type Handler } from "../serve";

export const HOME_WAITING_LIMIT = 3;
export const HOME_WAITING_BADGE_CAP = 50;
export const HOME_CARRY_ON_LIMIT = 6;
export const HOME_AWAY_LIMIT = 5;
const HOME_TRAIL_SCAN_LIMIT = 500;
const HOME_AWAY_GROUP_GAP_MS = 30 * 60_000;
const HOME_SINCE_MAX_AGE_MS = 50 * 3600_000;

export interface HomeCarryOnItem {
  id: Id;
  name: string;
  type: string;
  kind: "draft" | "opened";
  at: string;
}

export interface HomeAwayAtom {
  id: Id;
  name: string;
  type: string;
}

export interface HomeAwayGroup {
  agent: { id: Id; name: string };
  verb: "created" | "changed" | "moved";
  at: string;
  count: number;
  count_more?: boolean;
  sample: HomeAwayAtom[];
}

export interface HomeResponse {
  waiting: {
    asks: JsonObject[];
    more: boolean;
    count: number;
    count_more: boolean;
    error?: string;
  };
  carry_on: {
    items: HomeCarryOnItem[];
    more: boolean;
    error?: string;
  };
  away: {
    groups: HomeAwayGroup[];
    more: boolean;
    error?: string;
  };
  start: {
    can_create: boolean;
    has_agent: boolean;
  };
  first_day: boolean;
}

function defaultSinceMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 1);
}

function parseSinceMs(raw: string | null, nowMs: number): number {
  if (raw === null || raw === "") return defaultSinceMs(nowMs);
  if (!/^\d{1,15}$/.test(raw)) throw new AtomError("input.invalid", "since: epoch ms");
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new AtomError("input.invalid", "since: epoch ms");
  const minMs = nowMs - HOME_SINCE_MAX_AGE_MS;
  return Math.max(minMs, Math.min(nowMs, parsed));
}

/** #297 (Part 6b): session-only `GET /api/v1/me/home` (guest -> 401, key/token -> 403). */
export function getMyHome(at: Asking): Handler {
  return async req => {
    const asker = await at.askerOf(req);
    if (asker.how === "guest") throw new AtomError("session.unknown");
    if (asker.how !== "session" || asker.scope !== undefined || asker.agent !== undefined) {
      throw new AtomError("permission.denied", "session");
    }

    const nowMs = at.now();
    const rawSince = new URL(req.url).searchParams.get("since");
    const sinceMs = parseSinceMs(rawSince, nowMs);

    const body: HomeResponse = await at.kernel.reading(async tx => {
      const [secrets, ownDir, draftMetas, openedEntries, trailRes, agentsRoot] = await Promise.all([
        out(tx),
        directoryOf(tx, asker.user),
        tx.listDraftMetas(asker.user, 50),
        tx.listOpened(asker.user, 50),
        tx.listOwnerAgentTrailSince(asker.user, sinceMs, nowMs, HOME_TRAIL_SCAN_LIMIT),
        tx.placeByUrn("agents"),
      ]);

      // 1. Waiting for you: exact same rules, ordering, and W3/W14/RN10 checks as `GET /api/v1/me/asks?limit=3`,
      // plus true badge count up to 50 (`count`, `count_more`) without an extra request (SH4).
      const waitingRes = await listAsksInTx(tx, at, asker, {
        limit: HOME_WAITING_LIMIT,
        after: null,
        aboutFilter: null,
        secrets,
        ownDir: ownDir?.id ?? null,
        countLimit: HOME_WAITING_BADGE_CAP,
      });

      // 2. Merge `listDraftMetas` + `listOpened` by atomId (newest first; unsaved draft wins over opened).
      interface MergedCarry {
        atomId: Id;
        kind: "draft" | "opened";
        at: string;
        atMs: number;
      }
      const carryByAtom = new Map<Id, MergedCarry>();
      for (const d of draftMetas) {
        const prev = carryByAtom.get(d.atomId);
        if (prev === undefined || d.at > prev.atMs) {
          carryByAtom.set(d.atomId, {
            atomId: d.atomId,
            kind: "draft",
            at: new Date(d.at).toISOString(),
            atMs: d.at,
          });
        }
      }
      for (const o of openedEntries) {
        const prev = carryByAtom.get(o.atomId);
        if (prev === undefined) {
          carryByAtom.set(o.atomId, {
            atomId: o.atomId,
            kind: "opened",
            at: new Date(o.at).toISOString(),
            atMs: o.at,
          });
        } else if (prev.kind === "draft") {
          // Draft message always wins over "Opened ...", while keeping the newest timestamp for ordering.
          if (o.at > prev.atMs) {
            prev.atMs = o.at;
          }
        } else if (o.at > prev.atMs) {
          carryByAtom.set(o.atomId, {
            atomId: o.atomId,
            kind: "opened",
            at: new Date(o.at).toISOString(),
            atMs: o.at,
          });
        }
      }

      // 3. Collect all candidate atom IDs (from Carry on + Away trail) for one batched metadata+permission pass.
      const candidateAtomIds = new Set<Id>();
      for (const id of carryByAtom.keys()) candidateAtomIds.add(id);
      for (const e of trailRes.entries) {
        candidateAtomIds.add(e.atomId);
      }

      const atomIdList = [...candidateAtomIds];
      const ownerAgentsFolderPromise =
        agentsRoot !== null ? tx.childPlace(agentsRoot.id, asker.user) : Promise.resolve(null);

      const [placesMap, permsMap, canCreate, dirChildProbe, ownerAgentsFolder] = await Promise.all([
        atomIdList.length > 0 ? tx.places(atomIdList) : Promise.resolve(new Map()),
        atomIdList.length > 0 ? tx.canMany(asker.user, ["atom.get"], atomIdList) : Promise.resolve(new Map()),
        ownDir !== null ? tx.can(asker.user, "atom.create", ownDir.id) : Promise.resolve(false),
        ownDir !== null ? tx.placesOfChildren(ownDir.id, 1) : Promise.resolve([]),
        ownerAgentsFolderPromise,
      ]);

      // AG1 caps live agents per owner at 32; one bounded read resolves both `hasAgent` and all live agent names.
      const agentNames = new Map<Id, string>();
      const ownerAgents =
        ownerAgentsFolder !== null ? (await tx.children(ownerAgentsFolder.id, { limit: 64 })).atoms : [];
      for (const agentAtom of ownerAgents) {
        if (typeof agentAtom.doc.label === "string" && agentAtom.doc.label !== "") {
          agentNames.set(agentAtom.id, agentAtom.doc.label);
        }
      }

      const hasAgent = ownerAgents.length > 0;
      const dirEmpty = ownDir === null || dirChildProbe.length === 0;

      // Helper: live readable check (exists in live `atom` -> excludes permanent deletes & Bin, holds `atom.get`, outside W14 secret folders).
      const readableCache = new Map<Id, { id: Id; name: string; type: string } | null>();
      const resolveReadableAtom = async (id: Id): Promise<{ id: Id; name: string; type: string } | null> => {
        if (readableCache.has(id)) return readableCache.get(id)!;
        const place = placesMap.get(id);
        if (place === undefined) {
          readableCache.set(id, null);
          return null;
        }
        const held = permsMap.get(id);
        if (!held || !held.has("atom.get")) {
          readableCache.set(id, null);
          return null;
        }
        if (await secrets.ofReach({ id: place.id, path: place.path.split("/"), type: place.type, name: place.name })) {
          readableCache.set(id, null);
          return null;
        }
        const resolved = { id: place.id, name: place.name, type: place.type };
        readableCache.set(id, resolved);
        return resolved;
      };

      // Build Carry on list (newest first, <= 6, omitting unreadable/deleted/Bin/secret atoms silently).
      const sortedCarry = [...carryByAtom.values()].sort((a, b) =>
        b.atMs !== a.atMs ? b.atMs - a.atMs : a.atomId < b.atomId ? -1 : a.atomId > b.atomId ? 1 : 0,
      );
      const carryItems: HomeCarryOnItem[] = [];
      let carryMore = false;
      for (const entry of sortedCarry) {
        const atom = await resolveReadableAtom(entry.atomId);
        if (atom === null) continue;
        if (carryItems.length >= HOME_CARRY_ON_LIMIT) {
          carryMore = true;
          break;
        }
        carryItems.push({
          id: atom.id,
          name: atom.name,
          type: atom.type,
          kind: entry.kind,
          at: entry.at,
        });
      }

      // Build While you were away groups (grouped per agent within a 30-min proximity window, <= 5 groups,
      // every named atom checked against live permissions & live existence).
      interface WorkingGroup {
        agentId: Id;
        agentName: string;
        at: string;
        oldestAtMs: number;
        kinds: Set<string>;
        atomIds: Set<Id>;
        sample: HomeAwayAtom[];
        countMore: boolean;
      }
      const groups: WorkingGroup[] = [];
      let awayMore = false;
      let brokeEarly = false;

      for (const e of trailRes.entries) {
        const atom = await resolveReadableAtom(e.atomId);
        if (atom === null) continue;
        // Merge into the newest group of the same agent within 30 minutes (not only the last group,
        // so two agents working concurrently stay cleanly grouped instead of fragmenting into single lines).
        let targetGroup: WorkingGroup | undefined;
        for (let i = groups.length - 1; i >= 0; i--) {
          const g = groups[i]!;
          if (g.agentId === e.agentId) {
            if (g.oldestAtMs - e.atMs <= HOME_AWAY_GROUP_GAP_MS) targetGroup = g;
            break;
          }
        }
        if (targetGroup !== undefined) {
          targetGroup.oldestAtMs = Math.min(targetGroup.oldestAtMs, e.atMs);
          targetGroup.kinds.add(e.kind);
          if (!targetGroup.atomIds.has(atom.id)) {
            targetGroup.atomIds.add(atom.id);
            if (targetGroup.sample.length < 2) targetGroup.sample.push(atom);
          }
        } else if (groups.length < HOME_AWAY_LIMIT) {
          groups.push({
            agentId: e.agentId,
            agentName: agentNames.get(e.agentId) ?? "An agent",
            at: e.at,
            oldestAtMs: e.atMs,
            kinds: new Set([e.kind]),
            atomIds: new Set([atom.id]),
            sample: [atom],
            countMore: false,
          });
        } else {
          awayMore = true;
          // Once every existing group's 30-minute window has closed, no later row can merge into them.
          const oldestOpen = groups.reduce((min, g) => Math.min(min, g.oldestAtMs), Infinity);
          if (oldestOpen - e.atMs > HOME_AWAY_GROUP_GAP_MS) {
            brokeEarly = true;
            break;
          }
        }
      }
      if (trailRes.truncated && !brokeEarly && groups.length > 0) {
        awayMore = true;
        const oldestScannedMs = trailRes.entries.at(-1)!.atMs;
        let markedAny = false;
        for (const g of groups) {
          if (g.oldestAtMs - oldestScannedMs <= HOME_AWAY_GROUP_GAP_MS) {
            g.countMore = true;
            markedAny = true;
          }
        }
        if (!markedAny) groups.at(-1)!.countMore = true;
      }

      const awayGroups: HomeAwayGroup[] = groups.map(g => {
        const verb: HomeAwayGroup["verb"] =
          g.kinds.size === 1 && g.kinds.has("created")
            ? "created"
            : g.kinds.size === 1 && g.kinds.has("moved")
              ? "moved"
              : "changed";
        return {
          agent: { id: g.agentId, name: g.agentName },
          verb,
          at: g.at,
          count: g.atomIds.size,
          ...(g.countMore ? { count_more: true } : {}),
          sample: g.sample,
        };
      });

      const firstDay = dirEmpty && !hasAgent && waitingRes.asks.length === 0;

      return {
        waiting: {
          asks: waitingRes.asks,
          more: waitingRes.next !== null,
          count: waitingRes.count,
          count_more: waitingRes.countMore,
        },
        carry_on: {
          items: carryItems,
          more: carryMore,
        },
        away: {
          groups: awayGroups,
          more: awayMore,
        },
        start: {
          can_create: canCreate,
          has_agent: hasAgent,
        },
        first_day: firstDay,
      };
    });

    return answer(body);
  };
}
