// Pure line-by-line LCS diff, hunk grouping, empty-context skipping, and line-ending analysis
// shared by `text-diff.tsx` and server unit tests without pulling DOM types into root typecheck.

export interface TextDiffWords {
  onlyInvisibleChange: string;
  onlyEndLineEndChange: string;
  lineEndsAlsoChange: string;
  endLineEndAlsoChanges: string;
}

export const DEFAULT_TEXT_DIFF_WORDS: TextDiffWords = {
  onlyInvisibleChange: "Only spaces, line ends or invisible characters change here.",
  onlyEndLineEndChange: "Only the line end at the end of the file changes.",
  lineEndsAlsoChange: "Line ends also change here.",
  endLineEndAlsoChanges: "The line end at the end of the file also changes.",
};

export const LCS_CELL_LIMIT = 250_000;
export const LCS_LINE_LIMIT = 2000;
export const FRONT_TEXT_MAX_CHARS = 2000;
export const FRONT_TEXT_MAX_LINES = 24;
export const FRONT_PREVIEW_CHARS = 800;
export const FRONT_PREVIEW_LINES = 12;

const SPACE_OR_INVISIBLE_RE =
  /[\s\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029\ufff9-\ufffb]/gu;
const JOINER_RE = /[\u200c\u200d]/g;

function joinerCount(s: string): string {
  return (s.match(JOINER_RE) ?? []).join("");
}

export function splitEolInfo(s: string): { lines: string[]; interiorEols: string[]; trailingEol: string } {
  const lines: string[] = [];
  const eols: string[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\r" && s[i + 1] === "\n") {
      lines.push(s.slice(start, i));
      eols.push("\r\n");
      i++;
      start = i + 1;
    } else if (ch === "\n") {
      lines.push(s.slice(start, i));
      eols.push("\n");
      start = i + 1;
    }
  }
  const rest = s.slice(start);
  if (rest === "" && eols.length > 0) {
    return { lines, interiorEols: eols.slice(0, -1), trailingEol: eols[eols.length - 1]! };
  }
  lines.push(rest);
  return { lines, interiorEols: eols, trailingEol: "" };
}

function sameArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export type DiffOp = { kind: "eq" | "del" | "add"; line: string };

/** Computes line-level diff operations via LCS within a bounded DP grid, falling back to prefix/suffix past the bound. */
export function computeLineDiff(beforeLines: readonly string[], afterLines: readonly string[]): { ops: DiffOp[]; boundedFallback: boolean } {
  let pre = 0;
  while (pre < beforeLines.length && pre < afterLines.length && beforeLines[pre] === afterLines[pre]) pre++;
  let suf = 0;
  while (
    pre + suf < beforeLines.length &&
    pre + suf < afterLines.length &&
    beforeLines[beforeLines.length - 1 - suf] === afterLines[afterLines.length - 1 - suf]
  ) {
    suf++;
  }
  const bMid = beforeLines.slice(pre, beforeLines.length - suf);
  const aMid = afterLines.slice(pre, afterLines.length - suf);

  const ops: DiffOp[] = [];
  for (let i = 0; i < pre; i++) ops.push({ kind: "eq", line: beforeLines[i]! });

  let boundedFallback = false;
  if (bMid.length === 0) {
    for (const line of aMid) ops.push({ kind: "add", line });
  } else if (aMid.length === 0) {
    for (const line of bMid) ops.push({ kind: "del", line });
  } else if (bMid.length <= LCS_LINE_LIMIT && aMid.length <= LCS_LINE_LIMIT && bMid.length * aMid.length <= LCS_CELL_LIMIT) {
    const m = bMid.length;
    const n = aMid.length;
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * stride + j] =
          bMid[i] === aMid[j]
            ? dp[(i + 1) * stride + (j + 1)]! + 1
            : Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + (j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (bMid[i] === aMid[j]) {
        ops.push({ kind: "eq", line: bMid[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ kind: "del", line: bMid[i]! });
        i++;
      } else {
        ops.push({ kind: "add", line: aMid[j]! });
        j++;
      }
    }
    while (i < m) ops.push({ kind: "del", line: bMid[i++]! });
    while (j < n) ops.push({ kind: "add", line: aMid[j++]! });
  } else {
    boundedFallback = true;
    for (const line of bMid) ops.push({ kind: "del", line });
    for (const line of aMid) ops.push({ kind: "add", line });
  }

  for (let i = beforeLines.length - suf; i < beforeLines.length; i++) ops.push({ kind: "eq", line: beforeLines[i]! });
  return { ops, boundedFallback };
}

export interface DiffHunk {
  ops: DiffOp[];
  leadEllipsis: boolean;
  trailEllipsis: boolean;
}

/** Splits diff operations into hunks around changed spans, keeping 1 non-empty context line on each side. */
export function buildDiffHunks(ops: readonly DiffOp[]): DiffHunk[] {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind === "eq") continue;
    const rawStart = i > 0 && ops[i - 1]!.kind === "eq" && ops[i - 1]!.line !== "" ? i - 1 : i;
    let j = i;
    while (j < ops.length && ops[j]!.kind !== "eq") j++;
    const rawEnd = j < ops.length && ops[j]!.kind === "eq" && ops[j]!.line !== "" ? j + 1 : j;
    const prev = ranges[ranges.length - 1];
    if (prev !== undefined && rawStart <= prev.end) {
      prev.end = Math.max(prev.end, rawEnd);
    } else {
      ranges.push({ start: rawStart, end: rawEnd });
    }
    i = j - 1;
  }
  return ranges.map((r, idx) => {
    const prevEnd = idx > 0 ? ranges[idx - 1]!.end : 0;
    const leadEllipsis = idx > 0 ? r.start > prevEnd : r.start > 0;
    const trailEllipsis = idx === ranges.length - 1 && r.end < ops.length;
    return { ops: ops.slice(r.start, r.end), leadEllipsis, trailEllipsis };
  });
}

