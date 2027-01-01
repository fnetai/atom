// GR4, d7: shell-side wiki-link map and pressed-key resolver for built-in Markdown readers.
// Security invariant: the sandboxed frame never calls `/links` and never receives IDs, names,
// paths, or `catching_up` status. It receives only resolved folded `kind === "link"` keys, and
// sends back only `{ atom: "wiki-link-press", key }`. The shell looks up `key` in its own map,
// re-checks `/links` once on unresolved presses, and decides whether to open, stay quiet, or
// offer creating the note in the same folder.

import { fold } from "../shared/fold";
import { api, type Answer } from "./api";

export const WIKI_LINK_KEY_MAX_BYTES = 255;
export const WIKI_LINK_PRESS_CAP = 200;
export const WIKI_LINK_TIMEOUT_MS = 10_000;

const RETRY_AFTER_MIN_MS = 50;
const RETRY_AFTER_DEFAULT_MS = 1_000;
const RETRY_AFTER_MAX_MS = 10_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const utf8 = new TextEncoder();

export interface FrameWikiLinkTarget {
  key: string;
  id: string;
  name: string;
  path: string[];
}

export type WikiLinkPressOutcome =
  | { kind: "open"; target: FrameWikiLinkTarget }
  | { kind: "catching_up"; atomId: string; key: string }
  | { kind: "quiet_missing"; atomId: string; key: string }
  | { kind: "offer_create"; atomId: string; parentId: string; key: string }
  | { kind: "ignored" };

export interface FrameWikiLinkBinding {
  frame: string;
  atomId: string;
  parentId?: string | null;
  postResolved: (resolvedKeys: string[]) => void;
}

export interface FrameWikiLinksDeps {
  fetchLinks: (atomId: string, signal: AbortSignal) => Promise<Answer<{ links?: unknown; catching_up?: unknown }>>;
  fetchParentId: (atomId: string, signal: AbortSignal) => Promise<string | null | undefined>;
  canCreate: (parentId: string) => Promise<boolean>;
  onOpen: (target: FrameWikiLinkTarget) => void;
  onOutcome: (outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void;
}

interface ActiveBinding {
  frame: string;
  atomId: string;
  parentId: string | null | undefined;
  postResolved: (resolvedKeys: string[]) => void;
  delivered: boolean;
  loaded: boolean;
  catchingUp: boolean;
  byKey: Map<string, FrameWikiLinkTarget>;
  pressCount: number;
  pressInFlight: boolean;
  abort: AbortController;
}

/** Validates that a frame-supplied key is a canonical folded UTF-8 link key within 255 bytes. */
export function validateWikiLinkKey(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (!raw.isWellFormed() || CONTROL_CHAR_RE.test(raw)) return null;
  if (utf8.encode(raw).byteLength > WIKI_LINK_KEY_MAX_BYTES) return null;
  if (raw !== fold(raw)) return null;
  return raw;
}

/** True for relative/absolute/dot path links where creating a sibling note is never offered. */
export function isPathLinkKey(key: string): boolean {
  return key.includes("/") || key === "." || key === "..";
}

/** Builds a key-indexed map of resolved `kind === "link"` entries, ignoring refs/triggers and malformed rows. */
export function extractLinkTargets(rawLinks: unknown): Map<string, FrameWikiLinkTarget> {
  const byKey = new Map<string, FrameWikiLinkTarget>();
  if (!Array.isArray(rawLinks)) return byKey;
  for (const item of rawLinks) {
    if (item === null || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (row.kind !== "link") continue;
    const key = validateWikiLinkKey(row.key);
    if (key === null || byKey.has(key)) continue;
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    if (typeof row.name !== "string") continue;
    const path = Array.isArray(row.path) ? row.path.filter((p): p is string => typeof p === "string") : [];
    byKey.set(key, { key, id: row.id, name: row.name, path });
  }
  return byKey;
}

function clampRetryMs(ms: number): number {
  if (!Number.isFinite(ms)) return RETRY_AFTER_DEFAULT_MS;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, Math.round(ms)));
}

