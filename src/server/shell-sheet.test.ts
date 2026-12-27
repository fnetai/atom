// MK12, AG11 (#160): unit tests for `src/shell/ui/sheet.tsx` verifying that a sheet whose primary
// action is `danger` opens with focus on Cancel, keeps the destructive action off `type="submit"`,
// and never runs its action on form submit (Enter), while non-danger sheets continue to submit on Enter.

import { afterEach, describe, expect, test } from "bun:test";
import { installShellGlobals } from "./testing/shell-globals";

// Load `preact` and `ui/sheet.tsx` dynamically so root `bun check` (which intentionally excludes
// `src/shell` and `lib.dom.d.ts`) stays isolated from DOM lib types, while `bun check -p src/shell`
// typechecks `ui/sheet.tsx` directly.
const PREACT_MOD = "preact";
const SHEET_MOD_PATH = "../shell/ui/sheet.tsx";
const { h, render } = (await import(PREACT_MOD)) as {
  h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
  render: (vnode: unknown, parent: unknown) => void;
};
const { Sheet } = (await import(SHEET_MOD_PATH)) as { Sheet: unknown };

type Listener = (ev: FakeEvent) => void;

class FakeEvent {
  type: string;
  defaultPrevented = false;
  propagationStopped = false;
  target: FakeNode | null = null;
  currentTarget: FakeNode | null = null;
  constructor(type: string) {
    this.type = type;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
}

class FakeNode {
  nodeType: number;
  tagName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  style = { setProperty: (_k: string, _v: string) => {} };
  open = false;
  isConnected = true;
  selected = false;
  textData = "";
  doc: FakeDocument;

  constructor(doc: FakeDocument, nodeType: number, tagName: string, textData = "") {
    this.doc = doc;
    this.nodeType = nodeType;
    this.tagName = tagName.toUpperCase();
    this.textData = textData;
  }

  get data() {
    return this.textData;
  }
  set data(v: string) {
    this.textData = String(v);
  }
  get className() {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", String(v));
  }
  get type() {
    return this.attrs.get("type") ?? "";
  }
  set type(v: string) {
    this.attrs.set("type", String(v));
  }
  get disabled() {
    return this.attrs.has("disabled");
  }
  set disabled(v: boolean) {
    if (v) this.attrs.set("disabled", "");
    else this.attrs.delete("disabled");
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get textContent(): string {
    if (this.nodeType === 3) return this.textData;
    return this.childNodes.map(c => c.textContent).join("");
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (ref === null) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
    }
    return child;
  }
  removeChild(child: FakeNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev: FakeEvent) {
    ev.target = this;
    ev.currentTarget = this;
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn.call(this, ev);
    return !ev.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new FakeEvent("click"));
    if (this.tagName === "BUTTON" && this.type === "submit") {
      let cur = this.parentNode;
      while (cur && cur.tagName !== "FORM") cur = cur.parentNode;
      cur?.dispatchEvent(new FakeEvent("submit"));
    }
  }
  focus() {
    this.doc.activeElement = this;
  }
  select() {
    this.selected = true;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur !== null) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(_selector: string): FakeNode | null {
    return null;
  }