export interface TextDiffSummary {
  tooLong: boolean;
  notices: string[];
  onlyTrailingEol: boolean;
  hunks: DiffHunk[];
  forceJoiners: boolean;
}

export function analyzeTextDiff(before: string, after: string, words: TextDiffWords = DEFAULT_TEXT_DIFF_WORDS): TextDiffSummary {
  const bInfo = splitEolInfo(before);
  const aInfo = splitEolInfo(after);
  const linesEqual = sameArray(bInfo.lines, aInfo.lines);
  const exactInteriorEolChanged = !sameArray(bInfo.interiorEols, aInfo.interiorEols);
  const trailingEolChanged = bInfo.trailingEol !== aInfo.trailingEol;
  const forceJoiners = joinerCount(before) !== joinerCount(after);
  const rawTooLong = before.length > FRONT_TEXT_MAX_CHARS || after.length > FRONT_TEXT_MAX_CHARS;

  if (linesEqual && !exactInteriorEolChanged && trailingEolChanged) {
    return {
      tooLong: false,
      notices: [words.onlyEndLineEndChange],
      onlyTrailingEol: true,
      hunks: [],
      forceJoiners,
    };
  }

  const lineEol = (info: { lines: string[]; interiorEols: string[]; trailingEol: string }, i: number): string =>
    i < info.interiorEols.length ? info.interiorEols[i]! : info.trailingEol;
  const neighborEol = (info: { lines: string[]; interiorEols: string[]; trailingEol: string }, i: number, fallbackIdx: number): string => {
    if (i > 0) {
      const prev = lineEol(info, i - 1);
      if (prev !== "") return prev;
    }
    return fallbackIdx < info.lines.length ? lineEol(info, fallbackIdx) : "";
  };

  const { ops, boundedFallback } = computeLineDiff(bInfo.lines, aInfo.lines);
  // Compare line ends of every kept non-final line, every removed/added pair in order inside a
  // hunk, and every remaining added line against the line before it (or after the hunk if first).
  let interiorEolChanged = false;
  if (linesEqual) {
    interiorEolChanged = exactInteriorEolChanged;
  } else {
    let bi = 0;
    let ai = 0;
    for (let oi = 0; oi < ops.length; ) {
      const op = ops[oi]!;
      if (op.kind === "eq") {
        const bEol = lineEol(bInfo, bi);
        const aEol = lineEol(aInfo, ai);
        const bothLast = bi === bInfo.lines.length - 1 && ai === aInfo.lines.length - 1;
        if (!bothLast) {
          if (bEol !== "" && aEol !== "" && bEol !== aEol) {
            interiorEolChanged = true;
            break;
          }
          if (bEol === "" && aEol !== "") {
            const ref = neighborEol(bInfo, bi, bi + 1) || neighborEol(aInfo, ai, ai + 1);
            if (ref !== "" && aEol !== ref) {
              interiorEolChanged = true;
              break;
            }
          }
        }
        bi++;
        ai++;
        oi++;
        continue;
      }
      const dels: number[] = [];
      const adds: number[] = [];
      while (oi < ops.length && ops[oi]!.kind !== "eq") {
        if (ops[oi]!.kind === "del") {
          dels.push(bi++);
        } else {
          adds.push(ai++);
        }
        oi++;
      }
      const paired = Math.min(dels.length, adds.length);
      for (let k = 0; k < paired; k++) {
        const bEol = lineEol(bInfo, dels[k]!);
        const aEol = lineEol(aInfo, adds[k]!);
        if (bEol !== "" && aEol !== "" && bEol !== aEol) {
          interiorEolChanged = true;
          break;
        }
        if (bEol === "" && aEol !== "") {
          const ref = neighborEol(bInfo, dels[k]!, bi) || neighborEol(aInfo, adds[k]!, ai);
          if (ref !== "" && aEol !== ref) {
            interiorEolChanged = true;
            break;
          }
        }
      }
      if (interiorEolChanged) break;
      for (let k = paired; k < adds.length; k++) {
        const idx = adds[k]!;
        const aEol = lineEol(aInfo, idx);
        if (aEol === "") continue;
        const ref = neighborEol(aInfo, idx, ai);
        if (ref !== "" && aEol !== ref) {
          interiorEolChanged = true;
          break;
        }
      }
      if (interiorEolChanged) break;
    }
    // Whatever the pairs say, a kind of line end the text did not have before is never silent.
    const had = new Set([...bInfo.interiorEols, bInfo.trailingEol].filter(eol => eol !== ""));
    if (had.size > 0 && aInfo.interiorEols.some(eol => !had.has(eol))) interiorEolChanged = true;
  }

  const strip = (s: string) => s.replace(SPACE_OR_INVISIBLE_RE, "");
  const onlyInvisible = before !== after && strip(before) === strip(after);
  const notices: string[] = [];
  if (onlyInvisible) notices.push(words.onlyInvisibleChange);
  else if (interiorEolChanged) notices.push(words.lineEndsAlsoChange);
  else if (trailingEolChanged) notices.push(words.endLineEndAlsoChanges);

  const hunks = buildDiffHunks(ops);
  const changedLines = hunks.reduce((acc, h) => acc + h.ops.filter(o => o.kind !== "eq").length, 0);
  const longLine = hunks.some(h => h.ops.some(o => o.line.length > FRONT_PREVIEW_CHARS));
  return {
    tooLong: hunks.length === 0 ? rawTooLong : boundedFallback || changedLines > FRONT_TEXT_MAX_LINES || longLine,
    notices,
    onlyTrailingEol: false,
    hunks,
    forceJoiners,
  };
}
