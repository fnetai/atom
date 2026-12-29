// VT9, VT11, VT17 (the-vault.md): Vault, secret reveal/copy, and version secret bindings in the
// shell, verified in headless Chrome with real password sign-in sessions, real A27 proof, real
// flow reads, and MK13 isolation. Every VT9, VT11, and VT17 clause is tested so breaking field
// clearing, masking, reveal auto-hide, secretsSaid isolation, or non-admin restriction fails the
// suite. Never prints any secret value anywhere.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Id } from "../../contract/model";
import { SAID } from "../shell/words";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, untilLaidOut, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "VT11: CI has no Chrome to check Vault in the shell");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own vault password" };
const VIEWER = { name: "viewer@atom.test", password: "a non-admin viewer vault password" };

const PKG = "@acme/vault-ui";
const FILE = "package/dist/host/esm/index.js";
const HOST = "vault-ui.test.local";
const FLOW_ENGINE = `import { createHash } from "node:crypto";
export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    return {
      run: async (params = {}) => {
        const v = await this.context.secret(params.name ?? "api_key");
        return { present: v !== undefined, digest: v ? createHash("sha256").update(v).digest("hex") : null };
      },
    };
  }
}
`;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
let adminCookie = "";
let adminGuard = "";
let viewerId: Id;
let versionAtomId: Id;
let noSaidVersionId: Id;

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; host?: string; body?: unknown; rawBody?: Uint8Array; contentType?: string } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    host: opts.host ? `${opts.host}:${atom!.port}` : `localhost:${atom!.port}`,
  };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard && method !== "GET" && method !== "HEAD") headers["x-atom-guard"] = opts.guard;
  let payload: string | Uint8Array | undefined;
  if (opts.rawBody !== undefined) {
    headers["content-type"] = opts.contentType ?? "application/gzip";
    payload = opts.rawBody;
  } else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(opts.body);
  }
  const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function setViewport(p: Page, width: number, height: number, scheme: "light" | "dark"): Promise<void> {
  const mobile = width < 600;
  await p.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: scheme },
      ...(mobile
        ? [
            { name: "hover", value: "none" },
            { name: "pointer", value: "coarse" },
          ]
        : [
            { name: "hover", value: "hover" },
            { name: "pointer", value: "fine" },
          ]),
    ],
  });
  await p.send("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  await chromeResize(
    p,
    { width, height, mobile, deviceScaleFactor: 2 },
    `innerHeight === ${height} && matchMedia("(prefers-color-scheme: ${scheme})").matches && ${shellReady(height)}`,
  );
}

async function browserSignIn(p: Page, creds: { name: string; password: string }): Promise<void> {
  await p.go(`${origin}/`);
  await p.until(`document.querySelector(".sign-in") !== null || document.querySelector(".shell") !== null`);
  const signedIn = await p.evaluate<boolean>(`document.querySelector(".shell") !== null`);
  if (signedIn) {
    await p.send("Network.clearBrowserCookies");
    await p.go(`${origin}/`);
    await p.until(`document.querySelector(".sign-in") !== null`);
  }
  await showPasswordSignIn(p);
  await p.evaluate(`(() => {
    const form = document.querySelector("form");
    const n = form.querySelector('input[name="name"]');
    const pw = form.querySelector('input[name="password"]');
    const setVal = (el, val) => {
      const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      proto.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    setVal(n, ${JSON.stringify(creds.name)});
    setVal(pw, ${JSON.stringify(creds.password)});
    form.querySelector('button[type="submit"]').click();
  })()`);
  expect(await p.until(`document.querySelector(".shell") !== null`)).toBe(true);
}

