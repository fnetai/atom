// GR4, d7: unit tests for shell-side wiki-link map, demand-driven `wiki-links-wanted`,
// `key`+`name` validation, `complete` flag, `failed` vs `quiet_missing`, second `/links` lookup,
// and `frame-host.ts` security gating (zero IDs/paths leaked to the sandboxed frame).

import { describe, expect, test } from "bun:test";
import { installShellGlobals } from "./testing/shell-globals";

interface Answer<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  retryAfter?: string | null;
  aborted?: boolean;
}

interface FrameWikiLinkTarget {
  key: string;
  id: string;
  name: string;
  path: string[];
}

interface FrameWikiLinksSnapshot {
  resolved: string[];
  supersedesResolved: string[];
  complete: boolean;
}

type ParentIdResult =
  | { kind: "aborted" }
  | { kind: "failed" }
  | { kind: "ok"; parentId: string | null };

type WikiLinkPressOutcome =
  | { kind: "open"; target: FrameWikiLinkTarget }
  | { kind: "catching_up"; atomId: string; key: string }
  | { kind: "incomplete"; atomId: string; key: string }
  | { kind: "quiet_missing"; atomId: string; key: string }
  | { kind: "failed"; atomId: string; key: string }
  | { kind: "offer_create"; atomId: string; parentId: string; key: string; name: string }
  | { kind: "ignored" };

