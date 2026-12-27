// Non-browser unit tests for the Focus UI part (`src/shell/ui/focus.tsx`) and `motion.ts` "focus" kind.
// Checks lazy neighbour loading, menu selection, Escape safety, Leave Focus, DOM node identity
// across active toggles, zero domain imports, and zero presence in Home's entry chunk.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultShellGlobals, installShellPage } from "./testing/shell-globals";

// Minimal in-memory DOM node tree sufficient for Preact `render()` and event dispatch.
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
      if (fakeDoc.activeElement !== null && child.contains(fakeDoc.activeElement)) {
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
  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string) {
    super(3);
    this.data = data;
  }
}

function matchesCss(el: FakeElement, selector: string): boolean {
  const s = selector.trim();
  const attrRe = /\[([a-z-]+)(?:="([^"]*)")?\]/gi;
  const attrs = [...s.matchAll(attrRe)];
  if (attrs.length > 0) {
    const rest = s.replace(attrRe, "").trim();
    if (rest.startsWith(".")) {
      if (!(el.getAttribute("class") ?? "").split(/\s+/).includes(rest.slice(1))) return false;
    } else if (rest !== "" && el.tagName !== rest.toUpperCase()) {
      return false;
    }
    return attrs.every(m => (m[2] !== undefined ? el.getAttribute(m[1]!) === m[2] : el.attrs.has(m[1]!)));
  }
  if (s.startsWith(".")) return (el.getAttribute("class") ?? "").split(/\s+/).includes(s.slice(1));
  return el.tagName === s.toUpperCase();
}