function parseRetryAfterMs(header?: string | null, bodyWait?: unknown, nowMs = Date.now()): number {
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

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchJsonWithTimeout<T>(url: string, parentSignal: AbortSignal): Promise<Answer<T>> {
  const child = new AbortController();
  let timedOut = false;
  const onParentAbort = () => child.abort();
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    child.abort();
  }, WIKI_LINK_TIMEOUT_MS);
  try {
    const res = await api<T>(url, { passive: true, signal: child.signal });
    if (timedOut && !parentSignal.aborted) {
      return { ok: false, status: 0, data: { error: "network.failed" } as T };
    }
    return res;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

async function defaultFetchLinks(
  atomId: string,
  signal: AbortSignal,
): Promise<Answer<{ links?: unknown; catching_up?: unknown }>> {
  const url = `/api/v1/atoms/${encodeURIComponent(atomId)}/links?kind=link`;
  const first = await fetchJsonWithTimeout<{ links?: unknown; catching_up?: unknown; wait?: unknown }>(url, signal);
  if (first.aborted || first.status !== 429) return first;
  const waitMs = parseRetryAfterMs(first.retryAfter, first.data?.wait);
  const waited = await sleepAbortable(waitMs, signal);
  if (!waited) return { ok: false, status: -1, data: null, aborted: true };
  return fetchJsonWithTimeout<{ links?: unknown; catching_up?: unknown }>(url, signal);
}

async function defaultFetchParentId(atomId: string, signal: AbortSignal): Promise<string | null | undefined> {
  const res = await fetchJsonWithTimeout<{ parent_id?: unknown }>(`/api/v1/atoms/${encodeURIComponent(atomId)}`, signal);
  if (res.aborted || signal.aborted) return undefined;
  if (!res.ok || res.data === null || typeof res.data !== "object") return null;
  return typeof res.data.parent_id === "string" && res.data.parent_id.length > 0 ? res.data.parent_id : null;
}

export interface FrameWikiLinksController {
  start(binding: FrameWikiLinkBinding): void;
  markDelivered(frame: string): void;
  clear(frame?: string): void;
  handlePress(frame: string, rawKey: unknown): Promise<WikiLinkPressOutcome>;
  setOutcomeListener(fn: ((outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void) | null): void;
}

/** Creates an isolated controller managing the active reader frame's wiki-link map and press handling. */
export function createFrameWikiLinksController(overrides?: Partial<FrameWikiLinksDeps>): FrameWikiLinksController {
  let active: ActiveBinding | null = null;
  let outcomeListener: ((outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void) | null = null;

  const deps: FrameWikiLinksDeps = {
    fetchLinks: overrides?.fetchLinks ?? defaultFetchLinks,
    fetchParentId: overrides?.fetchParentId ?? defaultFetchParentId,
    canCreate: overrides?.canCreate ?? (parentId => import("./changing").then(m => m.can(parentId, "atom.create"))),
    onOpen: overrides?.onOpen ?? (target => {
      void import("./address").then(m => m.go({ place: "atoms", id: target.id }));
    }),
    onOutcome: overrides?.onOutcome ?? (outcome => outcomeListener?.(outcome)),
  };

  function isCurrent(binding: ActiveBinding): boolean {
    return active === binding && !binding.abort.signal.aborted;
  }

  function applyLinksAnswer(binding: ActiveBinding, data: { links?: unknown; catching_up?: unknown } | null): boolean {
    if (data === null || typeof data !== "object") return false;
    binding.byKey = extractLinkTargets(data.links);
    binding.catchingUp = data.catching_up === true;
    binding.loaded = true;
    if (binding.delivered) {
      binding.postResolved([...binding.byKey.keys()]);
    }
    return true;
  }

  function clear(frame?: string): void {
    if (active === null) return;
    if (frame !== undefined && active.frame !== frame) return;
    const prev = active;
    active = null;
    prev.abort.abort();
  }

  function start(binding: FrameWikiLinkBinding): void {
    clear();
    const next: ActiveBinding = {
      frame: binding.frame,
      atomId: binding.atomId,
      parentId: binding.parentId,
      postResolved: binding.postResolved,
      delivered: false,
      loaded: false,
      catchingUp: false,
      byKey: new Map(),
      pressCount: 0,
      pressInFlight: false,
      abort: new AbortController(),
    };
    active = next;
    void deps.fetchLinks(next.atomId, next.abort.signal).then(
      res => {
        if (!isCurrent(next) || res.aborted) return;
        if (res.ok) {
          applyLinksAnswer(next, res.data);
        }
      },
      () => {
        // Silent initial failure; pressing an unresolved link re-checks `/links`.
      },
    );
  }

  function markDelivered(frame: string): void {
    if (active === null || active.frame !== frame) return;
    active.delivered = true;
    if (active.loaded) {
      active.postResolved([...active.byKey.keys()]);
    }
  }

  async function handlePress(frame: string, rawKey: unknown): Promise<WikiLinkPressOutcome> {
    const binding = active;
    if (binding === null || binding.frame !== frame || !binding.delivered || binding.abort.signal.aborted) {
      return { kind: "ignored" };
    }
    const key = validateWikiLinkKey(rawKey);
    if (key === null) return { kind: "ignored" };
    if (binding.pressCount >= WIKI_LINK_PRESS_CAP || binding.pressInFlight) {
      return { kind: "ignored" };
    }
    binding.pressCount++;

    const known = binding.byKey.get(key);
    if (known !== undefined) {
      const outcome: WikiLinkPressOutcome = { kind: "open", target: known };
      deps.onOpen(known);
      deps.onOutcome(outcome);
      return outcome;
    }

    binding.pressInFlight = true;
    try {
      let res: Answer<{ links?: unknown; catching_up?: unknown }>;
      try {
        res = await deps.fetchLinks(binding.atomId, binding.abort.signal);
      } catch {
        if (!isCurrent(binding)) return { kind: "ignored" };
        const outcome: WikiLinkPressOutcome = { kind: "quiet_missing", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }
      if (!isCurrent(binding) || res.aborted) return { kind: "ignored" };
      if (!res.ok || !applyLinksAnswer(binding, res.data)) {
        const outcome: WikiLinkPressOutcome = { kind: "quiet_missing", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }

      const refreshed = binding.byKey.get(key);
      if (refreshed !== undefined) {
        const outcome: WikiLinkPressOutcome = { kind: "open", target: refreshed };
        deps.onOpen(refreshed);
        deps.onOutcome(outcome);
        return outcome;
      }

      if (binding.catchingUp) {
        const outcome: WikiLinkPressOutcome = { kind: "catching_up", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }

      if (isPathLinkKey(key)) {
        const outcome: WikiLinkPressOutcome = { kind: "quiet_missing", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }

      let parentId = binding.parentId;
      if (parentId === undefined) {
        try {
          parentId = await deps.fetchParentId(binding.atomId, binding.abort.signal);
        } catch {
          if (!isCurrent(binding)) return { kind: "ignored" };
          parentId = null;
        }
        if (!isCurrent(binding) || parentId === undefined) return { kind: "ignored" };
        binding.parentId = parentId;
      }
      if (parentId === null) {
        const outcome: WikiLinkPressOutcome = { kind: "quiet_missing", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }

      let mayCreate = false;
      try {
        mayCreate = await deps.canCreate(parentId);
      } catch {
        mayCreate = false;
      }
      if (!isCurrent(binding)) return { kind: "ignored" };
      if (!mayCreate) {
        const outcome: WikiLinkPressOutcome = { kind: "quiet_missing", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }

      const outcome: WikiLinkPressOutcome = { kind: "offer_create", atomId: binding.atomId, parentId, key };
      deps.onOutcome(outcome);
      return outcome;
    } finally {
      if (active === binding) binding.pressInFlight = false;
    }
  }

  return {
    start,
    markDelivered,
    clear,
    handlePress,
    setOutcomeListener(fn) {
      outcomeListener = fn;
    },
  };
}

const shellWikiLinks = createFrameWikiLinksController();

/** Starts wiki-link tracking for the active built-in read-mode Markdown frame. */
export const startWikiLinksForFrame = (binding: FrameWikiLinkBinding): void => shellWikiLinks.start(binding);
/** Marks the active frame as having received its initial props so resolved keys may be posted. */
export const markWikiLinkFrameDelivered = (frame: string): void => shellWikiLinks.markDelivered(frame);
/** Clears wiki-link state (and aborts in-flight lookups) for the active frame or a specific frame URL. */
export const clearWikiLinkFrame = (frame?: string): void => shellWikiLinks.clear(frame);
/** Handles a `{ atom: "wiki-link-press", key }` message from the active reader frame. */
export const handleWikiLinkPress = (frame: string, rawKey: unknown): Promise<WikiLinkPressOutcome> =>
  shellWikiLinks.handlePress(frame, rawKey);
/** Registers the shell UI listener for resolved/unresolved wiki-link press outcomes (Sheet / bottom status). */
export const onWikiLinkOutcome = (
  fn: ((outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void) | null,
): void => shellWikiLinks.setOutcomeListener(fn);