interface WikiLinksModule {
  WIKI_LINK_KEY_MAX_BYTES: number;
  WIKI_LINKS_WANTED_CAP: number;
  validateWikiLinkKey(raw: unknown): string | null;
  validateWikiLinkName(raw: unknown, key: string): string | null;
  isPathLinkKey(key: string): boolean;
  extractLinkTargets(rawLinks: unknown): Map<string, FrameWikiLinkTarget>;
  createFrameWikiLinksController(overrides?: {
    fetchLinks?: (
      atomId: string,
      signal: AbortSignal,
    ) => Promise<Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>>;
    fetchParentId?: (atomId: string, signal: AbortSignal) => Promise<ParentIdResult>;
    canCreate?: (parentId: string) => Promise<boolean>;
    onOpen?: (target: FrameWikiLinkTarget) => void;
    onOutcome?: (outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void;
  }): {
    start(binding: {
      frame: string;
      atomId: string;
      parentId?: string | null;
      postState: (state: FrameWikiLinksSnapshot) => void;
    }): void;
    markDelivered(frame: string): void;
    clear(frame?: string): void;
    handleWanted(frame: string): Promise<void>;
    handlePress(frame: string, rawKey: unknown, rawName: unknown): Promise<WikiLinkPressOutcome>;
    handleSupersedesPress(frame: string, rawKey: unknown): boolean;
    setOutcomeListener(fn: ((outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void) | null): void;
  };
  onWikiLinkOutcome(fn: ((outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void) | null): void;
}

async function loadWikiLinks(): Promise<WikiLinksModule> {
  const modPath = "../shell/frame-wiki-links";
  return (await import(modPath)) as WikiLinksModule;
}

async function loadFrameHost(): Promise<{
  mountOpened(open: Record<string, unknown>, box: unknown): void;
  teardownFramesSync(): void;
}> {
  const modPath = "../shell/frame-host";
  return (await import(modPath)) as {
    mountOpened(open: Record<string, unknown>, box: unknown): void;
    teardownFramesSync(): void;
  };
}

function okLinks(
  links: unknown[],
  opts?: { catching_up?: boolean; more?: boolean },
): Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }> {
  return {
    ok: true,
    status: 200,
    data: {
      links,
      ...(opts?.catching_up ? { catching_up: true } : {}),
      ...(opts?.more ? { more: true } : {}),
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(pred: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error("waitUntil timed out");
    await new Promise<void>(r => setTimeout(r, 10));
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>(r => queueMicrotask(r));
}

describe("frame-wiki-links helpers (d7)", () => {
  test("validateWikiLinkKey accepts canonical folded keys and rejects unfolded, control, surrogate, or overlong keys", async () => {
    const { validateWikiLinkKey, WIKI_LINK_KEY_MAX_BYTES } = await loadWikiLinks();
    expect(validateWikiLinkKey("plan")).toBe("plan");
    expect(validateWikiLinkKey("istanbul")).toBe("istanbul");
    expect(validateWikiLinkKey("sub/plan")).toBe("sub/plan");
    expect(validateWikiLinkKey(".")).toBe(".");
    expect(validateWikiLinkKey("..")).toBe("..");
    expect(validateWikiLinkKey("b".repeat(WIKI_LINK_KEY_MAX_BYTES))).toBe("b".repeat(WIKI_LINK_KEY_MAX_BYTES));

    expect(validateWikiLinkKey(null)).toBeNull();
    expect(validateWikiLinkKey(123)).toBeNull();
    expect(validateWikiLinkKey("")).toBeNull();
    expect(validateWikiLinkKey("Plan")).toBeNull();
    expect(validateWikiLinkKey("İstanbul")).toBeNull();
    expect(validateWikiLinkKey("a".repeat(WIKI_LINK_KEY_MAX_BYTES + 1))).toBeNull();
    expect(validateWikiLinkKey("é".repeat(128))).toBeNull();
    expect(validateWikiLinkKey("bad\uD800pair")).toBeNull();
    expect(validateWikiLinkKey("a\x00b")).toBeNull();
    expect(validateWikiLinkKey("a\nb")).toBeNull();
  });

  test("validateWikiLinkName preserves spelling for Budget and İstanbul and rejects mismatched or invalid names", async () => {
    const { validateWikiLinkName } = await loadWikiLinks();
    expect(validateWikiLinkName("Budget", "budget")).toBe("Budget");
    expect(validateWikiLinkName("İstanbul", "istanbul")).toBe("İstanbul");
    expect(validateWikiLinkName("Sub/Plan", "sub/plan")).toBe("Sub/Plan");

    expect(validateWikiLinkName("Other", "budget")).toBeNull();
    expect(validateWikiLinkName(" Budget", "budget")).toBeNull();
    expect(validateWikiLinkName("", "budget")).toBeNull();
    expect(validateWikiLinkName(undefined, "budget")).toBeNull();
    expect(validateWikiLinkName("a\nb", "a\nb")).toBeNull();
  });

  test("isPathLinkKey detects slashes and dot segments", async () => {
    const { isPathLinkKey } = await loadWikiLinks();
    expect(isPathLinkKey("plan")).toBe(false);
    expect(isPathLinkKey("sub/plan")).toBe(true);
    expect(isPathLinkKey("./plan")).toBe(true);
    expect(isPathLinkKey("../plan")).toBe(true);
    expect(isPathLinkKey(".")).toBe(true);
    expect(isPathLinkKey("..")).toBe(true);
  });

  test("extractLinkTargets keeps only valid kind==='link' entries and deduplicates by key", async () => {
    const { extractLinkTargets } = await loadWikiLinks();
    const map = extractLinkTargets([
      { key: "plan", id: "id-plan", name: "Plan.md", path: ["root", "id-plan"], kind: "link" },
      { key: "plan", id: "id-dup", name: "Dup.md", path: [], kind: "link" },
      { key: "note", id: "id-ref", name: "Note.md", path: [], kind: "ref" },
      { key: "trig", id: "id-trig", name: "Trig", path: [], kind: "trigger" },
      { key: "Unfolded", id: "id-bad", name: "Bad.md", path: [], kind: "link" },
      { key: "noid", name: "NoId.md", path: [], kind: "link" },
    ]);
    expect([...map.keys()]).toEqual(["plan"]);
    expect(map.get("plan")).toEqual({ key: "plan", id: "id-plan", name: "Plan.md", path: ["root", "id-plan"] });
  });

  test("handleSupersedesPress opens strictly by server-resolved map key and ignores unknown/unfolded keys", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    const opened: string[] = [];
    const sent: FrameWikiLinksSnapshot[] = [];
    const ctrl = createFrameWikiLinksController({
      fetchLinks: async () =>
        okLinks([
          { key: "old plan", id: "sup-1", name: "Old plan.md", path: ["dir"], kind: "supersedes" },
          { key: "other", id: "lnk-1", name: "Other.md", path: ["dir"], kind: "link" },
        ]),
      onOpen: t => opened.push(t.id),
    });
    ctrl.start({ frame: "/f/sup", atomId: "a1", parentId: "dir", postState: s => sent.push(s) });
    ctrl.markDelivered("/f/sup");
    await ctrl.handleWanted("/f/sup");
    expect(sent.at(-1)).toEqual({ resolved: ["other"], supersedesResolved: ["old plan"], complete: true });
    expect(ctrl.handleSupersedesPress("/f/sup", "Old plan")).toBe(false);
    expect(ctrl.handleSupersedesPress("/f/sup", "other")).toBe(false);
    expect(ctrl.handleSupersedesPress("/f/sup", "old plan")).toBe(true);
    expect(opened).toEqual(["sup-1"]);
  });
});

describe("createFrameWikiLinksController (d7)", () => {
  test("does not fetch /links until handleWanted, then sends only { resolved, complete }", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    let calls = 0;
    let mode: "complete" | "catching_up" | "more" | "failed" = "complete";
    const sent: FrameWikiLinksSnapshot[] = [];
    const ctrl = createFrameWikiLinksController({
      fetchLinks: async () => {
        calls++;
        if (mode === "catching_up") {
          return okLinks([{ key: "plan", id: "id-1", name: "Plan.md", path: [], kind: "link" }], { catching_up: true });
        }
        if (mode === "more") {
          return okLinks([{ key: "plan", id: "id-1", name: "Plan.md", path: [], kind: "link" }], { more: true });
        }
        if (mode === "failed") {
          return { ok: false, status: 503, data: null };
        }
        return okLinks([
          { key: "plan", id: "secret-id-1", name: "Plan.md", path: ["p1"], kind: "link" },
          { key: "refnote", id: "secret-id-2", name: "Ref.md", path: ["p2"], kind: "ref" },
        ]);
      },
    });
    ctrl.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postState: s => sent.push(s) });
    ctrl.markDelivered("/f/1");
    await flushMicrotasks();
    expect(calls).toBe(0);
    expect(sent).toEqual([]);

    await ctrl.handleWanted("/f/1");
    expect(sent.at(-1)).toEqual({ resolved: ["plan"], supersedesResolved: [], complete: true });

    mode = "catching_up";
    await ctrl.handleWanted("/f/1");
    expect(sent.at(-1)).toEqual({ resolved: ["plan"], supersedesResolved: [], complete: false });

    mode = "more";
    await ctrl.handleWanted("/f/1");
    expect(sent.at(-1)).toEqual({ resolved: ["plan"], supersedesResolved: [], complete: false });

    // Failure keeps last known resolved keys and marks complete: false.
    mode = "failed";
    await ctrl.handleWanted("/f/1");
    expect(sent.at(-1)).toEqual({ resolved: ["plan"], supersedesResolved: [], complete: false });
  });

  test("ignores stale /links answers after clear or frame switch", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    const d = deferred<Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>>();
    const sent: FrameWikiLinksSnapshot[] = [];
    const ctrl = createFrameWikiLinksController({ fetchLinks: () => d.promise });
    ctrl.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postState: s => sent.push(s) });
    ctrl.markDelivered("/f/1");
    const pending = ctrl.handleWanted("/f/1");
    ctrl.clear("/f/1");
    d.resolve(okLinks([{ key: "plan", id: "id-1", name: "Plan.md", path: [], kind: "link" }]));
    await pending;
    expect(sent).toEqual([]);
  });

  test("preserves spelling on offer_create (Budget, İstanbul) and ignores mismatched name/key", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    const ctrl = createFrameWikiLinksController({
      fetchLinks: async () => okLinks([]),
      canCreate: async () => true,
    });
    ctrl.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postState: () => {} });
    ctrl.markDelivered("/f/1");

    expect(await ctrl.handlePress("/f/1", "budget", "Other")).toEqual({ kind: "ignored" });
    expect(await ctrl.handlePress("/f/1", "budget", "Budget")).toEqual({
      kind: "offer_create",
      atomId: "a1",
      parentId: "dir1",
      key: "budget",
      name: "Budget",
    });
    expect(await ctrl.handlePress("/f/1", "istanbul", "İstanbul")).toEqual({
      kind: "offer_create",
      atomId: "a1",
      parentId: "dir1",
      key: "istanbul",
      name: "İstanbul",
    });
    // 255-byte name without `.md` exceeds 255 bytes once `.md` is appended -> quiet_missing (never invalid create).
    const longKey = "a".repeat(254);
    expect(await ctrl.handlePress("/f/1", longKey, longKey)).toEqual({
      kind: "quiet_missing",
      atomId: "a1",
      key: longKey,
    });
  });

  test("resolved press opens immediately without a second /links request", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    let calls = 0;
    const opened: FrameWikiLinkTarget[] = [];
    const ctrl = createFrameWikiLinksController({
      fetchLinks: async () => {
        calls++;
        return okLinks([{ key: "plan", id: "id-plan", name: "Plan.md", path: ["root"], kind: "link" }]);
      },
      onOpen: target => opened.push(target),
    });
    ctrl.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postState: () => {} });
    ctrl.markDelivered("/f/1");
    await ctrl.handleWanted("/f/1");
    expect(calls).toBe(1);

    const outcome = await ctrl.handlePress("/f/1", "plan", "Plan");
    expect(calls).toBe(1);
    expect(outcome).toEqual({
      kind: "open",
      target: { key: "plan", id: "id-plan", name: "Plan.md", path: ["root"] },
    });
    expect(opened.map(o => o.id)).toEqual(["id-plan"]);
  });

  test("unresolved press distinguishes open, catching_up, incomplete (more), failed (non-200/thrown), and quiet_missing (200 only)", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    let mode: "now_open" | "catching_up" | "more" | "http_503" | "http_403" | "missing" = "now_open";
    let mayCreate = true;
    const opened: string[] = [];
    const sent: FrameWikiLinksSnapshot[] = [];
    const ctrl = createFrameWikiLinksController({
      fetchLinks: async () => {
        if (mode === "now_open") {
          return okLinks([{ key: "budget", id: "id-budget", name: "Budget.md", path: ["dir1"], kind: "link" }]);
        }
        if (mode === "catching_up") return okLinks([], { catching_up: true });
        if (mode === "more") return okLinks([], { more: true });
        if (mode === "http_503") return { ok: false, status: 503, data: null };
        if (mode === "http_403") return { ok: false, status: 403, data: null };
        return okLinks([]);
      },
      fetchParentId: async () => ({ kind: "ok", parentId: "dir-fetched" }),
      canCreate: async () => mayCreate,
      onOpen: target => opened.push(target.id),
    });
    ctrl.start({ frame: "/f/1", atomId: "a1", postState: s => sent.push(s) });
    ctrl.markDelivered("/f/1");

    // Newly resolved on look -> opens and pushes complete snapshot.
    expect(await ctrl.handlePress("/f/1", "budget", "Budget")).toEqual({
      kind: "open",
      target: { key: "budget", id: "id-budget", name: "Budget.md", path: ["dir1"] },
    });
    expect(opened).toEqual(["id-budget"]);
    expect(sent.at(-1)).toEqual({ resolved: ["budget"], supersedesResolved: [], complete: true });

    // catching_up and more -> never offer Create, frame notified complete: false.
    mode = "catching_up";
    expect(await ctrl.handlePress("/f/1", "later", "Later")).toEqual({ kind: "catching_up", atomId: "a1", key: "later" });
    expect(sent.at(-1)?.complete).toBe(false);

    mode = "more";
    expect(await ctrl.handlePress("/f/1", "later2", "Later2")).toEqual({ kind: "incomplete", atomId: "a1", key: "later2" });
    expect(sent.at(-1)?.complete).toBe(false);

    // Non-200 answers (503, 403) -> failed, never quiet_missing.
    mode = "http_503";
    expect(await ctrl.handlePress("/f/1", "errnote", "ErrNote")).toEqual({ kind: "failed", atomId: "a1", key: "errnote" });
    mode = "http_403";
    expect(await ctrl.handlePress("/f/1", "denied", "Denied")).toEqual({ kind: "failed", atomId: "a1", key: "denied" });

    // 200 answers -> quiet_missing for path links or denied atom.create.
    mode = "missing";
    expect(await ctrl.handlePress("/f/1", "sub/plan", "sub/Plan")).toEqual({ kind: "quiet_missing", atomId: "a1", key: "sub/plan" });
    expect(await ctrl.handlePress("/f/1", ".", ".")).toEqual({ kind: "quiet_missing", atomId: "a1", key: "." });

    mayCreate = false;
    expect(await ctrl.handlePress("/f/1", "nocreate", "NoCreate")).toEqual({ kind: "quiet_missing", atomId: "a1", key: "nocreate" });

    // Parent fetch failure or canCreate throwing -> failed, never quiet_missing.
    const ctrlParentFail = createFrameWikiLinksController({
      fetchLinks: async () => okLinks([]),
      fetchParentId: async () => ({ kind: "failed" }),
      canCreate: async () => true,
    });
    ctrlParentFail.start({ frame: "/f/pf", atomId: "a-pf", postState: () => {} });
    ctrlParentFail.markDelivered("/f/pf");
    expect(await ctrlParentFail.handlePress("/f/pf", "plan", "Plan")).toEqual({ kind: "failed", atomId: "a-pf", key: "plan" });

    const ctrlCanThrow = createFrameWikiLinksController({
      fetchLinks: async () => okLinks([]),
      canCreate: async () => {
        throw new Error("boom");
      },
    });
    ctrlCanThrow.start({ frame: "/f/ct", atomId: "a-ct", parentId: "dir1", postState: () => {} });
    ctrlCanThrow.markDelivered("/f/ct");
    expect(await ctrlCanThrow.handlePress("/f/ct", "plan", "Plan")).toEqual({ kind: "failed", atomId: "a-ct", key: "plan" });

    // Missing parent_id on 200 -> quiet_missing.
    const ctrlNoParent = createFrameWikiLinksController({
      fetchLinks: async () => okLinks([]),
      fetchParentId: async () => ({ kind: "ok", parentId: null }),
      canCreate: async () => true,
    });
    ctrlNoParent.start({ frame: "/f/np", atomId: "a-np", postState: () => {} });
    ctrlNoParent.markDelivered("/f/np");
    expect(await ctrlNoParent.handlePress("/f/np", "noparent", "NoParent")).toEqual({
      kind: "quiet_missing",
      atomId: "a-np",
      key: "noparent",
    });
  });

  test("coalesces overlapping wiki-links-wanted into one follow-up fetch and never posts superseded complete: true", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    const first = deferred<Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>>();
    const second = deferred<Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>>();
    let calls = 0;
    const sent: FrameWikiLinksSnapshot[] = [];
    const ctrl = createFrameWikiLinksController({
      fetchLinks: () => {
        calls++;
        return calls === 1 ? first.promise : second.promise;
      },
    });
    ctrl.start({ frame: "/f/coal", atomId: "a1", parentId: "dir1", postState: s => sent.push(s) });
    ctrl.markDelivered("/f/coal");

    const p1 = ctrl.handleWanted("/f/coal");
    await ctrl.handleWanted("/f/coal");
    await ctrl.handleWanted("/f/coal");
    expect(calls).toBe(1);

    // Resolving the superseded first answer must NOT post `complete: true` and triggers one follow-up fetch.
    first.resolve(okLinks([{ key: "plan", id: "id-plan", name: "Plan.md", path: [], kind: "link" }]));
    await flushMicrotasks();
    expect(calls).toBe(2);
    expect(sent).toEqual([]);

    // Follow-up answer posts the fresh complete snapshot.
    second.resolve(
      okLinks([
        { key: "plan", id: "id-plan", name: "Plan.md", path: [], kind: "link" },
        { key: "fresh", id: "id-fresh", name: "Fresh.md", path: [], kind: "link" },
      ]),
    );
    await p1;
    expect(calls).toBe(2);
    expect(sent).toEqual([{ resolved: ["plan", "fresh"], supersedesResolved: [], complete: true }]);

    // Clearing while a follow-up is pending prevents any second fetch.
    const held = deferred<Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>>();
    let calls2 = 0;
    const sent2: FrameWikiLinksSnapshot[] = [];
    const ctrl2 = createFrameWikiLinksController({
      fetchLinks: () => {
        calls2++;
        return held.promise;
      },
    });
    ctrl2.start({ frame: "/f/coal2", atomId: "a2", parentId: "dir1", postState: s => sent2.push(s) });
    ctrl2.markDelivered("/f/coal2");
    const pending2 = ctrl2.handleWanted("/f/coal2");
    await ctrl2.handleWanted("/f/coal2");
    ctrl2.clear("/f/coal2");
    held.resolve(okLinks([{ key: "plan", id: "id-plan", name: "Plan.md", path: [], kind: "link" }]));
    await pending2;
    expect(calls2).toBe(1);
    expect(sent2).toEqual([]);
  });

  test("caps wiki-links-wanted requests per frame opening", async () => {
    const { createFrameWikiLinksController, WIKI_LINKS_WANTED_CAP } = await loadWikiLinks();
    let calls = 0;
    const ctrl = createFrameWikiLinksController({
      fetchLinks: async () => {
        calls++;
        return okLinks([]);
      },
    });
    ctrl.start({ frame: "/f/cap", atomId: "a1", parentId: "dir1", postState: () => {} });
    ctrl.markDelivered("/f/cap");
    for (let i = 0; i < WIKI_LINKS_WANTED_CAP + 5; i++) {
      await ctrl.handleWanted("/f/cap");
    }
    expect(calls).toBe(WIKI_LINKS_WANTED_CAP);
  });

  test("drops overlapping press while recheck is in flight", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    const second = deferred<Answer<{ links?: unknown; catching_up?: unknown; more?: unknown }>>();
    const ctrl = createFrameWikiLinksController({
      fetchLinks: () => second.promise,
      canCreate: async () => true,
    });
    ctrl.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postState: () => {} });
    ctrl.markDelivered("/f/1");

    const p1 = ctrl.handlePress("/f/1", "missing", "Missing");
    const p2 = await ctrl.handlePress("/f/1", "missing", "Missing");
    expect(p2).toEqual({ kind: "ignored" });
    second.resolve(okLinks([]));
    expect(await p1).toEqual({ kind: "offer_create", atomId: "a1", parentId: "dir1", key: "missing", name: "Missing" });
  });
});

