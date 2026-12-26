// SH4, SH22, MK3-MK7: unit tests for lazy loading of `changing-actions.ts`.
// Covers offline failure wording, updated-program SH22 Reload banner, 100 ms waiting sign,
// single-flight deduplication (no lost press, no duplicate load), and silent prefetch failure recovery.

import { beforeEach, describe, expect, test } from "bun:test";
import { said } from "../shell/words";

// Load shell modules that import `preact` dynamically so root `bun check` (which intentionally
// excludes `src/shell`) never pulls `preact`'s `/// <reference lib="dom" />` into server checking.
const CHANGING_MOD = "../shell/changing";
const CHANGING_ACTIONS_MOD = "../shell/changing-actions";
const STALE_BUILD_MOD = "../shell/stale-build";

type SignalLike<T> = { value: T };
type Failure = { text: string; gone?: boolean; retry?: boolean; final?: boolean };
type LoadResult =
  | Record<string, unknown>
  | { failed: Failure }
  | { updated: true }
  | { signedOut: true };

interface ChangingApi {
  changingActionsWaiting: SignalLike<boolean>;
  loadChangingActions: (opts?: {
    silent?: boolean;
    loader?: () => Promise<Record<string, unknown>>;
    classify?: () => Promise<"updated" | "signed_out" | "failed" | "offline">;
  }) => Promise<LoadResult>;
  resetChangingActionsForTest: () => void;
}

interface ChangingActionsApi {
  failureOf: (action: string, answer: { ok: boolean; status: number; data: null }, name: string) => Failure;
}

interface StaleBuildApi {
  clearStaleBuild: () => void;
  updateReloadNeeded: SignalLike<boolean>;
}

const changing = (await import(CHANGING_MOD)) as ChangingApi;
const changingActions = (await import(CHANGING_ACTIONS_MOD)) as ChangingActionsApi;
const staleBuild = (await import(STALE_BUILD_MOD)) as StaleBuildApi;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("lazy changing-actions loader (SH4, SH22)", () => {
  beforeEach(() => {
    changing.resetChangingActionsForTest();
    staleBuild.clearStaleBuild();
  });

  test("offline chunk fetch returns the same sentence a change says when offline", async () => {
    const res = await changing.loadChangingActions({
      loader: () => Promise.reject(new TypeError("Failed to fetch")),
      classify: async () => "offline",
    });
    expect("failed" in res).toBe(true);
    if ("failed" in res && res.failed && typeof res.failed === "object") {
      expect(res.failed).toEqual(changingActions.failureOf("make", { ok: false, status: 0, data: null }, "Notes"));
      expect(res.failed).toEqual({ text: said("network.failed"), retry: true });
    }
    expect(staleBuild.updateReloadNeeded.value).toBe(false);
    expect(changing.changingActionsWaiting.value).toBe(false);
  });

  test("updated build (404) sets SH22 updateReloadNeeded and returns updated", async () => {
    const res = await changing.loadChangingActions({
      loader: () => Promise.reject(new TypeError("404 Not Found")),
      classify: async () => "updated",
    });
    expect(res).toEqual({ updated: true });
    expect(staleBuild.updateReloadNeeded.value).toBe(true);
    expect(changing.changingActionsWaiting.value).toBe(false);
  });

  test("shows waiting sign after 100 ms and clears it on both resolve and reject", async () => {
    const first = deferred<Record<string, unknown>>();
    const pendingResolve = changing.loadChangingActions({ loader: () => first.promise });
    await sleep(40);
    expect(changing.changingActionsWaiting.value).toBe(false);
    await sleep(90);
    expect(changing.changingActionsWaiting.value).toBe(true);
    first.resolve(changingActions as unknown as Record<string, unknown>);
    const resolved = await pendingResolve;
    expect("makeFolder" in resolved).toBe(true);
    expect(changing.changingActionsWaiting.value).toBe(false);

    changing.resetChangingActionsForTest();
    const second = deferred<Record<string, unknown>>();
    const pendingReject = changing.loadChangingActions({
      loader: () => second.promise,
      classify: async () => "failed",
    });
    await sleep(130);
    expect(changing.changingActionsWaiting.value).toBe(true);
    second.reject(new Error("boom"));
    const failed = await pendingReject;
    expect("failed" in failed).toBe(true);
    expect(changing.changingActionsWaiting.value).toBe(false);
  });

  test("concurrent callers share one single-flight load and silent failure never poisons retry", async () => {
    let calls = 0;
    const mod = changingActions as unknown as Record<string, unknown>;
    const firstFail = await changing.loadChangingActions({
      silent: true,
      loader: () => {
        calls++;
        return Promise.reject(new Error("prefetch failed"));
      },
      classify: async () => {
        throw new Error("silent prefetch must not classify");
      },
    });
    expect(calls).toBe(1);
    expect("failed" in firstFail).toBe(true);
    expect(changing.changingActionsWaiting.value).toBe(false);
    expect(staleBuild.updateReloadNeeded.value).toBe(false);

    const gate = deferred<Record<string, unknown>>();
    const p1 = changing.loadChangingActions({
      loader: () => {
        calls++;
        return gate.promise;
      },
    });
    const p2 = changing.loadChangingActions({
      loader: () => {
        calls++;
        return Promise.reject(new Error("should not be called"));
      },
    });
    expect(calls).toBe(2);
    gate.resolve(mod);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(mod);
    expect(r2).toBe(mod);
    expect(changing.changingActionsWaiting.value).toBe(false);
  });
});