  private matches(selector: string): boolean {
    const parts = selector.split(",").map(s => s.trim());
    return parts.some(part => {
      if (part.startsWith(".")) {
        const cls = part.slice(1);
        return this.className.split(/\s+/).includes(cls);
      }
      const attrMatch = /^([a-z]+)\[type="([^"]+)"\]$/i.exec(part);
      if (attrMatch) {
        return this.tagName === attrMatch[1]!.toUpperCase() && this.type === attrMatch[2];
      }
      const notClassMatch = /^([a-z]+):not\(\.([a-z0-9_-]+)\)$/i.exec(part);
      if (notClassMatch) {
        return this.tagName === notClassMatch[1]!.toUpperCase() && !this.className.split(/\s+/).includes(notClassMatch[2]!);
      }
      const classMatch = /^([a-z]+)\.([a-z0-9_-]+)$/i.exec(part);
      if (classMatch) {
        return this.tagName === classMatch[1]!.toUpperCase() && this.className.split(/\s+/).includes(classMatch[2]!);
      }
      return this.tagName === part.toUpperCase();
    });
  }

  querySelector(selector: string): FakeNode | null {
    for (const child of this.childNodes) {
      if (child.nodeType === 1 && child.matches(selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

class FakeDocument {
  activeElement: FakeNode | null = null;
  body: FakeNode;
  constructor() {
    this.body = new FakeNode(this, 1, "body");
  }
  createElement(tag: string) {
    return new FakeNode(this, 1, tag);
  }
  createElementNS(_ns: string, tag: string) {
    return new FakeNode(this, 1, tag);
  }
  createTextNode(text: string) {
    return new FakeNode(this, 3, "#text", text);
  }
  querySelector(selector: string) {
    return this.body.querySelector(selector);
  }
}

let restoreGlobals: (() => void) | null = null;
function installDom(): { doc: FakeDocument; root: FakeNode; trigger: FakeNode } {
  const doc = new FakeDocument();
  const trigger = doc.createElement("button");
  doc.body.appendChild(trigger);
  trigger.focus();
  const root = doc.createElement("div");
  doc.body.appendChild(root);
  restoreGlobals?.();
  const prevHtml = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  const prevCss = Object.getOwnPropertyDescriptor(globalThis, "CSS");
  Object.defineProperty(globalThis, "HTMLElement", { value: FakeNode, configurable: true, writable: true });
  Object.defineProperty(globalThis, "CSS", { value: { escape: (s: string) => s }, configurable: true, writable: true });
  const undoShell = installShellGlobals({
    document: doc,
    window: {
      innerHeight: 800,
      visualViewport: null,
    },
  });
  restoreGlobals = () => {
    undoShell();
    if (prevHtml) Object.defineProperty(globalThis, "HTMLElement", prevHtml);
    else delete (globalThis as Record<string, unknown>).HTMLElement;
    if (prevCss) Object.defineProperty(globalThis, "CSS", prevCss);
    else delete (globalThis as Record<string, unknown>).CSS;
  };
  return { doc, root, trigger };
}

afterEach(() => {
  restoreGlobals?.();
  restoreGlobals = null;
});

describe("ui/sheet.tsx (#160: danger primary safety)", () => {
  test("danger sheet opens with focus on Cancel (even with an input or focus='field'), keeps primary off type='submit', and ignores form submit", () => {
    const { doc, root, trigger } = installDom();
    let acted = 0;
    let closed = 0;

    try {
      render(
        h(
          Sheet,
          {
            title: "Remove key “CI”?",
            cancel: "Cancel",
            focus: "field",
            primary: { label: "Remove", danger: true, onClick: () => acted++ },
            onClose: () => closed++,
          },
          h("input", { name: "confirm" }),
        ),
        root,
      );

      const cancelBtn = root.querySelector(".sheet-cancel");
      const dangerBtn = root.querySelector("button.danger");
      const submitBtn = root.querySelector('button[type="submit"]');
      const form = root.querySelector("form");

      expect(cancelBtn).not.toBeNull();
      expect(dangerBtn).not.toBeNull();
      expect(submitBtn).toBeNull();
      expect(dangerBtn!.type).toBe("button");
      // Focus lands on Cancel, NOT on the input or the danger button.
      expect(doc.activeElement).toBe(cancelBtn);

      // Submitting the form (as Enter inside an input does) is prevented and NEVER invokes the danger action.
      const submitEv = new FakeEvent("submit");
      form!.dispatchEvent(submitEv);
      expect(submitEv.defaultPrevented).toBe(true);
      expect(acted).toBe(0);

      // Explicit click on the danger button runs the action.
      dangerBtn!.click();
      expect(acted).toBe(1);

      // Clicking Cancel closes the sheet.
      cancelBtn!.click();
      expect(closed).toBe(1);
    } finally {
      render(null, root);
    }
    expect(doc.activeElement).toBe(trigger);
  });

  test("danger sheet blocks click when disabled or busy, and busy keeps MK11 close actions inert", () => {
    const { doc, root, trigger } = installDom();
    let acted = 0;
    let closed = 0;

    try {
      render(
        h(Sheet, {
          title: "Stop all?",
          cancel: "Cancel",
          primary: { label: "Stop All", danger: true, disabled: true, onClick: () => acted++ },
          onClose: () => closed++,
        }),
        root,
      );

      root.querySelector("button.danger")!.click();
      expect(acted).toBe(0);

      render(
        h(Sheet, {
          title: "Stop all?",
          cancel: "Cancel",
          primary: { label: "Stop All", danger: true, busy: true, onClick: () => acted++ },
          onClose: () => closed++,
        }),
        root,
      );

      const dialog = root.querySelector("dialog")!;
      root.querySelector("button.danger")!.click();
      root.querySelector(".sheet-cancel")!.click();
      dialog.dispatchEvent(new FakeEvent("cancel"));
      dialog.dispatchEvent(new FakeEvent("click"));
      expect(acted).toBe(0);
      expect(closed).toBe(0);
    } finally {
      render(null, root);
    }
    expect(doc.activeElement).toBe(trigger);
  });

  test("danger sheet without cancel never focuses button.danger, and transitioning primary to danger moves focus to Cancel without remounting form", () => {
    const { doc, root, trigger } = installDom();
    let acted = 0;

    try {
      // 1) Danger sheet with no cancel button must NOT focus button.danger.
      render(
        h(Sheet, {
          title: "Dangerous",
          primary: { label: "Delete", danger: true, onClick: () => acted++ },
          onClose: () => {},
        }),
        root,
      );
      const dangerOnly = root.querySelector("button.danger")!;
      expect(doc.activeElement).not.toBe(dangerOnly);
      expect(doc.activeElement).toBe(root.querySelector("dialog"));
      render(null, root);

      // 2) Transitioning primary from undefined -> { danger: true } keeps the same <form> node and focuses Cancel.
      render(
        h(Sheet, {
          title: "Loading…",
          cancel: "Cancel",
          onClose: () => {},
        }),
        root,
      );
      const formBefore = root.querySelector("form");
      expect(formBefore).not.toBeNull();
      // Simulate focus elsewhere before danger action appears.
      root.querySelector("dialog")!.focus();

      render(
        h(Sheet, {
          title: "Stop all?",
          cancel: "Cancel",
          primary: { label: "Stop All", danger: true, onClick: () => acted++ },
          onClose: () => {},
        }),
        root,
      );
      expect(root.querySelector("form")).toBe(formBefore);
      expect(doc.activeElement).toBe(root.querySelector(".sheet-cancel"));
      expect(acted).toBe(0);
    } finally {
      render(null, root);
    }
    expect(doc.activeElement).toBe(trigger);
  });

  test("non-danger sheet keeps type='submit', focuses field when requested, and submits on Enter", () => {
    const { doc, root, trigger } = installDom();
    let acted = 0;

    try {
      render(
        h(
          Sheet,
          {
            title: "New folder",
            cancel: "Cancel",
            focus: "field",
            primary: { label: "Create", onClick: () => acted++ },
            onClose: () => {},
          },
          h("input", { name: "name" }),
        ),
        root,
      );

      const input = root.querySelector("input");
      const submitBtn = root.querySelector('button[type="submit"]');
      const form = root.querySelector("form");

      expect(doc.activeElement).toBe(input);
      expect(input!.selected).toBe(true);
      expect(submitBtn).not.toBeNull();

      const submitEv = new FakeEvent("submit");
      form!.dispatchEvent(submitEv);
      expect(submitEv.defaultPrevented).toBe(true);
      expect(acted).toBe(1);
    } finally {
      render(null, root);
    }
    expect(doc.activeElement).toBe(trigger);
  });

  test("Sheet shows its title by default, honors titleHidden on non-danger sheets, and always shows titles on danger sheets", () => {
    const { root } = installDom();
    try {
      render(h(Sheet, { title: "Add a passkey", cancel: "Cancel", onClose: () => {} }), root);
      expect(root.querySelector(".sheet-title")?.textContent).toBe("Add a passkey");

      render(h(Sheet, { title: "Options", titleHidden: true, cancel: "Cancel", onClose: () => {} }), root);
      expect(root.querySelector(".sheet-title")).toBeNull();

      render(
        h(Sheet, {
          title: "Remove passkey?",
          titleHidden: true,
          cancel: "Cancel",
          primary: { label: "Remove", danger: true, onClick: () => {} },
          onClose: () => {},
        }),
        root,
      );
      expect(root.querySelector(".sheet-title")?.textContent).toBe("Remove passkey?");
    } finally {
      render(null, root);
    }
  });

  test("Sheet restores a remembered opener across inert={modal}, falls back to its row, then view title, and forget() clears it on sign-out", async () => {
    const { doc, root, trigger } = installDom();
    const STATE_MOD = "../shell/state.ts";
    const { forget, sheetOpener } = (await import(STATE_MOD)) as {
      forget: () => void;
      sheetOpener: { current: unknown };
    };
    const prevQuerySelector = (doc as unknown as { querySelector?: unknown }).querySelector;
    const prevClosest = (trigger as unknown as { closest?: unknown }).closest;
    const row = new FakeNode(doc, 1, "button");
    row.isConnected = true;
    const titleEl = new FakeNode(doc, 1, "h1");
    titleEl.isConnected = true;
    let hasRow = true;
    (doc as unknown as { querySelector: (sel: string) => FakeNode | null }).querySelector = (sel: string) => {
      if (sel === "dialog[open]") return null;
      if (sel.includes('data-live-id="row-1"')) return hasRow ? row : null;
      if (sel.includes(".top-bar-title") || sel.includes(".home-title")) return titleEl;
      return null;
    };
    (trigger as unknown as { closest: (sel: string) => unknown }).closest = (sel: string) => {
      if (sel === "[data-live-id]") return { getAttribute: (name: string) => (name === "data-live-id" ? "row-1" : null) };
      return null;
    };
    try {
      // 1) Opener connected: restored even though activeElement fell to body before mount.
      sheetOpener.current = trigger;
      doc.body.focus();
      render(h(Sheet, { title: "Consent", titleHidden: true, cancel: "Don’t allow", onClose: () => {} }), root);
      render(null, root);
      expect(doc.activeElement).toBe(trigger);

      // 2) Opener disconnected: falls back to its `[data-live-id]` row.
      sheetOpener.current = trigger;
      doc.body.focus();
      render(h(Sheet, { title: "Consent", titleHidden: true, cancel: "Don’t allow", onClose: () => {} }), root);
      trigger.isConnected = false;
      render(null, root);
      expect(doc.activeElement).toBe(row);

      // 3) Both opener and row disconnected: falls back to view title.
      trigger.isConnected = true;
      sheetOpener.current = trigger;
      doc.body.focus();
      render(h(Sheet, { title: "Consent", titleHidden: true, cancel: "Don’t allow", onClose: () => {} }), root);
      trigger.isConnected = false;
      hasRow = false;
      render(null, root);
      for (const end = Date.now() + 2000; Date.now() < end && doc.activeElement !== titleEl; ) {
        await new Promise(r => setTimeout(r, 2));
      }
      expect(doc.activeElement).toBe(titleEl);

      // 3b) Opener inside [inert] on unmount: deferred microtask falls back to row, then title when opener disconnects.
      let isInert = true;
      (trigger as unknown as { closest: (sel: string) => unknown }).closest = (sel: string) => {
        if (sel === "[inert]") return isInert ? {} : null;
        if (sel === "[data-live-id]") return { getAttribute: (name: string) => (name === "data-live-id" ? "row-1" : null) };
        return null;
      };
      trigger.isConnected = true;
      hasRow = true;
      sheetOpener.current = trigger;
      doc.body.focus();
      render(h(Sheet, { title: "Consent", titleHidden: true, cancel: "Don’t allow", onClose: () => {} }), root);
      render(null, root);
      await Promise.resolve();
      await Promise.resolve();
      expect(doc.activeElement).toBe(row);

      isInert = true;
      hasRow = false;
      sheetOpener.current = trigger;
      doc.body.focus();
      render(h(Sheet, { title: "Consent", titleHidden: true, cancel: "Don’t allow", onClose: () => {} }), root);
      render(null, root);
      await Promise.resolve();
      await Promise.resolve();
      for (const end = Date.now() + 2000; Date.now() < end && doc.activeElement !== titleEl; ) {
        await new Promise(r => setTimeout(r, 2));
      }
      expect(doc.activeElement).toBe(titleEl);

      // 4) Sign-out (`forget()`) clears any unconsumed remembered opener.
      trigger.isConnected = true;
      sheetOpener.current = trigger;
      forget();
      expect(sheetOpener.current).toBeNull();
    } finally {
      sheetOpener.current = null;
      if (prevQuerySelector !== undefined) (doc as unknown as { querySelector: unknown }).querySelector = prevQuerySelector;
      else delete (doc as unknown as { querySelector?: unknown }).querySelector;
      if (prevClosest !== undefined) (trigger as unknown as { closest: unknown }).closest = prevClosest;
      else delete (trigger as unknown as { closest?: unknown }).closest;
    }
  });
});