async function setInputValue(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("missing element: " + ${JSON.stringify(selector)});
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

describe.skipIf(chrome === null)("Vault in the shell (VT9, VT11, VT17)", () => {
  beforeAll(async () => {
    atom = await start(
      testSettings({
        AVIOOS_STORE: ":memory:",
        AVIOOS_PORT: "0",
        AVIOOS_GATEWAY_HOSTS: HOST,
        AVIOOS_FLOW_SECONDS: "5",
      }),
      log,
    );
    origin = `http://localhost:${atom.port}`;
    const setupRes = await apiReq("POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: ADMIN.name, password: ADMIN.password },
    });
    expect(setupRes.status).toBe(201);
    const signInRes = await fetch(`${origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ADMIN),
    });
    expect(signInRes.status).toBe(200);
    adminCookie = (signInRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const meRes = await apiReq("GET", "/api/v1/me", { cookie: adminCookie });
    adminGuard = meRes.body.guard;

    // Create non-admin viewer user.
    const usersId = (await atom.kernel.byUrn("users"))!.id;
    const mkViewer = await apiReq("POST", "/api/v1/atoms", {
      cookie: adminCookie,
      guard: adminGuard,
      body: { parent_id: usersId, doc: { name: VIEWER.name, type: "atom.user" } },
    });
    expect(mkViewer.status).toBe(201);
    viewerId = mkViewer.body.id as Id;
    const setPw = await apiReq("PUT", `/api/v1/users/${viewerId}/password`, {
      cookie: adminCookie,
      guard: adminGuard,
      body: { password: VIEWER.password, current: ADMIN.password },
    });
    expect(setPw.status).toBe(200);

    // Publish 1.0.0 declaring `secrets` and `secretsSaid` (with BiDi RLO + BEL control char + >200 chars),
    // and 1.1.0 declaring `secrets` with NO `secretsSaid` property at all.
    const arc = archive([{ path: FILE, content: FLOW_ENGINE }]);
    const up = await apiReq("PUT", `/api/v1/registry/${PKG}/files/${arc.digest}`, {
      cookie: adminCookie,
      guard: adminGuard,
      rawBody: arc.bytes,
    });
    expect([200, 201]).toContain(up.status);
    // 26-char prefix (including \u202E and \x07) + 220 'x's = 246 code points -> clipped to 200 code points (174 'x's).
    const longNote = "Used for\u202E outbound\x07 calls " + "x".repeat(220);
    const pub = await apiReq("PUT", `/api/v1/registry/${PKG}/1.0.0`, {
      cookie: adminCookie,
      guard: adminGuard,
      body: {
        kind: "fnet.flow",
        doc: {
          secrets: ["api_key", "other_key", "Bad\u202EName", "__proto__"],
          secretsSaid: { api_key: longNote },
          entries: { host: { file: FILE, flows: ["main"] } },
        },
        files: { build: arc.digest },
      },
    });
    expect([200, 201]).toContain(pub.status);
    versionAtomId = pub.body.version.id as Id;

    const pubNoSaid = await apiReq("PUT", `/api/v1/registry/${PKG}/1.1.0`, {
      cookie: adminCookie,
      guard: adminGuard,
      body: {
        kind: "fnet.flow",
        doc: {
          secrets: ["api_key"],
          entries: { host: { file: FILE, flows: ["main"] } },
        },
        files: { build: arc.digest },
      },
    });
    expect([200, 201]).toContain(pubNoSaid.status);
    noSaidVersionId = pubNoSaid.body.version.id as Id;

    // Grant viewer read-only access (atom.get + atom.list, no vault or registry.runs) to registry/@acme
    // so we can verify non-admin registry version view hides bound vault secret names and edit controls.
    const regAtom = (await atom.kernel.byUrn("registry"))!;
    const rbacRoot = (await atom.kernel.byUrn("rbac"))!.id;
    const readerRole = (await atom.kernel.create({ parent_id: (await atom.kernel.byUrn("roles"))!.id, doc: { name: "registry-reader", type: "atom.role" } })).id;
    await atom.kernel.create({ parent_id: readerRole, doc: { name: (await atom.kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
    await atom.kernel.create({ parent_id: readerRole, doc: { name: (await atom.kernel.byUrn("permission/atom.list"))!.id, type: "atom.role.permission" } });
    const regList = (await atom.kernel.child(rbacRoot, regAtom.id)) ?? (await atom.kernel.create({ parent_id: rbacRoot, doc: { name: regAtom.id, type: "atom.rbac" } }));
    await atom.kernel.create({ parent_id: regList.id, doc: { name: viewerId, type: "atom.rbac.user", role_id: readerRole } });
    const scopeAtom = (await atom.kernel.child(regAtom.id, "@acme"))!;
    const scopeList = await atom.kernel.child(rbacRoot, scopeAtom.id);
    if (scopeList) await atom.kernel.create({ parent_id: scopeList.id, doc: { name: viewerId, type: "atom.rbac.user", role_id: readerRole } });

    // Create gateway host & flow address so we can trigger a real VT7 read.
    const gwRoot = (await atom.kernel.byUrn("gateway"))!.id;
    const mkHost = await apiReq("POST", "/api/v1/atoms", {
      cookie: adminCookie,
      guard: adminGuard,
      body: { parent_id: gwRoot, doc: { name: HOST, type: "gateway.host", host: HOST } },
    });
    expect(mkHost.status).toBe(201);
    const mkAddr = await apiReq("POST", "/api/v1/atoms", {
      cookie: adminCookie,
      guard: adminGuard,
      body: {
        parent_id: mkHost.body.id,
        doc: {
          name: "run",
          type: "gateway.address",
          serves: { flow: { of: PKG, version: "1.0.0", flow: "main", methods: ["POST"] } },
        },
      },
    });
    expect(mkAddr.status).toBe(201);

    page = await openChrome(chrome!);
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    await atom?.stop();
  });

  test("VT9, VT11, VT17: admin Vault lifecycle, masking, clearing, audited reveal/copy, MK13 secretsSaid, bindings, rotation, deletes, and non-admin isolation", async () => {
    const p = page!;
    await setViewport(p, 1280, 800, "light");
    await browserSignIn(p, ADMIN);

    const secretV1 = "-----BEGIN TEST KEY-----\nDUMMY_LINE_ONE_1111\n-----END TEST KEY-----";
    const secretV2 = "-----BEGIN TEST KEY-----\nDUMMY_LINE_TWO_2222\n-----END TEST KEY-----";

    // 1. Open Atoms -> toggle "Show system atoms" (FL2) -> verify duplicate standalone Vault row is gone (FL4) ->
    // open `system` -> `vault` -> see locked empty state ("Protected — nothing in Vault yet") -> click "Open in Vault" ->
    // opens /vault with single EmptyView ("No secrets yet") and focuses off body!
    await p.go(`${origin}/atoms`);
    expect(await p.until(`document.querySelector(".top-bar [aria-label='More']") !== null`)).toBe(true);
    // Switch to Columns so the first-level System section & nested vault column assertions below run cleanly.
    expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="columns"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".atoms-columns") !== null`)).toBe(true);
    expect(await p.press("More")).toBe(true);
    expect(await p.until(`[...document.querySelectorAll('[role="menu"] .atom-menu-label')].some(t => t.textContent === "Show system atoms")`)).toBe(true);
    expect(await p.press("Show system atoms")).toBe(true);
    expect(await p.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector('[data-live-id="system:vault"]') !== null`)).toBe(false);
    expect(await p.press("system")).toBe(true);
    expect(await p.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "vault")`)).toBe(true);
    expect(await p.press("vault")).toBe(true);
    expect(await p.until(`document.body.textContent.includes("Protected — nothing in Vault yet")`)).toBe(true);
    expect(await p.press("Open in Vault")).toBe(true);
    expect(await p.until(`location.pathname === "/vault" && document.body.textContent.includes("No secrets yet")`)).toBe(true);
    expect(await p.evaluate<number>(`document.querySelectorAll(".empty-view").length`)).toBe(1);
    expect(await p.until(`document.activeElement !== document.body`)).toBe(true);

    // 2. Open "New secret" sheet: verify VT9 attributes, type="password" scope, masking before Show, Show/Hide toggle,
    // VT8 8-char boundary, DOM .value zeroing, and clearing on close!
    expect(await p.press("New secret")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] #vault-secret-value") !== null`)).toBe(true);

    const fieldCheck = await p.evaluate<{
      tag: string;
      type: string | null;
      autocomplete: string | null;
      spellcheck: string | null;
      autocorrect: string | null;
      autocapitalize: string | null;
      maskedBefore: string;
      showLabelBefore: string;
      showPressedBefore: string | null;
      passwordInputs: string[];
      hasUsernameAnchor: boolean;
      hasSelect: boolean;
    }>(`(() => {
      const el = document.querySelector("dialog[open] #vault-secret-value");
      const btn = document.querySelector("dialog[open] .vault-toggle-btn");
      return {
        tag: el.tagName,
        type: el.getAttribute("type"),
        autocomplete: el.getAttribute("autocomplete"),
        spellcheck: el.getAttribute("spellcheck"),
        autocorrect: el.getAttribute("autocorrect"),
        autocapitalize: el.getAttribute("autocapitalize"),
        maskedBefore: getComputedStyle(el).webkitTextSecurity,
        showLabelBefore: btn.textContent.trim(),
        showPressedBefore: btn.getAttribute("aria-pressed"),
        passwordInputs: [...document.querySelectorAll('dialog[open] input[type="password"]')].map(i => i.id),
        hasUsernameAnchor: document.querySelector('dialog[open] input[autocomplete="username"][hidden]') !== null,
        hasSelect: document.querySelector("dialog[open] select") !== null,
      };
    })()`);
    expect(fieldCheck.tag).toBe("TEXTAREA");
    expect(fieldCheck.type).toBeNull(); // NEVER type="password"!
    expect(fieldCheck.autocomplete).toBe("off");
    expect(fieldCheck.spellcheck).toBe("false");
    expect(fieldCheck.autocorrect).toBe("off");
    expect(fieldCheck.autocapitalize).toBe("off");
    expect(fieldCheck.maskedBefore).toBe("disc");
    expect(fieldCheck.showLabelBefore).toBe("Show");
    expect(fieldCheck.showPressedBefore).toBe("false");
    // Only the A27 proof field uses type="password", anchored to a hidden username input.
    expect(fieldCheck.passwordInputs).toEqual(["vault-proof-password"]);
    expect(fieldCheck.hasUsernameAnchor).toBe(true);
    expect(fieldCheck.hasSelect).toBe(false);

    // VT8 8-char boundary: 7 chars & padded 7 chars trigger short-value warning; 8 chars clears it!
    await setInputValue(p, "dialog[open] #vault-secret-value", "1234567");
    expect(await p.until(`document.querySelector("dialog[open] #vault-value-hint").textContent.includes("fewer than 8 characters")`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-secret-value", "  1234567  ");
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] #vault-value-hint").textContent.includes("fewer than 8 characters")`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-secret-value", "12345678");
    expect(await p.until(`!document.querySelector("dialog[open] #vault-value-hint").textContent.includes("fewer than 8 characters")`)).toBe(true);

    // Toggle Show -> unmasked + aria-pressed="true" + "Hide"; keep Show ON while typing & cancelling to prove re-open resets to masked + empty!
    await p.evaluate(`document.querySelector("dialog[open] .vault-toggle-btn").click()`);
    expect(await p.evaluate<string>(`getComputedStyle(document.querySelector("dialog[open] #vault-secret-value")).webkitTextSecurity`)).toBe("none");
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .vault-toggle-btn").textContent.trim()`)).toBe("Hide");
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .vault-toggle-btn").getAttribute("aria-pressed")`)).toBe("true");
    // Also verify Hide re-masks, then press Show again before Cancel.
    await p.evaluate(`document.querySelector("dialog[open] .vault-toggle-btn").click()`);
    expect(await p.evaluate<string>(`getComputedStyle(document.querySelector("dialog[open] #vault-secret-value")).webkitTextSecurity`)).toBe("disc");
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .vault-toggle-btn").textContent.trim()`)).toBe("Show");
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .vault-toggle-btn").getAttribute("aria-pressed")`)).toBe("false");
    await p.evaluate(`document.querySelector("dialog[open] .vault-toggle-btn").click()`);

    // Capture detached DOM textarea ref before Cancel: verify DOM .value is explicitly zeroed and nothing is kept in UX5 / storage / history!
    await setInputValue(p, "dialog[open] #vault-secret-value", "unsaved-secret-should-clear-9999");
    await p.evaluate(`window.__vaultTa = document.querySelector("dialog[open] #vault-secret-value")`);
    await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    expect(await p.evaluate<string>(`window.__vaultTa.value`)).toBe("");
    const leakedInState = await p.evaluate<boolean>(`(() => {
      const needle = "unsaved-secret-should-clear-9999";
      const h = JSON.stringify(history.state ?? "");
      const ss = JSON.stringify(Object.values(sessionStorage));
      const ls = JSON.stringify(Object.values(localStorage));
      return h.includes(needle) || ss.includes(needle) || ls.includes(needle);
    })()`);
    expect(leakedInState).toBe(false);

    // Re-open "New secret" -> field is empty AND reset to masked ("disc", "Show", aria-pressed="false")!
    expect(await p.press("New secret")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] #vault-secret-value") !== null`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] #vault-secret-value").value`)).toBe("");
    expect(await p.evaluate<string>(`getComputedStyle(document.querySelector("dialog[open] #vault-secret-value")).webkitTextSecurity`)).toBe("disc");
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .vault-toggle-btn").getAttribute("aria-pressed")`)).toBe("false");

    // 3. Save `service_key` (multiline PEM) with description and A27 proof, plus `api_key` (same name as declared secret, to test zero pre-selection) and `solo_key` (to test sole-version removal).
    await setInputValue(p, "dialog[open] #vault-secret-name", "service_key");
    await setInputValue(p, "dialog[open] #vault-secret-desc", "Outbound signing key");
    await setInputValue(p, "dialog[open] #vault-secret-value", secretV1);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && location.pathname === "/vault/service_key"`)).toBe(true);

    // Verify list row ITSELF shows name, description, current version (v1), and "Never read"!
    expect(await p.until(`document.querySelector('[data-live-id="vault:service_key"]') !== null`)).toBe(true);
    const listRowText1 = await p.evaluate<string>(`document.querySelector('[data-live-id="vault:service_key"]').textContent`);
    expect(listRowText1).toContain("service_key");
    expect(listRowText1).toContain("Outbound signing key");
    expect(listRowText1).toContain("v1");
    expect(listRowText1).toContain("Never read");
    expect(await p.evaluate<boolean>(`document.body.textContent.includes("DUMMY_LINE_ONE_1111")`)).toBe(false);

    // Seed `api_key` (exact name match with declared secret!) and `solo_key` via API for VT11 suggestion & sole-version checks.
    expect((await apiReq("PUT", "/api/v1/vault/api_key", { cookie: adminCookie, guard: adminGuard, body: { value: "dummy-decoy-matching-name", current: ADMIN.password } })).status).toBe(201);
    expect((await apiReq("PUT", "/api/v1/vault/solo_key", { cookie: adminCookie, guard: adminGuard, body: { value: "dummy-solo-secret-value", current: ADMIN.password } })).status).toBe(201);

    // 4a. Check version 1.1.0 (NO `doc.secretsSaid` property at all) renders declared name alone with no publisher note!
    await p.go(`${origin}/atoms/${noSaidVersionId}`);
    expect(await p.until(`document.querySelector('[data-declared-secret="api_key"]') !== null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector('[data-declared-secret="api_key"] .runs-publisher-note') !== null`)).toBe(false);

    // 4b. Open registry version `1.0.0` in Atoms -> verify `doc.secrets`, MK13-isolated + 200-char clipped `doc.secretsSaid`, and zero pre-selection!
    await p.go(`${origin}/atoms/${versionAtomId}`);
    expect(await p.until(`document.querySelector(".runs-section") !== null && document.querySelector('[data-declared-secret="api_key"]') !== null`)).toBe(true);
    const noteInfo = await p.evaluate<{ text: string; bdiText: string; hasBdi: boolean; hasRawBidi: boolean; hasRawBel: boolean; otherHasNote: boolean }>(`(() => {
      const item = document.querySelector('[data-declared-secret="api_key"]');
      const note = item.querySelector(".runs-publisher-note");
      const bdi = note ? note.querySelector('bdi[dir="auto"]') : null;
      const other = document.querySelector('[data-declared-secret="other_key"]');
      const text = note ? note.textContent : "";
      return {
        text,
        bdiText: bdi ? bdi.textContent : "",
        hasBdi: bdi !== null,
        hasRawBidi: text.includes("\\u202E"),
        hasRawBel: text.includes("\\u0007"),
        otherHasNote: other.querySelector(".runs-publisher-note") !== null,
      };
    })()`);
    expect(noteInfo.hasBdi).toBe(true);
    expect(noteInfo.hasRawBidi).toBe(false);
    expect(noteInfo.hasRawBel).toBe(false);
    expect(noteInfo.text).toContain("\u2039U+202E\u203A");
    expect(noteInfo.text).toContain("\u2407");
    // 200-char clip verified: original had 26 prefix chars + 220 'x's -> clipped to 200 chars (174 'x's), plus 7 extra chars for \u202E -> ‹U+202E› = 207!
    expect([...noteInfo.bdiText].length).toBe(207);
    expect(noteInfo.bdiText.endsWith("x".repeat(174))).toBe(true);
    expect(noteInfo.bdiText.includes("x".repeat(175))).toBe(false);
    expect(noteInfo.otherHasNote).toBe(false);
    // Invalid / BiDi-bearing / `__proto__` entries in `doc.secrets` are filtered out cleanly.
    expect(await p.evaluate<number>(`document.querySelectorAll("[data-declared-secret]").length`)).toBe(2);

    // Open "Let run…" sheet: even though a vault secret literally named `api_key` exists, BOTH pickers MUST start at "Choose…" (never suggested/pre-selected)!
    expect(await p.until(`document.body.textContent.includes("Let run…")`)).toBe(true);
    expect(await p.press("Let run…")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] #runs-secret-api_key:not([disabled])") !== null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] select") !== null`)).toBe(false);
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] #runs-secret-api_key").textContent.trim()`)).toBe("Choose…");
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] #runs-secret-other_key").textContent.trim()`)).toBe("Choose…");

    // Pick `service_key` and pin `v1` via PickerField, enter proof, save!
    await p.evaluate(`document.querySelector("dialog[open] #runs-secret-api_key").click()`);
    expect(await p.until(`document.querySelectorAll("dialog[open]").length === 2`)).toBe(true);
    await p.evaluate(`(() => {
      const dialogs = document.querySelectorAll("dialog[open]");
      const picker = dialogs[dialogs.length - 1];
      const btn = [...picker.querySelectorAll("button.row")].find(b => b.textContent.includes("service_key"));
      btn.click();
    })()`);
    expect(await clickWhen(p, `document.querySelectorAll("dialog[open]").length === 1 ? document.querySelector("dialog[open] #runs-secret-ver-api_key") : null`)).toBe(true);
    expect(await p.until(`document.querySelectorAll("dialog[open]").length === 2`)).toBe(true);
    await p.evaluate(`(() => {
      const dialogs = document.querySelectorAll("dialog[open]");
      const picker = dialogs[dialogs.length - 1];
      const btn = [...picker.querySelectorAll("button.row")].find(b => b.textContent.includes("v1"));
      btn.click();
    })()`);
    expect(await p.until(`document.querySelectorAll("dialog[open]").length === 1`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector('[data-declared-secret="api_key"]').textContent.includes("service_key (v1)")`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector('[data-declared-secret="other_key"]').textContent`)).toContain("Not bound");

    // 5. Trigger a real flow run: verify multiline PEM integrity via SHA-256 digest!
    const runRes = await apiReq("POST", "/run", { host: HOST, body: { name: "api_key" } });
    expect(runRes.status).toBe(200);
    expect(runRes.body.present).toBe(true);
    expect(runRes.body.digest).toBe(sha256(secretV1));

    // Check Activity (/activity AND /activity/processes) using real `.activity-view` selector:
    // VT7 read created ZERO Activity run items, and live Processes shows `@acme/vault-ui` with NO secret name or value!
    await p.go(`${origin}/activity`);
    expect(await p.until(`document.querySelector(".activity-view .empty-view") !== null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.body.textContent.includes("service_key") || document.body.textContent.includes("DUMMY_LINE_ONE_1111")`)).toBe(false);
    await p.go(`${origin}/activity/processes`);
    expect(await p.until(`document.querySelector(".activity-view") !== null && document.body.textContent.includes("vault-ui")`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.body.textContent.includes("service_key") || document.body.textContent.includes("DUMMY_LINE_ONE_1111")`)).toBe(false);

    // 6. Non-admin check WHILE `service_key` exists and is bound to `1.0.0`:
    // (a) no Vault under System and no Vault in ⌘K Places (FL4); (b) `/vault`, `/vault/service_key`, `/vault/no_such_secret` all show identical single-pane "Vault is restricted";
    // (c) `/atoms/${versionAtomId}` shows NO bound secret name, NO "Not bound", and NO admin run controls!
    await browserSignIn(p, VIEWER);
    await p.go(`${origin}/atoms`);
    expect(await p.until(`document.querySelector(".atoms-explorer, .atoms-columns") !== null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector('[data-live-id="system:vault"]') !== null`)).toBe(false);
    await p.evaluate(`document.querySelector(".side-search").click()`);
    expect(await p.until(`document.querySelector(".find-box") !== null`)).toBe(true);
    await nextFrames(p, 4);
    expect(await p.evaluate<boolean>(`[...document.querySelectorAll('.find-box [role="option"] .row-title')].some(e => e.textContent?.trim() === "Vault")`)).toBe(false);
    await p.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
    expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);
    for (const vpath of ["/vault", "/vault/service_key", "/vault/no_such_secret"]) {
      await p.go(`${origin}${vpath}`);
      expect(await p.until(`document.body.textContent.includes("Vault is restricted")`)).toBe(true);
      expect(await p.evaluate<number>(`document.querySelectorAll(".empty-view").length`)).toBe(1);
      expect(await p.evaluate<boolean>(`document.body.textContent.includes("service_key")`)).toBe(false);
    }
    await p.go(`${origin}/atoms/${versionAtomId}`);
    expect(await p.until(`document.querySelector('[data-declared-secret="api_key"]') !== null`)).toBe(true);
    const viewerVersionText = await p.evaluate<string>(`document.querySelector(".runs-section").textContent`);
    expect(viewerVersionText).not.toContain("service_key");
    expect(viewerVersionText).not.toContain("Bound to");
    expect(viewerVersionText).not.toContain("Not bound");
    expect(viewerVersionText).not.toContain("Let run");
    expect(viewerVersionText).not.toContain("Edit runs");
    expect(viewerVersionText).not.toContain("Stop running");

    // Sign back in as ADMIN: verify FL4 ⌘K Places "Vault" opens `/vault` directly, and `system/vault` lists `service_key` as a locked row opening `/vault/service_key`!
    await browserSignIn(p, ADMIN);

    // 7a. ⌘K Places "Vault" opens `/vault` directly for admins (FL4):
    await p.evaluate(`document.querySelector(".side-search").click()`);
    expect(await p.until(`[...document.querySelectorAll('.find-box [role="option"] .row-title')].some(e => e.textContent?.trim() === "Vault")`)).toBe(true);
    await p.evaluate(`[...document.querySelectorAll('.find-box [role="option"]')].find(e => e.querySelector(".row-title")?.textContent?.trim() === "Vault").click()`);
    expect(await p.until(`location.pathname === "/vault" && document.querySelector('[data-live-id="vault:service_key"]') !== null`)).toBe(true);

    // 7b. In Atoms -> `system` -> `vault`: locked `service_key` row is shown alongside "Open in Vault", and pressing it opens `/vault/service_key`!
    await p.go(`${origin}/atoms`);
    expect(await p.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
    expect(await p.press("system")).toBe(true);
    expect(await p.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "vault")`)).toBe(true);
    expect(await p.press("vault")).toBe(true);
    expect(await p.until(`[...document.querySelectorAll(".column.last .row-title")].some(t => t.textContent === "service_key")`)).toBe(true);
    expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".top-bar button, .inspector button")].some(b => b.textContent?.trim() === "Open in Vault")`)).toBe(true);
    expect(await p.press("service_key")).toBe(true);
    expect(await p.until(`location.pathname === "/vault/service_key" && document.body.textContent.includes("@acme/vault-ui")`)).toBe(true);

    // 7c. Navigate `/vault` -> click `service_key` (tests list row metadata + in-Vault navigation):
    await p.go(`${origin}/vault`);
    expect(await p.until(`document.querySelector('[data-live-id="vault:service_key"]') !== null`)).toBe(true);
    const rowAfterRead = await p.evaluate<string>(`document.querySelector('[data-live-id="vault:service_key"]').textContent`);
    expect(rowAfterRead).toContain("v1");
    expect(rowAfterRead).toContain("Last read ");
    expect(rowAfterRead).not.toContain("Invalid Date");
    expect(rowAfterRead).toContain("Outbound signing key");
    await p.evaluate(`document.querySelector('[data-live-id="vault:service_key"]').click()`);
    expect(await p.until(`location.pathname === "/vault/service_key" && document.body.textContent.includes("@acme/vault-ui") && document.body.textContent.includes("Pinned to v1") && document.body.textContent.includes("leg 1")`)).toBe(true);
    expect(
      await p.evaluate<{ primaries: string[]; newVerPlain: boolean }>(
        `(() => ({ primaries: [...document.querySelectorAll(".button.primary")].map(b => b.textContent.trim()), newVerPlain: Boolean([...document.querySelectorAll(".vault-actions button")].find(b => b.textContent.trim() === "New version")?.classList.contains("plain")) }))()`,
      ),
    ).toEqual({ primaries: ["New secret"], newVerPlain: true });

    // VT9: open `New version`, type a secret, press `history.back()` (popstate -> `/vault`) -> sheet closes & DOM textarea is cleared!
    expect(await p.press("New version")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] #vault-secret-value") !== null`)).toBe(true);
    expect(await p.evaluate<string>(`getComputedStyle(document.querySelector("dialog[open] #vault-secret-value")).webkitTextSecurity`)).toBe("disc");
    await setInputValue(p, "dialog[open] #vault-secret-value", "nav-back-clears-version-sheet");
    await p.evaluate(`window.__verTa = document.querySelector("dialog[open] #vault-secret-value")`);
    await p.evaluate(`history.back()`);
    expect(await p.until(`location.pathname === "/vault" && document.querySelector("dialog[open]") === null`)).toBe(true);
    expect(await p.evaluate<string>(`window.__verTa.value`)).toBe("");

    // Click back into `service_key` and rotate to v2 -> verify `New version` starts empty, `holding_older` banner names entry/version/name/v1, and Versions list shows v2 Current + v1!
    await p.evaluate(`document.querySelector('[data-live-id="vault:service_key"]').click()`);
    expect(await p.until(`location.pathname === "/vault/service_key"`)).toBe(true);
    expect(await p.press("New version")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] #vault-secret-value") !== null`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] #vault-secret-value").value`)).toBe("");
    await setInputValue(p, "dialog[open] #vault-secret-value", secretV2);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.body.textContent.includes("Saved version 2")`)).toBe(true);
    const afterRotText = await p.evaluate<string>(`document.querySelector(".vault-detail-pane").textContent`);
    expect(afterRotText).toContain("@acme/vault-ui");
    expect(afterRotText).toContain("1.0.0");
    expect(afterRotText).toContain("api_key");
    expect(afterRotText).toContain("on v1");
    expect(afterRotText).toContain("Current");
    expect(afterRotText).not.toContain("DUMMY_LINE_TWO_2222");
    expect(await p.evaluate<string>(`document.querySelector('[data-live-id="vault:service_key"]').textContent`)).toContain("v2");

    // 8. Attempt Remove version 1 while pinned -> Cancel focused (MK7), submitting shows exact SAID["vault.bound"] text and keeps v1!
    expect(await p.evaluate<boolean>(`document.querySelector('button[aria-label="Remove version 1"]')?.classList.contains("danger") ?? false`)).toBe(true);
    await p.evaluate(`document.querySelector('button[aria-label="Remove version 1"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] .sheet-cancel") !== null`)).toBe(true);
    await expectFocus(p, `document.activeElement?.classList.contains("sheet-cancel")`);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open] .vault-sheet-error")?.textContent?.includes(${JSON.stringify(SAID["vault.bound"])}) ?? false`)).toBe(true);
    await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector('button[aria-label="Remove version 1"]') !== null`)).toBe(true);

    // Attempt Delete secret while bound -> Cancel focused (MK7), submitting shows exact SAID["vault.bound"] text!
    expect(await p.press("Delete secret")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] .sheet-cancel") !== null`)).toBe(true);
    await expectFocus(p, `document.activeElement?.classList.contains("sheet-cancel")`);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open] .vault-sheet-error")?.textContent?.includes(${JSON.stringify(SAID["vault.bound"])}) ?? false`)).toBe(true);
    await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    // 8b. VT17: Controlled Reveal ("Show" and "Copy"), audit row, screen-reader-safe focus & in-dialog aria-live, auto-hide on blur/visibility/beforeprint/pagehide/⌘K, @media print, clipboard fallback, and 410 vault.gone!
    await p.send("Page.bringToFront");
    await p.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Desktop row layout uses horizontal flex-direction.
    expect(await p.evaluate<string>(`getComputedStyle(document.querySelector(".vault-ver-row")).flexDirection`)).toBe("row");
    // (a) Show v1: opens proof sheet with Cancel focused, reveals exact multiline PEM with Hide focused (NEVER textarea!), updates in-dialog aria-live & audit line, and wipes DOM on Hide!
    await p.evaluate(`document.querySelector('button[aria-label="Show version 1"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await expectFocus(p, `document.activeElement?.classList.contains("sheet-cancel")`);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-revealed-value") !== null`)).toBe(true);
    const revealCheck = await p.evaluate<{
      val: string;
      readOnly: boolean;
      ac: string;
      spellcheck: string;
      autocorrect: string;
      autocapitalize: string;
      proofGone: boolean;
      activeText: string;
      activeTag: string;
      liveStatus: string;
      storageHasSecret: boolean;
    }>(`(() => {
      const ta = document.querySelector("dialog[open] #vault-revealed-value");
      window.__revTa = ta;
      const allStorage = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
      const statusEl = document.querySelector("dialog[open] [data-vault-status]");
      return {
        val: ta.value,
        readOnly: ta.readOnly,
        ac: ta.getAttribute("autocomplete") || "",
        spellcheck: ta.getAttribute("spellcheck") || "",
        autocorrect: ta.getAttribute("autocorrect") || "",
        autocapitalize: ta.getAttribute("autocapitalize") || "",
        proofGone: document.querySelector("dialog[open] #vault-proof-password") === null,
        activeText: document.activeElement?.textContent?.trim() || "",
        activeTag: document.activeElement?.tagName || "",
        liveStatus: statusEl?.textContent?.trim() || "",
        storageHasSecret: allStorage.includes("DUMMY_LINE_ONE_1111"),
      };
    })()`);
    expect(revealCheck.val).toBe(secretV1);
    expect(revealCheck.readOnly).toBe(true);
    expect(revealCheck.ac).toBe("off");
    expect(revealCheck.spellcheck).toBe("false");
    expect(revealCheck.autocorrect).toBe("off");
    expect(revealCheck.autocapitalize).toBe("off");
    expect(revealCheck.proofGone).toBe(true);
    expect(revealCheck.activeTag).toBe("BUTTON");
    expect(revealCheck.activeText).toBe("Hide");
    expect(revealCheck.liveStatus).toBe("Secret revealed. Hides in 30 seconds.");
    expect(revealCheck.liveStatus).not.toContain("DUMMY_LINE_ONE_1111");
    expect(revealCheck.storageHasSecret).toBe(false);

    // @media print explicitly suppresses `.vault-revealed-value`!
    await p.send("Emulation.setEmulatedMedia", { media: "print" });
    expect(await p.evaluate<string>(`getComputedStyle(document.querySelector("#vault-revealed-value")).display`)).toBe("none");
    await p.send("Emulation.setEmulatedMedia", { media: "screen" });

    // Clicking Hide closes sheet and synchronously wipes detached textarea `.value`!
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    expect(await p.evaluate<string>(`window.__revTa.value`)).toBe("");
    expect(await p.until(`document.querySelector(".vault-ver-audit")?.textContent?.includes("Revealed by admin") ?? false`)).toBe(true);

    // (b) Auto-hide + synchronous wipe on window `blur`, `beforeprint`, and `pagehide`!
    for (const evName of ["blur", "beforeprint", "pagehide"] as const) {
      await p.evaluate(`document.querySelector('button[aria-label="Show version 1"]').click()`);
      expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
      await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
      await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector("dialog[open] #vault-revealed-value") !== null`)).toBe(true);
      await p.evaluate(`window.__revEvTa = document.querySelector("dialog[open] #vault-revealed-value")`);
      await p.evaluate(`window.dispatchEvent(new Event(${JSON.stringify(evName)}))`);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p.evaluate<string>(`window.__revEvTa.value`)).toBe("");
      if (evName === "beforeprint") await p.evaluate(`window.dispatchEvent(new Event("afterprint"))`);
    }
    // (b2) Opening ⌘K immediately wipes & closes a revealed secret sheet!
    await p.evaluate(`document.querySelector('button[aria-label="Show version 1"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-revealed-value") !== null`)).toBe(true);
    await p.evaluate(`window.__revFindTa = document.querySelector("dialog[open] #vault-revealed-value")`);
    await p.evaluate(`(() => {
      const mac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: mac, ctrlKey: !mac, bubbles: true }));
    })()`);
    expect(await p.until(`document.querySelector(".find-scrim") !== null && document.querySelector("dialog[open] #vault-revealed-value") === null`)).toBe(true);
    expect(await p.evaluate<string>(`window.__revFindTa.value`)).toBe("");
    // Close Find overlay via scrim click so subsequent clicks reach the Vault inspector cleanly.
    await p.evaluate(`document.querySelector(".find-scrim").click()`);
    expect(await p.until(`document.querySelector(".find-scrim") === null`)).toBe(true);

    // Audit line now reflects multiple reveals ("Revealed 5 times · last by admin").
    expect(await p.until(`document.querySelector(".vault-ver-audit")?.textContent?.includes("Revealed 5 times · last by admin") ?? false`)).toBe(true);

    // (c) Copy mode: writes directly to clipboard without ever rendering `#vault-revealed-value` in the DOM!
    await p.evaluate(`(() => {
      window.__copiedSecret = null;
      window.__copyFallbackFail = false;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            if (window.__copyFallbackFail) throw new Error("NotAllowedError");
            window.__copiedSecret = text;
          },
        },
      });
    })()`);
    await p.evaluate(`document.querySelector('button[aria-label="Copy version 1"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && window.__copiedSecret !== null`)).toBe(true);
    expect(await p.evaluate<string>(`window.__copiedSecret`)).toBe(secretV1);

    // (d) Copy mode when async clipboard is blocked -> "Copy now" fallback (zero textarea in DOM), then double-failure offers "Show instead"!
    await p.evaluate(`window.__copyFallbackFail = true`);
    await p.evaluate(`document.querySelector('button[aria-label="Copy version 1"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector('dialog[open] button[type="submit"]')?.textContent?.trim() === "Copy now"`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] #vault-revealed-value") === null`)).toBe(true);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.body.textContent.includes("Show instead")`)).toBe(true);
    await p.evaluate(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === "Show instead").click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-revealed-value") !== null`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] #vault-revealed-value").value`)).toBe(secretV1);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    // (e) 410 vault.gone renders plain-language SAID["vault.gone"] with Close focused!
    const vaultRootAtom = (await atom!.kernel.byUrn("vault"))!;
    const secAtom = (await atom!.kernel.child(vaultRootAtom.id, "service_key"))!;
    const v2Atom = (await atom!.kernel.child(secAtom.id, "2"))!;
    const origV2Sealed = String(v2Atom.doc.sealed ?? "");
    await atom!.kernel.update(v2Atom.id, { doc: { ...v2Atom.doc, sealed: "broken-ciphertext" } });
    await p.evaluate(`document.querySelector('button[aria-label="Show version 2"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] .vault-sheet-error")?.textContent?.includes(${JSON.stringify(SAID["vault.gone"])}) ?? false`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector('dialog[open] button[type="submit"]') === null`)).toBe(true);
    await expectFocus(p, `document.activeElement?.classList.contains("sheet-cancel")`);
    await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    await atom!.kernel.update(v2Atom.id, { doc: { ...v2Atom.doc, sealed: origV2Sealed } });

    // 9. Phone viewport (390x844, dark): stacked version rows, no horizontal overflow, Back button says "Vault", touch targets >= 44px!
    await setViewport(p, 390, 844, "dark");
    await p.go(`${origin}/vault/service_key`);
    expect(await p.until(`document.querySelector("h1.top-bar-title")?.textContent?.trim() === "service_key"`)).toBe(true);
    expect(await untilLaidOut(p, ".vault-ver-row")).toBe(true);
    const phoneMetrics = await p.evaluate<{ overflow: boolean; backLabel: string; minBtnHeight: number; verDirection: string }>(`(() => {
      const buttons = [...document.querySelectorAll("button")].filter(b => b.offsetParent !== null);
      const minBtnHeight = buttons.reduce((min, b) => Math.min(min, b.getBoundingClientRect().height), Infinity);
      const back = document.querySelector(".top-bar .back");
      const verRow = document.querySelector(".vault-ver-row");
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        backLabel: back ? back.textContent.trim() : "",
        minBtnHeight,
        verDirection: verRow ? getComputedStyle(verRow).flexDirection : "",
      };
    })()`);
    expect(phoneMetrics.overflow).toBe(false);
    expect(phoneMetrics.backLabel).toContain("Vault");
    expect(phoneMetrics.minBtnHeight).toBeGreaterThanOrEqual(43.5);
    expect(phoneMetrics.verDirection).toBe("column");

    // 10. Removing the ONLY version of `solo_key` warns it deletes the secret too, redirects to `/vault`, and Back doesn't return to `/vault/solo_key`!
    await setViewport(p, 1280, 800, "light");
    await p.go(`${origin}/vault`);
    expect(await clickWhen(p, `document.querySelector('[data-live-id="vault:solo_key"]')`)).toBe(true);
    expect(await clickWhen(p, `location.pathname === "/vault/solo_key" ? document.querySelector('button[aria-label="Remove version 1"]') : null`)).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("only version left") ?? false`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && location.pathname === "/vault" && document.querySelector('[data-live-id="vault:solo_key"]') === null`)).toBe(true);

    // 11. Stop running on `1.0.0` (MK7/MK11 destructive sheet: Cancel focused, Enter ignored), remove `v1`, then delete `service_key` (via `/vault` -> click `service_key` to exercise `canGoBackTo("/vault")`!) and verify Back never returns to `/vault/service_key`!
    await p.go(`${origin}/atoms/${versionAtomId}`);
    expect(await p.until(`document.body.textContent.includes("Stop running…")`)).toBe(true);
    expect(await p.press("Stop running…")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Stop running this version?") ?? false`)).toBe(true);
    await expectFocus(p, `document.activeElement === document.querySelector("dialog[open] .sheet-cancel")`);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.body.textContent.includes("Not allowed to run.")`)).toBe(true);

    await p.go(`${origin}/vault`);
    expect(await clickWhen(p, `document.querySelector('[data-live-id="vault:service_key"]')`)).toBe(true);
    expect(await clickWhen(p, `location.pathname === "/vault/service_key" ? document.querySelector('button[aria-label="Remove version 1"]') : null`)).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    // #160: pressing Enter inside an input in a danger sheet MUST NOT submit the destructive action!
    const delCountBeforeEnter = await p.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.includes("/api/v1/vault/service_key/versions/1")).length`);
    await p.evaluate(`document.querySelector("dialog[open] #vault-proof-password").focus()`);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    expect(await p.evaluate<{ open: boolean; busy: string | null; hasSubmit: boolean; delCount: number }>(`({
      open: document.querySelector("dialog[open]") !== null,
      busy: document.querySelector("dialog[open] button.danger")?.getAttribute("aria-busy") ?? null,
      hasSubmit: document.querySelector('dialog[open] button[type="submit"]') !== null,
      delCount: performance.getEntriesByType("resource").filter(e => e.name.includes("/api/v1/vault/service_key/versions/1")).length,
    })`)).toEqual({ open: true, busy: null, hasSubmit: false, delCount: delCountBeforeEnter });
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector('button[aria-label="Remove version 1"]') === null`)).toBe(true);

    expect(await p.press("Delete secret")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && location.pathname === "/vault" && document.querySelector('[data-live-id="vault:service_key"]') === null`)).toBe(true);

    // MK7: pressing Back after deleting a secret does NOT return to `/vault/service_key`!
    await p.evaluate(`window.__beforeBack = true; window.__backPop = false; window.addEventListener("popstate", () => { window.__backPop = true; }, { once: true }); history.back()`);
    expect(await p.until(`!window.__beforeBack || window.__backPop`)).toBe(true);
    await nextFrames(p);
    expect(await p.evaluate<string>(`location.pathname`)).not.toBe("/vault/service_key");

    // Final invariant: neither secret value ever appeared in server logs!
    expect(lines.join("\n")).not.toContain("DUMMY_LINE_ONE_1111");
    expect(lines.join("\n")).not.toContain("DUMMY_LINE_TWO_2222");
  }, 60_000);

  test("VT17: Removed user audit fallback, 429 vault.too_many wait formatting, and 401 session.ended remoteSignOut", async () => {
    const p = page!;
    await setViewport(p, 1280, 800, "light");
    await p.send("Page.bringToFront");
    await p.send("Emulation.setFocusEmulationEnabled", { enabled: true });

    // Create a secret and seed a reveal audit pointing to a non-existent (removed) user id.
    const put = await apiReq("PUT", "/api/v1/vault/edge_key", {
      cookie: adminCookie,
      guard: adminGuard,
      body: { value: "edge-case-secret-value-9999", current: ADMIN.password },
    });
    expect(put.status).toBe(201);
    const vaultRoot = (await atom!.kernel.byUrn("vault"))!;
    const secAtom = (await atom!.kernel.child(vaultRoot.id, "edge_key"))!;
    const verAtom = (await atom!.kernel.child(secAtom.id, "1"))!;
    await atom!.kernel.update(verAtom.id, {
      doc: { ...verAtom.doc, revealed_at: new Date().toISOString(), revealed_by: "removed-user-id", reveal_count: 1 },
    });

    await p.go(`${origin}/vault/edge_key`);
    expect(await p.until(`document.querySelector(".vault-ver-audit")?.textContent?.includes("Revealed by Removed user") ?? false`)).toBe(true);

    // Simulate 429 vault.too_many via a one-shot fetch wrapper -> shows plain-language SAID["vault.too_many"] + wait seconds!
    await p.evaluate(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = async (input, init) => {
        if (typeof input === "string" && input.endsWith("/reveal")) {
          return new Response(JSON.stringify({ error: "vault.too_many", wait: 42 }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "42" },
          });
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await p.evaluate(`document.querySelector('button[aria-label="Show version 1"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open] .vault-sheet-error")?.textContent?.includes("42 seconds") ?? false`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .vault-sheet-error").textContent`)).toContain(SAID["vault.too_many"]!);

    // Simulate 401 session.ended -> calls remoteSignOut(), unmounts Vault, and shows sign-in form!
    await p.evaluate(`(() => {
      window.fetch = async (input, init) => {
        if (typeof input === "string" && input.endsWith("/reveal")) {
          return new Response(JSON.stringify({ error: "session.ended" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector('input[name="name"]') !== null && document.querySelector("dialog[open]") === null`)).toBe(true);
    await p.evaluate(`if (window.__origFetch) window.fetch = window.__origFetch`);
  }, 45_000);

  test("VT11, AS3 (#207): Bind to version…, change bound version, Unbind (destructive sheet), empty targets state, and roles preservation", async () => {
    const p = page!;
    await setViewport(p, 1280, 800, "light");
    await p.send("Page.bringToFront");
    await p.send("Emulation.setFocusEmulationEnabled", { enabled: true });

    // Re-sign in (previous test simulated 401 remoteSignOut).
    await p.go(`${origin}/vault/edge_key`);
    await p.until(`document.querySelector('input[name="name"]') !== null || document.body.textContent.includes("Bindings & reads")`);
    const needsSignIn = await p.evaluate<boolean>(`document.querySelector('input[name="name"]') !== null`);
    if (needsSignIn) {
      await setInputValue(p, 'input[name="name"]', ADMIN.name);
      await setInputValue(p, 'input[name="password"]', ADMIN.password);
      await p.evaluate(`document.querySelector('button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector('input[name="name"]') === null`)).toBe(true);
      await p.go(`${origin}/vault/edge_key`);
    }
    expect(await p.until(`document.body.textContent.includes("Bindings & reads")`)).toBe(true);

    // 1. Calm empty state: 1.0.0 was stopped in test 1, so zero runnable versions declare secrets.
    expect(await p.until(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Bind to version…")`)).toBe(true);
    expect(await p.press("Bind to version…")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("No runnable package versions declare any secrets yet.") ?? false`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] #vault-proof-password") === null`)).toBe(true);
    await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    // 2. Re-enable 1.0.0 WITH ask roles + direct: true via API so we prove Vault bind/edit/unbind preserves roles!
    const letRes = await apiReq("PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
      cookie: adminCookie,
      guard: adminGuard,
      body: {
        runs: true,
        file: FILE,
        flows: ["main"],
        roles: { approver: [`user:${viewerId}`] },
        direct: true,
        current: ADMIN.password,
      },
    });
    expect(letRes.status).toBe(200);

    // Add a second version to edge_key so we can test pinning to v1.
    const putV2 = await apiReq("PUT", "/api/v1/vault/edge_key", {
      cookie: adminCookie,
      guard: adminGuard,
      body: { value: "edge-case-secret-value-v2-9999", current: ADMIN.password },
    });
    expect(putV2.status).toBe(200);

    await p.go(`${origin}/vault/edge_key`);
    expect(await p.until(`document.body.textContent.includes("Current: v2")`)).toBe(true);

    // 3. Bind `edge_key` to `@acme/vault-ui 1.0.0` (`api_key`, Follow latest) via Bind to version… sheet!
    expect(await p.press("Bind to version…")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] #vault-bind-version") !== null`)).toBe(true);
    // Single runnable version is auto-selected; choose declared secret `api_key`.
    await p.evaluate(`document.querySelector("dialog[open] #vault-bind-slot").click()`);
    expect(await p.until(`document.querySelectorAll("dialog[open]").length >= 2`)).toBe(true);
    await p.evaluate(`(() => {
      const dialogs = [...document.querySelectorAll("dialog[open]")];
      const picker = dialogs.at(-1);
      const opt = [...picker.querySelectorAll("button")].find(b => b.textContent.includes("api_key"));
      opt.click();
    })()`);
    expect(await p.until(`document.querySelectorAll("dialog[open]").length === 1 && document.querySelector("dialog[open]").textContent.includes("Publisher note:")`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.body.textContent.includes("@acme/vault-ui") && document.body.textContent.includes("Follows latest")`)).toBe(true);

    // Verify existing ask roles & direct: true were preserved on the server!
    const afterBind = await apiReq("GET", `/api/v1/registry/${PKG}/1.0.0`, { cookie: adminCookie });
    expect(afterBind.status).toBe(200);
    expect(afterBind.body.version.runs.roles).toEqual({ approver: [`user:${viewerId}`] });
    expect(afterBind.body.version.runs.direct).toBe(true);
    expect(afterBind.body.version.runs.secrets).toEqual({ api_key: "edge_key" });

    // 4. Pin binding to v1 via the row's `Version` button!
    await p.evaluate(`document.querySelector('button[aria-label^="Change bound version for"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Change bound version") ?? false`)).toBe(true);
    await p.evaluate(`document.querySelector("dialog[open] #vault-bind-secret-version").click()`);
    expect(await p.until(`document.querySelectorAll("dialog[open]").length >= 2`)).toBe(true);
    await p.evaluate(`(() => {
      const dialogs = [...document.querySelectorAll("dialog[open]")];
      const picker = dialogs.at(-1);
      const opt = [...picker.querySelectorAll("button")].find(b => b.textContent.trim() === "v1");
      opt.click();
    })()`);
    expect(await p.until(`document.querySelectorAll("dialog[open]").length === 1`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.body.textContent.includes("Pinned to v1")`)).toBe(true);

    // 5. Unbind via the row's `Unbind` destructive sheet (Cancel focused, Enter ignored, A27 proof).
    await p.evaluate(`document.querySelector('button[aria-label^="Unbind "]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Unbind “api_key”?") ?? false`)).toBe(true);
    await expectFocus(p, `document.activeElement === document.querySelector("dialog[open] .sheet-cancel")`);
    expect(await p.evaluate<boolean>(`document.querySelector('dialog[open] button[type="submit"]') === null`)).toBe(true);
    await setInputValue(p, "dialog[open] #vault-proof-password", ADMIN.password);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.body.textContent.includes("No flows bind this secret yet.")`)).toBe(true);

    // Verify ask roles & direct: true are STILL preserved after unbinding!
    const afterUnbind = await apiReq("GET", `/api/v1/registry/${PKG}/1.0.0`, { cookie: adminCookie });
    expect(afterUnbind.status).toBe(200);
    expect(afterUnbind.body.version.runs.roles).toEqual({ approver: [`user:${viewerId}`] });
    expect(afterUnbind.body.version.runs.direct).toBe(true);
    expect(afterUnbind.body.version.runs.secrets).toBeUndefined();
  }, 60_000);

  test("arriving at Vault or a secret detail never fetches a secret value", async () => {
    const sentinel = "VAULT_SENTINEL_NO_AUTO_REVEAL_9876";
    const name = "no_auto_reveal_key";
    const put = await apiReq("PUT", `/api/v1/vault/${name}`, {
      cookie: adminCookie,
      guard: adminGuard,
      body: { value: sentinel, description: "Must stay sealed on arrival", current: ADMIN.password },
    });
    expect(put.status).toBe(201);
    const p = await openChrome(chrome!);
    try {
      await setViewport(p, 1280, 800, "light");
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/vault`);
      expect(await p.until(`document.body.textContent?.includes(${JSON.stringify(name)}) === true`)).toBe(true);
      const vaultReqs = await p.evaluate<string[]>(`performance.getEntriesByType("resource").map(e => e.name).filter(u => u.includes("/reveal"))`);
      expect(vaultReqs).toEqual([]);
      expect(await p.evaluate<boolean>(`document.body.textContent?.includes(${JSON.stringify(sentinel)}) === true`)).toBe(false);

      await p.go(`${origin}/vault/${name}`);
      expect(await p.until(`document.querySelector(".vault-detail-pane")?.textContent?.includes(${JSON.stringify(name)}) === true`)).toBe(true);
      const detailReqs = await p.evaluate<string[]>(`performance.getEntriesByType("resource").map(e => e.name).filter(u => u.includes("/reveal"))`);
      expect(detailReqs).toEqual([]);
      expect(await p.evaluate<boolean>(`document.body.textContent?.includes(${JSON.stringify(sentinel)}) === true`)).toBe(false);
    } finally {
      await p.close();
      await apiReq("DELETE", `/api/v1/vault/${name}`, { cookie: adminCookie, guard: adminGuard, body: { current: ADMIN.password } });
    }
  }, 60_000);

  test("VT11, UX4, UX5: desktop keyboard navigation replaces URL cleanly and deep link past page 1 auto-pages", async () => {
    const vaultId = (await atom!.kernel.byUrn("vault"))!.id;
    const adminId = String((await apiReq("GET", "/api/v1/me", { cookie: adminCookie })).body.id) as Id;
    const created: Id[] = [];
    await atom!.kernel.transaction(async tx => {
      for (let i = 1; i <= 102; i++) {
        const sName = `zzz_page_secret_${String(i).padStart(3, "0")}`;
        created.push(
          (await tx.create({
            parent_id: vaultId,
            doc: { name: sName, type: "vault.secret", description: `Page test ${i}`, kind: "text", next_version: 1 },
          })).id,
        );
      }
    }, adminId);
    const p = await openChrome(chrome!);
    try {
      await setViewport(p, 1280, 800, "light");
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/vault`);
      expect(await p.until(`document.querySelectorAll(".vault-list-pane .ld-entry").length >= 2`)).toBe(true);

      const firstTwo = await p.evaluate<string[]>(`[...document.querySelectorAll(".vault-list-pane .ld-entry")].slice(0, 2).map(el => el.getAttribute("data-entry-id") ?? "")`);
      const histBefore = await p.evaluate<number>(`history.length`);
      await p.evaluate(`document.querySelector('[data-entry-id="${firstTwo[0]}"]').focus()`);
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      expect(await p.until(`location.pathname === "/vault/${firstTwo[1]}" && document.activeElement?.getAttribute("data-entry-id") === "${firstTwo[1]}"`)).toBe(true);
      expect(await p.evaluate<number>(`history.length`)).toBe(histBefore);

      // Enter focuses h2.ld-detail-title with zero reveal/proof prompt; Escape returns focus to the active list row.
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await expectFocus(p, `document.activeElement?.matches("h2.ld-detail-title") === true`, { label: "Vault Enter focuses detail title" });
      expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
      const revealReqs = await p.evaluate<string[]>(`performance.getEntriesByType("resource").map(e => e.name).filter(u => u.includes("/reveal"))`);
      expect(revealReqs).toEqual([]);

      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await expectFocus(p, `document.activeElement?.getAttribute("data-entry-id") === "${firstTwo[1]}"`, { label: "Vault Escape returns focus to row" });

      // Deep link to a secret past page 1 auto-pages and opens it without pressing Load more.
      const page2Name = "zzz_page_secret_102";
      await p.go(`${origin}/vault/${page2Name}`);
      expect(await p.until(`location.pathname === "/vault/${page2Name}" && document.querySelector(".ld-detail-title")?.textContent?.trim() === "${page2Name}"`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector('.vault-list-pane [data-entry-id="${page2Name}"]') !== null`)).toBe(true);
      // UX5: its row is in sight; scrolled away from it, left and come back to, the list is where it was, though the row comes with page 2.
      const inSight = `(() => { const row = document.querySelector('.vault-list-pane [data-entry-id="${page2Name}"]')?.getBoundingClientRect(); const pane = document.querySelector(".vault-list-pane").getBoundingClientRect(); return row !== undefined && row.bottom > pane.top && row.top < pane.bottom; })()`;
      expect(await p.evaluate<boolean>(inSight)).toBe(true);
      expect(await p.evaluate<number>(`(() => { const pane = document.querySelector(".vault-list-pane"); pane.scrollTop = 180; return pane.scrollTop; })()`)).toBe(180);
      await p.evaluate(`[...document.querySelectorAll(".side-bar button")].find(b => b.textContent.trim() === "Home").click()`);
      expect(await p.until(`location.pathname === "/" && document.querySelector(".vault-list-pane") === null`)).toBe(true);
      await p.evaluate(`history.back()`);
      expect(await p.until(`document.querySelector('.vault-list-pane [data-entry-id="${page2Name}"][aria-current]') !== null`)).toBe(true);
      await p.evaluate(`new Promise(done => requestAnimationFrame(() => setTimeout(() => requestAnimationFrame(() => setTimeout(done, 0)), 0)))`);
      expect(await p.evaluate<number>(`document.querySelector(".vault-list-pane").scrollTop`)).toBe(180);

      // D8 / D4: At 768x1024, Vault version rows stay wrapped cleanly without squeezing into 4 narrow lines, and .vault-danger-zone is retired.
      expect((await apiReq("PUT", "/api/v1/vault/wrap_768_key", { cookie: adminCookie, guard: adminGuard, body: { value: "wrap-768-secret-value", current: ADMIN.password } })).status).toBe(201);
      try {
        await setViewport(p, 768, 1024, "light");
        await p.go(`${origin}/vault/wrap_768_key`);
        expect(await p.until(`document.querySelector(".vault-ver-row") !== null`)).toBe(true);
        const vault768 = await p.evaluate<{
          hasDangerZone: boolean;
          hasLdActions: boolean;
          topBeforeSection: boolean;
          topAllPlain: boolean;
          footIsLast: boolean;
          footCount: number;
          footOnlyDanger: boolean;
          maxRowHeight: number;
          actionsBelowInfo: boolean;
        }>(`(() => {
          const stack = document.querySelector(".vault-stack");
          const topGroup = stack.querySelector(":scope > .vault-actions");
          const footGroup = [...stack.querySelectorAll(":scope > .ld-actions")].at(-1);
          const firstSection = stack.querySelector("section");
          const topBtns = topGroup ? [...topGroup.querySelectorAll("button")] : [];
          const footBtns = footGroup ? [...footGroup.querySelectorAll("button")] : [];
          const row = document.querySelector(".vault-ver-row");
          const info = row.querySelector(".vault-ver-info").getBoundingClientRect();
          const actions = row.querySelector(".vault-ver-actions").getBoundingClientRect();
          return {
            hasDangerZone: document.querySelector(".vault-danger-zone") !== null,
            hasLdActions: document.querySelector(".vault-stack .ld-actions .button.danger") !== null,
            topBeforeSection: Boolean(topGroup && firstSection && (topGroup.compareDocumentPosition(firstSection) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
            topAllPlain: topBtns.length > 0 && topBtns.every(b => b.classList.contains("button") && b.classList.contains("plain") && !b.classList.contains("danger")),
            footIsLast: Boolean(footGroup && stack.lastElementChild === footGroup),
            footCount: footBtns.length,
            footOnlyDanger: Boolean(footBtns.length === 1 && footBtns[0].classList.contains("button") && footBtns[0].classList.contains("danger")),
            maxRowHeight: Math.round(row.getBoundingClientRect().height),
            actionsBelowInfo: actions.top >= info.bottom - 1,
          };
        })()`);
        expect(vault768.hasDangerZone).toBe(false);
        expect(vault768.hasLdActions).toBe(true);
        expect(vault768.topBeforeSection).toBe(true);
        expect(vault768.topAllPlain).toBe(true);
        expect(vault768.footIsLast).toBe(true);
        expect(vault768.footCount).toBe(1);
        expect(vault768.footOnlyDanger).toBe(true);
        expect(vault768.actionsBelowInfo).toBe(true);
        expect(vault768.maxRowHeight).toBeLessThanOrEqual(160);
      } finally {
        await apiReq("DELETE", "/api/v1/vault/wrap_768_key", { cookie: adminCookie, guard: adminGuard, body: { current: ADMIN.password } });
      }
    } finally {
      await p.close();
      await atom!.kernel.transaction(async tx => {
        for (const id of created) await tx.remove(id);
      }, adminId);
    }
  }, 60_000);
});
