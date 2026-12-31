// GR2 (d3b): key-based background link waking under STORE_WRITE_LOCK (`CL3`, zero timers at idle `DI14`).
// "A wake does what the author's own next save would do, and nothing else."

import { AtomError, type Atom, type Id } from "../../../contract/model";
import { WAKE_SLICE_LIMIT, type EdgeKind, type LinkCandidate } from "../../kernel/edges";
import { fold } from "../../kernel/fold";
import type { Kernel } from "../../kernel/kernel";
import { extractLinks, type ParsedLink } from "../../kernel/links";
import { namedBy, stoppedAt } from "../agents/kept";
import { recordAsker, type Asker } from "../asker";
import type { Log } from "../serve";
import {
  canWriteLinksForAtom,
  EDGE_CAP_PER_KIND,
  filterVisibleCandidates,
  FOLDER_FOLDED_LIMIT,
  FOLDER_SCAN_PER_PARENT,
  FOLDER_SCAN_TOTAL,
  GLOBAL_ROUND1_PER_KEY,
  indexByKey,
  indexPlacesByParentAndName,
  isEligiblePlace,
  isKeyTruncated,
  LINK_CLOSED_MAX,
  LINK_LOOKS_MAX,
  LINK_VISIBLE_MAX,
  loadEligibility,
  pickMatch,
  withMdExtension,
  type EligibilityCtx,
} from "./shared";

const USER_TYPE = "atom.user";
const AGENT_TYPE = "atom.agent";
const AGENT_FOLDER_TYPE = "agent.owner";
const BUSY_WAIT_MS = 50;

export interface WakeSliceResult {
  key: string;
  examined: number;
  resolved: number;
  dropped: number;
  done: boolean;
  elapsedMs: number;
}

export interface LinkWaker {
  /** Nudges the worker to drain every key in `link_wake`. */
  kick(): void;
  /** Waits until no wake work is pending or in flight. */
  drain(): Promise<void>;
  /** Stops scheduling further wake slices before the kernel closes. */
  stop(): Promise<void>;
}

interface CandidateNote {
  atom: Atom;
  link: ParsedLink;
  textBy: Id;
  textVia: Id | null;
  authorKey: string;
}

interface AuthorizedNote extends CandidateNote {
  asker: Asker;
  ctx: EligibilityCtx;
  userdirId: Id | null;
}

function round1HasExactAmbiguity(
  rawTarget: string,
  matches: readonly LinkCandidate[],
  visibleIds: ReadonlySet<Id>,
): boolean {
  let exactVisible = 0;
  for (const m of matches) {
    if (visibleIds.has(m.id) && m.name === rawTarget) {
      exactVisible++;
      if (exactVisible >= 2) return true;
    }
  }
  return false;
}

/**
 * GR2 (d3b): executes one bounded, constant-statement wake slice for the next `"/running"` key
 * in `link_wake` inside a single short write transaction (`STORE_WRITE_LOCK` on PostgreSQL, `CL3`).
 * Returns `null` when no `"/running"` wake row exists.
 */
