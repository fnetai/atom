// SM5b, SR9, UX9: pure client-side helpers for the ⌘K "Close in meaning" section.
// No DOM, Preact, or storage imports so unit tests can import directly.

export type MeaningSure = "high" | "middling" | "low";
export type MeaningFoundBy = "words" | "meaning" | "both" | "queries";
export type MeaningState = "on" | "off" | "catching_up" | "unavailable";

export interface QueryPassageHit {
  id: string;
  path: string[];
  names: string[];
  name: string;
  type: string;
  heading: string;
  text: string;
  sure: MeaningSure;
  found_by: MeaningFoundBy;
  superseded?: boolean;
}

export interface QueryAnswerShape {
  passages: QueryPassageHit[];
  meaning: MeaningState;
  calibrated?: boolean;
  more?: boolean;
  nothing_sure?: boolean;
}

export const MEANING_DEBOUNCE_MS = 500;
export const MEANING_TIMEOUT_MS = 5_000;
export const MEANING_MAX_ROWS = 5;
export const QUERY_LIMIT = 10;

export const MEANING_HEADING = "Close in meaning";
export const MEANING_WAITING_TEXT = "No atom found with these words. Looking for what is close in meaning…";

/** Collapse newlines and runs of whitespace so a passage renders as one quiet line. */
export function singleLinePassage(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Spoken once via live status region when meaning rows arrive below or without word hits. */
export function meaningAnnouncement(count: number): string {
  return `${count} more, close in meaning.`;
}

/**
 * Filter a `query` answer down to at most 5 unique atoms for "Close in meaning":
 * - Hidden (empty) when `meaning` is `"off"` or `"unavailable"`.
 * - `"on"` and `"catching_up"` keep only `high`/`middling` hits returned by meaning/both/queries
 *   (never `words`-only hits, never `low` hits).
 * - Atoms already listed above by word search are excluded.
 * - At most one row per atom (first qualifying passage in `query` order).
 */
export function pickMeaningHits(
  answer: Pick<QueryAnswerShape, "meaning" | "calibrated" | "passages"> | null | undefined,
  wordIds: ReadonlySet<string>,
  maxRows: number = MEANING_MAX_ROWS,
): QueryPassageHit[] {
  if (!answer || (answer.meaning !== "on" && answer.meaning !== "catching_up")) return [];
  if (answer.calibrated !== true) return [];
  if (!Array.isArray(answer.passages) || answer.passages.length === 0) return [];
  const seen = new Set<string>(wordIds);
  const picked: QueryPassageHit[] = [];
  for (const hit of answer.passages) {
    if (picked.length >= maxRows) break;
    if (!hit || typeof hit.id !== "string" || seen.has(hit.id)) continue;
    if (hit.sure !== "high" && hit.sure !== "middling") continue;
    if (hit.found_by !== "meaning" && hit.found_by !== "both" && hit.found_by !== "queries") continue;
    seen.add(hit.id);
    picked.push(hit);
  }
  return picked;
}
