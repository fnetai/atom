// UX7, UX4: shared line-by-line text diff view with LCS hunks, empty-context skipping,
// line-ending detection, invisible-character marking, and spoken Removed/Added prefixes.

import { agentShown } from "../../shared/agent-shown";
import {
  analyzeTextDiff,
  DEFAULT_TEXT_DIFF_WORDS,
  FRONT_PREVIEW_CHARS,
  FRONT_PREVIEW_LINES,
  FRONT_TEXT_MAX_CHARS,
  FRONT_TEXT_MAX_LINES,
  splitEolInfo,
  type DiffHunk,
  type DiffOp,
  type TextDiffSummary,
  type TextDiffWords,
} from "./text-diff-core";

export { analyzeTextDiff, buildDiffHunks, computeLineDiff } from "./text-diff-core";
export type { DiffHunk, DiffOp, TextDiffSummary, TextDiffWords };

function sliceAroundDiff(a: string, b: string, max: number): { before: string; after: string } {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  const from = Math.max(0, start - 60);
  const clip = (s: string) => {
    const end = from + max;
    const part = s.slice(from, end);
    return `${from > 0 ? "…" : ""}${part}${end < s.length ? "…" : ""}`;
  };
  return { before: clip(a), after: clip(b) };
}

function boundTextPreview(s: string): string {
  const lines = splitEolInfo(s).lines.slice(0, FRONT_PREVIEW_LINES);
  const joined = lines.join("\n");
  if (joined.length > FRONT_PREVIEW_CHARS) return `${joined.slice(0, FRONT_PREVIEW_CHARS)}…`;
  return splitEolInfo(s).lines.length > FRONT_PREVIEW_LINES || s.length > FRONT_PREVIEW_CHARS ? `${joined}…` : joined;
}

export function TextDiff({
  before,
  after,
  words = DEFAULT_TEXT_DIFF_WORDS,
}: {
  before?: string;
  after?: string;
  words?: TextDiffWords;
}) {
  const hasBefore = before !== undefined;
  const hasAfter = after !== undefined;

  if (hasBefore && hasAfter) {
    const summary = analyzeTextDiff(before, after, words);
    if (summary.onlyTrailingEol) {
      return (
        <div class="text-diff">
          {summary.notices.map((n, i) => (
            <p class="text-diff-note" key={i}>{n}</p>
          ))}
        </div>
      );
    }

    const fmt = (line: string) => agentShown(line, { forceJoiners: summary.forceJoiners });

    if (summary.hunks.length === 0) {
      const rawTooLong = before.length > FRONT_TEXT_MAX_CHARS || after.length > FRONT_TEXT_MAX_CHARS;
      return (
        <div class="text-diff">
          {summary.notices.map((n, i) => (
            <p class="text-diff-note" key={i}>{n}</p>
          ))}
          <div class="text-diff-before">
            <span class="visually-hidden">Removed: </span>
            <bdi dir="auto">{agentShown(rawTooLong ? boundTextPreview(before) : before, { forceJoiners: summary.forceJoiners, keepNewlines: true })}</bdi>
          </div>
          <div class="text-diff-after">
            <span class="visually-hidden">Added: </span>
            <bdi dir="auto">{agentShown(rawTooLong ? boundTextPreview(after) : after, { forceJoiners: summary.forceJoiners, keepNewlines: true })}</bdi>
          </div>
        </div>
      );
    }

    let remaining = FRONT_TEXT_MAX_LINES;
    const clippedHunks: Array<{ hunk: DiffHunk; ops: DiffOp[]; clippedMid: boolean }> = [];
    for (const h of summary.hunks) {
      const changedCount = h.ops.filter(o => o.kind !== "eq").length;
      if (remaining <= 0 && changedCount > 0) break;
      if (changedCount <= remaining) {
        clippedHunks.push({ hunk: h, ops: h.ops, clippedMid: false });
        remaining -= changedCount;
      } else {
        const keep: DiffOp[] = [];
        let used = 0;
        for (const op of h.ops) {
          if (op.kind === "eq") {
            keep.push(op);
          } else if (used < remaining) {
            keep.push(op);
            used++;
          }
        }
        clippedHunks.push({ hunk: h, ops: keep, clippedMid: true });
        remaining = 0;
      }
    }

    return (
      <div class="text-diff">
        {summary.notices.map((n, i) => (
          <p class="text-diff-note" key={i}>{n}</p>
        ))}
        {clippedHunks.map(({ hunk, ops, clippedMid }, hi) => {
          const singleDel = ops.filter(o => o.kind === "del");
          const singleAdd = ops.filter(o => o.kind === "add");
          const useSlice =
            singleDel.length === 1 &&
            singleAdd.length === 1 &&
            (singleDel[0]!.line.length > FRONT_PREVIEW_CHARS || singleAdd[0]!.line.length > FRONT_PREVIEW_CHARS);
          const sliced = useSlice ? sliceAroundDiff(singleDel[0]!.line, singleAdd[0]!.line, FRONT_PREVIEW_CHARS) : null;
          let delDone = false;
          let addDone = false;
          return (
            <div class="text-diff-hunk" key={hi}>
              {hunk.leadEllipsis ? <div class="text-diff-ctx" aria-hidden="true">…</div> : null}
              {ops.map((op, oi) => {
                if (op.kind === "eq") {
                  return (
                    <div class="text-diff-ctx" dir="auto" key={oi}>
                      {fmt(op.line)}
                    </div>
                  );
                }
                if (op.kind === "del") {
                  const text = sliced !== null && !delDone ? sliced.before : op.line.length > FRONT_PREVIEW_CHARS ? `${op.line.slice(0, FRONT_PREVIEW_CHARS)}…` : op.line;
                  delDone = true;
                  return (
                    <div class="text-diff-before" key={oi}>
                      <span class="text-diff-sign" aria-hidden="true">−</span>
                      <span class="visually-hidden">Removed: </span>
                      <bdi dir="auto">{fmt(text)}</bdi>
                    </div>
                  );
                }
                const text = sliced !== null && !addDone ? sliced.after : op.line.length > FRONT_PREVIEW_CHARS ? `${op.line.slice(0, FRONT_PREVIEW_CHARS)}…` : op.line;
                addDone = true;
                return (
                  <div class="text-diff-after" key={oi}>
                    <span class="text-diff-sign" aria-hidden="true">+</span>
                    <span class="visually-hidden">Added: </span>
                    <bdi dir="auto">{fmt(text)}</bdi>
                  </div>
                );
              })}
              {clippedMid || hunk.trailEllipsis ? <div class="text-diff-ctx" aria-hidden="true">…</div> : null}
            </div>
          );
        })}
      </div>
    );
  }

  const rawTooLong = (hasBefore && before.length > FRONT_TEXT_MAX_CHARS) || (hasAfter && after.length > FRONT_TEXT_MAX_CHARS);
  return (
    <div class="text-diff">
      {hasBefore ? (
        <div class="text-diff-before">
          <span class="visually-hidden">Removed: </span>
          <bdi dir="auto">{agentShown(rawTooLong ? boundTextPreview(before) : before, { keepNewlines: true })}</bdi>
        </div>
      ) : null}
      {hasAfter ? (
        <div class="text-diff-after">
          <span class="visually-hidden">Added: </span>
          <bdi dir="auto">{agentShown(rawTooLong ? boundTextPreview(after) : after, { keepNewlines: true })}</bdi>
        </div>
      ) : null}
    </div>
  );
}
