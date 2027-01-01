// GR1–GR3 (Format 18): orchestrates write-time `'link'`, `'ref'`, and `'trigger'` edge diffs,
// Bin restore (`to_id = ''` pending carry-over + missing/kept-out targets becoming pending), and
// Copy edge carry-over, and wake enqueueing (`d3b`). Background sweep and daily round belong to `d4`.

import type { Atom, Id, JsonObject } from "../../../contract/model";
import { wakeKeysOfName, type BinLinkRow, type EdgeKind } from "../../kernel/edges";
import type { BulkAtomInsert } from "../../kernel/format14";
import type { KernelWriter, Place } from "../../kernel/kernel";
import { extractLinks, type ParsedLink } from "../../kernel/links";
import { extractQuotedTitles } from "../../kernel/quotes";
import { SEPARATOR } from "../../kernel/rules";
import {
  extractSupersedesTargets,
  sameSupersedesTargets,
  SUPERSEDES_MAX_PER_ATOM,
} from "../../shared/supersedes";
import type { Asker } from "../asker";
import { remembering } from "../types/read";
import { collectRefTargets, collectTriggerTargets, diffKindTargets, makeTriggerLookupCtx, type RefRuleCache } from "./refs";
import { resolveNameLinks } from "./resolve-names";
import { resolvePathLinks } from "./resolve-paths";
import {
  asPathArray,
  canWriteLinksForAtom,
  COPY_LINK_CHECK_MAX,
  docNonTextChanged,
  filterVisibleCandidates,
  FOLDER_FOLDED_LIMIT,
  FOLDER_SCAN_PER_PARENT,
  FOLDER_SCAN_TOTAL,
  GLOBAL_ROUND1_PER_KEY,
  isEligiblePlace,
  LINK_CLOSED_MAX,
  LINK_LOOKS_MAX,
  LINK_VISIBLE_MAX,
  loadEligibility,
  type EligibilityCtx,
  type LinkBudget,
} from "./shared";

export {
  COPY_LINK_CHECK_MAX,
  FOLDER_FOLDED_LIMIT,
  FOLDER_SCAN_PER_PARENT,
  FOLDER_SCAN_TOTAL,
  GLOBAL_ROUND1_PER_KEY,
  LINK_CLOSED_MAX,
  LINK_LOOKS_MAX,
  LINK_VISIBLE_MAX,
};

/**
 * GR1–GR3 (Format 18): synchronizes `'link'`, `'ref'`, and `'trigger'` edges (and `atom_link_pending`)
 * inside the active write transaction. Returns before any SQL call when nothing relevant changed.
 */
