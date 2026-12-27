// Unit tests for Focus state, the single step-writer, the 5 navigation traps, sessionStorage
// precedence/sanitization, sign-out cleanup, the single ending rule, and LV7 refreshWay behavior.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { VIEW_GONE } from "../shell/common-words";
import { defaultShellGlobals, installShellGlobals } from "./testing/shell-globals";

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
let gatewayIdResp: string | null = "gw";
let waitingDetailResp: { status: number; body: unknown } = { status: 404, body: { error: "not_found" } };
let siteDetailResp: { status: number; body: unknown } = { status: 404, body: { error: "not_found" } };

const jsonResp = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let atomStatusOverrides = new Map<string, number>();
let wayToGate: (() => Promise<void>) | null = null;
const fetchMock = async (input: string | URL | Request): Promise<Response> => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const u = new URL(raw, "http://localhost:4280");
  const path = u.pathname;
  if (path === "/api/v1/me") return jsonResp(meResponse.status, meResponse.body);
  if (path === "/api/v1/sign-out") return jsonResp(200, { ok: true });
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
    const id = decodeURIComponent(path.slice("/api/v1/atoms/".length).split("/")[0]!);
    if (wayToGate !== null && id !== "dir-u1") await wayToGate();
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
const restoreGlobals = installShellGlobals({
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
  setFocus: (pair: readonly [string, string] | null) => void;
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
};

const live = (await import(LIVE_MOD)) as {
  stopLive: () => void;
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
  currentVisit: () => number;
  forget: () => void;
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
  const mine = { id: "dir-u1", name: "My Atoms", type: "atom.user.directory", parent_id: null, path: ["dir-u1"] };
  const f1 = { id: "f1", name: "Renovation", type: "atom.folder", parent_id: "dir-u1", path: ["dir-u1", "f1"] };
  const sub1 = { id: "sub1", name: "Kitchen", type: "atom.folder", parent_id: "f1", path: ["dir-u1", "f1", "sub1"] };
  const sub2 = { id: "sub2", name: "Bath", type: "atom.folder", parent_id: "sub1", path: ["dir-u1", "f1", "sub1", "sub2"] };
  const doc1 = { id: "doc1", name: "Plan", type: "atom.file.markdown", parent_id: "sub1", path: ["dir-u1", "f1", "sub1", "doc1"] };
  const outside = { id: "outside", name: "Recipes", type: "atom.folder", parent_id: "dir-u1", path: ["dir-u1", "outside"] };
  const p2 = { id: "p2", name: "Archive", type: "atom.folder", parent_id: "dir-u1", path: ["dir-u1", "p2"] };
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
  state.me.value = { id: "u1", name: "Ada", directory: "dir-u1" };
  meResponse = { status: 200, body: { guest: false, user: { id: "u1", name: "Ada" }, directory: "dir-u1", admin: false } };
  waitingDetailResp = { status: 404, body: { error: "not_found" } };
  siteDetailResp = { status: 404, body: { error: "not_found" } };
  gatewayIdResp = "gw";
  resetHistory("/");
});

