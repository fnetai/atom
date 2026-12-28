// Unit tests for Focus state, the single step-writer, the 5 navigation traps, sessionStorage
// precedence/sanitization, sign-out cleanup, the single ending rule, and LV7 refreshWay behavior.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { VIEW_GONE } from "../shell/common-words";
import { defaultShellGlobals, installShellGlobals, installShellPage } from "./testing/shell-globals";

interface HistoryEntry {
  state: unknown;
  pathname: string;
  search: string;
  hash: string;
}

type PopListener = (event: { state: unknown }) => void;

const popListeners: PopListener[] = [];
const entries: HistoryEntry[] = [{ state: null, pathname: "/", search: "", hash: "" }];
let histIndex = 0;

function parseUrl(url: string | URL | null | undefined): { pathname: string; search: string; hash: string } {
  const cur = entries[histIndex]!;
  if (url === null || url === undefined || url === "") {
    return { pathname: cur.pathname, search: cur.search, hash: cur.hash };
  }
  const u = new URL(String(url), "http://localhost:4280");
  return { pathname: u.pathname, search: u.search, hash: u.hash };
}

const cloneState = (s: unknown): unknown => (s === undefined ? null : JSON.parse(JSON.stringify(s)));

const locationMock = {
  get pathname() {
    return entries[histIndex]!.pathname;
  },
  get search() {
    return entries[histIndex]!.search;
  },
  get hash() {
    return entries[histIndex]!.hash;
  },
  origin: "http://localhost:4280",
};

const historyMock = {
  scrollRestoration: "auto",
  get length() {
    return entries.length;
  },
  get state() {
    return entries[histIndex]!.state;
  },
  pushState(state: unknown, _title: string, url?: string | URL | null) {
    entries.splice(histIndex + 1);
    const parsed = parseUrl(url);
    entries.push({ state: cloneState(state), ...parsed });
    histIndex = entries.length - 1;
  },
  replaceState(state: unknown, _title: string, url?: string | URL | null) {
    const parsed = parseUrl(url);
    entries[histIndex] = { state: cloneState(state), ...parsed };
  },
  back() {
    this.go(-1);
  },
  go(delta: number) {
    const next = histIndex + delta;
    if (next < 0 || next >= entries.length || delta === 0) return;
    histIndex = next;
    const state = entries[histIndex]!.state;
    for (const fn of [...popListeners]) fn({ state });
  },
};

const sessionMap = new Map<string, string>();
const sessionStorageMock = {
  getItem: (k: string) => (sessionMap.has(k) ? sessionMap.get(k)! : null),
  setItem: (k: string, v: string) => {
    sessionMap.set(k, String(v));
  },
  removeItem: (k: string) => {
    sessionMap.delete(k);
  },
  clear: () => {
    sessionMap.clear();
  },
};

const savedExtra = new Map<string, PropertyDescriptor | undefined>();
for (const key of ["history", "location", "sessionStorage", "fetch"] as const) {
  savedExtra.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
}

const atomsDb = new Map<string, { id: string; name: string; type: string; parent_id: string | null; path: string[] }>();
let rootsResponse: { atoms: unknown[]; next: string | null } = { atoms: [], next: null };
let meResponse: { status: number; body: unknown } = { status: 200, body: { guest: true } };
let gatewayIdResp: string | null = "Gateway00001";
let waitingDetailResp: { status: number; body: unknown } = { status: 404, body: { error: "not_found" } };
let siteDetailResp: { status: number; body: unknown } = { status: 404, body: { error: "not_found" } };

const jsonResp = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let atomStatusOverrides = new Map<string, number>();
let wayToGate: (() => Promise<void>) | null = null;
const atomGates = new Map<string, () => Promise<void>>();
let leaveCalls: string[] = [];
let childrenFetchIds: string[] = [];
let atomFetchIds: string[] = [];
const fetchMock = async (input: string | URL | Request): Promise<Response> => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const u = new URL(raw, "http://localhost:4280");
  const path = u.pathname;
  if (path === "/api/v1/me") return jsonResp(meResponse.status, meResponse.body);
  if (path === "/api/v1/sign-out") return jsonResp(200, { ok: true });
  if (path === "/api/v1/apps/leave") {
    leaveCalls.push(raw);
    return jsonResp(200, { ok: true });
  }
  if (path === "/api/v1/apps/app-order/open") {
    return jsonResp(200, {
      frame: "/api/v1/apps/frame/test-order-1",
      token: "tok",
      mode: "edit",
      can_edit: true,
      builtin: true,
      draft: null,
    });
  }
  if (path === "/api/v1/roots") {
    return jsonResp(200, rootsResponse);
  }
  if (path === "/api/v1/vault") {
    return jsonResp(403, { error: "forbidden" });
  }
  if (path === "/api/v1/prefs") {
    return jsonResp(200, {});
  }
  if (path === "/api/v1/me/drafts") {
    return jsonResp(200, { drafts: [] });
  }
  if (path.endsWith("/apps")) {
    return jsonResp(200, { apps: [] });
  }
  if (path === "/api/v1/urn/gateway") {
    return gatewayIdResp ? jsonResp(200, { id: gatewayIdResp, name: "gateway", type: "folder", parent_id: null, path: [gatewayIdResp] }) : jsonResp(404, { error: "not_found" });
  }
  if (path.startsWith("/api/v1/atoms/")) {
    const rest = path.slice("/api/v1/atoms/".length).split("/");
    const id = decodeURIComponent(rest[0]!);
    if (rest[1] === "children") {
      childrenFetchIds.push(id);
      return jsonResp(200, { atoms: [], next: null });
    }
    atomFetchIds.push(id);
    const perGate = atomGates.get(id);
    if (perGate) await perGate();
    if (wayToGate !== null && id !== "DirUser00001") await wayToGate();
    const forced = atomStatusOverrides.get(id);
    if (forced !== undefined) return jsonResp(forced, { error: "forced" });
    const hit = atomsDb.get(id);
    if (!hit) return jsonResp(404, { error: "atom.unknown" });
    return jsonResp(200, hit);
  }
  if (path.startsWith("/api/v1/runs/") || path.startsWith("/api/v1/asks/")) {
    return jsonResp(waitingDetailResp.status, waitingDetailResp.body);
  }
  return jsonResp(404, { error: "path.unknown" });
};

const defaults = defaultShellGlobals();
const restoreGlobals = installShellPage({
  window: {
    ...(defaults.window as Record<string, unknown>),
    location: locationMock,
    history: historyMock,
    sessionStorage: sessionStorageMock,
    addEventListener(type: string, fn: PopListener) {
      if (type === "popstate") popListeners.push(fn);
    },
    removeEventListener(type: string, fn: PopListener) {
      if (type === "popstate") {
        const i = popListeners.indexOf(fn);
        if (i !== -1) popListeners.splice(i, 1);
      }
    },
  },
  document: {
    ...(defaults.document as Record<string, unknown>),
    title: "",
    activeElement: null,
  },
});

for (const [key, value] of [
  ["history", historyMock],
  ["location", locationMock],
  ["sessionStorage", sessionStorageMock],
  ["fetch", fetchMock],
] as const) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true, enumerable: true });
}