export async function runLinkWakeSlice(
  kernel: Kernel,
  opts: { afterKey?: string; limit?: number; now?: () => number; tryNow?: boolean } = {},
): Promise<WakeSliceResult | null> {
  const afterKey = opts.afterKey ?? "";
  const limit = opts.limit ?? WAKE_SLICE_LIMIT;
  const nowMs = (opts.now ?? Date.now)();
  const t0 = performance.now();

  const runTx = opts.tryNow ? kernel.tryTransaction.bind(kernel) : kernel.transaction.bind(kernel);
  return await runTx(async tx => {
    const cur = await tx.linkWakeCursor(afterKey);
    if (cur === null) return null;

    const rawIds = await tx.pendingLinksForKey(cur.key, cur.after_from_id, limit + 1);
    if (rawIds.length === 0) {
      await tx.finishLinkWake(cur.key, "", true);
      return { key: cur.key, examined: 0, resolved: 0, dropped: 0, done: true, elapsedMs: performance.now() - t0 };
    }

    const hasMore = rawIds.length > limit;
    const batchIds = hasMore ? rawIds.slice(0, limit) : rawIds;
    const nextAfter = batchIds[batchIds.length - 1]!;

    const atoms = await tx.getMany(batchIds);
    const authors = await tx.textAuthorsByIds(batchIds);
    const existingEdges = await tx.edgesFrom(batchIds, "link");
    const baseCtx = await loadEligibility(tx);

    const atomById = new Map<Id, Atom>();
    for (const a of atoms) atomById.set(a.id, a);

    const existingCountByFrom = new Map<Id, number>();
    const alreadyLinkedFrom = new Set<Id>();
    for (const e of existingEdges) {
      existingCountByFrom.set(e.from_id, (existingCountByFrom.get(e.from_id) ?? 0) + 1);
      if (e.anchor_key === cur.key) alreadyLinkedFrom.add(e.from_id);
    }

    const deletePending: { from_id: Id; key: string }[] = [];
    const insertEdges: { from_id: Id; kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
    const candidates: CandidateNote[] = [];
    const distinctTextBy = new Set<Id>();
    const distinctTextVia = new Set<Id>();

    for (const id of batchIds) {
      const atom = atomById.get(id);
      if (atom === undefined) {
        deletePending.push({ from_id: id, key: cur.key });
        continue;
      }
      if (alreadyLinkedFrom.has(id)) {
        deletePending.push({ from_id: id, key: cur.key });
        continue;
      }
      const text = typeof atom.doc.text === "string" ? atom.doc.text : null;
      if (text === null) {
        deletePending.push({ from_id: id, key: cur.key });
        continue;
      }
      const link = extractLinks(text).find(l => !l.isPath && l.key === cur.key);
      if (link === undefined) {
        deletePending.push({ from_id: id, key: cur.key });
        continue;
      }
      if (!(await isEligiblePlace(baseCtx, { id: atom.id, path: atom.path, type: atom.type, name: atom.name }))) {
        deletePending.push({ from_id: id, key: cur.key });
        continue;
      }
      if ((existingCountByFrom.get(id) ?? 0) >= EDGE_CAP_PER_KIND) {
        continue;
      }
      const auth = authors.get(id);
      if (auth === undefined || auth.text_by === null || auth.text_by === "") {
        // Pre-format-17 (`null`), system (`""`), or missing author: no rights.
        continue;
      }
      const textBy = auth.text_by;
      const textVia = auth.text_via;
      distinctTextBy.add(textBy);
      if (textVia !== null) distinctTextVia.add(textVia);
      candidates.push({
        atom,
        link,
        textBy,
        textVia,
        authorKey: `${textBy}\0${textVia ?? ""}`,
      });
    }

    if (candidates.length > 0) {
      // Batch-load live users and (only when present) live agents + sign-in ban ID.
      const usersRoot = await tx.placeByUrn("users");
      const userAtoms = await tx.getMany([...distinctTextBy]);
      const liveUsers = new Set<Id>();
      for (const u of userAtoms) {
        if (u.type === USER_TYPE && usersRoot !== null && u.parent_id === usersRoot.id && u.doc.off !== true) {
          liveUsers.add(u.id);
        }
      }

      const agentById = new Map<Id, Atom>();
      const agentFolderById = new Map<Id, Atom>();
      let agentsRootId: Id | null = null;
      let signInId: Id | null = null;
      if (distinctTextVia.size > 0) {
        const agentsRoot = await tx.placeByUrn("agents");
        const agentAtoms = await tx.getMany([...distinctTextVia]);
        const signInPlace = await tx.placeByUrn("settings/sign-in");
        agentsRootId = agentsRoot?.id ?? null;
        signInId = signInPlace?.id ?? null;
        const folderIds = new Set<Id>();
        for (const ag of agentAtoms) {
          agentById.set(ag.id, ag);
          if (ag.parent_id !== null) folderIds.add(ag.parent_id);
        }
        if (folderIds.size > 0) {
          for (const f of await tx.getMany([...folderIds])) agentFolderById.set(f.id, f);
        }
      }

      const userCtx: EligibilityCtx = baseCtx;
      const agentCtx: EligibilityCtx = { ...baseCtx, signInId };

      // Build cached Asker objects and group candidates per unique (text_by, text_via).
      const askerByAuthor = new Map<string, Asker>();
      const groupByAuthor = new Map<string, CandidateNote[]>();
      for (const c of candidates) {
        if (!liveUsers.has(c.textBy)) continue;
        let asker = askerByAuthor.get(c.authorKey);
        if (asker === undefined) {
          if (c.textVia === null) {
            asker = recordAsker({ user: c.textBy, how: "session" });
          } else {
            const ag = agentById.get(c.textVia);
            if (ag === undefined || ag.type !== AGENT_TYPE || ag.name !== ag.id || ag.parent_id === null) continue;
            const folder = agentFolderById.get(ag.parent_id);
            if (folder === undefined || folder.type !== AGENT_FOLDER_TYPE || agentsRootId === null || folder.parent_id !== agentsRootId || folder.name !== c.textBy) {
              continue;
            }
            if (stoppedAt(ag, nowMs) !== null) continue;
            const named = namedBy(ag);
            asker = recordAsker({
              user: c.textBy,
              how: "token",
              scope: { token: "", permissions: named.permissions, atoms: named.atoms },
              agent: Object.freeze({ id: c.textVia, owner: c.textBy }),
            });
          }
          askerByAuthor.set(c.authorKey, asker);
        }
        let list = groupByAuthor.get(c.authorKey);
        if (list === undefined) {
          list = [];
          groupByAuthor.set(c.authorKey, list);
        }
        list.push(c);
      }

      // Check live atom.get + atom.edit (plus refuseUpdate for agents) via shared canWriteLinksForAtom.
      const authorized: AuthorizedNote[] = [];
      const userdirUrns = new Set<string>();
      for (const [authorKey, list] of groupByAuthor) {
        const asker = askerByAuthor.get(authorKey)!;
        const ctx = asker.agent !== undefined ? agentCtx : userCtx;
        const noteIds = list.map(c => c.atom.id);
        const permsMap = await tx.canMany(asker.user, ["atom.get", "atom.edit"], noteIds);
        const scopeCache = new Map<Id, boolean>();
        for (const c of list) {
          const ok = await canWriteLinksForAtom(tx, asker, c.atom, ctx, {
            checkAccess: true,
            precheckedPerms: permsMap.get(c.atom.id) ?? new Set(),
            scopeCache,
          });
          if (!ok) continue;
          userdirUrns.add(`userdir/${asker.user}`);
          authorized.push({ ...c, asker, ctx, userdirId: null });
        }
      }

      if (authorized.length > 0) {
        const userdirs = await tx.placesByUrn([...userdirUrns]);
        for (const a of authorized) {
          a.userdirId = userdirs.get(`userdir/${a.asker.user}`)?.id ?? null;
        }

        const ext = withMdExtension(cur.key);
        const localKeys = ext === null ? [cur.key] : [cur.key, ext];

        // Tier 1a: batched exact `(parent_id, name)` lookup across all authorized notes.
        const exactPairs: { parent_id: Id | null; name: string }[] = [];
        for (const a of authorized) {
          exactPairs.push({ parent_id: a.atom.parent_id, name: a.link.target });
          if (a.userdirId !== null && a.userdirId !== a.atom.parent_id) {
            exactPairs.push({ parent_id: a.userdirId, name: a.link.target });
          }
        }
        const exactRows = await tx.childrenByExactNames(exactPairs);
        const exactMap = indexPlacesByParentAndName(exactRows);
        const exactParentsByAuthor = new Map<string, Set<Id | null>>();
        for (const a of authorized) {
          let ps = exactParentsByAuthor.get(a.authorKey);
          if (ps === undefined) {
            ps = new Set();
            exactParentsByAuthor.set(a.authorKey, ps);
          }
          ps.add(a.atom.parent_id);
          if (a.userdirId !== null) ps.add(a.userdirId);
        }
        const visExactByAuthor = new Map<string, Set<Id>>();
        const seenExactAuthors = new Set<string>();
        for (const a of authorized) {
          if (seenExactAuthors.has(a.authorKey)) continue;
          seenExactAuthors.add(a.authorKey);
          const ownParents = exactParentsByAuthor.get(a.authorKey)!;
          const ownExactRows = exactRows.filter(r => ownParents.has(r.parent_id));
          visExactByAuthor.set(a.authorKey, await filterVisibleCandidates(tx, a.asker, a.ctx, ownExactRows));
        }

        const resolvedByNote = new Map<Id, Id>();
        const settledPending = new Set<Id>();
        const needLocalFolded: AuthorizedNote[] = [];

        for (const a of authorized) {
          const visExact = visExactByAuthor.get(a.authorKey)!;
          const pExact = exactMap.get(`${a.atom.parent_id ?? ""}\0${a.link.target}`);
          if (pExact && pExact.id !== a.atom.id && visExact.has(pExact.id)) {
            resolvedByNote.set(a.atom.id, pExact.id);
            continue;
          }
          needLocalFolded.push(a);
        }

        // Tier 1b: batched bounded folded lookup + optional bounded folder scan for cut keys.
        const needGlobal: AuthorizedNote[] = [];
        if (needLocalFolded.length > 0) {
          const tierParentsSet = new Set<Id | null>();
          for (const a of needLocalFolded) {
            tierParentsSet.add(a.atom.parent_id);
            if (a.userdirId !== null && a.userdirId !== a.atom.parent_id) tierParentsSet.add(a.userdirId);
          }
          const tierParents = [...tierParentsSet];
          const localRes = await tx.childrenByFoldedKeys(tierParents, localKeys, FOLDER_FOLDED_LIMIT);
          const localByKey = indexByKey(localRes.rows);
          const wasCut = isKeyTruncated(localRes.rawCountByNormKey, FOLDER_FOLDED_LIMIT, cur.key, ext);
          const scanOverflowed = new Set<Id | null>();
          const localAllPlaces: LinkCandidate[] = [...localRes.rows];
          if (wasCut) {
            const scanRes = await tx.childrenPlacesBounded(tierParents, FOLDER_SCAN_PER_PARENT, FOLDER_SCAN_TOTAL);
            for (const p of scanRes.overflowedParents) scanOverflowed.add(p);
            const wantedSet = new Set(localKeys);
            for (const r of scanRes.rows) {
              const fk = fold(r.name);
              if (!wantedSet.has(fk)) continue;
              const cand: LinkCandidate = { ...r, key: fk };
              localAllPlaces.push(cand);
              let list = localByKey.get(fk);
              if (list === undefined) {
                list = [];
                localByKey.set(fk, list);
              }
              if (!list.some(x => x.id === cand.id)) list.push(cand);
            }
          }

          const localParentsByAuthor = new Map<string, Set<Id | null>>();
          for (const a of needLocalFolded) {
            let ps = localParentsByAuthor.get(a.authorKey);
            if (ps === undefined) {
              ps = new Set();
              localParentsByAuthor.set(a.authorKey, ps);
            }
            ps.add(a.atom.parent_id);
            if (a.userdirId !== null) ps.add(a.userdirId);
          }
          const visLocalByAuthor = new Map<string, Set<Id>>();
          const seenLocalAuthors = new Set<string>();
          for (const a of needLocalFolded) {
            if (seenLocalAuthors.has(a.authorKey)) continue;
            seenLocalAuthors.add(a.authorKey);
            const ownParents = localParentsByAuthor.get(a.authorKey)!;
            const ownLocalRows = localAllPlaces.filter(r => ownParents.has(r.parent_id));
            visLocalByAuthor.set(a.authorKey, await filterVisibleCandidates(tx, a.asker, a.ctx, ownLocalRows));
          }

          const baseCands = [...(localByKey.get(cur.key) ?? []), ...(ext !== null ? (localByKey.get(ext) ?? []) : [])];
          for (const a of needLocalFolded) {
            const visExact = visExactByAuthor.get(a.authorKey)!;
            const visLocal = visLocalByAuthor.get(a.authorKey)!;
            if (wasCut && scanOverflowed.has(a.atom.parent_id)) {
              settledPending.add(a.atom.id);
              continue;
            }
            const cands = baseCands.filter(c => c.id !== a.atom.id);
            const inParent = cands.filter(c => c.parent_id === a.atom.parent_id);
            const pPick = pickMatch(a.link.target, cur.key, inParent, visLocal);
            if (pPick.status === "one") {
              resolvedByNote.set(a.atom.id, pPick.id);
              continue;
            }
            if (pPick.status === "ambiguous") {
              settledPending.add(a.atom.id);
              continue;
            }
            if (a.userdirId !== null && a.userdirId !== a.atom.parent_id) {
              const uExact = exactMap.get(`${a.userdirId}\0${a.link.target}`);
              if (uExact && uExact.id !== a.atom.id && visExact.has(uExact.id)) {
                resolvedByNote.set(a.atom.id, uExact.id);
                continue;
              }
              if (wasCut && scanOverflowed.has(a.userdirId)) {
                settledPending.add(a.atom.id);
                continue;
              }
              const inUserdir = cands.filter(c => c.parent_id === a.userdirId);
              const uPick = pickMatch(a.link.target, cur.key, inUserdir, visLocal);
              if (uPick.status === "one") {
                resolvedByNote.set(a.atom.id, uPick.id);
                continue;
              }
              if (uPick.status === "ambiguous") {
                settledPending.add(a.atom.id);
                continue;
              }
            }
            needGlobal.push(a);
          }
        }

        // Tier 2: shared two-round global lookup across remaining notes (all wait for the same `cur.key`).
        if (needGlobal.length > 0) {
          const r1Total = Math.max(localKeys.length * GLOBAL_ROUND1_PER_KEY, GLOBAL_ROUND1_PER_KEY);
          const r1Res = await tx.atomsByFoldedKeys(localKeys, GLOBAL_ROUND1_PER_KEY, r1Total);
          const r1Cut = isKeyTruncated(r1Res.rawCountByNormKey, GLOBAL_ROUND1_PER_KEY, cur.key, ext);
          const visR1ByAuthor = new Map<string, Set<Id>>();
          const seenR1Authors = new Set<string>();
          for (const a of needGlobal) {
            if (seenR1Authors.has(a.authorKey)) continue;
            seenR1Authors.add(a.authorKey);
            visR1ByAuthor.set(a.authorKey, await filterVisibleCandidates(tx, a.asker, a.ctx, r1Res.rows));
          }

          const needRound2: AuthorizedNote[] = [];
          for (const a of needGlobal) {
            const visR1 = visR1ByAuthor.get(a.authorKey)!;
            const cands = r1Res.rows.filter(c => c.id !== a.atom.id);
            if (!r1Cut) {
              const pick = pickMatch(a.link.target, cur.key, cands, visR1);
              if (pick.status === "one") resolvedByNote.set(a.atom.id, pick.id);
              else settledPending.add(a.atom.id);
              continue;
            }
            if (round1HasExactAmbiguity(a.link.target, cands, visR1)) {
              settledPending.add(a.atom.id);
              continue;
            }
            needRound2.push(a);
          }

          if (needRound2.length > 0) {
            const r2Res = await tx.atomsByFoldedKeys(localKeys, LINK_LOOKS_MAX, LINK_LOOKS_MAX);
            const r2HitCap = r2Res.rawTotal >= LINK_LOOKS_MAX || isKeyTruncated(r2Res.rawCountByNormKey, LINK_LOOKS_MAX, cur.key, ext);
            if (!r2HitCap) {
              const visR2ByAuthor = new Map<string, Set<Id>>();
              const seenR2Authors = new Set<string>();
              for (const a of needRound2) {
                if (seenR2Authors.has(a.authorKey)) continue;
                seenR2Authors.add(a.authorKey);
                visR2ByAuthor.set(a.authorKey, await filterVisibleCandidates(tx, a.asker, a.ctx, r2Res.rows));
              }
              for (const a of needRound2) {
                const visR2 = visR2ByAuthor.get(a.authorKey)!;
                const cands = r2Res.rows.filter(c => c.id !== a.atom.id);
                let visibleSeen = 0;
                let closedSeen = 0;
                let boundedOut = false;
                for (const c of cands) {
                  if (visR2.has(c.id)) visibleSeen++;
                  else closedSeen++;
                  if (visibleSeen > LINK_VISIBLE_MAX || closedSeen > LINK_CLOSED_MAX) {
                    boundedOut = true;
                    break;
                  }
                }
                if (boundedOut) {
                  settledPending.add(a.atom.id);
                  continue;
                }
                const pick = pickMatch(a.link.target, cur.key, cands, visR2);
                if (pick.status === "one") resolvedByNote.set(a.atom.id, pick.id);
                else settledPending.add(a.atom.id);
              }
            } else {
              for (const a of needRound2) settledPending.add(a.atom.id);
            }
          }
        }

        for (const [fromId, toId] of resolvedByNote) {
          if (fromId === toId) continue;
          insertEdges.push({ from_id: fromId, kind: "link", anchor_key: cur.key, to_id: toId });
          deletePending.push({ from_id: fromId, key: cur.key });
        }
        void settledPending;
      }
    }

    const droppedCount = deletePending.length - insertEdges.length;
    await tx.applyBulkEdgeOps({ insertEdges, deletePending });
    await tx.finishLinkWake(cur.key, nextAfter, !hasMore);

    return {
      key: cur.key,
      examined: batchIds.length,
      resolved: insertEdges.length,
      dropped: droppedCount,
      done: !hasMore,
      elapsedMs: performance.now() - t0,
    };
  });
}

/**
 * GR2 (d3b), DI14: background link-waking worker matching `src/server/search/sweep.ts`.
 * Arms zero timers at idle; on startup checks `link_wake` once and drains every queued key
 * round-robin under `STORE_WRITE_LOCK` (`CL3`).
 */
export function openLinkWaker(
  kernel: Kernel,
  log: Log,
  opts: { limit?: number; now?: () => number } = {},
): LinkWaker {
  let stopped = false;
  let running = false;
  let again = false;
  let lastKey = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wakePause: (() => void) | null = null;
  let waiters: (() => void)[] = [];
  let inFlight: Promise<void> | null = null;

  const finishWaiters = () => {
    const list = waiters;
    waiters = [];
    for (const resolve of list) resolve();
  };

  const pause = (ms: number): Promise<void> =>
    new Promise(resolve => {
      if (stopped) return resolve();
      wakePause = () => {
        wakePause = null;
        resolve();
      };
      timer = setTimeout(() => {
        timer = null;
        const done = wakePause;
        wakePause = null;
        done?.();
      }, ms);
      timer.unref();
    });

  const run = async (): Promise<void> => {
    running = true;
    try {
      await pause(0);
      let checkedOnce = false;
      while (!stopped) {
        again = false;
        if (!checkedOnce) {
          let has = false;
          try {
            has = await kernel.hasLinkWake();
          } catch (error) {
            if (error instanceof AtomError && error.code === "store.closed") break;
            if (error instanceof AtomError && error.code === "store.busy") {
              again = true;
              await pause(BUSY_WAIT_MS);
              continue;
            }
            log.error("link wake check failed", error);
            break;
          }
          checkedOnce = true;
          if (!has) {
            if (again) {
              checkedOnce = false;
              continue;
            }
            break;
          }
        }
        let res: WakeSliceResult | null = null;
        try {
          res = await runLinkWakeSlice(kernel, {
            afterKey: lastKey,
            limit: opts.limit,
            now: opts.now,
          });
        } catch (error) {
          if (error instanceof AtomError && error.code === "store.closed") break;
          if (error instanceof AtomError && error.code === "store.busy") {
            again = true;
            await pause(BUSY_WAIT_MS);
            continue;
          }
          log.error("link wake slice failed", error);
          break;
        }
        if (res === null) {
          if (again) {
            checkedOnce = false;
            continue;
          }
          break;
        }
        lastKey = res.key;
        const restMs = Math.min(50, Math.max(0, Math.ceil(res.elapsedMs)));
        if (restMs > 0) await pause(restMs);
        else await pause(0);
      }
    } finally {
      running = false;
      finishWaiters();
    }
  };

  const kick = () => {
    if (stopped) return;
    again = true;
    if (!running) {
      const p = run().finally(() => {
        if (inFlight === p) inFlight = null;
      });
      inFlight = p;
    }
  };

  const unsubscribe = kernel.onLinkWake(kick);
  // Startup check: drains any rows left by an earlier stopped process; zero timers when empty (DI14).
  kick();

  return {
    kick,
    async drain() {
      if (stopped) return;
      if (!running) {
        await inFlight;
        return;
      }
      await new Promise<void>(resolve => waiters.push(resolve));
    },
    async stop() {
      stopped = true;
      again = false;
      unsubscribe();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const wake = wakePause;
      wakePause = null;
      wake?.();
      if (inFlight !== null) await inFlight;
      finishWaiters();
    },
  };
}