export async function syncAtomEdgesOnSave(
  tx: KernelWriter,
  asker: Asker,
  atom: Atom,
  opts: {
    prevDoc: JsonObject | null;
    prevType: string | null;
    prevConfig?: JsonObject | null;
    forceLinkSync?: boolean;
  },
): Promise<void> {
  const nextText = typeof atom.doc.text === "string" ? atom.doc.text : null;
  const prevText = opts.prevDoc !== null && typeof opts.prevDoc.text === "string" ? opts.prevDoc.text : null;
  const typeChanged = opts.prevType !== null && atom.type !== opts.prevType;
  const textChanged = opts.prevDoc === null || opts.forceLinkSync === true || nextText !== prevText;
  const nextSupersedes = extractSupersedesTargets(atom.doc);
  const prevSupersedes = opts.prevDoc !== null ? extractSupersedesTargets(opts.prevDoc) : [];
  const supersedesChanged =
    opts.prevDoc === null ||
    opts.forceLinkSync === true ||
    typeChanged ||
    !sameSupersedesTargets(nextSupersedes, prevSupersedes);
  const docOrTypeChanged =
    opts.prevDoc === null ||
    opts.forceLinkSync === true ||
    typeChanged ||
    opts.prevConfig !== undefined ||
    docNonTextChanged(atom.doc, opts.prevDoc);

  if (!textChanged && !supersedesChanged && !docOrTypeChanged) return;

  const ctx = await loadEligibility(tx, asker);
  if (!(await canWriteLinksForAtom(tx, asker, atom, ctx))) {
    return;
  }

  const mdTypes =
    textChanged || supersedesChanged || typeChanged
      ? new Set(await tx.markdownTypeNames())
      : null;
  const isMd = mdTypes !== null && mdTypes.has(atom.type);
  const wasMd = mdTypes !== null && opts.prevType !== null && mdTypes.has(opts.prevType);
  const needLinkSync = textChanged || (typeChanged && (isMd || wasMd));
  const textAppeared = prevText === null && nextText !== null;
  const needSupSync =
    isMd || wasMd ? supersedesChanged || (isMd && textAppeared && nextSupersedes.length > 0) : false;

  const deleteEdges: { kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
  const insertEdges: { kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
  const deletePending: string[] = [];
  const insertPending: string[] = [];

  if (needLinkSync || needSupSync) {
    const allExisting = await tx.edgesFrom([atom.id]);
    const existingLinks = allExisting.filter(e => e.kind === "link");
    const existingQuotes = allExisting.filter(e => e.kind === "quote");
    const existingSupersedes = allExisting.filter(e => e.kind === "supersedes");
    const existingPending = await tx.pendingLinksFrom([atom.id]);

    const existingLinkByKey = new Map<string, Id>();
    for (const e of existingLinks) existingLinkByKey.set(e.anchor_key, e.to_id);
    const existingQuoteByKey = new Map<string, Id>();
    for (const e of existingQuotes) existingQuoteByKey.set(e.anchor_key, e.to_id);
    const existingSupByKey = new Map<string, Id>();
    for (const e of existingSupersedes) existingSupByKey.set(e.anchor_key, e.to_id);
    const existingPendingSet = new Set(existingPending.map(p => p.key));

    const budget: LinkBudget = { looksUsed: 0 };
    const desiredLinks = new Map<string, Id>();
    const desiredQuotes = new Map<string, Id>();
    const desiredSupersedes = new Map<string, Id>();
    const desiredPending = new Set<string>();

    // Priority order sharing one candidate budget: link -> supersedes -> quote.
    if (needLinkSync) {
      if (nextText !== null) {
        const parsed = extractLinks(nextText);
        const nameLinks: ParsedLink[] = [];
        const pathLinks: ParsedLink[] = [];
        for (const link of parsed) {
          if (existingLinkByKey.has(link.key)) {
            // GR2: unchanged anchor keeps its existing target whoever saves (no rights check, non-leaking).
            desiredLinks.set(link.key, existingLinkByKey.get(link.key)!);
          } else if (link.isPath) {
            pathLinks.push(link);
          } else {
            nameLinks.push(link);
          }
        }
        const nameRes = await resolveNameLinks(tx, asker, ctx, atom, nameLinks, budget);
        for (const [k, id] of nameRes.resolved) {
          if (id !== atom.id) desiredLinks.set(k, id);
        }
        for (const k of nameRes.pending) desiredPending.add(k);

        const pathRes = await resolvePathLinks(tx, asker, ctx, atom, pathLinks, budget);
        for (const [k, id] of pathRes.resolved) {
          if (id !== atom.id) desiredLinks.set(k, id);
        }
        for (const k of pathRes.pending) desiredPending.add(k);
      }
    } else {
      for (const e of existingLinks) desiredLinks.set(e.anchor_key, e.to_id);
      if (nextText !== null) {
        for (const link of extractLinks(nextText)) {
          if (existingPendingSet.has(link.key)) desiredPending.add(link.key);
        }
      }
    }

    if (needSupSync) {
      if (isMd && nextText !== null) {
        const supNameLinks: ParsedLink[] = [];
        const supPathLinks: ParsedLink[] = [];
        for (const s of nextSupersedes) {
          if (desiredSupersedes.size >= SUPERSEDES_MAX_PER_ATOM) break;
          if (existingSupByKey.has(s.key)) {
            desiredSupersedes.set(s.key, existingSupByKey.get(s.key)!);
          } else {
            const asLink: ParsedLink = { key: s.key, target: s.target, isPath: s.isPath, kind: "wiki" };
            if (s.isPath) supPathLinks.push(asLink);
            else supNameLinks.push(asLink);
          }
        }
        const supNameRes = await resolveNameLinks(tx, asker, ctx, atom, supNameLinks, budget);
        for (const [k, id] of supNameRes.resolved) {
          if (id !== atom.id) desiredSupersedes.set(k, id);
        }
        for (const k of supNameRes.pending) desiredPending.add(k);

        const supPathRes = await resolvePathLinks(tx, asker, ctx, atom, supPathLinks, budget);
        for (const [k, id] of supPathRes.resolved) {
          if (id !== atom.id) desiredSupersedes.set(k, id);
        }
        for (const k of supPathRes.pending) desiredPending.add(k);
      }
    } else if (isMd && nextText !== null) {
      for (const e of existingSupersedes) desiredSupersedes.set(e.anchor_key, e.to_id);
      for (const s of nextSupersedes) {
        if (existingPendingSet.has(s.key)) desiredPending.add(s.key);
      }
    }

    if (needLinkSync) {
      if (nextText !== null && isMd) {
        const parsedQuotes = extractQuotedTitles(nextText);
        const quoteLinks: ParsedLink[] = [];
        for (const q of parsedQuotes) {
          if (existingQuoteByKey.has(q.key)) {
            desiredQuotes.set(q.key, existingQuoteByKey.get(q.key)!);
          } else {
            quoteLinks.push({ key: q.key, target: q.target, isPath: false, kind: "wiki" });
          }
        }
        // GR9: unmatched/ambiguous quoted titles are NEVER written to `atom_link_pending`.
        const quoteRes = await resolveNameLinks(tx, asker, ctx, atom, quoteLinks, budget);
        for (const [k, id] of quoteRes.resolved) {
          if (id !== atom.id) desiredQuotes.set(k, id);
        }
      }
    } else if (isMd) {
      for (const e of existingQuotes) desiredQuotes.set(e.anchor_key, e.to_id);
    }

    const diffAnchorKind = (
      kind: EdgeKind,
      existing: readonly { anchor_key: string; to_id: Id }[],
      existingByKey: ReadonlyMap<string, Id>,
      desired: ReadonlyMap<string, Id>,
    ) => {
      for (const e of existing) {
        if (desired.get(e.anchor_key) !== e.to_id) {
          deleteEdges.push({ kind, anchor_key: e.anchor_key, to_id: e.to_id });
        }
      }
      for (const [key, toId] of desired) {
        if (existingByKey.get(key) !== toId) {
          insertEdges.push({ kind, anchor_key: key, to_id: toId });
        }
      }
    };

    diffAnchorKind("link", existingLinks, existingLinkByKey, desiredLinks);
    diffAnchorKind("supersedes", existingSupersedes, existingSupByKey, desiredSupersedes);
    diffAnchorKind("quote", existingQuotes, existingQuoteByKey, desiredQuotes);

    for (const p of existingPending) {
      if (!desiredPending.has(p.key)) deletePending.push(p.key);
    }
    for (const k of desiredPending) {
      if (!existingPendingSet.has(k)) insertPending.push(k);
    }
  }

  if (docOrTypeChanged) {
    await remembering(tx, async () => {
      const refTargets = await collectRefTargets(tx, ctx, atom);
      const refDiff = await diffKindTargets(tx, atom, "ref", refTargets);
      deleteEdges.push(...refDiff.del);
      insertEdges.push(...refDiff.ins);

      const trigTargets = await collectTriggerTargets(tx, ctx, atom, makeTriggerLookupCtx());
      const trigDiff = await diffKindTargets(tx, atom, "trigger", trigTargets);
      deleteEdges.push(...trigDiff.del);
      insertEdges.push(...trigDiff.ins);
    });
  }

  await tx.applyEdgeDiff({ fromId: atom.id, deleteEdges, insertEdges, deletePending, insertPending });
}

/** Converts `BulkAtomInsert` rows already in memory into `Atom` values without re-reading docs from the store. */
export function bulkInsertsToAtoms(bulk: readonly BulkAtomInsert[]): Atom[] {
  return bulk.map(a => ({
    id: a.id,
    parent_id: a.parent_id,
    path: a.path.split(SEPARATOR),
    name: a.name,
    type: a.type,
    system: a.system,
    doc: a.doc,
    config: a.config,
    urn: a.urn,
    revision: a.revision,
    created_at: a.created_at,
    updated_at: a.updated_at,
    created_by: a.created_by,
    updated_by: a.updated_by,
    ...(a.created_via !== null ? { created_via: a.created_via } : {}),
    ...(a.updated_via !== null ? { updated_via: a.updated_via } : {}),
  }));
}

/**
 * GR1–GR2 (Format 18): restores `bin_link` rows after Undo/Restore of `restoredAtoms`.
 * - `to_id === ""` (was waiting): restored to `atom_link_pending`.
 * - Outgoing anchor whose target is gone or kept-out: demoted to `atom_link_pending` (never dropped).
 * - Incoming anchor: restored only when `atom_link_pending(from_id, key)` still waits (deletes pending row).
 * - Re-syncs `'ref'` and `'trigger'` edges under one `remembering` cache, reading trigger roots lazily only if needed.
 */
export async function restoreBinLinks(
  tx: KernelWriter,
  restoredAtoms: readonly Atom[],
  savedLinks: readonly BinLinkRow[],
): Promise<void> {
  if (restoredAtoms.length === 0) return;
  const ctx = await loadEligibility(tx);
  const restoredById = new Map<Id, Atom>();
  for (const a of restoredAtoms) {
    if (await isEligiblePlace(ctx, { id: a.id, path: a.path, type: a.type, name: a.name })) {
      restoredById.set(a.id, a);
    }
  }

  const insertEdges: { from_id: Id; kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
  const deletePending: { from_id: Id; key: string }[] = [];
  const insertPending: { from_id: Id; key: string }[] = [];

  if (savedLinks.length > 0) {
    const extTargetIds = new Set<Id>();
    const extSourceIds = new Set<Id>();
    const incomingPairs: { from_id: Id; key: string }[] = [];

    for (const row of savedLinks) {
      if (row.to_id === "") continue;
      const fromRestored = restoredById.has(row.from_id);
      const toRestored = restoredById.has(row.to_id);
      if (fromRestored && !toRestored) extTargetIds.add(row.to_id);
      if (!fromRestored && toRestored) {
        extSourceIds.add(row.from_id);
        incomingPairs.push({ from_id: row.from_id, key: row.key });
      }
    }

    const placeLookupIds = [...new Set([...extTargetIds, ...extSourceIds])];
    const places = placeLookupIds.length > 0 ? await tx.places(placeLookupIds) : new Map<Id, Place>();
    const stillPending = incomingPairs.length > 0 ? await tx.pendingLinksExist(incomingPairs) : new Set<string>();

    for (const row of savedLinks) {
      const fromRestored = restoredById.has(row.from_id);
      const toRestored = restoredById.has(row.to_id);

      if (row.to_id === "") {
        if (fromRestored) insertPending.push({ from_id: row.from_id, key: row.key });
        continue;
      }

      if (fromRestored) {
        if (row.from_id === row.to_id) continue;
        if (toRestored) {
          insertEdges.push({ from_id: row.from_id, kind: "link", anchor_key: row.key, to_id: row.to_id });
        } else {
          const target = places.get(row.to_id);
          const ok =
            target !== undefined &&
            (await isEligiblePlace(ctx, { id: target.id, path: asPathArray(target.path), type: target.type, name: target.name }));
          if (ok) insertEdges.push({ from_id: row.from_id, kind: "link", anchor_key: row.key, to_id: row.to_id });
          else insertPending.push({ from_id: row.from_id, key: row.key });
        }
        continue;
      }

      if (toRestored) {
        const src = places.get(row.from_id);
        const srcOk =
          src !== undefined &&
          (await isEligiblePlace(ctx, { id: src.id, path: asPathArray(src.path), type: src.type, name: src.name }));
        if (srcOk && stillPending.has(`${row.from_id}\0${row.key}`)) {
          deletePending.push({ from_id: row.from_id, key: row.key });
          insertEdges.push({ from_id: row.from_id, kind: "link", anchor_key: row.key, to_id: row.to_id });
        }
      }
    }
  }

  const mdTypes = new Set(await tx.markdownTypeNames());
  const wakeKeys = new Set<string>();
  await remembering(tx, async () => {
    const refCache: RefRuleCache = new Map();
    const trigCtx = makeTriggerLookupCtx();
    for (const a of restoredById.values()) {
      for (const toId of await collectRefTargets(tx, ctx, a, refCache)) {
        insertEdges.push({ from_id: a.id, kind: "ref", anchor_key: "", to_id: toId });
      }
      for (const toId of await collectTriggerTargets(tx, ctx, a, trigCtx)) {
        insertEdges.push({ from_id: a.id, kind: "trigger", anchor_key: "", to_id: toId });
      }
      // GR10: `bin_link` stays `'link'`-only, so enqueue restored Markdown notes' `supersedes:`
      // keys into `atom_link_pending` + `link_wake` (resolved under live `text_by`/`text_via`).
      if (mdTypes.has(a.type) && typeof a.doc.text === "string") {
        for (const s of extractSupersedesTargets(a.doc)) {
          insertPending.push({ from_id: a.id, key: s.key });
          if (!s.isPath) wakeKeys.add(s.key);
        }
      }
    }
  });

  await tx.applyBulkEdgeOps({ insertEdges, deletePending, insertPending });

  if (restoredById.size > 0) {
    for (const a of restoredById.values()) {
      for (const k of wakeKeysOfName(a.name)) wakeKeys.add(k);
    }
    if (wakeKeys.size > 0) await tx.enqueueLinkWakes([...wakeKeys]);
  }
}

/**
 * GR2 (d3b): enqueues background wake rows for an eligible atom's folded name (and optional old
 * name on rename, plus stripped `.md` base). Performs zero inline resolution.
 */
export async function enqueueWakesForAtomNames(
  tx: KernelWriter,
  atom: Atom,
  opts?: { extraNames?: readonly string[]; ctx?: EligibilityCtx },
): Promise<number> {
  const keys = new Set<string>(wakeKeysOfName(atom.name));
  if (opts?.extraNames) {
    for (const name of opts.extraNames) {
      for (const k of wakeKeysOfName(name)) keys.add(k);
    }
  }
  if (keys.size === 0) return 0;
  const ctx = opts?.ctx ?? (await loadEligibility(tx));
  if (!(await isEligiblePlace(ctx, { id: atom.id, path: atom.path, type: atom.type, name: atom.name }))) {
    return 0;
  }
  return await tx.enqueueLinkWakes([...keys]);
}

/**
 * GR2 (Format 18): carries over `'link'` and pending links for a copied subtree, remapping
 * internal targets via `idMap` and checking up to `COPY_LINK_CHECK_MAX` distinct external targets
 * in one batched rights check (ineligible, unreadable, or over-bound targets become `atom_link_pending`).
 */
export async function copySubtreeEdges(
  tx: KernelWriter,
  asker: Asker,
  sourceIds: readonly Id[],
  idMap: ReadonlyMap<Id, Id>,
  copiedAtoms: readonly Atom[],
): Promise<void> {
  if (sourceIds.length === 0) return;
  const ctx = await loadEligibility(tx, asker);
  const eligibleCopied = new Set<Id>();
  for (const a of copiedAtoms) {
    if (await isEligiblePlace(ctx, { id: a.id, path: a.path, type: a.type, name: a.name })) {
      eligibleCopied.add(a.id);
    }
  }
  if (eligibleCopied.size === 0) return;

  const srcAll = await tx.edgesFrom(sourceIds);
  const srcAnchors = srcAll.filter(e => e.kind === "link" || e.kind === "quote" || e.kind === "supersedes");
  const srcPending = await tx.pendingLinksFrom(sourceIds);

  const extIds = new Set<Id>();
  for (const e of srcAnchors) {
    if (!idMap.has(e.to_id)) extIds.add(e.to_id);
  }
  const boundedExtIds = [...extIds].sort().slice(0, COPY_LINK_CHECK_MAX);
  const extPlaces = boundedExtIds.length > 0 ? await tx.places(boundedExtIds) : new Map<Id, Place>();
  const visExt = extPlaces.size > 0 ? await filterVisibleCandidates(tx, asker, ctx, [...extPlaces.values()]) : new Set<Id>();

  const insertEdges: { from_id: Id; kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
  const insertPending: { from_id: Id; key: string }[] = [];

  for (const e of srcAnchors) {
    const newFrom = idMap.get(e.from_id);
    if (newFrom === undefined || !eligibleCopied.has(newFrom)) continue;
    const mappedTo = idMap.get(e.to_id);
    if (mappedTo !== undefined) {
      if (mappedTo !== newFrom) {
        if (eligibleCopied.has(mappedTo)) {
          insertEdges.push({ from_id: newFrom, kind: e.kind, anchor_key: e.anchor_key, to_id: mappedTo });
        } else if (e.kind !== "quote") {
          insertPending.push({ from_id: newFrom, key: e.anchor_key });
        }
      }
    } else if (visExt.has(e.to_id)) {
      insertEdges.push({ from_id: newFrom, kind: e.kind, anchor_key: e.anchor_key, to_id: e.to_id });
    } else if (e.kind !== "quote") {
      insertPending.push({ from_id: newFrom, key: e.anchor_key });
    }
  }

  for (const p of srcPending) {
    const newFrom = idMap.get(p.from_id);
    if (newFrom === undefined || !eligibleCopied.has(newFrom)) continue;
    insertPending.push({ from_id: newFrom, key: p.key });
  }

  await remembering(tx, async () => {
    const refCache: RefRuleCache = new Map();
    const trigCtx = makeTriggerLookupCtx();
    for (const a of copiedAtoms) {
      if (!eligibleCopied.has(a.id)) continue;
      for (const toId of await collectRefTargets(tx, ctx, a, refCache)) {
        insertEdges.push({ from_id: a.id, kind: "ref", anchor_key: "", to_id: toId });
      }
      for (const toId of await collectTriggerTargets(tx, ctx, a, trigCtx)) {
        insertEdges.push({ from_id: a.id, kind: "trigger", anchor_key: "", to_id: toId });
      }
    }
  });

  await tx.applyBulkEdgeOps({ insertEdges, insertPending });

  const wakeKeys = new Set<string>();
  for (const a of copiedAtoms) {
    if (!eligibleCopied.has(a.id)) continue;
    for (const k of wakeKeysOfName(a.name)) wakeKeys.add(k);
  }
  if (wakeKeys.size > 0) await tx.enqueueLinkWakes([...wakeKeys]);
}
