// SH4, LV8, SH22 (the-live-updates.md): unit tests for lazy loading `src/shell/live-transport.ts`
// from the static `src/shell/live.ts` facade, wired to real `session.ts` and `stale-build.ts` hooks:
// 1. `noteFirstRead` / `LATE_FIRST_READY_MS` covers lazy chunk loading time (no notice lost).
// 2. `stopLive` while chunk is loading opens zero sockets, including immediate re-sign-in as another user.
// 3. Chunk load failure retries with LV8 backoff + jitter, respects visibility & 30 s paused banner,
//    supports `retryLive` ("Try again"), stops retrying on `"updated"` (SH22 reload banner) while
//    keeping passive 30 s session watching alive, and signs out on `"signed_out"`.
// 4. Calling `startLive` twice (pending or loaded) loads once and opens at most one socket.
// 5. Passive session check guards against late answers across sign-out / account switch and signs out
//    when `/api/v1/me` reports another user's id.
// 6. Hanging chunk loader triggers the 30 s paused banner; `online` recovery hands off `disconnectedAt`.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { defaultShellGlobals, installShellPage } from "./testing/shell-globals";

type EventListener = () => void;

const bootScriptEl = {
  getAttribute: (name: string) => (name === "src" ? "/entry-old.js" : null),
};
let parsedFreshAssets: string[] = ["/entry-new.js"];

const winListeners = new Map<string, Set<EventListener>>();
const docListeners = new Map<string, Set<EventListener>>();
const fakeDoc = {
  title: "",
  activeElement: null,
  visibilityState: "visible" as "visible" | "hidden",
  documentElement: {},
  addEventListener: (type: string, fn: EventListener) => {
    let set = docListeners.get(type);
    if (!set) docListeners.set(type, (set = new Set()));
    set.add(fn);
  },
  removeEventListener: (type: string, fn: EventListener) => {
    docListeners.get(type)?.delete(fn);
  },
  querySelector: () => null,
  querySelectorAll: (sel: string) => (sel.includes("script") ? [bootScriptEl] : []),
};

const defaults = defaultShellGlobals();
const restoreGlobals = installShellPage({
  window: {
    ...(defaults.window as Record<string, unknown>),
    location: { protocol: "http:", host: "localhost:4280", pathname: "/", search: "", origin: "http://localhost:4280" },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: (type: string, fn: EventListener) => {
      let set = winListeners.get(type);
      if (!set) winListeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      winListeners.get(type)?.delete(fn);
    },
  },
  document: fakeDoc,
});

function emitWin(type: string): void {
  for (const fn of [...(winListeners.get(type) ?? [])]) fn();
}

function emitDoc(type: string): void {
  for (const fn of [...(docListeners.get(type) ?? [])]) fn();
}

interface FakeWs {
  url: string;
  readyState: number;
  sent: string[];
  closedWith: number | null;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number): void;
  open(): void;
  receive(payload: Record<string, unknown>): void;
}

const origWebSocket = globalThis.WebSocket;
const origSetTimeout = globalThis.setTimeout;
const origClearTimeout = globalThis.clearTimeout;
const origRandom = Math.random;
const origLocation = (globalThis as { location?: unknown }).location;
const origFetch = globalThis.fetch;
const origHistory = (globalThis as { history?: unknown }).history;
const origDOMParser = (globalThis as { DOMParser?: unknown }).DOMParser;
const origSessionStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;

type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
let fetchHandler: FetchHandler = async () => new Response(JSON.stringify({ guest: false, user: { id: "user-a" } }), { status: 200, headers: { "content-type": "application/json" } });
const historyReplaced: string[] = [];

let sockets: FakeWs[] = [];
let nextTimerId = 1;
let nowMs = 1000;
const timers = new Map<number, { delay: number; fireAt: number; fn: () => void; cancelled: boolean }>();

