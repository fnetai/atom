// GR3 (d4): resumable background link/ref/trigger sweep over existing notes under STORE_WRITE_LOCK (`CL3`, zero timers at idle `DI14`).
// Reuses the shared resolver and access checks from `d3b` and backfills `(text_by, text_via)` strictly where `text_by IS NULL`.

import { AtomError, type Atom, type Id } from "../../../contract/model";
import {
  LINK_PARSER_FINGERPRINT,
  LINK_SWEEP_ATOM_LIMIT,
  LINK_SWEEP_DOC_BYTES_MAX,
  LINK_SWEEP_LINKS_MAX,
  type EdgeKind,
  type EdgeRow,
} from "../../kernel/edges";
import { isTransientStoreError } from "../../kernel/failures";
import { fold } from "../../kernel/fold";
import type { Kernel, KernelReader, Place } from "../../kernel/kernel";
import { extractLinks, type ParsedLink } from "../../kernel/links";
import { extractQuotedTitles, type ParsedQuote } from "../../kernel/quotes";
import {
  extractSupersedesTargets,
  SUPERSEDES_MAX_PER_ATOM,
  type ParsedSupersedesTarget,
} from "../../shared/supersedes";
import type { Log } from "../serve";
import { remembering } from "../types/read";
import { collectRefTargets, collectTriggerTargets, makeTriggerLookupCtx, type RefRuleCache } from "./refs";
import { resolveNameLinksBatch, type NameLinkEntry } from "./resolve-names";
import { resolvePathLinks } from "./resolve-paths";
import {
  asPathArray,
  canWriteLinksForAtom,
  EDGE_CAP_PER_KIND,
  isEligiblePlace,
  loadEligibility,
  loadLiveAuthors,
  type LinkBudget,
} from "./shared";

const BUSY_WAIT_MS = 50;
const ILLNESS_RETRY_MAX_MS = 5 * 60 * 1000;

export interface LinkSweepSliceResult {
  examined: number;
  backfilled: number;
  resolved: number;
  pending: number;
  done: boolean;
  elapsedMs: number;
}

export interface LinkSweeper {
  /** Nudges the sweeper to finish any pending link sweep pass. */
  kick(): void;
  /** Waits until no sweep work is in flight or pending. */
  drain(): Promise<void>;
  /** Stops scheduling further sweep slices before the kernel closes. */
  stop(): Promise<void>;
}

/** GR3 (d4): true only while the initial/parser-change/post-ST8 link sweep is unfinished (never during daily rounds). */
export async function isLinkSweepCatchingUp(tx: KernelReader): Promise<boolean> {
  const state = await tx.linkSweepState();
  return state.parser !== LINK_PARSER_FINGERPRINT || state.cursor !== "";
}

/**
 * GR3 (d4): runs one bounded sweep slice under `STORE_WRITE_LOCK` (`CL3`).
 * Returns `null` when `store['link_parser']` already matches and `store['link_sweep_cursor']` is empty.
 */
