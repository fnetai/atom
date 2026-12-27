// Non-browser unit test proving `Shell` keeps the exact same element tree (<main>, active view
// node, and .frame-host) when toggling Focus through state alone, while hiding SideBar / TabBar
// and setting `.shell.focus` so `--page-start` covers toast and selection bar.
// Uses dynamic imports so root `bun check` never pulls DOM libs into server checking.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { defaultShellGlobals, installShellPage } from "./testing/shell-globals";

class FakeNode {
  nodeType: number;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  constructor(nodeType: number) { this.nodeType = nodeType; }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i === -1 ? null : (this.parentNode.childNodes[i + 1] ?? null);
  }
  appendChild(c: FakeNode): FakeNode {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  insertBefore(c: FakeNode, ref: FakeNode | null): FakeNode {
    if (ref === null) return this.appendChild(c);
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = this.childNodes.indexOf(ref);
    if (i === -1) return this.appendChild(c);
    c.parentNode = this;
    this.childNodes.splice(i, 0, c);
    return c;
  }
  removeChild(c: FakeNode): FakeNode {
    const i = this.childNodes.indexOf(c);
    if (i !== -1) { this.childNodes.splice(i, 1); c.parentNode = null; }
    return c;
  }
  remove(): void { if (this.parentNode) this.parentNode.removeChild(this); }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string) { super(3); this.data = data; }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  constructor(tag: string, ns = "http://www.w3.org/1999/xhtml") {
    super(1);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
  }
  get className(): string { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", String(v)); }
  setAttribute(k: string, v: string): void { this.attrs.set(k, String(v)); }
  setAttributeNS(_ns: string | null, k: string, v: string): void { this.attrs.set(k, String(v)); }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string): void { this.attrs.delete(k); }
  removeAttributeNS(_ns: string | null, k: string): void { this.attrs.delete(k); }
  addEventListener(): void {}
  removeEventListener(): void {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800, x: 0, y: 0 }; }
  querySelectorAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (pred(c)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(pred: (el: FakeElement) => boolean): FakeElement | null {
    return this.querySelectorAll(pred)[0] ?? null;
  }
}

let widthPx = 1280;
const mqListeners: Array<{ query: string; fn: (ev: { matches: boolean }) => void }> = [];
const matchesQuery = (query: string) => {
  if (query === "print") return false;
  if (query.includes("(hover: hover)")) return widthPx >= 700;
  const m = query.match(/min-width:\s*([\d.]+)em/);
  return m ? widthPx >= parseFloat(m[1]!) * 16 : false;
};
const setWidth = (px: number) => {
  widthPx = px;
  for (const l of mqListeners) l.fn({ matches: matchesQuery(l.query) });
};

const fakeBody = new FakeElement("body");
const fakeDoc = {
  ...(defaultShellGlobals().document as Record<string, unknown>),
  body: fakeBody,
  documentElement: new FakeElement("html"),
  head: new FakeElement("head"),
  activeElement: null,
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
  createTextNode: (text: string) => new FakeText(text),
  querySelector: () => null,
  querySelectorAll: () => [],
};

const savedExtra = new Map<string, PropertyDescriptor | undefined>();
for (const key of ["HTMLElement", "requestAnimationFrame", "cancelAnimationFrame", "sessionStorage", "location", "history"] as const) {
  savedExtra.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
}

