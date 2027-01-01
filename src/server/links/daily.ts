// GR2 (d4), DI14: multi-replica daily link round under STORE_WRITE_LOCK (`CL3`).
// - Runs at most once per 24 h per database (decided inside the write transaction from `store['link_daily_at']`).
// - Clears `linkWaker.failedKeys` and nudges `linkWaker` when starting a round.
// - Pre-filters waiting name keys against `name_key` in one set statement before reading note docs.
// - Skips `(from_id, key)` pairs held in `bin_link` with `to_id <> ''` (partial index `atom_ix_bin_link_from_key`).
// - Gives path links their own small budget. Arms zero timers while `atom_link_pending` is empty (`DI14`).

import { AtomError, type Atom, type Id } from "../../../contract/model";
import {
  encodeDailyCursor,
  LINK_DAILY_INTERVAL_MS,
  LINK_DAILY_KEY_BATCH,
  LINK_DAILY_PATH_BUDGET,
  WAKE_SLICE_LIMIT,
  WAKE_TEXT_BYTES_MAX,
  type EdgeKind,
} from "../../kernel/edges";
import { isTransientStoreError } from "../../kernel/failures";
import type { Kernel } from "../../kernel/kernel";
import { extractLinks, type ParsedLink } from "../../kernel/links";
import { extractSupersedesTargets, SUPERSEDES_MAX_PER_ATOM } from "../../shared/supersedes";
import type { Log } from "../serve";
import { resolveNameLinksBatch, type NameLinkEntry } from "./resolve-names";
import { resolvePathLinks } from "./resolve-paths";
import { canWriteLinksForAtom, EDGE_CAP_PER_KIND, isEligiblePlace, loadEligibility, loadLiveAuthors, type LinkBudget } from "./shared";
import type { LinkWaker } from "./wake";

const BUSY_WAIT_MS = 50;
const ILLNESS_RETRY_MAX_MS = 5 * 60 * 1000;

function isPathLikeKey(key: string): boolean {
  return key.includes("/") || key === "." || key === "..";
}

export interface LinkDailySliceResult {
  status: "not_due" | "empty" | "slice" | "done";
  nextInMs?: number;
  scanned: number;
  skippedUnmatched: number;
  examined: number;
  resolved: number;
  dropped: number;
  elapsedMs: number;
}

export interface LinkDaily {
  /** Checks `link_daily_at` and runs a round if due (zero work when not due or empty). */
  kick(): void;
  /** Waits until no daily slice is in flight. */
  drain(): Promise<void>;
  /** Stops any armed daily timer and awaits any in-flight slice before kernel close. */
  stop(): Promise<void>;
}

/**
 * GR2 (d4): runs one bounded slice of the daily round under `STORE_WRITE_LOCK` (`CL3`).
 * Never logs link keys or targets (`GR1`).
 */
