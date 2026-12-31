// SH4, SH22, SC3: unit tests for lazy loading of `opening.ts`, `opening-owner.ts`, and `frame-host.ts`
// via `src/shell/opening-load.ts`. Covers offline / updated / signed_out / generic chunk failures,
// late-chunk discard after sign-out or cancel, pending state sync, single cold pane (`idle`,
// `waiting` after 100 ms, `folder`, `no-app`, `failed`), and handoff via `adoptColdPane`.

import { beforeEach, describe, expect, test } from "bun:test";
import { said } from "../shell/words";
import { installShellGlobals } from "./testing/shell-globals";

// Load shell modules dynamically so root `bun check` never pulls `preact`'s DOM lib into server checking.
const OPENING_LOAD_MOD = "../shell/opening-load";
const ATOMS_STORE_MOD = "../shell/atoms-store";
const OPENING_MOD = "../shell/opening";
const FRAME_HOST_MOD = "../shell/frame-host";
const ANNOUNCE_MOD = "../shell/announce";
const STALE_BUILD_MOD = "../shell/stale-build";
const STATE_MOD = "../shell/state";

type SignalLike<T> = { value: T };
type PaneLike =
  | { kind: "idle" }
  | { kind: "waiting"; atomId: string }
  | { kind: "folder"; atomId: string }
  | { kind: "no-app"; atomId: string }
  | { kind: "failed"; atomId: string; message: string; mode?: "read" | "edit"; caret?: "end"; appId?: string };

type Bundle = {
  opening: {
    registerOpeningStoreHooks: (h: unknown) => void;
    setOpeningView: (v: boolean) => void;
    chooseOpeningAtom: (id: string | null) => void;
    adoptColdPane: (pane: PaneLike, atoms: ReadonlyMap<string, unknown>) => void;
    noteSeekingLoading: (s: boolean) => void;
    notifyOpeningFrameInteracted: () => void;
    cancelOpenings: () => void;
    closeOpened: () => void;
    showNonFileOpening: (atom: unknown, paneKind: "folder" | "no-app") => void;
    requestWalkOpening: (atom: unknown, immediate: boolean, keepReopenNotice?: boolean, waitedMs?: number) => void;
    requestExplicitOpening: (atom: unknown, mode: "read" | "edit", explicitApp?: unknown, consent?: string, initialCaret?: "end", waitedMs?: number) => Promise<string | null>;
    requestLiveReloadOpening: (app: unknown, atom: unknown, preserveOpenedAt: number, still: () => boolean) => Promise<boolean>;
    clearAppsTypeCache: () => void;
    resolveAppsForAtom: (atom: unknown) => Promise<unknown>;
    openIn: (app: unknown, atom: unknown, consent?: string, mode?: "read" | "edit") => Promise<unknown>;
  };
  frameHost: {
    setShownHidden: (h: boolean) => void;
    requestFocusEditFrame: (id: string, origin?: unknown) => void;
    mountOpened: (opened: unknown, host: unknown) => void;
    detachBox: (host: unknown) => void;
  };
};

interface OpeningLoadApi {
  RETIRE_MS: number;
  COLD_WAIT_MS: number;
  shouldHideDrawnFrame: (pane: { readonly kind: string }, seeking: boolean) => boolean;
  attachLoadedOpening: (bundle: Bundle) => void;
  loadOpening: (opts?: {
    silent?: boolean;
    loader?: () => Promise<Bundle>;
    classify?: () => Promise<"updated" | "signed_out" | "failed" | "offline">;
  }) => Promise<Bundle | { signedOut: true } | { updated: true } | { failed: { text: string; retry: true } }>;
  registerOpeningStoreHooks: (h: { onPane: (pane: PaneLike, atoms: Map<string, unknown>, apps: Map<string, unknown>) => void }) => void;
  setOpeningView: (v: boolean) => void;
  chooseOpeningAtom: (id: string | null) => void;
  noteSeekingLoading: (s: boolean) => void;
  requestFocusEditFrame: (id: string, origin?: unknown) => void;
  cancelOpenings: () => void;
  closeOpened: () => void;
  showNonFileOpening: (atom: { id: string; name: string; type: string }, paneKind: "folder" | "no-app") => void;
  requestWalkOpening: (atom: { id: string; name: string; type: string }, immediate: boolean, keepReopenNotice?: boolean) => void;
  requestExplicitOpening: (atom: { id: string; name: string; type: string }, mode: "read" | "edit") => Promise<string | null>;
  requestLiveReloadOpening: (app: unknown, atom: { id: string; name: string; type: string }, preserveOpenedAt: number, still: () => boolean) => Promise<boolean>;
  openIn: (app: unknown, atom: { id: string; name: string; type: string }, consent?: string, mode?: "read" | "edit") => Promise<unknown>;
  setOpeningLoaderForTest: (loader: (() => Promise<Bundle>) | null) => void;
  resetOpeningLoadForTest: () => void;
}

