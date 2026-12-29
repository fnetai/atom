// LV1 to LV4, LV6, LV7, LV8, LV10 (the-live-updates.md): lazily loaded WebSocket transport on
// `GET /api/v1/watch`, reactive watched-set updates, WatchBudget throttling, exponential backoff
// with jitter, 30-second hidden-tab pause, and 30-second silent disconnect grace period.

import { effect } from "@preact/signals";
import { api, currentGuard } from "./api";
import { parse4429WaitMs, WatchBudget } from "./watch-budget";
import {
  BACKOFF_MS,
  computeWatch,
  emitLiveNotice,
  emitLiveReconnect,
  livePaused,
  monoNow,
  PAUSED_BANNER_MS,
  readDeferRepeatUntil,
  readFirstReadAt,
  sentWatchedAtoms,
  stopLive,
  WATCH_REST_MS,
  type LiveNotice,
  type WatchPayload,
} from "./live";
import { asking, gatewayId, me, opened, place, site, watchedFolderIds, way } from "./state";

const HIDDEN_CLOSE_MS = 30_000;
const LATE_FIRST_READY_MS = 1_000;

export interface TransportOptions {
  disconnectedAt?: number | null;
  now?: () => number;
  pausedMs?: number;
  backoffMs?: readonly number[];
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
let clock: () => number = monoNow;
let backoffTable: readonly number[] = BACKOFF_MS;
let pausedBannerMs = PAUSED_BANNER_MS;
const watchBudget = new WatchBudget();
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
let pausedTimer: ReturnType<typeof setTimeout> | null = null;
let watchUpdateTimer: ReturnType<typeof setTimeout> | null = null;
let disposeWatchEffect: (() => void) | null = null;
let onRemoteSignOut: (() => void) | null = null;
let latestWatch: WatchPayload = {};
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
  const remaining = Math.max(0, pausedBannerMs - (clock() - disconnectedAt));
  pausedTimer = setTimeout(() => {
    pausedTimer = null;
    if (!active || (currentWs !== null && currentWs.readyState === WebSocket.OPEN)) return;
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
  const base = backoffTable[Math.min(backoffIndex, backoffTable.length - 1)]!;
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
  if (disconnectedAt === null) disconnectedAt = clock();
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
      watchBudget.recordSend(clock());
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
      emitLiveNotice(notice);
      // AS10, AS14, AC6, AC12: `runs` and `firings` are never replayed in `after`, so reconnects catching up on other changes also refresh asks/activity.
      if (wasReconnectAck && (msg.asks !== true || msg.activity !== true)) {
        emitLiveReconnect(true);
      }
    } else if (kind === "reset") {
      emitLiveNotice({ kind: "reset" });
    } else if (kind === "ready") {
      // LV8: if the page's first `ready` arrives > ~1 s after its first read (including lazy chunk
      // load time) with no cursor yet, emit one quiet `reset` so views re-read anything missed before
      // the watch began.
      const firstRead = readFirstReadAt();
      if (firstConnect && !hadCursor && firstRead !== null && clock() - firstRead > LATE_FIRST_READY_MS) {
        emitLiveNotice({ kind: "reset" });
      } else if (wasReconnectAck || (firstConnect && place.value === "activity")) {
        // AS10, AS14, AC6, AC12: refresh on reconnect `ready` (and initial WS open when Activity is active).
        emitLiveReconnect(wasReconnectAck);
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
        disconnectedAt = clock();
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
        const now = clock();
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
  if (clock() < rateLimitUntil) return;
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
    const remainingRate = rateLimitUntil - clock();
    if (remainingRate > 0) {
      if (disconnectedAt === null) disconnectedAt = clock();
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

/** Starts the WebSocket transport for the signed-in user (called by `live.ts` once loaded). */
export function startTransport(remoteSignOut: () => void, opts?: TransportOptions): void {
  if (me.value === null || currentGuard() === null) return;
  if (active) return;
  gen++;
  active = true;
  hasConnectedOnce = false;
  awaitingReconnectAck = false;
  permanentStop = false;
  backoffIndex = 0;
  lastCursor = null;
  clock = opts?.now ?? monoNow;
  backoffTable = opts?.backoffMs ?? BACKOFF_MS;
  pausedBannerMs = opts?.pausedMs ?? PAUSED_BANNER_MS;
  disconnectedAt = opts?.disconnectedAt ?? null;
  if (disconnectedAt !== null) armPausedBannerTimer();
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
      const now = clock();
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
    const shouldDefer = clock() < readDeferRepeatUntil() || (structSig === lastSentStructSig && inAtoms && !hasNewUnwatchedFolder);
    scheduleOrSend(shouldDefer ? WATCH_REST_MS : 0);
  });

  if (typeof document === "undefined" || document.visibilityState !== "hidden") {
    connect();
  }
}

/** Stops the transport, closes any socket cleanly, and resets transport state (called by `stopLive`). */
export function stopTransport(): void {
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
  lastCursor = null;
  backoffIndex = 0;
  permanentStop = false;
  disconnectedAt = null;
  rateLimitUntil = 0;
  watchBudget.reset();
  latestWatch = {};
  latestSig = "";
  latestStructSig = "";
  clock = monoNow;
  backoffTable = BACKOFF_MS;
  pausedBannerMs = PAUSED_BANNER_MS;
}

/** LV8: "Try again" on the paused info banner — clears permanent stop, aborts any hung socket/check, and reconnects immediately. */
export function retryTransport(): void {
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