export async function runLinkDailySlice(
  kernel: Kernel,
  linkWaker: Pick<LinkWaker, "clearFailedKeys" | "kick">,
  opts: {
    keyBatchLimit?: number;
    nameSliceLimit?: number;
    pathBudget?: number;
    maxTextBytes?: number;
    intervalMs?: number;
    onlyRow?: { from_id: Id; key: string; doc_bytes: number };
    onSelected?: (info: {
      rows: readonly { from_id: Id; key: string; doc_bytes: number }[];
      prevCursorFrom: string;
      prevCursorKey: string;
      nextCursor: string;
      done: boolean;
      startedRound: boolean;
    }) => void;
    now?: () => number;
    tryNow?: boolean;
  } = {},
): Promise<LinkDailySliceResult> {
  const keyBatchLimit = opts.keyBatchLimit ?? LINK_DAILY_KEY_BATCH;
  const nameSliceLimit = opts.nameSliceLimit ?? WAKE_SLICE_LIMIT;
  const pathBudget = opts.pathBudget ?? LINK_DAILY_PATH_BUDGET;
  const maxTextBytes = opts.maxTextBytes ?? WAKE_TEXT_BYTES_MAX;
  const intervalMs = opts.intervalMs ?? LINK_DAILY_INTERVAL_MS;
  const nowMs = (opts.now ?? Date.now)();
  const t0 = performance.now();

  let startedRound = false;
  const runTx = opts.tryNow ? kernel.tryTransaction.bind(kernel) : kernel.transaction.bind(kernel);
  const result = await runTx(async tx => {
    const state = await tx.linkSweepState();
    let cursorFrom = state.dailyCursorFrom;
    let cursorKey = state.dailyCursorKey;
    const midRound = cursorFrom !== "" || cursorKey !== "";

    let skippedUnmatched = 0;
    let scanned = 0;
    let lastFrom = cursorFrom;
    let lastKey = cursorKey;
    let done = false;
    const selectedNames: { from_id: Id; key: string; doc_bytes: number }[] = [];
    const selectedPaths: { from_id: Id; key: string; doc_bytes: number }[] = [];

    if (opts.onlyRow !== undefined) {
      if (isPathLikeKey(opts.onlyRow.key)) selectedPaths.push(opts.onlyRow);
      else selectedNames.push(opts.onlyRow);
      scanned = 1;
      lastFrom = opts.onlyRow.from_id;
      lastKey = opts.onlyRow.key;
    } else {
      if (!midRound) {
        if (state.dailyAt !== null && nowMs >= state.dailyAt && nowMs - state.dailyAt < intervalMs) {
          return {
            status: "not_due" as const,
            nextInMs: intervalMs - (nowMs - state.dailyAt),
            scanned: 0,
            skippedUnmatched: 0,
            examined: 0,
            resolved: 0,
            dropped: 0,
            elapsedMs: performance.now() - t0,
          };
        }
        if (!(await tx.hasPendingLinks())) {
          return {
            status: "empty" as const,
            scanned: 0,
            skippedUnmatched: 0,
            examined: 0,
            resolved: 0,
            dropped: 0,
            elapsedMs: performance.now() - t0,
          };
        }
        // Stamp `link_daily_at` inside `STORE_WRITE_LOCK` so only one replica starts today's round.
        await tx.setLinkSweepState({ dailyAt: nowMs, dailyCursor: "" });
        startedRound = true;
        cursorFrom = "";
        cursorKey = "";
      }

      const rawPage = await tx.pendingLinksPage(cursorFrom, cursorKey, keyBatchLimit);
      if (rawPage.length === 0) {
        await tx.setLinkSweepState({ dailyCursor: "" });
        return {
          status: "done" as const,
          scanned: 0,
          skippedUnmatched: 0,
          examined: 0,
          resolved: 0,
          dropped: 0,
          elapsedMs: performance.now() - t0,
        };
      }

      // One set statement pre-filters all non-path keys against `name_key` before reading ANY note text.
      const nameKeys = new Set<string>();
      for (const row of rawPage) {
        if (!isPathLikeKey(row.key)) nameKeys.add(row.key);
      }
      const existingKeys = nameKeys.size > 0 ? await tx.existingFoldedNameKeys([...nameKeys]) : new Set<string>();

      // Charge each note's `doc_bytes` once per slice so a large note with many pending links is not split 1-per-slice.
      const seenDocIds = new Set<Id>();
      let docBytesUsed = 0;
      let stoppedEarly = false;

      for (const row of rawPage) {
        const pathLike = isPathLikeKey(row.key);
        if (!pathLike && !existingKeys.has(row.key)) {
          skippedUnmatched++;
          scanned++;
          lastFrom = row.from_id;
          lastKey = row.key;
          continue;
        }
        const totalSelected = selectedNames.length + selectedPaths.length;
        if (pathLike) {
          if (selectedPaths.length >= pathBudget) {
            stoppedEarly = true;
            break;
          }
        } else if (selectedNames.length >= nameSliceLimit) {
          stoppedEarly = true;
          break;
        }
        const rowBytes = seenDocIds.has(row.from_id) ? 0 : row.doc_bytes;
        if (totalSelected > 0 && rowBytes > 0 && docBytesUsed + rowBytes > maxTextBytes) {
          stoppedEarly = true;
          break;
        }
        seenDocIds.add(row.from_id);
        docBytesUsed += rowBytes;
        scanned++;
        lastFrom = row.from_id;
        lastKey = row.key;
        if (pathLike) selectedPaths.push(row);
        else selectedNames.push(row);
      }

      done = !stoppedEarly && rawPage.length < keyBatchLimit;
      opts.onSelected?.({
        rows: [...selectedNames, ...selectedPaths],
        prevCursorFrom: cursorFrom,
        prevCursorKey: cursorKey,
        nextCursor: done ? "" : encodeDailyCursor(lastFrom, lastKey),
        done,
        startedRound,
      });
    }

    const allSelected = [...selectedNames, ...selectedPaths];
    const deletePending: { from_id: Id; key: string }[] = [];
    const insertEdges: { from_id: Id; kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];

    if (allSelected.length > 0) {
      const distinctIds = [...new Set(allSelected.map(r => r.from_id))];
      const atoms = await tx.getMany(distinctIds);
      const authors = await tx.textAuthorsByIds(distinctIds);
      const existingEdges = await tx.edgesFrom(distinctIds);
      const baseCtx = await loadEligibility(tx);
      const mdTypes = new Set(await tx.markdownTypeNames());

      const atomById = new Map<Id, Atom>();
      for (const a of atoms) atomById.set(a.id, a);
      const linksByFrom = new Map<Id, Set<string>>();
      const supByFrom = new Map<Id, Set<string>>();
      const parsedLinksByFrom = new Map<Id, Map<string, ParsedLink>>();
      const parsedSupByFrom = new Map<Id, Map<string, ParsedLink>>();
      for (const e of existingEdges) {
        if (e.kind === "link") {
          let s = linksByFrom.get(e.from_id);
          if (s === undefined) {
            s = new Set();
            linksByFrom.set(e.from_id, s);
          }
          s.add(e.anchor_key);
        } else if (e.kind === "supersedes") {
          let s = supByFrom.get(e.from_id);
          if (s === undefined) {
            s = new Set();
            supByFrom.set(e.from_id, s);
          }
          s.add(e.anchor_key);
        }
      }

      interface CandidateRow {
        atom: Atom;
        link: ParsedLink;
        needLink: boolean;
        needSupersedes: boolean;
        textBy: Id;
        textVia: Id | null;
        authorKey: string;
        isPath: boolean;
      }
      const candidates: CandidateRow[] = [];

      for (const row of allSelected) {
        const atom = atomById.get(row.from_id);
        if (atom === undefined) {
          deletePending.push({ from_id: row.from_id, key: row.key });
          continue;
        }
        if (!(await isEligiblePlace(baseCtx, { id: atom.id, path: atom.path, type: atom.type, name: atom.name }))) {
          deletePending.push({ from_id: row.from_id, key: row.key });
          continue;
        }
        const text = typeof atom.doc.text === "string" ? atom.doc.text : null;
        let lMap = parsedLinksByFrom.get(atom.id);
        if (lMap === undefined) {
          lMap = new Map();
          if (text !== null) {
            for (const l of extractLinks(text)) lMap.set(l.key, l);
          }
          parsedLinksByFrom.set(atom.id, lMap);
        }
        let sMap = parsedSupByFrom.get(atom.id);
        if (sMap === undefined) {
          sMap = new Map();
          if (text !== null && mdTypes.has(atom.type)) {
            for (const s of extractSupersedesTargets(atom.doc)) {
              sMap.set(s.key, { key: s.key, target: s.target, isPath: s.isPath, kind: "wiki" });
            }
          }
          parsedSupByFrom.set(atom.id, sMap);
        }
        const bodyLink = lMap.get(row.key);
        const supLink = sMap.get(row.key);
        if (bodyLink === undefined && supLink === undefined) {
          deletePending.push({ from_id: row.from_id, key: row.key });
          continue;
        }
        const needLink = bodyLink !== undefined && !linksByFrom.get(row.from_id)?.has(row.key);
        const needSupersedes = supLink !== undefined && !supByFrom.get(row.from_id)?.has(row.key);
        if (!needLink && !needSupersedes) {
          deletePending.push({ from_id: row.from_id, key: row.key });
          continue;
        }
        const canLink = needLink && (linksByFrom.get(atom.id)?.size ?? 0) < EDGE_CAP_PER_KIND;
        const canSup = needSupersedes && (supByFrom.get(atom.id)?.size ?? 0) < SUPERSEDES_MAX_PER_ATOM;
        if (!canLink && !canSup) continue;
        const auth = authors.get(atom.id);
        if (auth === undefined || auth.text_by === null || auth.text_by === "") continue;
        const link = bodyLink ?? supLink!;
        candidates.push({
          atom,
          link,
          needLink: canLink,
          needSupersedes: canSup,
          textBy: auth.text_by,
          textVia: auth.text_via,
          authorKey: `${auth.text_by}\0${auth.text_via ?? ""}`,
          isPath: link.isPath,
        });
      }

      if (candidates.length > 0) {
        const { askerByAuthor, userCtx, agentCtx } = await loadLiveAuthors(tx, baseCtx, candidates, nowMs);
        const groupByAuthor = new Map<string, CandidateRow[]>();
        for (const c of candidates) {
          if (!askerByAuthor.has(c.authorKey)) continue;
          let list = groupByAuthor.get(c.authorKey);
          if (list === undefined) {
            list = [];
            groupByAuthor.set(c.authorKey, list);
          }
          list.push(c);
        }

        const nameEntries: NameLinkEntry[] = [];
        const nameMeta: CandidateRow[] = [];
        const pathByNote = new Map<
          Id,
          {
            atom: Atom;
            asker: NonNullable<ReturnType<typeof askerByAuthor.get>>;
            ctx: typeof userCtx;
            links: ParsedLink[];
            metaByKey: Map<string, CandidateRow>;
          }
        >();

        for (const [authorKey, list] of groupByAuthor) {
          const asker = askerByAuthor.get(authorKey)!;
          const ctx = asker.agent !== undefined ? agentCtx : userCtx;
          const permsMap = await tx.canMany(asker.user, ["atom.get", "atom.edit"], [...new Set(list.map(c => c.atom.id))]);
          const scopeCache = new Map<Id, boolean>();
          for (const c of list) {
            const ok = await canWriteLinksForAtom(tx, asker, c.atom, ctx, {
              checkAccess: true,
              precheckedPerms: permsMap.get(c.atom.id) ?? new Set(),
              scopeCache,
            });
            if (!ok) continue;
            if (c.isPath) {
              let job = pathByNote.get(c.atom.id);
              if (job === undefined) {
                job = { atom: c.atom, asker, ctx, links: [], metaByKey: new Map() };
                pathByNote.set(c.atom.id, job);
              }
              job.links.push(c.link);
              job.metaByKey.set(c.link.key, c);
            } else {
              nameEntries.push({ note: c.atom, link: c.link, asker, ctx, authorKey });
              nameMeta.push(c);
            }
          }
        }

        const edgeCountByFrom = new Map<Id, number>();
        for (const [fromId, keys] of linksByFrom) edgeCountByFrom.set(fromId, keys.size);
        const supCountByFrom = new Map<Id, number>();
        for (const [fromId, keys] of supByFrom) supCountByFrom.set(fromId, keys.size);
        const canInsertLink = (fromId: Id): boolean => {
          const count = edgeCountByFrom.get(fromId) ?? 0;
          if (count >= EDGE_CAP_PER_KIND) return false;
          edgeCountByFrom.set(fromId, count + 1);
          return true;
        };
        const canInsertSup = (fromId: Id): boolean => {
          const count = supCountByFrom.get(fromId) ?? 0;
          if (count >= SUPERSEDES_MAX_PER_ATOM) return false;
          supCountByFrom.set(fromId, count + 1);
          return true;
        };

        const resolvedPendingKeys = new Set<string>();
        if (nameEntries.length > 0) {
          const resolved = await resolveNameLinksBatch(tx, nameEntries);
          for (let i = 0; i < nameEntries.length; i++) {
            const toId = resolved[i]!;
            const meta = nameMeta[i]!;
            if (toId === null || meta.atom.id === toId) continue;
            let added = false;
            if (meta.needLink && canInsertLink(meta.atom.id)) {
              insertEdges.push({ from_id: meta.atom.id, kind: "link", anchor_key: meta.link.key, to_id: toId });
              added = true;
            }
            if (meta.needSupersedes && canInsertSup(meta.atom.id)) {
              insertEdges.push({ from_id: meta.atom.id, kind: "supersedes", anchor_key: meta.link.key, to_id: toId });
              added = true;
            }
            if (added) {
              deletePending.push({ from_id: meta.atom.id, key: meta.link.key });
              resolvedPendingKeys.add(`${meta.atom.id}\0${meta.link.key}`);
            }
          }
        }

        for (const job of pathByNote.values()) {
          const budget: LinkBudget = { looksUsed: 0 };
          const res = await resolvePathLinks(tx, job.asker, job.ctx, job.atom, job.links, budget);
          for (const [k, toId] of res.resolved) {
            if (toId === job.atom.id) continue;
            const meta = job.metaByKey.get(k);
            let added = false;
            if (meta?.needLink && canInsertLink(job.atom.id)) {
              insertEdges.push({ from_id: job.atom.id, kind: "link", anchor_key: k, to_id: toId });
              added = true;
            }
            if (meta?.needSupersedes && canInsertSup(job.atom.id)) {
              insertEdges.push({ from_id: job.atom.id, kind: "supersedes", anchor_key: k, to_id: toId });
              added = true;
            }
            if (added) {
              deletePending.push({ from_id: job.atom.id, key: k });
              resolvedPendingKeys.add(`${job.atom.id}\0${k}`);
            }
          }
        }
        const dropped = Math.max(0, deletePending.length - resolvedPendingKeys.size);
        await tx.applyBulkEdgeOps({ insertEdges, deletePending });
        if (opts.onlyRow === undefined) {
          await tx.setLinkSweepState({ dailyCursor: done ? "" : encodeDailyCursor(lastFrom, lastKey) });
        }
        return {
          status: done ? ("done" as const) : ("slice" as const),
          scanned,
          skippedUnmatched,
          examined: allSelected.length,
          resolved: insertEdges.length,
          dropped,
          elapsedMs: performance.now() - t0,
        };
      }
    }

    const dropped = deletePending.length;
    await tx.applyBulkEdgeOps({ insertEdges, deletePending });
    if (opts.onlyRow === undefined) {
      await tx.setLinkSweepState({ dailyCursor: done ? "" : encodeDailyCursor(lastFrom, lastKey) });
    }

    return {
      status: done ? ("done" as const) : ("slice" as const),
      scanned,
      skippedUnmatched,
      examined: allSelected.length,
      resolved: insertEdges.length,
      dropped,
      elapsedMs: performance.now() - t0,
    };
  });

  if (startedRound) {
    // First action of a new daily round: clear transient skipped keys and nudge the wake worker.
    linkWaker.clearFailedKeys();
    linkWaker.kick();
  }
  return result;
}