const openingLoad = (await import(OPENING_LOAD_MOD)) as OpeningLoadApi;
const announceMod = (await import(ANNOUNCE_MOD)) as { forgetShellNotices: () => void };
const staleBuild = (await import(STALE_BUILD_MOD)) as { clearStaleBuild: () => void; updateReloadNeeded: SignalLike<boolean> };
const stateMod = (await import(STATE_MOD)) as {
  me: SignalLike<{ id: string; name: string } | null>;
  notice: SignalLike<unknown>;
  cancelOpeningsIfLoaded: () => void;
  forget: () => void;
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

function makeFakeBundle() {
  const calls: string[] = [];
  const adopted: Array<{ pane: PaneLike; atomIds: string[] }> = [];
  const bundle: Bundle = {
    opening: {
      registerOpeningStoreHooks: () => calls.push("registerHooks"),
      setOpeningView: v => calls.push(`view:${v}`),
      chooseOpeningAtom: id => calls.push(`choose:${id}`),
      adoptColdPane: (pane, atoms) => {
        calls.push(`adopt:${pane.kind}`);
        adopted.push({ pane, atomIds: [...atoms.keys()] });
      },
      noteSeekingLoading: s => calls.push(`seek:${s}`),
      notifyOpeningFrameInteracted: () => calls.push("interacted"),
      cancelOpenings: () => calls.push("cancel"),
      closeOpened: () => calls.push("close"),
      showNonFileOpening: (_a, k) => calls.push(`nonFile:${k}`),
      requestWalkOpening: (_a, _imm) => calls.push("walk"),
      requestExplicitOpening: async () => { calls.push("explicit"); return null; },
      requestLiveReloadOpening: async () => { calls.push("reload"); return true; },
      clearAppsTypeCache: () => calls.push("clearCache"),
      resolveAppsForAtom: async () => { calls.push("resolveApps"); return []; },
      openIn: async () => { calls.push("openIn"); return { kind: "opened" }; },
    },
    frameHost: {
      setShownHidden: h => calls.push(`hidden:${h}`),
      requestFocusEditFrame: id => calls.push(`focusEdit:${id}`),
      mountOpened: () => calls.push("mountOpened"),
      detachBox: () => calls.push("detachBox"),
    },
  };
  return { bundle, calls, adopted };
}

describe("lazy opening loader (SH4, SH22, SC3)", () => {
  beforeEach(() => {
    openingLoad.resetOpeningLoadForTest();
    staleBuild.clearStaleBuild();
    stateMod.notice.value = null;
    stateMod.me.value = { id: "user-1", name: "Ada" };
  });

  test("RETIRE_MS stays 1000 ms, COLD_WAIT_MS stays 100 ms, and shouldHideDrawnFrame lives here", () => {
    expect(openingLoad.RETIRE_MS).toBe(1_000);
    expect(openingLoad.COLD_WAIT_MS).toBe(100);
    expect(openingLoad.shouldHideDrawnFrame({ kind: "idle" }, false)).toBe(false);
    expect(openingLoad.shouldHideDrawnFrame({ kind: "idle" }, true)).toBe(true);
    expect(openingLoad.shouldHideDrawnFrame({ kind: "waiting" }, false)).toBe(true);
    expect(openingLoad.shouldHideDrawnFrame({ kind: "folder" }, false)).toBe(false);
  });

  test("SH22: offline chunk fetch returns network.failed and allows retry", async () => {
    const res = await openingLoad.loadOpening({
      loader: () => Promise.reject(new TypeError("Failed to fetch")),
      classify: async () => "offline",
    });
    expect(res).toEqual({ failed: { text: said("network.failed"), retry: true } });
    expect(staleBuild.updateReloadNeeded.value).toBe(false);

    const { bundle } = makeFakeBundle();
    const retried = await openingLoad.loadOpening({ loader: async () => bundle });
    expect("opening" in retried).toBe(true);
  });

  test("SH22: updated build (404) sets updateReloadNeeded and returns updated", async () => {
    const res = await openingLoad.loadOpening({
      loader: () => Promise.reject(new TypeError("404 Not Found")),
      classify: async () => "updated",
    });
    expect(res).toEqual({ updated: true });
    expect(staleBuild.updateReloadNeeded.value).toBe(true);
  });

  test("SH22: signed_out chunk failure returns signedOut without setting updateReloadNeeded", async () => {
    const res = await openingLoad.loadOpening({
      loader: () => Promise.reject(new TypeError("401")),
      classify: async () => "signed_out",
    });
    expect(res).toEqual({ signedOut: true });
    expect(staleBuild.updateReloadNeeded.value).toBe(false);
  });

  test("SH22: generic chunk failure returns retryable message", async () => {
    const res = await openingLoad.loadOpening({
      loader: () => Promise.reject(new Error("boom")),
      classify: async () => "failed",
    });
    expect(res).toEqual({ failed: { text: "Something didn’t load. Try again.", retry: true } });
    expect(staleBuild.updateReloadNeeded.value).toBe(false);
  });

  test("SC3: late chunk resolving after sign-out keeps nothing and flushes no pending state", async () => {
    const gate = deferred<Bundle>();
    const { bundle, calls } = makeFakeBundle();
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom("atom-secret");
    openingLoad.noteSeekingLoading(true);
    openingLoad.requestFocusEditFrame("atom-secret");

    const inflight = openingLoad.loadOpening({ loader: () => gate.promise });
    const hookCalls: string[] = [];
    openingLoad.registerOpeningStoreHooks({ onPane: p => hookCalls.push(p.kind) });
    openingLoad.showNonFileOpening({ id: "folder-secret", name: "Secret", type: "atom.folder" }, "folder");
    expect(hookCalls).toEqual(["folder"]);

    // Sign out before the chunk finishes loading.
    announceMod.forgetShellNotices();
    stateMod.me.value = null;
    expect(hookCalls).toEqual(["folder", "idle"]);

    gate.resolve(bundle);
    expect(await inflight).toEqual({ signedOut: true });
    expect(calls).toEqual([]);

    // Next user signing in does not inherit the previous user's pending view, choice, cold pane, or edit focus.
    stateMod.me.value = { id: "user-2", name: "Bob" };
    const { bundle: freshBundle, calls: freshCalls } = makeFakeBundle();
    const nextRes = await openingLoad.loadOpening({ loader: async () => freshBundle });
    expect("opening" in nextRes).toBe(true);
    expect(freshCalls).toContain("registerHooks");
    expect(freshCalls).not.toContain("view:true");
    expect(freshCalls).not.toContain("choose:atom-secret");
    expect(freshCalls).not.toContain("seek:true");
    expect(freshCalls).not.toContain("focusEdit:atom-secret");
    expect(freshCalls.some(c => c.startsWith("adopt:"))).toBe(false);
  });

  test("cold walk shows waiting after 100 ms, never adopts waiting on silent load, and adopts right before opening", async () => {
    const gate = deferred<Bundle>();
    const { bundle, calls, adopted } = makeFakeBundle();
    const panes: PaneLike[] = [];
    const atom = { id: "atom-slow", name: "Slow.md", type: "atom.file.markdown" };
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes.push(p) });

    // Prime single-flight loader with a held chunk before pressing the file cold.
    const silentLoad = openingLoad.loadOpening({ silent: true, loader: () => gate.promise });
    openingLoad.requestWalkOpening(atom, true);
    expect(panes).toEqual([]);

    // timer-wait: wait past the 100 ms guard for the cold waiting pane timer to fire
    await new Promise(r => setTimeout(r, 130));
    expect(panes).toEqual([{ kind: "waiting", atomId: "atom-slow" }]);

    // Silent load finishes first and must NOT adopt `waiting` while owner.current is null.
    gate.resolve(bundle);
    await silentLoad;
    expect(calls).not.toContain("adopt:waiting");

    // Microtasks flush requestWalkOpening's `.then`, adopting `waiting` right before invoking walk.
    await new Promise(r => setTimeout(r, 10));
    expect(adopted).toEqual([{ pane: { kind: "waiting", atomId: "atom-slow" }, atomIds: ["atom-slow"] }]);
    expect(calls.indexOf("adopt:waiting")).toBeLessThan(calls.indexOf("walk"));
  });

  test("cold walk chunk failure sets inline failed pane without a separate notice banner", async () => {
    const panes: PaneLike[] = [];
    const atomA = { id: "atom-a", name: "Secret.md", type: "atom.file.markdown" };
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes.push(p) });

    // Prime single-flight loader with a controlled rejecting gate (Bun's local `import()` skips fetch).
    const gate = deferred<Bundle>();
    openingLoad.setOpeningLoaderForTest(() => Promise.reject(new TypeError("offline")));
    const silentLoad = openingLoad.loadOpening({ silent: true, loader: () => gate.promise });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch;
    try {
      openingLoad.requestWalkOpening(atomA, true);
      gate.reject(new TypeError("offline"));
      await silentLoad;
      await new Promise(r => setTimeout(r, 30));
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
    }

    expect(stateMod.notice.value).toBeNull();
    expect(panes).toEqual([{ kind: "failed", atomId: "atom-a", message: "Something didn’t load. Try again." }]);

    // Retrying once the chunk succeeds calls `walk`.
    const { bundle, calls } = makeFakeBundle();
    const retryGate = deferred<Bundle>();
    void openingLoad.loadOpening({ silent: true, loader: () => retryGate.promise });
    openingLoad.requestWalkOpening(atomA, true);
    retryGate.resolve(bundle);
    await new Promise(r => setTimeout(r, 20));
    expect(calls).toContain("walk");

    // Reset to unloaded failed state and verify sign-out clears the failed cold pane.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const signOutPanes: PaneLike[] = [];
    openingLoad.registerOpeningStoreHooks({ onPane: p => signOutPanes.push(p) });
    const gate2 = deferred<Bundle>();
    openingLoad.setOpeningLoaderForTest(() => Promise.reject(new TypeError("offline")));
    const silent2 = openingLoad.loadOpening({ silent: true, loader: () => gate2.promise });
    globalThis.fetch = (async () => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch;
    try {
      openingLoad.requestWalkOpening(atomA, true);
      gate2.reject(new TypeError("offline"));
      await silent2;
      await new Promise(r => setTimeout(r, 30));
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
    }
    expect(signOutPanes).toEqual([{ kind: "failed", atomId: "atom-a", message: "Something didn’t load. Try again." }]);
    announceMod.forgetShellNotices();
    stateMod.me.value = { id: "user-2", name: "Bob" };
    expect(signOutPanes[signOutPanes.length - 1]).toEqual({ kind: "idle" });
  });

  test("cold folder/no-app pane is adopted on load and cleared by closeOpened / setOpeningView(false)", async () => {
    const panes: PaneLike[] = [];
    const { bundle, calls, adopted } = makeFakeBundle();
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes.push(p) });

    openingLoad.showNonFileOpening({ id: "folder-1", name: "Docs", type: "atom.folder" }, "folder");
    expect(panes).toEqual([{ kind: "folder", atomId: "folder-1" }]);

    // Unloaded closeOpened clears the cold pane back to idle.
    openingLoad.closeOpened();
    expect(panes).toEqual([{ kind: "folder", atomId: "folder-1" }, { kind: "idle" }]);

    // Unloaded setOpeningView(false) clears the cold pane back to idle.
    openingLoad.showNonFileOpening({ id: "noapp-1", name: "Bin.xyz", type: "atom.file.bin" }, "no-app");
    openingLoad.setOpeningView(false);
    expect(panes.at(-1)).toEqual({ kind: "idle" });

    // Showing folder cold and then loading the chunk adopts it with its atom map.
    openingLoad.showNonFileOpening({ id: "folder-2", name: "Notes", type: "atom.folder" }, "folder");
    const countBeforeLoad = panes.length;
    const res = await openingLoad.loadOpening({ loader: async () => bundle });
    expect("opening" in res).toBe(true);
    expect(adopted).toEqual([{ pane: { kind: "folder", atomId: "folder-2" }, atomIds: ["folder-2"] }]);
    expect(calls).toContain("adopt:folder");
    expect(panes.length).toBe(countBeforeLoad);
  });

  test("SC3: requestExplicitOpening and requestLiveReloadOpening discard late chunks after sign-out/cancel", async () => {
    const gate = deferred<Bundle>();
    const { bundle, calls } = makeFakeBundle();
    const atom = { id: "atom-1", name: "Note.md", type: "atom.file.markdown" };

    // Prime single-flight loader with a controlled gate before invoking requestExplicitOpening.
    void openingLoad.loadOpening({ loader: () => gate.promise });
    const explicitPromise = openingLoad.requestExplicitOpening(atom, "edit");
    openingLoad.cancelOpenings();
    gate.resolve(bundle);
    expect(await explicitPromise).toBeNull();
    expect(calls).not.toContain("explicit");

    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const gate2 = deferred<Bundle>();
    void openingLoad.loadOpening({ loader: () => gate2.promise });
    const reloadPromise = openingLoad.requestLiveReloadOpening({ id: "app-1" }, atom, 1, () => true);
    announceMod.forgetShellNotices();
    stateMod.me.value = null;
    gate2.resolve(bundle);
    expect(await reloadPromise).toBe(false);
    expect(calls).not.toContain("reload");
  });

  test("syncs pending store hooks and state once loaded, and drops pending edit focus on cancel", async () => {
    const { bundle, calls } = makeFakeBundle();
    openingLoad.registerOpeningStoreHooks({ onPane: () => {} });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom("atom-1");
    openingLoad.requestFocusEditFrame("atom-1");
    openingLoad.cancelOpenings();

    const res = await openingLoad.loadOpening({ loader: async () => bundle });
    expect("opening" in res).toBe(true);
    expect(calls).toContain("registerHooks");
    expect(calls).toContain("view:true");
    expect(calls).toContain("choose:atom-1");
    expect(calls).not.toContain("focusEdit:atom-1");
  });

  test("leaving the view (cancelOpeningsIfLoaded / forget / setOpeningView(false)) cancels an in-flight cold press", async () => {
    const atom = { id: "atom-leave", name: "Leave.md", type: "atom.file.markdown" };
    for (const leave of ["cancelIfLoaded", "forget", "setViewFalse"] as const) {
      openingLoad.resetOpeningLoadForTest();
      stateMod.me.value = { id: "user-1", name: "Ada" };
      const panes: PaneLike[] = [];
      openingLoad.registerOpeningStoreHooks({
        onPane: (p: PaneLike) => panes.push(p),
        onOpened: () => {},
        onEditFrameEnded: () => {},
        onFallbackOpen: () => {},
        onClearStepApp: () => {},
        onReopenFailed: () => {},
        onReopenNotice: () => {},
      } as never);
      const gate = deferred<Bundle>();
      const { bundle, calls } = makeFakeBundle();
      void openingLoad.loadOpening({ silent: true, loader: () => gate.promise });

      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atom.id);
      openingLoad.requestWalkOpening(atom, true);
      if (leave === "cancelIfLoaded") stateMod.cancelOpeningsIfLoaded();
      else if (leave === "forget") stateMod.forget();
      else openingLoad.setOpeningView(false);

      gate.resolve(bundle);
      await new Promise(r => setTimeout(r, 20));
      expect(calls).not.toContain("walk");
    }
  });

  test("a newer choice or press replaces an older cold press so only the latest opens", async () => {
    const atomA = { id: "atom-a", name: "A.md", type: "atom.file.markdown" };
    const atomB = { id: "atom-b", name: "B.md", type: "atom.file.markdown" };

    // Case 1: cold Edit on A, then choose B (walk), then release -> only B opens.
    const gate1 = deferred<Bundle>();
    const { bundle: b1, calls: c1 } = makeFakeBundle();
    void openingLoad.loadOpening({ silent: true, loader: () => gate1.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    const editA = openingLoad.requestExplicitOpening(atomA, "edit");
    openingLoad.chooseOpeningAtom(atomB.id);
    openingLoad.requestWalkOpening(atomB, true);
    gate1.resolve(b1);
    expect(await editA).toBeNull();
    await new Promise(r => setTimeout(r, 20));
    expect(c1).not.toContain("explicit");
    expect(c1).toContain("walk");

    // Case 2: two cold walks A then B -> only B opens (no wasted lookup for A).
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const gate2 = deferred<Bundle>();
    const walked: string[] = [];
    const { bundle: b2 } = makeFakeBundle();
    b2.opening.requestWalkOpening = (a: unknown) => walked.push((a as { id: string }).id);
    void openingLoad.loadOpening({ silent: true, loader: () => gate2.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    openingLoad.requestWalkOpening(atomA, true);
    openingLoad.chooseOpeningAtom(atomB.id);
    openingLoad.requestWalkOpening(atomB, true);
    gate2.resolve(b2);
    await new Promise(r => setTimeout(r, 20));
    expect(walked).toEqual([atomB.id]);
  });

  test("cold explicit Edit is kept when automatic same-atom walk arrives, and walk+walk keeps immediate", async () => {
    const atomA = { id: "atom-a", name: "Note.md", type: "atom.file.markdown" };

    // Case 1: cold Edit on A followed by automatic walk for A -> both reach the owner in order (explicit, then walk).
    const gate1 = deferred<Bundle>();
    const { bundle: b1, calls: c1 } = makeFakeBundle();
    void openingLoad.loadOpening({ silent: true, loader: () => gate1.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    openingLoad.requestFocusEditFrame(atomA.id);
    const editA = openingLoad.requestExplicitOpening(atomA, "edit");
    openingLoad.requestWalkOpening(atomA, true);
    gate1.resolve(b1);
    expect(await editA).toBeNull();
    await new Promise(r => setTimeout(r, 20));
    expect(c1.indexOf("explicit")).toBeGreaterThan(-1);
    expect(c1.indexOf("walk")).toBeGreaterThan(c1.indexOf("explicit"));

    // Case 2: walk(A, immediate=true) then walk(A, immediate=false) -> only one walk with immediate=true.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const gate2 = deferred<Bundle>();
    const walkCalls: Array<{ id: string; imm: boolean }> = [];
    const { bundle: b2 } = makeFakeBundle();
    b2.opening.requestWalkOpening = (a: unknown, imm: boolean) => walkCalls.push({ id: (a as { id: string }).id, imm });
    void openingLoad.loadOpening({ silent: true, loader: () => gate2.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    openingLoad.requestWalkOpening(atomA, true);
    openingLoad.requestWalkOpening(atomA, false);
    gate2.resolve(b2);
    await new Promise(r => setTimeout(r, 20));
    expect(walkCalls).toEqual([{ id: atomA.id, imm: true }]);

    // Case 3: walk(A, immediate=false) then walk(A, immediate=true) -> only one walk with immediate=true.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const gate3 = deferred<Bundle>();
    const walkCalls3: Array<{ id: string; imm: boolean }> = [];
    const { bundle: b3 } = makeFakeBundle();
    b3.opening.requestWalkOpening = (a: unknown, imm: boolean) => walkCalls3.push({ id: (a as { id: string }).id, imm });
    void openingLoad.loadOpening({ silent: true, loader: () => gate3.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    openingLoad.requestWalkOpening(atomA, false);
    openingLoad.requestWalkOpening(atomA, true);
    gate3.resolve(b3);
    await new Promise(r => setTimeout(r, 20));
    expect(walkCalls3).toEqual([{ id: atomA.id, imm: true }]);
  });

  test("cold explicit chunk failure sets inline failed pane and still returns error text", async () => {
    const atomA = { id: "atom-a", name: "Note.md", type: "atom.file.markdown" };
    const panes: PaneLike[] = [];
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes.push(p) });

    const gate = deferred<Bundle>();
    openingLoad.setOpeningLoaderForTest(() => Promise.reject(new TypeError("offline")));
    const silentLoad = openingLoad.loadOpening({ silent: true, loader: () => gate.promise });
    const origFetch = globalThis.fetch;
    let errText: string | null = null;
    globalThis.fetch = (async () => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch;
    try {
      const p = openingLoad.requestExplicitOpening(atomA, "edit");
      gate.reject(new TypeError("offline"));
      await silentLoad;
      errText = await p;
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
    }
    expect(errText).toBe("Something didn’t load. Try again.");
    expect(panes).toEqual([{ kind: "failed", atomId: "atom-a", message: "Something didn’t load. Try again.", mode: "edit" }]);
  });

  test("SC3: cold folder pane + direct openIn + prefetch adopt refusal + sign-out still resets contentState to idle", async () => {
    const restoreGlobals = installShellGlobals();
    try {
      const atomsStore = (await import(ATOMS_STORE_MOD)) as {
        contentState: SignalLike<{ kind: string; atom?: { id: string } }>;
        resetAtomsStore: () => void;
      };
      const opening = (await import(OPENING_MOD)) as unknown as Bundle["opening"] & {
        openIn: (app: unknown, atom: unknown, consent?: string, mode?: "read" | "edit") => Promise<unknown>;
      };
      const frameHost = (await import(FRAME_HOST_MOD)) as unknown as Bundle["frameHost"];

      const folderF = { id: "folder-sec", name: "Secret Folder", type: "atom.folder" };
      const fileX = { id: "file-sec", name: "Doc.txt", type: "atom.file.text" };
      const app1 = { id: "app-sec", scope: "@test", name: "reader", version: "1.0.0", grants: [] };

      // Simulate cold bridge (before opening.ts handed over) drawing folder F into real contentState.
      openingLoad.resetOpeningLoadForTest();
      stateMod.me.value = { id: "user-a", name: "Alice" };
      openingLoad.registerOpeningStoreHooks({
        onPane: (pane, atoms) => {
          if (pane.kind === "idle") atomsStore.contentState.value = { kind: "idle" };
          else if (pane.kind === "folder" && pane.atomId) {
            const a = atoms.get(pane.atomId);
            if (a) atomsStore.contentState.value = { kind: "folder", atom: a as { id: string } };
          }
        },
      });
      openingLoad.showNonFileOpening(folderF, "folder");
      expect(atomsStore.contentState.value.kind).toBe("folder");

      // Direct openIn from another static importer puts ownerState.current != null with /open held.
      const openGate = deferred<Response>();
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown) => {
        const url = String(input);
        if (url.includes("/open")) return openGate.promise;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      try {
        const openPromise = opening.openIn(app1, fileX, undefined, "read");
        // Prefetch resolves: adopt-pane is refused because ownerState.current is set.
        await openingLoad.loadOpening({ loader: async () => ({ opening, frameHost }) });
        // Sign out while contentState held folder F.
        announceMod.forgetShellNotices();
        stateMod.me.value = null;
        atomsStore.resetAtomsStore();
        openGate.resolve(new Response(JSON.stringify({ error: "gone" }), { status: 404 }));
        await openPromise.catch(() => {});
      } finally {
        globalThis.fetch = origFetch;
      }

      expect(atomsStore.contentState.value).toEqual({ kind: "idle" });
    } finally {
      restoreGlobals();
    }
  });

  test("SC3: opening.ts direct load hands over immediately so showNonFileOpening closes a drawn embedded frame", async () => {
    const restoreGlobals = installShellGlobals();
    try {
      const opening = (await import(OPENING_MOD)) as unknown as Bundle["opening"] & {
        openIn: (app: unknown, atom: unknown, consent?: string, mode?: "read" | "edit") => Promise<unknown>;
      };
      const frameHost = (await import(FRAME_HOST_MOD)) as unknown as Bundle["frameHost"];
      const stateFull = (await import(STATE_MOD)) as { opened: SignalLike<unknown> };
      const folderF = { id: "folder-close", name: "Folder", type: "atom.folder" };
      const fileA = { id: "file-drawn", name: "Note.txt", type: "atom.file.text" };
      const app1 = { id: "app-close", scope: "@test", name: "reader", version: "1.0.0", grants: [] };
      const panes: PaneLike[] = [];

      // Reset bridge cold, register hooks on bridge, then hand over via attachLoadedOpening (as opening.ts module eval does).
      openingLoad.resetOpeningLoadForTest();
      stateMod.me.value = { id: "user-1", name: "Ada" };
      openingLoad.registerOpeningStoreHooks({
        onPane: (p: PaneLike) => panes.push(p),
        onOpened: () => {},
        onEditFrameEnded: () => {},
        onFallbackOpen: () => {},
        onClearStepApp: () => {},
        onReopenFailed: () => {},
        onReopenNotice: () => {},
      } as never);
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(fileA.id);
      openingLoad.attachLoadedOpening({ opening, frameHost });

      // Draw an embedded frame on the live owner.
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown) => {
        const url = String(input);
        if (url.includes("/open")) {
          return new Response(
            JSON.stringify({ frame: "/f/sec-1", token: "tok", can_edit: false, builtin: true, draft: null }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      try {
        await opening.requestExplicitOpening(fileA, "read", app1);
        expect(stateFull.opened.value).not.toBeNull();
        openingLoad.showNonFileOpening(folderF, "folder");
      } finally {
        globalThis.fetch = origFetch;
      }

      expect(stateFull.opened.value).toBeNull();
      expect(panes.at(-1)).toEqual({ kind: "folder", atomId: folderF.id });
    } finally {
      restoreGlobals();
    }
  });

  test("cold hasPendingEditFocus and adoptPendingEditOrigin preserve edit focus origin until loaded or cancelled", async () => {
    const stateFull = (await import(STATE_MOD)) as {
      hasPendingEditFocus: () => boolean;
      adoptPendingEditOrigin: (el: unknown) => void;
    };
    const seenOrigins: unknown[] = [];
    const { bundle } = makeFakeBundle();
    bundle.frameHost.requestFocusEditFrame = (_id, origin) => seenOrigins.push(origin);

    expect(stateFull.hasPendingEditFocus()).toBe(false);
    openingLoad.requestFocusEditFrame("atom-edit", "initial-el");
    expect(stateFull.hasPendingEditFocus()).toBe(true);

    const adoptedEl = { tag: "title-heading" };
    stateFull.adoptPendingEditOrigin(adoptedEl);
    await openingLoad.loadOpening({ loader: async () => bundle });
    expect(seenOrigins).toEqual([adoptedEl]);

    // Cancel clears cold pending edit focus.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    openingLoad.requestFocusEditFrame("atom-edit-2");
    expect(stateFull.hasPendingEditFocus()).toBe(true);
    openingLoad.cancelOpenings();
    expect(stateFull.hasPendingEditFocus()).toBe(false);

    // Sign-out clears cold pending edit focus.
    openingLoad.requestFocusEditFrame("atom-edit-3");
    expect(stateFull.hasPendingEditFocus()).toBe(true);
    announceMod.forgetShellNotices();
    stateMod.me.value = null;
    expect(stateFull.hasPendingEditFocus()).toBe(false);
  });

  test("cold openIn preserves standing walk/explicit order, fails pane on chunk failure, and survives automatic walk", async () => {
    const atomA = { id: "atom-a", name: "A.txt", type: "atom.file.text" };
    const app1 = { id: "app-1", scope: "@test", name: "reader", version: "1.0.0", grants: [] };

    // 1. held -> walk A, open-in A, release -> order is walk, open-in.
    const gate1 = deferred<Bundle>();
    const { bundle: b1, calls: c1 } = makeFakeBundle();
    b1.opening.openIn = async () => {
      c1.push("open-in");
      return { kind: "opened", frame: "f-1" };
    };
    void openingLoad.loadOpening({ silent: true, loader: () => gate1.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    openingLoad.requestWalkOpening(atomA, true);
    const open1 = openingLoad.openIn(app1, atomA);
    gate1.resolve(b1);
    expect(await open1).toEqual({ kind: "opened", frame: "f-1" });
    expect(c1.indexOf("walk")).toBeGreaterThan(-1);
    expect(c1.indexOf("open-in")).toBeGreaterThan(c1.indexOf("walk"));

    // 2. held -> walk A (>100 ms waiting), open-in A, chunk failure -> pane becomes failed, not waiting.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const panes2: PaneLike[] = [];
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes2.push(p) });
    const gate2 = deferred<Bundle>();
    openingLoad.setOpeningLoaderForTest(() => Promise.reject(new TypeError("offline")));
    const silent2 = openingLoad.loadOpening({ silent: true, loader: () => gate2.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    openingLoad.requestWalkOpening(atomA, true);
    // timer-wait: wait past the 100 ms guard for the cold waiting pane timer to fire
    await new Promise(r => setTimeout(r, 130));
    expect(panes2.at(-1)).toEqual({ kind: "waiting", atomId: atomA.id });
    const open2 = openingLoad.openIn(app1, atomA);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch;
    try {
      gate2.reject(new TypeError("offline"));
      await silent2;
      expect(await open2).toEqual({ kind: "failed", message: "Something didn’t load. Try again." });
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
    }
    expect(panes2.at(-1)).toEqual({ kind: "failed", atomId: atomA.id, message: "Something didn’t load. Try again." });

    // 3. held -> open-in A, automatic walk A, release -> open-in A survives and replays before walk.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const gate3 = deferred<Bundle>();
    const { bundle: b3, calls: c3 } = makeFakeBundle();
    b3.opening.openIn = async () => {
      c3.push("open-in");
      return { kind: "opened", frame: "f-3" };
    };
    void openingLoad.loadOpening({ silent: true, loader: () => gate3.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    const open3 = openingLoad.openIn(app1, atomA);
    openingLoad.requestWalkOpening(atomA, true);
    gate3.resolve(b3);
    expect(await open3).toEqual({ kind: "opened", frame: "f-3" });
    expect(c3.indexOf("open-in")).toBeGreaterThan(-1);
    expect(c3.indexOf("walk")).toBeGreaterThan(c3.indexOf("open-in"));
  });

  test("cold requestFocusEditFrame captures document.activeElement at press time, not chunk arrival", async () => {
    const pressEl = { tag: "new-note-btn" };
    const otherEl = { tag: "hide-sidebar-btn" };
    const restoreGlobals = installShellGlobals();
    try {
      const fakeDoc = (globalThis as unknown as { document: { activeElement: unknown } }).document;
      fakeDoc.activeElement = pressEl;
      const seen: unknown[] = [];
      const { bundle } = makeFakeBundle();
      bundle.frameHost.requestFocusEditFrame = (_id, origin) => seen.push(origin);

      openingLoad.requestFocusEditFrame("atom-edit-press");
      // Focus moves elsewhere before the chunk resolves.
      fakeDoc.activeElement = otherEl;
      await openingLoad.loadOpening({ loader: async () => bundle });
      expect(seen).toEqual([pressEl]);
    } finally {
      restoreGlobals();
    }
  });

  test("cold walk and explicit forward elapsed waitedMs when the chunk arrives", async () => {
    const atomA = { id: "atom-a", name: "Note.md", type: "atom.file.markdown" };
    const origNow = Date.now;
    let fakeNow = 1_000;
    Date.now = () => fakeNow;
    try {
      // Cold walk held 60 ms forwards waitedMs === 60.
      const seenWalk: Array<number | undefined> = [];
      const gateW = deferred<Bundle>();
      const { bundle: bW } = makeFakeBundle();
      bW.opening.requestWalkOpening = (_a, _imm, _keep, waitedMs) => seenWalk.push(waitedMs);
      void openingLoad.loadOpening({ silent: true, loader: () => gateW.promise });
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, true);
      fakeNow = 1_060;
      gateW.resolve(bW);
      await new Promise(r => setTimeout(r, 15));
      expect(seenWalk).toEqual([60]);

      // Cold explicit held 75 ms forwards waitedMs === 75.
      openingLoad.resetOpeningLoadForTest();
      stateMod.me.value = { id: "user-1", name: "Ada" };
      const seenExp: Array<number | undefined> = [];
      const gateE = deferred<Bundle>();
      const { bundle: bE } = makeFakeBundle();
      bE.opening.requestExplicitOpening = async (_a, _m, _app, _c, _caret, waitedMs) => {
        seenExp.push(waitedMs);
        return null;
      };
      void openingLoad.loadOpening({ silent: true, loader: () => gateE.promise });
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      fakeNow = 2_000;
      const pExp = openingLoad.requestExplicitOpening(atomA, "edit");
      fakeNow = 2_075;
      gateE.resolve(bE);
      await pExp;
      expect(seenExp).toEqual([75]);
    } finally {
      Date.now = origNow;
    }
  });

  test("non-silent press joining a failing earlier attempt retries once on its own; silent callers never retry", async () => {
    // 1. Prefetch fails after non-silent press joins -> press retries once and succeeds.
    const g1 = deferred<Bundle>();
    const { bundle: b1 } = makeFakeBundle();
    let calls1 = 0;
    const loader1 = () => {
      calls1++;
      return calls1 === 1 ? g1.promise : Promise.resolve(b1);
    };
    const prefetch1 = openingLoad.loadOpening({ silent: true, loader: loader1 });
    const press1 = openingLoad.loadOpening({ loader: loader1, classify: async () => "failed" });
    g1.reject(new TypeError("500"));
    expect("failed" in (await prefetch1)).toBe(true);
    expect("opening" in (await press1)).toBe(true);
    expect(calls1).toBe(2);

    // 2. If the press's own retry attempt also fails, it stops (no loop) and classifies failure.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const g2 = deferred<Bundle>();
    let calls2 = 0;
    const loader2 = () => {
      calls2++;
      return calls2 === 1 ? g2.promise : Promise.reject(new TypeError("still 500"));
    };
    const prefetch2 = openingLoad.loadOpening({ silent: true, loader: loader2 });
    const press2 = openingLoad.loadOpening({ loader: loader2, classify: async () => "failed" });
    g2.reject(new TypeError("500"));
    await prefetch2;
    const res2 = await press2;
    expect("failed" in res2).toBe(true);
    expect(calls2).toBe(2);

    // 3. A second silent caller joining a failing attempt never retries.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const g3 = deferred<Bundle>();
    let calls3 = 0;
    const loader3 = () => {
      calls3++;
      return g3.promise;
    };
    const s1 = openingLoad.loadOpening({ silent: true, loader: loader3 });
    const s2 = openingLoad.loadOpening({ silent: true, loader: loader3 });
    g3.reject(new TypeError("500"));
    expect("failed" in (await s1)).toBe(true);
    expect("failed" in (await s2)).toBe(true);
    expect(calls3).toBe(1);
  });

  test("SC3: a later choice drops queued cold events for other atoms so only the latest choice opens", async () => {
    const a1 = { id: "atom-1", name: "One.txt", type: "atom.file.text" };
    const a2 = { id: "atom-2", name: "Two.txt", type: "atom.file.text" };
    const app1 = { id: "app-1", scope: "@test", name: "reader", version: "1.0.0", grants: [] };
    const gate = deferred<Bundle>();
    const events: string[] = [];
    const { bundle } = makeFakeBundle();
    bundle.opening.requestWalkOpening = a => events.push(`walk:${(a as { id: string }).id}`);
    bundle.opening.openIn = async (_app, a) => {
      events.push(`open-in:${(a as { id: string }).id}`);
      return { kind: "opened", frame: "f-2" };
    };
    void openingLoad.loadOpening({ silent: true, loader: () => gate.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(a1.id);
    openingLoad.requestWalkOpening(a1, true);
    const openA2 = openingLoad.openIn(app1, a2);
    // Choosing a1 again drops the queued open-in for a2.
    openingLoad.chooseOpeningAtom(a1.id);
    openingLoad.requestWalkOpening(a1, true);
    expect(await openA2).toEqual({ kind: "replaced" });
    gate.resolve(bundle);
    await new Promise(r => setTimeout(r, 15));
    expect(events).toEqual(["walk:atom-1"]);
  });

  test("SC3: cold openIn and requestExplicitOpening return immediately when nobody is signed in", async () => {
    const atomA = { id: "atom-anon", name: "Anon.txt", type: "atom.file.text" };
    const app1 = { id: "app-1", scope: "@test", name: "reader", version: "1.0.0", grants: [] };
    stateMod.me.value = null;
    expect(await openingLoad.openIn(app1, atomA)).toEqual({ kind: "replaced" });
    expect(await openingLoad.requestExplicitOpening(atomA, "edit")).toBeNull();
  });

  test("choosing another atom with queued cold events restarts the waiting timer for the chosen atom", async () => {
    const atomA = { id: "atom-a", name: "A.txt", type: "atom.file.text" };
    const atomB = { id: "atom-b", name: "B.txt", type: "atom.file.text" };
    const app1 = { id: "app-1", scope: "@test", name: "reader", version: "1.0.0", grants: [] };

    // Case 1: "Loading…" shows for A, open-in for B is queued, then user chooses B -> wait clears and restarts for B.
    const panes1: PaneLike[] = [];
    const events1: string[] = [];
    const gate1 = deferred<Bundle>();
    const { bundle: b1 } = makeFakeBundle();
    b1.opening.requestWalkOpening = a => events1.push(`walk:${(a as { id: string }).id}`);
    b1.opening.openIn = async (_app, a) => {
      events1.push(`open-in:${(a as { id: string }).id}`);
      return { kind: "opened", frame: "f-b" };
    };
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes1.push(p) });
    void openingLoad.loadOpening({ silent: true, loader: () => gate1.promise });
    openingLoad.setOpeningView(true);
    openingLoad.chooseOpeningAtom(atomA.id);
    openingLoad.requestWalkOpening(atomA, true);
    // timer-wait: wait past the 100 ms guard for the cold waiting pane timer to fire
    await new Promise(r => setTimeout(r, 130));
    expect(panes1.at(-1)).toEqual({ kind: "waiting", atomId: atomA.id });

    const openB = openingLoad.openIn(app1, atomB);
    openingLoad.chooseOpeningAtom(atomB.id);
    expect(panes1.at(-1)).toEqual({ kind: "idle" });
    // timer-wait: wait past the 100 ms guard for the restarted cold waiting pane timer
    await new Promise(r => setTimeout(r, 130));
    expect(panes1.at(-1)).toEqual({ kind: "waiting", atomId: atomB.id });

    gate1.resolve(b1);
    expect(await openB).toEqual({ kind: "opened", frame: "f-b" });
    expect(events1).toEqual(["open-in:atom-b"]);

    // Case 2: openIn on empty queue followed by walk for the same atom starts the waiting timer for that atom.
    openingLoad.resetOpeningLoadForTest();
    stateMod.me.value = { id: "user-1", name: "Ada" };
    const panes2: PaneLike[] = [];
    const gate2 = deferred<Bundle>();
    const { bundle: b2 } = makeFakeBundle();
    b2.opening.openIn = async () => ({ kind: "opened", frame: "f-b2" });
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes2.push(p) });
    void openingLoad.loadOpening({ silent: true, loader: () => gate2.promise });
    const openB2 = openingLoad.openIn(app1, atomB);
    openingLoad.chooseOpeningAtom(atomB.id);
    openingLoad.requestWalkOpening(atomB, true);
    // timer-wait: wait past the 100 ms guard for the cold waiting pane timer on walk after openIn
    await new Promise(r => setTimeout(r, 130));
    expect(panes2.at(-1)).toEqual({ kind: "waiting", atomId: atomB.id });

    gate2.resolve(b2);
    expect(await openB2).toEqual({ kind: "opened", frame: "f-b2" });
  });

  test("person press joining a walk whose import already failed switches to waiting and retries once on failed classify", async () => {
    const atomA = { id: "atom-a", name: "A.txt", type: "atom.file.text" };
    const panes: PaneLike[] = [];
    const walked: string[] = [];
    const { bundle } = makeFakeBundle();
    bundle.opening.requestWalkOpening = a => walked.push((a as { id: string }).id);
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes.push(p) });

    const sb = (await import(STALE_BUILD_MOD)) as {
      registerStaleBuildHooks: (h: { isSignedIn?: () => boolean; currentUserId?: () => string | null; onSignedOut?: () => void }) => void;
    };
    sb.registerStaleBuildHooks({ isSignedIn: () => stateMod.me.value !== null, currentUserId: () => stateMod.me.value?.id ?? null });

    let calls = 0;
    const classifyGate = deferred<Response>();
    let classifyHits = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      if (String(input).includes("/api/v1/me")) {
        classifyHits++;
        if (classifyHits === 2) return classifyGate.promise;
        return new Response(JSON.stringify({ user: { id: "user-1" } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;

    try {
      // Attempt 1 fails immediately and leaves coldPane showing "failed".
      openingLoad.setOpeningLoaderForTest(() => {
        calls++;
        if (calls <= 2) return Promise.reject(new Error("500"));
        return Promise.resolve(bundle);
      });
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, true);
      await new Promise(r => setTimeout(r, 25));
      expect(calls).toBe(1);
      expect(panes.at(-1)?.kind).toBe("failed");

      // Attempt 2 (automatic walk, immediate=false) fails import() and holds in classifyChunkFailure().
      openingLoad.requestWalkOpening(atomA, false);
      await new Promise(r => setTimeout(r, 25));
      expect(calls).toBe(2);
      expect(classifyHits).toBe(2);

      // Person presses Try again (immediate=true) while attempt 2 is classifying -> shows waiting immediately.
      openingLoad.requestWalkOpening(atomA, true);
      expect(panes.at(-1)).toEqual({ kind: "waiting", atomId: atomA.id });

      // Classify resolves "failed" -> ONE new attempt runs and opens A cleanly.
      classifyGate.resolve(new Response(JSON.stringify({ user: { id: "user-1" } }), { status: 200, headers: { "content-type": "application/json" } }));
      await new Promise(r => setTimeout(r, 30));
      expect(calls).toBe(3);
      expect(walked).toEqual([atomA.id]);
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
      sb.registerStaleBuildHooks({ isSignedIn: () => false, currentUserId: () => null });
    }
  });

  test("person press joining a walk whose import fails after the press retries once and stops after 2 calls", async () => {
    const atomA = { id: "atom-a", name: "A.txt", type: "atom.file.text" };
    const panes: PaneLike[] = [];
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes.push(p) });

    let calls = 0;
    const gate1 = deferred<Bundle>();
    openingLoad.setOpeningLoaderForTest(() => {
      calls++;
      if (calls === 1) return gate1.promise;
      return Promise.reject(new Error("still 500"));
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;

    try {
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, false);
      expect(calls).toBe(1);

      // Person press joins before gate1 fails.
      openingLoad.requestWalkOpening(atomA, true);
      gate1.reject(new Error("500"));
      await new Promise(r => setTimeout(r, 40));

      // Exactly ONE retry (2 calls total, no loop), then settles to failed.
      expect(calls).toBe(2);
      expect(panes.at(-1)?.kind).toBe("failed");
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
    }
  });

  test("non-press walk joining a failing walk starts zero extra attempt", async () => {
    const atomA = { id: "atom-a", name: "A.txt", type: "atom.file.text" };
    const panes: PaneLike[] = [];
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes.push(p) });

    let calls = 0;
    const gate1 = deferred<Bundle>();
    openingLoad.setOpeningLoaderForTest(() => {
      calls++;
      return gate1.promise;
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;

    try {
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, false);
      openingLoad.requestWalkOpening(atomA, false);
      gate1.reject(new Error("500"));
      await new Promise(r => setTimeout(r, 30));
      expect(calls).toBe(1);
      expect(panes.at(-1)?.kind).toBe("failed");
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
    }
  });

  test("signed_out and updated classifications keep their own outcome with zero extra attempt even when a press joined", async () => {
    const atomA = { id: "atom-a", name: "A.txt", type: "atom.file.text" };
    const sb = (await import(STALE_BUILD_MOD)) as {
      registerStaleBuildHooks: (h: { isSignedIn?: () => boolean; currentUserId?: () => string | null; onSignedOut?: () => void }) => void;
    };
    let signedOutCalled = 0;
    sb.registerStaleBuildHooks({
      isSignedIn: () => stateMod.me.value !== null,
      currentUserId: () => stateMod.me.value?.id ?? null,
      onSignedOut: () => { signedOutCalled++; },
    });

    // Case 1: signed_out (401 from /api/v1/me)
    let calls = 0;
    const gate = deferred<Bundle>();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "auth" }), { status: 401, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    openingLoad.setOpeningLoaderForTest(() => {
      calls++;
      return gate.promise;
    });
    try {
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, false);
      openingLoad.requestWalkOpening(atomA, true);
      gate.reject(new Error("401"));
      await new Promise(r => setTimeout(r, 30));
      expect(calls).toBe(1);
      expect(signedOutCalled).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
      sb.registerStaleBuildHooks({ isSignedIn: () => false, currentUserId: () => null, onSignedOut: undefined });
    }

    // Case 2: updated build (fresh / has a different entry script than bootEntryAssets)
    const proc = Bun.spawnSync(
      [
        "bun",
        "-e",
        `
          import { installShellGlobals } from "./src/server/testing/shell-globals";
          const el = (ref) => ({ getAttribute: (k) => (k === "src" ? ref : null) });
          installShellGlobals({
            document: {
              visibilityState: "visible",
              activeElement: null,
              querySelectorAll: () => [el("/entry-old.js")],
            },
            window: { addEventListener() {}, removeEventListener() {} },
          });
          globalThis.DOMParser = class {
            parseFromString() {
              return { querySelectorAll: () => [el("/entry-new.js")] };
            }
          };
          globalThis.fetch = async () => new Response('<script src="/entry-new.js"></script>', { status: 200, headers: { "content-type": "text/html" } });
          const state = await import("./src/shell/state");
          const sb = await import("./src/shell/stale-build");
          const ol = await import("./src/shell/opening-load");
          state.me.value = { id: "user-1", name: "Ada" };
          let calls = 0;
          let rej;
          ol.setOpeningLoaderForTest(() => { calls++; return new Promise((_, r) => { rej = r; }); });
          ol.setOpeningView(true);
          ol.chooseOpeningAtom("atom-a");
          ol.requestWalkOpening({ id: "atom-a", name: "A.txt", type: "atom.file.text" }, false);
          ol.requestWalkOpening({ id: "atom-a", name: "A.txt", type: "atom.file.text" }, true);
          rej(new Error("404"));
          await new Promise(r => setTimeout(r, 30));
          console.log(JSON.stringify({ calls, updated: sb.updateReloadNeeded.value }));
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual({ calls: 1, updated: true });
  });

  test("press joining a silent prefetch plus a second press before prefetch rejects retries once, never twice", async () => {
    const atomA = { id: "atom-a", name: "A.txt", type: "atom.file.text" };
    const panes: PaneLike[] = [];
    openingLoad.registerOpeningStoreHooks({ onPane: p => panes.push(p) });

    const prefetchGate = deferred<Bundle>();
    let calls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    openingLoad.setOpeningLoaderForTest(() => {
      calls++;
      if (calls === 1) return prefetchGate.promise;
      return Promise.reject(new Error("500"));
    });
    try {
      const prefetch = openingLoad.loadOpening({ silent: true });
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, true);
      openingLoad.requestWalkOpening(atomA, true);
      prefetchGate.reject(new Error("500"));
      await prefetch;
      await new Promise(r => setTimeout(r, 40));
      expect(calls).toBe(2);
      expect(panes.at(-1)?.kind).toBe("failed");
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
    }
  });

  test("pressing B or openIn(B) while A is classifying loads B cleanly and A never paints over B; same-atom explicit/openIn retries once", async () => {
    const atomA = { id: "atom-a", name: "A.txt", type: "atom.file.text" };
    const atomB = { id: "atom-b", name: "B.txt", type: "atom.file.text" };
    const app1 = { id: "app-1", scope: "@test", name: "reader", version: "1.0.0", grants: [] };
    const sb = (await import(STALE_BUILD_MOD)) as {
      registerStaleBuildHooks: (h: { isSignedIn?: () => boolean; currentUserId?: () => string | null }) => void;
    };
    sb.registerStaleBuildHooks({ isSignedIn: () => stateMod.me.value !== null, currentUserId: () => stateMod.me.value?.id ?? null });

    const origFetch = globalThis.fetch;
    try {
      // Case 1: walk B while A is held in classify -> B loads, late A failure never paints over B.
      const panes1: PaneLike[] = [];
      const walked1: string[] = [];
      const { bundle: b1 } = makeFakeBundle();
      b1.opening.requestWalkOpening = a => walked1.push((a as { id: string }).id);
      openingLoad.registerOpeningStoreHooks({ onPane: p => panes1.push(p) });
      const classifyA = deferred<Response>();
      let calls1 = 0;
      globalThis.fetch = (async (input: unknown) => {
        if (String(input).includes("/api/v1/me")) return classifyA.promise;
        return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      }) as unknown as typeof fetch;
      openingLoad.setOpeningLoaderForTest(() => {
        calls1++;
        if (calls1 === 1) return Promise.reject(new Error("500"));
        return Promise.resolve(b1);
      });
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, false);
      await new Promise(r => setTimeout(r, 20));
      openingLoad.chooseOpeningAtom(atomB.id);
      openingLoad.requestWalkOpening(atomB, true);
      await new Promise(r => setTimeout(r, 20));
      expect(walked1).toEqual([atomB.id]);
      classifyA.resolve(new Response(JSON.stringify({ user: { id: "user-1" } }), { status: 200, headers: { "content-type": "application/json" } }));
      await new Promise(r => setTimeout(r, 20));
      expect(panes1.some(p => p.kind === "failed" && p.atomId === atomA.id)).toBe(false);

      // Case 2: openIn(B) while A is held in classify -> B loads cleanly, late A failure ignored.
      openingLoad.resetOpeningLoadForTest();
      stateMod.me.value = { id: "user-1", name: "Ada" };
      const panes2: PaneLike[] = [];
      const { bundle: b2 } = makeFakeBundle();
      b2.opening.openIn = async (_app, a) => ({ kind: "opened", frame: `f-${(a as { id: string }).id}` });
      openingLoad.registerOpeningStoreHooks({ onPane: p => panes2.push(p) });
      const classifyA2 = deferred<Response>();
      let calls2 = 0;
      globalThis.fetch = (async (input: unknown) => {
        if (String(input).includes("/api/v1/me")) return classifyA2.promise;
        return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      }) as unknown as typeof fetch;
      openingLoad.setOpeningLoaderForTest(() => {
        calls2++;
        if (calls2 === 1) return Promise.reject(new Error("500"));
        return Promise.resolve(b2);
      });
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, false);
      await new Promise(r => setTimeout(r, 20));
      const resB = await openingLoad.openIn(app1, atomB);
      expect(resB).toEqual({ kind: "opened", frame: "f-atom-b" });
      classifyA2.resolve(new Response(JSON.stringify({ user: { id: "user-1" } }), { status: 200, headers: { "content-type": "application/json" } }));
      await new Promise(r => setTimeout(r, 20));
      expect(panes2.some(p => p.kind === "failed" && p.atomId === atomA.id)).toBe(false);

      // Case 3: same-atom explicit Edit joining a dying walk in classify retries once on "failed".
      openingLoad.resetOpeningLoadForTest();
      stateMod.me.value = { id: "user-1", name: "Ada" };
      const panes3: PaneLike[] = [];
      const { bundle: b3 } = makeFakeBundle();
      b3.opening.requestExplicitOpening = async () => null;
      openingLoad.registerOpeningStoreHooks({ onPane: p => panes3.push(p) });
      const classifyA3 = deferred<Response>();
      let calls3 = 0;
      globalThis.fetch = (async (input: unknown) => {
        if (String(input).includes("/api/v1/me")) return classifyA3.promise;
        return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      }) as unknown as typeof fetch;
      openingLoad.setOpeningLoaderForTest(() => {
        calls3++;
        if (calls3 === 1) return Promise.reject(new Error("500"));
        return Promise.resolve(b3);
      });
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, false);
      await new Promise(r => setTimeout(r, 20));
      const editP = openingLoad.requestExplicitOpening(atomA, "edit");
      classifyA3.resolve(new Response(JSON.stringify({ user: { id: "user-1" } }), { status: 200, headers: { "content-type": "application/json" } }));
      expect(await editP).toBeNull();
      expect(calls3).toBe(2);

      // Case 4: chooseOpeningAtom(B) clears stale failed(A).
      openingLoad.resetOpeningLoadForTest();
      stateMod.me.value = { id: "user-1", name: "Ada" };
      const panes4: PaneLike[] = [];
      openingLoad.registerOpeningStoreHooks({ onPane: p => panes4.push(p) });
      globalThis.fetch = (async () => new Response(JSON.stringify({ user: { id: "user-1" } }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      openingLoad.setOpeningLoaderForTest(() => Promise.reject(new Error("500")));
      openingLoad.setOpeningView(true);
      openingLoad.chooseOpeningAtom(atomA.id);
      openingLoad.requestWalkOpening(atomA, true);
      await new Promise(r => setTimeout(r, 25));
      expect(panes4.at(-1)?.kind).toBe("failed");
      openingLoad.chooseOpeningAtom(atomB.id);
      expect(panes4.at(-1)).toEqual({ kind: "idle" });
    } finally {
      globalThis.fetch = origFetch;
      openingLoad.setOpeningLoaderForTest(null);
      sb.registerStaleBuildHooks({ isSignedIn: () => false, currentUserId: () => null });
    }
  });
});
