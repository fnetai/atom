// GR4, d7: shell-side wiki-link map and pressed-key resolver for built-in Markdown readers.
// Security invariant: the sandboxed frame never calls `/links` and never receives IDs, names,
// paths, or why a map is incomplete. It requests links via `{ atom: "wiki-links-wanted" }` only
// when the drawn note holds at least one `[[...]]`, receives only `{ resolved, complete }`, and
// sends back `{ atom: "wiki-link-press", key, name }` (accepted only when `fold(name) === key`
// and `name` passes note-name rules). The shell looks up `key` in its own map, re-checks `/links`
// once on unresolved presses, and decides the outcome.
// Lifecycle note: when wiring the Sheet and non-shifting bottom status, mount the single
// `onWikiLinkOutcome` listener at reader/shell lifetime so no press is dropped while a view mounts.
// Frame-side invariant: whenever a reader renders a new set of wiki-link keys, treat that set as
// incomplete (`complete: false`) until the answer to its own `wiki-links-wanted` ask arrives.

import { fold } from "../shared/fold";
import { api, type Answer } from "./api";
import { parseRetryAfterMs } from "./retry-after";
import { clearWikiLinkUi, showWikiLinkStatus, wikiLinkOffer } from "./wiki-link-ui";

export const WIKI_LINK_KEY_MAX_BYTES = 255;
export const WIKI_LINK_PRESS_CAP = 200;
export const WIKI_LINKS_WANTED_CAP = 200;
export const WIKI_LINK_TIMEOUT_MS = 10_000;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const utf8 = new TextEncoder();

export interface FrameWikiLinkTarget {
  key: string;
  id: string;
  name: string;
  path: string[];
}

export interface FrameWikiLinksSnapshot {
  resolved: string[];
  supersedesResolved: string[];
  complete: boolean;
}

export type ParentIdResult =
  | { kind: "aborted" }
  | { kind: "failed" }
  | { kind: "ok"; parentId: string | null };

export type WikiLinkPressOutcome =
  | { kind: "open"; target: FrameWikiLinkTarget }
  | { kind: "catching_up"; atomId: string; key: string }
  | { kind: "incomplete"; atomId: string; key: string }
  | { kind: "quiet_missing"; atomId: string; key: string }
  | { kind: "failed"; atomId: string; key: string }
  | { kind: "offer_create"; atomId: string; parentId: string; key: string; name: string }
  | { kind: "ignored" };

export interface FrameWikiLinkBinding {
  frame: string;
  atomId: string;
  parentId?: string | null;
  postState: (state: FrameWikiLinksSnapshot) => void;
  onOpen?: (target: FrameWikiLinkTarget) => void;
}

export interface FrameWikiLinksDeps {
  fetchLinks: (
    atomId: string,
    signal: AbortSignal,
  ) => Promise<Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>>;
  fetchParentId: (atomId: string, signal: AbortSignal) => Promise<ParentIdResult>;
  canCreate: (parentId: string) => Promise<boolean>;
  onOpen: (target: FrameWikiLinkTarget) => void;
  onOutcome: (outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void;
}

interface ActiveBinding {
  frame: string;
  atomId: string;
  parentId: string | null | undefined;
  postState: (state: FrameWikiLinksSnapshot) => void;
  onOpen?: (target: FrameWikiLinkTarget) => void;
  delivered: boolean;
  complete: boolean;
  catchingUp: boolean;
  more: boolean;
  byKey: Map<string, FrameWikiLinkTarget>;
  supersedesByKey: Map<string, FrameWikiLinkTarget>;
  wantedCount: number;
  wantedInFlight: boolean;
  wantedPending: boolean;
  pressCount: number;
  pressInFlight: boolean;
  abort: AbortController;
}

/** Validates that a frame-supplied key is a canonical folded UTF-8 link key within 255 bytes. */
export function validateWikiLinkKey(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > WIKI_LINK_KEY_MAX_BYTES) return null;
  if (!raw.isWellFormed() || CONTROL_CHAR_RE.test(raw)) return null;
  if (utf8.encode(raw).byteLength > WIKI_LINK_KEY_MAX_BYTES) return null;
  if (raw !== fold(raw)) return null;
  return raw;
}

/**
 * Validates the written target name accompanying `{ atom: "wiki-link-press", key, name }`:
 * trimmed, well-formed, no control characters, within 255 UTF-8 bytes, and folds strictly to `key`.
 */
export function validateWikiLinkName(raw: unknown, key: string): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (raw !== raw.trim()) return null;
  if (!raw.isWellFormed() || CONTROL_CHAR_RE.test(raw)) return null;
  if (utf8.encode(raw).byteLength > WIKI_LINK_KEY_MAX_BYTES) return null;
  if (fold(raw) !== key) return null;
  return raw;
}

