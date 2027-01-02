// Shared `Retry-After` parser for shell HTTP helpers (seconds or HTTP-date, with body `wait` fallback).
// Kept out of `state.ts` so Home's entry payload stays lean.

const RETRY_AFTER_MIN_MS = 50;
const RETRY_AFTER_DEFAULT_MS = 1_000;
const RETRY_AFTER_MAX_MS = 10_000;

function clampRetryMs(ms: number): number {
  if (!Number.isFinite(ms)) return RETRY_AFTER_DEFAULT_MS;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, Math.round(ms)));
}

/** Parses `Retry-After` (seconds or HTTP-date) with fallback to response body `wait` seconds. */
export function parseRetryAfterMs(header?: string | null, bodyWait?: unknown, nowMs = Date.now()): number {
  if (typeof header === "string" && header.trim() !== "") {
    const trimmed = header.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return clampRetryMs(Number(trimmed) * 1_000);
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) return clampRetryMs(parsedDate - nowMs);
  }
  if (typeof bodyWait === "number" && Number.isFinite(bodyWait) && bodyWait >= 0) {
    return clampRetryMs(bodyWait * 1_000);
  }
  return RETRY_AFTER_DEFAULT_MS;
}
