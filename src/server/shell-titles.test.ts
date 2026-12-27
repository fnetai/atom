// Verifies every place's document.title across go, Back, and cold load — recording every assignment
// so You/Settings entry titles extracted from Home's entry chunk never flash a generic title.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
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
  get pathname() { return entries[histIndex]!.pathname; },
  get search() { return entries[histIndex]!.search; },
  get hash() { return entries[histIndex]!.hash; },
  origin: "http://localhost:4280",
};

const historyMock = {
  scrollRestoration: "auto",
  get length() { return entries.length; },
  get state() { return entries[histIndex]!.state; },
  pushState(state: unknown, _title: string, url?: string | URL | null) {
    entries.splice(histIndex + 1);
    entries.push({ state: cloneState(state), ...parseUrl(url) });
    histIndex = entries.length - 1;
  },
  replaceState(state: unknown, _title: string, url?: string | URL | null) {
    entries[histIndex] = { state: cloneState(state), ...parseUrl(url) };
  },
  back() { this.go(-1); },
  go(delta: number) {
    const next = histIndex + delta;
    if (next < 0 || next >= entries.length || delta === 0) return;
    histIndex = next;
    const state = entries[histIndex]!.state;
    for (const fn of [...popListeners]) fn({ state });
  },
};

const titleLog: string[] = [];
let currentTitle = "";
const docMock = {
  ...(defaultShellGlobals().document as Record<string, unknown>),
  get title() { return currentTitle; },
  set title(v: string) {
    currentTitle = v;
    titleLog.push(v);
  },
  activeElement: null,
};

const jsonResp = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fetchedUrls: string[] = [];
const fetchMock = async (input: string | URL | Request): Promise<Response> => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const u = new URL(raw, "http://localhost:4280");
  fetchedUrls.push(u.pathname);
  if (u.pathname === "/api/v1/roots") return jsonResp(200, { atoms: [], next: null });
  if (u.pathname === "/api/v1/atoms/DirUser00001") return jsonResp(200, { id: "DirUser00001", name: "My Atoms", type: "atom.user.directory", parent_id: null, path: ["DirUser00001"] });
  if (u.pathname === "/api/v1/atoms/BidFold00001") return jsonResp(200, { id: "BidFold00001", name: "Plan\u202e\u0007", type: "atom.folder", parent_id: "DirUser00001", path: ["DirUser00001", "BidFold00001"] });
  if (u.pathname === "/api/v1/atoms/BidChild0001") return jsonResp(200, { id: "BidChild0001", name: "Doc\u200f\u001b", type: "atom.folder", parent_id: "BidFold00001", path: ["DirUser00001", "BidFold00001", "BidChild0001"] });
  if (u.pathname === "/api/v1/vault") return jsonResp(403, { error: "forbidden" });
  if (u.pathname === "/api/v1/prefs") return jsonResp(200, {});
  return jsonResp(200, { atoms: [], runs: [], asks: [] });
};

const savedExtra = new Map<string, PropertyDescriptor | undefined>();
for (const key of ["history", "location", "sessionStorage", "fetch"] as const) {
  savedExtra.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
}

const sessionStorageMock = { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} };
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
  document: docMock,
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

const ADDRESS_MOD = "../shell/address";
const STATE_MOD = "../shell/state";

type Sig<T> = { value: T };

const address = (await import(ADDRESS_MOD)) as {
  follow: () => void;
  forgetTrail: () => void;
  go: (view: Record<string, unknown>, step?: Record<string, unknown>) => void;
  showAddress: () => Promise<void>;
};

const state = (await import(STATE_MOD)) as {
  me: Sig<{ id: string; name: string; directory: string | null } | null>;
  forget: () => void;
};

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

const waitTitle = async () => {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline && titleLog.length === 0) {
    await new Promise(r => setTimeout(r, 5));
  }
  await flush();
};

const resetHistory = (pathname: string) => {
  entries.length = 0;
  entries.push({ state: { pos: 0 }, pathname, search: "", hash: "" });
  histIndex = 0;
  popListeners.length = 0;
  address.forgetTrail();
  address.follow();
};

const PLACES: Array<{ path: string; view: Record<string, unknown>; title: string }> = [
  { path: "/", view: { place: "home" }, title: "Home – avioos" },
  { path: "/you", view: { place: "you", entry: null, agent: null }, title: "You – avioos" },
  { path: "/you/account", view: { place: "you", entry: "account", agent: null }, title: "Who you are – You – avioos" },
  { path: "/you/sessions", view: { place: "you", entry: "sessions", agent: null }, title: "Where you are signed in – You – avioos" },
  { path: "/you/agents", view: { place: "you", entry: "agents", agent: null }, title: "Who works for you – You – avioos" },
  { path: "/you/shares", view: { place: "you", entry: "shares", agent: null }, title: "What you share, and with whom – You – avioos" },
  { path: "/settings", view: { place: "settings", entry: null }, title: "Settings – avioos" },
  { path: "/settings/updates", view: { place: "settings", entry: "updates" }, title: "Updates – Settings – avioos" },
  { path: "/settings/notifications", view: { place: "settings", entry: "notifications" }, title: "Notifications – Settings – avioos" },
  { path: "/settings/apps", view: { place: "settings", entry: "apps" }, title: "Apps – Settings – avioos" },
  { path: "/settings/storage", view: { place: "settings", entry: "storage" }, title: "Storage – Settings – avioos" },
  { path: "/settings/advanced", view: { place: "settings", entry: "advanced" }, title: "Advanced – Settings – avioos" },
  { path: "/waiting", view: { place: "waiting", id: null }, title: "Waiting – avioos" },
  { path: "/activity", view: { place: "activity", tab: "runs", id: null }, title: "Activity – avioos" },
  { path: "/activity/triggers", view: { place: "activity", tab: "triggers", id: null }, title: "Triggers – Activity – avioos" },
  { path: "/activity/agents", view: { place: "activity", tab: "agents", id: null }, title: "Agents – Activity – avioos" },
  { path: "/activity/processes", view: { place: "activity", tab: "processes", id: null }, title: "Processes – Activity – avioos" },
  { path: "/vault", view: { place: "vault", name: null }, title: "Vault – avioos" },
  { path: "/sites", view: { place: "sites", id: null }, title: "Sites – avioos" },
  { path: "/atoms", view: { place: "atoms", id: null }, title: "My Atoms – avioos" },
  { path: "/atoms/bin", view: { place: "atoms", id: null, bin: true }, title: "Bin – avioos" },
];

