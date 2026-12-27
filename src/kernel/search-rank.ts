// SC9, SR1, SR2, SR3, SR6, SR7, SR13: pure search-tier classification, UTF-16 match range
// mapping, and within-tier ordering shared by SQLite and PostgreSQL kernels so index-backed and
// small-folder searches produce identical tiers, match ranges, and order.

import type { MatchRange } from "../../contract/model";
import {
  WORD_BREAKS,
  NEAR_WORD_MIN,
  NEAR_WORD_MAX,
  fold,
  isOneEdit,
  mapRange,
  mapText,
  nameWordSpans,
  strip,
} from "./fold";
import { SEPARATOR } from "./rules";

export type NameTier = "equal" | "begins" | "word" | "holds";

export const NAME_TIERS: readonly NameTier[] = ["equal", "begins", "word", "holds"];

export interface RankablePlace {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly updated_at: string;
}

/** SR6: maps a name-tier match (`needle` in folded or stripped form) back to UTF-16 ranges in `name`. */
export function matchInName(name: string, needle: string, stripped: boolean, tier: NameTier): MatchRange[] {
  if (tier === "equal") return name.length > 0 ? [[0, name.length]] : [];
  const mapped = mapText(name, stripped);
  if (tier === "begins") {
    const r = mapRange(mapped, 0, needle.length);
    return r === null ? [] : [r];
  }
  if (tier === "word") {
    let prevBreak = false;
    for (let i = 0; i < mapped.text.length; ) {
      const cp = mapped.text.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      const isBreak = WORD_BREAKS.has(ch);
      if (i > 0 && prevBreak && !isBreak && mapped.text.startsWith(needle, i)) {
        const r = mapRange(mapped, i, i + needle.length);
        return r === null ? [] : [r];
      }
      prevBreak = isBreak;
      i += cp > 0xffff ? 2 : 1;
    }
  }
  const at = mapped.text.indexOf(needle);
  if (at === -1) return [];
  const r = mapRange(mapped, at, at + needle.length);
  return r === null ? [] : [r];
}

/** SR2, SR6: verifies a candidate name has a word (3..25 chars) within 1 edit of `qNearChars`, returning its UTF-16 range in `name`. */
export function matchNearInName(name: string, qNearChars: readonly string[]): MatchRange[] {
  const mapped = mapText(name, true);
  for (const span of nameWordSpans(mapped.text)) {
    if (span.chars.length < NEAR_WORD_MIN || span.chars.length > NEAR_WORD_MAX) continue;
    if (isOneEdit(span.chars, qNearChars)) {
      const r = mapRange(mapped, span.start, span.end);
      return r === null ? [] : [r];
    }
  }
  return [];
}

/**
 * SC9, SR1, SR13: classifies one atom's name into its highest matching tier (`equal`, `begins`,
 * `word`, or `holds`) against an already folded/stripped `qComp`, returning its UTF-16 `matched`
 * ranges or `null` when it does not match.
 */
export function classifyNameMatch(
  name: string,
  qComp: string,
  qCompLen: number,
  accented: boolean,
): { tier: NameTier; matched: MatchRange[] } | null {
  const key = accented ? fold(name) : strip(name);
  let tier: NameTier | null = null;
  if (key === qComp) {
    tier = "equal";
  } else if (key > qComp && key.startsWith(qComp)) {
    tier = "begins";
  } else {
    const chars = [...key];
    for (let i = 1; i < chars.length; i++) {
      if (WORD_BREAKS.has(chars[i - 1]!) && !WORD_BREAKS.has(chars[i]!)) {
        const tail = chars.slice(i).join("");
        if (tail.startsWith(qComp)) {
          tier = "word";
          break;
        }
      }
    }
    if (tier === null && qCompLen >= 3 && key.includes(qComp)) {
      tier = "holds";
    }
  }
  if (tier === null) return null;
  return { tier, matched: matchInName(name, qComp, !accented, tier) };
}

/** SR3: true when `place` sits at or below the user's own directory `own`. */
function isOwnPath(path: string, own: string | undefined): boolean {
  return own !== undefined && path.split(SEPARATOR).includes(own);
}

/** SC9, SR3: ordering inside a name tier (and the near tier): own first, shorter name, newest, id. */
export function compareNameHits(a: RankablePlace, b: RankablePlace, own: string | undefined): number {
  return (
    (isOwnPath(a.path, own) ? 0 : 1) - (isOwnPath(b.path, own) ? 0 : 1) ||
    [...a.name].length - [...b.name].length ||
    (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** SR7, SR3: ordering inside the text tier: own first, newest, id. */
export function compareTextHits(a: RankablePlace, b: RankablePlace, own: string | undefined): number {
  return (
    (isOwnPath(a.path, own) ? 0 : 1) - (isOwnPath(b.path, own) ? 0 : 1) ||
    (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}
