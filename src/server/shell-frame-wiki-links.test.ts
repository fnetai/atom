// GR4, d7: unit tests for shell-side wiki-link map, key validation, second `/links` lookup,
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

type WikiLinkPressOutcome =
  | { kind: "open"; target: FrameWikiLinkTarget }
  | { kind: "catching_up"; atomId: string; key: string }
  | { kind: "quiet_missing"; atomId: string; key: string }
  | { kind: "offer_create"; atomId: string; parentId: string; key: string }
  | { kind: "ignored" };

interface WikiLinksModule {
  WIKI_LINK_KEY_MAX_BYTES: number;
  validateWikiLinkKey(raw: unknown): string | null;
  isPathLinkKey(key: string): boolean;
  extractLinkTargets(rawLinks: unknown): Map<string, FrameWikiLinkTarget>;
  createFrameWikiLinksController(overrides?: {
    fetchLinks?: (atomId: string, signal: AbortSignal) => Promise<Answer<{ links?: unknown; catching_up?: unknown }>>;
    fetchParentId?: (atomId: string, signal: AbortSignal) => Promise<string | null | undefined>;
    canCreate?: (parentId: string) => Promise<boolean>;
    onOpen?: (target: FrameWikiLinkTarget) => void;
    onOutcome?: (outcome: Exclude<WikiLinkPressOutcome, { kind: "ignored" }>) => void;
  }): {
    start(binding: { frame: string; atomId: string; parentId?: string | null; postResolved: (keys: string[]) => void }): void;
    markDelivered(frame: string): void;
    clear(frame?: string): void;
    handlePress(frame: string, rawKey: unknown): Promise<WikiLinkPressOutcome>;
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

function okLinks(links: unknown[], catching_up = false): Answer<{ links?: unknown; catching_up?: unknown }> {
  return { ok: true, status: 200, data: catching_up ? { links, catching_up: true } : { links } };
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
});

describe("createFrameWikiLinksController (d7)", () => {
  test("posts only resolved folded link keys when /links finishes before or after markDelivered", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    // Case 1: /links resolves BEFORE markDelivered.
    const sentBefore: string[][] = [];
    const ctrl1 = createFrameWikiLinksController({
      fetchLinks: async () =>
        okLinks([
          { key: "plan", id: "secret-id-1", name: "Plan.md", path: ["p1"], kind: "link" },
          { key: "refnote", id: "secret-id-2", name: "Ref.md", path: ["p2"], kind: "ref" },
        ], true),
    });
    ctrl1.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postResolved: keys => sentBefore.push(keys) });
    await Bun.sleep(0);
    expect(sentBefore).toEqual([]);
    ctrl1.markDelivered("/f/1");
    expect(sentBefore).toEqual([["plan"]]);

    // Case 2: /links resolves AFTER markDelivered.
    const d = deferred<Answer<{ links?: unknown; catching_up?: unknown }>>();
    const sentAfter: string[][] = [];
    const ctrl2 = createFrameWikiLinksController({ fetchLinks: () => d.promise });
    ctrl2.start({ frame: "/f/2", atomId: "a2", parentId: "dir1", postResolved: keys => sentAfter.push(keys) });
    ctrl2.markDelivered("/f/2");
    expect(sentAfter).toEqual([]);
    d.resolve(okLinks([{ key: "budget", id: "id-b", name: "Budget.md", path: [], kind: "link" }]));
    await Bun.sleep(0);
    expect(sentAfter).toEqual([["budget"]]);
  });

  test("ignores stale /links answers after clear or frame switch", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    const d = deferred<Answer<{ links?: unknown; catching_up?: unknown }>>();
    const sent: string[][] = [];
    const ctrl = createFrameWikiLinksController({ fetchLinks: () => d.promise });
    ctrl.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postResolved: keys => sent.push(keys) });
    ctrl.markDelivered("/f/1");
    ctrl.clear("/f/1");
    d.resolve(okLinks([{ key: "plan", id: "id-1", name: "Plan.md", path: [], kind: "link" }]));
    await Bun.sleep(0);
    expect(sent).toEqual([]);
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
    ctrl.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postResolved: () => {} });
    ctrl.markDelivered("/f/1");
    await Bun.sleep(0);
    expect(calls).toBe(1);

    const outcome = await ctrl.handlePress("/f/1", "plan");
    expect(calls).toBe(1);
    expect(outcome).toEqual({
      kind: "open",
      target: { key: "plan", id: "id-plan", name: "Plan.md", path: ["root"] },
    });
    expect(opened.map(o => o.id)).toEqual(["id-plan"]);
  });

  test("unresolved press re-checks /links and handles open, catching_up, path, errors, denied create, and offer_create", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    let mode: "now_open" | "catching_up" | "http_503" | "http_403" | "missing" = "now_open";
    let calls = 0;
    let mayCreate = true;
    let parentIdAnswer: string | null = "dir-fetched";
    const opened: string[] = [];
    const sent: string[][] = [];
    const outcomes: WikiLinkPressOutcome[] = [];

    const ctrl = createFrameWikiLinksController({
      fetchLinks: async () => {
        calls++;
        if (calls === 1) return okLinks([]);
        if (mode === "now_open") {
          return okLinks([{ key: "budget", id: "id-budget", name: "Budget.md", path: ["dir1"], kind: "link" }]);
        }
        if (mode === "catching_up") return okLinks([], true);
        if (mode === "http_503") return { ok: false, status: 503, data: null };
        if (mode === "http_403") return { ok: false, status: 403, data: null };
        return okLinks([]);
      },
      fetchParentId: async () => parentIdAnswer,
      canCreate: async () => mayCreate,
      onOpen: target => opened.push(target.id),
    });
    ctrl.setOutcomeListener(o => outcomes.push(o));
    ctrl.start({ frame: "/f/1", atomId: "a1", postResolved: keys => sent.push(keys) });
    ctrl.markDelivered("/f/1");
    await Bun.sleep(0);

    // Newly resolved on second lookup -> opens and pushes updated resolved keys to frame.
    expect(await ctrl.handlePress("/f/1", "budget")).toEqual({
      kind: "open",
      target: { key: "budget", id: "id-budget", name: "Budget.md", path: ["dir1"] },
    });
    expect(opened).toEqual(["id-budget"]);
    expect(sent.at(-1)).toEqual(["budget"]);

    // catching_up -> no Create offered.
    mode = "catching_up";
    expect(await ctrl.handlePress("/f/1", "later")).toEqual({ kind: "catching_up", atomId: "a1", key: "later" });

    // HTTP 503 / 403 -> quiet_missing, never offers Create.
    mode = "http_503";
    expect(await ctrl.handlePress("/f/1", "errnote")).toEqual({ kind: "quiet_missing", atomId: "a1", key: "errnote" });
    mode = "http_403";
    expect(await ctrl.handlePress("/f/1", "denied")).toEqual({ kind: "quiet_missing", atomId: "a1", key: "denied" });

    // Path link -> quiet_missing, never offers Create.
    mode = "missing";
    expect(await ctrl.handlePress("/f/1", "sub/plan")).toEqual({ kind: "quiet_missing", atomId: "a1", key: "sub/plan" });
    expect(await ctrl.handlePress("/f/1", ".")).toEqual({ kind: "quiet_missing", atomId: "a1", key: "." });

    // atom.create === false -> quiet_missing.
    mayCreate = false;
    expect(await ctrl.handlePress("/f/1", "nocreate")).toEqual({ kind: "quiet_missing", atomId: "a1", key: "nocreate" });

    // Missing parent_id -> quiet_missing (fresh controller without cached parentId).
    const ctrlNoParent = createFrameWikiLinksController({
      fetchLinks: async () => okLinks([]),
      fetchParentId: async () => null,
      canCreate: async () => true,
    });
    ctrlNoParent.start({ frame: "/f/np", atomId: "a-np", postResolved: () => {} });
    ctrlNoParent.markDelivered("/f/np");
    await Bun.sleep(0);
    expect(await ctrlNoParent.handlePress("/f/np", "noparent")).toEqual({ kind: "quiet_missing", atomId: "a-np", key: "noparent" });

    // Single-segment name with fetched parent_id + atom.create === true -> offer_create.
    parentIdAnswer = "dir-fetched";
    const ctrl2 = createFrameWikiLinksController({
      fetchLinks: async () => okLinks([]),
      fetchParentId: async () => "dir-fetched",
      canCreate: async pid => pid === "dir-fetched",
    });
    ctrl2.start({ frame: "/f/2", atomId: "a2", postResolved: () => {} });
    ctrl2.markDelivered("/f/2");
    await Bun.sleep(0);
    expect(await ctrl2.handlePress("/f/2", "wishlist")).toEqual({
      kind: "offer_create",
      atomId: "a2",
      parentId: "dir-fetched",
      key: "wishlist",
    });
    expect(outcomes.length).toBeGreaterThanOrEqual(7);
  });

  test("drops overlapping press while recheck is in flight", async () => {
    const { createFrameWikiLinksController } = await loadWikiLinks();
    const second = deferred<Answer<{ links?: unknown; catching_up?: unknown }>>();
    let calls = 0;
    const ctrl = createFrameWikiLinksController({
      fetchLinks: () => {
        calls++;
        return calls === 1 ? Promise.resolve(okLinks([])) : second.promise;
      },
      canCreate: async () => true,
    });
    ctrl.start({ frame: "/f/1", atomId: "a1", parentId: "dir1", postResolved: () => {} });
    ctrl.markDelivered("/f/1");
    await Bun.sleep(0);

    const p1 = ctrl.handlePress("/f/1", "missing");
    const p2 = await ctrl.handlePress("/f/1", "missing");
    expect(p2).toEqual({ kind: "ignored" });
    second.resolve(okLinks([]));
    expect(await p1).toEqual({ kind: "offer_create", atomId: "a1", parentId: "dir1", key: "missing" });
    expect(calls).toBe(2);
  });
});

