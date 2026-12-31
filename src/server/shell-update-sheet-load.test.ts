// SH4, SH22, SC3, DI9: unit tests for lazy loading of `update-sheet.tsx`.
// Covers single-flight joined retry (no lost press, no loop), offline/updated classification,
// silent callers never retrying, and sign-out discarding late results without retrying.

import { beforeEach, describe, expect, test } from "bun:test";
import { said } from "../shell/words";

const LOAD_MOD = "../shell/views/update-sheet-load";
const STALE_BUILD_MOD = "../shell/stale-build";
const STATE_MOD = "../shell/state";
const ANNOUNCE_MOD = "../shell/announce";

type SignalLike<T> = { value: T };
type FakeSheetMod = { UpdateSheet: () => null };
type LoadResult =
  | FakeSheetMod
  | { failed: { text: string; retry: true } }
  | { updated: true }
  | { signedOut: true };

interface LoaderApi {
  loadUpdateSheet: (opts?: {
    silent?: boolean;
    loader?: () => Promise<FakeSheetMod>;
    classify?: () => Promise<"updated" | "signed_out" | "failed" | "offline">;
  }) => Promise<LoadResult>;
  resetUpdateSheetLoadForTest: () => void;
}

const loaderMod = (await import(LOAD_MOD)) as LoaderApi;
const staleBuild = (await import(STALE_BUILD_MOD)) as {
  clearStaleBuild: () => void;
  updateReloadNeeded: SignalLike<boolean>;
};
const stateMod = (await import(STATE_MOD)) as {
  me: SignalLike<{ id: string; name: string; directory: string | null } | null>;
};
const announceMod = (await import(ANNOUNCE_MOD)) as {
  forgetShellNotices: () => void;
  onSignOutClean: (fn: () => void) => () => void;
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

describe("lazy update-sheet loader (SH4, SH22, SC3, DI9)", () => {
  beforeEach(() => {
    loaderMod.resetUpdateSheetLoadForTest();
    staleBuild.clearStaleBuild();
    stateMod.me.value = { id: "admin-1", name: "Ada", directory: "dir-1" };
  });

  test("offline chunk fetch returns network.failed and updated sets updateReloadNeeded", async () => {
    const offline = await loaderMod.loadUpdateSheet({
      loader: () => Promise.reject(new TypeError("Failed to fetch")),
      classify: async () => "offline",
    });
    expect(offline).toEqual({ failed: { text: said("network.failed"), retry: true } });
    expect(staleBuild.updateReloadNeeded.value).toBe(false);

    loaderMod.resetUpdateSheetLoadForTest();
    const updated = await loaderMod.loadUpdateSheet({
      loader: () => Promise.reject(new TypeError("404")),
      classify: async () => "updated",
    });
    expect(updated).toEqual({ updated: true });
    expect(staleBuild.updateReloadNeeded.value).toBe(true);
  });

  test("non-silent press joining a failing earlier load retries once; silent callers and sign-out never retry", async () => {
    const mod: FakeSheetMod = { UpdateSheet: () => null };

    // 1. Joined press retries once and succeeds.
    const g1 = deferred<FakeSheetMod>();
    let calls1 = 0;
    const loader1 = () => {
      calls1++;
      return calls1 === 1 ? g1.promise : Promise.resolve(mod);
    };
    const silent1 = loaderMod.loadUpdateSheet({ silent: true, loader: loader1 });
    const press1 = loaderMod.loadUpdateSheet({
      loader: loader1,
      classify: async () => {
        throw new Error("successful retry must not classify");
      },
    });
    g1.reject(new TypeError("500"));
    expect("failed" in (await silent1)).toBe(true);
    expect(await press1).toBe(mod);
    expect(calls1).toBe(2);

    // 2. Retry failure stops at 2 calls and classifies once.
    loaderMod.resetUpdateSheetLoadForTest();
    stateMod.me.value = { id: "admin-1", name: "Ada", directory: "dir-1" };
    const g2 = deferred<FakeSheetMod>();
    let calls2 = 0;
    let classifyCalls2 = 0;
    const loader2 = () => {
      calls2++;
      return calls2 === 1 ? g2.promise : Promise.reject(new TypeError("still 500"));
    };
    const silent2 = loaderMod.loadUpdateSheet({ silent: true, loader: loader2 });
    const press2 = loaderMod.loadUpdateSheet({
      loader: loader2,
      classify: async () => {
        classifyCalls2++;
        return "failed";
      },
    });
    g2.reject(new TypeError("500"));
    await silent2;
    expect(await press2).toEqual({ failed: { text: "Something didn’t load. Try again.", retry: true } });
    expect(calls2).toBe(2);
    expect(classifyCalls2).toBe(1);

    // 3. Two silent callers never retry.
    loaderMod.resetUpdateSheetLoadForTest();
    stateMod.me.value = { id: "admin-1", name: "Ada", directory: "dir-1" };
    const g3 = deferred<FakeSheetMod>();
    let calls3 = 0;
    const loader3 = () => {
      calls3++;
      return g3.promise;
    };
    const s1 = loaderMod.loadUpdateSheet({ silent: true, loader: loader3 });
    const s2 = loaderMod.loadUpdateSheet({ silent: true, loader: loader3 });
    g3.reject(new TypeError("500"));
    expect("failed" in (await s1)).toBe(true);
    expect("failed" in (await s2)).toBe(true);
    expect(calls3).toBe(1);

    // 4. Sign-out while joined stops without retrying.
    loaderMod.resetUpdateSheetLoadForTest();
    stateMod.me.value = { id: "admin-1", name: "Ada", directory: "dir-1" };
    const g4 = deferred<FakeSheetMod>();
    let calls4 = 0;
    const loader4 = () => {
      calls4++;
      return g4.promise;
    };
    const silent4 = loaderMod.loadUpdateSheet({ silent: true, loader: loader4 });
    const press4 = loaderMod.loadUpdateSheet({
      loader: loader4,
      classify: async () => {
        throw new Error("signed-out press must not classify");
      },
    });
    announceMod.forgetShellNotices();
    stateMod.me.value = null;
    g4.reject(new TypeError("500"));
    expect(await silent4).toEqual({ signedOut: true });
    expect(await press4).toEqual({ signedOut: true });
    expect(calls4).toBe(1);
  });

  test("onSignOutClean returns an unsubscribe callback and iterates a snapshot safely", () => {
    const calls: string[] = [];
    const unsubA = announceMod.onSignOutClean(() => {
      calls.push("a");
    });
    const unsubB = announceMod.onSignOutClean(() => {
      calls.push("b");
    });

    try {
      unsubA();
      announceMod.forgetShellNotices();
      expect(calls).toEqual(["b"]);
    } finally {
      unsubA();
      unsubB();
    }

    calls.length = 0;
    let unsubSelf = () => {};
    unsubSelf = announceMod.onSignOutClean(() => {
      calls.push("self");
      unsubSelf();
    });
    const unsubKeep = announceMod.onSignOutClean(() => {
      calls.push("keep");
    });

    try {
      announceMod.forgetShellNotices();
      expect(calls).toEqual(["self", "keep"]);

      calls.length = 0;
      announceMod.forgetShellNotices();
      expect(calls).toEqual(["keep"]);
    } finally {
      unsubSelf();
      unsubKeep();
    }
  });
});
