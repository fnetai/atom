// LV1 to LV4, LV6, LV7, LV8 (the-live-updates.md): the shell's single WebSocket client on
// `GET /api/v1/watch`, reactive watched-set updates, per-resource refresh coalescing with a 250 ms
// minimum gap, exponential backoff with jitter, 30-second hidden-tab pause, 30-second silent
// disconnect grace period, and focus recovery when a focused row disappears.

import { effect, signal } from "@preact/signals";
import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { api, currentGuard } from "./api";
import { Coalescer, MIN_REFRESH_GAP_MS, nextSurvivingId, parse4429WaitMs, sameAtom, WatchBudget } from "./coalesce";
import { adoptPendingEditOrigin, asking, chosenId, gatewayId, hasPendingEditFocus, hasSpare, homeWatchedAtomIds, me, opened, place, site, watchedFolderIds, way } from "./state";

export { Coalescer, nextSurvivingId, parse4429WaitMs, sameAtom, WatchBudget };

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

/** LV8: true when a visible tab has been disconnected past 30 seconds or stopped permanently (4400/4403/1009). */
export const livePaused = signal(false);
/** LV7, LV10: atoms included in the most recent `{ watch }` frame actually sent on this session (`null` before first send). */
export const sentWatchedAtoms = signal<ReadonlySet<string> | null>(null);

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const;
const HIDDEN_CLOSE_MS = 30_000;
const PAUSED_BANNER_MS = 30_000;
const WATCH_REST_MS = 150;
const LATE_FIRST_READY_MS = 1_000;
const MAX_ATOMS = 32;
const MAX_SUBTREES = 4;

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

/** Schedules a coalesced passive refresh for `key` (at most 1 in flight, >= 250 ms gap, LV6). */
export function scheduleRefresh(key: string, run: () => Promise<void>): void {
  coalescer.schedule(key, run, MIN_REFRESH_GAP_MS);
}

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

function watchSignature(w: WatchPayload): string {
  const a = w.atoms ? [...w.atoms].sort().join(",") : "";
  const s = w.subtrees ? [...w.subtrees].sort().join(",") : "";
  return `${a}|${s}|${w.roots ? 1 : 0}|${w.apps ? 1 : 0}|${w.asks ? 1 : 0}|${w.activity ? 1 : 0}`;
}

function structuralSignature(): string {
  const open = opened.value;
  const ask = asking.value;
  const view = place.value;
  const wayIds = way.value.map(a => a.id).join(",");
  const standaloneOpen = open !== null && open.embedded !== true ? open.atom.id : "";
  return `${view}|${wayIds}|${gatewayId.value ?? ""}|${site.value?.id ?? ""}|${standaloneOpen}|${ask?.atom.id ?? ""}`;
}

let active = false;
let gen = 0;
let hasConnectedOnce = false;
let awaitingReconnectAck = false;
let currentWs: WebSocket | null = null;
let firstFrameSent = false;
let lastSentSig = "";
let lastSentStructSig = "";
let lastCursor: string | null = null;
let backoffIndex = 0;
let permanentStop = false;
let checkingAuth = false;
let authAbort: AbortController | null = null;
let disconnectedAt: number | null = null;
let rateLimitUntil = 0;
let firstReadAt: number | null = null;
let deferRepeatUntil = 0;
const watchBudget = new WatchBudget();
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
let pausedTimer: ReturnType<typeof setTimeout> | null = null;
let watchUpdateTimer: ReturnType<typeof setTimeout> | null = null;
let disposeWatchEffect: (() => void) | null = null;
let onRemoteSignOut: (() => void) | null = null;
let latestWatch: WatchPayload = {};

/** Monotonic millisecond clock so backward wall-clock steps never stall budgets or reconnect timers. */
const monoNow = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** LV8: records when the page's initial signed-in read started so a late first `ready` triggers one quiet `reset`. */
export function noteFirstRead(): void {
  if (firstReadAt === null) firstReadAt = monoNow();
}

