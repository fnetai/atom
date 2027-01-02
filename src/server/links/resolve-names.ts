// GR2 (Format 18): resolves plain (non-path) link targets via one shared batch resolver used by
// both save (one note, many links, one author) and background waking (many notes, one link, many authors):
// 1. Local exact `(parent_id, rawName)` via `atom_ix_sibling` (note's parent folder, then writer's directory).
// 2. Local bounded folded lookup (`FOLDER_FOLDED_LIMIT = 65`); for keys that hit `65`, reads the folder's
//    own children via `atom_ix_sibling` (up to `2,000` children/parent, complete and independent of other folders).
// 3. Two-round global folded-name lookup (`GLOBAL_ROUND1_PER_KEY = 8`, then Round 2 against remaining `LINK_LOOKS_MAX`).

import type { Atom, Id } from "../../../contract/model";
import type { LinkCandidate } from "../../kernel/edges";
import { fold, normalizeNameSep } from "../../kernel/fold";
import type { KernelReader, Place } from "../../kernel/kernel";
import type { ParsedLink } from "../../kernel/links";
import type { Asker } from "../asker";
import {
  filterVisibleCandidates,
  FOLDER_FOLDED_LIMIT,
  FOLDER_SCAN_PER_PARENT,
  FOLDER_SCAN_TOTAL,
  GLOBAL_ROUND1_PER_KEY,
  indexByKey,
  indexPlacesByParentAndName,
  isKeyTruncated,
  LINK_CLOSED_MAX,
  LINK_LOOKS_MAX,
  LINK_VISIBLE_MAX,
  pickMatch,
  withMdExtension,
  type EligibilityCtx,
  type LinkBudget,
  type LinkResolutionResult,
} from "./shared";

export interface NameLinkEntry {
  note: Atom;
  link: ParsedLink;
  asker: Asker;
  ctx: EligibilityCtx;
  authorKey: string;
}

export interface ResolveNameLinksOptions {
  /** Shared candidate-look budget across entries (save passes the note's budget; wake omits so each note gets `LINK_LOOKS_MAX`). */
  budget?: LinkBudget;
  /** Optional hook invoked when an unbudgeted batch's Round-2 SQL query hits `LINK_LOOKS_MAX` (so callers can retry per note). */
  onRound2Overflow?: (overflowIndices: readonly number[]) => void;
}

function addParentToAuthorMap(map: Map<string, Set<Id | null>>, authorKey: string, parentId: Id | null, userdirId: Id | null): void {
  let ps = map.get(authorKey);
  if (ps === undefined) {
    ps = new Set();
    map.set(authorKey, ps);
  }
  ps.add(parentId);
  if (userdirId !== null) ps.add(userdirId);
}

/**
 * GR2 (Format 18, d3b): resolves a batch of `(note, link, author)` entries using one shared tier pipeline.
 * Returns an array aligned with `entries` containing the resolved target `Id` or `null` when pending.
 */
