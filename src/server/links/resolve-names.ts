// GR2 (Format 18): resolves plain (non-path) link targets via:
// 1. Local exact `(parent_id, rawName)` via `atom_ix_sibling` (note's parent folder, then writer's directory).
// 2. Local bounded folded lookup (`FOLDER_FOLDED_LIMIT = 65`); for keys that hit `65`, reads the folder's
//    own children via `atom_ix_sibling` (up to `2,000` children/parent, complete and independent of other folders).
// 3. Two-round global folded-name lookup (`GLOBAL_ROUND1_PER_KEY = 8`, then Round 2 against remaining `LINK_LOOKS_MAX`).

import type { Atom, Id } from "../../../contract/model";
import type { LinkCandidate } from "../../kernel/edges";
import { fold, normalizeNameSep } from "../../kernel/fold";
import type { KernelReader } from "../../kernel/kernel";
import type { ParsedLink } from "../../kernel/links";
import type { Asker } from "../asker";
import {
  exactMdName,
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

  const userdir = await tx.placeByUrn(`userdir/${asker.user}`);
  const userdirId = userdir?.id ?? null;
  const keysByLink = new Map<string, { base: string; ext: string | null }>();
  for (const link of nameLinks) {
    keysByLink.set(link.key, { base: link.key, ext: withMdExtension(link.key) });
  }

  const tierParents: (Id | null)[] = [atom.parent_id];
  if (userdirId !== null && userdirId !== atom.parent_id) tierParents.push(userdirId);

  // Tier 1a: exact raw name via unique index `atom_ix_sibling`.
  const exactPairs: { parent_id: Id | null; name: string }[] = [];
  for (const parentId of tierParents) {
    for (const link of nameLinks) {
      exactPairs.push({ parent_id: parentId, name: link.target });
      const md = exactMdName(link.target);
      if (md !== null) exactPairs.push({ parent_id: parentId, name: md });
    }
  }
  const exactRows = await tx.childrenByExactNames(exactPairs);
  const visExact = await filterVisibleCandidates(tx, asker, ctx, exactRows);
  const exactMap = indexPlacesByParentAndName(exactRows);

  const needFoldedLocal: ParsedLink[] = [];
  for (const link of nameLinks) {
    const pExact = exactMap.get(`${atom.parent_id ?? ""}\0${link.target}`);
    if (pExact && pExact.id !== atom.id && visExact.has(pExact.id)) {
      resolved.set(link.key, pExact.id);
      continue;
    }
    needFoldedLocal.push(link);
  }

  // Tier 1b: bounded folded lookup (`65`/key), upgrading ONLY cut keys to a complete folder scan (<= 2,000 children/parent).
  const unresolvedForGlobal: ParsedLink[] = [];
  if (needFoldedLocal.length > 0) {
    const localKeys: string[] = [];
    for (const link of needFoldedLocal) {
      const { base, ext } = keysByLink.get(link.key)!;
      localKeys.push(base);
      if (ext !== null) localKeys.push(ext);
    }
    const localRes = await tx.childrenByFoldedKeys(tierParents, localKeys, FOLDER_FOLDED_LIMIT);
    const localByKey = indexByKey(localRes.rows);
    const visLocal = await filterVisibleCandidates(tx, asker, ctx, localRes.rows);

    const cutLinks = needFoldedLocal.filter(link => {
      const { base, ext } = keysByLink.get(link.key)!;
      return isKeyTruncated(localRes.rawCountByNormKey, FOLDER_FOLDED_LIMIT, base, ext);
    });

    const scanOverflowed = new Set<Id | null>();
    if (cutLinks.length > 0) {
      const scanRes = await tx.childrenPlacesBounded(tierParents, FOLDER_SCAN_PER_PARENT, FOLDER_SCAN_TOTAL);
      for (const p of scanRes.overflowedParents) scanOverflowed.add(p);
      const cutWanted = new Set<string>();
      for (const link of cutLinks) {
        const { base, ext } = keysByLink.get(link.key)!;
        cutWanted.add(base);
        if (ext !== null) cutWanted.add(ext);
      }
      const matchedScanRows: LinkCandidate[] = [];
      for (const r of scanRes.rows) {
        const fk = fold(r.name);
        if (cutWanted.has(fk)) matchedScanRows.push({ ...r, key: fk });
      }
      if (matchedScanRows.length > 0) {
        const visScan = await filterVisibleCandidates(tx, asker, ctx, matchedScanRows);
        for (const id of visScan) visLocal.add(id);
        for (const row of matchedScanRows) {
          let list = localByKey.get(row.key);
          if (list === undefined) {
            list = [];
            localByKey.set(row.key, list);
          }
          if (!list.some(x => x.id === row.id)) list.push(row);
        }
      }
    }

    for (const link of needFoldedLocal) {
      const { base, ext } = keysByLink.get(link.key)!;
      const wasCut = isKeyTruncated(localRes.rawCountByNormKey, FOLDER_FOLDED_LIMIT, base, ext);
      const parentOverflowed = wasCut && scanOverflowed.has(atom.parent_id);

      const cands = [
        ...(localByKey.get(base) ?? []),
        ...(ext !== null ? (localByKey.get(ext) ?? []) : []),
      ].filter(c => c.id !== atom.id);

      // Note's own folder (complete for <= 2,000 children even when cut keys triggered a folder scan).
      if (parentOverflowed) {
        const pMd = exactMdName(link.target);
        const pMdHit = pMd === null ? undefined : exactMap.get(`${atom.parent_id ?? ""}\0${pMd}`);
        if (pMdHit && pMdHit.id !== atom.id && visExact.has(pMdHit.id)) {
          resolved.set(link.key, pMdHit.id);
        } else {
          pending.add(link.key);
        }
        continue;
      }

      const inParent = cands.filter(c => c.parent_id === atom.parent_id);
      const parentPick = pickMatch(link.target, base, inParent, visLocal);
      if (parentPick.status === "one") {
        resolved.set(link.key, parentPick.id);
        continue;
      }
      if (parentPick.status === "ambiguous") {
        pending.add(link.key);
        continue;
      }

      // Writer's own directory (checked only after note's own folder has definitively no match).
      if (userdirId !== null && userdirId !== atom.parent_id) {
        const uExact = exactMap.get(`${userdirId}\0${link.target}`);
        if (uExact && uExact.id !== atom.id && visExact.has(uExact.id)) {
          resolved.set(link.key, uExact.id);
          continue;
        }
        const userOverflowed = wasCut && scanOverflowed.has(userdirId);
        if (userOverflowed) {
          const uMd = exactMdName(link.target);
          const uMdHit = uMd === null ? undefined : exactMap.get(`${userdirId}\0${uMd}`);
          if (uMdHit && uMdHit.id !== atom.id && visExact.has(uMdHit.id)) {
            resolved.set(link.key, uMdHit.id);
          } else {
            pending.add(link.key);
          }
          continue;
        }
        const inUserdir = cands.filter(c => c.parent_id === userdirId);
        const userPick = pickMatch(link.target, base, inUserdir, visLocal);
        if (userPick.status === "one") {
          resolved.set(link.key, userPick.id);
          continue;
        }
        if (userPick.status === "ambiguous") {
          pending.add(link.key);
          continue;
        }
      }

      // Key is definitively absent from both local folders: continue to global rounds!
      unresolvedForGlobal.push(link);
    }
  }

  // Tier 2: two-round global folded-name lookup.
  if (unresolvedForGlobal.length > 0) {
    const round1Keys: string[] = [];
    for (const link of unresolvedForGlobal) {
      const { base, ext } = keysByLink.get(link.key)!;
      round1Keys.push(base);
      if (ext !== null) round1Keys.push(ext);
    }
    const r1 = await tx.atomsByFoldedKeys(round1Keys, GLOBAL_ROUND1_PER_KEY, round1Keys.length * GLOBAL_ROUND1_PER_KEY);
    const visR1 = await filterVisibleCandidates(tx, asker, ctx, r1.rows);
    const r1ByKey = indexByKey(r1.rows);

    const round2Links: ParsedLink[] = [];
    for (const link of unresolvedForGlobal) {
      const { base, ext } = keysByLink.get(link.key)!;
      const rawCands = [
        ...(r1ByKey.get(base) ?? []),
        ...(ext !== null ? (r1ByKey.get(ext) ?? []) : []),
      ].filter(c => c.id !== atom.id);
      if (isKeyTruncated(r1.rawCountByNormKey, GLOBAL_ROUND1_PER_KEY, base, ext)) {
        // Two visible exact written-name matches guarantee `pickMatch` returns "ambiguous": skip Round 2.
        const exactVis = new Set<Id>();
        for (const c of rawCands) {
          if (c.name === link.target && visR1.has(c.id)) exactVis.add(c.id);
        }
        if (exactVis.size >= 2) pending.add(link.key);
        else round2Links.push(link);
        continue;
      }
      const pick = pickMatch(link.target, base, rawCands, visR1);
      if (pick.status === "one") resolved.set(link.key, pick.id);
      else pending.add(link.key);
    }

    if (round2Links.length > 0 && budget.looksUsed < LINK_LOOKS_MAX) {
      const round2Keys: string[] = [];
      for (const link of round2Links) {
        const { base, ext } = keysByLink.get(link.key)!;
        round2Keys.push(base);
        if (ext !== null) round2Keys.push(ext);
      }
      const r2Budget = LINK_LOOKS_MAX - budget.looksUsed;
      const r2 = await tx.atomsByFoldedKeys(round2Keys, LINK_CLOSED_MAX + LINK_VISIBLE_MAX + 1, r2Budget);
      const visR2 = await filterVisibleCandidates(tx, asker, ctx, r2.rows);
      const r2ByKey = indexByKey(r2.rows);
      const sqlHitCap = r2.rawTotal >= r2Budget;
      let rawConsumed = 0;

      for (const link of round2Links) {
        const { base, ext } = keysByLink.get(link.key)!;
        const normBase = normalizeNameSep(base);
        const normExt = ext !== null ? normalizeNameSep(ext) : null;
        const rawForLink =
          (r2.rawCountByNormKey.get(normBase) ?? 0) +
          (normExt !== null && normExt !== normBase ? (r2.rawCountByNormKey.get(normExt) ?? 0) : 0);
        // If SQL `LIMIT` cut off before or inside this key, never resolve from a partial list.
        if (sqlHitCap && (rawConsumed >= r2Budget || rawConsumed + rawForLink >= r2Budget)) {
          rawConsumed += rawForLink;
          budget.looksUsed = LINK_LOOKS_MAX;
          pending.add(link.key);
          continue;
        }
        rawConsumed += rawForLink;
        if (budget.looksUsed >= LINK_LOOKS_MAX) {
          pending.add(link.key);
          continue;
        }
        const rawCands = [
          ...(r2ByKey.get(base) ?? []),
          ...(ext !== null ? (r2ByKey.get(ext) ?? []) : []),
        ].filter(c => c.id !== atom.id);

        let visibleCount = 0;
        let closedCount = 0;
        let exceeded = false;
        const keptCands: LinkCandidate[] = [];
        const seenIds = new Set<Id>();
        for (const c of rawCands) {
          if (seenIds.has(c.id)) continue;
          seenIds.add(c.id);
          budget.looksUsed++;
          if (budget.looksUsed > LINK_LOOKS_MAX) {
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
        if (exceeded) {
          pending.add(link.key);
          continue;
        }
        const pick = pickMatch(link.target, base, keptCands, visR2);
        if (pick.status === "one") resolved.set(link.key, pick.id);
        else pending.add(link.key);
      }
    } else {
      for (const link of round2Links) pending.add(link.key);
    }
  }

  return { resolved, pending };
}
