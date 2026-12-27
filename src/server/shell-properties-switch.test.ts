// Unit tests (`FL2`, `FL19`, `SH11`): every `onWindowMessage` guard condition
// for `{ atom: "show-properties", on }` broken one at a time, `show: { properties }` prop
// gating, already-so no-op write, sign-out dropping pending write, and silent write failure.
// Dynamic imports keep root `bun check` from pulling Preact's `/// <reference lib="dom" />`.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { installShellGlobals } from "./testing/shell-globals";

type MsgListener = (ev: { origin: string; source: unknown; data: unknown; ports: unknown[] }) => void;

interface FakeEl {
  tagName: string;
  attributes: Record<string, string>;
  listeners: Record<string, Array<() => void>>;
  contentWindow: Record<string, unknown>;
  src: string;
  title: string;
  referrerPolicy: string;
  dataset: Record<string, string>;
  style: Record<string, string>;
  className: string;
  inert: boolean;
  tabIndex: number;
  offsetWidth: number;
  isConnected: boolean;
  children: FakeEl[];
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  addEventListener(type: string, fn: () => void): void;
  appendChild(child: FakeEl): FakeEl;
  remove(): void;
  blur(): void;
  focus(): void;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
}

function makeFakeEl(tagName: string): FakeEl {
  return {
    tagName,
    attributes: {},
    listeners: {},
    contentWindow: {},
    src: "",
    title: "",
    referrerPolicy: "",
    dataset: {},
    style: {},
    className: "",
    inert: false,
    tabIndex: 0,
    offsetWidth: 800,
    isConnected: true,
    children: [],
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    remove() {
      this.isConnected = false;
    },
    blur() {},
    focus() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }),
  };
}

function makePort() {
  const sent: Array<Record<string, unknown>> = [];
  let closed = false;
  return {
    sent,
    get closed() {
      return closed;
    },
    onmessage: null as ((ev: unknown) => void) | null,
    postMessage(data: Record<string, unknown>) {
      sent.push(data);
    },
    close() {
      closed = true;
    },
  };
}

function makeApp(builtin = true) {
  return {
    id: "app-editor-1",
    entry: "entry-editor-1",
    scope: builtin ? "@avioos" : "@other",
    name: "editor",
    version: "1.0.7",
    opens: ["atom.file.markdown", "atom.file.json"],
    grants: ["atom.get", "atom.edit"],
    defaults: [] as string[],
    builtin,
    icon: null,
  };
}

function makeOpened(overrides: Record<string, unknown> = {}) {
  const builtin = (overrides.builtin as boolean | undefined) ?? true;
  return {
    app: makeApp(builtin),
    atom: { id: "atom-md-1", name: "note.md", type: "atom.file.markdown" },
    frame: `http://localhost:4280/frame/${Math.random().toString(36).slice(2)}`,
    token: "tok-1",
    back: "Notes",
    builtin,
    mode: "read",
    openedAt: Date.now(),
    ...overrides,
  };
}

const flushMicrotasks = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const ANNOUNCE_MOD = "../shell/announce";
const FRAME_HOST_MOD = "../shell/frame-host";
const PREFS_MOD = "../shell/prefs";
const STATE_MOD = "../shell/state";