/** LV10: marks a repeating arrow navigation step so Columns folder walks wait for the trailing 150 ms rest. */
export function markKeyRepeatNavigation(): void {
  deferRepeatUntil = monoNow() + WATCH_REST_MS;
}
let latestSig = "";
let latestStructSig = "";

function clearTimers(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (hiddenTimer !== null) {
    clearTimeout(hiddenTimer);
    hiddenTimer = null;
  }
  if (pausedTimer !== null) {
    clearTimeout(pausedTimer);
    pausedTimer = null;
  }
  if (watchUpdateTimer !== null) {
    clearTimeout(watchUpdateTimer);
    watchUpdateTimer = null;
  }
}

function closeSocket(code = 1000): void {
  if (watchUpdateTimer !== null) {
    clearTimeout(watchUpdateTimer);
    watchUpdateTimer = null;
  }
  const ws = currentWs;
  currentWs = null;
  firstFrameSent = false;
  lastSentSig = "";
  lastSentStructSig = "";
  awaitingReconnectAck = hasConnectedOnce;
  if (ws !== null) {
    try {
      ws.close(code);
    } catch {
      // Ignore already-closed socket errors.
    }
  }
}

function armPausedBannerTimer(): void {
  if (!active || livePaused.value || pausedTimer !== null || disconnectedAt === null) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const remaining = Math.max(0, PAUSED_BANNER_MS - (monoNow() - disconnectedAt));
  pausedTimer = setTimeout(() => {
    pausedTimer = null;
    if (!active || currentWs !== null && currentWs.readyState === WebSocket.OPEN) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (disconnectedAt !== null || permanentStop) livePaused.value = true;
  }, remaining);
}

function scheduleReconnectDelay(delay: number): void {
  if (!active || permanentStop || reconnectTimer !== null) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const myGen = gen;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (gen !== myGen || !active) return;
    connect();
  }, delay);
}

