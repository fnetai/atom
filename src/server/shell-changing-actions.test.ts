// SH4, SH22, MK3-MK7: unit tests for lazy loading of `changing-actions.ts`.
// Covers offline failure wording, updated-program SH22 Reload banner, 100 ms waiting sign,
// single-flight deduplication (no lost press, no duplicate load), and silent prefetch failure recovery.

import { beforeEach, describe, expect, test } from "bun:test";
import { said } from "../shell/words";
import { installShellGlobals } from "./testing/shell-globals";

// Load shell modules that import `preact` dynamically so root `bun check` (which intentionally
// excludes `src/shell`) never pulls `preact`'s `/// <reference lib="dom" />` into server checking.
const CHANGING_MOD = "../shell/changing";
const CHANGING_ACTIONS_MOD = "../shell/changing-actions";
const STALE_BUILD_MOD = "../shell/stale-build";
const STATE_MOD = "../shell/state";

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
    who?: string | null;
    signOutGen?: number;
    loader?: () => Promise<Record<string, unknown>>;
    classify?: () => Promise<"updated" | "signed_out" | "failed" | "offline">;
  }) => Promise<LoadResult>;
  forgetChanges: () => void;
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
    // timer-wait: confirm waiting sign does not show before 100 ms
    await Bun.sleep(40);
    expect(changing.changingActionsWaiting.value).toBe(false);
    // timer-wait: wait past the 100 ms guard
    await Bun.sleep(105);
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
    // timer-wait: wait past the 100 ms guard
    await Bun.sleep(130);
    expect(changing.changingActionsWaiting.value).toBe(true);
    second.reject(new Error("boom"));
    const failed = await pendingReject;
    expect(failed).toEqual({ failed: { text: "Something didn’t load. Try again.", retry: true } });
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

  test("non-silent press joining a failing earlier attempt retries once on its own; silent callers and signed-out presses never retry", async () => {
    const mod = changingActions as unknown as Record<string, unknown>;
    const state = (await import(STATE_MOD)) as { me: SignalLike<{ id: string; name: string; directory: string } | null> };
    const prevMe = state.me.value;
    try {
      // 1. Silent prefetch fails after non-silent press joins -> press retries once and succeeds.
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      const g1 = deferred<Record<string, unknown>>();
      let calls1 = 0;
      const loader1 = () => {
        calls1++;
        return calls1 === 1 ? g1.promise : Promise.resolve(mod);
      };
      const prefetch1 = changing.loadChangingActions({ silent: true, loader: loader1 });
      const press1 = changing.loadChangingActions({
        loader: loader1,
        classify: async () => {
          throw new Error("successful retry must not classify");
        },
      });
      g1.reject(new TypeError("500"));
      expect("failed" in (await prefetch1)).toBe(true);
      expect(await press1).toBe(mod);
      expect(calls1).toBe(2);
      expect(changing.changingActionsWaiting.value).toBe(false);

      // 2. Two non-silent presses joining the same failing silent prefetch share one single-flight retry.
      changing.resetChangingActionsForTest();
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      const g2 = deferred<Record<string, unknown>>();
      let calls2 = 0;
      const loader2 = () => {
        calls2++;
        return calls2 === 1 ? g2.promise : Promise.resolve(mod);
      };
      const prefetch2 = changing.loadChangingActions({ silent: true, loader: loader2 });
      const press2a = changing.loadChangingActions({
        loader: loader2,
        classify: async () => {
          throw new Error("successful shared retry must not classify");
        },
      });
      const press2b = changing.loadChangingActions({
        loader: loader2,
        classify: async () => {
          throw new Error("successful shared retry must not classify");
        },
      });
      g2.reject(new TypeError("500"));
      expect("failed" in (await prefetch2)).toBe(true);
      expect(await press2a).toBe(mod);
      expect(await press2b).toBe(mod);
      expect(calls2).toBe(2);
      expect(changing.changingActionsWaiting.value).toBe(false);

      // 3. If the press's own retry attempt also fails, it stops after 2 calls and classifies failure once.
      changing.resetChangingActionsForTest();
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      const g3 = deferred<Record<string, unknown>>();
      let calls3 = 0;
      let classifyCalls3 = 0;
      const loader3 = () => {
        calls3++;
        return calls3 === 1 ? g3.promise : Promise.reject(new TypeError("still 500"));
      };
      const prefetch3 = changing.loadChangingActions({ silent: true, loader: loader3 });
      const press3 = changing.loadChangingActions({
        loader: loader3,
        classify: async () => {
          classifyCalls3++;
          return "failed";
        },
      });
      g3.reject(new TypeError("500"));
      await prefetch3;
      expect(await press3).toEqual({ failed: { text: "Something didn’t load. Try again.", retry: true } });
      expect(calls3).toBe(2);
      expect(classifyCalls3).toBe(1);
      expect(changing.changingActionsWaiting.value).toBe(false);

      // 4. Two silent callers joining the same failing load never retry.
      changing.resetChangingActionsForTest();
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      const g4 = deferred<Record<string, unknown>>();
      let calls4 = 0;
      const loader4 = () => {
        calls4++;
        return g4.promise;
      };
      const s1 = changing.loadChangingActions({
        silent: true,
        loader: loader4,
        classify: async () => {
          throw new Error("silent caller must not classify");
        },
      });
      const s2 = changing.loadChangingActions({
        silent: true,
        loader: loader4,
        classify: async () => {
          throw new Error("silent caller must not classify");
        },
      });
      g4.reject(new TypeError("500"));
      expect("failed" in (await s1)).toBe(true);
      expect("failed" in (await s2)).toBe(true);
      expect(calls4).toBe(1);

      // 5. Sign-out while a non-silent press is joined on a failing silent prefetch returns signedOut without retrying.
      changing.resetChangingActionsForTest();
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      const g5 = deferred<Record<string, unknown>>();
      let calls5 = 0;
      const loader5 = () => {
        calls5++;
        return g5.promise;
      };
      const prefetch5 = changing.loadChangingActions({ silent: true, loader: loader5 });
      const press5 = changing.loadChangingActions({
        loader: loader5,
        classify: async () => {
          throw new Error("signed-out press must not classify");
        },
      });
      changing.forgetChanges();
      state.me.value = null;
      g5.reject(new TypeError("500"));
      expect(await prefetch5).toEqual({ signedOut: true });
      expect(await press5).toEqual({ signedOut: true });
      expect(calls5).toBe(1);
      expect(changing.changingActionsWaiting.value).toBe(false);
    } finally {
      state.me.value = prevMe;
    }
  });

  test("loadChangingActions returns signedOut on user switch or re-sign-in and never lowers the new user's waiter count", async () => {
    const changing = await import(CHANGING_MOD);
    const state = await import(STATE_MOD);
    changing.resetChangingActionsForTest();
    const mod = await import(CHANGING_ACTIONS_MOD);

    // Same user signing out and back in across a held chunk load must still answer { signedOut: true }.
    const gate1 = deferred<typeof mod>();
    state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
    const stalePress = changing.loadChangingActions({ loader: () => gate1.promise });

    // Sign out (increments signOutGen and clears activeWaiters), then sign back in as the SAME user.
    changing.forgetChanges();
    state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
    const gate2 = deferred<typeof mod>();
    const freshPress = changing.loadChangingActions({ loader: () => gate2.promise });

    // Resolve the first load: stalePress returns { signedOut: true } and must NOT turn off freshPress's waiter.
    gate1.resolve(mod);
    expect(await stalePress).toEqual({ signedOut: true });

    // timer-wait: confirm stale load does not turn off fresh waiter
    await new Promise(r => setTimeout(r, 120));
    expect(changing.changingActionsWaiting.value).toBe(true);

    // Even after actionsLoaded is populated, a press started under an older signOutGen returns { signedOut: true }.
    const oldGenPress = changing.loadChangingActions({ who: "user-a", signOutGen: 0 });
    expect(await oldGenPress).toEqual({ signedOut: true });

    gate2.resolve(mod);
    expect(await freshPress).toBe(mod);
    expect(changing.changingActionsWaiting.value).toBe(false);
  });

  test("multi-item actions stop after the first of three requests on sign-out, even if the same user signs back in", async () => {
    const restoreGlobals = installShellGlobals();
    const origFetch = globalThis.fetch;
    const origLocation = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { pathname: "/atoms/parent-1" };
    const API_MOD = "../shell/api";
    const ATOMS_ACTIONS_MOD = "../shell/atoms-actions";
    const changingMod = await import(CHANGING_MOD);
    const state = await import(STATE_MOD);
    const apiMod = await import(API_MOD);
    const atomsActions = await import(ATOMS_ACTIONS_MOD);
    changingMod.resetChangingActionsForTest();
    state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
    apiMod.keepGuard("guard-a");

    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (calls.length === 1) {
        // Sign out and even sign back in as the SAME user after the 1st of 3 requests resolves.
        changingMod.forgetChanges();
        state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      }
      return new Response(JSON.stringify({ id: "made", name: "copy", type: "atom.file.text", parent_id: "parent-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const parent = { id: "parent-1", name: "Work", type: "atom.folder" };
    const mk = (id: string) => ({ atom: { id, name: `${id}.txt`, type: "atom.file.text", parent_id: "parent-1" }, path: [parent, { id, name: `${id}.txt`, type: "atom.file.text", parent_id: "parent-1" }] });
    try {
      await atomsActions.executeDuplicate([mk("a1"), mk("a2"), mk("a3")]);
      expect(calls.length).toBe(1);

      calls.length = 0;
      await atomsActions.executeBatchMove([mk("b1"), mk("b2"), mk("b3")], { id: "dest-1", name: "Archive", type: "atom.folder" });
      expect(calls.length).toBe(1);

      calls.length = 0;
      await atomsActions.executeMoveToBin([mk("c1"), mk("c2"), mk("c3")]);
      expect(calls.length).toBe(1);

      // Undo: sign out after 1st of 3 requests -> exactly 1 sent.
      calls.length = 0;
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      changingMod.binToast.value = {
        text: "3 moved",
        entries: [
          { binId: "bin-1", name: "a.txt", parentId: "parent-1" },
          { binId: "bin-2", name: "b.txt", parentId: "parent-1" },
          { binId: "bin-3", name: "c.txt", parentId: "parent-1" },
        ],
      };
      await atomsActions.executeUndoBin();
      expect(calls.length).toBe(1);

      // Pre-import captured press through product's own Inspector Move to Bin helper: signing out before loader resolves sends 0 requests.
      const changesModPath = "../shell/views/changes";
      const changesMod = (await import(changesModPath)) as {
        triggerInspectorMoveToBin: (
          atom: ReturnType<typeof mk>["atom"],
          path: readonly { id: string; name: string; type: string; parent_id?: string }[],
          loader: () => Promise<{ executeMoveToBin: typeof atomsActions.executeMoveToBin }>,
        ) => Promise<void>;
      };
      const atomsMenuPath = "../shell/views/atoms-menu";
      const atomsMenuMod = (await import(atomsMenuPath)) as {
        closeOwnActionDialog: (own: unknown) => () => void;
        submitBatchMove: (
          targets: readonly ReturnType<typeof mk>[],
          dest: { id: string; name: string; type: string },
          onClose: () => void,
          setBusy: (b: boolean) => void,
          runner: (targets: readonly ReturnType<typeof mk>[], dest: { id: string; name: string; type: string }, press?: unknown) => Promise<void>,
        ) => Promise<void>;
      };
      const changingActionsPath = "../shell/changing-actions";
      const changingActionsMod = (await import(changingActionsPath)) as {
        rename: (atom: ReturnType<typeof mk>["atom"], shown: string, name: string, press?: unknown) => Promise<{ failed?: { text: string } }>;
        moveInto: (atom: ReturnType<typeof mk>["atom"], folder: { id: string; name: string; type: string }, press?: unknown) => Promise<{ failed?: { text: string } }>;
      };

      // C3: rename and moveInto stop immediately when the captured press is no longer current.
      calls.length = 0;
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      const staleRenamePress = changingMod.captureActionPress();
      changingMod.forgetChanges();
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      await changingActionsMod.rename(mk("r1").atom, "r1.txt", "r2.txt", staleRenamePress);
      await changingActionsMod.moveInto(mk("m1").atom, { id: "dest-1", name: "Archive", type: "atom.folder" }, staleRenamePress);
      expect(calls.length).toBe(0);

      // C3: batch move sheet checks signed-in press after runner finishes and does NOT call onClose after sign-out.
      let closedAfterSignout = false;
      const busyStates: boolean[] = [];
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      await atomsMenuMod.submitBatchMove(
        [mk("s1")],
        { id: "dest-1", name: "Archive", type: "atom.folder" },
        () => { closedAfterSignout = true; },
        b => { busyStates.push(b); },
        async () => {
          changingMod.forgetChanges();
          state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
        },
      );
      expect(closedAfterSignout).toBe(false);
      expect(busyStates).toEqual([true, false]);
      calls.length = 0;
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      let resolveLoader!: (m: { executeMoveToBin: typeof atomsActions.executeMoveToBin }) => void;
      const movePromise = changesMod.triggerInspectorMoveToBin(
        mk("d1").atom,
        mk("d1").path,
        () => new Promise(r => { resolveLoader = r; }),
      );
      changingMod.forgetChanges();
      state.me.value = { id: "user-a", name: "Ada", directory: "dir-a" };
      resolveLoader({ executeMoveToBin: atomsActions.executeMoveToBin });
      await movePromise;
      expect(calls.length).toBe(0);

      // Late onClose identity checks via product's own exported helpers: closing an older dialog/sheet must not clear a newer one.
      const firstDlg = { kind: "rename" as const, target: mk("x1") };
      const secondDlg = { kind: "move" as const, target: mk("x2") };
      changingMod.actionDialog.value = firstDlg;
      const closeFirst = atomsMenuMod.closeOwnActionDialog(firstDlg);
      changingMod.actionDialog.value = secondDlg;
      closeFirst();
      expect(changingMod.actionDialog.value).toBe(secondDlg);
      changingMod.actionDialog.value = null;

      // S2: leaveFrame retries once on 500 only while the guard is unchanged (never in another session).
      const frameHostPath = "../shell/frame-host";
      const frameHost = (await import(frameHostPath)) as { leaveFrame(frame: string): void };
      const leaveCalls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        leaveCalls.push(`${init?.method ?? "GET"} ${url}`);
        apiMod.keepGuard("guard-session-b");
        return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
      apiMod.keepGuard("guard-session-a");
      frameHost.leaveFrame("frame-1");
      await new Promise(r => setTimeout(r, 20));
      expect(leaveCalls.length).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
      if (origLocation === undefined) delete (globalThis as { location?: unknown }).location;
      else (globalThis as { location?: unknown }).location = origLocation;
      restoreGlobals();
      apiMod.keepGuard(null);
      changingMod.binToast.value = null;
      changingMod.forgetChanges();
      state.me.value = null;
    }
  });

  test("SH11, UX12 (E3, E4): frame-host drops pending focus on replace/leave/close, ignores untrusted editor-ready, blocks text inputs, gates focus-editor on real iframe focus, and gives non-built-ins one receipt try", async () => {
    type MsgListener = (ev: { origin: string; source: unknown; data: unknown; ports: Array<{ postMessage: (v: unknown) => void; close: () => void; onmessage: (() => void) | null }> }) => void;
    const listeners = new Map<string, MsgListener[]>();
    const makeEl = (tag: string, focusMoves = true) => {
      const style: Record<string, string> = {};
      const attrs = new Map<string, string>();
      let focusCount = 0;
      let winFocusCount = 0;
      const posted: unknown[] = [];
      const contentWindow = {
        postMessage(msg: unknown) { posted.push(msg); },
        focus() { winFocusCount++; },
      };
      const el = {
        tagName: tag.toUpperCase(),
        type: tag === "input" ? "text" : "",
        isContentEditable: false,
        src: "",
        className: "",
        title: "",
        inert: false,
        tabIndex: 0,
        isConnected: true,
        dataset: {} as Record<string, string>,
        style,
        offsetWidth: 400,
        contentWindow,
        setAttribute(k: string, v: string) { attrs.set(k, v); },
        removeAttribute(k: string) { attrs.delete(k); },
        addEventListener() {},
        getBoundingClientRect: () => ({ top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }),
        focus() {
          focusCount++;
          if (focusMoves) doc.activeElement = el;
        },
        blur() { if (doc.activeElement === el) doc.activeElement = doc.body; },
        remove() { el.isConnected = false; },
        get focusCount() { return focusCount; },
        get winFocusCount() { return winFocusCount; },
        get posted() { return posted; },
      };
      return el;
    };
    const hostEl = {
      appendChild() {},
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }),
    };
    const boxEl = makeEl("div");
    const createdFrames: ReturnType<typeof makeEl>[] = [];
    const doc = {
      body: { tagName: "BODY" },
      documentElement: { tagName: "HTML" },
      hidden: false,
      activeElement: null as unknown,
      querySelector: (sel: string) => (sel === ".main > .frame-host" ? hostEl : null),
      createElement: (tag: string) => {
        const el = makeEl(tag, nextFocusMoves);
        if (tag === "iframe") createdFrames.push(el);
        return el;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    doc.activeElement = doc.body;
    let nextFocusMoves = true;
    const origFetch = globalThis.fetch;
    const origLocation = (globalThis as { location?: unknown }).location;
    const restoreGlobals = installShellGlobals({
      window: {
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        addEventListener: (t: string, fn: MsgListener) => {
          const arr = listeners.get(t) ?? [];
          arr.push(fn);
          listeners.set(t, arr);
        },
        removeEventListener() {},
        location: { origin: "http://localhost:4280", pathname: "/atoms/a1", search: "" },
      },
      document: doc,
    });
    (globalThis as { location?: unknown }).location = { origin: "http://localhost:4280", pathname: "/atoms/a1", search: "" };
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;

    const frameHostModPath = "../shell/frame-host";
    const frameHost = (await import(frameHostModPath)) as {
      requestFocusEditFrame(id: string, origin?: unknown): void;
      mountOpened(open: Record<string, unknown>, box: unknown): void;
      retireShown(): void;
      closeShownImmediate(): void;
      endDrawnFrame(frame: string, reason: "closed" | "replaced"): void;
      teardownFramesSync(): void;
    };
    const emitMsg = (origin: string, source: unknown, data: unknown, ports: Array<{ postMessage: (v: unknown) => void; close: () => void; onmessage: (() => void) | null }> = []) => {
      for (const fn of listeners.get("message") ?? []) fn({ origin, source, data, ports });
    };
    const mkPort = () => {
      const p: { postMessage: (v: unknown) => void; close: () => void; onmessage: (() => void) | null; closed: boolean; sent: unknown[] } = {
        closed: false,
        sent: [],
        onmessage: null,
        postMessage(v: unknown) { p.sent.push(v); },
        close() { p.closed = true; },
      };
      return p;
    };
    const mkOpen = (frame: string, atomId: string, builtin: boolean, mode: "read" | "edit") => ({
      app: { id: builtin ? "app-bi" : "app-ext", name: "App", scope: "@x", version: "1.0.0", opens: [], grants: [], builtin: false },
      atom: { id: atomId, name: "Doc", type: "atom.file.markdown" },
      back: "Folder",
      frame,
      token: "tok",
      mode,
      can_edit: true,
      builtin,
      draft: null,
      embedded: true,
    });

    try {
      // 1) Replace by different atom drops pending focus request (and even if a new frame for atom-a mounts afterwards, focus is NOT fired).
      doc.activeElement = doc.body;
      frameHost.requestFocusEditFrame("atom-a");
      frameHost.mountOpened(mkOpen("/f/1", "atom-b", true, "edit"), boxEl);
      const f1 = createdFrames.at(-1)!;
      emitMsg("null", f1.contentWindow, { atom: "editor-ready" });
      expect(f1.focusCount).toBe(0);
      expect(f1.posted).toEqual([]);
      frameHost.mountOpened(mkOpen("/f/1b", "atom-a", true, "edit"), boxEl);
      const f1b = createdFrames.at(-1)!;
      emitMsg("null", f1b.contentWindow, { atom: "editor-ready" });
      expect(f1b.focusCount).toBe(0);
      // Independent check for entry.atomId === pendingFocusAtomId (request made after mountOpened).
      frameHost.requestFocusEditFrame("other-atom");
      emitMsg("null", f1b.contentWindow, { atom: "editor-ready" });
      expect(f1b.focusCount).toBe(0);
      frameHost.teardownFramesSync();

      // 2) Replace by mode: "read" drops pending focus request, AND read frame rejects editor-ready even if requested afterwards.
      doc.activeElement = doc.body;
      frameHost.requestFocusEditFrame("atom-a");
      frameHost.mountOpened(mkOpen("/f/2", "atom-a", true, "read"), boxEl);
      const f2 = createdFrames.at(-1)!;
      emitMsg("null", f2.contentWindow, { atom: "editor-ready" });
      expect(f2.focusCount).toBe(0);
      frameHost.requestFocusEditFrame("atom-a");
      emitMsg("null", f2.contentWindow, { atom: "editor-ready" });
      expect(f2.focusCount).toBe(0);
      frameHost.teardownFramesSync();

      // 3) retireShown, closeShownImmediate, and endDrawnFrame("closed") drop pending focus request
      //    (verified by reopening the same atom in edit mode afterwards without a new request).
      for (const closeFn of [
        () => frameHost.retireShown(),
        () => frameHost.closeShownImmediate(),
        (fr: string) => frameHost.endDrawnFrame(fr, "closed"),
      ]) {
        const fid = `/f/close-${createdFrames.length}`;
        frameHost.mountOpened(mkOpen(fid, "atom-c", true, "edit"), boxEl);
        const fc = createdFrames.at(-1)!;
        frameHost.requestFocusEditFrame("atom-c");
        closeFn(fid);
        emitMsg("null", fc.contentWindow, { atom: "editor-ready" });
        expect(fc.focusCount).toBe(0);
        // Reopen atom-c edit without re-requesting focus -> must still be 0!
        frameHost.mountOpened(mkOpen(`${fid}-reopen`, "atom-c", true, "edit"), boxEl);
        const fcr = createdFrames.at(-1)!;
        emitMsg("null", fcr.contentWindow, { atom: "editor-ready" });
        expect(fcr.focusCount).toBe(0);
        frameHost.teardownFramesSync();
      }

      // 4) Second `frame` handshake (leave / handleSecondLoad) drops pending focus request
      //    (verified by reopening the same atom in edit mode afterwards without a new request).
      frameHost.mountOpened(mkOpen("/f/leave", "atom-l", true, "edit"), boxEl);
      const fl = createdFrames.at(-1)!;
      frameHost.requestFocusEditFrame("atom-l");
      emitMsg("null", fl.contentWindow, { atom: "frame" }, [mkPort()]);
      emitMsg("null", fl.contentWindow, { atom: "frame" }, [mkPort()]);
      emitMsg("null", fl.contentWindow, { atom: "editor-ready" });
      expect(fl.focusCount).toBe(0);
      frameHost.mountOpened(mkOpen("/f/leave-reopen", "atom-l", true, "edit"), boxEl);
      const flr = createdFrames.at(-1)!;
      emitMsg("null", flr.contentWindow, { atom: "editor-ready" });
      expect(flr.focusCount).toBe(0);
      frameHost.teardownFramesSync();

      // 5) Text input origin never counts as idle (E3).
      const textInput = makeEl("input");
      doc.activeElement = textInput;
      frameHost.mountOpened(mkOpen("/f/input", "atom-i", true, "edit"), boxEl);
      const fi = createdFrames.at(-1)!;
      frameHost.requestFocusEditFrame("atom-i", textInput);
      emitMsg("null", fi.contentWindow, { atom: "editor-ready" });
      expect(fi.focusCount).toBe(0);
      expect(fi.posted).toEqual([]);
      frameHost.teardownFramesSync();

      // 6) Post-focus check (E3): if el.focus() does not move activeElement onto el, focus-editor is NOT posted.
      nextFocusMoves = false;
      doc.activeElement = doc.body;
      frameHost.mountOpened(mkOpen("/f/nomove", "atom-n", true, "edit"), boxEl);
      const fnm = createdFrames.at(-1)!;
      frameHost.requestFocusEditFrame("atom-n");
      emitMsg("null", fnm.contentWindow, { atom: "editor-ready" });
      expect(fnm.focusCount).toBe(1);
      expect(fnm.posted).toEqual([]);
      nextFocusMoves = true;
      frameHost.teardownFramesSync();

      // 7) Non-built-in app: 0 focus tries at post, exactly 1 at receipt, and ignores editor-ready even while pending.
      doc.activeElement = doc.body;
      frameHost.requestFocusEditFrame("atom-ext");
      frameHost.mountOpened(mkOpen("/f/ext", "atom-ext", false, "edit"), boxEl);
      const fe = createdFrames.at(-1)!;
      const extPort = mkPort();
      emitMsg("null", fe.contentWindow, { atom: "frame" }, [extPort]);
      // Zero focus tries on post!
      expect(fe.focusCount).toBe(0);
      expect(fe.winFocusCount).toBe(0);
      // Forged editor-ready ignored even while pending!
      emitMsg("null", fe.contentWindow, { atom: "editor-ready" });
      expect(fe.focusCount).toBe(0);
      expect(fe.posted).toEqual([]);
      // Exactly 1 focus try on receipt!
      extPort.onmessage?.();
      expect(fe.focusCount).toBe(1);
      expect(fe.winFocusCount).toBe(1);
      // Consumed: second receipt callback or editor-ready does nothing.
      doc.activeElement = doc.body;
      extPort.onmessage?.();
      emitMsg("null", fe.contentWindow, { atom: "editor-ready" });
      expect(fe.focusCount).toBe(1);
      frameHost.teardownFramesSync();

      // 8) Wrong origin (not "null") on built-in editor-ready does nothing and does not consume pending request.
      doc.activeElement = doc.body;
      frameHost.requestFocusEditFrame("atom-ok");
      frameHost.mountOpened(mkOpen("/f/ok", "atom-ok", true, "edit"), boxEl);
      const fok = createdFrames.at(-1)!;
      emitMsg("http://localhost:4280", fok.contentWindow, { atom: "editor-ready" });
      expect(fok.focusCount).toBe(0);
      expect(fok.posted).toEqual([]);
      emitMsg("null", fok.contentWindow, { atom: "editor-ready" });
      expect(fok.focusCount).toBe(1);
      expect(fok.posted).toEqual([{ atom: "focus-editor" }]);
      // Consumed: second editor-ready does nothing.
      emitMsg("null", fok.contentWindow, { atom: "editor-ready" });
      expect(fok.focusCount).toBe(1);
      expect(fok.posted).toEqual([{ atom: "focus-editor" }]);
      frameHost.teardownFramesSync();
    } finally {
      frameHost.teardownFramesSync();
      globalThis.fetch = origFetch;
      if (origLocation === undefined) delete (globalThis as { location?: unknown }).location;
      else (globalThis as { location?: unknown }).location = origLocation;
      restoreGlobals();
    }
  });

  test("F1 (e), F5 (Design 2, C1 seeking): failed reopen clears across visits for pendingOpenMode, standalone opened hides stale embedded frame, and seeking keeps standalone visible", async () => {
    const restoreGlobals = installShellGlobals();
    const origFetch = globalThis.fetch;
    const origLocation = (globalThis as { location?: unknown }).location;
    const origHistory = (globalThis as { history?: unknown }).history;
    const loc = { pathname: "/atoms/f1", search: "", origin: "http://localhost:4280" };
    (globalThis as { location?: unknown }).location = loc;
    (globalThis as { history?: unknown }).history = { state: { pos: 0 }, replaceState() {}, pushState() {}, back() {} };
    const hostEl = {
      appendChild() {},
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }),
    };
    const makeEl = (tag: string) => ({
      tagName: tag.toUpperCase(),
      src: "",
      className: "",
      title: "",
      inert: false,
      tabIndex: 0,
      isConnected: true,
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      offsetWidth: 400,
      contentWindow: { postMessage() {}, focus() {} },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }),
      focus() {},
      blur() {},
      remove() {},
    });
    const createdFrames: ReturnType<typeof makeEl>[] = [];
    const doc = {
      body: { tagName: "BODY" },
      documentElement: { tagName: "HTML" },
      hidden: false,
      activeElement: null as unknown,
      querySelector: (sel: string) => (sel === ".main > .frame-host" ? hostEl : null),
      createElement: (tag: string) => {
        const el = makeEl(tag);
        if (tag === "iframe") createdFrames.push(el);
        return el;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    doc.activeElement = doc.body;
    const restore2 = installShellGlobals({ document: doc });
    globalThis.fetch = (async () => new Response(JSON.stringify({ apps: [] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

    const ownerModPath = "../shell/opening-owner";
    const owner = (await import(ownerModPath)) as { shouldHideDrawnFrame: (pane: { kind: string }, seeking: boolean) => boolean };
    const state = (await import(STATE_MOD)) as {
      me: SignalLike<unknown>;
      opened: SignalLike<Record<string, unknown> | null>;
      pendingOpenMode: SignalLike<{ id: string; mode: string; caret?: string } | null>;
      seeking: SignalLike<boolean>;
    };
    const frameHostModPath = "../shell/frame-host";
    const frameHost = (await import(frameHostModPath)) as {
      mountOpened(open: Record<string, unknown>, box: unknown): void;
      setShownHidden(hidden: boolean): void;
      teardownFramesSync(): void;
    };
    const addressModPath = "../shell/address";
    const address = (await import(addressModPath)) as { show(view: unknown, step?: unknown, focus?: boolean): Promise<void>; currentVisit(): number };
    const atomsStoreModPath = "../shell/atoms-store";
    const atomsStore = (await import(atomsStoreModPath)) as {
      resetAtomsStore(): void;
      scheduleExplorerContent(atom: { id: string; name: string; type: string }, immediate: boolean): void;
    };
    const openingModPath = "../shell/opening";
    const opening = (await import(openingModPath)) as {
      openIn(app: Record<string, unknown>, atom: Record<string, unknown>, consent?: string, mode?: string): Promise<unknown>;
      reopen(appId: string, atom: { id: string; name: string; type: string; updated_at?: string }, still: () => boolean, afterLoading?: boolean): void;
      cancelOpenings(): void;
    };

    try {
      // F5 (Design 2): embedded frame f1 stays hidden when opened switches to a different standalone frame f2.
      state.me.value = { id: "u1", name: "Ada", directory: "d1" };
      const boxEl = makeEl("div");
      frameHost.mountOpened(
        {
          app: { id: "a1", name: "App", scope: "@x", version: "1.0.0", opens: [], grants: [], builtin: false },
          atom: { id: "doc1", name: "One", type: "atom.file.markdown" },
          back: "Folder",
          frame: "/f/1",
          token: "t1",
          mode: "read",
          can_edit: true,
          builtin: false,
          draft: null,
          embedded: true,
        },
        boxEl,
      );
      const f1 = createdFrames.at(-1)!;
      frameHost.setShownHidden(true);
      state.opened.value = { frame: "/f/2", embedded: false };
      frameHost.setShownHidden(false);
      expect(f1.style.visibility).toBe("hidden");
      expect(f1.inert).toBe(true);
      frameHost.teardownFramesSync();

      // F5 (C1 seeking half): exercise opening.ts:452 directly — standalone frame stays visible on pane restore
      // while seeking.value === true, whereas embedded hides when seeking.value === true.
      const standaloneAtom = { id: "doc-s", name: "Standalone.md", type: "atom.file.markdown", updated_at: "2026-12-26T00:00:00Z" };
      const otherAtom = { id: "doc-other", name: "Other.md", type: "atom.file.markdown", updated_at: "2026-12-26T00:00:00Z" };
      const standaloneApp = { id: "app-s", name: "AppS", scope: "@x", version: "1.0.0", opens: ["atom.file.markdown"], grants: ["atom.get"], builtin: false };
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/api/v1/apps/app-s/open")) {
          return new Response(JSON.stringify({ frame: "/f/standalone", token: "tok-s", can_edit: false, builtin: false, draft: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (u.includes("/api/v1/apps?for=doc-other")) {
          return new Promise<Response>(() => {});
        }
        return new Response(JSON.stringify({ apps: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      state.opened.value = null;
      await opening.openIn(standaloneApp, standaloneAtom);
      const openedStandalone = state.opened.value as Record<string, unknown> | null;
      expect(openedStandalone?.frame).toBe("/f/standalone");
      frameHost.mountOpened(openedStandalone!, boxEl);
      const fs = createdFrames.at(-1)!;
      state.seeking.value = true;
      opening.reopen("app-s", otherAtom, () => true, true);
      expect(fs.style.visibility).toBe("hidden");
      opening.cancelOpenings();
      expect(fs.style.visibility).toBe("");
      // Flip embedded -> true and repeat: with seeking.value === true, pane restore MUST keep frame hidden.
      state.opened.value = { ...openedStandalone!, embedded: true };
      opening.reopen("app-s", otherAtom, () => true, true);
      expect(fs.style.visibility).toBe("hidden");
      opening.cancelOpenings();
      expect(fs.style.visibility).toBe("hidden");
      state.seeking.value = false;
      expect(owner.shouldHideDrawnFrame({ kind: "waiting" }, false)).toBe(true);
      frameHost.teardownFramesSync();

      // F1 (e): fail reopen on draft-b in visit V, confirm same-visit scheduleExplorerContent returns early,
      // then advance visit via show() and confirm pendingOpenMode IS consumed for draft-b.
      atomsStore.resetAtomsStore();
      state.opened.value = null;
      const draftB = { id: "draft-b", name: "Draft.md", type: "atom.file.markdown", updated_at: "2026-12-26T00:00:00Z" };
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/api/v1/apps?for=draft-b")) {
          return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ apps: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const v0 = address.currentVisit();
      opening.reopen("app-x", draftB, () => true);
      await new Promise(r => setTimeout(r, 40));
      expect(address.currentVisit()).toBe(v0);
      // Same visit: guarded (pendingOpenMode is NOT consumed).
      state.pendingOpenMode.value = { id: "draft-b", mode: "edit", caret: "end" };
      atomsStore.scheduleExplorerContent(draftB, true);
      expect(state.pendingOpenMode.value).not.toBeNull();
      // Next visit: guard expired automatically with the old visit, pendingOpenMode IS consumed.
      await address.show({ place: "home" }, {}, false);
      expect(address.currentVisit()).toBeGreaterThan(v0);
      state.pendingOpenMode.value = { id: "draft-b", mode: "edit", caret: "end" };
      atomsStore.scheduleExplorerContent(draftB, true);
      expect(state.pendingOpenMode.value).toBeNull();

      // G3: pendingOpenMode ends in show() when navigating to another place or another atom,
      // and stays set only when navigating to that exact draft atom.
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/api/v1/roots")) return new Response(JSON.stringify({ atoms: [] }), { status: 200, headers: { "content-type": "application/json" } });
        if (u.includes("/api/v1/atoms/draft-g3-fail")) return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
        if (u.includes("/api/v1/atoms/")) return new Response(JSON.stringify({ id: "d1", name: "Dir", type: "atom.folder", path: ["d1"] }), { status: 200, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify({ apps: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      state.pendingOpenMode.value = { id: "draft-g3", mode: "edit", caret: "end" };
      await address.show({ place: "atoms", id: "draft-g3" }, {}, false);
      expect(state.pendingOpenMode.value).toEqual({ id: "draft-g3", mode: "edit", caret: "end" });
      await address.show({ place: "atoms", id: "other-atom" }, {}, false);
      expect(state.pendingOpenMode.value).toBeNull();
      state.pendingOpenMode.value = { id: "draft-g3", mode: "edit", caret: "end" };
      await address.show({ place: "settings", entry: null }, {}, false);
      expect(state.pendingOpenMode.value).toBeNull();
      // G3: wayTo failure inside showAtoms clears pendingOpenMode as well.
      state.pendingOpenMode.value = { id: "draft-g3-fail", mode: "edit", caret: "end" };
      await address.show({ place: "atoms", id: "draft-g3-fail" }, {}, false);
      expect(state.pendingOpenMode.value).toBeNull();
    } finally {
      frameHost.teardownFramesSync();
      state.seeking.value = false;
      state.opened.value = null;
      state.pendingOpenMode.value = null;
      state.me.value = null;
      globalThis.fetch = origFetch;
      if (origLocation === undefined) delete (globalThis as { location?: unknown }).location;
      else (globalThis as { location?: unknown }).location = origLocation;
      if (origHistory === undefined) delete (globalThis as { history?: unknown }).history;
      else (globalThis as { history?: unknown }).history = origHistory;
      restore2();
      restoreGlobals();
    }
  });

  test("firstLevel records moreRoots from /api/v1/roots pagination cursor", async () => {
    const restoreGlobals = installShellGlobals();
    const firstLevelModPath = "../shell/first-level";
    const { firstLevel, levels } = (await import(firstLevelModPath)) as {
      firstLevel: () => Promise<{ moreRoots: boolean } | "unreachable">;
      levels: SignalLike<unknown>;
    };
    const origFetch = globalThis.fetch;
    const prevLevels = levels.value;
    let rootsNext: string | null = "cursor-page-2";
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/api/v1/roots")) {
          return new Response(JSON.stringify({ atoms: [{ id: "r1", name: "Root 1", type: "atom.folder" }], next: rootsNext }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), { status: 404, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;

      const paged = await firstLevel();
      expect(paged).not.toBe("unreachable");
      expect(paged !== "unreachable" && paged.moreRoots).toBe(true);

      rootsNext = null;
      const done = await firstLevel();
      expect(done).not.toBe("unreachable");
      expect(done !== "unreachable" && done.moreRoots).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      levels.value = prevLevels;
      restoreGlobals();
    }
  });

  test("SC3: an answer that comes after a sign-out keeps nothing of who left: neither the first level nor what was held", async () => {
    // What Preact needs of a page to draw a part that draws nothing.
    const node = (): Record<string, unknown> => ({
      childNodes: [],
      firstChild: null,
      nodeType: 1,
      localName: "div",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      insertBefore() {},
      removeChild() {},
      contains: () => false,
      addEventListener() {},
    });
    const restoreGlobals = installShellGlobals({
      document: { createElement: node, createElementNS: node, createTextNode: node, documentElement: node(), addEventListener() {} },
    });
    const preactPath: string = "preact";
    const { h, render } = (await import(preactPath)) as { h: (part: () => null, props: null) => unknown; render: (what: unknown, root: unknown) => void };
    const firstLevelModPath = "../shell/first-level";
    const announceModPath = "../shell/announce";
    const { firstLevel, levels } = (await import(firstLevelModPath)) as {
      firstLevel: () => Promise<{ others: { id: string }[] } | "unreachable">;
      levels: SignalLike<{ others: { id: string }[] } | null>;
    };
    const { forgetShellNotices } = (await import(announceModPath)) as { forgetShellNotices: () => void };
    const { me } = (await import(STATE_MOD)) as { me: SignalLike<{ id: string; directory: string | null } | null> };
    const prevMe = me.value;
    const { askCan, useHeld } = (await import(CHANGING_MOD)) as {
      askCan: (id: string, permission: string) => Promise<boolean | null>;
      useHeld: (id: string, permissions: readonly string[]) => Record<string, boolean>;
    };
    const origFetch = globalThis.fetch;
    const prevLevels = levels.value;
    const letGo = deferred<void>();
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    let whose = "first";
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const of = whose;
        if (of === "first") await letGo.promise;
        if (u.includes("/api/v1/roots")) return json(200, { atoms: [{ id: `root-${of}`, name: of, type: "atom.folder" }], next: null });
        if (u.includes("/can/")) return json(200, { held: of === "first" });
        return json(404, {});
      }) as unknown as typeof fetch;

      me.value = { id: "first", directory: null };
      const late = firstLevel();
      const lateHeld = askCan("an-atom", "atom.update");
      me.value = null;
      forgetShellNotices();
      whose = "second";
      me.value = { id: "second", directory: null };
      expect(await askCan("an-atom", "atom.update")).toBe(false);
      letGo.resolve();
      expect(await late).toBe("unreachable");
      await lateHeld;
      expect(levels.value).toBeNull();
      // What the first held is not offered to the second, not even until their own answer is in.
      const drawn: Record<string, boolean>[] = [];
      render(h(() => (drawn.push(useHeld("an-atom", ["atom.update"])), null), null), node());
      expect(drawn[0]).toEqual({});

      expect(await firstLevel()).not.toBe("unreachable");
      expect(levels.value?.others.map(a => a.id)).toEqual(["root-second"]);
    } finally {
      globalThis.fetch = origFetch;
      levels.value = prevLevels;
      me.value = prevMe;
      restoreGlobals();
    }
  });
});

describe("retry-wait helper and retryable 5xx failures (UX5, MK10)", () => {
  test("failureOf marks status 0 and 5xx as retryable only", () => {
    expect(changingActions.failureOf("delete", { ok: false, status: 0, data: null }, "Notes").retry).toBe(true);
    expect(changingActions.failureOf("delete", { ok: false, status: 500, data: null }, "Notes").retry).toBe(true);
    expect(changingActions.failureOf("rename", { ok: false, status: 503, data: null }, "Notes").retry).toBe(true);
    expect(
      changingActions.failureOf("move", { ok: false, status: 401, data: { error: "session.ended" } as unknown as null }, "Notes").retry,
    ).toBeUndefined();
    expect(
      changingActions.failureOf("rename", { ok: false, status: 409, data: { error: "atom.name_taken" } as unknown as null }, "Notes").retry,
    ).toBeUndefined();
  });

  test("failNotBefore holds fast failures to minMs, passes through late ones, and cancels on abort", async () => {
    const { RETRY_FAIL_MIN_MS, failNotBefore, nowMs } = await import("../shell/retry-wait");
    expect(RETRY_FAIL_MIN_MS).toBe(400);

    // Fast failure is held until minMs has elapsed.
    const t0 = nowMs();
    expect(await failNotBefore(t0, 120)).toBe(true);
    expect(nowMs() - t0).toBeGreaterThanOrEqual(110);

    // Already past minMs resolves immediately.
    const t1 = nowMs();
    expect(await failNotBefore(t1 - 500, 400)).toBe(true);
    expect(nowMs() - t1).toBeLessThan(50);

    // AbortSignal resolves false immediately without waiting out minMs.
    const ac = new AbortController();
    const t2 = nowMs();
    const pending = failNotBefore(t2, 400, ac.signal);
    ac.abort();
    expect(await pending).toBe(false);
    expect(nowMs() - t2).toBeLessThan(100);
  });
});
