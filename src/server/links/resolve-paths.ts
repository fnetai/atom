// GR2 (Format 18): resolves relative path links step-by-step from `atom.parent_id`.
// - Every `..` destination atom is checked for visibility (`atom.get` + eligibility).
// - Each segment checks exact `(parent_id, seg)` via `atom_ix_sibling`, then bounded folded lookup (`65`/key);
//   keys cut off by `65` scan only the concerned parents through `atom_ix_sibling` (<= 2,000 children/parent).

import type { Atom, Id } from "../../../contract/model";
import type { LinkCandidate } from "../../kernel/edges";
import { fold } from "../../kernel/fold";
import type { KernelReader, Place } from "../../kernel/kernel";
import type { ParsedLink } from "../../kernel/links";
import type { Asker } from "../asker";
import {
  exactMdName,
  filterVisibleCandidates,
  FOLDER_FOLDED_LIMIT,
  FOLDER_SCAN_PER_PARENT,
  FOLDER_SCAN_TOTAL,
  indexPlacesByParentAndName,
  isKeyTruncated,
  LINK_LOOKS_MAX,
  pickMatch,
  withMdExtension,
  type EligibilityCtx,
  type LinkBudget,
  type LinkResolutionResult,
} from "./shared";

export async function resolvePathLinks(
  tx: KernelReader,
  asker: Asker,
  ctx: EligibilityCtx,
  atom: Atom,
  pathLinks: readonly ParsedLink[],
  budget: LinkBudget,
): Promise<LinkResolutionResult> {
  const resolved = new Map<string, Id>();
  const pending = new Set<string>();
  if (pathLinks.length === 0) return { resolved, pending };

  interface ActivePath {
    link: ParsedLink;
    steps: string[];
    cursor: Id | null;
  }

  let active: ActivePath[] = [];
  for (const link of pathLinks) {
    if (link.target.startsWith("/")) {
      // Leading `/` stays unresolved.
      pending.add(link.key);
    } else {
      active.push({ link, steps: link.target.split("/"), cursor: atom.parent_id });
    }
  }
  if (active.length === 0) return { resolved, pending };

  const maxDepth = Math.max(...active.map(a => a.steps.length));
  const finished: ActivePath[] = [];

  for (let depth = 0; depth < maxDepth && active.length > 0; depth++) {
    const needParentLookup = new Set<Id>();
    const stepLookups: ActivePath[] = [];
    const nextActive: ActivePath[] = [];

    for (const a of active) {
      if (depth >= a.steps.length) {
        finished.push(a);
        continue;
      }
      if (budget.looksUsed >= LINK_LOOKS_MAX) {
        pending.add(a.link.key);
        continue;
      }
      const seg = a.steps[depth]!;
      budget.looksUsed++;
      if (seg === ".") {
        nextActive.push(a);
      } else if (seg === "..") {
        if (a.cursor === null) pending.add(a.link.key);
        else {
          needParentLookup.add(a.cursor);
          stepLookups.push(a);
        }
      } else {
        stepLookups.push(a);
      }
    }

    const upParents = needParentLookup.size > 0 ? await tx.places([...needParentLookup]) : new Map<Id, Place>();
    const destUpIds = [...new Set([...upParents.values()].map(p => p.parent_id).filter((id): id is Id => id !== null))];
    const destUpPlaces = destUpIds.length > 0 ? await tx.places(destUpIds) : new Map<Id, Place>();
    const visUp = destUpPlaces.size > 0 ? await filterVisibleCandidates(tx, asker, ctx, [...destUpPlaces.values()]) : new Set<Id>();

    const childQueries: ActivePath[] = [];
    for (const a of stepLookups) {
      const seg = a.steps[depth]!;
      if (seg === "..") {
        const p = upParents.get(a.cursor!)?.parent_id ?? null;
        if (p !== null && !visUp.has(p)) {
          pending.add(a.link.key);
          continue;
        }
        if (depth === a.steps.length - 1 && p === null) {
          pending.add(a.link.key);
          continue;
        }
        a.cursor = p;
        nextActive.push(a);
        continue;
      }
      childQueries.push(a);
    }

    if (childQueries.length > 0) {
      const exactPairs: { parent_id: Id | null; name: string }[] = [];
      for (const a of childQueries) {
        const seg = a.steps[depth]!;
        exactPairs.push({ parent_id: a.cursor, name: seg });
        if (depth === a.steps.length - 1) {
          const md = exactMdName(seg);
          if (md !== null) exactPairs.push({ parent_id: a.cursor, name: md });
        }
      }
      const exactRows = await tx.childrenByExactNames(exactPairs);
      const visExact = await filterVisibleCandidates(tx, asker, ctx, exactRows);
      const exactMap = indexPlacesByParentAndName(exactRows);

      const needFolded: ActivePath[] = [];
      for (const a of childQueries) {
        const seg = a.steps[depth]!;
        const isLast = depth === a.steps.length - 1;
        const hit = exactMap.get(`${a.cursor ?? ""}\0${seg}`);
        if (hit && visExact.has(hit.id)) {
          a.cursor = hit.id;
          if (isLast) finished.push(a);
          else nextActive.push(a);
        } else {
          needFolded.push(a);
        }
      }

      if (needFolded.length > 0) {
        const parentIds = new Set<Id | null>();
        const lookupKeys = new Set<string>();
        for (const a of needFolded) {
          const seg = a.steps[depth]!;
          parentIds.add(a.cursor);
          const folded = fold(seg);
          lookupKeys.add(folded);
          if (depth === a.steps.length - 1) {
            const ext = withMdExtension(folded);
            if (ext !== null) lookupKeys.add(ext);
          }
        }
        const foldedRes = await tx.childrenByFoldedKeys([...parentIds], [...lookupKeys], FOLDER_FOLDED_LIMIT);
        const vis = await filterVisibleCandidates(tx, asker, ctx, foldedRes.rows);
        const byParentAndKey = new Map<string, LinkCandidate[]>();
        for (const r of foldedRes.rows) {
          const pk = `${r.parent_id ?? ""}\0${r.key}`;
          let arr = byParentAndKey.get(pk);
          if (arr === undefined) {
            arr = [];
            byParentAndKey.set(pk, arr);
          }
          arr.push(r);
        }

        // For keys cut off by `FOLDER_FOLDED_LIMIT`, read ONLY those parents through `atom_ix_sibling` (<= 2,000 children/parent).
        const cutSteps = needFolded.filter(a => {
          const folded = fold(a.steps[depth]!);
          const ext = depth === a.steps.length - 1 ? withMdExtension(folded) : null;
          return isKeyTruncated(foldedRes.rawCountByNormKey, FOLDER_FOLDED_LIMIT, folded, ext);
        });
        const scanOverflowed = new Set<Id | null>();
        if (cutSteps.length > 0) {
          const scanParents = [...new Set(cutSteps.map(a => a.cursor))];
          const scanRes = await tx.childrenPlacesBounded(scanParents, FOLDER_SCAN_PER_PARENT, FOLDER_SCAN_TOTAL);
          for (const p of scanRes.overflowedParents) scanOverflowed.add(p);
          const cutWanted = new Set<string>();
          for (const a of cutSteps) {
            const folded = fold(a.steps[depth]!);
            cutWanted.add(folded);
            if (depth === a.steps.length - 1) {
              const ext = withMdExtension(folded);
              if (ext !== null) cutWanted.add(ext);
            }
          }
          const matchedScanRows: LinkCandidate[] = [];
          for (const r of scanRes.rows) {
            const fk = fold(r.name);
            if (cutWanted.has(fk)) matchedScanRows.push({ ...r, key: fk });
          }
          if (matchedScanRows.length > 0) {
            const visScan = await filterVisibleCandidates(tx, asker, ctx, matchedScanRows);
            for (const id of visScan) vis.add(id);
            for (const r of matchedScanRows) {
              const pk = `${r.parent_id ?? ""}\0${r.key}`;
              let arr = byParentAndKey.get(pk);
              if (arr === undefined) {
                arr = [];
                byParentAndKey.set(pk, arr);
              }
              if (!arr.some(x => x.id === r.id)) arr.push(r);
            }
          }
        }

        for (const a of needFolded) {
          const seg = a.steps[depth]!;
          const folded = fold(seg);
          const isLast = depth === a.steps.length - 1;
          const ext = isLast ? withMdExtension(folded) : null;
          const wasCut = isKeyTruncated(foldedRes.rawCountByNormKey, FOLDER_FOLDED_LIMIT, folded, ext);
          if (wasCut && scanOverflowed.has(a.cursor)) {
            const md = isLast ? exactMdName(seg) : null;
            const mdHit = md === null ? undefined : exactMap.get(`${a.cursor ?? ""}\0${md}`);
            if (mdHit && visExact.has(mdHit.id)) {
              a.cursor = mdHit.id;
              finished.push(a);
            } else {
              pending.add(a.link.key);
            }
            continue;
          }
          const pkBase = `${a.cursor ?? ""}\0${folded}`;
          const cands = [
            ...(byParentAndKey.get(pkBase) ?? []),
            ...(ext !== null ? (byParentAndKey.get(`${a.cursor ?? ""}\0${ext}`) ?? []) : []),
          ];
          const pick = pickMatch(seg, folded, cands, vis);
          if (pick.status === "one") {
            a.cursor = pick.id;
            if (isLast) finished.push(a);
            else nextActive.push(a);
          } else {
            pending.add(a.link.key);
          }
        }
      }
    }
    active = nextActive;
  }

  let parentVisChecked: boolean | null = null;
  for (const a of active) finished.push(a);
  for (const a of finished) {
    if (a.cursor === null || a.cursor === atom.id) {
      pending.add(a.link.key);
      continue;
    }
    // Security: `.` / `./.` never ran a step lookup, so verify `atom.parent_id` visibility/scope explicitly.
    if (a.steps.every(s => s === ".")) {
      if (parentVisChecked === null) {
        const parentPlace = await tx.place(a.cursor);
        parentVisChecked =
          parentPlace !== null && (await filterVisibleCandidates(tx, asker, ctx, [parentPlace])).has(parentPlace.id);
      }
      if (!parentVisChecked) {
        pending.add(a.link.key);
        continue;
      }
    }
    resolved.set(a.link.key, a.cursor);
  }
  return { resolved, pending };
}