type Listener = (ev: Record<string, unknown>) => void;

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  attrs = new Map<string, string>();
  listeners = new Map<string, Set<Listener>>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  offsetWidth = 220;
  offsetHeight = 160;
  constructor(tag: string, ns = "http://www.w3.org/1999/xhtml") {
    super(1);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", String(v));
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  removeAttributeNS(_ns: string | null, name: string): void {
    this.attrs.delete(name);
  }
  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }
  getBoundingClientRect() {
    return { left: 20, top: 20, right: 220, bottom: 64, width: 200, height: 44, x: 20, y: 20 };
  }
  get open(): boolean {
    return this.attrs.has("open");
  }
  showModal(): void {
    this.setAttribute("open", "");
    const target =
      this.querySelector(el => (el.getAttribute("class") ?? "").split(/\s+/).includes("atom-phone-sheet-close")) ??
      this.querySelector(el => el.tagName === "BUTTON") ??
      this;
    target.focus();
  }
  close(): void {
    this.removeAttribute("open");
  }
    focus(): void {
    if (this.tagName === "H1") {
      const prop = (this as unknown as { tabIndex?: number }).tabIndex;
      const attr = this.getAttribute("tabindex") ?? this.getAttribute("tabIndex");
      if (prop !== -1 && attr !== "-1") return;
    }
    fakeDoc.activeElement = this;
    for (const fn of [...(winListeners.get("doc:focusin") ?? [])]) {
      fn({ type: "focusin", target: this, currentTarget: fakeDoc, preventDefault() {}, stopPropagation() {} });
    }
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur instanceof FakeElement) {
      if (selector.includes('[role="menu"]') && cur.getAttribute("role") === "menu") return cur;
      if (selector.startsWith(".") && (cur.getAttribute("class") ?? "").split(/\s+/).includes(selector.slice(1))) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  dispatch(type: string, extra: Record<string, unknown> = {}): void {
    const ev = { type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...extra };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn.call(this, ev);
    if (this.parentNode instanceof FakeElement) this.parentNode.dispatch(type, extra);
  }
  get textContent(): string {
    return this.childNodes.map(c => (c instanceof FakeText ? c.data : (c as FakeElement).textContent)).join("");
  }
  querySelectorAll(pred: ((el: FakeElement) => boolean) | string): FakeElement[] {
    const fn: (el: FakeElement) => boolean =
      typeof pred === "string"
        ? el => {
            if (pred.includes("menuitem")) {
              const role = el.getAttribute("role");
              return role === "menuitem" || role === "menuitemcheckbox";
            }
            if (pred.startsWith(".")) return (el.getAttribute("class") ?? "").split(/\s+/).includes(pred.slice(1));
            return el.tagName === pred.toUpperCase();
          }
        : pred;
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (fn(c)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(pred: ((el: FakeElement) => boolean) | string): FakeElement | null {
    if (typeof pred === "string") return this.querySelectorByCss(pred);
    return this.querySelectorAll(pred)[0] ?? null;
  }
  querySelectorByCss(selector: string): FakeElement | null {
    const parts = selector.split(",");
    return this.querySelector(el => parts.some(part => matchesCss(el, part)));
  }
}

const fakeBody = new FakeElement("body");
const winListeners = new Map<string, Set<Listener>>();
let viewTransitions = 0;
let lastDataMove: string | undefined;

const fakeDocElement = new FakeElement("html");
const fakeDoc = {
  ...(defaultShellGlobals().document as Record<string, unknown>),
  body: fakeBody,
  documentElement: fakeDocElement,
  activeElement: null as FakeElement | null,
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
  createTextNode: (text: string) => new FakeText(text),
  addEventListener: (type: string, fn: Listener) => {
    let set = winListeners.get(`doc:${type}`);
    if (!set) {
      set = new Set();
      winListeners.set(`doc:${type}`, set);
    }
    set.add(fn);
  },
  removeEventListener: (type: string, fn: Listener) => {
    winListeners.get(`doc:${type}`)?.delete(fn);
  },
  startViewTransition: (cb: () => unknown) => {
    viewTransitions++;
    lastDataMove = fakeDocElement.dataset.move;
    void cb();
    return { finished: Promise.resolve(), skipTransition() {} };
  },
  querySelector: (s: string) => fakeBody.querySelectorByCss(s),
  querySelectorAll: (s: string) => (s.startsWith(".") ? fakeBody.querySelectorAll(el => (el.getAttribute("class") ?? "").split(/\s+/).includes(s.slice(1))) : []),
};

const savedExtra = new Map<string, PropertyDescriptor | undefined>();
for (const key of ["HTMLElement", "requestAnimationFrame", "cancelAnimationFrame"] as const) {
  savedExtra.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
}

let viewportWide = true;
const widthMediaEntries: Array<{ mql: { matches: boolean }; listeners: Set<Listener> }> = [];
function setViewportWide(wide: boolean): void {
  viewportWide = wide;
  for (const entry of widthMediaEntries) {
    entry.mql.matches = wide;
    for (const fn of [...entry.listeners]) fn({ matches: wide });
  }
}

const defaults = defaultShellGlobals();
const restoreGlobals = installShellPage({
  window: {
    ...(defaults.window as Record<string, unknown>),
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: (q: string) => {
      const isWidth = q.includes("min-width") && !q.includes("print");
      const listeners = new Set<Listener>();
      const mql = {
        matches: isWidth ? viewportWide : false,
        addEventListener: (_type: string, fn: Listener) => {
          listeners.add(fn);
        },
        removeEventListener: (_type: string, fn: Listener) => {
          listeners.delete(fn);
        },
      };
      if (isWidth) widthMediaEntries.push({ mql, listeners });
      return mql;
    },
    addEventListener: (type: string, fn: Listener) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: Listener) => {
      winListeners.get(type)?.delete(fn);
    },
  },
  document: fakeDoc,
  getComputedStyle: () => ({ getPropertyValue: (name: string) => (name === "--push" ? "300ms" : "") }),
});

Object.defineProperty(globalThis, "HTMLElement", { value: FakeElement, configurable: true, writable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", { value: (fn: () => void) => (fn(), 1), configurable: true, writable: true });
Object.defineProperty(globalThis, "cancelAnimationFrame", { value: () => {}, configurable: true, writable: true });

afterAll(() => {
  restoreGlobals();
  for (const [key, desc] of savedExtra) {
    if (desc !== undefined) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

const PREACT_MOD = "preact";
const FOCUS_UI_MOD = "../shell/ui/focus";
const MOTION_MOD = "../shell/motion";
const LAYOUT_MOD = "../shell/ui/layout";

const { h, render } = (await import(PREACT_MOD)) as {
  h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
  render: (vnode: unknown, parent: unknown) => void;
};
const { Focus } = (await import(FOCUS_UI_MOD)) as {
  Focus: (props: Record<string, unknown>) => unknown;
};
const motion = (await import(MOTION_MOD)) as {
  move: (direction: "down" | "up" | "focus" | null, change: () => unknown) => void;
};
const layout = (await import(LAYOUT_MOD)) as {
  columns: { value: boolean };
};

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const dispatchDocKey = (key: string) => {
  const ev = { type: "keydown", key, code: key, preventDefault() {}, stopPropagation() {}, target: fakeBody };
  for (const fn of [...(winListeners.get("doc:keydown") ?? [])]) fn(ev);
  for (const fn of [...(winListeners.get("keydown") ?? [])]) fn(ev);
};

let mount!: FakeElement;

beforeEach(() => {
  setViewportWide(true);
  fakeBody.childNodes.length = 0;
  mount = new FakeElement("div");
  fakeBody.appendChild(mount);
  fakeDoc.activeElement = null;
  viewTransitions = 0;
  lastDataMove = undefined;
});

describe("Focus UI part (domain-agnostic) and motion kind", () => {
  test("renders plain heading without neighbours and never imports atom/domain modules", () => {
    const src = readFileSync(join(import.meta.dir, "..", "shell", "ui", "focus.tsx"), "utf8");
    expect(src).not.toMatch(/from "\.\.\/(atoms|address|state|kinds|names|api|session|changing)/);

    render(h(Focus as any, { active: true, name: "Quarterly review", onLeave: () => {} }, h("p", { class: "body" }, "Notes")), mount as any);
    const title = mount.querySelector(el => el.tagName === "H1");
    expect(title?.textContent).toBe("Quarterly review");
    // Plain heading wraps name in <bdi dir="auto">.
    expect(title?.querySelector("bdi")?.getAttribute("dir")).toBe("auto");
    expect(title?.querySelector("bdi")?.textContent).toBe("Quarterly review");
    expect(mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")).toBeNull();
    expect(mount.querySelector(el => el.getAttribute("class")?.includes("focus-leave") === true)).not.toBeNull();
  });

  test("loads neighbours lazily on press, handles choose/showAll, and Escape never leaves Focus", async () => {
    let calls = 0;
    const chosen: string[] = [];
    let showedAll = 0;
    let left = 0;

    render(
      h(
        Focus as any,
        {
          active: true,
          name: "Chapter 4 — Optics",
          neighbours: async () => {
            calls++;
            return [
              { id: "ch3", name: "Chapter 3 — Waves" },
              { id: "ch4", name: "Chapter 4 — Optics", current: true },
              { id: "ch5", name: "Chapter 5 — Quantum" },
            ];
          },
          showAll: { label: "Show all chapters", onSelect: () => { showedAll++; } },
          onChoose: (id: string) => { chosen.push(id); },
          onLeave: () => { left++; },
        },
        h("p", { class: "body" }, "Chapter body"),
      ),
      mount as any,
    );

    // Never asked on mount.
    expect(calls).toBe(0);

    // Pressing title button loads neighbours and opens menu (with <bdi dir="auto"> on button title & neighbours).
    const btn = mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")!;
    expect(btn.querySelector("bdi")?.getAttribute("dir")).toBe("auto");
    expect(btn.querySelector("bdi")?.textContent).toBe("Chapter 4 — Optics");
    btn.dispatch("click");
    await flush();
    expect(calls).toBe(1);
    const menuItems = mount.querySelectorAll(el => el.getAttribute("role")?.startsWith("menuitem") === true);
    expect(menuItems.every(el => el.querySelector("bdi")?.getAttribute("dir") === "auto")).toBe(true);
    expect(menuItems.map(el => el.textContent.trim())).toEqual([
      "Chapter 3 — Waves",
      "Chapter 4 — Optics",
      "Chapter 5 — Quantum",
      "Show all chapters",
    ]);

    // Escape closes the menu and NEVER calls onLeave.
    dispatchDocKey("Escape");
    await flush();
    expect(left).toBe(0);
    expect(mount.querySelectorAll(el => el.getAttribute("role")?.startsWith("menuitem") === true).length).toBe(0);

    // Open again and choose Chapter 5.
    btn.dispatch("click");
    await flush();
    const ch5 = mount.querySelector(el => el.getAttribute("role") === "menuitemcheckbox" && el.textContent.includes("Chapter 5 — Quantum"))!;
    ch5.dispatch("click");
    await flush();
    expect(chosen).toEqual(["ch5"]);

    // Open again and choose Show all chapters.
    btn.dispatch("click");
    await flush();
    const allBtn = mount.querySelector(el => el.getAttribute("role") === "menuitem" && el.textContent.includes("Show all chapters"))!;
    allBtn.dispatch("click");
    await flush();
    expect(showedAll).toBe(1);

    // Pressing Leave Focus calls onLeave.
    const leaveBtn = mount.querySelector(el => (el.getAttribute("class") ?? "").includes("focus-leave"))!;
    leaveBtn.dispatch("click");
    expect(left).toBe(1);
  });

  test("preserves exact .focus-sheet and inner child node objects when toggling active", () => {
    render(h(Focus as any, { active: false, name: "Chapter 4" }, h("div", { class: "inner" }, "Keep me")), mount as any);
    const sheetBefore = mount.querySelector(el => el.getAttribute("class") === "focus-sheet")!;
    const innerBefore = mount.querySelector(el => el.getAttribute("class") === "inner")!;

    render(h(Focus as any, { active: true, name: "Chapter 4", onLeave: () => {} }, h("div", { class: "inner" }, "Keep me")), mount as any);
    expect(mount.querySelector(el => el.getAttribute("class") === "focus-sheet")).toBe(sheetBefore);
    expect(mount.querySelector(el => el.getAttribute("class") === "inner")).toBe(innerBefore);

    render(h(Focus as any, { active: false, name: "Chapter 4" }, h("div", { class: "inner" }, "Keep me")), mount as any);
    expect(mount.querySelector(el => el.getAttribute("class") === "focus-sheet")).toBe(sheetBefore);
    expect(mount.querySelector(el => el.getAttribute("class") === "inner")).toBe(innerBefore);
  });

  test("neighbours failure shows a disabled line and retries; empty without showAll becomes plain heading; reopen clears stale items", async () => {
    let calls = 0;
    let mode: "fail" | "ok" | "pending" | "empty" = "fail";
    let release!: (list: Array<{ id: string; name: string; current?: boolean }>) => void;

    render(
      h(
        Focus as any,
        {
          active: true,
          name: "Chapter 4 — Optics",
          neighbours: () => {
            calls++;
            if (mode === "fail") return Promise.reject(new Error("boom"));
            if (mode === "pending") return new Promise(r => { release = r; });
            if (mode === "empty") return Promise.resolve([]);
            return Promise.resolve([{ id: "ch4", name: "Chapter 4 — Optics", current: true }]);
          },
          onLeave: () => {},
        },
        h("p", { class: "body" }, "Body"),
      ),
      mount as any,
    );

    const btn = mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")!;

    // First press fails (focus on title button, matching real browser click): menu says so instead of pretending empty.
    btn.focus();
    btn.dispatch("click");
    await flush();
    expect(calls).toBe(1);
    const failItems = mount.querySelectorAll(el => el.getAttribute("role")?.startsWith("menuitem") === true);
    expect(failItems.map(el => el.textContent.trim())).toEqual(["Couldn’t load this list."]);
    expect(failItems[0]!.getAttribute("aria-disabled")).toBe("true");

    // Close and retry: asks again and succeeds.
    dispatchDocKey("Escape");
    await flush();
    mode = "ok";
    btn.dispatch("click");
    await flush();
    expect(calls).toBe(2);
    expect(mount.querySelectorAll(el => el.getAttribute("role")?.startsWith("menuitem") === true).map(el => el.textContent.trim())).toEqual(["Chapter 4 — Optics"]);

    // Close and reopen with a pending promise: old items are cleared first (shows Loading…).
    dispatchDocKey("Escape");
    await flush();
    mode = "pending";
    btn.dispatch("click");
    await flush();
    expect(calls).toBe(3);
    expect(mount.querySelectorAll(el => el.getAttribute("role")?.startsWith("menuitem") === true).map(el => el.textContent.trim())).toEqual(["Loading…"]);
    release([]);
    await flush();

    // Empty list without showAll drops the menu button to a plain h1 and keeps focus on it when focus stayed in menu/title.
    expect(mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")).toBeNull();
    const h1 = mount.querySelector(el => el.tagName === "H1")!;
    expect(h1.textContent).toBe("Chapter 4 — Optics");
    expect(fakeDoc.activeElement).toBe(h1);

    // Re-rendering with a new inline neighbours arrow keeps knownEmpty (button does not flicker back).
    render(
      h(
        Focus as any,
        {
          active: true,
          name: "Chapter 4 — Optics",
          neighbours: () => Promise.resolve([{ id: "ch4", name: "Chapter 4 — Optics", current: true }]),
          onLeave: () => {},
        },
        h("p", { class: "body" }, "Body"),
      ),
      mount as any,
    );
    await flush();
    expect(mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")).toBeNull();

    // Changing name/menuKey resets knownEmpty so a fresh button appears.
    let releaseLate!: (list: Array<{ id: string; name: string }>) => void;
    render(
      h(
        Focus as any,
        {
          active: true,
          name: "Chapter 5 — Quantum",
          neighbours: () => new Promise(r => { releaseLate = r; }),
          onLeave: () => {},
        },
        h("p", { class: "body" }, "Body"),
      ),
      mount as any,
    );
    await flush();
    const btn2 = mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")!;
    expect(btn2).not.toBeNull();

    // If the person moved focus elsewhere while neighbours() was pending, empty result must NOT steal focus.
    btn2.dispatch("click");
    await flush();
    const leaveBtn = mount.querySelector(el => (el.getAttribute("class") ?? "").includes("focus-leave"))!;
    leaveBtn.focus();
    releaseLate([]);
    await flush();
    expect(mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")).toBeNull();
    expect(fakeDoc.activeElement).toBe(leaveBtn);
  });

  test("changing menuKey closes an open menu and ignores stale empty neighbour results", async () => {
    let releaseA!: (list: Array<{ id: string; name: string; current?: boolean }>) => void;
    const renderChapter = (name: string, menuKey: string, neighbours: () => Promise<Array<{ id: string; name: string; current?: boolean }>>) =>
      render(
        h(
          Focus as any,
          { active: true, name, menuKey, neighbours, onLeave: () => {} },
          h("p", { class: "body" }, "Body"),
        ),
        mount as any,
      );

    renderChapter("Chapter 4 — Optics", "ch4", () => new Promise(r => { releaseA = r; }));
    const btnA = mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")!;
    btnA.focus();
    btnA.dispatch("click");
    await flush();
    expect(mount.querySelectorAll(el => el.getAttribute("role")?.startsWith("menuitem") === true).map(el => el.textContent.trim())).toEqual(["Loading…"]);

    // Switching to Chapter 5 while Chapter 4's request is in flight closes the menu immediately.
    renderChapter("Chapter 5 — Quantum", "ch5", () => Promise.resolve([{ id: "ch5", name: "Chapter 5 — Quantum", current: true }]));
    await flush();
    expect(mount.querySelector('[role="menu"]')).toBeNull();
    expect(mount.querySelectorAll(el => el.getAttribute("role")?.startsWith("menuitem") === true).length).toBe(0);

    // Chapter 4's late empty list must NOT stamp Chapter 5 as empty.
    releaseA([]);
    await flush();
    const btnB = mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")!;
    expect(btnB).not.toBeNull();
    expect(btnB.getAttribute("aria-expanded")).toBe("false");

    // Chapter 5's own menu still opens normally.
    btnB.dispatch("click");
    await flush();
    expect(mount.querySelectorAll(el => el.getAttribute("role")?.startsWith("menuitem") === true).map(el => el.textContent.trim())).toEqual(["Chapter 5 — Quantum"]);
  });

  test("phone dialog empty list moves focus to h1 after unmount, while an unrelated open dialog still blocks", async () => {
    setViewportWide(false);
    await flush();

    let releasePhone!: (list: Array<{ id: string; name: string }>) => void;
    render(
      h(
        Focus as any,
        {
          active: true,
          name: "Chapter 4 — Optics",
          menuKey: "phone-ch4",
          neighbours: () => new Promise(r => { releasePhone = r; }),
          onLeave: () => {},
        },
        h("p", { class: "body" }, "Body"),
      ),
      mount as any,
    );

    const btn = mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")!;
    btn.focus();
    btn.dispatch("click");
    await flush();

    const phoneDlg = fakeDoc.querySelector("dialog[open]")!;
    expect(phoneDlg).not.toBeNull();
    expect(phoneDlg.getAttribute("class")).toBe("atom-phone-sheet");
    expect(phoneDlg.contains(fakeDoc.activeElement)).toBe(true);

    // When the empty list resolves, the phone dialog unmounts and focus moves onto the plain h1.
    releasePhone([]);
    await flush();
    expect(fakeDoc.querySelector("dialog[open]")).toBeNull();
    expect(mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")).toBeNull();
    const h1 = mount.querySelector(el => el.tagName === "H1")!;
    expect(h1.textContent).toBe("Chapter 4 — Optics");
    expect(fakeDoc.activeElement).toBe(h1);

    // With an unrelated open dialog present when the empty list arrives, focus is not stolen from it.
    let releaseBlocked!: (list: Array<{ id: string; name: string }>) => void;
    render(
      h(
        Focus as any,
        {
          active: true,
          name: "Chapter 5 — Quantum",
          menuKey: "phone-ch5",
          neighbours: () => new Promise(r => { releaseBlocked = r; }),
          onLeave: () => {},
        },
        h("p", { class: "body" }, "Body"),
      ),
      mount as any,
    );
    await flush();
    const btn2 = mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")!;
    btn2.focus();
    btn2.dispatch("click");
    await flush();

    const otherDlg = new FakeElement("dialog");
    const otherBtn = new FakeElement("button");
    otherDlg.appendChild(otherBtn);
    fakeBody.appendChild(otherDlg);
    otherDlg.showModal();
    expect(fakeDoc.activeElement).toBe(otherBtn);

    releaseBlocked([]);
    await flush();
    expect(mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")).toBeNull();
    expect(mount.querySelector("dialog[open]")).toBeNull();
    expect(fakeDoc.activeElement).toBe(otherBtn);
  });

  test("desktop: held neighbour list moves focus to checked item on resolve, to first enabled item on reject, and never steals moved focus", async () => {
    setViewportWide(true);
    let resolveList!: (list: Array<{ id: string; name: string; current?: boolean }>) => void;
    let rejectList!: (err: Error) => void;
    let mode: "held" | "fail" = "held";

    render(
      h(
        Focus as any,
        {
          active: true,
          name: "Chapter 4 — Optics",
          menuKey: "desktop-held",
          neighbours: () =>
            new Promise((resolve, reject) => {
              if (mode === "held") resolveList = resolve;
              else rejectList = reject;
            }),
          showAll: { label: "Show all chapters", onSelect: () => {} },
          onLeave: () => {},
          leaveShortcut: { shown: "⌥F", aria: "Alt+F" },
        },
        h("p", { class: "body" }, "Body"),
      ),
      mount as any,
    );
    await flush();

    // 1) Resolve while focus was on Loading… -> moves focus to the checked neighbour.
    const btn = mount.querySelector(el => el.getAttribute("class") === "focus-title-btn")!;
    btn.focus();
    btn.dispatch("click");
    await flush();
    expect(fakeDoc.activeElement?.textContent.trim()).toBe("Loading…");

    resolveList([
      { id: "ch3", name: "Chapter 3 — Waves" },
      { id: "ch4", name: "Chapter 4 — Optics", current: true },
      { id: "ch5", name: "Chapter 5 — Quantum" },
    ]);
    await flush();
    expect(fakeDoc.activeElement?.getAttribute("role")).toBe("menuitemcheckbox");
    expect(fakeDoc.activeElement?.getAttribute("aria-checked")).toBe("true");
    expect(fakeDoc.activeElement?.textContent.trim()).toBe("Chapter 4 — Optics");

    // 2) Close menu, open held again, move focus to Leave Focus -> resolving must NOT steal focus.
    dispatchDocKey("Escape");
    await flush();
    btn.dispatch("click");
    await flush();
    expect(fakeDoc.activeElement?.textContent.trim()).toBe("Loading…");

    const leaveBtn = mount.querySelector(el => (el.getAttribute("class") ?? "").includes("focus-leave"))!;
    expect(leaveBtn.getAttribute("aria-keyshortcuts")).toBe("Alt+F");
    expect(leaveBtn.getAttribute("data-hint")).toBe("Leave Focus");
    leaveBtn.focus();
    expect(fakeDoc.activeElement).toBe(leaveBtn);

    resolveList([
      { id: "ch3", name: "Chapter 3 — Waves" },
      { id: "ch4", name: "Chapter 4 — Optics", current: true },
    ]);
    await flush();
    expect(fakeDoc.activeElement).toBe(leaveBtn);

    // 3) Failing promise -> focus skips the aria-disabled failure row and moves to the first enabled item.
    dispatchDocKey("Escape");
    await flush();
    mode = "fail";
    btn.dispatch("click");
    await flush();
    expect(fakeDoc.activeElement?.textContent.trim()).toBe("Loading…");

    rejectList(new Error("boom"));
    await flush();
    expect(fakeDoc.activeElement?.textContent.trim()).toBe("Show all chapters");
    expect(fakeDoc.activeElement?.getAttribute("aria-disabled")).toBeNull();
  });

  test("motion.ts allows 'focus' view transition even when columns is true", () => {
    expect(layout.columns.value).toBe(true);
    let ran = 0;
    motion.move("down", () => { ran++; });
    expect(viewTransitions).toBe(0);
    expect(ran).toBe(1);

    motion.move("focus", () => { ran++; });
    expect(viewTransitions).toBe(1);
    expect(lastDataMove).toBe("focus");
    expect(ran).toBe(2);
  });
});
