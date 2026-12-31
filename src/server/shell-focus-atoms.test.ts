// Non-browser unit tests for Focus integration in Atoms:
// canFocusFolder, crumbsOf, Focus/Leave Focus actions, FocusHead loading/retry,
// watchedFolderIds/shownFolderIds scoping, and Shell waiting state before focusHead loads.
// Uses dynamic imports so root `bun check` never pulls DOM libs into server checking.

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { defaultShellGlobals, installShellGlobals, installShellPage } from "./testing/shell-globals";

let cssHook: (() => Promise<void>) | null = null;
mock.module("../shell/ui/css", () => ({
  ensureCss: () => (cssHook !== null ? cssHook() : Promise.resolve()),
}));

class FakeNode {
  nodeType: number;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur === fakeBody;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i === -1 ? null : (this.parentNode.childNodes[i + 1] ?? null);
  }
  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (ref === null) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = this.childNodes.indexOf(ref);
    if (i === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(i, 0, child);
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    const i = this.childNodes.indexOf(child);
    if (i !== -1) {
      if (child instanceof FakeElement && fakeDoc.activeElement !== null && child.contains(fakeDoc.activeElement)) {
        fakeDoc.activeElement = fakeBody;
      }
      this.childNodes.splice(i, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string) {
    super(3);
    this.data = data;
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = v;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  checked = false;
  disabled = false;
  tabIndex = 0;
  value = "";
  constructor(tag: string) {
    super(1);
    this.tagName = tag.toUpperCase();
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", v);
  }
  get textContent(): string {
    return this.childNodes.map(c => (c as FakeElement | FakeText).textContent ?? "").join("");
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(v));
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
    if (k === "disabled") this.disabled = true;
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = String(v);
    }
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
    if (k === "disabled") this.disabled = false;
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx !== -1) arr.splice(idx, 1);
  }
  dispatchEvent(ev: { type: string; target?: unknown; currentTarget?: unknown; bubbles?: boolean; preventDefault?: () => void; stopPropagation?: () => void }): boolean {
    ev.target ??= this;
    ev.preventDefault ??= () => {};
    ev.stopPropagation ??= () => {};
    let cur: FakeNode | null = this;
    while (cur !== null) {
      ev.currentTarget = cur;
      if (cur instanceof FakeElement) {
        for (const fn of [...(cur.listeners.get(ev.type) ?? [])]) fn.call(cur, ev);
      }
      if (!ev.bubbles) break;
      cur = cur.parentNode;
    }
    return true;
  }
  click(): void {
    this.dispatchEvent({ type: "click", bubbles: true });
  }
  focus(): void {
    fakeDoc.activeElement = this;
  }
  closest(sel: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur !== null) {
      if (cur instanceof FakeElement && matchesSimple(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  matches(sel: string): boolean {
    return matchesSimple(this, sel);
  }
  getBoundingClientRect() {
    return { left: 20, top: 20, right: 220, bottom: 56, width: 200, height: 36 };
  }
  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const parts = sel.split(",").map(s => s.trim());
    const walk = (node: FakeNode) => {
      for (const c of node.childNodes) {
        if (c instanceof FakeElement) {
          if (parts.some(p => matchesSimple(c, p))) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  showModal(): void {
    this.setAttribute("open", "");
  }
  close(): void {
    this.removeAttribute("open");
  }
}

function matchesSimple(el: FakeElement, sel: string): boolean {
  if (sel.startsWith(".")) {
    const cls = el.className.split(/\s+/);
    return cls.includes(sel.slice(1));
  }
  if (sel.startsWith("[role=\"")) {
    const m = sel.match(/^\[role="([^"]+)"\]$/);
    return m !== null && el.getAttribute("role") === m[1];
  }
  return el.tagName === sel.toUpperCase();
}

const fakeBody = new FakeElement("body");
const fakeDoc = {
  head: new FakeElement("head"),
  body: fakeBody,
  documentElement: new FakeElement("html"),
  activeElement: fakeBody as FakeElement | null,
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  createTextNode: (t: string) => new FakeText(t),
  querySelector: (sel: string) => fakeBody.querySelector(sel),
  querySelectorAll: (sel: string) => fakeBody.querySelectorAll(sel),
  addEventListener: () => {},
  removeEventListener: () => {},
  getElementById: () => null,
};

let platform = "MacIntel";
let widthPx = 1280;
const defaults = defaultShellGlobals();
const restoreGlobals = installShellPage({
  document: fakeDoc,
  window: {
    ...(defaults.window as Record<string, unknown>),
    innerWidth: 1280,
    innerHeight: 900,
    matchMedia: (query: string) => ({
      get matches() {
        if (query === "print") return false;
        if (query.includes("(hover: hover)")) return widthPx >= 700;
        const m = query.match(/min-width:\s*([\d.]+)em/);
        return m ? widthPx >= parseFloat(m[1]!) * 16 : false;
      },
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  },
});

const savedNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const savedRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
const savedCaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
const savedCss = Object.getOwnPropertyDescriptor(globalThis, "CSS");
Object.defineProperty(globalThis, "navigator", {
  value: {
    get platform() {
      return platform;
    },
    get userAgent() {
      return platform.includes("Mac") ? "Macintosh" : "X11; Linux x86_64";
    },
  },
  configurable: true,
});
const rafTimers = new Set<ReturnType<typeof setTimeout>>();
Object.defineProperty(globalThis, "requestAnimationFrame", {
  value: (fn: () => void) => {
    const id = setTimeout(() => {
      rafTimers.delete(id);
      fn();
    }, 0);
    rafTimers.add(id);
    return id;
  },
  configurable: true,
});
Object.defineProperty(globalThis, "cancelAnimationFrame", {
  value: (id: ReturnType<typeof setTimeout>) => {
    rafTimers.delete(id);
    clearTimeout(id);
  },
  configurable: true,
});
Object.defineProperty(globalThis, "CSS", { value: { escape: (s: string) => s }, configurable: true });

const origFetch = globalThis.fetch;
globalThis.fetch = (async () =>
  new Response(JSON.stringify({ allowed: true, apps: [] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

const PREACT_MOD = "preact";
const FOCUS_UI_MOD = "../shell/ui/focus";
const FOCUS_STATE_MOD = "../shell/focus";
const FOCUS_LOAD_MOD = "../shell/focus-load";
const ATOMS_FOCUS_MOD = "../shell/views/atoms-focus";
const ANNOUNCE_MOD = "../shell/announce";
const KINDS_MOD = "../shell/kinds";
const STATE_MOD = "../shell/state";
const CHROME_MOD = "../shell/views/atoms-chrome";
const ACTIONS_MOD = "../shell/atoms-actions";
const STORE_MOD = "../shell/atoms-store";
const SHELL_MOD = "../shell/views/shell";
const PREFS_MOD = "../shell/prefs";

const { h, render } = (await import(PREACT_MOD)) as {
  h: (...args: unknown[]) => unknown;
  render: (vnode: unknown, parent: FakeElement) => void;
};
const { FocusHead } = (await import(FOCUS_UI_MOD)) as { FocusHead: unknown };
const announceMod = (await import(ANNOUNCE_MOD)) as {
  announced: { value: { text: string; seq: number } | null };
  forgetShellNotices: () => void;
};
const focusLoad = (await import(FOCUS_LOAD_MOD)) as {
  runFocusAction: (
    action: (mod: unknown, guard: { visit: number; who: string | null }) => void | Promise<void>,
    opts?: { fallbackToUnfocused?: boolean },
  ) => Promise<boolean>;
};
const atomsFocus = (await import(ATOMS_FOCUS_MOD)) as {
  fetchFocusNeighbours: (
    parent: Record<string, unknown>,
    focused: Record<string, unknown>,
    outMap?: Map<string, Record<string, unknown>>,
    shouldKeep?: () => boolean,
  ) => Promise<Array<{ id: string; name: string; current?: boolean }>>;
};
const focus = (await import(FOCUS_STATE_MOD)) as {
  focusOn: { value: { id: string; who: string } | null };
  focusHead: { value: unknown };
  focusLoading: { value: boolean };
  focusShown: { value: boolean };
  setFocus: (pair: readonly [string, string] | null) => void;
};
const kinds = (await import(KINDS_MOD)) as {
  canFocusFolder: (atom: Record<string, unknown> | null | undefined, parent?: Record<string, unknown>) => boolean;
};
const state = (await import(STATE_MOD)) as {
  me: { value: { id: string; name: string; directory: string | null } | null };
  told: { value: boolean };
  notice: { value: { text: string; tone: string } | null };
  bumpVisit: () => number;
  place: { value: string };
  atomsBin: { value: boolean };
  atomsOpen: { value: boolean };
  way: { value: Array<Record<string, unknown>> };
  watchedFolderIds: { value: string[] };
  forget: () => void;
};
const { crumbsOf } = (await import(CHROME_MOD)) as {
  crumbsOf: (path: Array<Record<string, unknown>>) => Array<{ key: string; label: string; current?: boolean; onClick?: () => void }>;
};
const actions = (await import(ACTIONS_MOD)) as {
  resolveActionsForTargets: (targets: Array<{ atom: Record<string, unknown>; path: Array<Record<string, unknown>> }>, opts?: { showShortcuts?: boolean }) => Promise<Array<{ id: string; items: Array<{ id: string; label: string; shortcut?: string }> }>>;
};
const store = (await import(STORE_MOD)) as {
  expandedIds: { value: Set<string> };
  shownFolderIds: () => string[];
  visibleExpandedInFocus: (focusId: string, expanded: ReadonlySet<string>) => string[];
};
const { Shell } = (await import(SHELL_MOD)) as { Shell: unknown };
const prefs = (await import(PREFS_MOD)) as { atomsView: { value: string } };

const flush = async () => {
  await Promise.resolve();
  await new Promise(r => setTimeout(r, 0));
  await Promise.resolve();
};

const dir = { id: "Dir000000001", name: "My Atoms", type: "atom.user.directory", updated_at: "2026-01-01T00:00:00Z" };
const folder = { id: "Fol000000001", name: "Renovation", type: "atom.folder", parent_id: dir.id, updated_at: "2026-01-01T00:00:00Z" };
const sub = { id: "Sub000000001", name: "Kitchen", type: "atom.folder", parent_id: folder.id, updated_at: "2026-01-01T00:00:00Z" };
const doc = { id: "Doc000000001", name: "Plan.md", type: "atom.file.markdown", parent_id: folder.id, updated_at: "2026-01-01T00:00:00Z" };
const stub = { id: "Stb000000001", name: "Hidden", type: "atom.folder" };
const sys = { id: "Sys000000001", name: "system", type: "atom.folder", urn: "system", updated_at: "2026-01-01T00:00:00Z" };
const vault = { id: "Vlt000000001", name: "vault", type: "vault", urn: "vault", updated_at: "2026-01-01T00:00:00Z" };
const agents = { id: "Agt000000001", name: "agents", type: "agents", urn: "agents", updated_at: "2026-01-01T00:00:00Z" };
const held = { id: "Hld000000001", name: "held", type: "held", urn: "held", updated_at: "2026-01-01T00:00:00Z" };

let mount: FakeElement;

beforeEach(() => {
  platform = "MacIntel";
  widthPx = 1280;
  fakeBody.childNodes = [];
  mount = new FakeElement("div");
  fakeBody.appendChild(mount);
  fakeDoc.activeElement = fakeBody;
  state.forget();
  focus.setFocus(null);
  focus.focusHead.value = null;
  focus.focusLoading.value = false;
  state.told.value = true;
  state.me.value = { id: "Usr000000001", name: "Ada", directory: dir.id };
  state.place.value = "atoms";
  state.atomsBin.value = false;
  state.atomsOpen.value = false;
  state.way.value = [dir, folder];
  prefs.atomsView.value = "explorer";
  store.expandedIds.value = new Set([dir.id, folder.id]);
});

afterEach(() => {
  if (mount) render(null, mount);
});

afterAll(async () => {
  if (mount) {
    render(null, mount);
    await flush();
  }
  for (const id of rafTimers) clearTimeout(id);
  rafTimers.clear();
  globalThis.fetch = origFetch;
  restoreGlobals();
  if (savedNav) Object.defineProperty(globalThis, "navigator", savedNav);
  else delete (globalThis as Record<string, unknown>).navigator;
  if (savedRaf) Object.defineProperty(globalThis, "requestAnimationFrame", savedRaf);
  else delete (globalThis as Record<string, unknown>).requestAnimationFrame;
  if (savedCaf) Object.defineProperty(globalThis, "cancelAnimationFrame", savedCaf);
  else delete (globalThis as Record<string, unknown>).cancelAnimationFrame;
  if (savedCss) Object.defineProperty(globalThis, "CSS", savedCss);
  else delete (globalThis as Record<string, unknown>).CSS;
});

describe("Focus Atoms integration", () => {
  test("canFocusFolder allows readable normal folders and rejects protected folders, documents, and W7 stubs", () => {
    expect(kinds.canFocusFolder(folder, dir)).toBe(true);
    expect(kinds.canFocusFolder(dir, undefined)).toBe(true);
    expect(kinds.canFocusFolder(vault, sys)).toBe(false);
    expect(kinds.canFocusFolder(agents, sys)).toBe(false);
    expect(kinds.canFocusFolder(held, sys)).toBe(false);
    expect(kinds.canFocusFolder({ id: "Sec000000001", name: "tokens", type: "atom.folder", updated_at: "2026-01-01T00:00:00Z" }, sys)).toBe(false);
    expect(kinds.canFocusFolder(doc, folder)).toBe(false);
    expect(kinds.canFocusFolder(stub, dir)).toBe(false);
    expect(kinds.canFocusFolder(null, dir)).toBe(false);
  });

  test("crumbsOf hides crumbs at the focused folder and starts at it when deeper", () => {
    expect(crumbsOf([dir, folder]).map(c => c.label)).toEqual(["Atoms", "My Atoms", "Renovation"]);
    focus.setFocus([folder.id, "Usr000000001"]);
    expect(crumbsOf([dir, folder])).toEqual([]);
    const deep = crumbsOf([dir, folder, sub]);
    expect(deep.map(c => c.label)).toEqual(["Renovation", "Kitchen"]);
    const note = { ...sub, id: "Fil000000001", name: "Plan.md", type: "atom.file.markdown" };
    expect(crumbsOf([dir, folder, note]).map(c => c.label)).toEqual(["Plan.md"]);
    expect(crumbsOf([dir, folder, sub, note]).map(c => c.label)).toEqual(["Renovation", "Kitchen", "Plan.md"]);
    expect(typeof deep[0]!.onClick).toBe("function");
    expect(deep[1]!.current).toBe(true);
  });

  test("resolveActionsForTargets offers Focus/Leave Focus only on eligible single non-Bin folders with Apple-only ⌥F", async () => {
    const macGroups = await actions.resolveActionsForTargets([{ atom: folder, path: [dir, folder] }], { showShortcuts: true });
    expect(macGroups[0]!.items.find(i => i.id === "focus")).toEqual({ id: "focus", label: "Focus", shortcut: "⌥F" });

    platform = "Linux x86_64";
    const linuxGroups = await actions.resolveActionsForTargets([{ atom: folder, path: [dir, folder] }], { showShortcuts: true });
    expect(linuxGroups[0]!.items.find(i => i.id === "focus")).toEqual({ id: "focus", label: "Focus", shortcut: undefined });

    focus.setFocus([folder.id, "Usr000000001"]);
    const leaveGroups = await actions.resolveActionsForTargets([{ atom: folder, path: [dir, folder] }], { showShortcuts: true });
    expect(leaveGroups[0]!.items.find(i => i.id === "leave-focus")?.label).toBe("Leave Focus");

    focus.setFocus(null);
    const vaultGroups = await actions.resolveActionsForTargets([{ atom: vault, path: [sys, vault] }], { showShortcuts: true });
    expect(vaultGroups.flatMap(g => g.items).some(i => i.id === "focus" || i.id === "leave-focus")).toBe(false);

    const docGroups = await actions.resolveActionsForTargets([{ atom: doc, path: [dir, folder, doc] }], { showShortcuts: true });
    expect(docGroups.flatMap(g => g.items).some(i => i.id === "focus" || i.id === "leave-focus")).toBe(false);

    const multiGroups = await actions.resolveActionsForTargets(
      [
        { atom: folder, path: [dir, folder] },
        { atom: sub, path: [dir, folder, sub] },
      ],
      { showShortcuts: true },
    );
    expect(multiGroups.flatMap(g => g.items).some(i => i.id === "focus" || i.id === "leave-focus")).toBe(false);

    state.atomsBin.value = true;
    const binGroups = await actions.resolveActionsForTargets([{ atom: folder, path: [dir, folder] }], { showShortcuts: true });
    expect(binGroups.flatMap(g => g.items).some(i => i.id === "focus" || i.id === "leave-focus")).toBe(false);
  });

  test("FocusHead hides Show all while loading and retries failed list in place via Try again", async () => {
    let calls = 0;
    let rejectLoad!: (e: Error) => void;
    let resolveLoad!: (list: Array<{ id: string; name: string; current?: boolean }>) => void;
    const loader = () => {
      calls++;
      if (calls === 1) return new Promise<Array<{ id: string; name: string; current?: boolean }>>((_res, rej) => { rejectLoad = rej; });
      return new Promise<Array<{ id: string; name: string; current?: boolean }>>(res => { resolveLoad = res; });
    };

    render(
      h(FocusHead, {
        name: "Renovation",
        neighbours: loader,
        failedLabel: "Couldn’t load the folders beside this one.",
        loadedLabel: (n: number) => (n === 1 ? "1 folder" : `${n} folders`),
        retryLabel: "Try again",
        showAll: { label: "Show all", onSelect: () => {} },
        onLeave: () => {},
      }),
      mount,
    );
    await flush();

    mount.querySelector(".focus-title-btn")!.click();
    await flush();
    const loadingLabels = mount.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]').map(el => el.textContent.trim());
    expect(loadingLabels).toEqual(["Loading…"]);
    expect(announceMod.announced.value?.text).toBe("Loading…");

    rejectLoad(new Error("boom"));
    await flush();
    const failedLabels = mount.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]').map(el => el.textContent.trim());
    expect(failedLabels).toEqual(["Couldn’t load the folders beside this one.", "Try again", "Show all"]);
    expect(announceMod.announced.value?.text).toBe("Couldn’t load the folders beside this one.");
    expect(fakeDoc.activeElement?.textContent.trim()).toBe("Try again");

    const retryBtn = mount.querySelectorAll('[role="menuitem"]').find(el => el.textContent.trim() === "Try again")!;
    retryBtn.click();
    await flush();
    expect(calls).toBe(2);
    expect(mount.querySelector('[role="menu"]')).not.toBeNull();
    expect(mount.querySelectorAll('[role="menuitem"]').map(el => el.textContent.trim())).toEqual(["Loading…"]);
    expect(fakeDoc.activeElement?.textContent.trim()).toBe("Loading…");
    expect(announceMod.announced.value?.text).toBe("Loading…");

    resolveLoad([{ id: folder.id, name: "Renovation", current: true }]);
    await flush();
    const okLabels = mount.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]').map(el => el.textContent.trim());
    expect(okLabels).toEqual(["Renovation", "Show all"]);
    expect(mount.querySelector('[role="menu"]')).not.toBeNull();
    expect(fakeDoc.activeElement?.getAttribute("aria-checked")).toBe("true");
    expect(fakeDoc.activeElement?.textContent.trim()).toBe("Renovation");
    expect(announceMod.announced.value?.text).toBe("1 folder");
  });

  test("runFocusAction propagates action errors without disguising them as chunk load failures, and sign-out clears notices cleanly", async () => {
    state.notice.value = null;
    await expect(
      focusLoad.runFocusAction(() => {
        throw new Error("action boom");
      }),
    ).rejects.toThrow("action boom");
    expect(state.notice.value).toBeNull();

    announceMod.announced.value = { text: "Loading…", seq: 1 };
    announceMod.forgetShellNotices();
    expect(announceMod.announced.value).toBeNull();
  });

  test("Explorer watchedFolderIds and shownFolderIds exclude outside folders in Focus without clearing expandedIds", async () => {
    store.expandedIds.value = new Set([dir.id, "Outside00001", folder.id]);
    focus.setFocus([folder.id, "Usr000000001"]);
    await flush();
    expect(state.watchedFolderIds.value).toEqual([folder.id]);
    expect(store.shownFolderIds()).toEqual([folder.id]);
    expect(store.expandedIds.value.has(dir.id)).toBe(true);
    expect(store.expandedIds.value.has("Outside00001")).toBe(true);
    expect(store.visibleExpandedInFocus(folder.id, store.expandedIds.value)).toEqual([folder.id]);
  });

  test("Shell keeps .focus-on off and hides SideBar/TabBar while Focus chunk is held", async () => {
    let releaseCss!: () => void;
    cssHook = () => new Promise<void>(resolve => { releaseCss = resolve; });
    try {
      render(h(Shell, null), mount);
      await flush();
      focus.setFocus([folder.id, "Usr000000001"]);
      await flush();

      const shellEl = mount.querySelector(".shell")!;
      const deskEl = mount.querySelector(".focus-desk")!;
      expect(shellEl.className).toBe("shell wide focus-wait");
      expect(deskEl.className).toBe("focus-desk");
      expect(mount.querySelector(".side-bar")).toBeNull();

      focus.focusHead.value = () => null;
      await flush();
      expect(shellEl.className).toBe("shell wide focus");
      expect(deskEl.className).toBe("focus-desk focus-on");
      expect(mount.querySelector(".side-bar")).toBeNull();
    } finally {
      cssHook = null;
      releaseCss?.();
      await flush();
    }
  });

  test("fetchFocusNeighbours skips filling outMap once menu closes or sign-out happens while in flight", async () => {
    let release!: (res: Response) => void;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise<Response>(r => { release = r; })) as unknown as typeof fetch;
    try {
      const outMap = new Map<string, Record<string, unknown>>();
      let keep = true;
      const pending = atomsFocus.fetchFocusNeighbours(dir, folder, outMap, () => keep);
      // Simulate closing the menu or signing out before the response returns.
      keep = false;
      state.me.value = null;
      release(
        new Response(JSON.stringify({ atoms: [folder, { ...folder, id: "Fol000000002", name: "Garden" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await pending;
      expect(outMap.size).toBe(0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("runFocusAction with fallbackToUnfocused ignores failed load after visit moved on", async () => {
    let rejectCss!: (err: Error) => void;
    cssHook = () => new Promise<void>((_res, rej) => { rejectCss = rej; });
    try {
      state.notice.value = null;
      focus.setFocus([folder.id, "Usr000000001"]);
      const run = focusLoad.runFocusAction(() => {}, { fallbackToUnfocused: true });
      await flush();
      state.bumpVisit();
      rejectCss(new Error("stale css"));
      const ok = await run;
      expect(ok).toBe(false);
      expect(focus.focusOn.value).toEqual({ id: folder.id, who: "Usr000000001" });
      expect(state.notice.value).toBeNull();
    } finally {
      cssHook = null;
    }
  });

  test("fetchFocusNeighbours forces a fresh parent fetch when order is not Name ascending", async () => {
    const prefsMod = (await import(PREFS_MOD)) as { atomsOrder: { value: { by: string; dir: string } } };
    const storeMod = (await import(STORE_MOD)) as { ensureFolderLoaded: (id: string, force?: boolean) => Promise<void> };
    const prevOrder = prefsMod.atomsOrder.value;
    const prevFetch = globalThis.fetch;
    let calls = 0;
    const garden = { ...folder, id: "Fol000000002", name: "Garden", updated_at: "2026-01-02T00:00:00Z" };
    globalThis.fetch = (async () => {
      calls++;
      const list = calls === 1 ? [folder, garden] : [folder];
      return new Response(JSON.stringify({ atoms: list, next: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      prefsMod.atomsOrder.value = { by: "changed", dir: "desc" };
      await storeMod.ensureFolderLoaded(dir.id);
      expect(calls).toBe(1);
      const items = await atomsFocus.fetchFocusNeighbours(dir, folder);
      expect(calls).toBe(2);
      expect(items.map(i => i.name)).toEqual(["Renovation"]);
    } finally {
      prefsMod.atomsOrder.value = prevOrder;
      globalThis.fetch = prevFetch;
    }
  });

  test("fetchFocusNeighbours steps across multiple pages to find a sibling folder", async () => {
    const prefsMod = (await import(PREFS_MOD)) as { atomsOrder: { value: { by: string; dir: string } } };
    const prevOrder = prefsMod.atomsOrder.value;
    const prevFetch = globalThis.fetch;
    let calls = 0;
    const fileOnly = { id: "Fil000000001", name: "a.txt", type: "atom.file.text", updated_at: "2026-01-01T00:00:00Z" };
    const page2Folder = { ...folder, id: "Fol000000009", name: "Zulu", updated_at: "2026-01-02T00:00:00Z" };
    globalThis.fetch = (async () => {
      calls++;
      const payload = calls === 1 ? { atoms: [fileOnly], next: "p2" } : { atoms: [page2Folder], next: null };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      prefsMod.atomsOrder.value = { by: "name", dir: "asc" };
      const items = await atomsFocus.fetchFocusNeighbours(dir, folder);
      expect(calls).toBe(2);
      expect(items.map(i => i.name)).toEqual(["Renovation", "Zulu"]);
    } finally {
      prefsMod.atomsOrder.value = prevOrder;
      globalThis.fetch = prevFetch;
    }
  });

  test("MK9: a folder asked again for Undo keeps the rows it shows, and says it is loading where it has none yet", async () => {
    const prefsMod = (await import(PREFS_MOD)) as { atomsOrder: { value: { by: string; dir: string } } };
    const storeMod = (await import(STORE_MOD)) as {
      ensureFolderLoaded: (id: string, force?: boolean, keepShown?: boolean) => Promise<void>;
      getFolderEntry: (id: string) => { atoms: unknown[]; loading: boolean; loadingSort: boolean } | undefined;
    };
    const prevOrder = prefsMod.atomsOrder.value;
    const prevFetch = globalThis.fetch;
    let answers: (() => void)[] = [];
    globalThis.fetch = (() => new Promise<Response>(resolve => {
      answers.push(() => resolve(new Response(JSON.stringify({ atoms: [folder], next: null }), { status: 200, headers: { "content-type": "application/json" } })));
    })) as unknown as typeof fetch;
    const answerAll = async (loads: Promise<void>[]) => {
      await flush();
      for (const answer of answers) answer();
      answers = [];
      await Promise.all(loads);
    };
    const waits = (id: string) => {
      const entry = storeMod.getFolderEntry(id)!;
      return { rows: entry.atoms.length, waiting: entry.loading || entry.loadingSort };
    };
    try {
      for (const [by, id] of [["name", "Fol000000011"], ["changed", "Fol000000012"]] as const) {
        prefsMod.atomsOrder.value = { by, dir: by === "name" ? "asc" : "desc" };
        const first = storeMod.ensureFolderLoaded(id);
        const early = storeMod.ensureFolderLoaded(id, true, true);
        expect(waits(id), `${by}: the first load still runs`).toEqual({ rows: 0, waiting: true });
        await answerAll([first, early]);
        const undo = storeMod.ensureFolderLoaded(id, true, true);
        expect(waits(id), `${by}: rows are shown`).toEqual({ rows: 1, waiting: false });
        await answerAll([undo]);
        expect(waits(id)).toEqual({ rows: 1, waiting: false });
      }
    } finally {
      prefsMod.atomsOrder.value = prevOrder;
      globalThis.fetch = prevFetch;
    }
  });

  test("runFocusAction ignores chunk failure notice if navigation or sign-out happens during classifyChunkFailure", async () => {
    let releaseMe!: (res: Response) => void;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise<Response>(r => { releaseMe = r; })) as unknown as typeof fetch;
    cssHook = () => Promise.reject(new Error("chunk gone"));
    try {
      state.notice.value = null;
      const pending = focusLoad.runFocusAction(() => {});
      await flush();
      state.bumpVisit();
      releaseMe(new Response("error", { status: 500 }));
      const ok = await pending;
      expect(ok).toBe(false);
      expect(state.notice.value).toBeNull();
    } finally {
      cssHook = null;
      globalThis.fetch = prevFetch;
    }
  });

  test("resolveShortcutFocusTarget handles chosen folder, file fallback, protected folder, and unloaded choice", async () => {
    const KINDS_MOD = "../shell/kinds";
    const { resolveShortcutFocusTarget } = (await import(KINDS_MOD)) as {
      resolveShortcutFocusTarget: (
        path: readonly Record<string, unknown>[],
        cId: string | null,
        chosen: Record<string, unknown> | null,
      ) => { atom: Record<string, unknown>; path: Record<string, unknown>[] } | null;
    };
    const root = { id: "Dir000000001", name: "My Atoms", type: "atom.user.directory", updated_at: "2026-01-01T00:00:00Z" };
    const sub = { id: "Fol000000001", name: "Renovation", type: "atom.folder", parent_id: root.id, updated_at: "2026-01-01T00:00:00Z" };
    const file = { id: "Doc000000001", name: "Plan.md", type: "atom.file.markdown", parent_id: root.id, updated_at: "2026-01-01T00:00:00Z" };
    const sys = { id: "Sys000000001", name: "system", type: "atom.folder", urn: "system" };
    const vault = { id: "Vlt000000001", name: "vault", type: "atom.folder", urn: "vault", parent_id: sys.id, updated_at: "2026-01-01T00:00:00Z" };

    // Chosen focusable folder (child of standing folder) targets that folder.
    expect(resolveShortcutFocusTarget([root], sub.id, sub)).toEqual({ atom: sub, path: [root, sub] });
    // Chosen focusable folder already at end of way (Columns) keeps the same path without duplicating it.
    expect(resolveShortcutFocusTarget([root, sub], sub.id, sub)).toEqual({ atom: sub, path: [root, sub] });
    // Chosen file falls back to the standing focusable folder.
    expect(resolveShortcutFocusTarget([root], file.id, file)).toEqual({ atom: root, path: [root] });
    // Chosen protected folder falls back to the standing focusable folder (or null when standing is not focusable).
    expect(resolveShortcutFocusTarget([root], vault.id, vault)).toEqual({ atom: root, path: [root] });
    expect(resolveShortcutFocusTarget([sys], vault.id, vault)).toBeNull();
    // While chosen item is still loading (chosenId set, chosenAtom null or mismatched), returns null instead of focusing standing folder.
    expect(resolveShortcutFocusTarget([root], sub.id, null)).toBeNull();
    expect(resolveShortcutFocusTarget([root], sub.id, file)).toBeNull();
    // With nothing chosen, targets the standing focusable folder.
    expect(resolveShortcutFocusTarget([root], null, null)).toEqual({ atom: root, path: [root] });
    expect(resolveShortcutFocusTarget([sys, vault], null, null)).toBeNull();
  });

  test("motion.ts skips startViewTransition when document.hidden is true", async () => {
    const MOTION_MOD = "../shell/motion";
    const motion = (await import(MOTION_MOD)) as {
      move: (direction: "down" | "up" | "focus" | null, change: () => unknown) => void;
    };
    const docRec = fakeDoc as Record<string, unknown>;
    const prevStart = docRec.startViewTransition;
    const prevHidden = Object.getOwnPropertyDescriptor(fakeDoc, "hidden");
    const restoreCss = installShellGlobals({
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      localStorage: (globalThis as Record<string, unknown>).localStorage,
      getComputedStyle: () => ({ getPropertyValue: (prop: string) => (prop === "--push" ? "300ms" : "") }),
    });
    let vtCalls = 0;
    let visibleRan = false;
    let hiddenRan = false;
    docRec.startViewTransition = (cb: () => unknown) => {
      vtCalls++;
      void cb();
      return { finished: Promise.resolve(), skipTransition: () => {} };
    };
    try {
      // First prove a visible tab with motion enabled does call startViewTransition.
      Object.defineProperty(fakeDoc, "hidden", { value: false, configurable: true });
      motion.move("focus", () => {
        visibleRan = true;
      });
      expect(visibleRan).toBe(true);
      expect(vtCalls).toBe(1);

      // Now hide the tab: change still runs, startViewTransition is skipped.
      Object.defineProperty(fakeDoc, "hidden", { value: true, configurable: true });
      motion.move("focus", () => {
        hiddenRan = true;
      });
      expect(hiddenRan).toBe(true);
      expect(vtCalls).toBe(1);
    } finally {
      docRec.startViewTransition = prevStart;
      if (prevHidden) Object.defineProperty(fakeDoc, "hidden", prevHidden);
      else delete docRec.hidden;
      restoreCss();
    }
  });

  test("LV7: an older live refresh never overwrites rows, sort state, or clears access of a newer folder read", async () => {
    const LIVE_MOD = "../shell/live";
    const LAYOUT_MOD = "../shell/ui/layout";
    const liveMod = (await import(LIVE_MOD)) as {
      emitLiveNotice: (ev: { kind: "changed" | "reset"; atoms?: string[] }) => void;
    };
    const layoutMod = (await import(LAYOUT_MOD)) as { atomsWide: { value: boolean } };
    const prefsMod = (await import(PREFS_MOD)) as {
      atomsView: { value: string };
      atomsOrder: { value: { by: string; dir: string } };
    };
    const storeMod = (await import(STORE_MOD)) as {
      resetAtomsStore: () => void;
      expandedIds: { value: Set<string> };
      ensureFolderLoaded: (id: string, force?: boolean) => Promise<void>;
      changeOrder: (by: "name" | "changed" | "kind") => void;
      getFolderEntry: (id: string) => {
        atoms: Array<{ id: string }>;
        next: string | null;
        sortLoaded: boolean;
        failed: string | null;
        failedStatus: number;
      } | undefined;
    };

    const deferred = <T,>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>(r => { resolve = r; });
      return { promise, resolve };
    };
    const resOf = (atoms: unknown[], next: string | null = null, status = 200) =>
      new Response(JSON.stringify(status === 200 ? { atoms, next } : { error: "forbidden" }), {
        status,
        headers: { "content-type": "application/json" },
      });

    const prevFetch = globalThis.fetch;
    const prevNow = Date.now;
    const prevOrder = prefsMod.atomsOrder.value;
    const prevView = prefsMod.atomsView.value;
    const prevWide = layoutMod.atomsWide.value;
    let fakeNow = prevNow() + 10_000;
    Date.now = () => fakeNow;

    const seed = async (id: string, nextCursor: string | null) => {
      fakeNow += 1_000;
      storeMod.resetAtomsStore();
      state.me.value = { id: "u1", name: "Ada", directory: null };
      state.place.value = "atoms";
      state.atomsBin.value = false;
      state.atomsOpen.value = false;
      layoutMod.atomsWide.value = true;
      prefsMod.atomsView.value = "explorer";
      prefsMod.atomsOrder.value = { by: "name", dir: "asc" };
      state.way.value = [{ id, name: "Folder", type: "atom.folder" }];
      storeMod.expandedIds.value = new Set([id]);
      globalThis.fetch = (async () =>
        resOf([{ id: "seed", name: "seed.md", type: "atom.file.markdown" }], nextCursor)) as unknown as typeof fetch;
      await storeMod.ensureFolderLoaded(id);
    };

    try {
      // 1. Live refresh held -> collapse + reset evicts folder -> newer load commits -> older refresh resolves -> newer rows kept.
      await seed("LV7Fol000001", null);
      const old1 = deferred<Response>();
      const new1 = deferred<Response>();
      let calls1 = 0;
      globalThis.fetch = (async () => (++calls1 === 1 ? old1.promise : new1.promise)) as unknown as typeof fetch;
      liveMod.emitLiveNotice({ kind: "changed", atoms: ["LV7Fol000001"] });
      await flush();
      state.way.value = [{ id: "Other000001", name: "Other", type: "atom.folder" }];
      storeMod.expandedIds.value = new Set(["Other000001"]);
      liveMod.emitLiveNotice({ kind: "reset" });
      await flush();
      const pNew1 = storeMod.ensureFolderLoaded("LV7Fol000001");
      new1.resolve(resOf([{ id: "new1", name: "new.md", type: "atom.file.markdown" }]));
      await pNew1;
      old1.resolve(resOf([{ id: "old1", name: "old.md", type: "atom.file.markdown" }]));
      await flush();
      expect(storeMod.getFolderEntry("LV7Fol000001")?.atoms.map(a => a.id)).toEqual(["new1"]);

      // 2. Older 1-page name refresh held -> changeOrder("changed") loads whole folder -> older resolves -> sortLoaded/next/rows kept.
      await seed("LV7Fol000002", "cursor-1");
      const old2 = deferred<Response>();
      let calls2 = 0;
      globalThis.fetch = (async (input: unknown) => {
        calls2++;
        if (calls2 === 1) return old2.promise;
        if (String(input).includes("after=cursor-1")) {
          return resOf([{ id: "p2", name: "b.md", type: "atom.file.markdown" }], null);
        }
        return resOf([{ id: "p1", name: "a.md", type: "atom.file.markdown" }], "cursor-1");
      }) as unknown as typeof fetch;
      liveMod.emitLiveNotice({ kind: "changed", atoms: ["LV7Fol000002"] });
      await flush();
      storeMod.changeOrder("changed");
      await flush();
      await flush();
      old2.resolve(resOf([{ id: "old2", name: "old.md", type: "atom.file.markdown" }], "cursor-old"));
      await flush();
      const e2 = storeMod.getFolderEntry("LV7Fol000002");
      expect({ ids: e2?.atoms.map(a => a.id), sortLoaded: e2?.sortLoaded, next: e2?.next }).toEqual({
        ids: ["p1", "p2"],
        sortLoaded: true,
        next: null,
      });

      // 3. Older live refresh answers 403 after a newer load succeeded -> rows and failed=null are kept.
      await seed("LV7Fol000003", null);
      const old3 = deferred<Response>();
      const new3 = deferred<Response>();
      let calls3 = 0;
      globalThis.fetch = (async () => (++calls3 === 1 ? old3.promise : new3.promise)) as unknown as typeof fetch;
      liveMod.emitLiveNotice({ kind: "changed", atoms: ["LV7Fol000003"] });
      await flush();
      const pNew3 = storeMod.ensureFolderLoaded("LV7Fol000003", true);
      new3.resolve(resOf([{ id: "ok1", name: "ok.md", type: "atom.file.markdown" }]));
      await pNew3;
      old3.resolve(resOf([], null, 403));
      await flush();
      const e3 = storeMod.getFolderEntry("LV7Fol000003");
      expect({ ids: e3?.atoms.map(a => a.id), failed: e3?.failed, status: e3?.failedStatus }).toEqual({
        ids: ["ok1"],
        failed: null,
        status: 0,
      });

      // 4. Older quiet 200 held -> newer load gets 403 -> older 200 lands -> failure stays (rows are not put back).
      await seed("LV7Fol000004", null);
      const old4 = deferred<Response>();
      const new4 = deferred<Response>();
      let calls4 = 0;
      globalThis.fetch = (async () => (++calls4 === 1 ? old4.promise : new4.promise)) as unknown as typeof fetch;
      liveMod.emitLiveNotice({ kind: "changed", atoms: ["LV7Fol000004"] });
      await flush();
      const pNew4 = storeMod.ensureFolderLoaded("LV7Fol000004", true);
      new4.resolve(resOf([], null, 403));
      await pNew4;
      old4.resolve(resOf([{ id: "old4", name: "old.md", type: "atom.file.markdown" }]));
      await flush();
      const e4 = storeMod.getFolderEntry("LV7Fol000004");
      expect({ ids: e4?.atoms.map(a => a.id), status: e4?.failedStatus }).toEqual({
        ids: [],
        status: 403,
      });
    } finally {
      Date.now = prevNow;
      prefsMod.atomsOrder.value = prevOrder;
      prefsMod.atomsView.value = prevView;
      layoutMod.atomsWide.value = prevWide;
      globalThis.fetch = prevFetch;
      storeMod.resetAtomsStore();
    }
  });
});