describe("Focus state and navigation traps", () => {
  test("Trap 1: go pushes a new step when focus changes at the same address, and Back/Forward round-trip", async () => {
    resetHistory("/atoms/f1", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(entries.length).toBe(1);
    expect(focus.focusOn.value).toBeNull();

    // Entering Focus at the same folder URL must push so Back leaves Focus.
    address.go({ place: "atoms", id: "f1" }, { focus: ["f1", "u1"] });
    await flush();
    expect(entries.length).toBe(2);
    expect(histIndex).toBe(1);
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    expect(sessionMap.get(focus.FOCUS_KEY)).toBe(JSON.stringify(["f1", "u1"]));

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
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    expect(sessionMap.get(focus.FOCUS_KEY)).toBe(JSON.stringify(["f1", "u1"]));

    // Leaving Focus at the same address must push so Back returns into Focus.
    address.go({ place: "atoms", id: "f1" }, { focus: null });
    await flush();
    expect(entries.length).toBe(3);
    expect(histIndex).toBe(2);
    expect(focus.focusOn.value).toBeNull();
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();

    historyMock.back();
    await flush();
    expect(histIndex).toBe(1);
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
  });

  test("Trap 2: all { pos } replace sites and replacePath preserve focus", async () => {
    // 2a. up() fallback replace (from !== target)
    resetHistory("/atoms/sub1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    address.up({ place: "atoms", id: "f1" });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // 2b. show(null)
    resetHistory("/unknown", { pos: 0, focus: ["f1", "u1"] });
    await address.show(null, { focus: ["f1", "u1"] });
    await flush();
    expect(locationMock.pathname).toBe("/");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // 2c. popstate pendingReplace
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    historyMock.pushState({ pos: 1, focus: ["f1", "u1"] }, "", "/atoms/gone");
    address._nav.setPendingReplace({ target: { place: "atoms", id: "f1" }, message: VIEW_GONE, nextWay: [atomsDb.get("dir-u1")!, atomsDb.get("f1")!] });
    address._nav.setSuppressNextMove(true);
    historyMock.go(-1);
    await flush();
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // 2d. showWaitingDetail 404
    resetHistory("/waiting/missing", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    await routes.showWaitingDetail("missing", state.currentVisit(), "u1", false, () => {}, {
      loader: async () => ({ fetchAskById: async () => null, clearAskDraftsForRun: () => {} }),
    });
    expect(locationMock.pathname).toBe("/waiting");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // 2e. showSiteDetail 404
    resetHistory("/sites/missing", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    await routes.showSiteDetail("missing", state.currentVisit(), "u1", false, () => {});
    expect(locationMock.pathname).toBe("/sites");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // 2f. showAtoms 404 when focused on My Atoms alone (mineOnly) keeps Focus
    resetHistory("/atoms/missing", { pos: 0, focus: ["dir-u1", "u1"] });
    focus.setFocus(["dir-u1", "u1"]);
    state.place.value = "atoms";
    await routes.showAtoms({ place: "atoms", id: "missing" }, { focus: ["dir-u1", "u1"] }, state.currentVisit(), "u1", false, () => {});
    expect(locationMock.pathname).toBe("/atoms");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["dir-u1", "u1"]);
    expect(focus.focusOn.value).toEqual({ id: "dir-u1", who: "u1" });

    // 2g. stepUpFromGone fallback replace (delta === 0, goneSteps === 0)
    resetHistory("/atoms/sub1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    routes.stepUpFromGone({ place: "atoms", id: "f1" }, ["/atoms/sub1"], VIEW_GONE, [atomsDb.get("dir-u1")!, atomsDb.get("f1")!]);
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // 2h. replacePath with cleanStep = true
    resetHistory("/you/agents/a1", { pos: 0, focus: ["f1", "u1"] });
    focus.setFocus(["f1", "u1"]);
    address.replacePath("/you/agents", true);
    expect(locationMock.pathname).toBe("/you/agents");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);
  });

  test("Trap 3: up, canGoBackTo, stepUpFromGone, leaveRevokedApp, and leaveEmptyDocumentList compare focus in trail", async () => {
    // Unfocused step 0 at /atoms/f1 -> Focused step 1 at /atoms/f1
    resetHistory("/atoms/f1", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "f1" }, { focus: ["f1", "u1"] });
    await flush();

    expect(address.canGoBackTo("/atoms/f1")).toBe(false);
    address.up({ place: "atoms", id: "f1" });
    await flush();
    expect(histIndex).toBe(1);
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // Unfocused step 0 at /atoms/f1 -> Focused step 1 at /atoms/sub1
    focus.setFocus(null);
    resetHistory("/atoms/f1", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "sub1" }, { focus: ["f1", "u1"] });
    await flush();
    routes.stepUpFromGone({ place: "atoms", id: "f1" }, ["/atoms/sub1"], VIEW_GONE, [atomsDb.get("dir-u1")!, atomsDb.get("f1")!]);
    expect(histIndex).toBe(1);
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // Both steps in Focus -> up and stepUpFromGone DO step back!
    focus.setFocus(null);
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "sub1" }, { focus: ["f1", "u1"] });
    await flush();
    expect(address.canGoBackTo("/atoms/f1")).toBe(true);
    address.up({ place: "atoms", id: "f1" });
    await flush();
    expect(histIndex).toBe(0);
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

    // leaveRevokedApp must not step back onto unfocused step at the same atom address.
    focus.setFocus(null);
    resetHistory("/atoms/f1", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "f1" }, { focus: ["f1", "u1"], app: "app-1" });
    await flush();
    routes.leaveRevokedApp(atomsDb.get("f1")!, "App removed.");
    expect(histIndex).toBe(1);
    expect((historyMock.state as { app?: unknown; focus?: unknown }).app).toBeUndefined();
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // leaveEmptyDocumentList must not step back onto unfocused step at the same atom address.
    focus.setFocus(null);
    resetHistory("/atoms/f1", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "f1" }, { focus: ["f1", "u1"], inside: true });
    await flush();
    routes.leaveEmptyDocumentList(atomsDb.get("f1")!);
    expect(histIndex).toBe(1);
    expect((historyMock.state as { inside?: unknown; focus?: unknown }).inside).toBeUndefined();
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);
  });

  test("Trap 4: go({ place: 'atoms', id: null }) returns to last place inside Focus while Bin stays unaffected", async () => {
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();

    address.go({ place: "atoms", id: "sub1" }, { chosen: "doc1", open: false });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/sub1");

    // Non-Atoms places and Bin keep Focus waiting.
    address.go({ place: "home" });
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    address.go({ place: "atoms", id: null, bin: true });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/bin");
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

    // Sidebar "Atoms" returns to sub1 with doc1 chosen, still in Focus.
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/sub1");
    expect(state.chosenId.value).toBe("doc1");
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

    // Cold load on Home with sessionStorage only (no lastInside yet) goes to /atoms/f1.
    focus.setFocus(null);
    sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["f1", "u1"]));
    resetHistory("/", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
  });

  test("Trap 5: replacePath keeps focus during mineOnly -> multi-root transition", async () => {
    resetHistory("/atoms", { pos: 0, focus: ["dir-u1", "u1"] });
    await address.showAddress();
    await flush();
    address.replacePath("/atoms/dir-u1");
    expect(locationMock.pathname).toBe("/atoms/dir-u1");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["dir-u1", "u1"]);
    expect(focus.focusOn.value).toEqual({ id: "dir-u1", who: "u1" });
  });

  test("step wins over sessionStorage; garbage and wrong user are dropped silently; sign-out clears", async () => {
    // Empty step adopts sessionStorage and writes it to step.
    sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["f1", "u1"]));
    resetHistory("/atoms/f1", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // Step wins when both speak.
    sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["sub1", "u1"]));
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    expect(sessionMap.get(focus.FOCUS_KEY)).toBe(JSON.stringify(["f1", "u1"]));

    // Garbage and wrong-user step values drop silently and remove from step & sessionStorage.
    for (const bad of ["junk", [123, "u1"], ["", "u1"], ["f1", "u2"]]) {
      sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["f1", "u1"]));
      resetHistory("/atoms/f1", { pos: 0, focus: bad });
      await address.showAddress();
      await flush();
      expect(focus.focusOn.value).toBeNull();
      expect(state.notice.value).toBeNull();
      expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
      expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    }

    // Garbage and wrong-user sessionStorage drop silently and remove key.
    for (const bad of ["{bad", '["only"]', '["f1","u2"]']) {
      sessionMap.set(focus.FOCUS_KEY, bad);
      resetHistory("/atoms/f1", { pos: 0 });
      await address.showAddress();
      await flush();
      expect(focus.focusOn.value).toBeNull();
      expect(state.notice.value).toBeNull();
      expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    }

    // signOut clears Focus and sessionStorage.
    focus.setFocus(["f1", "u1"]);
    await session.signOut();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);

    // remoteSignOut clears Focus and sessionStorage.
    state.me.value = { id: "u1", name: "Ada", directory: "dir-u1" };
    focus.setFocus(["f1", "u1"]);
    session.remoteSignOut();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);

    // Another user signing in clears Focus and sessionStorage.
    state.me.value = { id: "u1", name: "Ada", directory: "dir-u1" };
    focus.setFocus(["f1", "u1"]);
    meResponse = { status: 200, body: { guest: false, user: { id: "u2", name: "Bea" }, directory: null, admin: false } };
    resetHistory("/", { pos: 0 });
    await session.start();
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
  });

  test("single ending rule: non-Atoms places wait; leaving folder ends Focus with Go back", async () => {
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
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
      expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    }

    // Navigating directly from inside Focus to /atoms/outside ends Focus; Go back uses history.back().
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "outside" });
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
    expect(state.notice.value?.text).toBe("You left Focus.");
    expect(state.notice.value?.action?.label).toBe("Go back");
    state.notice.value!.action!.onClick();
    await flush();
    expect(histIndex).toBe(0);
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

    // Cold open on /atoms/outside with sessionStorage Focus: Go back pushes a new step inside Focus.
    focus.setFocus(null);
    sessionMap.set(focus.FOCUS_KEY, JSON.stringify(["f1", "u1"]));
    resetHistory("/atoms/outside", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(state.notice.value?.text).toBe("You left Focus.");
    state.notice.value!.action!.onClick();
    await flush();
    expect(entries.length).toBe(2);
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
  });

  test("LV7 refreshWay: move keeps Focus; child gone stays inside Focus; focused folder gone ends Focus (unless editing)", async () => {
    // Move f1 under p2: Focus stays and way updates.
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    live.stopLive();
    atomsDb.set("f1", { id: "f1", name: "Renovation", type: "atom.folder", parent_id: "p2", path: ["dir-u1", "p2", "f1"] });
    liveSync.refreshWay("u1");
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    expect(state.way.value.map(a => a.id)).toEqual(["dir-u1", "p2", "f1"]);

    // Child sub1 deleted: steps up to f1, Focus stays.
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "sub1" });
    await flush();
    live.stopLive();
    atomsDb.delete("sub1");
    liveSync.refreshWay("u1");
    await flush();
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

    // Focused folder deleted while embedded edit is active: keeps edit and Focus until edit closes.
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    live.stopLive();
    state.opened.value = { embedded: true, mode: "edit", atom: { id: "doc1", name: "Plan", type: "note" } };
    atomsDb.delete("f1");
    liveSync.refreshWay("u1");
    await flush();
    expect(state.deletedWhileEditing.value).toBe("doc1");
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

    // Once edit closes, refreshWay ends Focus without naming f1 and updates document.title.
    live.stopLive();
    state.opened.value = null;
    liveSync.refreshWay("u1");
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
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"], chosen: "doc1" });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

    // closeStep() calls show(here(), {}) without passing focus explicitly.
    address.closeStep();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);

    // Waiting gone dismissal: replacePath("/waiting", true) then show({ place: "waiting", id: null }, {}).
    address.go({ place: "waiting", id: "gone-ask" });
    await flush();
    address.replacePath("/waiting", true);
    await address.show({ place: "waiting", id: null }, {}, true);
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);
  });

  test("MUST 2: moving the open subfolder out of Focus ends Focus via reconcileFocusForWay", async () => {
    resetHistory("/atoms/sub1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

    // Someone else moves sub1 from f1 under Archive (p2).
    live.stopLive();
    atomsDb.set("sub1", { id: "sub1", name: "Kitchen", type: "atom.folder", parent_id: "p2", path: ["dir-u1", "p2", "sub1"] });
    liveSync.refreshWay("u1");
    await flush();
    expect(state.way.value.map(a => a.id)).toEqual(["dir-u1", "p2", "sub1"]);
    expect(focus.focusOn.value).toBeNull();
    expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
    expect(state.notice.value?.text).toBe("You left Focus.");
    expect(state.notice.value?.action?.label).toBe("Go back");
  });

  test("MUST 3: 404 on last place inside Focus steps up to focused folder; only ends Focus when focused folder is gone too", async () => {
    // sub1 gone, f1 still exists: must land on /atoms/f1, keep Focus, and clear stale frame/pendingOpenMode.
    atomsDb.delete("sub1");
    state.pendingOpenMode.value = { id: "sub1", mode: "edit" };
    state.opened.value = { embedded: true, mode: "read", atom: { id: "sub1", name: "Kitchen", type: "atom.folder" } };
    resetHistory("/atoms/sub1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);
    expect(state.way.value.map(a => a.id)).toEqual(["dir-u1", "f1"]);
    expect(state.pendingOpenMode.value).toBeNull();
    expect(state.opened.value).toBeNull();

    // sub1 gone, fallback wayTo(f1) unreachable: clears way to [], clears stale frame/pendingOpenMode, focusedAtomOn returns null.
    atomStatusOverrides.set("f1", 503);
    state.way.value = [atomsDb.get("dir-u1")!, atomsDb.get("f1")!];
    state.pendingOpenMode.value = { id: "sub1", mode: "edit" };
    state.opened.value = { embedded: true, mode: "read", atom: { id: "sub1", name: "Kitchen", type: "atom.folder" } };
    resetHistory("/atoms/sub1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    expect(state.way.value).toEqual([]);
    expect(state.pendingOpenMode.value).toBeNull();
    expect(state.opened.value).toBeNull();
    expect(focus.focusedAtomOn(state.way.value)).toBeNull();
    atomStatusOverrides.clear();

    // f1 also gone: falls to /atoms and ends Focus with FOCUS_GONE (no folder name).
    atomsDb.delete("f1");
    resetHistory("/atoms/sub1", { pos: 0, focus: ["f1", "u1"] });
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
    const doc2 = { id: "doc2", name: "Notes", type: "atom.file.markdown", parent_id: "sub1", path: ["dir-u1", "f1", "sub1", "doc2"] };
    const docInSub2 = { id: "docSub2", name: "Tile", type: "atom.file.markdown", parent_id: "sub2", path: ["dir-u1", "f1", "sub1", "sub2", "docSub2"] };
    atomsDb.set(doc2.id, doc2);
    atomsDb.set(docInSub2.id, docInSub2);

    resetHistory("/atoms/sub1", { pos: 0, focus: ["f1", "u1"], chosen: "doc1" });
    await address.showAddress();
    await flush();

    // Real selectAtom updates chosenId + history step without calling showAtoms.
    atomsStore.selectAtom(doc2);
    address.go({ place: "home" });
    await flush();
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/sub1");
    expect(state.chosenId.value).toBe("doc2");

    // Cross-folder selectAtom updates way + replaces path without calling showAtoms.
    atomsStore.selectAtom(docInSub2, { parentPath: [atomsDb.get("dir-u1")!, atomsDb.get("f1")!, atomsDb.get("sub1")!, atomsDb.get("sub2")!] });
    address.go({ place: "home" });
    await flush();
    address.go({ place: "atoms", id: null });
    await flush();
    expect(locationMock.pathname).toBe("/atoms/sub2");
    expect(state.chosenId.value).toBe("docSub2");
  });

  test("MUST 5: ending an edit automatically runs refreshWay (with and without Focus)", async () => {
    liveSync.startLiveSync();
    try {
      // With Focus: ending the edit ends Focus immediately without manual refreshWay call.
      resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
      await address.showAddress();
      await flush();

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "doc1", name: "Plan", type: "atom.file.markdown" } };
      atomsDb.delete("f1");
      liveSync.refreshWay("u1");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("doc1");
      expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });

      state.opened.value = null;
      await flush();
      expect(focus.focusOn.value).toBeNull();
      expect(sessionMap.has(focus.FOCUS_KEY)).toBe(false);
      expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
      expect(state.notice.value?.text).toBe("Focus ended because that folder is no longer available.");
      expect(((globalThis as Record<string, unknown>).document as { title: string }).title).toBe("My Atoms – avioos");

      // Without Focus: same edit-end gap is cured so way steps up with VIEW_GONE automatically.
      seedDefaultTree();
      state.deletedWhileEditing.value = null;
      resetHistory("/atoms/f1", { pos: 0 });
      await address.showAddress();
      await flush();

      live.stopLive();
      state.opened.value = { embedded: true, mode: "edit", atom: { id: "doc1", name: "Plan", type: "atom.file.markdown" } };
      atomsDb.delete("f1");
      liveSync.refreshWay("u1");
      await flush();
      expect(state.deletedWhileEditing.value as string | null).toBe("doc1");
      expect(state.way.value.map(a => a.id)).toEqual(["dir-u1", "f1"]);

      state.opened.value = null;
      await flush();
      expect(state.way.value.map(a => a.id)).toEqual(["dir-u1"]);
      expect(state.notice.value?.text).toBe(VIEW_GONE);
      expect(((globalThis as Record<string, unknown>).document as { title: string }).title).toBe("My Atoms – avioos");
    } finally {
      liveSync.stopLiveSync();
    }
  });

  test("SHOULD 6: go follows history.state (step wins) over stale focusOn signal", async () => {
    resetHistory("/atoms/f1", { pos: 0 });
    await address.showAddress();
    await flush();
    // Simulate a stale focusOn signal when the current step itself has no focus.
    focus.setFocus(["f1", "u1"]);
    address.go({ place: "atoms", id: "sub1" });
    await flush();
    expect((historyMock.state as { focus?: unknown }).focus).toBeUndefined();
    expect(focus.focusOn.value).toBeNull();
  });

  test("SHOULD 7: focusOn and way switch together when wayTo resolves (not before)", async () => {
    resetHistory("/atoms/outside", { pos: 0 });
    await address.showAddress();
    await flush();
    expect(focus.focusOn.value).toBeNull();
    expect(state.way.value.map(a => a.id)).toEqual(["dir-u1", "outside"]);

    // Hold wayTo back while navigating into focused f1.
    let release!: () => void;
    wayToGate = () => new Promise<void>(r => { release = r; });
    address.go({ place: "atoms", id: "f1" }, { focus: ["f1", "u1"] });
    await flush();
    // While wayTo is pending, focusOn must NOT flip ahead of way.
    expect(state.way.value.map(a => a.id)).toEqual(["dir-u1", "outside"]);
    expect(focus.focusOn.value).toBeNull();

    release();
    wayToGate = null;
    await flush();
    expect(state.way.value.map(a => a.id)).toEqual(["dir-u1", "f1"]);
    expect(focus.focusOn.value).toEqual({ id: "f1", who: "u1" });
  });

  test("SHOULD 8: up() works after reload using from; go() omits from across a Focus boundary", async () => {
    // Cold reload in Focus with empty in-memory trail: up() still steps back using from.
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    historyMock.pushState({ pos: 1, from: "/atoms/f1", focus: ["f1", "u1"] }, "", "/atoms/sub1");
    address.forgetTrail();
    address.follow();
    await address.showAddress();
    await flush();
    address.up({ place: "atoms", id: "f1" });
    await flush();
    expect(histIndex).toBe(0);
    expect(locationMock.pathname).toBe("/atoms/f1");

    // Crossing from unfocused to focused omits `from`, so up() replaces instead of stepping back.
    focus.setFocus(null);
    resetHistory("/atoms/f1", { pos: 0 });
    await address.showAddress();
    await flush();
    address.go({ place: "atoms", id: "sub1" }, { focus: ["f1", "u1"] });
    await flush();
    expect((historyMock.state as { from?: unknown }).from).toBeUndefined();
    address.up({ place: "atoms", id: "f1" });
    await flush();
    expect(histIndex).toBe(1);
    expect(locationMock.pathname).toBe("/atoms/f1");
    expect((historyMock.state as { focus?: unknown }).focus).toEqual(["f1", "u1"]);
  });

  test("SHOULD 9: automatic Focus end sets notice Banner only (does not double-announce)", async () => {
    resetHistory("/atoms/f1", { pos: 0, focus: ["f1", "u1"] });
    await address.showAddress();
    await flush();
    announce.announced.value = null;

    address.go({ place: "atoms", id: "outside" });
    await flush();
    expect(state.notice.value?.text).toBe("You left Focus.");
    expect(announce.announced.value).toBeNull();
  });
});
