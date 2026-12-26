// SH4, AS14, LV6: unit tests for lazy loading `asks-more.ts` from `address-routes.ts` and `live-sync.ts`.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { said } from "../shell/words";

// Load shell modules dynamically so root `bun check` never pulls DOM libs into server checking.
const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
const origDocumentDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
const origLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const origGetComputedStyleDesc = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
if (origWindowDesc === undefined) {
  (globalThis as { window?: unknown }).window = {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { pathname: "/waiting/ask-1", search: "", origin: "http://localhost:4280" },
  };
}
if (origDocumentDesc === undefined) {
  (globalThis as { document?: unknown }).document = {
    title: "",
    activeElement: null,
    visibilityState: "visible",
    documentElement: {},
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}
if (origGetComputedStyleDesc === undefined) {
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({ getPropertyValue: () => "" });
}
if (origLocalStorageDesc === undefined) {
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
}

afterAll(() => {
  const restore = (name: string, desc: PropertyDescriptor | undefined) => {
    if (desc !== undefined) Object.defineProperty(globalThis, name, desc);
    else delete (globalThis as Record<string, unknown>)[name];
  };
  restore("window", origWindowDesc);
  restore("document", origDocumentDesc);
  restore("localStorage", origLocalStorageDesc);
  restore("getComputedStyle", origGetComputedStyleDesc);
});

const ADDRESS_MOD = "../shell/address";
const ROUTES_MOD = "../shell/address-routes";
const ASKS_MOD = "../shell/asks";
const LIVE_SYNC_MOD = "../shell/live-sync";
const STALE_BUILD_MOD = "../shell/stale-build";
const STATE_MOD = "../shell/state";

type SignalLike<T> = { value: T };

const address = (await import(ADDRESS_MOD)) as { _nav: { isCurrent: (n: number) => boolean; clearPendingFocus: () => void } };
const routes = (await import(ROUTES_MOD)) as {
  showWaitingDetail: (
    id: string,
    now: number,
    who: string | null,
    first: boolean,
    finish: (skipFocus: boolean) => void,
    opts?: {
      loader?: () => Promise<Record<string, unknown>>;
      classify?: () => Promise<"updated" | "signed_out" | "failed" | "offline">;
    },
  ) => Promise<void>;
};
const asks = (await import(ASKS_MOD)) as { activeAsk: SignalLike<unknown>; activeAskGone: SignalLike<boolean> };
const liveSync = (await import(LIVE_SYNC_MOD)) as {
  refreshAsksPassiveLazy: (
    who: string,
    loader?: () => Promise<{ refreshAsksPassive: (who: string) => Promise<void> }>,
  ) => Promise<void>;
};
const staleBuild = (await import(STALE_BUILD_MOD)) as {
  clearStaleBuild: () => void;
  chunkFailureMessage: (kind: "updated" | "signed_out" | "failed" | "offline") => string;
};
const state = (await import(STATE_MOD)) as {
  me: SignalLike<{ id: string; name: string; directory: string } | null>;
  notice: SignalLike<{ text: string; tone: string } | null>;
  seeking: SignalLike<boolean>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SH4 lazy asks-more loading (address-routes & live-sync)", () => {
  const origIsCurrent = address._nav.isCurrent;
  const origClearPendingFocus = address._nav.clearPendingFocus;
  let current = true;

  beforeEach(() => {
    current = true;
    address._nav.isCurrent = () => current;
    address._nav.clearPendingFocus = () => {};
    state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
    state.notice.value = null;
    state.seeking.value = false;
    asks.activeAsk.value = null;
    asks.activeAskGone.value = false;
    staleBuild.clearStaleBuild();
  });

  test("showWaitingDetail treats offline/failed chunk load with chunkFailureMessage and leaves updated to SH22 Reload banner", async () => {
    const readNotice = () => state.notice.value;
    try {
      let finished = 0;
      await routes.showWaitingDetail("ask-1", 1, "user-a", false, () => { finished++; }, {
        loader: async () => { throw new Error("chunk failed"); },
        classify: async () => "offline",
      });
      expect(finished).toBe(1);
      expect(state.seeking.value).toBe(false);
      expect(readNotice()).toEqual({ text: staleBuild.chunkFailureMessage("offline"), tone: "failure" });

      state.notice.value = null;
      await routes.showWaitingDetail("ask-1", 2, "user-a", false, () => { finished++; }, {
        loader: async () => { throw new Error("chunk server error"); },
        classify: async () => "failed",
      });
      expect(finished).toBe(2);
      expect(state.seeking.value).toBe(false);
      expect(readNotice()).toEqual({ text: staleBuild.chunkFailureMessage("failed"), tone: "failure" });

      state.notice.value = null;
      await routes.showWaitingDetail("ask-1", 3, "user-a", false, () => { finished++; }, {
        loader: async () => { throw new Error("chunk missing"); },
        classify: async () => "updated",
      });
      expect(finished).toBe(3);
      expect(state.seeking.value).toBe(false);
      expect(readNotice()).toBeNull();
    } finally {
      address._nav.isCurrent = origIsCurrent;
      address._nav.clearPendingFocus = origClearPendingFocus;
    }
  });

  test("showWaitingDetail checks isCurrent, sign-out, and user switch after asks-more loads", async () => {
    try {
      let fetchCalls = 0;
      const fakeMod = {
        fetchAskById: async () => {
          fetchCalls++;
          return null;
        },
        clearAskDraftsForRun: () => {},
      };

      // Stale navigation during load.
      const dNav = deferred<Record<string, unknown>>();
      const pNav = routes.showWaitingDetail("ask-1", 1, "user-a", false, () => { throw new Error("should not finish"); }, {
        loader: () => dNav.promise,
      });
      current = false;
      dNav.resolve(fakeMod);
      await pNav;
      expect(fetchCalls).toBe(0);

      // Sign-out during load.
      current = true;
      const dOut = deferred<Record<string, unknown>>();
      const pOut = routes.showWaitingDetail("ask-1", 2, "user-a", false, () => { throw new Error("should not finish"); }, {
        loader: () => dOut.promise,
      });
      state.me.value = null;
      dOut.resolve(fakeMod);
      await pOut;
      expect(fetchCalls).toBe(0);

      // User switch during load.
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      const dSwitch = deferred<Record<string, unknown>>();
      const pSwitch = routes.showWaitingDetail("ask-1", 3, "user-a", false, () => { throw new Error("should not finish"); }, {
        loader: () => dSwitch.promise,
      });
      state.me.value = { id: "user-b", name: "Bob", directory: "dir-b" };
      dSwitch.resolve(fakeMod);
      await pSwitch;
      expect(fetchCalls).toBe(0);
    } finally {
      address._nav.isCurrent = origIsCurrent;
      address._nav.clearPendingFocus = origClearPendingFocus;
    }
  });

  test("refreshAsksPassiveLazy stays quiet on chunk failure (allowing retry) and skips refresh after sign-out or user switch", async () => {
    let calls = 0;
    const mod = {
      refreshAsksPassive: async () => {
        calls++;
      },
    };

    // Failed chunk load resolves quietly with no unhandled rejection, and next call retries.
    await liveSync.refreshAsksPassiveLazy("user-a", async () => { throw new Error("offline"); });
    expect(calls).toBe(0);
    await liveSync.refreshAsksPassiveLazy("user-a", async () => mod);
    expect(calls).toBe(1);

    // Sign-out during load.
    const dOut = deferred<typeof mod>();
    const pOut = liveSync.refreshAsksPassiveLazy("user-a", () => dOut.promise);
    state.me.value = null;
    dOut.resolve(mod);
    await pOut;
    expect(calls).toBe(1);

    // User switch during load.
    state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
    const dSwitch = deferred<typeof mod>();
    const pSwitch = liveSync.refreshAsksPassiveLazy("user-a", () => dSwitch.promise);
    state.me.value = { id: "user-b", name: "Bob", directory: "dir-b" };
    dSwitch.resolve(mod);
    await pSwitch;
    expect(calls).toBe(1);
  });
});