describe("frame-host wiki-link wiring & security gating (d7)", () => {
  test("passes only resolved keys (no ids/names/paths/catching_up), honors origin/builtin/mode/type/loads gates, and ignores forged fields", async () => {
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
    let linksAttempts = 0;
    const origFetch = globalThis.fetch;
    const origLocation = (globalThis as { location?: unknown }).location;
    const origHistory = (globalThis as { history?: unknown }).history;
    const pushedUrls: string[] = [];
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
      if (url.includes("/links?kind=link")) {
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
            catching_up: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/roots")) {
        return new Response(JSON.stringify({ atoms: [], next: null }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/v1/atoms/secret-plan-id")) {
        return new Response(JSON.stringify({ id: "secret-plan-id", name: "Plan.md", type: "atom.file.markdown", path: ["root", "secret-plan-id"] }), { status: 200, headers: { "content-type": "application/json" } });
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

      // Wait for single silent 429 retry honoring Retry-After (50 ms).
      await Bun.sleep(140);
      expect(linksAttempts).toBe(2);
      expect(postedToFrame).toEqual([{ atom: "wiki-links", resolved: ["plan"] }]);

      // Bad origin ignored.
      emitMsg("http://evil.example", frame1.contentWindow, { atom: "wiki-link-press", key: "plan" });
      // Forged extra `id` field is ignored; shell opens only by its own map lookup for `key`.
      emitMsg("null", frame1.contentWindow, { atom: "wiki-link-press", key: "plan", id: "attacker-id", href: "https://evil.example" });
      await Bun.sleep(30);
      expect(outcomes).toEqual([
        {
          kind: "open",
          target: { key: "plan", id: "secret-plan-id", name: "Plan.md", path: ["root", "secret-plan-id"] },
        },
      ]);
      expect(pushedUrls).toContain("/atoms/secret-plan-id");

      // Unfolded key ignored.
      emitMsg("null", frame1.contentWindow, { atom: "wiki-link-press", key: "Plan" });
      await Bun.sleep(10);
      expect(outcomes.length).toBe(1);

      // Non-builtin read frame never queries /links.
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
      await Bun.sleep(20);
      emitMsg("null", frame2.contentWindow, { atom: "wiki-link-press", key: "plan" });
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