describe("FL2, FL19, SH11: show_properties prop gating and onWindowMessage security guards", () => {
  let restoreGlobals: () => void;
  let savedLocation: PropertyDescriptor | undefined;
  let origFetch: typeof globalThis.fetch;
  let msgListeners: MsgListener[] = [];
  let pagehideListeners: Array<(ev: { persisted: boolean }) => void> = [];
  let hostEl: FakeEl;
  let putBodies: Array<Record<string, unknown>> = [];
  let putMeta: Array<{ body: Record<string, unknown>; keepalive: boolean; signal: AbortSignal | undefined }> = [];
  let fetchMode: "ok" | "fail" | "hang" = "ok";
  let hangResolvers: Array<(res: Response) => void> = [];
  let getHangResolvers: Array<(res: Response) => void> = [];
  let getFetchMode: "immediate" | "hang" = "immediate";
  let getPrefsReply: { status: number; body: Record<string, unknown> } = {
    status: 200,
    body: {
      show_system_atoms: false,
      show_properties: true,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    },
  };
  let putPrefsReplyOverrides: Record<string, unknown> | null = null;
  let mods: {
    forgetShellNotices: () => void;
    closeShownImmediate: (keep?: boolean) => void;
    mountOpened: (open: unknown, box: unknown) => void;
    retireShown: () => void;
    teardownFramesSync: () => void;
    warmSpare: (app: unknown) => Promise<void>;
    ensurePrefs: (passive?: boolean) => Promise<boolean>;
    prefsLoaded: { value: boolean };
    setShowProperties: (next: boolean) => void;
    setAtomsView: (next: "columns" | "list" | "tiles" | "explorer") => Promise<boolean>;
    setAtomsOrder: (next: { by: "name" | "changed" | "kind"; dir: "asc" | "desc" }) => Promise<boolean>;
    setShowSystemAtoms: (next: boolean) => Promise<boolean>;
    showSystemAtoms: { value: boolean };
    showProperties: { value: boolean };
    atomsView: { value: string };
    atomsOrder: { value: { by: string; dir: string } };
    me: { value: unknown };
    notice: { value: unknown };
  };

  beforeEach(async () => {
    putBodies = [];
    putMeta = [];
    fetchMode = "ok";
    hangResolvers = [];
    getHangResolvers = [];
    getFetchMode = "immediate";
    putPrefsReplyOverrides = null;
    getPrefsReply = {
      status: 200,
      body: {
        show_system_atoms: false,
        show_properties: true,
        atoms_view: "explorer",
        atoms_order: { by: "name", dir: "asc" },
      },
    };
    hostEl = makeFakeEl("div");

    savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:4280", pathname: "/atoms/a1", search: "" },
      configurable: true,
    });
    restoreGlobals = installShellGlobals({
      window: {
        location: { origin: "http://localhost:4280", pathname: "/atoms/a1", search: "" },
        matchMedia: (q: string) => ({ matches: q.includes("min-width") || q.includes("hover") || q.includes("fine"), addEventListener: () => {}, removeEventListener: () => {} }),
        addEventListener(type: string, fn: MsgListener) {
          if (type === "message") msgListeners.push(fn);
          if (type === "pagehide") pagehideListeners.push(fn as unknown as (ev: { persisted: boolean }) => void);
        },
        removeEventListener() {},
        visualViewport: { addEventListener: () => {}, removeEventListener: () => {} },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      },
      document: {
        title: "",
        activeElement: null,
        hidden: false,
        visibilityState: "visible",
        body: { appendChild: () => {} },
        documentElement: { clientWidth: 1280, clientHeight: 800 },
        addEventListener: () => {},
        removeEventListener: () => {},
        querySelector: (sel: string) => (sel === ".main > .frame-host" || sel === ".frame-host" ? hostEl : null),
        querySelectorAll: () => [],
        createElement: (tag: string) => makeFakeEl(tag),
      },
    });

    const [ann, fh, pr, st] = await Promise.all([
      import(ANNOUNCE_MOD),
      import(FRAME_HOST_MOD),
      import(PREFS_MOD),
      import(STATE_MOD),
    ]);
    mods = {
      forgetShellNotices: ann.forgetShellNotices,
      closeShownImmediate: fh.closeShownImmediate,
      mountOpened: fh.mountOpened,
      retireShown: fh.retireShown,
      teardownFramesSync: fh.teardownFramesSync,
      warmSpare: fh.warmSpare,
      ensurePrefs: pr.ensurePrefs,
      prefsLoaded: pr.prefsLoaded,
      setShowProperties: pr.setShowProperties,
      setAtomsView: pr.setAtomsView,
      setAtomsOrder: pr.setAtomsOrder,
      setShowSystemAtoms: pr.setShowSystemAtoms,
      showSystemAtoms: pr.showSystemAtoms,
      showProperties: pr.showProperties,
      atomsView: pr.atomsView,
      atomsOrder: pr.atomsOrder,
      me: st.me,
      notice: st.notice,
    };

    origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/spare") && init?.method === "POST") {
        return new Response(JSON.stringify({ frame: "http://localhost:4280/frame/spare-1", ends: new Date(Date.now() + 60_000).toISOString() }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/leave")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/api/v1/me/prefs") && (init?.method ?? "GET") === "GET") {
        if (getFetchMode === "hang") {
          return await new Promise<Response>(resolve => getHangResolvers.push(resolve));
        }
        return new Response(JSON.stringify(getPrefsReply.body), {
          status: getPrefsReply.status,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/v1/me/prefs") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        putBodies.push(body);
        putMeta.push({ body, keepalive: init.keepalive === true, signal: init.signal ?? undefined });
        if (fetchMode === "fail") {
          return new Response(JSON.stringify({ error: "store.failed" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        if (fetchMode === "hang") {
          return await new Promise<Response>((resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            init.signal?.addEventListener("abort", onAbort, { once: true });
            hangResolvers.push(res => {
              init.signal?.removeEventListener("abort", onAbort);
              resolve(res);
            });
          });
        }
        return new Response(
          JSON.stringify({
            show_system_atoms: false,
            show_properties: body.show_properties ?? mods.showProperties.value,
            atoms_view: body.atoms_view ?? "explorer",
            atoms_order: body.atoms_order ?? { by: "name", dir: "asc" },
            ...putPrefsReplyOverrides,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;

    mods.forgetShellNotices();
    mods.me.value = { id: "user-1", name: "Ada", admin: false, directory: "dir-1" };
    mods.prefsLoaded.value = true;
    mods.showProperties.value = true;
    mods.notice.value = null;
  });

  afterEach(() => {
    mods.teardownFramesSync();
    mods.closeShownImmediate(false);
    mods.forgetShellNotices();
    globalThis.fetch = origFetch;
    if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation);
    else delete (globalThis as Record<string, unknown>).location;
    restoreGlobals();
  });

  function sendMsg(ev: { origin?: string; source: unknown; data: unknown; ports?: unknown[] }) {
    const event = {
      origin: ev.origin ?? "null",
      source: ev.source,
      data: ev.data,
      ports: ev.ports ?? [],
    };
    for (const fn of msgListeners) fn(event);
  }

  function mountAndDeliver(open: Record<string, unknown>): { el: FakeEl; port: ReturnType<typeof makePort>; props: Record<string, unknown> } {
    hostEl.children.length = 0;
    mods.mountOpened(open, makeFakeEl("div"));
    const el = hostEl.children.at(-1)!;
    for (const fn of el.listeners.load ?? []) fn();
    const port = makePort();
    sendMsg({ source: el.contentWindow, data: { atom: "frame" }, ports: [port] });
    expect(port.sent.length).toBe(1);
    return { el, port, props: port.sent[0]! };
  }

  test("passes show: { properties } ONLY to verified built-in editor in read mode on Markdown once prefsLoaded", () => {
    mods.showProperties.value = false;
    const ok = mountAndDeliver(makeOpened({ builtin: true, mode: "read", can_edit: true, atom: { id: "a1", name: "n.md", type: "atom.file.markdown" } }));
    expect(ok.props.show).toEqual({ properties: false });
    expect(ok.props.canEdit).toBe(true);
    expect(Object.keys(ok.props)).not.toContain("show_system_atoms");

    // canEdit is omitted unless verified built-in, read mode, and can_edit === true.
    expect(mountAndDeliver(makeOpened({ builtin: true, mode: "read", can_edit: false })).props.canEdit).toBeUndefined();
    expect(mountAndDeliver(makeOpened({ builtin: true, mode: "edit", can_edit: true })).props.canEdit).toBeUndefined();
    expect(mountAndDeliver(makeOpened({ builtin: false, mode: "read", can_edit: true })).props.canEdit).toBeUndefined();

    mods.prefsLoaded.value = false;
    const unloaded = mountAndDeliver(makeOpened({ builtin: true, mode: "read" }));
    expect("show" in unloaded.props).toBe(false);
    mods.prefsLoaded.value = true;

    const outside = mountAndDeliver(makeOpened({ builtin: false, mode: "read" }));
    expect("show" in outside.props).toBe(false);

    const edit = mountAndDeliver(makeOpened({ builtin: true, mode: "edit" }));
    expect("show" in edit.props).toBe(false);

    const json = mountAndDeliver(makeOpened({ builtin: true, mode: "read", atom: { id: "j1", name: "d.json", type: "atom.file.json" } }));
    expect("show" in json.props).toBe(false);
  });

  test("accepts valid show-properties up to 20 per opening, drops 21st, and drops every broken condition silently", async () => {
    const good = mountAndDeliver(makeOpened({ builtin: true, mode: "read" }));
    sendMsg({ source: good.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);
    expect(putBodies).toEqual([{ show_properties: false }]);
    expect(mods.notice.value).toBeNull();

    // Already-so writes nothing.
    putBodies.length = 0;
    sendMsg({ source: good.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(putBodies).toEqual([]);

    // Non-null origin dropped.
    sendMsg({ origin: "http://localhost:4280", source: good.el.contentWindow, data: { atom: "show-properties", on: true } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);

    // Forged message from another window dropped.
    sendMsg({ source: { other: true }, data: { atom: "show-properties", on: true } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);

    // Non-boolean values dropped.
    for (const badOn of [1, "true", null, undefined, {}]) {
      sendMsg({ source: good.el.contentWindow, data: { atom: "show-properties", on: badOn } });
    }
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);
    expect(putBodies).toEqual([]);

    // 20-message cap per opening (2 already accepted -> 18 more accepted, 21st dropped).
    let expected = false;
    for (let i = 0; i < 18; i++) {
      expected = !expected;
      sendMsg({ source: good.el.contentWindow, data: { atom: "show-properties", on: expected } });
    }
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(expected);
    const writesAtCap = putBodies.length;
    sendMsg({ source: good.el.contentWindow, data: { atom: "show-properties", on: !expected } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(expected);
    expect(putBodies.length).toBe(writesAtCap);
    expect(mods.notice.value).toBeNull();

    // Retiring frame dropped (`entry === shown` in frame-host.ts is a second lock alongside state checks).
    putBodies.length = 0;
    mods.showProperties.value = true;
    const edit = mountAndDeliver(makeOpened({ builtin: true, mode: "edit" }));
    mods.retireShown();
    sendMsg({ source: edit.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(putBodies).toEqual([]);

    // Spare frame dropped.
    await mods.warmSpare(makeApp(true));
    const spareEl = hostEl.children.find(c => c.dataset.frameState === "spare")!;
    expect(spareEl).toBeDefined();
    sendMsg({ source: spareEl.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(putBodies).toEqual([]);

    // Outside app dropped.
    const outside = mountAndDeliver(makeOpened({ builtin: false, mode: "read" }));
    sendMsg({ source: outside.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(putBodies).toEqual([]);

    // Edit mode dropped.
    const editShown = mountAndDeliver(makeOpened({ builtin: true, mode: "edit" }));
    sendMsg({ source: editShown.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(putBodies).toEqual([]);

    // JSON atom dropped.
    const jsonShown = mountAndDeliver(makeOpened({ builtin: true, mode: "read", atom: { id: "j1", name: "d.json", type: "atom.file.json" } }));
    sendMsg({ source: jsonShown.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(putBodies).toEqual([]);

    // 0 loads dropped.
    hostEl.children.length = 0;
    mods.mountOpened(makeOpened({ builtin: true, mode: "read" }), makeFakeEl("div"));
    const zeroLoadEl = hostEl.children.at(-1)!;
    sendMsg({ source: zeroLoadEl.contentWindow, data: { atom: "frame" }, ports: [makePort()] });
    sendMsg({ source: zeroLoadEl.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(putBodies).toEqual([]);

    // Undelivered frame dropped.
    hostEl.children.length = 0;
    mods.mountOpened(makeOpened({ builtin: true, mode: "read" }), makeFakeEl("div"));
    const undeliveredEl = hostEl.children.at(-1)!;
    for (const fn of undeliveredEl.listeners.load ?? []) fn();
    sendMsg({ source: undeliveredEl.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(putBodies).toEqual([]);

    // 2nd load dropped.
    const secondLoad = mountAndDeliver(makeOpened({ builtin: true, mode: "read" }));
    for (const fn of secondLoad.el.listeners.load ?? []) fn();
    sendMsg({ source: secondLoad.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(putBodies).toEqual([]);
  });

  test("failed PUT is silent (no banner, reverts to server value) and sign-out drops queued write", async () => {
    fetchMode = "fail";
    mods.showProperties.value = true;
    const f = mountAndDeliver(makeOpened({ builtin: true, mode: "read" }));
    sendMsg({ source: f.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    expect(mods.notice.value).toBeNull();
    expect(putBodies).toEqual([{ show_properties: false }]);

    // Folding again after a failed write is not dropped as "already so".
    fetchMode = "ok";
    sendMsg({ source: f.el.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);
    expect(putBodies).toEqual([{ show_properties: false }, { show_properties: false }]);

    // Sign-out drops queued write cleanly without sending the second PUT.
    fetchMode = "hang";
    putBodies.length = 0;
    mods.setShowProperties(true);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    mods.setShowProperties(false);
    mods.forgetShellNotices();
    expect(mods.showProperties.value).toBe(true);
    for (const resolve of hangResolvers) {
      resolve(
        new Response(JSON.stringify({ show_system_atoms: false, show_properties: true, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    expect(mods.showProperties.value).toBe(true);
  });

  test("confirmed write lets later passive GET update showProperties, protects in-flight choice, and failed follow-up reverts to last confirmed value", async () => {
    // While PUT #1 (false) is hung in flight, a passive GET returning true must NOT overwrite the local choice.
    fetchMode = "hang";
    mods.setShowProperties(false);
    await flushMicrotasks();
    expect(putBodies).toEqual([{ show_properties: false }]);
    getPrefsReply = {
      status: 200,
      body: { show_system_atoms: false, show_properties: true, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } },
    };
    await mods.ensurePrefs(true);
    expect(mods.showProperties.value).toBe(false);

    // Confirm PUT #1 (false), then simulate another tab setting true on the server.
    fetchMode = "ok";
    hangResolvers.shift()!(
      new Response(JSON.stringify({ show_system_atoms: false, show_properties: false, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);

    await mods.ensurePrefs(true);
    expect(mods.showProperties.value).toBe(true);
    // A second opening in the same page receives the server-updated value via props.show.
    const nextOpen = mountAndDeliver(makeOpened({ builtin: true, mode: "read" }));
    expect(nextOpen.props.show).toEqual({ properties: true });

    // Hang PUT #1 (false), queue PUT #2 (true); confirm #1 then fail #2 -> reverts to false (last confirmed).
    putBodies.length = 0;
    fetchMode = "hang";
    mods.setShowProperties(false);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    mods.setShowProperties(true);
    expect(mods.showProperties.value).toBe(true);

    // PUT #1 succeeds with false; queued PUT #2 starts and fails with 500.
    fetchMode = "fail";
    hangResolvers.shift()!(
      new Response(JSON.stringify({ show_system_atoms: false, show_properties: false, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await flushMicrotasks();
    expect(putBodies).toEqual([{ show_properties: false }, { show_properties: true }]);
    expect(mods.showProperties.value).toBe(false);
  });

  test("pagehide aborts in-flight show_properties PUT and flushes merged keepalive PUT, resetting propSeq for later reads (both orders)", async () => {
    expect(pagehideListeners.length).toBeGreaterThan(0);

    // Order 1: fold (false) in flight, unfold (true) queued, pagehide, then Back -> passive GET with false updates signal.
    fetchMode = "hang";
    mods.setShowProperties(false);
    await flushMicrotasks();
    expect(putMeta.length).toBe(1);
    const first = putMeta[0]!;
    expect(first.keepalive).toBe(false);
    expect(first.signal?.aborted).toBe(false);

    mods.setShowProperties(true);
    for (const fn of pagehideListeners) fn({ persisted: false });
    await flushMicrotasks();

    expect(first.signal?.aborted).toBe(true);
    expect(putMeta.length).toBe(2);
    expect(putMeta[1]!.keepalive).toBe(true);
    expect(putMeta[1]!.body).toEqual({ show_properties: true });
    expect(mods.showProperties.value).toBe(true);
    for (const resolve of hangResolvers) {
      resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    }
    hangResolvers.length = 0;

    getPrefsReply = {
      status: 200,
      body: { show_system_atoms: false, show_properties: false, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } },
    };
    await mods.ensurePrefs(true);
    expect(mods.showProperties.value).toBe(false);

    // Order 2: view change in flight, fold (false) queued, pagehide, then Back -> passive GET with true updates signal.
    putMeta.length = 0;
    putBodies.length = 0;
    mods.showProperties.value = true;
    void mods.setAtomsView("list");
    await flushMicrotasks();
    expect(putMeta.length).toBe(1);
    const viewPut = putMeta[0]!;
    expect(viewPut.signal?.aborted).toBe(false);

    mods.setShowProperties(false);
    for (const fn of pagehideListeners) fn({ persisted: false });
    await flushMicrotasks();

    expect(viewPut.signal?.aborted).toBe(true);
    expect(putMeta.length).toBe(2);
    expect(putMeta[1]!.keepalive).toBe(true);
    expect(putMeta[1]!.body).toEqual({ atoms_view: "list", show_properties: false });
    expect(mods.showProperties.value).toBe(false);
    for (const resolve of hangResolvers) {
      resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    }
    hangResolvers.length = 0;

    getPrefsReply = {
      status: 200,
      body: { show_system_atoms: false, show_properties: true, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } },
    };
    await mods.ensurePrefs(true);
    expect(mods.showProperties.value).toBe(true);
  });

  test("stale GET or system-atoms PUT arriving after a confirmed fold cannot undo showProperties or serverShowProperties", async () => {
    // 1. Slow passive GET leaves while server reads true.
    getFetchMode = "hang";
    const slowGet = mods.ensurePrefs(true);
    await flushMicrotasks();
    expect(getHangResolvers.length).toBe(1);

    // 2. Person folds; PUT answers false (confirmed; propSeq resets to 0).
    mods.setShowProperties(false);
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);

    // 3. Old GET arrives with true -> must be ignored (cannot undo showProperties OR serverShowProperties).
    getHangResolvers.shift()!(
      new Response(JSON.stringify({ show_system_atoms: false, show_properties: true, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await slowGet;
    expect(mods.showProperties.value).toBe(false);

    // Prove serverShowProperties stayed false: a failing unfold reverts to false, not stale true.
    fetchMode = "fail";
    mods.setShowProperties(true);
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);

    // Also prove a stale show_system_atoms PUT arriving after a confirmed fold cannot undo it.
    fetchMode = "hang";
    const sysPut = mods.setShowSystemAtoms(true);
    await flushMicrotasks();
    expect(hangResolvers.length).toBe(1);
    const sysResolve = hangResolvers.shift()!;
    fetchMode = "ok";
    mods.setShowProperties(true);
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(true);
    sysResolve(
      new Response(JSON.stringify({ show_system_atoms: true, show_properties: false, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await sysPut;
    expect(mods.showProperties.value).toBe(true);
  });

  test("mountReadMarkdown posts show-properties to parentOrigin only (never '*') and skips when origin is null or omitted", async () => {
    const READ_MD_MOD = "../../apps/editor/read-markdown";
    const { mountReadMarkdown } = await import(READ_MD_MOD);

    const makeMdNode = (tagName: string, callsRef: { win: unknown; doc: unknown }): Record<string, unknown> => {
      const listeners: Record<string, Array<() => void>> = {};
      const node: Record<string, unknown> = {
        tagName,
        className: "",
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        attributes: {} as Record<string, string>,
        children: [] as Array<Record<string, unknown>>,
        textContent: "",
        innerHTML: "",
        hidden: false,
        ownerDocument: null,
        setAttribute(k: string, v: string) {
          (this.attributes as Record<string, string>)[k] = v;
        },
        getAttribute(k: string) {
          return (this.attributes as Record<string, string>)[k] ?? null;
        },
        append(...items: Array<Record<string, unknown> | string>) {
          for (const item of items) {
            if (typeof item === "object" && item !== null) (this.children as Array<Record<string, unknown>>).push(item);
          }
        },
        addEventListener(type: string, fn: () => void) {
          (listeners[type] ??= []).push(fn);
        },
        removeEventListener() {},
        querySelectorAll: () => [],
        querySelector: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 20, width: 200, height: 20 }),
        _listeners: listeners,
      };
      Object.defineProperty(node, "ownerDocument", { get: () => callsRef.doc });
      return node;
    };

    const runCase = (
      atomDoc: Record<string, unknown>,
      opts: { parentOrigin?: string | null } | undefined,
    ): Array<{ msg: unknown; target: unknown }> => {
      const calls: Array<{ msg: unknown; target: unknown }> = [];
      const ref: { win: unknown; doc: unknown } = { win: null, doc: null };
      const win: Record<string, unknown> = {
        parent: { postMessage: (msg: unknown, target: unknown) => calls.push({ msg, target }) },
        requestAnimationFrame: () => 0,
        cancelAnimationFrame: () => {},
        Element: function () {},
        Node: function () {},
        NodeFilter: { SHOW_ELEMENT: 1, SHOW_COMMENT: 128, SHOW_TEXT: 4 },
        DocumentFragment: function () {},
        NamedNodeMap: function () {},
        HTMLTemplateElement: function () {},
        HTMLFormElement: function () {},
        DOMParser: function () {},
      };
      const doc = {
        nodeType: 9,
        defaultView: win,
        head: { append: () => {} },
        implementation: { createHTMLDocument: () => ({ body: {}, createElement: () => ({}) }) },
        createNodeIterator: () => ({}),
        createTextNode: () => ({}),
        getElementById: () => ({}),
        createElement: (tag: string) => makeMdNode(tag, ref),
      };
      win.document = doc;
      ref.win = win;
      ref.doc = doc;
      const container = makeMdNode("div", ref);
      mountReadMarkdown(container as never, { id: "m1", doc: atomDoc } as never, opts);

      const findToggle = (el: Record<string, unknown>): Record<string, unknown> | null => {
        if (el.tagName === "button" && String(el.className).includes("md-props-toggle")) return el;
        for (const ch of (el.children as Array<Record<string, unknown>>) ?? []) {
          const hit = findToggle(ch);
          if (hit) return hit;
        }
        return null;
      };
      const toggle = findToggle(container);
      expect(toggle).not.toBeNull();
      for (const fn of (toggle!._listeners as Record<string, Array<() => void>>).click ?? []) fn();
      return calls;
    };

    const normalDoc = { text: "---\na: 1\n---\n", fields: { a: 1 } };
    const faultDoc = { text: "---\n:\n---\n", frontmatter_error: "bad yaml" };

    expect(runCase(normalDoc, { parentOrigin: "https://atom.example" })).toEqual([
      { msg: { atom: "show-properties", on: false }, target: "https://atom.example" },
    ]);
    expect(runCase(faultDoc, { parentOrigin: "https://atom.example" })).toEqual([
      { msg: { atom: "show-properties", on: false }, target: "https://atom.example" },
    ]);
    expect(runCase(normalDoc, { parentOrigin: null })).toEqual([]);
    expect(runCase(faultDoc, { parentOrigin: null })).toEqual([]);
    expect(runCase(normalDoc, undefined)).toEqual([]);
    expect(runCase(faultDoc, undefined)).toEqual([]);
  });

  test("adopted spare carries atomType so folding posts one PUT", async () => {
    await mods.warmSpare(makeApp(true));
    const spareEl = hostEl.children.find(c => c.dataset.frameState === "spare")!;
    expect(spareEl).toBeDefined();
    for (const fn of spareEl.listeners.load ?? []) fn();
    const port = makePort();
    sendMsg({ source: spareEl.contentWindow, data: { atom: "frame" }, ports: [port] });
    const beforeCount = hostEl.children.length;
    mods.mountOpened(
      makeOpened({
        frame: "http://localhost:4280/frame/spare-1",
        builtin: true,
        mode: "read",
        atom: { id: "md-adopted", name: "adopted.md", type: "atom.file.markdown" },
      }),
      makeFakeEl("div"),
    );
    expect(hostEl.children.length).toBe(beforeCount);
    expect(spareEl.dataset.frameState).toBe("shown");
    await flushMicrotasks();
    sendMsg({ source: spareEl.contentWindow, data: { atom: "show-properties", on: false } });
    await flushMicrotasks();
    expect(mods.showProperties.value).toBe(false);
    expect(putBodies).toEqual([{ show_properties: false }]);
  });

  test("PUT succeeding while prefsLoaded is false applies all four prefs from the answer (preserving newer local choices)", async () => {
    // First GET fails so prefsLoaded stays false.
    mods.prefsLoaded.value = false;
    getPrefsReply = { status: 500, body: { error: "store.failed" } };
    await mods.ensurePrefs(false);
    expect(mods.prefsLoaded.value).toBe(false);

    // Fold PUT succeeds carrying all four server preferences.
    putPrefsReplyOverrides = {
      show_system_atoms: true,
      show_properties: false,
      atoms_view: "list",
      atoms_order: { by: "changed", dir: "desc" },
    };
    mods.setShowProperties(false);
    await flushMicrotasks();
    expect(mods.prefsLoaded.value).toBe(true);
    expect(mods.showSystemAtoms.value).toBe(true);
    expect(mods.showProperties.value).toBe(false);
    expect(mods.atomsView.value).toBe("list");
    expect(mods.atomsOrder.value).toEqual({ by: "changed", dir: "desc" });

    // Same path for setAtomsView when prefsLoaded is false: local view wins, other prefs populate from PUT answer.
    mods.forgetShellNotices();
    mods.me.value = { id: "user-1", name: "Ada", admin: false, directory: "dir-1" };
    expect(mods.prefsLoaded.value).toBe(false);
    putPrefsReplyOverrides = {
      show_system_atoms: true,
      show_properties: false,
      atoms_view: "tiles",
      atoms_order: { by: "kind", dir: "asc" },
    };
    await mods.setAtomsView("tiles");
    expect(mods.prefsLoaded.value).toBe(true);
    expect(mods.showSystemAtoms.value).toBe(true);
    expect(mods.showProperties.value).toBe(false);
    expect(mods.atomsView.value).toBe("tiles");
    expect(mods.atomsOrder.value).toEqual({ by: "kind", dir: "asc" });
  });

  test("cold PUT order: slow view PUT settles serverShowProperties before queued fold PUT fails and reverts to server value", async () => {
    for (const serverValue of [false, true]) {
      mods.forgetShellNotices();
      mods.me.value = { id: "user-1", name: "Ada", admin: false, directory: "dir-1" };
      mods.prefsLoaded.value = false;
      mods.showProperties.value = true;
      putBodies.length = 0;
      fetchMode = "hang";

      void mods.setAtomsView("list");
      await flushMicrotasks();
      expect(putBodies).toEqual([{ atoms_view: "list" }]);

      // Queue a fold change while the cold view PUT is still in flight.
      mods.setShowProperties(false);
      if (serverValue) {
        // Resolve cold view PUT with serverValue=true; queued fold (false) fails -> reverts to true.
        fetchMode = "fail";
        hangResolvers.shift()!(
          new Response(
            JSON.stringify({ show_system_atoms: false, show_properties: true, atoms_view: "list", atoms_order: { by: "name", dir: "asc" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
        await flushMicrotasks();
        expect(putBodies).toEqual([{ atoms_view: "list" }, { show_properties: false }]);
        expect(mods.showProperties.value).toBe(true);
      } else {
        // Queue fold (false) then unfold (true); cold view PUT returns false, queued unfold fails -> reverts to false (not default true).
        mods.setShowProperties(true);
        fetchMode = "fail";
        hangResolvers.shift()!(
          new Response(
            JSON.stringify({ show_system_atoms: false, show_properties: false, atoms_view: "list", atoms_order: { by: "name", dir: "asc" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
        await flushMicrotasks();
        expect(putBodies).toEqual([{ atoms_view: "list" }, { show_properties: true }]);
        expect(mods.showProperties.value).toBe(false);
      }
      expect(mods.prefsLoaded.value).toBe(true);
    }
  });
});