beforeEach(() => {
  titleLog.length = 0;
  fetchedUrls.length = 0;
  state.forget();
  state.me.value = { id: "User00000001", name: "Ada", directory: "DirUser00001" };
});

describe("document.title never flashes wrong or generic values", () => {
  test("cold load of Home makes zero extra requests and sets Home title immediately", async () => {
    resetHistory("/");
    await address.showAddress();
    await flush();
    expect(titleLog).toEqual(["Home – avioos"]);
    expect(fetchedUrls).toEqual([]);
  });

  test("cold load of /you/account writes the exact entry title once the routes chunk loads", async () => {
    resetHistory("/you/account");
    await address.showAddress();
    await waitTitle();
    expect(titleLog).toEqual(["Who you are – You – avioos"]);
  });

  test("single atom and Focus tab titles sanitize control and BiDi characters via plainShown", async () => {
    resetHistory("/atoms/BidFold00001");
    await address.showAddress();
    await waitTitle();
    expect(titleLog.at(-1)).toBe("Plan‹U+202E›␇ – avioos");

    titleLog.length = 0;
    address.go({ place: "atoms", id: "BidFold00001" }, { focus: ["BidFold00001", "User00000001"] });
    await flush();
    expect(titleLog.at(-1)).toBe("Plan‹U+202E›␇ – avioos");

    titleLog.length = 0;
    address.go({ place: "atoms", id: "BidChild0001" });
    await flush();
    expect(titleLog.at(-1)).toBe("Doc‹U+200F›␛ – Plan‹U+202E›␇ – avioos");
  });

  test("every place by cold load, go, and Back records only its exact title", async () => {
    for (const p of PLACES) {
      titleLog.length = 0;
      resetHistory(p.path);
      await address.showAddress();
      await waitTitle();
      expect([p.path, "cold", titleLog]).toEqual([p.path, "cold", [p.title]]);
    }

    // Visit every place in order via go(), recording each write.
    titleLog.length = 0;
    resetHistory("/");
    await address.showAddress();
    await flush();
    const expectedForward = ["Home – avioos"];
    for (const p of PLACES.slice(1)) {
      address.go(p.view);
      await flush();
      expectedForward.push(p.title);
    }
    expect(titleLog).toEqual(expectedForward);

    // Step Back through every single place, recording each write.
    titleLog.length = 0;
    const expectedBack: string[] = [];
    for (let i = PLACES.length - 2; i >= 0; i--) {
      historyMock.back();
      await flush();
      expectedBack.push(PLACES[i]!.title);
    }
    expect(titleLog).toEqual(expectedBack);
  });

  test("falls back to plain 'avioos' when the routes title chunk fails to load", () => {
    const script = `
      import { mock } from "bun:test";
      import { join } from "node:path";
      import { defaultShellGlobals, installShellGlobals } from "./src/server/testing/shell-globals.ts";
      mock.module(join(process.cwd(), "src/shell/address-routes.ts"), () => { throw new Error("chunk failed"); });
      let currentTitle = "Home – avioos";
      const defaults = defaultShellGlobals();
      const loc = { pathname: "/settings", search: "", hash: "", origin: "http://localhost:4280" };
      const hist = { scrollRestoration: "auto", length: 1, state: { pos: 0 }, pushState() {}, replaceState() {}, back() {}, go() {} };
      installShellGlobals({
        window: { ...defaults.window, location: loc, history: hist, addEventListener() {}, removeEventListener() {} },
        document: { ...defaults.document, get title() { return currentTitle; }, set title(v) { currentTitle = v; }, activeElement: null },
      });
      Object.defineProperty(globalThis, "history", { value: hist, configurable: true, writable: true });
      Object.defineProperty(globalThis, "location", { value: loc, configurable: true, writable: true });
      const state = await import("./src/shell/state.ts");
      const address = await import("./src/shell/address.ts");
      state.me.value = { id: "User00000001", name: "Ada", directory: "DirUser00001" };
      state.place.value = "settings";
      address.syncDocumentTitle();
      for (let i = 0; i < 40; i++) await Promise.resolve();
      console.log(JSON.stringify(currentTitle));
    `;
    const res = Bun.spawnSync([process.execPath, "-e", script], { cwd: process.cwd() });
    expect(res.exitCode, res.stderr.toString()).toBe(0);
    expect(res.stdout.toString().trim()).toBe('"avioos"');
  });
});