export async function runLinkSweepSlice(
  kernel: Kernel,
  opts: {
    atomLimit?: number;
    maxDocBytes?: number;
    maxLinks?: number;
    parserFingerprint?: string;
    onlyId?: Id;
    onBatch?: (info: {
      ids: readonly Id[];
      hasMore: boolean;
      sweepingMark: string;
      prevParser: string | null;
      prevCursor: string;
    }) => void;
    now?: () => number;
    tryNow?: boolean;
  } = {},
): Promise<LinkSweepSliceResult | null> {
  const atomLimit = Math.min(1_000, opts.atomLimit ?? LINK_SWEEP_ATOM_LIMIT);
  const maxDocBytes = opts.maxDocBytes ?? LINK_SWEEP_DOC_BYTES_MAX;
  const maxLinks = opts.maxLinks ?? LINK_SWEEP_LINKS_MAX;
  const fingerprint = opts.parserFingerprint ?? LINK_PARSER_FINGERPRINT;
  const nowMs = (opts.now ?? Date.now)();
  const t0 = performance.now();

  const runTx = opts.tryNow ? kernel.tryTransaction.bind(kernel) : kernel.transaction.bind(kernel);
  return await runTx(async tx => {
    const sweepingMark = `sweeping:${fingerprint}`;
    let batchIds: Id[];
    let hasMore = false;
    let nextCursor = "";

    if (opts.onlyId !== undefined) {
      batchIds = [opts.onlyId];
    } else {
      const state = await tx.linkSweepState();
      if (state.parser === fingerprint && state.cursor === "") return null;

      const resumingSame = state.parser === sweepingMark;
      // When starting a sweep due to missing/changed parser fingerprint, reset cursor cleanly;
      // when resuming the same unfinished sweep pass, continue strictly after `state.cursor`.
      const afterId = resumingSame ? state.cursor : "";
      const rawRows = await tx.atomsForLinkSweep(afterId, atomLimit + 1);
      if (rawRows.length === 0) {
        await tx.setLinkSweepState({ parser: fingerprint, cursor: "" });
        return { examined: 0, backfilled: 0, resolved: 0, pending: 0, done: true, elapsedMs: performance.now() - t0 };
      }

      batchIds = [];
      let docBytesUsed = 0;
      for (const row of rawRows) {
        if (batchIds.length >= atomLimit) break;
        if (batchIds.length > 0 && docBytesUsed + row.doc_bytes > maxDocBytes) break;
        batchIds.push(row.id);
        docBytesUsed += row.doc_bytes;
      }
      hasMore = rawRows.length > batchIds.length;
      nextCursor = hasMore ? batchIds[batchIds.length - 1]! : "";
      opts.onBatch?.({ ids: batchIds, hasMore, sweepingMark, prevParser: state.parser, prevCursor: state.cursor });
    }

    const atoms = await tx.getMany(batchIds);
    const authors = await tx.textAuthorsByIds(batchIds);
    const existingAllEdges = await tx.edgesFrom(batchIds);
    const existingAllPending = await tx.pendingLinksFrom(batchIds);
    const baseCtx = await loadEligibility(tx);
    const mdTypes = new Set(await tx.markdownTypeNames());

    const edgesByFrom = new Map<Id, EdgeRow[]>();
    const pendingByFrom = new Map<Id, Set<string>>();
    const existingTargetIds = new Set<Id>();
    for (const e of existingAllEdges) {
      let list = edgesByFrom.get(e.from_id);
      if (list === undefined) {
        list = [];
        edgesByFrom.set(e.from_id, list);
      }
      list.push(e);
      if (e.kind === "link" || e.kind === "quote" || e.kind === "supersedes") existingTargetIds.add(e.to_id);
    }
    for (const p of existingAllPending) {
      let set = pendingByFrom.get(p.from_id);
      if (set === undefined) {
        set = new Set();
        pendingByFrom.set(p.from_id, set);
      }
      set.add(p.key);
    }

    const targetPlaces = existingTargetIds.size > 0 ? await tx.places([...existingTargetIds]) : new Map<Id, Place>();
    const eligibleTargets = new Set<Id>();
    for (const [id, p] of targetPlaces) {
      if (await isEligiblePlace(baseCtx, { id: p.id, path: asPathArray(p.path), type: p.type, name: p.name })) {
        eligibleTargets.add(id);
      }
    }

    const deleteEdges: { from_id: Id; kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
    const insertEdges: { from_id: Id; kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
    const deletePending: { from_id: Id; key: string }[] = [];
    const insertPending: { from_id: Id; key: string }[] = [];

    // Collect effective `(textBy, textVia)` pairs across eligible notes so one batch validates all users/agents.
    interface SweepNote {
      atom: Atom;
      text: string | null;
      parsed: ParsedLink[] | null;
      parsedQuotes: ParsedQuote[] | null;
      parsedSupersedes: ParsedSupersedesTarget[];
      effectiveBy: string | null;
      effectiveVia: string | null;
      needsBackfill: boolean;
      existingLinks: EdgeRow[];
      existingLinkByKey: Map<string, Id>;
      existingQuotes: EdgeRow[];
      existingQuoteByKey: Map<string, Id>;
      existingSupersedes: EdgeRow[];
      existingSupByKey: Map<string, Id>;
      existingPending: Set<string>;
    }
    const eligibleNotes: SweepNote[] = [];
    const authorPairs: { textBy: Id; textVia: Id | null }[] = [];

    for (const atom of atoms) {
      const existing = edgesByFrom.get(atom.id) ?? [];
      const existingPend = pendingByFrom.get(atom.id) ?? new Set<string>();
      const eligible = await isEligiblePlace(baseCtx, { id: atom.id, path: atom.path, type: atom.type, name: atom.name });
      if (!eligible) {
        for (const e of existing) deleteEdges.push({ from_id: atom.id, kind: e.kind, anchor_key: e.anchor_key, to_id: e.to_id });
        for (const k of existingPend) deletePending.push({ from_id: atom.id, key: k });
        continue;
      }

      const text = typeof atom.doc.text === "string" ? atom.doc.text : null;
      const auth = authors.get(atom.id);
      // Security invariant #1: strict SQL/JS `=== null` (NEVER falsy `!text_by`, so system `""` cannot be laundered).
      // Textless notes never fall back to `updated_by` for link/supersedes resolution.
      const isNullAuthor = auth !== undefined && auth.text_by === null;
      const needsBackfill = text !== null && isNullAuthor;
      let effectiveBy: string | null = null;
      let effectiveVia: string | null = null;
      if (auth !== undefined && text !== null) {
        if (isNullAuthor) {
          // Security invariants #2 & #3: copy `updated_via` verbatim with `updated_by`; null/empty becomes `("", null)`.
          effectiveBy = auth.updated_by !== null && auth.updated_by !== "" ? auth.updated_by : "";
          effectiveVia = effectiveBy !== "" ? auth.updated_via : null;
        } else {
          effectiveBy = auth.text_by;
          effectiveVia = auth.text_via;
        }
      }
      if (effectiveBy !== null && effectiveBy !== "") {
        authorPairs.push({ textBy: effectiveBy, textVia: effectiveVia });
      }

      const existingLinks: EdgeRow[] = [];
      const existingLinkByKey = new Map<string, Id>();
      const existingQuotes: EdgeRow[] = [];
      const existingQuoteByKey = new Map<string, Id>();
      const existingSupersedes: EdgeRow[] = [];
      const existingSupByKey = new Map<string, Id>();
      for (const e of existing) {
        if (e.kind === "link") {
          existingLinks.push(e);
          if (eligibleTargets.has(e.to_id)) {
            const fk = fold(e.anchor_key);
            if (!existingLinkByKey.has(fk)) existingLinkByKey.set(fk, e.to_id);
          }
        } else if (e.kind === "quote") {
          existingQuotes.push(e);
          if (eligibleTargets.has(e.to_id)) {
            const fk = fold(e.anchor_key);
            if (!existingQuoteByKey.has(fk)) existingQuoteByKey.set(fk, e.to_id);
          }
        } else if (e.kind === "supersedes") {
          existingSupersedes.push(e);
          if (eligibleTargets.has(e.to_id)) {
            const fk = fold(e.anchor_key);
            if (!existingSupByKey.has(fk)) existingSupByKey.set(fk, e.to_id);
          }
        }
      }

      const isMd = mdTypes.has(atom.type);
      eligibleNotes.push({
        atom,
        text,
        parsed: text !== null ? extractLinks(text) : null,
        parsedQuotes: text !== null && isMd ? extractQuotedTitles(text) : null,
        parsedSupersedes: text !== null && isMd ? extractSupersedesTargets(atom.doc) : [],
        effectiveBy,
        effectiveVia,
        needsBackfill,
        existingLinks,
        existingLinkByKey,
        existingQuotes,
        existingQuoteByKey,
        existingSupersedes,
        existingSupByKey,
        existingPending: existingPend,
      });
    }

    const authorInfo =
      authorPairs.length > 0 ? await loadLiveAuthors(tx, baseCtx, authorPairs, nowMs) : null;

    // Finalize backfill rows (deleted/missing `updated_by` user permanently becomes `("", null)`).
    const backfillRows: { id: Id; text_by: string; text_via: string | null }[] = [];
    for (const n of eligibleNotes) {
      if (!n.needsBackfill) continue;
      if (n.effectiveBy !== null && n.effectiveBy !== "" && authorInfo?.existingUsers.has(n.effectiveBy)) {
        backfillRows.push({ id: n.atom.id, text_by: n.effectiveBy, text_via: n.effectiveVia });
      } else {
        backfillRows.push({ id: n.atom.id, text_by: "", text_via: null });
      }
    }

    // Group notes eligible to resolve new links by valid live `(effectiveBy, effectiveVia)`.
    const groupByAuthor = new Map<string, SweepNote[]>();
    const desiredEdgesByNote = new Map<Id, Map<string, Id>>();
    const desiredQuotesByNote = new Map<Id, Map<string, Id>>();
    const desiredSupByNote = new Map<Id, Map<string, Id>>();
    const desiredPendingByNote = new Map<Id, Set<string>>();

    for (const n of eligibleNotes) {
      const desiredEdges = new Map<string, Id>();
      const desiredQuotes = new Map<string, Id>();
      const desiredSup = new Map<string, Id>();
      const desiredPending = new Set<string>();
      desiredEdgesByNote.set(n.atom.id, desiredEdges);
      desiredQuotesByNote.set(n.atom.id, desiredQuotes);
      desiredSupByNote.set(n.atom.id, desiredSup);
      desiredPendingByNote.set(n.atom.id, desiredPending);

      if (n.parsed !== null) {
        for (const link of n.parsed) {
          if (desiredEdges.size >= EDGE_CAP_PER_KIND) break;
          const kept = n.existingLinkByKey.get(link.key);
          if (kept !== undefined && kept !== n.atom.id) {
            desiredEdges.set(link.key, kept);
          }
        }
      }
      if (n.parsedQuotes !== null) {
        for (const q of n.parsedQuotes) {
          const kept = n.existingQuoteByKey.get(q.key);
          if (kept !== undefined && kept !== n.atom.id) {
            desiredQuotes.set(q.key, kept);
          }
        }
      }
      for (const s of n.parsedSupersedes) {
        if (desiredSup.size >= SUPERSEDES_MAX_PER_ATOM) break;
        const kept = n.existingSupByKey.get(s.key);
        if (kept !== undefined && kept !== n.atom.id) {
          desiredSup.set(s.key, kept);
        }
      }
      const queueUnresolvedAsPending = () => {
        if (n.effectiveBy === null || n.effectiveBy === "") return;
        if (!authorInfo?.existingUsers.has(n.effectiveBy)) return;
        if (n.parsed !== null) {
          for (const link of n.parsed) {
            if (desiredEdges.size >= EDGE_CAP_PER_KIND) break;
            if (!desiredEdges.has(link.key)) desiredPending.add(link.key);
          }
        }
        for (const s of n.parsedSupersedes) {
          if (desiredSup.size >= SUPERSEDES_MAX_PER_ATOM) break;
          if (!desiredSup.has(s.key)) desiredPending.add(s.key);
        }
      };
      if (n.effectiveBy === null || n.effectiveBy === "" || authorInfo === null) {
        queueUnresolvedAsPending();
        continue;
      }
      const authorKey = `${n.effectiveBy}\0${n.effectiveVia ?? ""}`;
      if (!authorInfo.askerByAuthor.has(authorKey)) {
        queueUnresolvedAsPending();
        continue;
      }
      let list = groupByAuthor.get(authorKey);
      if (list === undefined) {
        list = [];
        groupByAuthor.set(authorKey, list);
      }
      list.push(n);
    }

    let linksBudgetUsed = 0;
    const nameEntries: NameLinkEntry[] = [];
    const nameEntryNotes: SweepNote[] = [];
    const nameEntryKind: ("link" | "supersedes")[] = [];
    const quoteEligibleByNoteId = new Map<
      Id,
      {
        note: SweepNote;
        asker: NonNullable<typeof authorInfo>["askerByAuthor"] extends Map<string, infer V> ? V : never;
        ctx: NonNullable<typeof authorInfo>["userCtx"];
        authorKey: string;
      }
    >();
    const pathJobs: {
      note: SweepNote;
      kind: "link" | "supersedes";
      asker: NonNullable<typeof authorInfo>["askerByAuthor"] extends Map<string, infer V> ? V : never;
      ctx: NonNullable<typeof authorInfo>["userCtx"];
      links: ParsedLink[];
    }[] = [];

    if (authorInfo !== null) {
      for (const [authorKey, list] of groupByAuthor) {
        const asker = authorInfo.askerByAuthor.get(authorKey)!;
        const ctx = asker.agent !== undefined ? authorInfo.agentCtx : authorInfo.userCtx;
        const permsMap = await tx.canMany(asker.user, ["atom.get", "atom.edit"], list.map(n => n.atom.id));
        const scopeCache = new Map<Id, boolean>();
        for (const n of list) {
          const ok = await canWriteLinksForAtom(tx, asker, n.atom, ctx, {
            checkAccess: true,
            precheckedPerms: permsMap.get(n.atom.id) ?? new Set(),
            scopeCache,
          });
          const desiredEdges = desiredEdgesByNote.get(n.atom.id)!;
          const desiredQuotes = desiredQuotesByNote.get(n.atom.id)!;
          const desiredSup = desiredSupByNote.get(n.atom.id)!;
          const desiredPending = desiredPendingByNote.get(n.atom.id)!;
          if (!ok) {
            if (n.parsed !== null) {
              for (const link of n.parsed) {
                if (desiredEdges.size >= EDGE_CAP_PER_KIND) break;
                if (!desiredEdges.has(link.key)) desiredPending.add(link.key);
              }
            }
            for (const s of n.parsedSupersedes) {
              if (desiredSup.size >= SUPERSEDES_MAX_PER_ATOM) break;
              if (!desiredSup.has(s.key)) desiredPending.add(s.key);
            }
            continue;
          }
          const notePaths: ParsedLink[] = [];
          if (n.parsed !== null) {
            for (const link of n.parsed) {
              if (desiredEdges.has(link.key)) continue;
              if (desiredEdges.size + notePaths.length >= EDGE_CAP_PER_KIND) break;
              if (linksBudgetUsed >= maxLinks) {
                desiredPending.add(link.key);
                continue;
              }
              linksBudgetUsed++;
              if (link.isPath) {
                notePaths.push(link);
              } else {
                nameEntries.push({ note: n.atom, link, asker, ctx, authorKey });
                nameEntryNotes.push(n);
                nameEntryKind.push("link");
              }
            }
          }
          if (notePaths.length > 0) {
            pathJobs.push({ note: n, kind: "link", asker, ctx, links: notePaths });
          }

          const supPaths: ParsedLink[] = [];
          for (const s of n.parsedSupersedes) {
            if (desiredSup.has(s.key)) continue;
            if (desiredSup.size + supPaths.length >= SUPERSEDES_MAX_PER_ATOM) break;
            if (linksBudgetUsed >= maxLinks) {
              desiredPending.add(s.key);
              continue;
            }
            linksBudgetUsed++;
            const asLink: ParsedLink = { key: s.key, target: s.target, isPath: s.isPath, kind: "wiki" };
            if (s.isPath) {
              supPaths.push(asLink);
            } else {
              nameEntries.push({ note: n.atom, link: asLink, asker, ctx, authorKey });
              nameEntryNotes.push(n);
              nameEntryKind.push("supersedes");
            }
          }
          if (supPaths.length > 0) {
            pathJobs.push({ note: n, kind: "supersedes", asker, ctx, links: supPaths });
          }

          if (n.parsedQuotes !== null && n.parsedQuotes.length > 0) {
            quoteEligibleByNoteId.set(n.atom.id, { note: n, asker, ctx, authorKey });
          }
        }
      }
    }

    if (nameEntries.length > 0) {
      const resolved = await resolveNameLinksBatch(tx, nameEntries);
      for (let i = 0; i < nameEntries.length; i++) {
        const note = nameEntryNotes[i]!;
        const kind = nameEntryKind[i]!;
        const key = nameEntries[i]!.link.key;
        const toId = resolved[i]!;
        const desiredEdges = desiredEdgesByNote.get(note.atom.id)!;
        const desiredSup = desiredSupByNote.get(note.atom.id)!;
        const desiredPending = desiredPendingByNote.get(note.atom.id)!;
        if (kind === "link") {
          if (toId !== null && toId !== note.atom.id && desiredEdges.size < EDGE_CAP_PER_KIND) {
            desiredEdges.set(key, toId);
          } else {
            desiredPending.add(key);
          }
        } else {
          if (toId === note.atom.id) {
            // GR10: self-naming is ignored and must not be queued as pending.
          } else if (toId !== null && desiredSup.size < SUPERSEDES_MAX_PER_ATOM) {
            desiredSup.set(key, toId);
          } else {
            desiredPending.add(key);
          }
        }
      }
    }

    // GR9: resolve quoted titles in `batchIds` order with their own per-slice budget so links/supersedes
    // and cross-note Round-2 candidate overflows can never silently drop quotes past the sweep cursor.
    let quoteCutoffId: Id | null = null;
    if (quoteEligibleByNoteId.size > 0) {
      const maxQuotes = maxLinks;
      const quoteEntries: NameLinkEntry[] = [];
      const quoteEntryNoteIds: Id[] = [];
      let quoteNotesAdded = 0;
      const batchIndexById = new Map<Id, number>();
      for (let idx = 0; idx < batchIds.length; idx++) batchIndexById.set(batchIds[idx]!, idx);

      for (let idx = 0; idx < batchIds.length; idx++) {
        const id = batchIds[idx]!;
        const item = quoteEligibleByNoteId.get(id);
        if (item === undefined) continue;
        const desiredQuotes = desiredQuotesByNote.get(id)!;
        const uncached = item.note.parsedQuotes!.filter(q => !desiredQuotes.has(q.key));
        if (uncached.length === 0) continue;
        if (quoteNotesAdded > 0 && quoteEntries.length + uncached.length > maxQuotes) {
          quoteCutoffId = batchIds[idx - 1]!;
          break;
        }
        for (const q of uncached) {
          quoteEntries.push({
            note: item.note.atom,
            link: { key: q.key, target: q.target, isPath: false, kind: "wiki" },
            asker: item.asker,
            ctx: item.ctx,
            authorKey: item.authorKey,
          });
          quoteEntryNoteIds.push(id);
        }
        quoteNotesAdded++;
      }

      if (quoteEntries.length > 0) {
        let quoteOverflow: number[] = [];
        const quoteResolved = await resolveNameLinksBatch(tx, quoteEntries, {
          onRound2Overflow: indices => {
            quoteOverflow = [...indices];
          },
        });

        if (quoteOverflow.length > 0) {
          const overflowByNote = new Map<Id, number[]>();
          for (const entryIdx of quoteOverflow) {
            const nid = quoteEntryNoteIds[entryIdx]!;
            let arr = overflowByNote.get(nid);
            if (arr === undefined) {
              arr = [];
              overflowByNote.set(nid, arr);
            }
            arr.push(entryIdx);
          }
          const MAX_R2_RETRIES_PER_SLICE = 4;
          let retriesDone = 0;
          const orderedOverflowIds = batchIds.filter(id => overflowByNote.has(id));
          for (const nid of orderedOverflowIds) {
            if (quoteCutoffId !== null && nid > quoteCutoffId) break;
            const noteIdx = batchIndexById.get(nid)!;
            if (retriesDone >= MAX_R2_RETRIES_PER_SLICE) {
              quoteCutoffId = batchIds[noteIdx - 1]!;
              break;
            }
            retriesDone++;
            const entryIndices = overflowByNote.get(nid)!;
            const subEntries = entryIndices.map(k => quoteEntries[k]!);
            let subOverflow: number[] = [];
            const subRes = await resolveNameLinksBatch(tx, subEntries, {
              onRound2Overflow: indices => {
                subOverflow = [...indices];
              },
            });
            for (let j = 0; j < entryIndices.length; j++) {
              quoteResolved[entryIndices[j]!] = subRes[j]!;
            }
            if (subOverflow.length > 0 && subEntries.length > 1) {
              // Single note itself overflowed Round 2 (bounded by `<= QUOTE_MAX_PER_ATOM = 64`):
              // retry each overflow quote individually and rewind after this note so slice time stays bounded.
              for (const subIdx of subOverflow) {
                const oneRes = await resolveNameLinksBatch(tx, [subEntries[subIdx]!]);
                quoteResolved[entryIndices[subIdx]!] = oneRes[0]!;
              }
              if (noteIdx < batchIds.length - 1) {
                quoteCutoffId = nid;
                break;
              }
            }
          }
        }

        for (let i = 0; i < quoteEntries.length; i++) {
          const nid = quoteEntryNoteIds[i]!;
          if (quoteCutoffId !== null && nid > quoteCutoffId) continue;
          const toId = quoteResolved[i]!;
          // GR9: unmatched/ambiguous quoted titles are NEVER written to `atom_link_pending`.
          if (toId !== null && toId !== nid) {
            desiredQuotesByNote.get(nid)!.set(quoteEntries[i]!.link.key, toId);
          }
        }
      }
    }

    for (const job of pathJobs) {
      if (quoteCutoffId !== null && job.note.atom.id > quoteCutoffId) continue;
      const budget: LinkBudget = { looksUsed: 0 };
      const res = await resolvePathLinks(tx, job.asker, job.ctx, job.note.atom, job.links, budget);
      const desiredPending = desiredPendingByNote.get(job.note.atom.id)!;
      if (job.kind === "link") {
        const desiredEdges = desiredEdgesByNote.get(job.note.atom.id)!;
        for (const [k, toId] of res.resolved) {
          if (toId !== job.note.atom.id && desiredEdges.size < EDGE_CAP_PER_KIND) desiredEdges.set(k, toId);
        }
      } else {
        const desiredSup = desiredSupByNote.get(job.note.atom.id)!;
        for (const [k, toId] of res.resolved) {
          if (toId !== job.note.atom.id && desiredSup.size < SUPERSEDES_MAX_PER_ATOM) desiredSup.set(k, toId);
        }
      }
      for (const k of res.pending) desiredPending.add(k);
    }

    // Diff `'link'`, `'quote'`, `'supersedes'` edges and pending rows for every eligible note up to `quoteCutoffId`.
    const committedNotes =
      quoteCutoffId !== null ? eligibleNotes.filter(n => n.atom.id <= quoteCutoffId!) : eligibleNotes;
    const committedBackfillRows =
      quoteCutoffId !== null ? backfillRows.filter(r => r.id <= quoteCutoffId!) : backfillRows;
    let resolvedCount = 0;
    let pendingCount = 0;
    for (const n of committedNotes) {
      const diffKind = (kind: EdgeKind, existing: readonly EdgeRow[], desired: ReadonlyMap<string, Id>) => {
        const prevByKey = new Map<string, Id>();
        for (const e of existing) {
          prevByKey.set(e.anchor_key, e.to_id);
          if (desired.get(e.anchor_key) !== e.to_id) {
            deleteEdges.push({ from_id: n.atom.id, kind, anchor_key: e.anchor_key, to_id: e.to_id });
          }
        }
        for (const [k, toId] of desired) {
          if (prevByKey.get(k) !== toId) {
            insertEdges.push({ from_id: n.atom.id, kind, anchor_key: k, to_id: toId });
            resolvedCount++;
          }
        }
      };
      diffKind("link", n.existingLinks, desiredEdgesByNote.get(n.atom.id)!);
      diffKind("quote", n.existingQuotes, desiredQuotesByNote.get(n.atom.id)!);
      diffKind("supersedes", n.existingSupersedes, desiredSupByNote.get(n.atom.id)!);
      const desiredPending = desiredPendingByNote.get(n.atom.id)!;
      for (const k of n.existingPending) {
        if (!desiredPending.has(k)) deletePending.push({ from_id: n.atom.id, key: k });
      }
      for (const k of desiredPending) {
        if (!n.existingPending.has(k)) {
          insertPending.push({ from_id: n.atom.id, key: k });
          pendingCount++;
        }
      }
    }

    // Sync `'ref'` and `'trigger'` edges for eligible notes under one shared `remembering` cache.
    await remembering(tx, async () => {
      const refCache: RefRuleCache = new Map();
      const trigCtx = makeTriggerLookupCtx();
      for (const n of committedNotes) {
        const existing = edgesByFrom.get(n.atom.id) ?? [];
        const prevRef = new Set(existing.filter(e => e.kind === "ref").map(e => e.to_id));
        const prevTrig = new Set(existing.filter(e => e.kind === "trigger").map(e => e.to_id));
        const nextRef = new Set(await collectRefTargets(tx, baseCtx, n.atom, refCache));
        const nextTrig = new Set(await collectTriggerTargets(tx, baseCtx, n.atom, trigCtx));
        for (const toId of prevRef) {
          if (!nextRef.has(toId)) deleteEdges.push({ from_id: n.atom.id, kind: "ref", anchor_key: "", to_id: toId });
        }
        for (const toId of nextRef) {
          if (!prevRef.has(toId)) insertEdges.push({ from_id: n.atom.id, kind: "ref", anchor_key: "", to_id: toId });
        }
        for (const toId of prevTrig) {
          if (!nextTrig.has(toId)) deleteEdges.push({ from_id: n.atom.id, kind: "trigger", anchor_key: "", to_id: toId });
        }
        for (const toId of nextTrig) {
          if (!prevTrig.has(toId)) insertEdges.push({ from_id: n.atom.id, kind: "trigger", anchor_key: "", to_id: toId });
        }
      }
    });

    await tx.backfillTextAuthors(committedBackfillRows);
    await tx.applyBulkEdgeOps({ deleteEdges, insertEdges, deletePending, insertPending });

    const effectiveHasMore = hasMore || quoteCutoffId !== null;
    const effectiveCursor = quoteCutoffId !== null ? quoteCutoffId : nextCursor;
    if (opts.onlyId === undefined) {
      if (effectiveHasMore) {
        await tx.setLinkSweepState({ parser: sweepingMark, cursor: effectiveCursor });
      } else {
        await tx.setLinkSweepState({ parser: fingerprint, cursor: "" });
      }
    }

    return {
      examined: quoteCutoffId !== null ? batchIds.filter(id => id <= quoteCutoffId!).length : batchIds.length,
      backfilled: committedBackfillRows.length,
      resolved: resolvedCount,
      pending: pendingCount,
      done: !effectiveHasMore,
      elapsedMs: performance.now() - t0,
    };
  });
}

/**
 * GR3 (d4), DI14: background link sweeper matching `src/server/search/sweep.ts`.
 * Checks `linkSweepState()` once on startup and drains slices until finished; zero timers at idle.
 */
export function openLinkSweeper(
  kernel: Kernel,
  log: Log,
  opts: {
    atomLimit?: number;
    maxDocBytes?: number;
    maxLinks?: number;
    parserFingerprint?: string;
    now?: () => number;
  } = {},
): LinkSweeper {
  let stopped = false;
  let running = false;
  let again = false;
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

  const fingerprint = opts.parserFingerprint ?? LINK_PARSER_FINGERPRINT;
  const run = async (): Promise<void> => {
    running = true;
    let illnessBackoffMs = BUSY_WAIT_MS;
    let illnessLogged = false;
    const logIllness = (msg: string, err: unknown) => {
      if (!illnessLogged) {
        illnessLogged = true;
        log.error(msg, err);
      }
    };
    const waitIllness = async () => {
      again = true;
      await pause(illnessBackoffMs);
      illnessBackoffMs = Math.min(ILLNESS_RETRY_MAX_MS, illnessBackoffMs * 2);
    };
    try {
      await pause(0);
      while (!stopped) {
        again = false;
        let batchInfo: {
          ids: readonly Id[];
          hasMore: boolean;
          sweepingMark: string;
          prevParser: string | null;
          prevCursor: string;
        } | null = null;
        let res: LinkSweepSliceResult | null = null;
        try {
          res = await runLinkSweepSlice(kernel, {
            atomLimit: opts.atomLimit,
            maxDocBytes: opts.maxDocBytes,
            maxLinks: opts.maxLinks,
            parserFingerprint: opts.parserFingerprint,
            onBatch: info => {
              batchInfo = info;
            },
            now: opts.now,
          });
          illnessBackoffMs = BUSY_WAIT_MS;
          illnessLogged = false;
        } catch (error) {
          if (error instanceof AtomError && error.code === "store.closed") break;
          if (error instanceof AtomError && error.code === "store.busy") {
            again = true;
            await pause(BUSY_WAIT_MS);
            continue;
          }
          if (isTransientStoreError(error)) {
            logIllness("link sweep waiting for store", error);
            await waitIllness();
            continue;
          }
          const info = batchInfo as {
            ids: readonly Id[];
            hasMore: boolean;
            sweepingMark: string;
            prevParser: string | null;
            prevCursor: string;
          } | null;
          if (info === null || info.ids.length === 0) {
            logIllness("link sweep slice failed", error);
            await waitIllness();
            continue;
          }
          // Isolate one atom at a time, skipping only if another atom in the slice passed
          // (or, for a 1-atom slice, if the CAS cursor write itself succeeds right after it).
          let passed = 0;
          let storeIll = false;
          let storeErr: unknown = error;
          const failedIds: Id[] = [];
          for (const id of info.ids) {
            if (stopped) return;
            try {
              await runLinkSweepSlice(kernel, {
                atomLimit: 1,
                maxDocBytes: opts.maxDocBytes,
                maxLinks: opts.maxLinks,
                parserFingerprint: opts.parserFingerprint,
                onlyId: id,
                now: opts.now,
              });
              passed++;
            } catch (singleErr) {
              if (singleErr instanceof AtomError && singleErr.code === "store.closed") return;
              if (isTransientStoreError(singleErr)) {
                storeIll = true;
                storeErr = singleErr;
                break;
              }
              failedIds.push(id);
            }
          }
          if (storeIll || (info.ids.length > 1 && passed === 0)) {
            logIllness("link sweep waiting for store", storeErr);
            await waitIllness();
            continue;
          }
          const lastId = info.ids[info.ids.length - 1]!;
          let casAdvanced = false;
          try {
            // Compare-and-set cursor only when parser and cursor still match what this batch read.
            casAdvanced = await kernel.transaction(async tx => {
              const cur = await tx.linkSweepState();
              if (cur.parser !== info.prevParser || cur.cursor !== info.prevCursor) return false;
              if (info.hasMore) {
                await tx.setLinkSweepState({ parser: info.sweepingMark, cursor: lastId });
              } else {
                await tx.setLinkSweepState({ parser: fingerprint, cursor: "" });
              }
              return true;
            });
          } catch (cursorErr) {
            if (cursorErr instanceof AtomError && cursorErr.code === "store.closed") break;
            logIllness("link sweep waiting for store", cursorErr);
            await waitIllness();
            continue;
          }
          if (casAdvanced) {
            for (const id of failedIds) log.error("link sweep skipped atom", { id });
          }
          illnessBackoffMs = BUSY_WAIT_MS;
          illnessLogged = false;
          if (!info.hasMore && !again) break;
          await pause(0);
          continue;
        }
        if ((res === null || res.done) && !again) break;
        const restMs = res === null ? 0 : Math.min(50, Math.max(0, Math.ceil(res.elapsedMs)));
        await pause(restMs);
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

  const unsubscribe = kernel.onLinkSweepNeeded(kick);
  // Startup check: finishes any sweep left unfinished or triggered by parser/ST8 change; zero timers when done.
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