function nextBackoffDelay(): number {
  const base = BACKOFF_MS[Math.min(backoffIndex, BACKOFF_MS.length - 1)]!;
  backoffIndex++;
  // LV8: exponential backoff with ±25% jitter (1s, 2s, 4s, 8s, 16s, capped at 30s).
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

function scheduleReconnect(): void {
  if (!active || permanentStop || reconnectTimer !== null) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  scheduleReconnectDelay(nextBackoffDelay());
}

function handleTransientDisconnect(): void {
  if (!active || permanentStop) return;
  if (disconnectedAt === null) disconnectedAt = monoNow();
  armPausedBannerTimer();
  scheduleReconnect();
}

function connect(): void {
  if (!active || permanentStop || checkingAuth || currentWs !== null) return;
  if (me.value === null || currentGuard() === null) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (typeof WebSocket === "undefined") return;

  const myGen = gen;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/api/v1/watch`;

  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch {
    handleTransientDisconnect();
    return;
  }
  currentWs = ws;
  firstFrameSent = false;
  lastSentSig = "";
  lastSentStructSig = "";
  awaitingReconnectAck = hasConnectedOnce;

  ws.onopen = () => {
    if (gen !== myGen || currentWs !== ws || !active) {
      try {
        ws.close(1000);
      } catch {
        // Ignore.
      }
      return;
    }
    const guard = currentGuard();
    if (guard === null) {
      closeSocket(1000);
      return;
    }
    const frame: Record<string, unknown> = { guard, watch: latestWatch };
    if (lastCursor !== null) frame.after = lastCursor;
    try {
      ws.send(JSON.stringify(frame));
      watchBudget.recordSend(monoNow());
      firstFrameSent = true;
      lastSentSig = latestSig;
      lastSentStructSig = latestStructSig;
      sentWatchedAtoms.value = new Set(latestWatch.atoms ?? []);
    } catch {
      closeSocket(1000);
      handleTransientDisconnect();
    }
  };

  ws.onmessage = event => {
    if (gen !== myGen || currentWs !== ws || !active) return;
    if (typeof event.data !== "string") return;
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(event.data);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const kind = msg.kind;
    if (kind !== "ready" && kind !== "changed" && kind !== "reset") return;
    const hadCursor = lastCursor !== null;
    if (typeof msg.cursor === "string") lastCursor = msg.cursor;
    // LV8: reset backoff, rate-limit cooldown, and paused banner only once ready/changed/reset is received.
    backoffIndex = 0;
    rateLimitUntil = 0;
    disconnectedAt = null;
    if (pausedTimer !== null) {
      clearTimeout(pausedTimer);
      pausedTimer = null;
    }
    livePaused.value = false;

    const wasReconnectAck = awaitingReconnectAck;
    const firstConnect = !hasConnectedOnce;
    awaitingReconnectAck = false;
    hasConnectedOnce = true;

    if (kind === "changed") {
      const notice: LiveNotice = {
        kind: "changed",
        ...(Array.isArray(msg.atoms) ? { atoms: msg.atoms as string[] } : {}),
        ...(Array.isArray(msg.subtrees) ? { subtrees: msg.subtrees as string[] } : {}),
        ...(msg.roots === true ? { roots: true } : {}),
        ...(msg.apps === true ? { apps: true } : {}),
        ...(msg.asks === true ? { asks: true } : {}),
        ...(msg.activity === true ? { activity: true } : {}),
      };
      for (const listener of [...listeners]) listener(notice);
      // AS10, AS14, AC6, AC12: `runs` and `firings` are never replayed in `after`, so reconnects catching up on other changes also refresh asks/activity.
      if (wasReconnectAck && (msg.asks !== true || msg.activity !== true)) {
        for (const listener of [...reconnectListeners]) listener(true);
      }
    } else if (kind === "reset") {
      const notice: LiveNotice = { kind: "reset" };
      for (const listener of [...listeners]) listener(notice);
    } else if (kind === "ready") {
      // LV8: if the page's first `ready` arrives > ~1 s after its first read with no cursor yet,
      // emit one quiet `reset` so views re-read anything missed before the watch began.
      if (firstConnect && !hadCursor && firstReadAt !== null && monoNow() - firstReadAt > LATE_FIRST_READY_MS) {
        const notice: LiveNotice = { kind: "reset" };
        for (const listener of [...listeners]) listener(notice);
      } else if (wasReconnectAck || (firstConnect && place.value === "activity")) {
        // AS10, AS14, AC6, AC12: refresh on reconnect `ready` (and initial WS open when Activity is active).
        for (const listener of [...reconnectListeners]) listener(wasReconnectAck);
      }
    }
  };

  ws.onclose = event => {
    if (gen !== myGen || currentWs !== ws) return;
    currentWs = null;
    firstFrameSent = false;
    lastSentSig = "";
    if (!active) return;

    const code = event.code;
    // LV7, LV8: 4401 means the session ended — sign out immediately and never reconnect.
    if (code === 4401) {
      const signOutCb = onRemoteSignOut;
      stopLive();
      signOutCb?.();
      return;
    }
    // LV8: protocol/guard/oversize errors stop permanently and show the calm paused banner.
    if (code === 4400 || code === 4403 || code === 1009) {
      permanentStop = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      livePaused.value = true;
      return;
    }
    // LV8: browsers report HTTP 401 upgrade refusal as 1006 — check /api/v1/me passively first.
    if (code === 1006) {
      // Start the 30-second visible-disconnect timer immediately so a blackholed /api/v1/me never delays LIVE_PAUSED.
      if (disconnectedAt === null && (typeof document === "undefined" || document.visibilityState === "visible")) {
        disconnectedAt = monoNow();
        armPausedBannerTimer();
      }
      checkingAuth = true;
      authAbort?.abort();
      const ctrl = new AbortController();
      authAbort = ctrl;
      const expectedUser = me.value?.id ?? null;
      void api<{ guest?: boolean; user?: { id?: string } }>("/api/v1/me", { passive: true, signal: ctrl.signal })
        .then(res => {
          if (gen !== myGen || !active || ctrl.signal.aborted) return;
          checkingAuth = false;
          authAbort = null;
          if (
            res.status === 401 ||
            (res.ok && res.data?.guest === true) ||
            (res.ok && res.data?.user?.id !== undefined && expectedUser !== null && res.data.user.id !== expectedUser)
          ) {
            const signOutCb = onRemoteSignOut;
            stopLive();
            signOutCb?.();
            return;
          }
          handleTransientDisconnect();
        })
        .catch(() => {
          if (gen !== myGen || !active || ctrl.signal.aborted) return;
          checkingAuth = false;
          authAbort = null;
          handleTransientDisconnect();
        });
      return;
    }
    // LV8: on a watch-rate 4429, wait until the rate-limit window has room (plus positive jitter
    // for multi-tab fairness) instead of guessing 1 s, 2 s, 4 s. Do not suppress `disconnectedAt`
    // so sustained > 30 s starvation still surfaces LIVE_PAUSED.
    if (code === 4429) {
      const reason = typeof event.reason === "string" ? event.reason : "";
      const hintedMs = parse4429WaitMs(reason);
      if (hintedMs !== null || reason.startsWith("watch rate limit")) {
        const now = monoNow();
        const baseWait = hintedMs ?? watchBudget.localWindowWaitMs(now);
        const delay = Math.max(nextBackoffDelay(), baseWait + Math.round(Math.random() * 1_000));
        rateLimitUntil = now + delay;
        if (disconnectedAt === null) disconnectedAt = now;
        armPausedBannerTimer();
        scheduleReconnectDelay(delay);
        return;
      }
    }
    handleTransientDisconnect();
  };
}

function abortAuthCheck(): void {
  if (authAbort !== null) {
    authAbort.abort();
    authAbort = null;
  }
  checkingAuth = false;
}

function onOnline(): void {
  if (!active || permanentStop) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  abortAuthCheck();
  if (currentWs !== null) return;
  if (monoNow() < rateLimitUntil) return;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  connect();
}

function onVisibilityChange(): void {
  if (!active) return;
  if (document.visibilityState === "hidden") {
    if (pausedTimer !== null) {
      clearTimeout(pausedTimer);
      pausedTimer = null;
    }
    // LV8: the 30-second disconnect grace applies only while the tab is visible; reset so returning never flashes LIVE_PAUSED.
    disconnectedAt = null;
    if (hiddenTimer === null) {
      const myGen = gen;
      hiddenTimer = setTimeout(() => {
        hiddenTimer = null;
        if (gen !== myGen || !active || document.visibilityState !== "hidden") return;
        // LV8: close socket and cancel pending reconnect after 30 s hidden; keep lastCursor for return.
        abortAuthCheck();
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        closeSocket(1000);
      }, HIDDEN_CLOSE_MS);
    }
    return;
  }
  // Tab became visible again.
  if (hiddenTimer !== null) {
    clearTimeout(hiddenTimer);
    hiddenTimer = null;
  }
  if (permanentStop) return;
  abortAuthCheck();
  if (currentWs === null) {
    const remainingRate = rateLimitUntil - monoNow();
    if (remainingRate > 0) {
      if (disconnectedAt === null) disconnectedAt = monoNow();
      armPausedBannerTimer();
      if (reconnectTimer === null) scheduleReconnectDelay(remainingRate);
      return;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    connect();
  }
}

/** Starts live updates for the signed-in user (LV1 to LV4, LV8). Safe to call again on re-sign-in. */
export function startLive(remoteSignOut: () => void): void {
  if (me.value === null || currentGuard() === null) return;
  if (active) return;
  gen++;
  active = true;
  hasConnectedOnce = false;
  awaitingReconnectAck = false;
  permanentStop = false;
  backoffIndex = 0;
  disconnectedAt = null;
  lastCursor = null;
  livePaused.value = false;
  onRemoteSignOut = remoteSignOut;

  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  disposeWatchEffect = effect(() => {
    const next = computeWatch();
    const sig = watchSignature(next);
    const structSig = structuralSignature();
    const inAtoms = place.value === "atoms";
    const expanded = watchedFolderIds.value;
    latestWatch = next;
    latestSig = sig;
    latestStructSig = structSig;
    if (!active || currentWs === null || currentWs.readyState !== WebSocket.OPEN || !firstFrameSent) return;
    if (sig === lastSentSig) {
      if (watchUpdateTimer !== null) {
        clearTimeout(watchUpdateTimer);
        watchUpdateTimer = null;
      }
      return;
    }
    const scheduleOrSend = (minDelayMs: number) => {
      if (watchUpdateTimer !== null) {
        clearTimeout(watchUpdateTimer);
        watchUpdateTimer = null;
      }
      if (!active || currentWs === null || currentWs.readyState !== WebSocket.OPEN || !firstFrameSent) return;
      if (latestSig === lastSentSig) return;
      const now = monoNow();
      const wait = Math.max(minDelayMs, watchBudget.delayUntilSend(now));
      if (wait === 0) {
        try {
          currentWs.send(JSON.stringify({ watch: latestWatch }));
          watchBudget.recordSend(now);
          lastSentSig = latestSig;
          lastSentStructSig = latestStructSig;
          sentWatchedAtoms.value = new Set(latestWatch.atoms ?? []);
        } catch {
          // Close handler will reconnect.
        }
        return;
      }
      const myGen = gen;
      watchUpdateTimer = setTimeout(() => {
        watchUpdateTimer = null;
        if (gen !== myGen) return;
        scheduleOrSend(0);
      }, wait);
    };
    const sent = sentWatchedAtoms.peek();
    const hasNewUnwatchedFolder =
      inAtoms && (next.atoms?.some(id => expanded.includes(id) && !(sent?.has(id) ?? false)) ?? false);
    // Structural moves and newly expanded unwatched folders go at once (within budget); choice-only
    // walks, collapses, and repeating Columns arrow holds wait for the trailing 150 ms rest (LV10).
    const shouldDefer = monoNow() < deferRepeatUntil || (structSig === lastSentStructSig && inAtoms && !hasNewUnwatchedFolder);
    scheduleOrSend(shouldDefer ? WATCH_REST_MS : 0);
  });

  if (typeof document === "undefined" || document.visibilityState !== "hidden") {
    connect();
  }
}

/** Stops live updates, closes any socket cleanly, and forgets cursors and timers (LV8, SC3). */
export function stopLive(): void {
  gen++;
  active = false;
  hasConnectedOnce = false;
  awaitingReconnectAck = false;
  onRemoteSignOut = null;
  if (disposeWatchEffect !== null) {
    disposeWatchEffect();
    disposeWatchEffect = null;
  }
  if (typeof window !== "undefined") {
    window.removeEventListener("online", onOnline);
  }
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", onVisibilityChange);
  }
  clearTimers();
  abortAuthCheck();
  closeSocket(1000);
  coalescer.clear();
  lastCursor = null;
  backoffIndex = 0;
  permanentStop = false;
  disconnectedAt = null;
  rateLimitUntil = 0;
  firstReadAt = null;
  deferRepeatUntil = 0;
  watchBudget.reset();
  sentWatchedAtoms.value = null;
  latestWatch = {};
  latestSig = "";
  latestStructSig = "";
  livePaused.value = false;
}

/** LV8: "Try again" on the paused info banner — clears permanent stop, aborts any hung socket/check, and reconnects immediately. */
export function retryLive(): void {
  if (!active || me.value === null || currentGuard() === null) return;
  permanentStop = false;
  backoffIndex = 0;
  rateLimitUntil = 0;
  abortAuthCheck();
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (currentWs !== null && currentWs.readyState !== WebSocket.OPEN) {
    closeSocket(1000);
  }
  if (currentWs === null) connect();
}

/** Focuses the current view's title heading cleanly without jumping scroll (UX4, LV6, LV7). */
export function focusViewTitle(): void {
  setTimeout(() => {
    const target =
      document.querySelector<HTMLElement>(".main .home-title, .main .ask-title, .main .activity-title, .main .vault-title, .main .agent-title, .main .phone-folder-title") ??
      document.querySelector<HTMLElement>(".main h1.top-bar-title");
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