/**
 * GR2 (d4), DI14: schedules at most one daily round per 24 h per database (`store['link_daily_at']`).
 * Arms zero timers when `atom_link_pending` is empty; the first pending row arms the single `.unref()`'d timer.
 */
export function openLinkDaily(
  kernel: Kernel,
  linkWaker: LinkWaker,
  log: Log,
  opts: {
    keyBatchLimit?: number;
    nameSliceLimit?: number;
    pathBudget?: number;
    maxTextBytes?: number;
    intervalMs?: number;
    now?: () => number;
  } = {},
): LinkDaily {
  const intervalMs = opts.intervalMs ?? LINK_DAILY_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wakePause: (() => void) | null = null;
  let inFlight: Promise<void> | null = null;
  let waiters: (() => void)[] = [];

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const wake = wakePause;
    wakePause = null;
    wake?.();
  };

  const finishWaiters = () => {
    const list = waiters;
    waiters = [];
    for (const resolve of list) resolve();
  };

  const armTimer = (delayMs: number) => {
    if (stopped) return;
    clearTimer();
    const bounded = Math.max(0, Math.min(intervalMs, Math.ceil(delayMs)));
    timer = setTimeout(() => {
      timer = null;
      kick();
    }, bounded);
    timer.unref();
  };

  const run = async (): Promise<void> => {
    running = true;
    let clearedThisCall = false;
    let illnessBackoffMs = BUSY_WAIT_MS;
    let illnessLogged = false;
    const logIllness = (msg: string, err: unknown) => {
      if (!illnessLogged) {
        illnessLogged = true;
        log.error(msg, err);
      }
    };
    const restPause = (ms: number): Promise<void> =>
      new Promise<void>(resolve => {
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
    const waitIllness = async () => {
      await restPause(illnessBackoffMs);
      illnessBackoffMs = Math.min(ILLNESS_RETRY_MAX_MS, illnessBackoffMs * 2);
    };
    try {
      while (!stopped) {
        let selectedInfo: {
          rows: readonly { from_id: Id; key: string; doc_bytes: number }[];
          prevCursorFrom: string;
          prevCursorKey: string;
          nextCursor: string;
          done: boolean;
          startedRound: boolean;
        } | null = null;
        let res: LinkDailySliceResult;
        try {
          res = await runLinkDailySlice(kernel, linkWaker, {
            keyBatchLimit: opts.keyBatchLimit,
            nameSliceLimit: opts.nameSliceLimit,
            pathBudget: opts.pathBudget,
            maxTextBytes: opts.maxTextBytes,
            intervalMs,
            onSelected: info => {
              selectedInfo = info;
            },
            now,
          });
          illnessBackoffMs = BUSY_WAIT_MS;
          illnessLogged = false;
        } catch (error) {
          if (error instanceof AtomError && error.code === "store.closed") break;
          if (error instanceof AtomError && error.code === "store.busy") {
            await restPause(BUSY_WAIT_MS);
            continue;
          }
          if (isTransientStoreError(error)) {
            logIllness("link daily waiting for store", error);
            await waitIllness();
            continue;
          }
          const info = selectedInfo as {
            rows: readonly { from_id: Id; key: string; doc_bytes: number }[];
            prevCursorFrom: string;
            prevCursorKey: string;
            nextCursor: string;
            done: boolean;
            startedRound: boolean;
          } | null;
          if (info === null || info.rows.length === 0) {
            logIllness("link daily round failed", error);
            await waitIllness();
            continue;
          }
          // Isolate one row at a time, skipping only if another row in the slice passed
          // (or, for a 1-row slice, if the CAS cursor write itself succeeds right after it).
          let passed = 0;
          let storeIll = false;
          let storeErr: unknown = error;
          const failedRows: { from_id: Id; key: string; doc_bytes: number }[] = [];
          for (const row of info.rows) {
            if (stopped) return;
            try {
              await runLinkDailySlice(kernel, linkWaker, {
                keyBatchLimit: 1,
                nameSliceLimit: 1,
                pathBudget: 1,
                maxTextBytes: opts.maxTextBytes,
                intervalMs,
                onlyRow: row,
                now,
              });
              passed++;
            } catch (singleErr) {
              if (singleErr instanceof AtomError && singleErr.code === "store.closed") return;
              if (isTransientStoreError(singleErr)) {
                storeIll = true;
                storeErr = singleErr;
                break;
              }
              failedRows.push(row);
            }
          }
          if (storeIll || (info.rows.length > 1 && passed === 0)) {
            logIllness("link daily waiting for store", storeErr);
            await waitIllness();
            continue;
          }
          let casAdvanced = false;
          try {
            // Compare-and-set daily cursor only if it still matches what this slice read.
            casAdvanced = await kernel.transaction(async tx => {
              const cur = await tx.linkSweepState();
              if (cur.dailyCursorFrom !== info.prevCursorFrom || cur.dailyCursorKey !== info.prevCursorKey) {
                return false;
              }
              await tx.setLinkSweepState({
                dailyCursor: info.nextCursor,
                ...(info.startedRound ? { dailyAt: now() } : {}),
              });
              return true;
            });
          } catch (cursorErr) {
            if (cursorErr instanceof AtomError && cursorErr.code === "store.closed") break;
            logIllness("link daily waiting for store", cursorErr);
            await waitIllness();
            continue;
          }
          if (casAdvanced) {
            for (const row of failedRows) log.error("link daily skipped row", { from_id: row.from_id });
          }
          illnessBackoffMs = BUSY_WAIT_MS;
          illnessLogged = false;
          if (!clearedThisCall && info.startedRound) {
            clearedThisCall = true;
            linkWaker.clearFailedKeys();
            linkWaker.kick();
          }
          if (info.done) {
            let hasMore = false;
            try {
              hasMore = await kernel.hasPendingLinks();
            } catch {
              hasMore = false;
            }
            if (hasMore) armTimer(intervalMs);
            else clearTimer();
            break;
          }
          await restPause(0);
          continue;
        }

        // Each instance clears its own failedKeys when its daily timer fires, including when another replica already started the round (`not_due`).
        if (!clearedThisCall && (res.status === "not_due" || res.status === "slice" || res.status === "done")) {
          clearedThisCall = true;
          linkWaker.clearFailedKeys();
          linkWaker.kick();
        }

        if (res.status === "empty") {
          // DI14: zero timer while `atom_link_pending` is empty.
          clearTimer();
          break;
        }
        if (res.status === "not_due") {
          armTimer(res.nextInMs ?? intervalMs);
          break;
        }
        if (res.status === "done") {
          // Only re-arm when pending rows still wait (`DI14`).
          let hasMore = false;
          try {
            hasMore = await kernel.hasPendingLinks();
          } catch {
            hasMore = false;
          }
          if (hasMore) armTimer(intervalMs);
          else clearTimer();
          break;
        }
        const restMs = Math.min(50, Math.max(0, Math.ceil(res.elapsedMs)));
        await restPause(restMs);
      }
    } finally {
      running = false;
      finishWaiters();
    }
  };

  const kick = () => {
    if (stopped || running) return;
    clearTimer();
    const p = run().finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
  };

  // Startup check: arms a single timer only when `atom_link_pending` is non-empty or a round is mid-way.
  void (async () => {
    try {
      const state = await kernel.linkSweepState();
      if (stopped) return;
      if (state.dailyCursorFrom !== "" || state.dailyCursorKey !== "") {
        kick();
        return;
      }
      if (!(await kernel.hasPendingLinks())) return;
      const elapsed = state.dailyAt === null ? intervalMs : now() - state.dailyAt;
      if (elapsed >= intervalMs || elapsed < 0) kick();
      else armTimer(intervalMs - elapsed);
    } catch (error) {
      if (!(error instanceof AtomError && error.code === "store.closed")) {
        log.error("link daily startup check failed", error);
      }
    }
  })();

  const unsubscribe = kernel.onLinkPending(() => {
    if (stopped || running || timer !== null) return;
    void (async () => {
      try {
        const state = await kernel.linkSweepState();
        if (stopped || running || timer !== null) return;
        const elapsed = state.dailyAt === null ? intervalMs : now() - state.dailyAt;
        if (elapsed >= intervalMs || elapsed < 0) armTimer(intervalMs);
        else armTimer(intervalMs - elapsed);
      } catch {
        // Ignore transient errors; next start/pending row retries.
      }
    })();
  });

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
      unsubscribe();
      clearTimer();
      if (inFlight !== null) await inFlight;
      finishWaiters();
    },
  };
}