describe("frame-host wiki-link wiring & security gating (d7)", () => {
  test("waits for wiki-links-wanted, passes only { resolved, complete }, enforces gates, ignores mismatched name and forged fields", async () => {
    type MsgListener = (ev: { origin: string; source: unknown; data: unknown; ports?: unknown[] }) => void;
    const listeners = new Map<string, MsgListener[]>();
    const postedToFrame: unknown[] = [];
    const makeEl = (tag: string) => {
      const loadListeners: Array<() => void> = [];
      const cw = { postMessage: (msg: unknown) => postedToFrame.push(msg), focus() {} };
      return {
        tagName: tag.toUpperCase(),
        style: {} as Record<string, string>,
        dataset: {} as Record<string, string>,
        className: "",
        title: "",
        src: "",
        inert: false,
        tabIndex: 0,
        isConnected: true,
        offsetWidth: 400,
        contentWindow: cw,
        setAttribute() {},
        removeAttribute() {},
        addEventListener(ev: string, fn: () => void) {
          if (ev === "load") loadListeners.push(fn);
        },
        fireLoad() {
          for (const fn of loadListeners) fn();
        },
        focus() {},
        blur() {},
        remove() {},
        getBoundingClientRect: () => ({ top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }),
      };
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
      querySelectorAll: () => [],
      createElement: (tag: string) => {
        const el = makeEl(tag);
        if (tag === "iframe") createdFrames.push(el);
        return el;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    doc.activeElement = doc.body;

    const fetchedUrls: string[] = [];
    const pushedUrls: string[] = [];
    let linksAttempts = 0;
    const origFetch = globalThis.fetch;
    const origLocation = (globalThis as { location?: unknown }).location;
    const origHistory = (globalThis as { history?: unknown }).history;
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
    (globalThis as { history?: unknown }).history = {
      state: null,
      pushState(_state: unknown, _title: string, url?: string | URL | null) {
        if (url != null) pushedUrls.push(String(url));
      },
      replaceState() {},
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes("/links")) {
        linksAttempts++;
        if (linksAttempts === 1) {
          return new Response(JSON.stringify({ error: "rate.limited", wait: 0.05 }), {
            status: 429,
            headers: { "retry-after": "0.05", "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            links: [
              { key: "plan", id: "secret-plan-id", name: "Plan.md", path: ["root", "secret-plan-id"], kind: "link" },
              { key: "refonly", id: "secret-ref-id", name: "Ref.md", path: [], kind: "ref" },
            ],
            more: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/roots")) {
        return new Response(JSON.stringify({ atoms: [], next: null }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/v1/atoms/secret-plan-id")) {
        return new Response(
          JSON.stringify({ id: "secret-plan-id", name: "Plan.md", type: "atom.file.markdown", path: ["root", "secret-plan-id"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const frameHost = await loadFrameHost();
    const wikiLinks = await loadWikiLinks();
    const outcomes: WikiLinkPressOutcome[] = [];
    wikiLinks.onWikiLinkOutcome(o => outcomes.push(o));

    const emitMsg = (origin: string, source: unknown, data: unknown, ports: unknown[] = []) => {
      for (const fn of listeners.get("message") ?? []) fn({ origin, source, data, ports });
    };
    const mkPort = () => ({
      onmessage: null as (() => void) | null,
      postMessage() {},
      close() {},
    });

    try {
      frameHost.mountOpened(
        {
          app: { id: "app-bi", name: "Editor", scope: "@avioos", version: "1.0.0", grants: [], builtin: true },
          atom: { id: "note-1", name: "Start.md", type: "atom.file.markdown", parent_id: "dir-1" },
          back: "Folder",
          frame: "/f/wl-1",
          token: "tok",
          mode: "read",
          can_edit: false,
          builtin: true,
          draft: null,
          embedded: true,
        },
        boxEl as unknown,
      );
      const frame1 = createdFrames.at(-1)!;
      frame1.fireLoad();
      emitMsg("null", frame1.contentWindow, { atom: "frame" }, [mkPort()]);

      // No eager /links fetch before frame asks `wiki-links-wanted`.
      // timer-wait: confirm no eager /links fetch does not run before wiki-links-wanted
      await Bun.sleep(20);
      expect(linksAttempts).toBe(0);

      // Frame asks `wiki-links-wanted` -> single silent 429 retry honoring Retry-After (50 ms).
      emitMsg("null", frame1.contentWindow, { atom: "wiki-links-wanted" });
      await waitUntil(() => linksAttempts === 2 && postedToFrame.length === 1);
      expect(linksAttempts).toBe(2);
      expect(postedToFrame).toEqual([{ atom: "wiki-links", resolved: ["plan"], supersedesResolved: [], complete: false }]);

      // Bad origin and mismatched name ignored.
      emitMsg("http://evil.example", frame1.contentWindow, { atom: "wiki-link-press", key: "plan", name: "Plan" });
      emitMsg("null", frame1.contentWindow, { atom: "wiki-link-press", key: "plan", name: "WrongName" });
      emitMsg("null", frame1.contentWindow, { atom: "wiki-link-press", key: "Plan", name: "Plan" });
      // timer-wait: confirm ignored press does not produce outcomes
      await Bun.sleep(15);
      expect(outcomes.length).toBe(0);

      // Forged extra `id` field is ignored; shell opens only by its own map lookup for `key`.
      emitMsg("null", frame1.contentWindow, {
        atom: "wiki-link-press",
        key: "plan",
        name: "Plan",
        id: "attacker-id",
        href: "https://evil.example",
      });
      await waitUntil(() => outcomes.length === 1 && pushedUrls.includes("/atoms/secret-plan-id"));
      expect(outcomes).toEqual([
        {
          kind: "open",
          target: { key: "plan", id: "secret-plan-id", name: "Plan.md", path: ["root", "secret-plan-id"] },
        },
      ]);
      expect(pushedUrls).toContain("/atoms/secret-plan-id");

      // Non-builtin read frame never queries /links even if it asks `wiki-links-wanted`.
      const beforeExt = fetchedUrls.filter(u => u.includes("/links")).length;
      frameHost.mountOpened(
        {
          app: { id: "app-ext", name: "Third", scope: "@x", version: "1.0.0", grants: [], builtin: false },
          atom: { id: "note-2", name: "Other.md", type: "atom.file.markdown", parent_id: "dir-1" },
          back: "Folder",
          frame: "/f/wl-2",
          token: "tok",
          mode: "read",
          can_edit: false,
          builtin: false,
          draft: null,
          embedded: true,
        },
        boxEl as unknown,
      );
      const frame2 = createdFrames.at(-1)!;
      frame2.fireLoad();
      emitMsg("null", frame2.contentWindow, { atom: "frame" }, [mkPort()]);
      await flushMicrotasks();
      emitMsg("null", frame2.contentWindow, { atom: "wiki-links-wanted" });
      emitMsg("null", frame2.contentWindow, { atom: "wiki-link-press", key: "plan", name: "Plan" });
      // timer-wait: confirm non-builtin frame does not fetch /links or emit outcomes
      await Bun.sleep(20);
      expect(fetchedUrls.filter(u => u.includes("/links")).length).toBe(beforeExt);
      expect(outcomes.length).toBe(1);
    } finally {
      wikiLinks.onWikiLinkOutcome(null);
      frameHost.teardownFramesSync();
      restoreGlobals();
      (globalThis as { location?: unknown }).location = origLocation;
      (globalThis as { history?: unknown }).history = origHistory;
      globalThis.fetch = origFetch;
    }
  });
});

describe("apps/editor/wiki-links scanner & parser (d7)", () => {
  interface WikiLinkParsed {
    key: string;
    name: string;
    display: string;
  }
  interface WikiLinkMod {
    WIKI_LINK_MAX_PER_NOTE: number;
    parseWikiLinkInner(rawInner: string): WikiLinkParsed | null;
    scanWikiLinksInText(text: string): Array<{ start: number; end: number; link: WikiLinkParsed }>;
    hydrateWikiLinks(article: unknown, doc?: unknown): {
      links: Array<{ el: { tagName: string; dataset: Record<string, string>; getAttribute(n: string): string | null; childNodes: Array<{ tagName?: string; textContent?: string | null }> }; key: string; name: string; display: string }>;
    };
    applyWikiLinksState(links: readonly unknown[], resolved: ReadonlySet<string>, complete: boolean): void;
  }
  async function loadEditorWikiLinks(): Promise<WikiLinkMod> {
    const modPath = "../../apps/editor/wiki-links";
    return (await import(modPath)) as WikiLinkMod;
  }

  test("parseWikiLinkInner resolves aliases, escaped pipes, heading fragments, Turkish folding, and rejects invalid targets", async () => {
    const { parseWikiLinkInner, scanWikiLinksInText } = await loadEditorWikiLinks();

    expect(parseWikiLinkInner("Plan")).toEqual({ key: "plan", name: "Plan", display: "Plan" });
    expect(parseWikiLinkInner("Roadmap|next quarter")).toEqual({
      key: "roadmap",
      name: "Roadmap",
      display: "next quarter",
    });
    expect(parseWikiLinkInner("Plan\\|the plan")).toEqual({
      key: "plan",
      name: "Plan",
      display: "the plan",
    });
    expect(parseWikiLinkInner("Plan#Goals")).toEqual({
      key: "plan",
      name: "Plan",
      display: "Plan#Goals",
    });
    expect(parseWikiLinkInner("Plan#Goals|the goals")).toEqual({
      key: "plan",
      name: "Plan",
      display: "the goals",
    });
    expect(parseWikiLinkInner("İstanbul")).toEqual({
      key: "istanbul",
      name: "İstanbul",
      display: "İstanbul",
    });
    expect(parseWikiLinkInner("sub/Notes")).toEqual({
      key: "sub/notes",
      name: "sub/Notes",
      display: "sub/Notes",
    });
    expect(parseWikiLinkInner("/notes/Plan")).toEqual({
      key: "/notes/plan",
      name: "/notes/Plan",
      display: "/notes/Plan",
    });

    for (const bad of [
      "",
      "   ",
      "#sec",
      "//example.com/a",
      "https://example.com",
      "mailto:hi@example.com",
      "a//b",
      "plans/",
      "/",
      "bad\nline",
      "bad\x00char",
      "a".repeat(256),
      "bad\uD800pair",
    ]) {
      expect(parseWikiLinkInner(bad), `expected null for ${JSON.stringify(bad)}`).toBeNull();
    }

    const scanned = scanWikiLinksInText("See [[Plan]], ![[Diagram]], [[[Nested]]], and [[Plan#Goals]] (not [[ ]] or [[\nBreak]]).");
    expect(scanned.map(s => s.link)).toEqual([
      { key: "plan", name: "Plan", display: "Plan" },
      { key: "diagram", name: "Diagram", display: "Diagram" },
      { key: "[nested]", name: "[Nested]", display: "[Nested]" },
      { key: "plan", name: "Plan", display: "Plan#Goals" },
    ]);
    // Leading `!` is consumed as part of the `![[Diagram]]` match span.
    expect(scanned[1]!.start).toBe("See [[Plan]], ".length);
    expect(scanned[1]!.end).toBe("See [[Plan]], ![[Diagram]]".length);
  });

  test("hydrateWikiLinks skips code/pre/a, caps unique keys at 500, avoids XSS, and applyWikiLinksState mutates in place", async () => {
    const { applyWikiLinksState, hydrateWikiLinks, WIKI_LINK_MAX_PER_NOTE } = await loadEditorWikiLinks();

    // Minimal fake DOM matching TreeWalker + createDocumentFragment + createElement semantics.
    type FakeNode = {
      nodeType: number;
      tagName?: string;
      nodeValue?: string | null;
      parentNode: FakeNode | null;
      childNodes: FakeNode[];
      dataset?: Record<string, string>;
      attrs?: Record<string, string>;
      type?: string;
      className?: string;
      textContent?: string | null;
      append(...nodes: FakeNode[]): void;
      setAttribute(name: string, val: string): void;
      getAttribute(name: string): string | null;
      replaceChild(next: FakeNode, old: FakeNode): void;
    };
    const makeEl = (tag: string, parent: FakeNode | null = null): FakeNode => {
      const el: FakeNode = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        parentNode: parent,
        childNodes: [],
        dataset: {},
        attrs: {},
        append(...nodes: FakeNode[]) {
          for (const n of nodes) {
            if (n.nodeType === 11) {
              for (const c of n.childNodes) {
                c.parentNode = el;
                el.childNodes.push(c);
              }
              n.childNodes = [];
            } else {
              n.parentNode = el;
              el.childNodes.push(n);
            }
          }
        },
        setAttribute(name: string, val: string) {
          el.attrs![name] = val;
        },
        getAttribute(name: string) {
          return el.attrs![name] ?? null;
        },
        replaceChild(next: FakeNode, old: FakeNode) {
          const idx = el.childNodes.indexOf(old);
          if (idx < 0) return;
          if (next.nodeType === 11) {
            for (const c of next.childNodes) c.parentNode = el;
            el.childNodes.splice(idx, 1, ...next.childNodes);
            next.childNodes = [];
          } else {
            next.parentNode = el;
            el.childNodes.splice(idx, 1, next);
          }
          old.parentNode = null;
        },
      };
      return el;
    };
    const makeText = (value: string, parent: FakeNode | null = null): FakeNode => ({
      nodeType: 3,
      nodeValue: value,
      parentNode: parent,
      childNodes: [],
      append() {},
      setAttribute() {},
      getAttribute: () => null,
      replaceChild() {},
    });
    const fakeDoc = {
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (v: string) => makeText(v),
      createDocumentFragment: () => ({
        nodeType: 11,
        parentNode: null,
        childNodes: [] as FakeNode[],
        append(...nodes: FakeNode[]) {
          this.childNodes.push(...nodes);
        },
        setAttribute() {},
        getAttribute: () => null,
        replaceChild() {},
      }),
      createTreeWalker(root: FakeNode, whatToShow: number) {
        const list: FakeNode[] = [];
        const walk = (n: FakeNode) => {
          if (whatToShow === 4 && n.nodeType === 3) list.push(n);
          for (const c of n.childNodes) walk(c);
        };
        walk(root);
        let idx = 0;
        return {
          nextNode: () => (idx < list.length ? list[idx++]! : null),
        };
      },
    };

    const article = makeEl("article");
    const p1 = makeEl("p", article);
    p1.append(makeText("Open [[Plan]] and [[Budget]] and [[<img src=x onerror=alert(1)>]].", p1));
    const code = makeEl("code", p1);
    code.append(makeText("[[InCode]]", code));
    p1.append(code);
    const a = makeEl("a", p1);
    a.append(makeText("[[InAnchor]]", a));
    p1.append(a);
    const pre = makeEl("pre", article);
    pre.append(makeText("[[InPre]]", pre));
    // 502 unique links to prove the 500-key cap leaves 501+ as plain text while repeating key 1 hydrates.
    const many = makeEl("p", article);
    const tokens = Array.from({ length: WIKI_LINK_MAX_PER_NOTE + 2 }, (_, i) => `[[n${i}]]`);
    tokens.push("[[Plan]]");
    many.append(makeText(tokens.join(" "), many));
    article.append(p1, pre, many);

    const { links } = hydrateWikiLinks(article, fakeDoc);
    const uniqueKeys = new Set(links.map(l => l.key));
    expect(uniqueKeys.size).toBe(WIKI_LINK_MAX_PER_NOTE);
    expect(uniqueKeys.has("plan")).toBe(true);
    expect(uniqueKeys.has("budget")).toBe(true);
    expect(uniqueKeys.has("incode")).toBe(false);
    expect(uniqueKeys.has("inanchor")).toBe(false);
    expect(uniqueKeys.has("inpre")).toBe(false);
    // Repeated [[Plan]] hydrated after key 500 because it shares an already-counted key.
    expect(links.filter(l => l.key === "plan").length).toBe(2);
    // Malicious link text is stored strictly as <bdi dir="auto">.textContent, never parsed as HTML.
    const xssLink = links.find(l => l.key === "<img src=x onerror=alert(1)>")!;
    expect(xssLink.el.tagName).toBe("BUTTON");
    expect((xssLink.el as unknown as FakeNode).childNodes.length).toBe(1);
    expect((xssLink.el as unknown as FakeNode).childNodes[0]!.tagName).toBe("BDI");
    expect((xssLink.el as unknown as FakeNode).childNodes[0]!.textContent).toBe("<img src=x onerror=alert(1)>");
    expect((xssLink.el as unknown as FakeNode).getAttribute("title")).toBeNull();

    // Pending before complete; unresolved strictly when complete === true; same element identity.
    const planEl = links[0]!.el;
    expect(planEl.dataset.wikiState).toBe("pending");
    applyWikiLinksState(links, new Set(["plan"]), false);
    expect(links[0]!.el).toBe(planEl);
    expect(links[0]!.el.dataset.wikiState).toBe("resolved");
    expect(links[0]!.el.getAttribute("aria-label")).toBe("Plan, opens note");
    expect(links[1]!.el.dataset.wikiState).toBe("pending");
    expect(links[1]!.el.getAttribute("aria-label")).toBe("Budget, checking note link");

    applyWikiLinksState(links, new Set(["plan"]), true);
    expect(links[1]!.el.dataset.wikiState).toBe("unresolved");
    expect(links[1]!.el.getAttribute("aria-label")).toBe("Budget, no note you can open");
  });

  test("scanWikiLinksInText stays linear on 1 MB of repeated [[ before a closing ]]", async () => {
    const modPath = "../../apps/editor/wiki-links";
    const { scanWikiLinksInText, WIKI_LINK_KEY_MAX_BYTES } = (await import(modPath)) as {
      scanWikiLinksInText: (text: string) => Array<{ start: number; end: number; link: { key: string; name: string; display: string } }>;
      WIKI_LINK_KEY_MAX_BYTES: number;
    };

    const t1 = performance.now();
    const brackets = scanWikiLinksInText("[[".repeat(500_000) + "]]");
    expect(performance.now() - t1).toBeLessThan(500);
    expect(brackets.length).toBe(1);
    expect(new TextEncoder().encode(brackets[0]!.link.key).byteLength).toBeLessThanOrEqual(WIKI_LINK_KEY_MAX_BYTES);

    const t2 = performance.now();
    const invalid = scanWikiLinksInText("[[".repeat(500_000) + "\u0000]]");
    expect(performance.now() - t2).toBeLessThan(500);
    expect(invalid).toEqual([]);

    const t3 = performance.now();
    const trailing = scanWikiLinksInText("[[".repeat(500_000) + "\n![[Plan]]");
    expect(performance.now() - t3).toBeLessThan(500);
    expect(trailing.map(m => m.link.key)).toEqual(["plan"]);

    // Repeated 3 KB blocks also stay well under the bound.
    const t4 = performance.now();
    const invalidBlocks = scanWikiLinksInText(("[[".repeat(1_500) + "\u0000]]").repeat(333));
    expect(performance.now() - t4).toBeLessThan(500);
    expect(invalidBlocks).toEqual([]);

    const t5 = performance.now();
    const blocks = scanWikiLinksInText(("[[".repeat(1_500) + "]]").repeat(333));
    expect(performance.now() - t5).toBeLessThan(500);
    expect(blocks.length).toBe(333);
  });
});