class MockWebSocket implements FakeWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  closedWith: number | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    sockets.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    if (this.closedWith !== null) return;
    this.closedWith = code;
    this.readyState = MockWebSocket.CLOSED;
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function installFakeRuntime(): void {
  Object.defineProperty(globalThis, "WebSocket", { value: MockWebSocket, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", {
    value: { protocol: "http:", host: "localhost:4280", pathname: "/", search: "", origin: "http://localhost:4280" },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "setTimeout", {
    value: (fn: () => void, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { delay, fireAt: nowMs + delay, fn, cancelled: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    value: (id: number) => {
      const entry = timers.get(id);
      if (entry) entry.cancelled = true;
      timers.delete(id);
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "fetch", {
    value: (input: string | URL | Request, init?: RequestInit) => fetchHandler(input, init),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "history", {
    value: {
      state: null,
      replaceState: (_state: unknown, _title: string, url?: string | URL | null) => {
        historyReplaced.push(String(url ?? ""));
      },
      pushState: () => {},
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "DOMParser", {
    value: class {
      parseFromString() {
        return {
          querySelectorAll: (sel: string) =>
            sel.includes("script") ? parsedFreshAssets.map(src => ({ getAttribute: (n: string) => (n === "src" ? src : null) })) : [],
        };
      }
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    configurable: true,
    writable: true,
  });
}

function restoreRuntime(): void {
  Object.defineProperty(globalThis, "WebSocket", { value: origWebSocket, configurable: true, writable: true });
  if (origLocation !== undefined) {
    Object.defineProperty(globalThis, "location", { value: origLocation, configurable: true, writable: true });
  } else {
    delete (globalThis as { location?: unknown }).location;
  }
  Object.defineProperty(globalThis, "setTimeout", { value: origSetTimeout, configurable: true, writable: true });
  Object.defineProperty(globalThis, "clearTimeout", { value: origClearTimeout, configurable: true, writable: true });
  Object.defineProperty(globalThis, "fetch", { value: origFetch, configurable: true, writable: true });
  if (origHistory !== undefined) {
    Object.defineProperty(globalThis, "history", { value: origHistory, configurable: true, writable: true });
  } else {
    delete (globalThis as { history?: unknown }).history;
  }
  if (origDOMParser !== undefined) {
    Object.defineProperty(globalThis, "DOMParser", { value: origDOMParser, configurable: true, writable: true });
  } else {
    delete (globalThis as { DOMParser?: unknown }).DOMParser;
  }
  if (origSessionStorage !== undefined) {
    Object.defineProperty(globalThis, "sessionStorage", { value: origSessionStorage, configurable: true, writable: true });
  } else {
    delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  }
  Math.random = origRandom;
}

installFakeRuntime();

const LIVE_MOD = "../shell/live";
const TRANSPORT_MOD = "../shell/live-transport";
const API_MOD = "../shell/api";
const STATE_MOD = "../shell/state";
const STALE_MOD = "../shell/stale-build";
const SESSION_MOD = "../shell/session";
const WORDS_MOD = "../shell/common-words";

type Sig<T> = { value: T };

const live = (await import(LIVE_MOD)) as {
  livePaused: Sig<boolean>;
  noteFirstRead: (now?: () => number) => void;
  onLiveNotice: (fn: (notice: { kind: string }) => void) => () => void;
  startLive: (
    remoteSignOut: () => void,
    opts?: {
      loader?: () => Promise<typeof transport>;
      classify?: () => Promise<"updated" | "signed_out" | "failed" | "offline">;
      now?: () => number;
      backoffMs?: readonly number[];
      pausedMs?: number;
    },
  ) => void;
  stopLive: () => void;
  retryLive: () => void;
};

const transport = (await import(TRANSPORT_MOD)) as {
  startTransport: (remoteSignOut: () => void, opts?: { disconnectedAt?: number | null; now?: () => number; pausedMs?: number; backoffMs?: readonly number[] }) => void;
  stopTransport: () => void;
  retryTransport: () => void;
};

const apiMod = (await import(API_MOD)) as {
  keepGuard: (guard: string | null) => void;
  currentGuard: () => string | null;
};
const state = (await import(STATE_MOD)) as {
  me: Sig<{ id: string; name: string; directory: string | null } | null>;
  place: Sig<string>;
  signedOutNotice: Sig<string | null>;
};
const staleBuild = (await import(STALE_MOD)) as {
  updateReloadNeeded: Sig<boolean>;
  clearStaleBuild: () => void;
};
const session = (await import(SESSION_MOD)) as {
  remoteSignOut: () => void;
};
const commonWords = (await import(WORDS_MOD)) as {
  SESSION_ENDED: string;
};

afterAll(() => {
  live.stopLive();
  restoreRuntime();
  restoreGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function pendingTimers(): Array<{ id: number; delay: number; fireAt: number; fn: () => void }> {
  return [...timers.entries()]
    .filter(([, t]) => !t.cancelled)
    .map(([id, t]) => ({ id, delay: t.delay, fireAt: t.fireAt, fn: t.fn }))
    .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id);
}

function fireTimer(id: number): void {
  const entry = timers.get(id);
  if (!entry || entry.cancelled) return;
  timers.delete(id);
  nowMs = Math.max(nowMs, entry.fireAt);
  entry.fn();
}

describe("SH4 LV8 lazy live-transport facade", () => {
  const clock = () => nowMs;

  beforeEach(() => {
    live.stopLive();
    timers.clear();
    sockets = [];
    winListeners.clear();
    docListeners.clear();
    fakeDoc.visibilityState = "visible";
    nowMs = 1000;
    Math.random = () => 0.5; // jitter factor 1.0 (exact base backoff delays)
    state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
    state.place.value = "home";
    state.signedOutNotice.value = null;
    apiMod.keepGuard("guard-a");
    staleBuild.clearStaleBuild();
    historyReplaced.length = 0;
    parsedFreshAssets = ["/entry-new.js"];
    fetchHandler = async input => {
      const url = String(input);
      if (url === "/") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response(JSON.stringify({ guest: false, user: { id: "user-a" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
  });

  test("LV8 invariant 1: late first ready (> 1 s including lazy chunk load) emits one quiet reset; fast load does not", async () => {
    const notices: string[] = [];
    const unsub = live.onLiveNotice(n => notices.push(n.kind));
    try {
      const slow = deferred<typeof transport>();
      live.noteFirstRead(clock);
      live.startLive(() => {}, { loader: () => slow.promise, now: clock });
      await flushMicrotasks();
      expect(sockets.length).toBe(0);

      // Chunk finishes loading 1200 ms after first read.
      nowMs += 1200;
      slow.resolve(transport);
      await flushMicrotasks();
      expect(sockets.length).toBe(1);
      sockets[0]!.open();
      sockets[0]!.receive({ kind: "ready", cursor: "c1" });
      expect(notices).toEqual(["reset"]);

      // Reset for fast load check: 200 ms after first read emits no reset.
      notices.length = 0;
      live.stopLive();
      sockets = [];
      const fast = deferred<typeof transport>();
      live.noteFirstRead(clock);
      live.startLive(() => {}, { loader: () => fast.promise, now: clock });
      nowMs += 200;
      fast.resolve(transport);
      await flushMicrotasks();
      expect(sockets.length).toBe(1);
      sockets[0]!.open();
      sockets[0]!.receive({ kind: "ready", cursor: "c2" });
      expect(notices).toEqual([]);
    } finally {
      unsub();
    }
  });

  test("LV8 invariant 2: stopLive while chunk loads opens zero sockets, including immediate re-sign-in as another user", async () => {
    // Case A: sign-out / stopLive while chunk pending.
    const loadA = deferred<typeof transport>();
    live.startLive(() => {}, { loader: () => loadA.promise, now: clock });
    live.stopLive();
    loadA.resolve(transport);
    await flushMicrotasks();
    expect(sockets.length).toBe(0);

    // Case B: stopLive + immediate re-sign-in as User B while User A's chunk is still pending (A resolves first).
    const staleA = deferred<typeof transport>();
    const freshB = deferred<typeof transport>();
    live.startLive(() => {}, { loader: () => staleA.promise, now: clock });
    live.stopLive();
    state.me.value = { id: "user-b", name: "Bob", directory: "dir-b" };
    apiMod.keepGuard("guard-b");
    live.startLive(() => {}, { loader: () => freshB.promise, now: clock });

    staleA.resolve(transport);
    await flushMicrotasks();
    expect(sockets.length).toBe(0);

    freshB.resolve(transport);
    await flushMicrotasks();
    expect(sockets.length).toBe(1);
    sockets[0]!.open();
    expect(JSON.parse(sockets[0]!.sent[0]!).guard).toBe("guard-b");
  });

  test("LV8 invariant 3: offline chunk failures follow backoff, show paused banner after 30 s visible, and retryLive recovers", async () => {
    let attempts = 0;
    let shouldSucceed = false;
    const delays: number[] = [];

    live.startLive(() => {}, {
      loader: () => {
        attempts++;
        return shouldSucceed ? Promise.resolve(transport) : Promise.reject(new Error("offline"));
      },
      classify: async () => "offline",
      now: clock,
    });
    await flushMicrotasks();
    expect(attempts).toBe(1);
    expect(live.livePaused.value).toBe(false);

    // Drain the first 7 backoff retries in chronological order and record retry delays.
    // The 30 s visible paused banner timer fires once elapsed between attempt 5 (16 s) and attempt 6 (30 s).
    let attemptsSeen = attempts;
    while (delays.length < 7 && nowMs <= 200_000) {
      const next = pendingTimers()[0];
      expect(next).toBeDefined();
      const prevAttempts = attemptsSeen;
      fireTimer(next!.id);
      await flushMicrotasks();
      attemptsSeen = attempts;
      if (attemptsSeen > prevAttempts) delays.push(next!.delay);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(live.livePaused.value).toBe(true);

    // Hiding tab before recovery stops further scheduling; making it visible resumes immediately.
    fakeDoc.visibilityState = "hidden";
    emitDoc("visibilitychange");
    expect(pendingTimers().length).toBe(0);

    fakeDoc.visibilityState = "visible";
    const beforeVisible = attempts;
    emitDoc("visibilitychange");
    await flushMicrotasks();
    expect(attempts).toBe(beforeVisible + 1);

    // "Try again" (retryLive) clears failure, loads immediately, and ready clears livePaused.
    shouldSucceed = true;
    live.retryLive();
    await flushMicrotasks();
    expect(sockets.length).toBe(1);
    // Still paused until ready arrives.
    expect(live.livePaused.value).toBe(true);
    sockets[0]!.open();
    sockets[0]!.receive({ kind: "ready", cursor: "c-recovered" });
    expect(live.livePaused.value).toBe(false);
  });

  test("LV8 invariant 3: updated chunk classification stops retrying, leaves SH22 Reload banner up, and keeps 30 s session watch", async () => {
    let attempts = 0;
    let meCalls = 0;
    fetchHandler = async (input, init) => {
      const url = String(input);
      if (url === "/") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      if (new Headers(init?.headers).get("x-atom-passive") === "1") meCalls++;
      return new Response(JSON.stringify({ guest: false, user: { id: "user-a" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    live.startLive(session.remoteSignOut, {
      loader: () => {
        attempts++;
        return Promise.reject(new Error("404 chunk gone"));
      },
      now: clock,
    });
    await flushMicrotasks(12);
    expect(attempts).toBe(1);
    expect(meCalls).toBe(1);
    expect(staleBuild.updateReloadNeeded.value).toBe(true);
    expect(live.livePaused.value).toBe(false);

    // Repeating 30 s session watch fires at 31_000, 61_000, and 91_000 (4 passive /api/v1/me calls in all).
    for (const expectedAt of [31_000, 61_000, 91_000]) {
      const pt = pendingTimers();
      expect(pt.length).toBe(1);
      expect(pt[0]!.fireAt).toBe(expectedAt);
      fireTimer(pt[0]!.id);
      await flushMicrotasks(12);
    }
    expect(meCalls).toBe(4);
    expect(attempts).toBe(1);

    // Online and retryLive must not poll the dead chunk URL.
    emitWin("online");
    await flushMicrotasks(12);
    expect(meCalls).toBe(5);
    expect(attempts).toBe(1);
    live.retryLive();
    await flushMicrotasks(12);
    expect(attempts).toBe(1);
  });

  test("LV8 invariant 3: signed_out chunk classification signs out through real session hook with no retries or paused banner", async () => {
    let attempts = 0;
    fetchHandler = async () => new Response(JSON.stringify({ error: "auth" }), { status: 401, headers: { "content-type": "application/json" } });
    live.startLive(session.remoteSignOut, {
      loader: () => {
        attempts++;
        return Promise.reject(new Error("401"));
      },
      now: clock,
    });
    await flushMicrotasks(12);
    expect(attempts).toBe(1);
    expect(state.me.value).toBeNull();
    expect(state.signedOutNotice.value).toBe(commonWords.SESSION_ENDED);
    expect(live.livePaused.value).toBe(false);
    expect(pendingTimers().length).toBe(0);
  });

  test("LV8: session ended after SH22 Reload banner signs out within one 30 s round, on return to tab, and on online", async () => {
    const runScenario = async (trigger: "timer" | "visibility" | "online") => {
      live.stopLive();
      timers.clear();
      nowMs = 1000;
      fakeDoc.visibilityState = "visible";
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      state.signedOutNotice.value = null;
      apiMod.keepGuard("guard-a");
      staleBuild.clearStaleBuild();
      let meStatus = 200;
      let attempts = 0;
      fetchHandler = async input => {
        const url = String(input);
        if (url === "/") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
        return new Response(
          meStatus === 200 ? JSON.stringify({ guest: false, user: { id: "user-a" } }) : JSON.stringify({ error: "auth" }),
          { status: meStatus, headers: { "content-type": "application/json" } },
        );
      };
      live.startLive(session.remoteSignOut, {
        loader: () => {
          attempts++;
          return Promise.reject(new Error("404 chunk gone"));
        },
        now: clock,
      });
      await flushMicrotasks(12);
      expect(staleBuild.updateReloadNeeded.value).toBe(true);
      expect(attempts).toBe(1);

      meStatus = 401;
      if (trigger === "timer") {
        const pt = pendingTimers();
        expect(pt.length).toBe(1);
        expect(pt[0]!.fireAt).toBe(31_000);
        fireTimer(pt[0]!.id);
      } else if (trigger === "visibility") {
        fakeDoc.visibilityState = "hidden";
        emitDoc("visibilitychange");
        expect(pendingTimers().length).toBe(0);
        fakeDoc.visibilityState = "visible";
        emitDoc("visibilitychange");
      } else {
        emitWin("online");
      }
      await flushMicrotasks(12);
      expect(state.me.value).toBeNull();
      expect(state.signedOutNotice.value as string | null).toBe(commonWords.SESSION_ENDED);
      expect(staleBuild.updateReloadNeeded.value).toBe(false);
      expect(pendingTimers().length).toBe(0);
      expect(attempts).toBe(1);
    };

    await runScenario("timer");
    await runScenario("visibility");
    await runScenario("online");
  });

  test("LV8: updated -> hidden -> visible asks once at once and re-arms the 30 s tick", async () => {
    let meCalls = 0;
    let meStatus = 200;
    fetchHandler = async (input, init) => {
      const url = String(input);
      if (url === "/") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      const passive = new Headers(init?.headers).get("x-atom-passive") === "1";
      if (passive) meCalls++;
      return new Response(
        meStatus === 200 ? JSON.stringify({ guest: false, user: { id: "user-a" } }) : JSON.stringify({ error: "auth" }),
        { status: meStatus, headers: { "content-type": "application/json" } },
      );
    };
    live.startLive(session.remoteSignOut, {
      loader: () => Promise.reject(new Error("404 chunk gone")),
      now: clock,
    });
    await flushMicrotasks(12);
    expect(staleBuild.updateReloadNeeded.value).toBe(true);
    expect(meCalls).toBe(1);

    fakeDoc.visibilityState = "hidden";
    emitDoc("visibilitychange");
    expect(pendingTimers().length).toBe(0);

    fakeDoc.visibilityState = "visible";
    emitDoc("visibilitychange");
    await flushMicrotasks(12);
    expect(meCalls).toBe(2);
    const pt = pendingTimers();
    expect(pt.length).toBe(1);
    expect(pt[0]!.fireAt).toBe(nowMs + 30_000);

    meStatus = 401;
    fireTimer(pt[0]!.id);
    await flushMicrotasks(12);
    expect(meCalls).toBe(3);
    expect(state.me.value).toBeNull();
    expect(state.signedOutNotice.value as string | null).toBe(commonWords.SESSION_ENDED);
  });

  test("LV8: late 401 about Ada after Ada signs out and Bob signs in leaves Bob signed in", async () => {
    const adaMe = deferred<Response>();
    fetchHandler = async input => {
      const url = String(input);
      if (url === "/") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      return adaMe.promise;
    };
    live.startLive(session.remoteSignOut, {
      loader: () => Promise.reject(new Error("chunk failed")),
      now: clock,
    });
    await flushMicrotasks(12);

    // Ada signs out and Bob signs in before Ada's /api/v1/me answer arrives.
    live.stopLive();
    state.me.value = { id: "user-b", name: "Bob", directory: "dir-b" };
    state.signedOutNotice.value = null;
    apiMod.keepGuard("guard-b");

    adaMe.resolve(new Response(JSON.stringify({ error: "auth" }), { status: 401, headers: { "content-type": "application/json" } }));
    await flushMicrotasks(12);

    expect(state.me.value?.id).toBe("user-b");
    expect(apiMod.currentGuard()).toBe("guard-b");
    expect(state.signedOutNotice.value).toBeNull();
  });

  test("LV8: late / answer (and pageRes.text()) after sign-out raises no Reload banner", async () => {
    // Case A: fetch("/") settles after sign-out.
    const lateRoot = deferred<Response>();
    fetchHandler = async input => {
      const url = String(input);
      if (url === "/") return lateRoot.promise;
      return new Response(JSON.stringify({ guest: false, user: { id: "user-a" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    live.startLive(session.remoteSignOut, {
      loader: () => Promise.reject(new Error("chunk failed")),
      now: clock,
    });
    await flushMicrotasks(12);
    live.stopLive();
    state.me.value = null;
    apiMod.keepGuard(null);
    staleBuild.clearStaleBuild();

    lateRoot.resolve(new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }));
    await flushMicrotasks(12);
    expect(staleBuild.updateReloadNeeded.value).toBe(false);

    // Case B: pageRes.text() settles after sign-out.
    live.stopLive();
    timers.clear();
    nowMs = 1000;
    state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
    apiMod.keepGuard("guard-a");
    staleBuild.clearStaleBuild();
    const lateText = deferred<string>();
    fetchHandler = async input => {
      const url = String(input);
      if (url === "/") return { ok: true, status: 200, text: () => lateText.promise } as unknown as Response;
      return new Response(JSON.stringify({ guest: false, user: { id: "user-a" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    live.startLive(session.remoteSignOut, {
      loader: () => Promise.reject(new Error("chunk failed")),
      now: clock,
    });
    await flushMicrotasks(12);
    live.stopLive();
    state.me.value = null;
    apiMod.keepGuard(null);
    staleBuild.clearStaleBuild();

    lateText.resolve("<html></html>");
    await flushMicrotasks(12);
    expect(staleBuild.updateReloadNeeded.value).toBe(false);
  });

  test("LV8: /api/v1/me returning guest: true signs out the current user", async () => {
    fetchHandler = async input => {
      const url = String(input);
      if (url === "/") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response(JSON.stringify({ guest: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    live.startLive(session.remoteSignOut, {
      loader: () => Promise.reject(new Error("chunk failed")),
      now: clock,
    });
    await flushMicrotasks(12);

    expect(state.me.value).toBeNull();
    expect(state.signedOutNotice.value).toBe(commonWords.SESSION_ENDED);
    expect(pendingTimers().length).toBe(0);
  });

  test("LV8: /api/v1/me returning another user's id signs out the current user", async () => {
    fetchHandler = async input => {
      const url = String(input);
      if (url === "/") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response(JSON.stringify({ guest: false, user: { id: "user-b" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    live.startLive(session.remoteSignOut, {
      loader: () => Promise.reject(new Error("chunk failed")),
      now: clock,
    });
    await flushMicrotasks(12);

    expect(state.me.value).toBeNull();
    expect(state.signedOutNotice.value).toBe(commonWords.SESSION_ENDED);
    expect(pendingTimers().length).toBe(0);
  });

  test("LV8: loader that never settles shows livePaused after 30 visible seconds", async () => {
    const hanging = deferred<typeof transport>();
    live.startLive(session.remoteSignOut, {
      loader: () => hanging.promise,
      now: clock,
    });
    await flushMicrotasks();
    expect(live.livePaused.value).toBe(false);

    const pausedAt = pendingTimers().filter(t => t.fireAt === 31_000);
    expect(pausedAt.length).toBe(1); // single 30 s tick drives both paused banner and session watch
    while (pendingTimers().length > 0 && nowMs < 31_000) {
      const next = pendingTimers()[0]!;
      fireTimer(next.id);
      await flushMicrotasks();
    }
    expect(live.livePaused.value).toBe(true);
  });

  test("LV8: failing loader turns livePaused true first at 31_000 (start 1000)", async () => {
    let meCalls = 0;
    fetchHandler = async input => {
      const url = String(input);
      if (url === "/api/v1/me") {
        meCalls++;
        return Promise.reject(new TypeError("offline"));
      }
      return Promise.reject(new TypeError("offline"));
    };
    live.startLive(session.remoteSignOut, {
      loader: () => Promise.reject(new Error("offline")),
      now: clock,
    });
    await flushMicrotasks(12);
    expect(meCalls).toBe(1);
    expect(live.livePaused.value).toBe(false);

    let firstPausedAt: number | null = null;
    while (firstPausedAt === null && pendingTimers().length > 0 && nowMs <= 61_000) {
      const next = pendingTimers()[0]!;
      const before = live.livePaused.value;
      fireTimer(next.id);
      await flushMicrotasks(12);
      if (!before && live.livePaused.value) firstPausedAt = nowMs;
    }
    expect(firstPausedAt).toBe(31_000);
  });

  test("LV8: first load fails then online recovers at t=1000: 2 attempts, 1 socket, one timer at 31_000 that sets livePaused", async () => {
    let attempts = 0;
    let shouldSucceed = false;
    live.startLive(session.remoteSignOut, {
      loader: () => {
        attempts++;
        return shouldSucceed ? Promise.resolve(transport) : Promise.reject(new Error("offline"));
      },
      classify: async () => "offline",
      now: clock,
    });
    await flushMicrotasks(12);
    expect(attempts).toBe(1);
    expect(live.livePaused.value).toBe(false);

    // Recover immediately with no time passing.
    shouldSucceed = true;
    emitWin("online");
    await flushMicrotasks(12);
    expect(attempts).toBe(2);
    expect(sockets.length).toBe(1);
    expect(live.livePaused.value).toBe(false);
    const pt = pendingTimers();
    expect(pt.length).toBe(1);
    expect(pt[0]!.fireAt).toBe(31_000);

    // Socket never opens: firing the handed-off timer raises livePaused.
    fireTimer(pt[0]!.id);
    await flushMicrotasks();
    expect(live.livePaused.value).toBe(true);
  });

  test("LV8 invariant 4: calling startLive twice while pending or after loaded loads once and opens one socket", async () => {
    let loads = 0;
    const pending = deferred<typeof transport>();
    const loader = () => {
      loads++;
      return pending.promise;
    };
    live.startLive(() => {}, { loader, now: clock });
    live.startLive(() => {}, { loader, now: clock });
    await flushMicrotasks();
    expect(loads).toBe(1);
    expect(sockets.length).toBe(0);

    pending.resolve(transport);
    await flushMicrotasks();
    expect(sockets.length).toBe(1);

    live.startLive(() => {}, { loader, now: clock });
    await flushMicrotasks();
    expect(loads).toBe(1);
    expect(sockets.length).toBe(1);
  });
});