/** True for relative/absolute/dot path links where creating a sibling note is never offered. */
export function isPathLinkKey(key: string): boolean {
  return key.includes("/") || key === "." || key === "..";
}

/** Checks that creating `<name>.md` (or `<name>` when already ending in `.md`) fits the 255-byte name limit. */
function fitsNewNoteFileName(name: string): boolean {
  const fileName = name.toLowerCase().endsWith(".md") ? name : `${name}.md`;
  return fileName.trim() !== "" && utf8.encode(fileName).byteLength <= WIKI_LINK_KEY_MAX_BYTES;
}

/** Builds a key-indexed map of resolved `kind === "link"` entries, ignoring refs/triggers and malformed rows. */
export function extractLinkTargets(rawLinks: unknown): Map<string, FrameWikiLinkTarget> {
  return extractTargetsByKind(rawLinks, "link");
}

/** Builds a key-indexed map of resolved `kind === "supersedes"` entries for linking head properties. */
export function supersedesLinkTargets(rawLinks: unknown): Map<string, FrameWikiLinkTarget> {
  return extractTargetsByKind(rawLinks, "supersedes");
}

function extractTargetsByKind(rawLinks: unknown, wantKind: "link" | "supersedes"): Map<string, FrameWikiLinkTarget> {
  const byKey = new Map<string, FrameWikiLinkTarget>();
  if (!Array.isArray(rawLinks)) return byKey;
  for (const item of rawLinks) {
    if (item === null || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (row.kind !== wantKind) continue;
    const key = validateWikiLinkKey(row.key);
    if (key === null || byKey.has(key)) continue;
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    if (typeof row.name !== "string") continue;
    const path = Array.isArray(row.path) ? row.path.filter((p): p is string => typeof p === "string") : [];
    byKey.set(key, { key, id: row.id, name: row.name, path });
  }
  return byKey;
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
): Promise<Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>> {
  const url = `/api/v1/atoms/${encodeURIComponent(atomId)}/links`;
  const first = await fetchJsonWithTimeout<{ links?: unknown; catching_up?: unknown; more?: unknown; wait?: unknown }>(url, signal);
  if (first.aborted || first.status !== 429) return first;
  const waitMs = parseRetryAfterMs(first.retryAfter, first.data?.wait);
  const waited = await sleepAbortable(waitMs, signal);
  if (!waited) return { ok: false, status: -1, data: null, aborted: true };
  return fetchJsonWithTimeout<{ links?: unknown; catching_up?: unknown; more?: unknown }>(url, signal);
}

async function defaultFetchParentId(atomId: string, signal: AbortSignal): Promise<ParentIdResult> {
  const res = await fetchJsonWithTimeout<{ parent_id?: unknown }>(`/api/v1/atoms/${encodeURIComponent(atomId)}`, signal);
  if (res.aborted || signal.aborted) return { kind: "aborted" };
  if (!res.ok || res.status !== 200 || res.data === null || typeof res.data !== "object") {
    return { kind: "failed" };
  }
  const parentId = typeof res.data.parent_id === "string" && res.data.parent_id.length > 0 ? res.data.parent_id : null;
  return { kind: "ok", parentId };
}

export interface FrameWikiLinksController {
  start(binding: FrameWikiLinkBinding): void;
  markDelivered(frame: string): void;
  clear(frame?: string): void;
  handleWanted(frame: string): Promise<void>;
  handlePress(frame: string, rawKey: unknown, rawName: unknown): Promise<WikiLinkPressOutcome>;
  handleSupersedesPress(frame: string, rawKey: unknown): boolean;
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
      active?.onOpen?.(target);
    }),
    onOutcome: overrides?.onOutcome ?? (outcome => outcomeListener?.(outcome)),
  };

  function isCurrent(binding: ActiveBinding): boolean {
    return active === binding && !binding.abort.signal.aborted;
  }

  function pushState(binding: ActiveBinding): void {
    if (!binding.delivered) return;
    binding.postState({
      resolved: [...binding.byKey.keys()],
      supersedesResolved: [...binding.supersedesByKey.keys()],
      complete: binding.complete,
    });
  }

  function applyLinksAnswer(
    binding: ActiveBinding,
    data: { links?: unknown; catching_up?: unknown; more?: unknown } | null,
  ): boolean {
    if (data === null || typeof data !== "object") return false;
    binding.byKey = extractLinkTargets(data.links);
    binding.supersedesByKey = supersedesLinkTargets(data.links);
    binding.catchingUp = data.catching_up === true;
    binding.more = data.more === true;
    binding.complete = !binding.catchingUp && !binding.more;
    pushState(binding);
    return true;
  }

  function markIncomplete(binding: ActiveBinding): void {
    binding.complete = false;
    pushState(binding);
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
    active = {
      frame: binding.frame,
      atomId: binding.atomId,
      parentId: binding.parentId,
      postState: binding.postState,
      onOpen: binding.onOpen,
      delivered: false,
      complete: false,
      catchingUp: false,
      more: false,
      byKey: new Map(),
      supersedesByKey: new Map(),
      wantedCount: 0,
      wantedInFlight: false,
      wantedPending: false,
      pressCount: 0,
      pressInFlight: false,
      abort: new AbortController(),
    };
  }

  function markDelivered(frame: string): void {
    if (active === null || active.frame !== frame) return;
    active.delivered = true;
  }

  async function handleWanted(frame: string): Promise<void> {
    const binding = active;
    if (binding === null || binding.frame !== frame || !binding.delivered || binding.abort.signal.aborted) {
      return;
    }
    if (binding.wantedInFlight) {
      // Coalesce overlapping asks into a single follow-up run (never a queue).
      binding.wantedPending = true;
      return;
    }
    if (binding.wantedCount >= WIKI_LINKS_WANTED_CAP) {
      return;
    }
    binding.wantedInFlight = true;
    try {
      while (isCurrent(binding) && binding.wantedCount < WIKI_LINKS_WANTED_CAP) {
        binding.wantedPending = false;
        binding.wantedCount++;
        let res: Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>;
        try {
          res = await deps.fetchLinks(binding.atomId, binding.abort.signal);
        } catch {
          if (!isCurrent(binding)) return;
          if (binding.wantedPending && binding.wantedCount < WIKI_LINKS_WANTED_CAP) continue;
          markIncomplete(binding);
          return;
        }
        if (!isCurrent(binding) || res.aborted) return;
        if (binding.wantedPending) {
          // A newer ask arrived while this fetch was in flight; never report `complete: true`
          // for the superseded answer. Keep fresh rows if valid, then run once more.
          if (res.ok && res.status === 200 && res.data !== null && typeof res.data === "object") {
            binding.byKey = extractLinkTargets(res.data.links);
            binding.supersedesByKey = supersedesLinkTargets(res.data.links);
            binding.catchingUp = res.data.catching_up === true;
            binding.more = res.data.more === true;
            binding.complete = false;
          }
          if (binding.wantedCount < WIKI_LINKS_WANTED_CAP) continue;
          markIncomplete(binding);
          return;
        }
        if (!res.ok || res.status !== 200 || !applyLinksAnswer(binding, res.data)) {
          markIncomplete(binding);
        }
        return;
      }
    } finally {
      if (active === binding) {
        binding.wantedInFlight = false;
        binding.wantedPending = false;
      }
    }
  }

  async function handlePress(frame: string, rawKey: unknown, rawName: unknown): Promise<WikiLinkPressOutcome> {
    const binding = active;
    if (binding === null || binding.frame !== frame || !binding.delivered || binding.abort.signal.aborted) {
      return { kind: "ignored" };
    }
    const key = validateWikiLinkKey(rawKey);
    if (key === null) return { kind: "ignored" };
    const name = validateWikiLinkName(rawName, key);
    if (name === null) return { kind: "ignored" };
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
      let res: Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>;
      try {
        res = await deps.fetchLinks(binding.atomId, binding.abort.signal);
      } catch {
        if (!isCurrent(binding)) return { kind: "ignored" };
        markIncomplete(binding);
        const outcome: WikiLinkPressOutcome = { kind: "failed", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }
      if (!isCurrent(binding) || res.aborted) return { kind: "ignored" };
      if (!res.ok || res.status !== 200 || !applyLinksAnswer(binding, res.data)) {
        markIncomplete(binding);
        const outcome: WikiLinkPressOutcome = { kind: "failed", atomId: binding.atomId, key };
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

      if (binding.more) {
        const outcome: WikiLinkPressOutcome = { kind: "incomplete", atomId: binding.atomId, key };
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
        let parentRes: ParentIdResult;
        try {
          parentRes = await deps.fetchParentId(binding.atomId, binding.abort.signal);
        } catch {
          if (!isCurrent(binding)) return { kind: "ignored" };
          const outcome: WikiLinkPressOutcome = { kind: "failed", atomId: binding.atomId, key };
          deps.onOutcome(outcome);
          return outcome;
        }
        if (!isCurrent(binding) || parentRes.kind === "aborted") return { kind: "ignored" };
        if (parentRes.kind === "failed") {
          const outcome: WikiLinkPressOutcome = { kind: "failed", atomId: binding.atomId, key };
          deps.onOutcome(outcome);
          return outcome;
        }
        parentId = parentRes.parentId;
        binding.parentId = parentId;
      }
      if (parentId === null) {
        const outcome: WikiLinkPressOutcome = { kind: "quiet_missing", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }

      let mayCreate: boolean;
      try {
        mayCreate = await deps.canCreate(parentId);
      } catch {
        if (!isCurrent(binding)) return { kind: "ignored" };
        const outcome: WikiLinkPressOutcome = { kind: "failed", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }
      if (!isCurrent(binding)) return { kind: "ignored" };
      if (!mayCreate) {
        const outcome: WikiLinkPressOutcome = { kind: "quiet_missing", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }

      if (!fitsNewNoteFileName(name)) {
        const outcome: WikiLinkPressOutcome = { kind: "quiet_missing", atomId: binding.atomId, key };
        deps.onOutcome(outcome);
        return outcome;
      }

      const outcome: WikiLinkPressOutcome = { kind: "offer_create", atomId: binding.atomId, parentId, key, name };
      deps.onOutcome(outcome);
      return outcome;
    } finally {
      if (active === binding) binding.pressInFlight = false;
    }
  }

  function handleSupersedesPress(frame: string, rawKey: unknown): boolean {
    const binding = active;
    if (binding === null || binding.frame !== frame || !binding.delivered || binding.abort.signal.aborted) {
      return false;
    }
    if (binding.pressCount >= WIKI_LINK_PRESS_CAP) return false;
    binding.pressCount++;
    const key = validateWikiLinkKey(rawKey);
    if (key === null) return false;
    const target = binding.supersedesByKey.get(key);
    if (target === undefined) return false;
    deps.onOpen(target);
    return true;
  }

  return {
    start,
    markDelivered,
    clear,
    handleWanted,
    handlePress,
    handleSupersedesPress,
    setOutcomeListener(fn) {
      outcomeListener = fn;
    },
  };
}

function applyDefaultWikiLinkOutcome(outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>): void {
  switch (outcome.kind) {
    case "open":
      clearWikiLinkUi();
      return;
    case "offer_create":
      clearWikiLinkUi();
      wikiLinkOffer.value = {
        atomId: outcome.atomId,
        parentId: outcome.parentId,
        key: outcome.key,
        name: outcome.name,
      };
      return;
    case "quiet_missing":
      showWikiLinkStatus("There is no note you can open for this link.");
      return;
    case "catching_up":
      showWikiLinkStatus("Still catching up on older links.");
      return;
    case "incomplete":
      showWikiLinkStatus("Could not check every link in this note.");
      return;
    case "failed":
      showWikiLinkStatus("Could not check this link. Try again.");
      return;
  }
}

let shellOutcomeListener: ((outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void) | null = null;
let activeShellFrame: string | null = null;

const shellWikiLinks = createFrameWikiLinksController({
  onOutcome: outcome => {
    if (shellOutcomeListener !== null) shellOutcomeListener(outcome);
    else applyDefaultWikiLinkOutcome(outcome);
  },
});

/** Starts wiki-link tracking for the active built-in read-mode Markdown frame. */
export const startWikiLinksForFrame = (binding: FrameWikiLinkBinding): void => {
  if (activeShellFrame !== binding.frame && shellOutcomeListener === null) {
    clearWikiLinkUi();
  }
  activeShellFrame = binding.frame;
  shellWikiLinks.start(binding);
};
/** Marks the active frame as having received its initial props so frame requests are accepted. */
export const markWikiLinkFrameDelivered = (frame: string): void => shellWikiLinks.markDelivered(frame);
/** Clears wiki-link state (and aborts in-flight lookups) for the active frame or a specific frame URL. */
export const clearWikiLinkFrame = (frame?: string): void => {
  const matches = activeShellFrame !== null && (frame === undefined || activeShellFrame === frame);
  if (matches) {
    activeShellFrame = null;
    if (shellOutcomeListener === null) clearWikiLinkUi();
  }
  shellWikiLinks.clear(frame);
};
/** Handles a `{ atom: "wiki-links-wanted" }` request from the active reader frame. */
export const handleWikiLinksWanted = (frame: string): Promise<void> => shellWikiLinks.handleWanted(frame);
/** Handles a `{ atom: "wiki-link-press", key, name }` message from the active reader frame. */
export const handleWikiLinkPress = (
  frame: string,
  rawKey: unknown,
  rawName: unknown,
): Promise<WikiLinkPressOutcome> => shellWikiLinks.handlePress(frame, rawKey, rawName);
/** Handles a `{ atom: "supersedes-press", key }` message from the active reader frame. */
export const handleSupersedesPress = (frame: string, rawKey: unknown): boolean =>
  shellWikiLinks.handleSupersedesPress(frame, rawKey);
/** Registers the shell UI listener for resolved/unresolved wiki-link press outcomes (Sheet / bottom status). */
export const onWikiLinkOutcome = (
  fn: ((outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void) | null,
): void => {
  shellOutcomeListener = fn;
  shellWikiLinks.setOutcomeListener(fn);
};