const defaults = defaultShellGlobals();
const restoreGlobals = installShellPage({
  window: {
    ...(defaults.window as Record<string, unknown>),
    matchMedia: (query: string) => ({
      get matches() { return matchesQuery(query); },
      addEventListener: (type: string, fn: (ev: { matches: boolean }) => void) => {
        if (type === "change") mqListeners.push({ query, fn });
      },
      removeEventListener: () => {},
    }),
    location: { pathname: "/atoms/f1", search: "", hash: "", origin: "http://localhost:4280" },
    history: { state: { pos: 0 }, scrollRestoration: "manual", pushState() {}, replaceState() {}, back() {}, go() {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  },
  document: fakeDoc,
});

Object.defineProperty(globalThis, "HTMLElement", { value: FakeElement, configurable: true, writable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", { value: (fn: () => void) => (fn(), 1), configurable: true, writable: true });
Object.defineProperty(globalThis, "cancelAnimationFrame", { value: () => {}, configurable: true, writable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, configurable: true, writable: true });
Object.defineProperty(globalThis, "location", { value: { pathname: "/atoms/f1", search: "", hash: "", origin: "http://localhost:4280" }, configurable: true, writable: true });
Object.defineProperty(globalThis, "history", { value: { state: { pos: 0 }, scrollRestoration: "manual", pushState() {}, replaceState() {}, back() {}, go() {} }, configurable: true, writable: true });

afterAll(() => {
  restoreGlobals();
  for (const [key, desc] of savedExtra) {
    if (desc !== undefined) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

const PREACT_MOD = "preact";
const SHELL_MOD = "../shell/views/shell";
const FOCUS_MOD = "../shell/focus";
const STATE_MOD = "../shell/state";
const STALE_MOD = "../shell/stale-build";

type Sig<T> = { value: T };

const { h, render } = (await import(PREACT_MOD)) as {
  h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
  render: (vnode: unknown, parent: unknown) => void;
};
const { Shell } = (await import(SHELL_MOD)) as { Shell: () => unknown };
const focus = (await import(FOCUS_MOD)) as {
  setFocus: (pair: readonly [string, string] | null) => void;
  focusShown: Sig<boolean>;
  focusHead: Sig<unknown>;
};
const state = (await import(STATE_MOD)) as {
  told: Sig<boolean>;
  me: Sig<{ id: string; name: string; directory: string | null } | null>;
  place: Sig<string>;
  atomsBin: Sig<boolean>;
  opened: Sig<Record<string, unknown> | null>;
  way: Sig<Array<{ id: string; name: string; type: string }>>;
  forget: () => void;
};
const staleBuild = (await import(STALE_MOD)) as {
  updateReloadNeeded: Sig<boolean>;
};

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const hasClass = (el: FakeElement, cls: string) => el.className.split(/\s+/).includes(cls);

let mount!: FakeElement;

beforeEach(() => {
  fakeBody.childNodes.length = 0;
  mount = new FakeElement("div");
  fakeBody.appendChild(mount);
  state.forget();
  staleBuild.updateReloadNeeded.value = false;
  focus.setFocus(null);
  focus.focusHead.value = () => null;
  state.told.value = true;
  state.me.value = { id: "u1", name: "Ada", directory: "dir-u1" };
  state.place.value = "atoms";
  state.atomsBin.value = false;
  state.way.value = [
    { id: "dir-u1", name: "My Atoms", type: "atom.user.directory" },
    { id: "f1", name: "Renovation", type: "atom.folder" },
  ];
  setWidth(1280);
});

describe("Shell Focus wrapper keeps exact element tree", () => {
  test("desktop: toggles .shell.focus and hides SideBar while preserving exact <main>, .focus-desk, .focus-sheet, view node, and .frame-host", async () => {
    render(h(Shell, null), mount);
    await flush();

    const shellEl = mount.querySelector(el => hasClass(el, "shell"))!;
    const mainEl = mount.querySelector(el => el.tagName === "MAIN")!;
    const deskEl = mount.querySelector(el => hasClass(el, "focus-desk"))!;
    const sheetEl = mount.querySelector(el => hasClass(el, "focus-sheet"))!;
    const frameHost = mount.querySelector(el => el.getAttribute("data-frame-host") === "1")!;
    const rowOrViewNode = sheetEl.childNodes[0] as FakeElement;

    expect(shellEl.className).toBe("shell wide");
    expect(deskEl.className).toBe("focus-desk");
    expect(mount.querySelector(el => hasClass(el, "side-bar"))).not.toBeNull();

    // Enter Focus through state alone.
    focus.setFocus(["f1", "u1"]);
    await flush();
    expect(focus.focusShown.value).toBe(true);
    expect(shellEl.className).toBe("shell wide focus");
    expect(deskEl.className).toBe("focus-desk focus-on");
    expect(deskEl.getAttribute("data-focus-active")).toBe("1");
    expect(mount.querySelector(el => hasClass(el, "side-bar"))).toBeNull();
    expect(mount.querySelector(el => el.tagName === "MAIN")).toBe(mainEl);
    expect(mount.querySelector(el => hasClass(el, "focus-desk"))).toBe(deskEl);
    expect(mount.querySelector(el => hasClass(el, "focus-sheet"))).toBe(sheetEl);
    expect(mount.querySelector(el => el.getAttribute("data-frame-host") === "1")).toBe(frameHost);
    expect(sheetEl.childNodes[0]).toBe(rowOrViewNode);

    // Leave Focus through state alone.
    focus.setFocus(null);
    await flush();
    expect(shellEl.className).toBe("shell wide");
    expect(deskEl.className).toBe("focus-desk");
    expect(deskEl.getAttribute("data-focus-active")).toBeNull();
    expect(mount.querySelector(el => hasClass(el, "side-bar"))).not.toBeNull();
    expect(mount.querySelector(el => el.tagName === "MAIN")).toBe(mainEl);
    expect(mount.querySelector(el => hasClass(el, "focus-desk"))).toBe(deskEl);
    expect(mount.querySelector(el => hasClass(el, "focus-sheet"))).toBe(sheetEl);
    expect(mount.querySelector(el => el.getAttribute("data-frame-host") === "1")).toBe(frameHost);
    expect(sheetEl.childNodes[0]).toBe(rowOrViewNode);
  });

  test("phone: toggles .shell.narrow.focus and hides TabBar while preserving exact <main>, .focus-desk, .focus-sheet, and .frame-host", async () => {
    setWidth(390);
    render(h(Shell, null), mount);
    await flush();

    const shellEl = mount.querySelector(el => hasClass(el, "shell"))!;
    const mainEl = mount.querySelector(el => el.tagName === "MAIN")!;
    const deskEl = mount.querySelector(el => hasClass(el, "focus-desk"))!;
    const sheetEl = mount.querySelector(el => hasClass(el, "focus-sheet"))!;
    const frameHost = mount.querySelector(el => el.getAttribute("data-frame-host") === "1")!;

    expect(shellEl.className).toBe("shell narrow");
    expect(mount.querySelector(el => hasClass(el, "tab-bar"))).not.toBeNull();

    focus.setFocus(["f1", "u1"]);
    await flush();
    expect(shellEl.className).toBe("shell narrow focus");
    expect(deskEl.className).toBe("focus-desk focus-on");
    expect(mount.querySelector(el => hasClass(el, "tab-bar"))).toBeNull();
    expect(mount.querySelector(el => el.tagName === "MAIN")).toBe(mainEl);
    expect(mount.querySelector(el => hasClass(el, "focus-desk"))).toBe(deskEl);
    expect(mount.querySelector(el => hasClass(el, "focus-sheet"))).toBe(sheetEl);
    expect(mount.querySelector(el => el.getAttribute("data-frame-host") === "1")).toBe(frameHost);

    focus.setFocus(null);
    await flush();
    expect(shellEl.className).toBe("shell narrow");
    expect(deskEl.className).toBe("focus-desk");
    expect(mount.querySelector(el => hasClass(el, "tab-bar"))).not.toBeNull();
  });

  test("keeps update banner and view subtree DOM nodes with zero removals or re-insertions across Focus toggle", async () => {
    staleBuild.updateReloadNeeded.value = true;

    render(h(Shell, null), mount);
    await flush();

    const mainEl = mount.querySelector(el => el.tagName === "MAIN")!;
    const updateBannerEl = mount.querySelector(el => el.getAttribute("data-update-reload") === "1")!;
    const bannerEl = updateBannerEl.querySelector(el => hasClass(el, "banner"))!;
    const deskEl = mount.querySelector(el => hasClass(el, "focus-desk"))!;
    const sheetEl = mount.querySelector(el => hasClass(el, "focus-sheet"))!;
    const viewNode = sheetEl.childNodes[0] as FakeElement;
    const frameHost = mount.querySelector(el => el.getAttribute("data-frame-host") === "1")!;

    const mutations: string[] = [];
    const wrap = (el: FakeElement, name: string) => {
      const origAppend = el.appendChild.bind(el);
      const origInsert = el.insertBefore.bind(el);
      const origRemove = el.removeChild.bind(el);
      el.appendChild = (c: FakeNode) => {
        mutations.push(`${name}:append`);
        return origAppend(c);
      };
      el.insertBefore = (c: FakeNode, ref: FakeNode | null) => {
        mutations.push(`${name}:insert`);
        return origInsert(c, ref);
      };
      el.removeChild = (c: FakeNode) => {
        mutations.push(`${name}:remove`);
        return origRemove(c);
      };
    };
    wrap(mainEl, "main");
    wrap(deskEl, "desk");
    wrap(sheetEl, "sheet");

    // Enter Focus: update banner, desk, sheet, view node, and frame-host stay identical with zero DOM churn.
    focus.setFocus(["f1", "u1"]);
    await flush();
    expect(mount.querySelector(el => el.getAttribute("data-update-reload") === "1")).toBe(updateBannerEl);
    expect(updateBannerEl.querySelector(el => hasClass(el, "banner"))).toBe(bannerEl);
    expect(mount.querySelector(el => hasClass(el, "focus-desk"))).toBe(deskEl);
    expect(mount.querySelector(el => hasClass(el, "focus-sheet"))).toBe(sheetEl);
    expect(sheetEl.childNodes[0]).toBe(viewNode);
    expect(mount.querySelector(el => el.getAttribute("data-frame-host") === "1")).toBe(frameHost);
    expect(mutations).toEqual([]);

    // Leave Focus: still identical with zero DOM churn.
    focus.setFocus(null);
    await flush();
    expect(mount.querySelector(el => el.getAttribute("data-update-reload") === "1")).toBe(updateBannerEl);
    expect(updateBannerEl.querySelector(el => hasClass(el, "banner"))).toBe(bannerEl);
    expect(mount.querySelector(el => hasClass(el, "focus-desk"))).toBe(deskEl);
    expect(mount.querySelector(el => hasClass(el, "focus-sheet"))).toBe(sheetEl);
    expect(sheetEl.childNodes[0]).toBe(viewNode);
    expect(mount.querySelector(el => el.getAttribute("data-frame-host") === "1")).toBe(frameHost);
    expect(mutations).toEqual([]);
  });

  test("keeps .focus-on off and hides SideBar until focusHead is loaded, then keeps sheet and view node identity when header mounts", async () => {
    focus.focusHead.value = null;
    render(h(Shell, null), mount);
    await flush();

    const shellEl = mount.querySelector(el => hasClass(el, "shell"))!;
    const mainEl = mount.querySelector(el => el.tagName === "MAIN")!;
    const deskEl = mount.querySelector(el => hasClass(el, "focus-desk"))!;
    const sheetEl = mount.querySelector(el => hasClass(el, "focus-sheet"))!;
    const viewNode = sheetEl.childNodes[0] as FakeElement;
    const frameHost = mount.querySelector(el => el.getAttribute("data-frame-host") === "1")!;

    const sheetMutations: string[] = [];
    const origRemove = sheetEl.removeChild.bind(sheetEl);
    const origMainRemove = mainEl.removeChild.bind(mainEl);
    sheetEl.removeChild = (c: FakeNode) => {
      sheetMutations.push("sheet:remove");
      return origRemove(c);
    };
    mainEl.removeChild = (c: FakeNode) => {
      sheetMutations.push("main:remove");
      return origMainRemove(c);
    };

    focus.setFocus(["f1", "u1"]);
    await flush();
    expect(shellEl.className).toBe("shell wide focus-wait");
    expect(deskEl.className).toBe("focus-desk");
    expect(mount.querySelector(el => hasClass(el, "side-bar"))).toBeNull();

    focus.focusHead.value = () => h("header", { class: "focus-head" });
    await flush();
    expect(shellEl.className).toBe("shell wide focus");
    expect(deskEl.className).toBe("focus-desk focus-on");
    expect(mount.querySelector(el => hasClass(el, "focus-head"))).not.toBeNull();
    expect(mount.querySelector(el => hasClass(el, "focus-sheet"))).toBe(sheetEl);
    expect(sheetEl.childNodes[0]).toBe(viewNode);
    expect(mount.querySelector(el => el.getAttribute("data-frame-host") === "1")).toBe(frameHost);
    expect(sheetMutations).toEqual([]);
  });

  test("standaloneApp on Atoms is wrapped inside Focus desk/sheet; outside Atoms it stays unfocused", async () => {
    render(h(Shell, null), mount);
    await flush();
    const shellEl = mount.querySelector(el => hasClass(el, "shell"))!;
    const deskEl = mount.querySelector(el => hasClass(el, "focus-desk"))!;
    focus.setFocus(["f1", "u1"]);
    await flush();
    expect(shellEl.className).toBe("shell wide focus");

    state.opened.value = {
      embedded: false,
      app: { id: "app-1", scope: "s", name: "App", version: "1.0.0", grants: [] },
      atom: { id: "f1", name: "Renovation", type: "atom.folder" },
      back: "Renovation",
      frame: "http://localhost:4280/f",
      token: "tok",
    };
    await flush();
    expect(shellEl.className).toBe("shell wide focus");
    expect(deskEl.className).toBe("focus-desk focus-on");
    expect(mount.querySelector(el => hasClass(el, "side-bar"))).toBeNull();

    state.place.value = "home";
    await flush();
    expect(shellEl.className).toBe("shell wide");
    expect(mount.querySelector(el => hasClass(el, "side-bar"))).not.toBeNull();

    state.place.value = "atoms";
    state.opened.value = null;
    await flush();
    expect(shellEl.className).toBe("shell wide focus");
  });
});
