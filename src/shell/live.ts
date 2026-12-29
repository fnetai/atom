// LV1 to LV4, LV6, LV7, LV8 (the-live-updates.md): small static live-updates facade kept in the
// Home entry chunk. The WebSocket transport and WatchBudget live in `live-transport.ts` and
// `watch-budget.ts` (loaded lazily after sign-in, SH4).

import { signal } from "@preact/signals";
import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { currentGuard } from "./api";
import { Coalescer, MIN_REFRESH_GAP_MS, nextSurvivingId, sameAtom } from "./coalesce";
import { checkSessionPassive, classifyChunkFailure } from "./stale-build";
import { adoptPendingEditOrigin, asking, chosenId, findViewTitle, gatewayId, hasPendingEditFocus, hasSpare, homeWatchedAtomIds, me, opened, place, site, watchedFolderIds, way } from "./state";

export { Coalescer, nextSurvivingId, sameAtom };

export interface WatchPayload {
  atoms?: string[];
  subtrees?: string[];
  roots?: boolean;
  apps?: boolean;
  asks?: boolean;
  activity?: boolean;
}

export type LiveNotice =
  | { kind: "changed"; atoms?: string[]; subtrees?: string[]; roots?: boolean; apps?: boolean; asks?: boolean; activity?: boolean }
  | { kind: "reset" };

export type LiveTransportModule = Pick<typeof import("./live-transport"), "startTransport" | "stopTransport" | "retryTransport">;

export interface StartLiveOptions {
  loader?: () => Promise<LiveTransportModule>;
  classify?: typeof classifyChunkFailure;
  now?: () => number;
  backoffMs?: readonly number[];
  pausedMs?: number;
}

/** LV8: true when a visible tab has been disconnected past 30 seconds or stopped permanently (4400/4403/1009). */
export const livePaused = signal(false);
/** LV7, LV10: atoms included in the most recent `{ watch }` frame actually sent on this session (`null` before first send). */
export const sentWatchedAtoms = signal<ReadonlySet<string> | null>(null);

export const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const;
export const PAUSED_BANNER_MS = 30_000;
export const WATCH_REST_MS = 150;
const MAX_ATOMS = 32;
const MAX_SUBTREES = 4;

/** Computes the current watched set from shell signals (LV3, LV6, LV7). */
export function computeWatch(): WatchPayload {
  const atoms: string[] = [];
  const subtrees: string[] = [];
  let roots = false;
  let apps = false;

  const addAtom = (id: string | null | undefined) => {
    if (!id) return;
    const i = atoms.indexOf(id);
    if (i !== -1) atoms.splice(i, 1);
    atoms.push(id);
  };

  const open = opened.value;
  const ask = asking.value;
  const view = place.value;

  if (open !== null && open.embedded !== true) {
    for (const a of way.value) addAtom(a.id);
    addAtom(open.atom.id);
    apps = true;
  } else if (view === "home") {
    addAtom(me.value?.directory);
    for (const id of homeWatchedAtomIds.value) addAtom(id);
  } else if (view === "atoms") {
    roots = true;
    // Push expanded tree folders BEFORE active way/choice/open; `addAtom` promotes duplicates
    // to the tail so tail-slicing (`MAX_ATOMS = 32`) never evicts the current folder, chosen atom, or open atom (LV7, LV10).
    for (const id of watchedFolderIds.value) addAtom(id);
    for (const a of way.value) addAtom(a.id);
    addAtom(chosenId.value);
    if (open !== null) addAtom(open.atom.id);
    if (way.value.length > 0 || chosenId.value !== null || open !== null) apps = true;
  } else if (view === "sites") {
    if (gatewayId.value !== null) addAtom(gatewayId.value);
    else roots = true;
    if (site.value !== null) subtrees.push(site.value.id);
  }

  if (ask !== null) {
    addAtom(ask.parent?.id);
    addAtom(ask.atom.id);
    apps = true;
  }
  if (hasSpare.value) apps = true;

  const trimmedAtoms = atoms.length > MAX_ATOMS ? atoms.slice(atoms.length - MAX_ATOMS) : atoms;
  const trimmedSubtrees = subtrees.length > MAX_SUBTREES ? subtrees.slice(0, MAX_SUBTREES) : subtrees;

  const payload: WatchPayload = {};
  if (trimmedAtoms.length > 0) payload.atoms = trimmedAtoms;
  if (trimmedSubtrees.length > 0) payload.subtrees = trimmedSubtrees;
  if (roots) payload.roots = true;
  if (apps) payload.apps = true;
  if (me.value !== null) payload.asks = true;
  if (me.value !== null && open === null && (view === "home" || view === "activity" || view === "you")) payload.activity = true;
  return payload;
}