export async function resolveNameLinksBatch(
  tx: KernelReader,
  entries: readonly NameLinkEntry[],
  opts?: ResolveNameLinksOptions,
): Promise<(Id | null)[]> {
  const out: (Id | null)[] = new Array(entries.length).fill(null);
  if (entries.length === 0) return out;

  const first = entries[0]!;
  let singleAuthor = true;
  for (let i = 1; i < entries.length; i++) {
    if (entries[i]!.authorKey !== first.authorKey) {
      singleAuthor = false;
      break;
    }
  }

  const userdirByUser = new Map<string, Id | null>();
  if (singleAuthor) {
    const userdir = await tx.placeByUrn(`userdir/${first.asker.user}`);
    userdirByUser.set(first.asker.user, userdir?.id ?? null);
  } else {
    const urns = new Set<string>();
    for (const e of entries) urns.add(`userdir/${e.asker.user}`);
    const found = await tx.placesByUrn([...urns]);
    for (const e of entries) {
      if (!userdirByUser.has(e.asker.user)) {
        userdirByUser.set(e.asker.user, found.get(`userdir/${e.asker.user}`)?.id ?? null);
      }
    }
  }

  const entryUserdir: (Id | null)[] = new Array(entries.length);
  const entryKeys: { base: string; ext: string | null }[] = new Array(entries.length);
  const keysByLink = new Map<string, { base: string; ext: string | null }>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    entryUserdir[i] = userdirByUser.get(e.asker.user) ?? null;
    let info = keysByLink.get(e.link.key);
    if (info === undefined) {
      info = { base: e.link.key, ext: withMdExtension(e.link.key) };
      keysByLink.set(e.link.key, info);
    }
    entryKeys[i] = info;
  }

  // Tier 1a: exact raw name via unique index `atom_ix_sibling`.
  const exactPairs: { parent_id: Id | null; name: string }[] = [];
  const seenExactPairs = new Set<string>();
  const pushExact = (parentId: Id | null, name: string) => {
    const k = `${parentId ?? ""}\0${name}`;
    if (seenExactPairs.has(k)) return;
    seenExactPairs.add(k);
    exactPairs.push({ parent_id: parentId, name });
  };
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const userdirId = entryUserdir[i]!;
    pushExact(e.note.parent_id, e.link.target);
    if (userdirId !== null && userdirId !== e.note.parent_id) {
      pushExact(userdirId, e.link.target);
    }
  }
  const exactRows = await tx.childrenByExactNames(exactPairs);
  const exactMap = indexPlacesByParentAndName(exactRows);

  const visExactByAuthor = new Map<string, Set<Id>>();
  let singleVisExact: Set<Id> | null = null;
  if (singleAuthor) {
    singleVisExact = await filterVisibleCandidates(tx, first.asker, first.ctx, exactRows);
  } else {
    const parentsByAuthor = new Map<string, Set<Id | null>>();
    for (let i = 0; i < entries.length; i++) {
      addParentToAuthorMap(parentsByAuthor, entries[i]!.authorKey, entries[i]!.note.parent_id, entryUserdir[i]!);
    }
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      if (visExactByAuthor.has(e.authorKey)) continue;
      const ownParents = parentsByAuthor.get(e.authorKey)!;
      const ownRows = exactRows.filter(r => ownParents.has(r.parent_id));
      visExactByAuthor.set(e.authorKey, await filterVisibleCandidates(tx, e.asker, e.ctx, ownRows));
    }
  }

  const needFoldedLocal: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const visExact = singleVisExact ?? visExactByAuthor.get(e.authorKey)!;
    const pExact = exactMap.get(`${e.note.parent_id ?? ""}\0${e.link.target}`);
    if (pExact && pExact.id !== e.note.id && visExact.has(pExact.id)) {
      out[i] = pExact.id;
      continue;
    }
    needFoldedLocal.push(i);
  }

  // Tier 1b: bounded folded lookup (`65`/key), upgrading ONLY cut keys to a complete folder scan (<= 2,000 children/parent).
  const unresolvedForGlobal: number[] = [];
  if (needFoldedLocal.length > 0) {
    const tierParentsSet = new Set<Id | null>();
    const localKeySet = new Set<string>();
    const localKeys: string[] = [];
    for (const i of needFoldedLocal) {
      const e = entries[i]!;
      const userdirId = entryUserdir[i]!;
      tierParentsSet.add(e.note.parent_id);
      if (userdirId !== null && userdirId !== e.note.parent_id) tierParentsSet.add(userdirId);
      const { base, ext } = entryKeys[i]!;
      if (!localKeySet.has(base)) {
        localKeySet.add(base);
        localKeys.push(base);
      }
      if (ext !== null && !localKeySet.has(ext)) {
        localKeySet.add(ext);
        localKeys.push(ext);
      }
    }
    const tierParents = [...tierParentsSet];
    const localRes = await tx.childrenByFoldedKeys(tierParents, localKeys, FOLDER_FOLDED_LIMIT);
    const localByKey = indexByKey(localRes.rows);
    const localAllPlaces: Place[] = [...localRes.rows];

    const cutIndices = needFoldedLocal.filter(i => {
      const { base, ext } = entryKeys[i]!;
      return isKeyTruncated(localRes.rawCountByNormKey, FOLDER_FOLDED_LIMIT, base, ext);
    });

    const scanOverflowed = new Set<Id | null>();
    if (cutIndices.length > 0) {
      const scanRes = await tx.childrenPlacesBounded(tierParents, FOLDER_SCAN_PER_PARENT, FOLDER_SCAN_TOTAL);
      for (const p of scanRes.overflowedParents) scanOverflowed.add(p);
      const cutWanted = new Set<string>();
      for (const i of cutIndices) {
        const { base, ext } = entryKeys[i]!;
        cutWanted.add(base);
        if (ext !== null) cutWanted.add(ext);
      }
      for (const r of scanRes.rows) {
        const fk = fold(r.name);
        if (!cutWanted.has(fk)) continue;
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

    const visLocalByAuthor = new Map<string, Set<Id>>();
    let singleVisLocal: Set<Id> | null = null;
    if (singleAuthor) {
      singleVisLocal = await filterVisibleCandidates(tx, first.asker, first.ctx, localAllPlaces);
    } else {
      const parentsByAuthor = new Map<string, Set<Id | null>>();
      for (const i of needFoldedLocal) {
        addParentToAuthorMap(parentsByAuthor, entries[i]!.authorKey, entries[i]!.note.parent_id, entryUserdir[i]!);
      }
      for (const i of needFoldedLocal) {
        const e = entries[i]!;
        if (visLocalByAuthor.has(e.authorKey)) continue;
        const ownParents = parentsByAuthor.get(e.authorKey)!;
        const ownRows = localAllPlaces.filter(r => ownParents.has(r.parent_id));
        visLocalByAuthor.set(e.authorKey, await filterVisibleCandidates(tx, e.asker, e.ctx, ownRows));
      }
    }

    for (const i of needFoldedLocal) {
      const e = entries[i]!;
      const userdirId = entryUserdir[i]!;
      const visExact = singleVisExact ?? visExactByAuthor.get(e.authorKey)!;
      const visLocal = singleVisLocal ?? visLocalByAuthor.get(e.authorKey)!;
      const { base, ext } = entryKeys[i]!;
      const wasCut = isKeyTruncated(localRes.rawCountByNormKey, FOLDER_FOLDED_LIMIT, base, ext);
      if (wasCut && scanOverflowed.has(e.note.parent_id)) {
        // Without a complete scan of the folder, a folded match in the unscanned tail could outrank `.md`.
        continue;
      }

      const cands = [
        ...(localByKey.get(base) ?? []),
        ...(ext !== null ? (localByKey.get(ext) ?? []) : []),
      ].filter(c => c.id !== e.note.id);

      const inParent = cands.filter(c => c.parent_id === e.note.parent_id);
      const parentPick = pickMatch(e.link.target, base, inParent, visLocal);
      if (parentPick.status === "one") {
        out[i] = parentPick.id;
        continue;
      }
      if (parentPick.status === "ambiguous") {
        continue;
      }

      // Writer's own directory (checked only after note's own folder has definitively no match).
      if (userdirId !== null && userdirId !== e.note.parent_id) {
        const uExact = exactMap.get(`${userdirId}\0${e.link.target}`);
        if (uExact && uExact.id !== e.note.id && visExact.has(uExact.id)) {
          out[i] = uExact.id;
          continue;
        }
        if (wasCut && scanOverflowed.has(userdirId)) {
          continue;
        }
        const inUserdir = cands.filter(c => c.parent_id === userdirId);
        const userPick = pickMatch(e.link.target, base, inUserdir, visLocal);
        if (userPick.status === "one") {
          out[i] = userPick.id;
          continue;
        }
        if (userPick.status === "ambiguous") {
          continue;
        }
      }

      // Key is definitively absent from both local folders: continue to global rounds.
      unresolvedForGlobal.push(i);
    }
  }

  // Tier 2: two-round global folded-name lookup.
  if (unresolvedForGlobal.length > 0) {
    const r1KeySet = new Set<string>();
    const round1Keys: string[] = [];
    for (const i of unresolvedForGlobal) {
      const { base, ext } = entryKeys[i]!;
      if (!r1KeySet.has(base)) {
        r1KeySet.add(base);
        round1Keys.push(base);
      }
      if (ext !== null && !r1KeySet.has(ext)) {
        r1KeySet.add(ext);
        round1Keys.push(ext);
      }
    }
    const r1 = await tx.atomsByFoldedKeys(round1Keys, GLOBAL_ROUND1_PER_KEY, round1Keys.length * GLOBAL_ROUND1_PER_KEY);
    const r1ByKey = indexByKey(r1.rows);

    const visR1ByAuthor = new Map<string, Set<Id>>();
    let singleVisR1: Set<Id> | null = null;
    if (singleAuthor) {
      singleVisR1 = await filterVisibleCandidates(tx, first.asker, first.ctx, r1.rows);
    } else {
      for (const i of unresolvedForGlobal) {
        const e = entries[i]!;
        if (visR1ByAuthor.has(e.authorKey)) continue;
        visR1ByAuthor.set(e.authorKey, await filterVisibleCandidates(tx, e.asker, e.ctx, r1.rows));
      }
    }

    const round2Indices: number[] = [];
    for (const i of unresolvedForGlobal) {
      const e = entries[i]!;
      const visR1 = singleVisR1 ?? visR1ByAuthor.get(e.authorKey)!;
      const { base, ext } = entryKeys[i]!;
      const rawCands = [
        ...(r1ByKey.get(base) ?? []),
        ...(ext !== null ? (r1ByKey.get(ext) ?? []) : []),
      ].filter(c => c.id !== e.note.id);
      if (isKeyTruncated(r1.rawCountByNormKey, GLOBAL_ROUND1_PER_KEY, base, ext)) {
        // Two visible exact written-name matches guarantee `pickMatch` returns "ambiguous": skip Round 2.
        const exactVis = new Set<Id>();
        for (const c of rawCands) {
          if (c.name === e.link.target && visR1.has(c.id)) exactVis.add(c.id);
        }
        if (exactVis.size < 2) round2Indices.push(i);
        continue;
      }
      const pick = pickMatch(e.link.target, base, rawCands, visR1);
      if (pick.status === "one") out[i] = pick.id;
    }

    const sharedBudget = opts?.budget;
    if (round2Indices.length > 0 && (sharedBudget === undefined || sharedBudget.looksUsed < LINK_LOOKS_MAX)) {
      const r2KeySet = new Set<string>();
      const round2Keys: string[] = [];
      for (const i of round2Indices) {
        const { base, ext } = entryKeys[i]!;
        if (!r2KeySet.has(base)) {
          r2KeySet.add(base);
          round2Keys.push(base);
        }
        if (ext !== null && !r2KeySet.has(ext)) {
          r2KeySet.add(ext);
          round2Keys.push(ext);
        }
      }
      const r2Budget = sharedBudget !== undefined ? LINK_LOOKS_MAX - sharedBudget.looksUsed : LINK_LOOKS_MAX;
      const r2 = await tx.atomsByFoldedKeys(round2Keys, LINK_CLOSED_MAX + LINK_VISIBLE_MAX + 1, r2Budget);
      const r2ByKey = indexByKey(r2.rows);
      const sqlHitCap = r2.rawTotal >= r2Budget;
      if (sharedBudget === undefined && sqlHitCap) {
        opts?.onRound2Overflow?.(round2Indices);
      } else {
        const visR2ByAuthor = new Map<string, Set<Id>>();
        let singleVisR2: Set<Id> | null = null;
        if (singleAuthor) {
          singleVisR2 = await filterVisibleCandidates(tx, first.asker, first.ctx, r2.rows);
        } else {
          for (const i of round2Indices) {
            const e = entries[i]!;
            if (visR2ByAuthor.has(e.authorKey)) continue;
            visR2ByAuthor.set(e.authorKey, await filterVisibleCandidates(tx, e.asker, e.ctx, r2.rows));
          }
        }

        let rawConsumed = 0;
        for (const i of round2Indices) {
          const e = entries[i]!;
          const visR2 = singleVisR2 ?? visR2ByAuthor.get(e.authorKey)!;
          const { base, ext } = entryKeys[i]!;
          const normBase = normalizeNameSep(base);
          const normExt = ext !== null ? normalizeNameSep(ext) : null;
          const rawForLink =
            (r2.rawCountByNormKey.get(normBase) ?? 0) +
            (normExt !== null && normExt !== normBase ? (r2.rawCountByNormKey.get(normExt) ?? 0) : 0);

          if (sharedBudget !== undefined) {
            // If SQL `LIMIT` cut off before or inside this key, never resolve from a partial list.
            if (sqlHitCap && (rawConsumed >= r2Budget || rawConsumed + rawForLink >= r2Budget)) {
              rawConsumed += rawForLink;
              sharedBudget.looksUsed = LINK_LOOKS_MAX;
              continue;
            }
            rawConsumed += rawForLink;
            if (sharedBudget.looksUsed >= LINK_LOOKS_MAX) continue;
          }

          const rawCands = [
            ...(r2ByKey.get(base) ?? []),
            ...(ext !== null ? (r2ByKey.get(ext) ?? []) : []),
          ].filter(c => c.id !== e.note.id);

          let visibleCount = 0;
          let closedCount = 0;
          let looks = sharedBudget !== undefined ? sharedBudget.looksUsed : 0;
          let exceeded = false;
          const keptCands: LinkCandidate[] = [];
          const seenIds = new Set<Id>();
          for (const c of rawCands) {
            if (seenIds.has(c.id)) continue;
            seenIds.add(c.id);
            looks++;
            if (looks > LINK_LOOKS_MAX) {
              exceeded = true;
              break;
            }
            if (visR2.has(c.id)) {
              visibleCount++;
              keptCands.push(c);
              if (visibleCount > LINK_VISIBLE_MAX) {
                exceeded = true;
                break;
              }
            } else {
              closedCount++;
              if (closedCount > LINK_CLOSED_MAX) {
                exceeded = true;
                break;
              }
            }
          }
          if (sharedBudget !== undefined) sharedBudget.looksUsed = looks;
          if (exceeded) continue;

          const pick = pickMatch(e.link.target, base, keptCands, visR2);
          if (pick.status === "one") out[i] = pick.id;
        }
      }
    }
  }

  return out;
}

/** Save-time wrapper: resolves many plain name links for one note and one author using `resolveNameLinksBatch`. */
export async function resolveNameLinks(
  tx: KernelReader,
  asker: Asker,
  ctx: EligibilityCtx,
  atom: Atom,
  nameLinks: readonly ParsedLink[],
  budget: LinkBudget,
): Promise<LinkResolutionResult> {
  const resolved = new Map<string, Id>();
  const pending = new Set<string>();
  if (nameLinks.length === 0) return { resolved, pending };

  const entries: NameLinkEntry[] = nameLinks.map(link => ({
    note: atom,
    link,
    asker,
    ctx,
    authorKey: "",
  }));
  const results = await resolveNameLinksBatch(tx, entries, { budget });
  for (let i = 0; i < nameLinks.length; i++) {
    const toId = results[i]!;
    if (toId !== null) resolved.set(nameLinks[i]!.key, toId);
    else pending.add(nameLinks[i]!.key);
  }
  return { resolved, pending };
}
