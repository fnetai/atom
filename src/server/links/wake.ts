// GR2 (d3b): key-based background link waking under STORE_WRITE_LOCK (`CL3`, zero timers at idle `DI14`).
// "A wake does what the author's own next save would do, and nothing else."

import { AtomError, type Atom, type Id } from "../../../contract/model";
import { WAKE_SLICE_LIMIT, WAKE_TEXT_BYTES_MAX, type EdgeKind } from "../../kernel/edges";
import type { Kernel } from "../../kernel/kernel";
import { extractLinks, type ParsedLink } from "../../kernel/links";
import { namedBy, stoppedAt } from "../agents/kept";
import { recordAsker, type Asker } from "../asker";
import type { Log } from "../serve";
import { resolveNameLinksBatch, type NameLinkEntry } from "./resolve-names";
import { canWriteLinksForAtom, EDGE_CAP_PER_KIND, isEligiblePlace, loadEligibility, type EligibilityCtx } from "./shared";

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
  /** Nudges the worker to drain every non-failed key in `link_wake`. */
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

/**
 * GR2 (d3b): executes one bounded wake slice for the next `"/running"` key in `link_wake` inside
 * a single short write transaction (`STORE_WRITE_LOCK` on PostgreSQL, `CL3`).
 * Bounds both row count (`WAKE_SLICE_LIMIT`) and parsed text bytes (`WAKE_TEXT_BYTES_MAX`, always >= 1 note).
 * Returns `null` when no eligible `"/running"` wake row exists.
 */
export async function runLinkWakeSlice(
  kernel: Kernel,
  opts: {
    afterKey?: string;
    skipKeys?: ReadonlySet<string>;
    onKey?: (key: string) => void;
    limit?: number;
    maxTextBytes?: number;
    now?: () => number;
    tryNow?: boolean;
  } = {},
): Promise<WakeSliceResult | null> {
  const afterKey = opts.afterKey ?? "";
  const limit = opts.limit ?? WAKE_SLICE_LIMIT;
  const maxTextBytes = opts.maxTextBytes ?? WAKE_TEXT_BYTES_MAX;
  const nowMs = (opts.now ?? Date.now)();
  const t0 = performance.now();

  const runTx = opts.tryNow ? kernel.tryTransaction.bind(kernel) : kernel.transaction.bind(kernel);
  return await runTx(async tx => {
    const cur = await tx.linkWakeCursor(afterKey, opts.skipKeys);
    if (cur === null) return null;
    opts.onKey?.(cur.key);

    const rawRows = await tx.pendingLinksForKey(cur.key, cur.after_from_id, limit + 1);
    if (rawRows.length === 0) {
      await tx.finishLinkWake(cur.key, "", true);
      return { key: cur.key, examined: 0, resolved: 0, dropped: 0, done: true, elapsedMs: performance.now() - t0 };
    }

    // Bound fetched doc bytes BEFORE `tx.getMany` so oversized notes never get loaded/parsed in bulk.
    // Always take at least one row so individual notes larger than `maxTextBytes` still make progress.
    const batchIds: Id[] = [];
    let docBytesUsed = 0;
    for (const row of rawRows) {
      if (batchIds.length >= limit) break;
      if (batchIds.length > 0 && docBytesUsed + row.doc_bytes > maxTextBytes) break;
      batchIds.push(row.from_id);
      docBytesUsed += row.doc_bytes;
    }
    const hasMore = rawRows.length > batchIds.length;
    const lastExaminedId = batchIds[batchIds.length - 1]!;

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
            if (
              folder === undefined ||
              folder.type !== AGENT_FOLDER_TYPE ||
              agentsRootId === null ||
              folder.parent_id !== agentsRootId ||
              folder.name !== c.textBy
            ) {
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
      const entries: NameLinkEntry[] = [];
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
          entries.push({ note: c.atom, link: c.link, asker, ctx, authorKey });
        }
      }

      if (entries.length > 0) {
        const resolved = await resolveNameLinksBatch(tx, entries);
        for (let i = 0; i < entries.length; i++) {
          const toId = resolved[i]!;
          const fromId = entries[i]!.note.id;
          if (toId === null || fromId === toId) continue;
          insertEdges.push({ from_id: fromId, kind: "link", anchor_key: cur.key, to_id: toId });
          deletePending.push({ from_id: fromId, key: cur.key });
        }
      }
    }

    const done = !hasMore;
    const droppedCount = deletePending.length - insertEdges.length;
    await tx.applyBulkEdgeOps({ insertEdges, deletePending });
    await tx.finishLinkWake(cur.key, lastExaminedId, done);

    return {
      key: cur.key,
      examined: batchIds.length,
      resolved: insertEdges.length,
      dropped: droppedCount,
      done,
      elapsedMs: performance.now() - t0,
    };
  });
}

/**
 * GR2 (d3b), DI14: background link-waking worker matching `src/server/search/sweep.ts`.
 * Arms zero timers at idle; on startup checks `link_wake` once and drains every queued key
 * round-robin under `STORE_WRITE_LOCK` (`CL3`). When a slice fails with an unexpected error,
 * skips only that key until the next process start or a new wake of that key.
 */
export function openLinkWaker(
  kernel: Kernel,
  log: Log,
  opts: {
    limit?: number;
    maxTextBytes?: number;
    now?: () => number;
    runSlice?: typeof runLinkWakeSlice;
  } = {},
): LinkWaker {
  const execSlice = opts.runSlice ?? runLinkWakeSlice;
  const failedKeys = new Set<string>();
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
        const skipKeys = failedKeys.size > 0 ? failedKeys : undefined;
        if (!checkedOnce) {
          let has = false;
          try {
            has = await kernel.hasLinkWake(skipKeys);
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
        let attemptedKey: string | null = null;
        let res: WakeSliceResult | null = null;
        try {
          res = await execSlice(kernel, {
            afterKey: lastKey,
            skipKeys,
            onKey: k => {
              attemptedKey = k;
            },
            limit: opts.limit,
            maxTextBytes: opts.maxTextBytes,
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
          if (attemptedKey !== null) {
            failedKeys.add(attemptedKey);
            lastKey = attemptedKey;
            continue;
          }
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

  const unsubscribe = kernel.onLinkWake(keys => {
    for (const k of keys) failedKeys.delete(k);
    kick();
  });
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