/** Monotonic millisecond clock so backward wall-clock steps never stall budgets or reconnect timers. */
export const monoNow = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

const coalescer = new Coalescer();
const listeners = new Set<(notice: LiveNotice) => void>();
const reconnectListeners = new Set<(reconnect: boolean) => void>();

/** Subscribes to incoming live invalidation notices (`changed` and `reset`). */
export function onLiveNotice(listener: (notice: LiveNotice) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** AS10, AS14, AC12: subscribes to WebSocket open/reconnect acks (`reconnect === true` on reconnect, `false` on initial open). */
export function onLiveReconnect(listener: (reconnect: boolean) => void): () => void {
  reconnectListeners.add(listener);
  return () => reconnectListeners.delete(listener);
}

/** Delivers a live notice from the lazy transport to all current subscribers. */
export function emitLiveNotice(notice: LiveNotice): void {
  for (const listener of [...listeners]) listener(notice);
}

/** Delivers an open/reconnect acknowledgement from the lazy transport to all current subscribers. */
export function emitLiveReconnect(reconnect: boolean): void {
  for (const listener of [...reconnectListeners]) listener(reconnect);
}

/** Schedules a coalesced passive refresh for `key` (at most 1 in flight, >= 250 ms gap, LV6). */
export function scheduleRefresh(key: string, run: () => Promise<void>): void {
  coalescer.schedule(key, run, MIN_REFRESH_GAP_MS);
}

let firstReadAt: number | null = null;
let deferRepeatUntil = 0;

/** LV8: records when the page's initial signed-in read started so a late first `ready` triggers one quiet `reset`. */
export function noteFirstRead(now: () => number = monoNow): void {
  if (firstReadAt === null) firstReadAt = now();
}

/** LV10: marks a repeating arrow navigation step so Columns folder walks wait for the trailing 150 ms rest. */
export function markKeyRepeatNavigation(): void {
  deferRepeatUntil = monoNow() + WATCH_REST_MS;
}

export function readFirstReadAt(): number | null {
  return firstReadAt;
}

export function readDeferRepeatUntil(): number {
  return deferRepeatUntil;
}

type PreloadOutcome = { ok: true; mod: LiveTransportModule } | { ok: false };

let active = false;
let gen = 0;
let attemptGen = 0;
let remoteSignOutFn: (() => void) | null = null;
let sessionOpts: StartLiveOptions | undefined;
let cachedTransport: LiveTransportModule | null = null;
let activeTransport: LiveTransportModule | null = null;
let preloadResult: Promise<PreloadOutcome> | null = null;
let loadStoppedForUpdate = false;
let loadBackoffIndex = 0;
let loadDisconnectedAt: number | null = null;
let loadRetryTimer: ReturnType<typeof setTimeout> | null = null;
let loadTickTimer: ReturnType<typeof setTimeout> | null = null;
let loadListenersAttached = false;

const loadClock = (): number => (sessionOpts?.now ?? monoNow)();
const isHidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";

function clearRetry(): void {
  if (loadRetryTimer !== null) {
    clearTimeout(loadRetryTimer);
    loadRetryTimer = null;
  }
}

function clearTick(): void {
  if (loadTickTimer !== null) {
    clearTimeout(loadTickTimer);
    loadTickTimer = null;
  }
}

function clearLoadTimers(): void {
  clearRetry();
  clearTick();
}

function nextLoadBackoffDelay(): number {
  const table = sessionOpts?.backoffMs ?? BACKOFF_MS;
  const base = table[Math.min(loadBackoffIndex, table.length - 1)]!;
  loadBackoffIndex++;
  // LV8: exponential backoff with ±25% jitter (1s, 2s, 4s, 8s, 16s, capped at 30s).
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

function askSession(myGen: number): void {
  if (gen !== myGen || !active || activeTransport !== null || isHidden()) return;
  void checkSessionPassive().then(res => {
    if (gen === myGen && active && activeTransport === null && (res === "signed_out" || me.value === null)) {
      stopLive();
    }
  });
}

function armLoadTick(myGen: number): void {
  if (loadTickTimer !== null || gen !== myGen || !active || activeTransport !== null || isHidden()) return;
  const ms = sessionOpts?.pausedMs ?? PAUSED_BANNER_MS;
  const wait = loadStoppedForUpdate || livePaused.value || loadDisconnectedAt === null ? ms : Math.max(0, ms - (loadClock() - loadDisconnectedAt));
  loadTickTimer = setTimeout(() => {
    loadTickTimer = null;
    if (gen !== myGen || !active || activeTransport !== null || isHidden()) return;
    if (!loadStoppedForUpdate && loadDisconnectedAt !== null && loadClock() - loadDisconnectedAt >= ms) {
      livePaused.value = true;
    }
    askSession(myGen);
    armLoadTick(myGen);
  }, wait);
}

function loadWake(): void {
  if (!active || activeTransport !== null || isHidden()) return;
  if (!loadStoppedForUpdate) {
    clearRetry();
    attemptLoad(gen, ++attemptGen);
  }
  askSession(gen);
  armLoadTick(gen);
}

function loadOnVisibilityChange(): void {
  if (!active || activeTransport !== null) return;
  if (document.visibilityState === "hidden") {
    clearLoadTimers();
    loadDisconnectedAt = null;
    return;
  }
  loadWake();
}

function attachLoadListeners(): void {
  if (loadListenersAttached) return;
  loadListenersAttached = true;
  if (typeof window !== "undefined") window.addEventListener("online", loadWake);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", loadOnVisibilityChange);
}

function detachLoadListeners(): void {
  if (!loadListenersAttached) return;
  loadListenersAttached = false;
  if (typeof window !== "undefined") window.removeEventListener("online", loadWake);
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", loadOnVisibilityChange);
}

function startLoadedTransport(mod: LiveTransportModule): void {
  const handoffDisconnectedAt = loadDisconnectedAt;
  const opts = sessionOpts;
  const signOutCb = remoteSignOutFn;
  detachLoadListeners();
  clearLoadTimers();
  loadDisconnectedAt = null;
  activeTransport = mod;
  if (signOutCb !== null) {
    mod.startTransport(signOutCb, {
      disconnectedAt: handoffDisconnectedAt,
      now: opts?.now,
      backoffMs: opts?.backoffMs,
      pausedMs: opts?.pausedMs,
    });
  }
}

function scheduleLoadRetry(myGen: number, myAttempt: number): void {
  if (gen !== myGen || attemptGen !== myAttempt || !active || activeTransport !== null || loadStoppedForUpdate || isHidden() || loadRetryTimer !== null) return;
  loadRetryTimer = setTimeout(() => {
    loadRetryTimer = null;
    if (gen !== myGen || attemptGen !== myAttempt || !active || activeTransport !== null || loadStoppedForUpdate || isHidden()) return;
    attemptLoad(myGen, ++attemptGen);
  }, nextLoadBackoffDelay());
}

function attemptLoad(myGen: number, myAttempt: number): void {
  if (gen !== myGen || !active || activeTransport !== null || loadStoppedForUpdate) return;
  const opts = sessionOpts;
  const customLoader = opts?.loader;

  if (!isHidden()) {
    if (loadDisconnectedAt === null) loadDisconnectedAt = loadClock();
    armLoadTick(myGen);
  }

  let loadPromise: Promise<PreloadOutcome>;
  if (customLoader !== undefined) {
    loadPromise = customLoader().then(
      mod => ({ ok: true as const, mod }),
      () => ({ ok: false as const }),
    );
  } else if (preloadResult !== null) {
    loadPromise = preloadResult;
    preloadResult = null;
  } else {
    loadPromise = import("./live-transport").then(
      mod => ({ ok: true as const, mod }),
      () => ({ ok: false as const }),
    );
  }

  void loadPromise.then(outcome => {
    if (outcome.ok) {
      if (customLoader === undefined) cachedTransport = outcome.mod;
      if (gen !== myGen || !active || activeTransport !== null) return;
      startLoadedTransport(outcome.mod);
      return;
    }
    if (gen !== myGen || attemptGen !== myAttempt || !active || activeTransport !== null) return;
    const classify = opts?.classify ?? classifyChunkFailure;
    void classify().then(
      kind => {
        if (gen !== myGen || attemptGen !== myAttempt || !active || activeTransport !== null) return;
        if (kind === "signed_out") {
          stopLive();
          return;
        }
        if (kind === "updated") {
          loadStoppedForUpdate = true;
          clearLoadTimers();
          loadDisconnectedAt = null;
          livePaused.value = false;
          armLoadTick(myGen);
          return;
        }
        scheduleLoadRetry(myGen, myAttempt);
      },
      () => {
        if (gen !== myGen || attemptGen !== myAttempt || !active || activeTransport !== null) return;
        scheduleLoadRetry(myGen, myAttempt);
      },
    );
  });
}

/** Starts downloading `live-transport.ts` ahead of `startLive` so it loads in parallel with `live-sync.ts`. */
export function preloadLiveTransport(): void {
  if (cachedTransport !== null || preloadResult !== null) return;
  preloadResult = import("./live-transport").then(
    mod => {
      cachedTransport = mod;
      return { ok: true as const, mod };
    },
    () => ({ ok: false as const }),
  );
}

/** Starts live updates for the signed-in user (LV1 to LV4, LV8). Safe to call again on re-sign-in. */
export function startLive(remoteSignOut: () => void, opts?: StartLiveOptions): void {
  if (me.value === null || currentGuard() === null) return;
  if (active) return;
  gen++;
  attemptGen++;
  active = true;
  remoteSignOutFn = remoteSignOut;
  sessionOpts = opts;
  activeTransport = null;
  loadStoppedForUpdate = false;
  loadBackoffIndex = 0;
  loadDisconnectedAt = null;
  livePaused.value = false;

  if (opts?.loader === undefined && cachedTransport !== null) {
    startLoadedTransport(cachedTransport);
    return;
  }

  attachLoadListeners();
  attemptLoad(gen, ++attemptGen);
}

/** Stops live updates, closes any socket cleanly, and forgets cursors and timers (LV8, SC3). */
export function stopLive(): void {
  gen++;
  attemptGen++;
  active = false;
  remoteSignOutFn = null;
  sessionOpts = undefined;
  loadStoppedForUpdate = false;
  loadBackoffIndex = 0;
  loadDisconnectedAt = null;
  preloadResult = null;
  clearLoadTimers();
  detachLoadListeners();
  const transport = activeTransport;
  activeTransport = null;
  transport?.stopTransport();
  coalescer.clear();
  firstReadAt = null;
  deferRepeatUntil = 0;
  sentWatchedAtoms.value = null;
  livePaused.value = false;
}

/** LV8: "Try again" on the paused info banner — retries chunk load or reconnects the active transport immediately. */
export function retryLive(): void {
  if (!active || me.value === null || currentGuard() === null) return;
  if (activeTransport !== null) {
    activeTransport.retryTransport();
    return;
  }
  if (loadStoppedForUpdate) return;
  loadBackoffIndex = 0;
  if (loadRetryTimer !== null) {
    clearTimeout(loadRetryTimer);
    loadRetryTimer = null;
  }
  attemptLoad(gen, ++attemptGen);
}

/** Focuses the current view's title heading cleanly without jumping scroll (UX4, LV6, LV7), except where `unless` says no at that moment. */
export function focusViewTitle(unless?: () => boolean): void {
  setTimeout(() => {
    if (unless?.()) return;
    const target = findViewTitle();
    if (hasPendingEditFocus()) {
      const cur = document.activeElement;
      if (target && (cur === null || cur === document.body || cur === document.documentElement)) {
        target.focus({ preventScroll: true });
        if (document.activeElement === target) adoptPendingEditOrigin(target);
      }
      return;
    }
    if (opened.value?.mode === "edit" && document.activeElement?.tagName === "IFRAME") return;
    target?.focus({ preventScroll: true });
  });
}

/**
 * LV6: keeps keyboard focus off `document.body` when a focused `[data-live-id]` control inside
 * `containerRef` disappears on a live refresh: moves focus to the next surviving row, else the
 * previous surviving row, else calls `fallback` (parent's chosen row or view's title).
 */
export function useListFocus(containerRef: RefObject<HTMLElement | null>, ids: readonly string[], fallback: () => void = focusViewTitle): void {
  const prevIds = useRef<readonly string[]>(ids);
  const focusedId = useRef<string | null>(null);
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;

  // Capture currently focused `[data-live-id]` synchronously during render (before Preact removes
  // detached rows from the DOM), so focus recovery works even when focus arrived programmatically
  // or without a preceding focusin event.
  const el = containerRef.current;
  if (el !== null && typeof document !== "undefined") {
    const active = document.activeElement as HTMLElement | null;
    const liveEl = active?.closest<HTMLElement>("[data-live-id]") ?? null;
    if (liveEl !== null && el.contains(liveEl)) {
      focusedId.current = liveEl.dataset.liveId ?? null;
    } else if (active !== null && active !== document.body && active.isConnected && !el.contains(active)) {
      focusedId.current = null;
    }
  }

  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const onFocusIn = (event: FocusEvent) => {
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-live-id]");
      focusedId.current = target && node.contains(target) ? (target.dataset.liveId ?? null) : null;
    };
    const onFocusOut = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      const next = event.relatedTarget as Node | null;
      if (next !== null) {
        if (!node.contains(next)) focusedId.current = null;
        return;
      }
      // Chromium dispatches focusout(relatedTarget=null) when a focused node is removed from the DOM;
      // defer clearing to a microtask so removal recovery runs first and sees `focusedId`.
      queueMicrotask(() => {
        if (target !== null && target.isConnected && !node.contains(document.activeElement)) {
          focusedId.current = null;
        }
      });
    };
    node.addEventListener("focusin", onFocusIn);
    node.addEventListener("focusout", onFocusOut);
    return () => {
      node.removeEventListener("focusin", onFocusIn);
      node.removeEventListener("focusout", onFocusOut);
    };
  }, [containerRef.current]);

  const sig = ids.join("\0");
  useLayoutEffect(() => {
    const lost = focusedId.current;
    const before = prevIds.current;
    prevIds.current = ids;
    if (lost === null || ids.includes(lost)) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected && !containerRef.current?.contains(active)) {
      focusedId.current = null;
      return;
    }
    const nextId = nextSurvivingId(lost, before, ids);
    if (nextId !== null) {
      const target = containerRef.current?.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(nextId)}"]`);
      if (target) {
        focusedId.current = nextId;
        target.focus({ preventScroll: true });
        return;
      }
    }
    focusedId.current = null;
    fallbackRef.current();
  }, [sig]);
}