afterAll(() => {
  restoreGlobals();
  for (const [key, desc] of savedExtra) {
    if (desc !== undefined) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

// Dynamic imports keep root server `bun check` isolated from DOM shell modules.
const FOCUS_MOD = "../shell/focus";
const ADDRESS_MOD = "../shell/address";
const ROUTES_MOD = "../shell/address-routes";
const SESSION_MOD = "../shell/session";
const LIVE_SYNC_MOD = "../shell/live-sync";
const LIVE_MOD = "../shell/live";
const FIRST_LEVEL_MOD = "../shell/first-level";
const ATOMS_STORE_MOD = "../shell/atoms-store";
const STATE_MOD = "../shell/state";
const ANNOUNCE_MOD = "../shell/announce";

type Sig<T> = { value: T };

const focus = (await import(FOCUS_MOD)) as {
  FOCUS_KEY: string;
  focusOn: Sig<{ id: string; who: string } | null>;
  focusInside: { current: { id: string; place: { id: string; chosen: string | null; open: boolean } } | null };
  setFocus: (pair: readonly [string, string] | null) => void;
  validFocus: (raw: unknown, who: string | null) => readonly [string, string] | null;
  focusedAtomOn: <T extends { id: string }>(way: readonly T[]) => T | null;
};

const address = (await import(ADDRESS_MOD)) as {
  follow: () => void;
  forgetTrail: () => void;
  go: (view: Record<string, unknown>, step?: Record<string, unknown>, focus?: boolean) => void;
  up: (view: Record<string, unknown>, slide?: boolean) => void;
  closeStep: () => void;
  here: () => Record<string, unknown>;
  show: (view: Record<string, unknown> | null, step?: Record<string, unknown>, focus?: boolean, fromPop?: boolean, fromLoad?: boolean) => Promise<void>;
  showAddress: () => Promise<void>;
  replacePath: (pathname: string, cleanStep?: boolean) => void;
  replaceStepState: (patch: Record<string, unknown>) => void;
  canGoBackTo: (pathname: string) => boolean;
  syncDocumentTitle: () => void;
  _nav: {
    setPendingReplace: (r: { target: Record<string, unknown>; message: string; nextWay?: unknown[]; focus?: readonly [string, string] | null } | null) => void;
    setSuppressNextMove: (v: boolean) => void;
    suppressNextPopFocusAnnounce: () => void;
    nowPos: () => number;
    trail: Map<number, { path: string; stepped: boolean; focus?: string | null }>;
  };
};

const routes = (await import(ROUTES_MOD)) as {
  showWaitingDetail: (id: string, now: number, who: string | null, first: boolean, finish: (skipFocus: boolean) => void, opts?: Record<string, unknown>) => Promise<void>;
  showSiteDetail: (id: string, now: number, who: string | null, first: boolean, finish: (skipFocus: boolean) => void) => Promise<void>;
  showAtoms: (view: { place: "atoms"; id: string | null; bin?: boolean }, step: Record<string, unknown>, now: number, who: string | null, first: boolean, finish: (skipFocus: boolean) => void) => Promise<void>;
  stepUpFromGone: (target: Record<string, unknown>, gone: string | readonly string[], message: string, nextWay?: unknown[], opts?: { clearFocus?: boolean }) => void;
  leaveRevokedApp: (atom: { id: string; name: string; type: string }, message: string) => void;
  leaveEmptyDocumentList: (atom: { id: string; name: string; type: string }) => void;
};

const session = (await import(SESSION_MOD)) as {
  start: () => Promise<void>;
  signOut: () => Promise<void>;
  remoteSignOut: () => void;
};

const liveSync = (await import(LIVE_SYNC_MOD)) as {
  startLiveSync: () => void;
  stopLiveSync: () => void;
  refreshWay: (who: string) => void;
  handleNotice: (ev: { kind: string; atoms?: string[]; roots?: boolean; apps?: boolean; asks?: boolean }) => void;
  handleReconnect: (reconnect: boolean) => void;
};

const live = (await import(LIVE_MOD)) as {
  stopLive: () => void;
  sentWatchedAtoms: Sig<Set<string> | null>;
};

const firstLevel = (await import(FIRST_LEVEL_MOD)) as {
  levels: Sig<{ mine: { id: string; name: string; type: string } | null; others: unknown[]; system: unknown[]; vault: boolean; moreRoots: boolean } | null>;
};

const state = (await import(STATE_MOD)) as {
  me: Sig<{ id: string; name: string; directory: string | null } | null>;
  place: Sig<string>;
  way: Sig<Array<{ id: string; name: string; type: string; path?: string[]; parent_id?: string | null }>>;
  chosenId: Sig<string | null>;
  atomsOpen: Sig<boolean>;
  atomsBin: Sig<boolean>;
  opened: Sig<Record<string, unknown> | null>;
  pendingOpenMode: Sig<Record<string, unknown> | null>;
  deletedWhileEditing: Sig<string | null>;
  notice: Sig<{ text: string; tone: string; action?: { label: string; onClick: () => void } } | null>;
  inspecting: Sig<boolean>;
  looking: Sig<boolean>;
  seeking: Sig<boolean>;
  currentVisit: () => number;
  forget: () => void;
  registerFrameHooks: (hooks: { cancelOpenings?: () => void }) => void;
};

const announce = (await import(ANNOUNCE_MOD)) as {
  announced: Sig<{ text: string; seq: number } | null>;
};

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

const resetHistory = (pathname = "/", st: unknown = null) => {
  entries.length = 0;
  entries.push({ state: cloneState(st), pathname, search: "", hash: "" });
  histIndex = 0;
  popListeners.length = 0;
  address.forgetTrail();
  address.follow();
};

const seedDefaultTree = () => {
  atomsDb.clear();
  const mine = { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory", parent_id: null, path: ["DirUser00001"] };
  const f1 = { id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "DirUser00001", path: ["DirUser00001", "Folder000001"] };
  const sub1 = { id: "SubFold00001", name: "Kitchen", type: "atom.folder", parent_id: "Folder000001", path: ["DirUser00001", "Folder000001", "SubFold00001"] };
  const sub2 = { id: "SubFold00002", name: "Bath", type: "atom.folder", parent_id: "SubFold00001", path: ["DirUser00001", "Folder000001", "SubFold00001", "SubFold00002"] };
  const doc1 = { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "SubFold00001", path: ["DirUser00001", "Folder000001", "SubFold00001", "DocFile00001"] };
  const outside = { id: "OutsideDir01", name: "Recipes", type: "atom.folder", parent_id: "DirUser00001", path: ["DirUser00001", "OutsideDir01"] };
  const p2 = { id: "p2", name: "Archive", type: "atom.folder", parent_id: "DirUser00001", path: ["DirUser00001", "p2"] };
  for (const a of [mine, f1, sub1, sub2, doc1, outside, p2]) atomsDb.set(a.id, a);
  rootsResponse = { atoms: [], next: null };
  firstLevel.levels.value = { mine, others: [], system: [], vault: false, moreRoots: false };
};

beforeEach(() => {
  atomStatusOverrides.clear();
  wayToGate = null;
  liveSync.stopLiveSync();
  sessionMap.clear();
  state.forget();
  focus.setFocus(null);
  announce.announced.value = null;
  seedDefaultTree();
  state.me.value = { id: "User00000001", name: "Ada", directory: "DirUser00001" };
  meResponse = { status: 200, body: { guest: false, user: { id: "User00000001", name: "Ada" }, directory: "DirUser00001", admin: false } };
  waitingDetailResp = { status: 404, body: { error: "not_found" } };
  siteDetailResp = { status: 404, body: { error: "not_found" } };
  gatewayIdResp = "Gateway00001";
  resetHistory("/");
});

describe("Focus state and navigation traps", () => {
  test("SC1: two quick Backs while navigating non-core routes preserve history steps", async () => {
    const pluginScript = `
      import { readFileSync } from "node:fs";
      let releaseFirst;
      let releaseSecond;
      const firstGate = new Promise(r => { releaseFirst = r; });
      const secondGate = new Promise(r => { releaseSecond = r; });
      globalThis.__holdLazy = (name) => {
        if (name === "other") return firstGate;
        return secondGate;
      };
      globalThis.__releaseFirst = () => releaseFirst();
      globalThis.__releaseSecond = () => releaseSecond();
      Bun.plugin({
        name: "hold-lazy-routes",
        setup(build) {
          build.onLoad({ filter: /src\\/shell\\/address-(other|routes)\\.ts$/ }, (args) => {
            const kind = args.path.endsWith("address-other.ts") ? "other" : "routes";
            const src = readFileSync(args.path, "utf8");
            return { contents: "await globalThis.__holdLazy(" + JSON.stringify(kind) + ");\\n" + src, loader: "ts" };
          });
        },
      });
    `;
    const runScript = `
      import { defaultShellGlobals, installShellPage } from "./src/server/testing/shell-globals";
      const entries = [
        { state: { pos: 0 }, pathname: "/atoms/Folder000001", search: "", hash: "" },
        { state: { pos: 1 }, pathname: "/sites/Host00000001", search: "", hash: "" },
        { state: { pos: 2 }, pathname: "/activity", search: "", hash: "" },
      ];
      let histIndex = 2;
      const popListeners = [];
      const replaced = [];
      const parsePath = (u) => new URL(String(u ?? entries[histIndex].pathname), "http://localhost:4280").pathname;
      const loc = { get pathname() { return entries[histIndex].pathname; }, get search() { return ""; }, get hash() { return ""; }, origin: "http://localhost:4280" };
      const hist = {
        scrollRestoration: "auto",
        get length() { return entries.length; },
        get state() { return entries[histIndex].state; },
        pushState(s, _t, u) { entries.splice(histIndex + 1); entries.push({ state: s, pathname: parsePath(u), search: "", hash: "" }); histIndex = entries.length - 1; },
        replaceState(s, _t, u) { replaced.push({ at: histIndex, was: entries[histIndex].pathname, to: parsePath(u) }); entries[histIndex] = { state: s, pathname: parsePath(u), search: "", hash: "" }; },
        back() { histIndex -= 1; const st = entries[histIndex].state; for (const fn of [...popListeners]) fn({ state: st }); },
        go(d) { histIndex += d; const st = entries[histIndex].state; for (const fn of [...popListeners]) fn({ state: st }); },
      };
      const d = defaultShellGlobals();
      installShellPage({
        window: { ...d.window, location: loc, history: hist, addEventListener(t, fn) { if (t === "popstate") popListeners.push(fn); }, removeEventListener() {} },
        document: { ...d.document, title: "", activeElement: null },
      });
      Object.defineProperty(globalThis, "history", { value: hist, configurable: true, writable: true });
      Object.defineProperty(globalThis, "location", { value: loc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "fetch", {
        value: async (input) => {
          const url = new URL(typeof input === "string" ? input : input.url, "http://localhost:4280");
          const ok = (b) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
          if (url.pathname === "/api/v1/atoms/Folder000001") return ok({ id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "DirUser00001", path: ["DirUser00001", "Folder000001"] });
          if (url.pathname === "/api/v1/atoms/DirUser00001") return ok({ id: "DirUser00001", name: "My Atoms", type: "atom.user.directory", parent_id: null, path: ["DirUser00001"] });
          if (url.pathname === "/api/v1/urn/gateway") return ok({ id: "Gateway00001", name: "gateway", type: "folder", parent_id: null, path: ["Gateway00001"] });
          if (url.pathname.endsWith("/children")) return ok({ atoms: [], next: null });
          if (url.pathname === "/api/v1/roots") return ok({ atoms: [], next: null });
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
        },
        configurable: true,
        writable: true,
      });
      const st = await import("./src/shell/state");
      st.me.value = { id: "User00000001", name: "Ada", directory: "DirUser00001" };
      const addr = await import("./src/shell/address");
      addr.follow();
      hist.back();
      hist.back();
      // Release the two held lazy module gates in separate macrotasks.
      await new Promise(r => setTimeout(r, 0));
      globalThis.__releaseFirst();
      await new Promise(r => setTimeout(r, 10));
      globalThis.__releaseSecond();
      await new Promise(r => setTimeout(r, 20));
      console.log(JSON.stringify({ replaced, entries: entries.map(e => e.pathname), path: loc.pathname, place: st.place.value }));
    `;
    const preloadPath = `${process.env.TMPDIR ?? "/tmp"}/atom-hold-lazy-${Date.now()}-${Math.random().toString(36).slice(2)}.ts`;
    await Bun.write(preloadPath, pluginScript);
    try {
      const proc = Bun.spawn(["bun", "--preload", preloadPath, "-e", runScript], {
        cwd: `${import.meta.dir}/../..`,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, err).toBe(0);
      const res = JSON.parse(out.trim().split("\n").at(-1)!) as {
        replaced: Array<{ at: number; was: string; to: string }>;
        entries: string[];
        path: string;
        place: string;
      };
      expect(res.replaced.filter(r => r.at === 0 && r.to === "/sites/Host00000001")).toEqual([]);
      expect(res.entries[0]).toBe("/atoms/Folder000001");
      expect(res.entries[1]).toBe("/sites/Host00000001");
      expect(res.path).toBe("/atoms/Folder000001");
      expect(res.place).toBe("atoms");
    } finally {
      await Bun.$`rm -f ${preloadPath}`.quiet();
    }
  });

  test("UX11: going to Home, You, or Settings cancels an app still opening in flight", async () => {
    let cancelCalls = 0;
    state.registerFrameHooks({
      cancelOpenings: () => {
        cancelCalls++;
      },
    });
    try {
      state.opened.value = null;
      address.go({ place: "home" });
      await flush();
      expect(cancelCalls).toBe(1);

      address.go({ place: "you", entry: null, agent: null });
      await flush();
      expect(cancelCalls).toBe(2);

      address.go({ place: "settings", entry: null });
      await flush();
      expect(cancelCalls).toBe(3);
    } finally {
      state.registerFrameHooks({ cancelOpenings: undefined });
    }
  });

  test("SC1: Back and Forward out of Focus remember the last place inside it", async () => {
    const pair: readonly [string, string] = ["Folder000001", "User00000001"];
    const dir = atomsDb.get("DirUser00001")!;
    const f1 = atomsDb.get("Folder000001")!;
    const sub1 = atomsDb.get("SubFold00001")!;

    // Back from SubFold00001 to /sites keeps SubFold00001 as Focus's remembered place.
    entries.length = 0;
    entries.push(
      { state: { pos: 0, focus: pair }, pathname: "/sites", search: "", hash: "" },
      { state: { pos: 1, focus: pair }, pathname: "/atoms/SubFold00001", search: "", hash: "" },
      { state: { pos: 2, focus: pair }, pathname: "/activity", search: "", hash: "" },
    );
    histIndex = 1;
    popListeners.length = 0;
    address.forgetTrail();
    address.follow();
    focus.setFocus(pair);
    focus.focusInside.current = null;
    state.place.value = "atoms";
    state.atomsBin.value = false;
    state.way.value = [dir, f1, sub1];
    state.chosenId.value = "DocFile00001";
    state.atomsOpen.value = false;

    historyMock.back();
    await flush();
    const afterBack = focus.focusInside.current as { id: string; place: { id: string; chosen: string | null; open: boolean } } | null;
    expect(afterBack).toEqual({
      id: "Folder000001",
      place: { id: "SubFold00001", chosen: "DocFile00001", open: false },
    });
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/SubFold00001");

    // Forward from SubFold00001 to /activity also keeps SubFold00001 as Focus's remembered place.
    entries.length = 0;
    entries.push(
      { state: { pos: 0, focus: pair }, pathname: "/sites", search: "", hash: "" },
      { state: { pos: 1, focus: pair }, pathname: "/atoms/SubFold00001", search: "", hash: "" },
      { state: { pos: 2, focus: pair }, pathname: "/activity", search: "", hash: "" },
    );
    histIndex = 1;
    popListeners.length = 0;
    address.forgetTrail();
    address.follow();
    focus.setFocus(pair);
    focus.focusInside.current = null;
    state.place.value = "atoms";
    state.atomsBin.value = false;
    state.way.value = [dir, f1, sub1];
    state.chosenId.value = "DocFile00001";
    state.atomsOpen.value = false;

    historyMock.go(1);
    await flush();
    const afterFwd = focus.focusInside.current as { id: string; place: { id: string; chosen: string | null; open: boolean } } | null;
    expect(afterFwd).toEqual({
      id: "Folder000001",
      place: { id: "SubFold00001", chosen: "DocFile00001", open: false },
    });
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/SubFold00001");
  });

  test("Trap 1: go pushes a new step when focus changes at the same address, and Back/Forward round-trip", async () => {
    resetHistory("/atoms/Folder000001", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(entries.length).toBe(1);
    expect(focus.focusOn.value).toBeNull();

    // Entering Focus at the same folder URL must push so Back leaves Focus.
    address.go({ place: "atoms", id: "Folder000001" }, { focus: ["Folder000001", "User00000001"] });
    await flush();
    expect(entries.length).toBe(2);
    expect(histIndex).toBe(1);
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect(sessionMap.get(focus.FOCUS_KEY)).toBe(JSON.stringify(["Folder000001", "User00000001"]));

    // Back returns to unfocused entry 0.
    historyMock.back();
    await flush();
    expect(histIndex).toBe(0);
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);

    // Forward re-enters Focus entry 1.
    historyMock.go(1);
    await flush();
    expect(histIndex).toBe(1);
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect(sessionMap.get(focus.FOCUS_KEY)).toBe(JSON.stringify(["Folder000001", "User00000001"]));

    // Leaving Focus at the same address must push so Back returns into Focus.
    address.go({ place: "atoms", id: "Folder000001" }, { focus: null });
    await flush();
    expect(entries.length).toBe(3);
    expect(histIndex).toBe(2);
    expect(focus.focusOn.value).toBeNull();
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();

    historyMock.back();
    await flush();
    expect(histIndex).toBe(1);
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
  });

  test("Trap 2: all { pos } replace sites and replacePath preserve focus", async () => {
    // 2a. up() fallback replace (from !== target)
    resetHistory("/atoms/SubFold00001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    address.up({ place: "atoms", id: "Folder000001" });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // 2b. show(null)
    resetHistory("/unknown", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.show(null, { focus: ["Folder000001", "User00000001"] });
    await flush();
    expect(locationMock.pathname).toBe("/");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // 2c. popstate pendingReplace
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    historyMock.pushState({ pos: 1, focus: ["Folder000001", "User00000001"] }, "", "/atoms/GoneFold0001");
    address._nav.setPendingReplace({ target: { place: "atoms", id: "Folder000001" }, message: VIEW_GONE, nextWay: [atomsDb.get("DirUser00001")!, atomsDb.get("Folder000001")!] });
    address._nav.setSuppressNextMove(true);
    historyMock.go(-1);
    await flush();
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // 2d. showWaitingDetail 404
    resetHistory("/waiting/missing", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    await routes.showWaitingDetail("missing", state.currentVisit(), "User00000001", false, () => {}, {
      loader: async () => ({ fetchAskById: async () => null, clearAskDraftsForRun: () => {} }),
    });
    expect(locationMock.pathname).toBe("/waiting");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // 2e. showSiteDetail 404
    resetHistory("/sites/missing", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    await routes.showSiteDetail("missing", state.currentVisit(), "User00000001", false, () => {});
    expect(locationMock.pathname).toBe("/sites");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // 2f. showAtoms 404 when focused on My Atoms alone (mineOnly) keeps Focus
    resetHistory("/atoms/missing", { pos: 0, focus: ["DirUser00001", "User00000001"] });
    focus.setFocus(["DirUser00001", "User00000001"]);
    state.place.value = "atoms";
    await routes.showAtoms({ place: "atoms", id: "missing" }, { focus: ["DirUser00001", "User00000001"] }, state.currentVisit(), "User00000001", false, () => {});
    expect(locationMock.pathname).toBe("/atoms");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["DirUser00001", "User00000001"]);
    expect(focus.focusOn.value).toEqual({ id: "DirUser00001", who: "User00000001" });

    // 2g. stepUpFromGone fallback replace (delta === 0, goneSteps === 0)
    resetHistory("/atoms/SubFold00001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    routes.stepUpFromGone({ place: "atoms", id: "Folder000001" }, ["/atoms/SubFold00001"], VIEW_GONE, [atomsDb.get("DirUser00001")!, atomsDb.get("Folder000001")!]);
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // 2h. replacePath with cleanStep = true
    resetHistory("/you/agents/a1", { pos: 0, focus: ["Folder000001", "User00000001"] });
    focus.setFocus(["Folder000001", "User00000001"]);
    address.replacePath("/you/agents", true);
    expect(locationMock.pathname).toBe("/you/agents");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);
  });

  test("Trap 3: up, canGoBackTo, stepUpFromGone, leaveRevokedApp, and leaveEmptyDocumentList compare focus in trail", async () => {
    // Unfocused step 0 at /atoms/f1 -> Focused step 1 at /atoms/f1
    resetHistory("/atoms/Folder000001", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "Folder000001" }, { focus: ["Folder000001", "User00000001"] });
    await flush();

    expect(address.canGoBackTo("/atoms/Folder000001")).toBe(false);
    address.up({ place: "atoms", id: "Folder000001" });
    await flush();
    expect(histIndex).toBe(1);
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // Unfocused step 0 at /atoms/f1 -> Focused step 1 at /atoms/sub1
    focus.setFocus(null);
    resetHistory("/atoms/Folder000001", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "SubFold00001" }, { focus: ["Folder000001", "User00000001"] });
    await flush();
    routes.stepUpFromGone({ place: "atoms", id: "Folder000001" }, ["/atoms/SubFold00001"], VIEW_GONE, [atomsDb.get("DirUser00001")!, atomsDb.get("Folder000001")!]);
    expect(histIndex).toBe(1);
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // Both steps in Focus -> up and stepUpFromGone DO step back!
    focus.setFocus(null);
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "SubFold00001" }, { focus: ["Folder000001", "User00000001"] });
    await flush();
    expect(address.canGoBackTo("/atoms/Folder000001")).toBe(true);
    address.up({ place: "atoms", id: "Folder000001" });
    await flush();
    expect(histIndex).toBe(0);
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    // leaveRevokedApp must not step back onto unfocused step at the same atom address.
    focus.setFocus(null);
    resetHistory("/atoms/Folder000001", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "Folder000001" }, { focus: ["Folder000001", "User00000001"], app: "app-1" });
    await flush();
    routes.leaveRevokedApp(atomsDb.get("Folder000001")!, "App removed.");
    expect(histIndex).toBe(1);
    expect((historyMock.state as { app?: unknown; focus?: unknown }).app).toBeUndefined();
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // leaveEmptyDocumentList must not step back onto unfocused step at the same atom address.
    focus.setFocus(null);
    resetHistory("/atoms/Folder000001", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "Folder000001" }, { focus: ["Folder000001", "User00000001"], inside: true });
    await flush();
    routes.leaveEmptyDocumentList(atomsDb.get("Folder000001")!);
    expect(histIndex).toBe(1);
    expect((historyMock.state as { inside?: unknown; focus?: unknown }).inside).toBeUndefined();
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);
  });

  test("Trap 4: go({ place: 'atoms', id: null }) returns to last place inside Focus while Bin stays unaffected", async () => {
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();

    address.go({ place: "atoms", id: "SubFold00001" }, { chosen: "DocFile00001", open: false });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/SubFold00001");

    // Non-Atoms places and Bin keep Focus waiting.
    address.go({ place: "home" });
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    address.go({ place: "atoms", id: null, bin: true });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/bin");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    // Sidebar "Atoms" returns to sub1 with doc1 chosen, still in Focus.
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/SubFold00001");
    expect(state.chosenId.value).toBe("DocFile00001");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    // Cold load on Home with sessionStorage only (no lastInside yet) goes to /atoms/f1.
    focus.setFocus(null);
    sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["Folder000001", "User00000001"]));
    resetHistory("/", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
  });

  test("Trap 5: replacePath keeps focus during mineOnly -> multi-root transition", async () => {
    resetHistory("/atoms", { pos: 0, focus: ["DirUser00001", "User00000001"] });
    await address.showAddress();
    await flush();
    address.replacePath("/atoms/DirUser00001");
    expect(locationMock.pathname).toBe("/atoms/DirUser00001");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["DirUser00001", "User00000001"]);
    expect(focus.focusOn.value).toEqual({ id: "DirUser00001", who: "User00000001" });
  });

  test("step wins over sessionStorage; garbage and wrong user are dropped silently; sign-out clears", async () => {
    // Empty step adopts sessionStorage and writes it to step.
    sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["Folder000001", "User00000001"]));
    resetHistory("/atoms/Folder000001", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // Step wins when both speak.
    sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["SubFold00001", "User00000001"]));
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect(sessionMap.get(focus.FOCUS_KEY)).toBe(JSON.stringify(["Folder000001", "User00000001"]));

    // Garbage and wrong-user step values drop silently and remove from step & sessionStorage.
    for (const bad of ["junk", [123, "User00000001"], ["", "User00000001"], ["Folder000001", "User00000002"]]) {
      sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["Folder000001", "User00000001"]));
      resetHistory("/atoms/Folder000001", { pos: 0, focus: bad });
      await address.showAddress();
      await flush();
      expect(focus.focusOn.value).toBeNull();
      expect(state.notice.value).toBeNull();
      expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
      expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    }

    // Garbage and wrong-user sessionStorage drop silently and remove key.
    for (const bad of ["{bad", '["only"]', '["Folder000001","User00000002"]']) {
      sessionMap.set(focus.FOCUS_KEY, bad);
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();
      expect(focus.focusOn.value).toBeNull();
      expect(state.notice.value).toBeNull();
      expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    }

    // signOut clears Focus and sessionStorage.
    focus.setFocus(["Folder000001", "User00000001"]);
    await session.signOut();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);

    // remoteSignOut clears Focus and sessionStorage.
    state.me.value = { id: "User00000001", name: "Ada", directory: "DirUser00001" };
    focus.setFocus(["Folder000001", "User00000001"]);
    session.remoteSignOut();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);

    // Another user signing in clears Focus and sessionStorage.
    state.me.value = { id: "User00000001", name: "Ada", directory: "DirUser00001" };
    focus.setFocus(["Folder000001", "User00000001"]);
    meResponse = { status: 200, body: { guest: false, user: { id: "User00000002", name: "Bea" }, directory: null, admin: false } };
    resetHistory("/", { pos: 0 });
    await session.start();
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
  });

  test("single ending rule: non-Atoms places wait; leaving folder ends Focus with Go back", async () => {
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    for (const view of [
      { place: "home" },
      { place: "waiting", id: null },
      { place: "activity", tab: "runs", id: null },
      { place: "sites", id: null },
      { place: "vault", name: null },
      { place: "you", entry: null, agent: null },
      { place: "settings", entry: null },
      { place: "atoms", id: null, bin: true },
    ]) {
      address.go(view);
      await flush();
      expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    }

    // Navigating directly from inside Focus to /atoms/outside ends Focus; Go back uses history.back().
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "OutsideDir01" });
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
    expect(state.notice.value?.text).toBe("You left Focus.");
    expect(state.notice.value?.action?.label).toBe("Go back");
    state.notice.value!.action!.onClick();
    await flush();
    expect(histIndex).toBe(0);
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    // Cold open on /atoms/outside with sessionStorage Focus: Go back pushes a new step inside Focus.
    focus.setFocus(null);
    sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["Folder000001", "User00000001"]));
    resetHistory("/atoms/OutsideDir01", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(state.notice.value?.text).toBe("You left Focus.");
    state.notice.value!.action!.onClick();
    await flush();
    expect(entries.length).toBe(2);
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
  });

  test("LV7 refreshWay: move keeps Focus; child gone stays inside Focus; focused folder gone ends Focus (unless editing)", async () => {
    // Move f1 under p2: Focus stays and way updates.
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    live.stopLive();
    atomsDb.set("Folder000001", { id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "p2", path: ["DirUser00001", "p2", "Folder000001"] });
    liveSync.refreshWay("User00000001");
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "p2", "Folder000001"]);

    // Child sub1 deleted: steps up to f1, Focus stays.
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "SubFold00001" });
    await flush();
    live.stopLive();
    atomsDb.delete("SubFold00001");
    liveSync.refreshWay("User00000001");
    await flush();
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    // Focused folder deleted while embedded edit is active: keeps edit and Focus until edit closes.
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    live.stopLive();
    state.opened.value = { embedded: true, mode: "edit", atom: { id: "DocFile00001", name: "Plan", type: "note" } };
    atomsDb.delete("Folder000001");
    liveSync.refreshWay("User00000001");
    await flush();
    expect(state.deletedWhileEditing.value).toBe("DocFile00001");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    // Once edit closes, refreshWay ends Focus without naming f1 and updates document.title.
    live.stopLive();
    state.opened.value = null;
    liveSync.refreshWay("User00000001");
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
    expect(state.notice.value?.text).toBe("Focus ended because that folder is no longer available.");
    expect(state.notice.value?.text).not.toContain("Renovation");
    // f1 was moved under Archive (p2), so stepping up lands on Archive immediately.
    expect(((globalThis as Record<string, unknown>).document as { title: string }).title).toBe("Archive – avioos");
  });

  test("MUST 1: show() given {} reads history.state so closeStep and Waiting dismissal keep Focus", async () => {
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"], chosen: "DocFile00001" });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    // closeStep() calls show(here(), {}) without passing focus explicitly.
    address.closeStep();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);

    // Waiting gone dismissal: replacePath("/waiting", true) then show({ place: "waiting", id: null }, {}).
    address.go({ place: "waiting", id: "gone-ask" });
    await flush();
    address.replacePath("/waiting", true);
    await address.show({ place: "waiting", id: null }, {}, true);
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);
  });

  test("MUST 2: moving the open subfolder out of Focus ends Focus via reconcileFocusForWay", async () => {
    resetHistory("/atoms/SubFold00001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    // Someone else moves sub1 from f1 under Archive (p2).
    live.stopLive();
    atomsDb.set("SubFold00001", { id: "SubFold00001", name: "Kitchen", type: "atom.folder", parent_id: "p2", path: ["DirUser00001", "p2", "SubFold00001"] });
    liveSync.refreshWay("User00000001");
    await flush();
    expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "p2", "SubFold00001"]);
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
    expect(state.notice.value?.text).toBe("You left Focus.");
    expect(state.notice.value?.action?.label).toBe("Go back");
  });

  test("MUST 3: 404 on last place inside Focus steps up to focused folder; only ends Focus when focused folder is gone too", async () => {
    // sub1 gone, f1 still exists: must land on /atoms/f1, keep Focus, and clear stale frame/pendingOpenMode.
    atomsDb.delete("SubFold00001");
    state.pendingOpenMode.value = { id: "SubFold00001", mode: "edit" };
    state.opened.value = { embedded: true, mode: "read", atom: { id: "SubFold00001", name: "Kitchen", type: "atom.folder" } };
    resetHistory("/atoms/SubFold00001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);
    expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000001"]);
    expect(state.pendingOpenMode.value).toBeNull();
    expect(state.opened.value).toBeNull();

    // sub1 gone, fallback wayTo(f1) unreachable: clears way to [], clears stale frame/pendingOpenMode, focusedAtomOn returns null.
    atomStatusOverrides.set("Folder000001", 503);
    state.way.value = [atomsDb.get("DirUser00001")!, atomsDb.get("Folder000001")!];
    state.pendingOpenMode.value = { id: "SubFold00001", mode: "edit" };
    state.opened.value = { embedded: true, mode: "read", atom: { id: "SubFold00001", name: "Kitchen", type: "atom.folder" } };
    resetHistory("/atoms/SubFold00001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    expect(state.way.value).toEqual([]);
    expect(state.pendingOpenMode.value).toBeNull();
    expect(state.opened.value).toBeNull();
    expect(focus.focusedAtomOn(state.way.value)).toBeNull();
    atomStatusOverrides.clear();

    // f1 also gone: falls to /atoms and ends Focus with FOCUS_GONE (no folder name).
    atomsDb.delete("Folder000001");
    resetHistory("/atoms/SubFold00001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    expect(locationMock.pathname).toBe("/atoms");
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
    expect(state.notice.value?.text).toBe("Focus ended because that folder is no longer available.");
    expect(state.notice.value?.text).not.toContain("Renovation");
  });

  test("MUST 4: real selectAtom (including cross-folder) is remembered when leaving Atoms", async () => {
    const atomsStore = (await import(ATOMS_STORE_MOD)) as {
      selectAtom: (atom: { id: string; name: string; type: string }, opts?: { parentPath?: Array<{ id: string; name: string; type: string }> }) => void;
    };
    const doc2 = { id: "doc2", name: "Notes", type: "atom.file.markdown", parent_id: "SubFold00001", path: ["DirUser00001", "Folder000001", "SubFold00001", "doc2"] };
    const docInSub2 = { id: "DocSubFile02", name: "Tile", type: "atom.file.markdown", parent_id: "SubFold00002", path: ["DirUser00001", "Folder000001", "SubFold00001", "SubFold00002", "DocSubFile02"] };
    atomsDb.set(doc2.id, doc2);
    atomsDb.set(docInSub2.id, docInSub2);

    resetHistory("/atoms/SubFold00001", { pos: 0, focus: ["Folder000001", "User00000001"], chosen: "DocFile00001" });
    await address.showAddress();
    await flush();

    // Real selectAtom updates chosenId + history step without calling showAtoms.
    atomsStore.selectAtom(doc2);
    address.go({ place: "home" });
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/SubFold00001");
    expect(state.chosenId.value).toBe("doc2");

    // Cross-folder selectAtom updates way + replaces path without calling showAtoms.
    atomsStore.selectAtom(docInSub2, { parentPath: [atomsDb.get("DirUser00001")!, atomsDb.get("Folder000001")!, atomsDb.get("SubFold00001")!, atomsDb.get("SubFold00002")!] });
    address.go({ place: "home" });
    await flush();
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/SubFold00002");
    expect(state.chosenId.value).toBe("DocSubFile02");
  });

  test("ending an edit in a deleted focused folder runs refreshWay immediately", async () => {
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
      await address.showAddress();
      await flush();

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "DocFile00001", name: "Plan", type: "atom.file.markdown" } };
      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("DocFile00001");
      expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

      state.opened.value = null;
      await flush();
      expect(focus.focusOn.value).toBeNull();
      expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
      expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
      expect(state.notice.value?.text).toBe("Focus ended because that folder is no longer available.");
      expect(((globalThis as Record<string, unknown>).document as { title: string }).title).toBe("My Atoms – avioos");
    } finally {
      liveSync.stopLiveSync();
    }
  });

  test("LV7: ending an edit in a deleted folder (without Focus) runs refreshWay and steps up", async () => {
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "DocFile00001", name: "Plan", type: "atom.file.markdown" } };
      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("DocFile00001");
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000001"]);

      state.opened.value = null;
      await flush();
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001"]);
      expect(state.notice.value?.text).toBe(VIEW_GONE);
      expect(((globalThis as Record<string, unknown>).document as { title: string }).title).toBe("My Atoms – avioos");
    } finally {
      liveSync.stopLiveSync();
    }
  });

  test("validFocus accepts only 12-character alphanumeric kernel IDs", () => {
    expect(focus.validFocus(["Folder000001", "User00000001"], "User00000001")).toEqual(["Folder000001", "User00000001"]);
    for (const bad of ["", "bin", "short", "../escape01", "bad-char-001", "1234567890123", "Folder00000_"]) {
      expect(focus.validFocus([bad, "User00000001"], "User00000001")).toBeNull();
    }
    expect(focus.validFocus(["Folder000001", "short"], "short")).toBeNull();
  });

  test("Go back after leaving Focus falls back to the focused folder when returnTo moved outside", async () => {
    resetHistory("/atoms/SubFold00001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();

    // Go outside Focus (remembering returnTo = SubFold00001).
    address.go({ place: "atoms", id: "OutsideDir01" });
    await flush();
    expect(state.notice.value?.text).toBe("You left Focus.");

    // Move SubFold00001 outside Folder000001 before pressing Go back.
    atomsDb.set("SubFold00001", {
      id: "SubFold00001",
      name: "Kitchen",
      type: "atom.folder",
      parent_id: "OutsideDir01",
      path: ["DirUser00001", "OutsideDir01", "SubFold00001"],
    });
    const goBack = state.notice.value?.action?.onClick;
    expect(goBack).toBeDefined();
    goBack!();
    await flush();
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    expect(state.notice.value).toBeNull();
  });

  test("live way refresh arriving while seeking is deferred until navigation lands", async () => {
    atomGates.clear();
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      let releaseOutside!: () => void;
      atomGates.set("OutsideDir01", () => new Promise<void>(r => { releaseOutside = r; }));
      address.go({ place: "atoms", id: "OutsideDir01" });
      await flush();
      expect(state.seeking.value).toBe(true);

      // Rename OutsideDir01 while seeking; refreshWay must NOT act on Folder000001, and must re-run once landed.
      atomsDb.set("Folder000001", {
        ...atomsDb.get("Folder000001")!,
        name: "RenamedWhileSeeking",
      });
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.way.value.at(-1)?.name).toBe("Renovation");

      atomsDb.set("OutsideDir01", {
        ...atomsDb.get("OutsideDir01")!,
        name: "FreshOutside",
      });
      releaseOutside();
      atomGates.delete("OutsideDir01");
      await flush();
      expect(state.seeking.value).toBe(false);
      expect(state.way.value.at(-1)?.id).toBe("OutsideDir01");
      expect(state.way.value.at(-1)?.name).toBe("FreshOutside");
    } finally {
      atomGates.clear();
      liveSync.stopLiveSync();
    }
  });

  test("SHOULD 6: go follows history.state (step wins) over stale focusOn signal", async () => {
    resetHistory("/atoms/Folder000001", { pos: 0 });
    await address.showAddress();
    await flush();
    // Simulate a stale focusOn signal when the current step itself has no focus.
    focus.setFocus(["Folder000001", "User00000001"]);
    address.go({ place: "atoms", id: "SubFold00001" });
    await flush();
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
    expect(focus.focusOn.value).toBeNull();
  });

  test("SHOULD 7: focusOn and way switch together when wayTo resolves (not before)", async () => {
    resetHistory("/atoms/OutsideDir01", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "OutsideDir01"]);

    // Hold wayTo back while navigating into focused f1.
    let release!: () => void;
    wayToGate = () => new Promise<void>(r => { release = r; });
    address.go({ place: "atoms", id: "Folder000001" }, { focus: ["Folder000001", "User00000001"] });
    await flush();
    // While wayTo is pending, focusOn must NOT flip ahead of way.
    expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "OutsideDir01"]);
    expect(focus.focusOn.value).toBeNull();

    release();
    wayToGate = null;
    await flush();
    expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000001"]);
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
  });

  test("SHOULD 8: up() works after reload using from; go() omits from across a Focus boundary", async () => {
    // Cold reload in Focus with empty in-memory trail: up() still steps back using from.
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    historyMock.pushState({ pos: 1, from: "/atoms/Folder000001", focus: ["Folder000001", "User00000001"] }, "", "/atoms/SubFold00001");
    address.forgetTrail();
    address.follow();
    await address.showAddress();
    await flush();
    address.up({ place: "atoms", id: "Folder000001" });
    await flush();
    expect(histIndex).toBe(0);
    expect(locationMock.pathname).toBe("/atoms/Folder000001");

    // Crossing from unfocused to focused omits `from`, so up() replaces instead of stepping back.
    focus.setFocus(null);
    resetHistory("/atoms/Folder000001", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "SubFold00001" }, { focus: ["Folder000001", "User00000001"] });
    await flush();
    expect((historyMock.state as { from?: unknown }).from).toBeUndefined();
    address.up({ place: "atoms", id: "Folder000001" });
    await flush();
    expect(histIndex).toBe(1);
    expect(locationMock.pathname).toBe("/atoms/Folder000001");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["Folder000001", "User00000001"]);
  });

  test("SHOULD 9: automatic Focus end sets notice Banner only (does not double-announce)", async () => {
    resetHistory("/atoms/Folder000001", { pos: 0, focus: ["Folder000001", "User00000001"] });
    await address.showAddress();
    await flush();
    announce.announced.value = null;

    address.go({ place: "atoms", id: "OutsideDir01" });
    await flush();
    expect(state.notice.value?.text).toBe("You left Focus.");
    expect(announce.announced.value).toBeNull();
  });

  test("post-edit check does not pull user back from go() while target wayTo is pending", async () => {
    atomGates.clear();
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "DocFile00001", name: "Plan", type: "atom.file.markdown" } };
      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("DocFile00001");

      let releaseOutside!: () => void;
      atomGates.set("OutsideDir01", () => new Promise<void>(r => { releaseOutside = r; }));
      address.go({ place: "atoms", id: "OutsideDir01" });
      await flush();

      // While outside is still loading, f1's check must NOT step back or raise VIEW_GONE.
      expect(locationMock.pathname).toBe("/atoms/OutsideDir01");
      expect(histIndex).toBe(1);
      expect(state.notice.value).toBeNull();

      releaseOutside();
      atomGates.delete("OutsideDir01");
      await flush();
      expect(locationMock.pathname).toBe("/atoms/OutsideDir01");
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "OutsideDir01"]);
      expect(state.notice.value).toBeNull();
    } finally {
      atomGates.clear();
      liveSync.stopLiveSync();
    }
  });

  test("post-edit check does not pull user back from Back while target wayTo is pending", async () => {
    atomGates.clear();
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/OutsideDir01", { pos: 0 });
      await address.showAddress();
      await flush();
      address.go({ place: "atoms", id: "Folder000001" });
      await flush();
      expect(histIndex).toBe(1);

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "DocFile00001", name: "Plan", type: "atom.file.markdown" } };
      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("DocFile00001");

      let releaseOutside!: () => void;
      atomGates.set("OutsideDir01", () => new Promise<void>(r => { releaseOutside = r; }));
      historyMock.back();
      await flush();

      expect(locationMock.pathname).toBe("/atoms/OutsideDir01");
      expect(histIndex).toBe(0);
      expect(state.notice.value).toBeNull();

      releaseOutside();
      atomGates.delete("OutsideDir01");
      await flush();
      expect(locationMock.pathname).toBe("/atoms/OutsideDir01");
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "OutsideDir01"]);
      expect(state.notice.value).toBeNull();
    } finally {
      atomGates.clear();
      liveSync.stopLiveSync();
    }
  });

  test("retiring edit frame survives post-edit way check and stepUpFromGone, and tears down on sign-out", async () => {
    const doc = (globalThis as Record<string, unknown>).document as Record<string, unknown>;
    const savedQuery = doc.querySelector;
    const savedCreate = doc.createElement;
    const savedResizeObs = (globalThis as Record<string, unknown>).ResizeObserver;
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const el: any = {
        tagName: tag.toUpperCase(),
        className: "",
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        children: [] as any[],
        parentNode: null as any,
        inert: false,
        tabIndex: 0,
        src: "",
        title: "",
        referrerPolicy: "",
        contentWindow: null,
        isConnected: true,
        setAttribute(k: string, v: string) {
          attrs.set(k, String(v));
          if (k.startsWith("data-")) {
            const dk = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
            this.dataset[dk] = String(v);
          }
        },
        getAttribute(k: string) {
          if (k.startsWith("data-")) {
            const dk = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
            if (dk in this.dataset) return this.dataset[dk]!;
          }
          return attrs.get(k) ?? null;
        },
        removeAttribute(k: string) {
          attrs.delete(k);
        },
        addEventListener() {},
        removeEventListener() {},
        blur() {},
        focus() {},
        getBoundingClientRect() { return { top: 0, left: 0, width: 800, height: 600 }; },
        appendChild(child: any) {
          child.parentNode = this;
          child.isConnected = true;
          this.children.push(child);
          return child;
        },
        remove() {
          this.isConnected = false;
          if (this.parentNode) {
            this.parentNode.children = this.parentNode.children.filter((c: any) => c !== this);
            this.parentNode = null;
          }
        },
      };
      return el;
    };
    const hostEl = makeEl("div");
    const boxEl = makeEl("div");
    doc.querySelector = (sel: string) => (sel === ".main > .frame-host" ? hostEl : null);
    doc.createElement = (tag: string) => makeEl(tag);
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };

    const FRAME_HOST_MOD = "../shell/frame-host";
    const frameHost = (await import(FRAME_HOST_MOD)) as {
      mountOpened: (open: Record<string, unknown>, box: unknown) => void;
      retireShown: () => void;
      teardownFramesSync: () => void;
    };

    leaveCalls = [];
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      live.stopLive();
      const openEdit = {
        app: { id: "AppAtom00001", name: "Text", scope: "@avioos/text", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true },
        atom: { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "Folder000001", revision: 1, updated_at: "2026-01-01T00:00:00Z" },
        back: "Renovation",
        frame: "/api/v1/apps/frame/test-retiring-1",
        token: "tok",
        mode: "edit",
        can_edit: true,
        builtin: true,
        draft: null,
        embedded: true,
      };
      state.opened.value = openEdit;
      frameHost.mountOpened(openEdit, boxEl);
      expect(hostEl.children.length).toBe(1);
      const iframeEl = hostEl.children[0]!;
      expect(iframeEl.getAttribute("data-frame-state")).toBe("shown");

      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("DocFile00001");

      // Retire the edit frame as Done/close does (endDrawnFrame runs before opened = null).
      frameHost.retireShown();
      state.opened.value = null;
      await flush();
      expect(iframeEl.getAttribute("data-frame-state")).toBe("retiring");
      expect(iframeEl.isConnected).toBe(true);
      // While the edit frame retires, way refresh waits: folder stays drawn with no notice yet.
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000001"]);
      expect(state.notice.value).toBeNull();

      // Wait for RETIRE_MS (1s) to finish naturally; then deferred check runs and steps up.
      const deadline = Date.now() + 1_600;
      while (Date.now() < deadline && iframeEl.isConnected) {
        await new Promise(r => setTimeout(r, 20));
      }
      await flush();
      expect(iframeEl.isConnected).toBe(false);
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001"]);
      expect(state.notice.value?.text).toBe(VIEW_GONE);

      // Direct stepUpFromGone while a retiring edit frame stands still preserves it; sign-out destroys it.
      const openEdit2 = { ...openEdit, frame: "/api/v1/apps/frame/test-retiring-2" };
      frameHost.mountOpened(openEdit2, boxEl);
      const iframe2 = hostEl.children[0]!;
      frameHost.retireShown();
      expect(iframe2.isConnected).toBe(true);
      routes.stepUpFromGone({ place: "atoms", id: "DirUser00001" }, "/atoms/Folder000001", VIEW_GONE, [atomsDb.get("DirUser00001")!]);
      await flush();
      expect(iframe2.isConnected).toBe(true);
      expect(iframe2.getAttribute("data-frame-state")).toBe("retiring");
      frameHost.teardownFramesSync();
      expect(iframe2.isConnected).toBe(false);
    } finally {
      frameHost.teardownFramesSync();
      liveSync.stopLiveSync();
      doc.querySelector = savedQuery;
      doc.createElement = savedCreate;
      if (savedResizeObs !== undefined) (globalThis as Record<string, unknown>).ResizeObserver = savedResizeObs;
      else delete (globalThis as Record<string, unknown>).ResizeObserver;
    }
  });

  test("opening.ts retires edit frame before clearing opened.value inside one batch", async () => {
    const doc = (globalThis as Record<string, unknown>).document as Record<string, unknown>;
    const savedQuery = doc.querySelector;
    const savedCreate = doc.createElement;
    const savedResizeObs = (globalThis as Record<string, unknown>).ResizeObserver;
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const el: any = {
        tagName: tag.toUpperCase(),
        className: "",
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        children: [] as any[],
        parentNode: null as any,
        inert: false,
        tabIndex: 0,
        src: "",
        title: "",
        referrerPolicy: "",
        contentWindow: null,
        isConnected: true,
        setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
        getAttribute(k: string) {
          if (k.startsWith("data-")) {
            const dk = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
            if (dk in this.dataset) return this.dataset[dk]!;
          }
          return attrs.get(k) ?? null;
        },
        removeAttribute(k: string) { attrs.delete(k); },
        addEventListener() {},
        removeEventListener() {},
        blur() {},
        focus() {},
        getBoundingClientRect() { return { top: 0, left: 0, width: 800, height: 600 }; },
        appendChild(child: any) { child.parentNode = this; child.isConnected = true; this.children.push(child); return child; },
        remove() { this.isConnected = false; if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((c: any) => c !== this); this.parentNode = null; } },
      };
      return el;
    };
    const hostEl = makeEl("div");
    const boxEl = makeEl("div");
    doc.querySelector = (sel: string) => (sel === ".main > .frame-host" ? hostEl : null);
    doc.createElement = (tag: string) => makeEl(tag);
    (globalThis as Record<string, unknown>).ResizeObserver = class { observe() {} disconnect() {} };

    const FRAME_HOST_MOD = "../shell/frame-host";
    const SIGNALS_MOD = "@preact/signals";
    const frameHost = (await import(FRAME_HOST_MOD)) as {
      mountOpened: (open: Record<string, unknown>, box: unknown) => void;
      retireShown: () => void;
      teardownFramesSync: () => void;
    };
    const { effect } = (await import(SIGNALS_MOD)) as { effect: (fn: () => void) => () => void };
    const { OPENING_MOD } = { OPENING_MOD: "../shell/opening" };
    const opening = (await import(OPENING_MOD)) as {
      openIn: (app: Record<string, unknown>, atom: Record<string, unknown>, consent?: string, mode?: string) => Promise<unknown>;
      closeOpened: () => void;
    };

    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      live.stopLive();
      const app = { id: "app-order", name: "Text", scope: "@avioos/text", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true };
      const atom = { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "Folder000001", revision: 1, updated_at: "2026-01-01T00:00:00Z" };
      await opening.openIn(app, atom, undefined, "edit");
      await flush();
      expect(state.opened.value).not.toBeNull();
      frameHost.mountOpened(state.opened.value!, boxEl);
      const iframeEl = hostEl.children[0]!;
      expect(iframeEl.getAttribute("data-frame-state")).toBe("shown");

      // Record iframe state at the exact synchronous moment an `opened` observer sees `null`.
      let stateWhenOpenedCleared: string | null = null;
      const stop = effect(() => {
        if (state.opened.value === null) {
          stateWhenOpenedCleared = iframeEl.getAttribute("data-frame-state");
        }
      });
      opening.closeOpened();
      stop();
      expect(state.opened.value).toBeNull();
      expect(stateWhenOpenedCleared as string | null).toBe("retiring");
    } finally {
      frameHost.teardownFramesSync();
      liveSync.stopLiveSync();
      doc.querySelector = savedQuery;
      doc.createElement = savedCreate;
      if (savedResizeObs !== undefined) (globalThis as Record<string, unknown>).ResizeObserver = savedResizeObs;
      else delete (globalThis as Record<string, unknown>).ResizeObserver;
    }
  });

  test("post-edit check survives a 503 and re-checks on reconnect", async () => {
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "DocFile00001", name: "Plan", type: "atom.file.markdown" } };
      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("DocFile00001");

      // End edit while Folder000001 returns 503 (unreachable): stays in folder, flag stays up.
      atomStatusOverrides.set("Folder000001", 503);
      state.opened.value = null;
      await flush();
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000001"]);

      // Service returns (404); reconnect re-checks the pending way.
      atomStatusOverrides.delete("Folder000001");
      liveSync.handleReconnect(true);
      const deadline = Date.now() + 500;
      while (Date.now() < deadline && state.way.value.some(a => a.id === "Folder000001")) {
        await new Promise(r => setTimeout(r, 15));
      }
      await flush();
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001"]);
      expect(state.notice.value?.text).toBe(VIEW_GONE);
    } finally {
      atomStatusOverrides.clear();
      liveSync.stopLiveSync();
    }
  });

  test("post-edit check survives a 503 and re-checks on an unrelated live notice", async () => {
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "DocFile00001", name: "Plan", type: "atom.file.markdown" } };
      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("DocFile00001");

      atomStatusOverrides.set("Folder000001", 503);
      state.opened.value = null;
      await flush();
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000001"]);

      atomStatusOverrides.delete("Folder000001");
      liveSync.handleNotice({ kind: "changed", atoms: ["Unrelated001"] });
      const deadline = Date.now() + 500;
      while (Date.now() < deadline && state.way.value.some(a => a.id === "Folder000001")) {
        await new Promise(r => setTimeout(r, 15));
      }
      await flush();
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001"]);
      expect(state.notice.value?.text).toBe(VIEW_GONE);
    } finally {
      atomStatusOverrides.clear();
      liveSync.stopLiveSync();
    }
  });

  test("stopLiveSync resets wayRunning so a hung check from User 1 never blocks User 2", async () => {
    atomGates.clear();
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      let releaseOld!: () => void;
      atomGates.set("Folder000001", () => new Promise<void>(r => { releaseOld = r; }));
      live.stopLive();
      liveSync.refreshWay("User00000001");
      await flush();

      // Switch session while User 1's wayTo is still hung.
      liveSync.stopLiveSync();
      live.stopLive();
      state.me.value = { id: "User00000002", name: "Bob", directory: "DirUser00002" };
      atomGates.delete("Folder000001");
      atomsDb.set("Folder000001", { ...atomsDb.get("Folder000001")!, name: "ForBob" });
      liveSync.startLiveSync();
      liveSync.refreshWay("User00000002");
      await flush();
      expect(state.way.value.at(-1)?.name).toBe("ForBob");

      // Releasing User 1's old promise must not disturb User 2.
      releaseOld();
      await flush();
      expect(state.way.value.at(-1)?.name).toBe("ForBob");
    } finally {
      atomGates.clear();
      liveSync.stopLiveSync();
    }
  });

  test("restoring a deleted folder and moving into a subfolder clears pendingWayAfterEdit", async () => {
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "DocFile00001", name: "Plan", type: "atom.file.markdown" } };
      const savedFolder = atomsDb.get("Folder000001")!;
      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("DocFile00001");

      // Restore Folder000001 and step into SubFold00001 while ending the edit.
      atomsDb.set("Folder000001", savedFolder);
      address.go({ place: "atoms", id: "SubFold00001" });
      await flush();
      state.opened.value = null;
      await flush();
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000001", "SubFold00001"]);

      // Wait past the 250 ms coalescer window to confirm no trailing refresh fires.
      atomFetchIds = [];
      liveSync.handleNotice({ kind: "changed", atoms: ["Unrelated001"] });
      for (const end = Date.now() + 300; Date.now() < end; ) {
        await new Promise(r => setTimeout(r, 20));
      }
      await flush();
      expect(atomFetchIds).toEqual([]);
    } finally {
      liveSync.stopLiveSync();
    }
  });

  test("way refresh overtaken by same-folder Back re-checks and steps up on 404", async () => {
    atomGates.clear();
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0, chosen: "DocFile00001" });
      await address.showAddress();
      await flush();
      address.go({ place: "atoms", id: "Folder000001" }, { open: true, chosen: "DocFile00002" });
      await flush();
      expect(histIndex).toBe(1);

      live.stopLive();
      let releaseFolder!: () => void;
      atomGates.set("Folder000001", () => new Promise<void>(r => { releaseFolder = r; }));
      atomsDb.delete("Folder000001");
      liveSync.refreshWay("User00000001");
      await flush();

      // Press Back between two choices in the same folder while wayTo(Folder000001) is in flight.
      historyMock.back();
      await flush();
      expect(histIndex).toBe(0);
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000001"]);

      releaseFolder();
      atomGates.delete("Folder000001");
      await flush();
      // Give any queued follow-up refresh a moment to complete.
      const deadline = Date.now() + 400;
      while (Date.now() < deadline && state.way.value.some(a => a.id === "Folder000001")) {
        await new Promise(r => setTimeout(r, 15));
      }
      await flush();
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001"]);
      expect(state.notice.value?.text).toBe(VIEW_GONE);
    } finally {
      atomGates.clear();
      liveSync.stopLiveSync();
    }
  });

  test("known-way Back in Explorer with 40 open folders triggers zero listing requests", async () => {
    const atomsStore = (await import(ATOMS_STORE_MOD)) as {
      expandedIds: Sig<Set<string>>;
      ensureFolderLoaded: (id: string) => Promise<unknown>;
    };
    const SIGNALS_MOD = "@preact/signals";
    const PREFS_MOD = "../shell/prefs";
    const LAYOUT_MOD = "../shell/ui/layout";
    const { atomsView } = (await import(PREFS_MOD)) as { atomsView: Sig<string> };
    const { atomsWide } = (await import(LAYOUT_MOD)) as { atomsWide: Sig<boolean> };
    const prevView = atomsView.value;
    const prevWide = atomsWide.value;
    atomsView.value = "explorer";
    atomsWide.value = true;
    liveSync.startLiveSync();
    try {
      resetHistory("/atoms/Folder000001", { pos: 0, chosen: "DocFile00001" });
      await address.showAddress();
      await flush();

      const ids: string[] = [];
      for (let i = 0; i < 40; i++) {
        const fid = `OpenFold${String(i).padStart(4, "0")}`;
        ids.push(fid);
        atomsDb.set(fid, { id: fid, name: `F${i}`, type: "atom.folder", parent_id: "Folder000001", path: ["DirUser00001", "Folder000001", fid] });
      }
      // Put only the last 32 folders in the real watched set; the first 8 lie past the 32-atom cap.
      live.sentWatchedAtoms.value = new Set(ids.slice(8));
      for (const fid of ids) {
        await atomsStore.ensureFolderLoaded(fid);
      }
      atomsStore.expandedIds.value = new Set(ids);
      await flush();

      // Forward then Back between two steps in the same folder in Explorer (way is already known, atomsOpen stays false).
      const SIGNALS_MOD = "@preact/signals";
      const { effect } = (await import(SIGNALS_MOD)) as { effect: (fn: () => void) => () => void };
      address.go({ place: "atoms", id: "Folder000001" }, { about: true, chosen: "DocFile00002" });
      await flush();
      const seekingSeen: boolean[] = [];
      const stopWatch = effect(() => {
        seekingSeen.push(state.seeking.value);
      });
      childrenFetchIds = [];
      historyMock.back();
      await flush();
      await new Promise(r => setTimeout(r, 20));
      await flush();
      stopWatch();
      expect(seekingSeen).not.toContain(true);
      expect(childrenFetchIds).toEqual([]);
    } finally {
      live.sentWatchedAtoms.value = null;
      atomsStore.expandedIds.value = new Set();
      atomsView.value = prevView;
      atomsWide.value = prevWide;
      liveSync.stopLiveSync();
    }
  });

  test("standalone AppView deletion or revocation of focused folder ends Focus with FOCUS_GONE", async () => {
    const LIVE_SYNC_APPS_MOD = "../shell/live-sync-apps";
    const { FOCUS_GONE } = await import("../shell/words");
    const liveSyncApps = (await import(LIVE_SYNC_APPS_MOD)) as {
      refreshOpened: (who: string, wantAtom: boolean, wantApps: boolean) => void;
    };
    const app = { id: "app-1", name: "Editor", scope: "@avioos/editor", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true };
    const docAtom = { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "Folder000001", path: ["DirUser00001", "Folder000001", "DocFile00001"] };
    focus.setFocus(["Folder000001", "User00000001"]);
    resetHistory("/atoms/DocFile00001", { pos: 1, app: "app-1", focus: ["Folder000001", "User00000001"] });
    state.place.value = "atoms";
    state.way.value = [
      { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory" },
      { id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "DirUser00001" },
      docAtom,
    ];
    state.opened.value = { app, atom: docAtom, back: "Renovation", embedded: false };
    state.notice.value = null;

    // Delete both file and focused folder so nearestSurviving lands on DirUser00001.
    atomsDb.delete("DocFile00001");
    atomsDb.delete("Folder000001");
    liveSyncApps.refreshOpened("User00000001", true, true);
    await new Promise(r => setTimeout(r, 30));
    await flush();

    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.get(focus.FOCUS_KEY)).toBeUndefined();
    const n1 = state.notice.value as { text: string; action?: unknown } | null;
    expect(n1?.text).toBe(FOCUS_GONE);
    expect(n1?.action).toBeUndefined();
  });

  test("standalone AppView file moved out of focused folder reconciles Focus and updates title", async () => {
    const LIVE_SYNC_APPS_MOD = "../shell/live-sync-apps";
    const { LEFT_FOCUS } = await import("../shell/words");
    const liveSyncApps = (await import(LIVE_SYNC_APPS_MOD)) as {
      refreshOpened: (who: string, wantAtom: boolean, wantApps: boolean) => void;
    };
    const app = { id: "app-1", name: "Editor", scope: "@avioos/editor", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true };
    const docAtom = { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "Folder000001", path: ["DirUser00001", "Folder000001", "DocFile00001"] };
    focus.setFocus(["Folder000001", "User00000001"]);
    resetHistory("/atoms/DocFile00001", { pos: 1, app: "app-1", focus: ["Folder000001", "User00000001"] });
    state.place.value = "atoms";
    state.way.value = [
      { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory" },
      { id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "DirUser00001" },
      docAtom,
    ];
    state.opened.value = { app, atom: docAtom, back: "Renovation", embedded: false };
    state.notice.value = null;

    // Move DocFile00001 out from under Folder000001 to Folder000002 while app-1 still opens it.
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/apps?")) return jsonResp(200, { apps: [app] });
      return prevFetch(input, init);
    }) as unknown as typeof fetch;
    try {
      atomsDb.set("Folder000002", { id: "Folder000002", name: "Archive", type: "atom.folder", parent_id: "DirUser00001", path: ["DirUser00001", "Folder000002"] });
      atomsDb.set("DocFile00001", { ...docAtom, parent_id: "Folder000002", path: ["DirUser00001", "Folder000002", "DocFile00001"] });
      liveSyncApps.refreshOpened("User00000001", true, false);
      const deadline = Date.now() + 1000;
      while (focus.focusOn.value !== null && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15));
        await flush();
      }
      await new Promise(r => setTimeout(r, 30));
      await flush();

      expect(focus.focusOn.value).toBeNull();
      expect(sessionMap.get(focus.FOCUS_KEY)).toBeUndefined();
      const n2 = state.notice.value as { text: string } | null;
      expect(n2?.text).toBe(LEFT_FOCUS);
      expect(state.way.value.map(a => a.id)).toEqual(["DirUser00001", "Folder000002", "DocFile00001"]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("forgetTrail drops a pending Focus View Transition callback on sign-out", async () => {
    const doc = (globalThis as unknown as { document: { documentElement: { dataset?: Record<string, string> }; startViewTransition?: unknown } }).document;
    const savedStartVT = doc.startViewTransition;
    const savedDataset = doc.documentElement.dataset;
    doc.documentElement.dataset = {};
    let heldCallback: (() => Promise<void>) | null = null;
    doc.startViewTransition = (cb: () => Promise<void>) => {
      heldCallback = cb;
      return { finished: Promise.resolve(), skipTransition() {} };
    };
    const restoreGlobals = installShellGlobals({
      document: doc,
      window: (globalThis as unknown as { window: unknown }).window,
      localStorage: (globalThis as unknown as { localStorage: unknown }).localStorage,
      getComputedStyle: () => ({
        getPropertyValue: (prop: string) => (prop === "--push" ? "300ms" : ""),
      }),
    });
    const ATOMS_STORE_MOD_LOCAL = ATOMS_STORE_MOD;
    const atomsStore = (await import(ATOMS_STORE_MOD_LOCAL)) as { expandedIds: Sig<Set<string>> };
    try {
      state.me.value = { id: "User00000001", name: "Ada", directory: "DirUser00001" };
      state.way.value = [];
      atomsStore.expandedIds.value = new Set();
      let leaked = false;
      (address.go as (v: Record<string, unknown>, s?: Record<string, unknown>, f?: boolean, d?: string | null, sc?: unknown, before?: () => void) => void)(
        { place: "atoms", id: "Folder000001" },
        { focus: ["Folder000001", "User00000001"] },
        true,
        "focus",
        undefined,
        () => {
          leaked = true;
          state.way.value = [{ id: "Folder000001", name: "Secret", type: "atom.folder" }];
          atomsStore.expandedIds.value = new Set(["Folder000001"]);
        },
      );
      expect(heldCallback).not.toBeNull();
      // Sign out before the View Transition callback fires.
      address.forgetTrail();
      state.me.value = null;
      state.way.value = [];
      atomsStore.expandedIds.value = new Set();
      focus.setFocus(null);

      await heldCallback!();
      await flush();

      expect(leaked).toBe(false);
      expect(state.way.value).toEqual([]);
      expect(atomsStore.expandedIds.value.size).toBe(0);
      expect(focus.focusOn.value).toBeNull();

      // Next person's visit fetches from the API instead of reusing the prior person's way.
      state.me.value = { id: "User00000002", name: "Bob", directory: "DirUser00002" };
      atomFetchIds.length = 0;
      resetHistory("/atoms/Folder000001", { pos: 0 });
      await address.showAddress();
      await flush();
      expect(atomFetchIds).toContain("Folder000001");
    } finally {
      restoreGlobals();
      if (savedStartVT !== undefined) doc.startViewTransition = savedStartVT;
      else delete doc.startViewTransition;
      if (savedDataset !== undefined) doc.documentElement.dataset = savedDataset;
      else delete doc.documentElement.dataset;
      atomsStore.expandedIds.value = new Set();
    }
  });

  test("fromPop turning Focus on or off announces once, and suppressNextPopFocusAnnounce avoids duplicates", async () => {
    address.follow();
    resetHistory("/atoms/Folder000001", { pos: 0, focus: null });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toBeNull();

    // Push a Focus step and step Back/Forward via popstate.
    address.go({ place: "atoms", id: "Folder000001" }, { focus: ["Folder000001", "User00000001"] });
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });

    announce.announced.value = null;
    historyMock.back();
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect((announce.announced.value as { text: string } | null)?.text).toBe("Left Focus");

    announce.announced.value = null;
    historyMock.go(1);
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
    const a2 = announce.announced.value as { text: string } | null;
    expect(a2?.text).toContain("Focus on");
    expect(a2?.text).toContain("Renovation");

    // leaveFocus()'s suppress flag prevents a duplicate announcement on history.back().
    announce.announced.value = null;
    address._nav.suppressNextPopFocusAnnounce();
    historyMock.back();
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(announce.announced.value).toBeNull();
  });

  test("closeGoneAtom ignores stale deletion result after user navigated to another focused folder", async () => {
    const LIVE_SYNC_APPS_MOD = "../shell/live-sync-apps";
    const liveSyncApps = (await import(LIVE_SYNC_APPS_MOD)) as {
      refreshOpened: (who: string, wantAtom: boolean, wantApps: boolean) => void;
    };
    const app = { id: "app-1", name: "Editor", scope: "@avioos/editor", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true };
    const docAtom = { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "Folder000001", path: ["DirUser00001", "Folder000001", "DocFile00001"] };
    const otherFolder = { id: "Folder000002", name: "Garden", type: "atom.folder", parent_id: "DirUser00001", path: ["DirUser00001", "Folder000002"] };
    atomsDb.set("Folder000002", otherFolder);
    focus.setFocus(["Folder000001", "User00000001"]);
    resetHistory("/atoms/DocFile00001", { pos: 1, app: "app-1", focus: ["Folder000001", "User00000001"] });
    state.place.value = "atoms";
    state.way.value = [
      { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory" },
      { id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "DirUser00001" },
      docAtom,
    ];
    state.opened.value = { app, atom: docAtom, back: "Renovation", embedded: false };
    state.notice.value = null;

    // Delete file and folder, and hold the Folder000001 lookup inside nearestSurviving
    // (keeping DirUser00001 ungated so navigating to Folder000002 finishes immediately).
    atomsDb.delete("DocFile00001");
    atomsDb.delete("Folder000001");
    let releaseFolder!: () => void;
    let enteredNearest!: () => void;
    const nearestStarted = new Promise<void>(r => { enteredNearest = r; });
    atomGates.set("Folder000001", () => {
      enteredNearest();
      return new Promise<void>(r => { releaseFolder = r; });
    });
    try {
      liveSyncApps.refreshOpened("User00000001", true, true);
      await nearestStarted;

      // Navigate to a different surviving folder and focus it while nearestSurviving is still waiting.
      address.go({ place: "atoms", id: "Folder000002" }, { focus: ["Folder000002", "User00000001"] });
      await flush();
      expect(focus.focusOn.value).toEqual({ id: "Folder000002", who: "User00000001" });
      state.notice.value = null;

      releaseFolder();
      await new Promise(r => setTimeout(r, 30));
      await flush();

      expect(focus.focusOn.value).toEqual({ id: "Folder000002", who: "User00000001" });
      expect(state.notice.value).toBeNull();
      expect(state.way.value.at(-1)?.id).toBe("Folder000002");
    } finally {
      atomGates.delete("Folder000001");
      releaseFolder?.();
    }
  });

  test("closeGoneAtom keeps Focus and retries on reconnect when ancestor read is unreachable", async () => {
    const LIVE_SYNC_APPS_MOD = "../shell/live-sync-apps";
    const liveSyncApps = (await import(LIVE_SYNC_APPS_MOD)) as {
      refreshOpened: (who: string, wantAtom: boolean, wantApps: boolean) => void;
    };
    const app = { id: "app-1", name: "Editor", scope: "@avioos/editor", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true };
    const docAtom = { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "Folder000001", path: ["DirUser00001", "Folder000001", "DocFile00001"] };
    focus.setFocus(["Folder000001", "User00000001"]);
    resetHistory("/atoms/DocFile00001", { pos: 1, app: "app-1", focus: ["Folder000001", "User00000001"] });
    state.place.value = "atoms";
    state.way.value = [
      { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory" },
      { id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "DirUser00001" },
      docAtom,
    ];
    state.opened.value = { app, atom: docAtom, back: "Renovation", embedded: false };
    state.notice.value = null;

    liveSync.startLiveSync();
    try {
      atomsDb.delete("DocFile00001");
      atomStatusOverrides.set("Folder000001", 503);
      liveSyncApps.refreshOpened("User00000001", true, true);
      const deadline = Date.now() + 1000;
      while (state.opened.value !== null && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15));
        await flush();
      }
      await flush();

      expect(focus.focusOn.value).toEqual({ id: "Folder000001", who: "User00000001" });
      expect((state.notice.value as { text: string } | null)?.text).toBe(VIEW_GONE);
      expect(state.way.value.at(-1)?.id).toBe("Folder000001");

      // Once avioos is reachable again and reports Folder000001 deleted, reconnect re-checks and ends Focus.
      atomStatusOverrides.delete("Folder000001");
      atomsDb.delete("Folder000001");
      liveSync.handleReconnect(true);
      const { FOCUS_GONE } = await import("../shell/words");
      const deadline2 = Date.now() + 1000;
      while (focus.focusOn.value !== null && Date.now() < deadline2) {
        await new Promise(r => setTimeout(r, 15));
        await flush();
      }
      expect(focus.focusOn.value).toBeNull();
      expect((state.notice.value as { text: string } | null)?.text).toBe(FOCUS_GONE);
    } finally {
      atomStatusOverrides.delete("Folder000001");
      liveSync.stopLiveSync();
    }
  });

  test("embedded refreshOpened still delivers revision update if Focus is entered while in flight", async () => {
    const LIVE_SYNC_APPS_MOD = "../shell/live-sync-apps";
    const liveSyncApps = (await import(LIVE_SYNC_APPS_MOD)) as {
      refreshOpened: (who: string, wantAtom: boolean, wantApps: boolean) => void;
    };
    const { atomsStoreHooks } = (await import(STATE_MOD)) as {
      atomsStoreHooks: { onReadRevision?: (atom: unknown) => void };
    };
    const app = { id: "app-1", name: "Editor", scope: "@avioos/editor", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true };
    const docAtom = { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "Folder000001", revision: 1, path: ["DirUser00001", "Folder000001", "DocFile00001"] };
    atomsDb.set("DocFile00001", docAtom);
    state.place.value = "atoms";
    state.way.value = [
      { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory" },
      { id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "DirUser00001" },
    ];
    state.opened.value = { app, atom: docAtom, back: "Renovation", embedded: true, mode: "read", frameRevision: 1 };

    let sawRevision = 0;
    const prevHook = atomsStoreHooks.onReadRevision;
    atomsStoreHooks.onReadRevision = (a: unknown) => {
      sawRevision = (a as { revision?: number }).revision ?? 0;
    };
    let releaseDoc!: () => void;
    let startedDoc!: () => void;
    const docStarted = new Promise<void>(r => { startedDoc = r; });
    atomGates.set("DocFile00001", () => {
      startedDoc();
      return new Promise<void>(r => { releaseDoc = r; });
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/apps?")) return jsonResp(200, { apps: [app] });
      return prevFetch(input, init);
    }) as unknown as typeof fetch;
    try {
      liveSyncApps.refreshOpened("User00000001", true, false);
      await docStarted;

      // Entering Focus bumps currentVisit() while the same embedded file stays open.
      address.go({ place: "atoms", id: "Folder000001" }, { chosen: "DocFile00001", open: true, focus: ["Folder000001", "User00000001"] });
      await flush();

      atomsDb.set("DocFile00001", { ...docAtom, revision: 2 } as typeof docAtom & { revision: number } as never);
      // Only the first answer is held: after another step the open file is asked for again.
      atomGates.delete("DocFile00001");
      releaseDoc();
      const deadline = Date.now() + 1000;
      while (sawRevision !== 2 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15));
        await flush();
      }
      expect(sawRevision).toBe(2);
    } finally {
      atomsStoreHooks.onReadRevision = prevHook;
      atomGates.delete("DocFile00001");
      globalThis.fetch = prevFetch;
      releaseDoc?.();
    }
  });

  test("embedded refreshOpened still closes frame on 404 if Focus is entered while in flight", async () => {
    const LIVE_SYNC_APPS_MOD = "../shell/live-sync-apps";
    const liveSyncApps = (await import(LIVE_SYNC_APPS_MOD)) as {
      refreshOpened: (who: string, wantAtom: boolean, wantApps: boolean) => void;
    };
    const { atomsStoreHooks } = (await import(STATE_MOD)) as {
      atomsStoreHooks: { onEmbeddedGone?: (atom: unknown) => void };
    };
    const app = { id: "app-1", name: "Editor", scope: "@avioos/editor", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true };
    const docAtom = { id: "DocFile00001", name: "Plan", type: "atom.file.markdown", parent_id: "Folder000001", revision: 1, path: ["DirUser00001", "Folder000001", "DocFile00001"] };
    atomsDb.set("DocFile00001", docAtom);
    state.place.value = "atoms";
    state.way.value = [
      { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory" },
      { id: "Folder000001", name: "Renovation", type: "atom.folder", parent_id: "DirUser00001" },
    ];
    state.opened.value = { app, atom: docAtom, back: "Renovation", embedded: true, mode: "read", frameRevision: 1 };

    let sawGone = false;
    const prevHook = atomsStoreHooks.onEmbeddedGone;
    atomsStoreHooks.onEmbeddedGone = () => { sawGone = true; };
    let releaseDoc!: () => void;
    let startedDoc!: () => void;
    const docStarted = new Promise<void>(r => { startedDoc = r; });
    atomGates.set("DocFile00001", () => {
      startedDoc();
      return new Promise<void>(r => { releaseDoc = r; });
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/apps?")) return jsonResp(200, { apps: [app] });
      return prevFetch(input, init);
    }) as unknown as typeof fetch;
    try {
      liveSyncApps.refreshOpened("User00000001", true, false);
      await docStarted;

      // Entering Focus bumps currentVisit() while the same embedded file stays open.
      address.go({ place: "atoms", id: "Folder000001" }, { chosen: "DocFile00001", open: true, focus: ["Folder000001", "User00000001"] });
      await flush();

      atomsDb.delete("DocFile00001");
      // Only the first answer is held: after another step the open file is asked for again.
      atomGates.delete("DocFile00001");
      releaseDoc();
      const deadline = Date.now() + 1000;
      while (!sawGone && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15));
        await flush();
      }
      expect(sawGone).toBe(true);
      expect(state.opened.value).toBeNull();
    } finally {
      atomsStoreHooks.onEmbeddedGone = prevHook;
      atomGates.delete("DocFile00001");
      globalThis.fetch = prevFetch;
      releaseDoc?.();
    }
  });

  test("closeGoneAtom ignores stale firstLevel result when visit advances after nearestSurviving returns null", async () => {
    const LIVE_SYNC_APPS_MOD = "../shell/live-sync-apps";
    const liveSyncApps = (await import(LIVE_SYNC_APPS_MOD)) as {
      refreshOpened: (who: string, wantAtom: boolean, wantApps: boolean) => void;
    };
    const { bumpVisit } = (await import(STATE_MOD)) as { bumpVisit: () => void };
    const app = { id: "app-1", name: "Editor", scope: "@avioos/editor", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true };
    const docAtom = { id: "DocGone00001", name: "Gone", type: "atom.file.markdown", parent_id: "FolderGone01", revision: 1, path: ["DirUser00001", "FolderGone01", "DocGone00001"] };
    resetHistory("/atoms/DocGone00001", { pos: 0 });
    state.place.value = "atoms";
    state.way.value = [
      { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory" },
      { id: "FolderGone01", name: "Old", type: "atom.folder", parent_id: "DirUser00001" },
    ];
    state.opened.value = { app, atom: docAtom, back: "Old", embedded: false, mode: "read", frameRevision: 1 };

    // Remove the document and all ancestors so nearestSurviving returns found: null and enters firstLevel(true).
    atomsDb.delete("DocGone00001");
    atomsDb.delete("FolderGone01");
    atomsDb.delete("DirUser00001");

    let rootsCalls = 0;
    let rootsStarted!: () => void;
    let releaseRoots!: (res: Response) => void;
    const rootsGate = new Promise<void>(r => { rootsStarted = r; });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/roots")) {
        rootsCalls++;
        rootsStarted();
        return await new Promise<Response>(r => { releaseRoots = r; });
      }
      if (url.includes("/api/v1/apps?")) return jsonResp(200, { apps: [app] });
      return prevFetch(input, init);
    }) as unknown as typeof fetch;
    try {
      liveSyncApps.refreshOpened("User00000001", true, false);
      await rootsGate;
      expect(rootsCalls).toBe(1);
      // Advance visit while firstLevel(true) is in flight.
      bumpVisit();
      const beforePath = locationMock.pathname;
      const beforeNotice = state.notice.value;
      releaseRoots(jsonResp(200, { atoms: [], next: null }));
      await new Promise(r => setTimeout(r, 30));
      await flush();
      expect(locationMock.pathname).toBe(beforePath);
      expect(state.notice.value).toEqual(beforeNotice);
    } finally {
      globalThis.fetch = prevFetch;
      releaseRoots?.(jsonResp(200, { atoms: [], next: null }));
    }
  });
});
