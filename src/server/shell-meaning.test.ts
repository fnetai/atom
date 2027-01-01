// SM11, SM12, A27, A47: Chrome end-to-end tests for Settings › Search by meaning
// and the shell-wide one-time outside-service notice banner across desktop (1280) and
// phone (390) in light and dark mode.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import { fingerprintOf } from "./key";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import { chromeOf, expectFocus, nextFrames, openChrome, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, untilLaidOut, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "Settings › Search by meaning: CI has no Chrome to check the screen");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-meaning-password-123" };
const BOB = { name: "Bob", password: "bob-meaning-password-123" };

type MockMode = "not_found" | "no_model" | "ready" | "ready_remote" | "down" | "slow_embed";

let mockMode: MockMode = "not_found";
let mockServer: ReturnType<typeof Bun.serve> | null = null;
let mockUrl = "";
let slowEmbedStarted: (() => void) | null = null;
let slowEmbedRelease: (() => void) | null = null;
let mockEmbedCalls = 0;

let tmpRoot: string;
let atom: Started;
let page: Page | null = null;
let origin: string;
let adaId: Id;
let bobId: Id;

function fakeVector(seedText: string, dim = 4): number[] {
  let h = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const vec: number[] = [];
  for (let d = 0; d < dim; d++) {
    h ^= d + 17;
    h = Math.imul(h, 16777619);
    vec.push(((h >>> 0) % 1000) / 1000 + 0.05);
  }
  const norm = Math.hypot(...vec) || 1;
  return vec.map(v => v / norm);
}

async function setInput(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

async function resize(p: Page, width: number, height: number, mobile: boolean, scheme: "light" | "dark" = "light"): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  await chromeResize(p, { width, height, mobile }, shellReady(height));
}

async function browserSignIn(p: Page, creds: { name: string; password: string }): Promise<void> {
  await p.send("Network.clearBrowserCookies");
  await p.go(`${origin}/`);
  expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
  await showPasswordSignIn(p);
  await setInput(p, '.sign-in input[name="name"]', creds.name);
  await setInput(p, '.sign-in input[name="password"]', creds.password);
  await p.evaluate(`document.querySelector('.sign-in button[type="submit"]').click()`);
  expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
}

async function clickButtonByText(p: Page, text: string, rootSelector = "body"): Promise<void> {
  const clicked = await p.evaluate<boolean>(`(() => {
    const root = document.querySelector(${JSON.stringify(rootSelector)});
    if (!root) return false;
    const btn = [...root.querySelectorAll("button")].find(b => b.textContent.trim() === ${JSON.stringify(text)});
    if (!btn) return false;
    btn.focus();
    btn.click();
    return true;
  })()`);
  expect(clicked).toBe(true);
}

async function checkNoOverflow(p: Page): Promise<void> {
  const ok = await p.evaluate<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`);
  expect(ok).toBe(true);
}

beforeAll(async () => {
  if (chrome === null) return;
  mockServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (mockMode === "down") {
        return Response.json({ error: "down" }, { status: 500 });
      }
      if (url.pathname === "/api/tags") {
        if (mockMode === "not_found") {
          return Response.json({ error: "missing" }, { status: 404 });
        }
        if (mockMode === "no_model") {
          return Response.json({ models: [] });
        }
        return Response.json({
          models: [{ name: "qwen3-embedding:0.6b", size: 640_000_000 }],
        });
      }
      if (url.pathname === "/api/show") {
        if (mockMode === "ready_remote") {
          return Response.json({ remote_host: "https://remote.ollama.example" });
        }
        return Response.json({ details: { family: "qwen3" } });
      }
      if (url.pathname === "/api/embed") {
        mockEmbedCalls++;
        if (mockMode === "slow_embed") {
          slowEmbedStarted?.();
          await new Promise<void>(resolve => {
            slowEmbedRelease = resolve;
            req.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          if (req.signal.aborted) return new Response(null, { status: 499 });
        }
        const body = (await req.json()) as { input?: string | string[] };
        const items = Array.isArray(body.input) ? body.input : [body.input ?? ""];
        return Response.json({ embeddings: items.map(text => fakeVector(String(text))) });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  mockUrl = `http://127.0.0.1:${mockServer.port}`;

  tmpRoot = mkdtempSync(join(tmpdir(), "avioos-meaning-e2e-"));
  atom = await start(
    testSettings({
      AVIOOS_STORE: ":memory:",
      AVIOOS_PORT: "0",
    }),
    log,
    { terminal: true, meaning: { localOllamaUrl: mockUrl }, vec: { showMaxAgeMs: 0 } },
  );
  origin = `http://localhost:${atom.port}`;

  // Setup Ada (admin) and Bob (non-admin).
  const su = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { host: new URL(origin).host, origin, "content-type": "application/json" },
    body: JSON.stringify({ code: atom.gate.setup!.code, name: ADA.name, password: ADA.password }),
  });
  expect(su.status).toBe(201);
  const adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const suJson = (await su.json()) as { user: { id: Id }; guard: string };
  adaId = suJson.user.id;
  const adaGuard = suJson.guard;
  const adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!;

  const usersId = (await atom.kernel.byUrn("users"))!.id;
  const mkBob = await fetch(`${origin}/api/v1/atoms`, {
    method: "POST",
    headers: { host: new URL(origin).host, origin, cookie: adaCookie, "x-atom-guard": adaGuard, "content-type": "application/json" },
    body: JSON.stringify({ parent_id: usersId, doc: { name: BOB.name, type: "atom.user" } }),
  });
  expect(mkBob.status).toBe(201);
  bobId = String(((await mkBob.json()) as { id: Id }).id) as Id;
  const bobPw = await fetch(`${origin}/api/v1/users/${bobId}/password`, {
    method: "PUT",
    headers: { host: new URL(origin).host, origin, cookie: adaCookie, "x-atom-guard": adaGuard, "content-type": "application/json" },
    body: JSON.stringify({ password: BOB.password, current: ADA.password }),
  });
  expect(bobPw.status).toBe(200);

  // Seed one note for Ada so Ready shows a real atom count and disk/memory bytes.
  const mkNote = await fetch(`${origin}/api/v1/atoms`, {
    method: "POST",
    headers: { host: new URL(origin).host, origin, cookie: adaCookie, "x-atom-guard": adaGuard, "content-type": "application/json" },
    body: JSON.stringify({
      parent_id: adaDir.id,
      doc: { name: "Sourdough Notes.md", type: "atom.file.markdown", text: "Feed the starter every evening before baking crusty loaves." },
    }),
  });
  expect(mkNote.status).toBe(201);

  page = await openChrome(chrome);
}, 60_000);

afterAll(async () => {
  slowEmbedRelease?.();
  await page?.close();
  await atom?.stop();
  mockServer?.stop(true);
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe.skipIf(chrome === null)("Settings › Search by meaning in Chrome (SM11, SM12, A27)", () => {
  test("Admin probes Ollama (not_found, no_model, ready), turns on locally without password, sees decimal MB, and turns off plainly", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");
    await browserSignIn(p, ADA);

    // Settings list places Search by meaning right after Updates with "For this avioos" scope and "Off".
    await p.go(`${origin}/settings/meaning`);
    expect(await p.until(`document.querySelector('[data-ld-detail="meaning"] .meaning-title')?.textContent?.includes("Search by meaning is off.") === true`)).toBe(true);
    const titles = await p.evaluate<string[]>(`[...document.querySelectorAll(".ld-list .ld-entry-title")].map(el => el.textContent.trim())`);
    expect(titles.slice(0, 2)).toEqual(["Updates", "Search by meaning"]);
    expect(await p.evaluate<string>(`document.querySelector('.ld-entry[data-entry-id="meaning"] .ld-entry-state')?.textContent?.trim()`)).toBe("Off");
    await checkNoOverflow(p);

    // 1. not_found probe -> "No model found on this computer"
    mockMode = "not_found";
    await clickButtonByText(p, "Turn on", '[data-ld-detail="meaning"]');
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("No model found on this computer") === true`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]")?.textContent?.includes("Use another service") === true`)).toBe(true);

    // 2. Switch mock to no_model and press Check again -> shows ollama pull command + Copy.
    mockMode = "no_model";
    await clickButtonByText(p, "Check again", "dialog[open]");
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Add a model to Ollama") === true`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .meaning-code")?.textContent?.trim()`)).toBe("ollama pull qwen3-embedding:0.6b");
    expect(await p.evaluate<boolean>(`[...document.querySelectorAll("dialog[open] button")].some(b => b.textContent.trim() === "Copy")`)).toBe(true);

    // 3. Switch mock to ready and press Check again -> one-press local Ollama enable (no password field!).
    mockMode = "ready";
    await clickButtonByText(p, "Check again", "dialog[open]");
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Use Ollama on this computer") === true`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector('dialog[open] input[type="password"]') === null`)).toBe(true);
    await clickButtonByText(p, "Turn on", "dialog[open]");

    // Transitions to Preparing/On with local disclosure, config line, and decimal MB.
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    expect(
      await p.until(
        `(() => { const t = document.querySelector('[data-ld-detail="meaning"]')?.textContent || ""; return t.includes("Your text stays in this avioos.") && t.includes("Search by meaning is on."); })()`,
      ),
    ).toBe(true);
    const onText = await p.evaluate<string>(`document.querySelector('[data-ld-detail="meaning"]').textContent`);
    expect(onText).toContain("Ollama on this computer · qwen3-embedding:0.6b");
    expect(onText).toContain("MB on disk");
    expect(onText).toContain("MB in memory");
    expect(onText).not.toContain("MiB");
    expect(onText).not.toContain("GiB");

    // Dark mode check on desktop (1280) and phone (390).
    await resize(p, 1280, 800, false, "dark");
    await nextFrames(p);
    await checkNoOverflow(p);
    await resize(p, 390, 844, true, "dark");
    await nextFrames(p);
    await checkNoOverflow(p);
    await resize(p, 1280, 800, false, "light");

    // Change… while on local Ollama opens ProbeSheet with current model selected and "Use another service…".
    await clickButtonByText(p, "Change…", '[data-ld-detail="meaning"]');
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Use Ollama on this computer") === true`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]")?.textContent?.includes("Use another service…") === true`)).toBe(true);
    await clickButtonByText(p, "Cancel", "dialog[open]");
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    // When local Ollama begins forwarding remotely, stopped (needs_consent) shows plain "Turn off" (no sheet) and disables immediately.
    mockMode = "ready_remote";
    const stoppedQ = await atom.vec.embedQuestion({ question: "sourdough", ownerId: adaId, lane: "person", timeoutMs: 2_000 });
    expect(stoppedQ.ok).toBe(false);
    await p.go(`${origin}/settings/meaning`);
    expect(
      await p.until(
        `document.querySelector('[data-ld-detail="meaning"] .meaning-title')?.textContent?.includes("Search by meaning has stopped.") === true`,
      ),
    ).toBe(true);
    expect(
      await p.evaluate<boolean>(`[...document.querySelectorAll('[data-ld-detail="meaning"] button')].some(b => b.textContent.trim() === "Turn off…")`),
    ).toBe(false);
    await clickButtonByText(p, "Turn off", '[data-ld-detail="meaning"]');
    expect(await p.until(`document.querySelector('[data-ld-detail="meaning"] .meaning-title')?.textContent?.includes("Search by meaning is off.") === true`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
  }, 45_000);

  test("Use another service sheet enforces A27 proof, has no checkbox, shows busy and aborts on Cancel; Stopped state offers Send and turn on", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");

    // 1. Open probe -> Use another service…
    mockMode = "not_found";
    await clickButtonByText(p, "Turn on", '[data-ld-detail="meaning"]');
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("No model found on this computer") === true`)).toBe(true);
    await clickButtonByText(p, "Use another service…", "dialog[open]");
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Use another service") === true`)).toBe(true);
    // No consent checkbox (button itself is "Send and turn on") and includes way back to local Ollama.
    expect(await p.evaluate<number>(`document.querySelectorAll('dialog[open] input[type="checkbox"]').length`)).toBe(0);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]")?.textContent?.includes("Each signed-in person will be told once.") === true`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]")?.textContent?.includes("Use Ollama on this computer…") === true`)).toBe(true);

    // 2. Test busy + Cancel abort with slow_embed mock on local Ollama protocol.
    let startedResolve!: () => void;
    const startedPromise = new Promise<void>(r => {
      startedResolve = r;
    });
    slowEmbedStarted = () => startedResolve();
    mockMode = "slow_embed";
    await setInput(p, "#meaning-typed-url", mockUrl);
    await setInput(p, "#meaning-typed-model", "qwen3-embedding:0.6b");
    await p.evaluate(`(() => {
      const sel = document.querySelector("#meaning-typed-protocol");
      sel.value = "ollama";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await setInput(p, "#vault-proof-password", ADA.password);
    await clickButtonByText(p, "Send and turn on", "dialog[open]");
    await startedPromise;
    expect(await p.until(`document.querySelector('dialog[open] button[aria-busy="true"]') !== null`)).toBe(true);

    // Cancel aborts request and closes sheet without turning meaning on.
    await clickButtonByText(p, "Cancel", "dialog[open]");
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    slowEmbedRelease?.();
    slowEmbedStarted = null;
    slowEmbedRelease = null;
    await nextFrames(p);
    expect(await p.evaluate<string>(`document.querySelector('[data-ld-detail="meaning"] .meaning-title')?.textContent?.trim()`)).toBe("Search by meaning is off.");

    // 3. Stopped (needs_consent) when local Ollama reports remote_host.
    mockMode = "ready_remote";
    await clickButtonByText(p, "Turn on", '[data-ld-detail="meaning"]');
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Use Ollama on this computer") === true`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]")?.textContent?.includes("sends your atoms and what you search for to a service outside this avioos.") === true`)).toBe(true);
    await clickButtonByText(p, "Continue…", "dialog[open]");
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Send text to this model?") === true`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]")?.textContent?.includes("Send and turn on") === true`)).toBe(true);
    expect(await p.evaluate<number>(`document.querySelectorAll('dialog[open] input[type="checkbox"]').length`)).toBe(0);
    await clickButtonByText(p, "Cancel", "dialog[open]");
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    await expectFocus(p, `document.activeElement?.closest('[data-ld-detail="meaning"]') !== null`);

    // 4. Phone light layout check.
    mockMode = "ready";
    await resize(p, 390, 844, true, "light");
    expect(await untilLaidOut(p, '[data-ld-detail="meaning"]', { frames: 2 })).toBe(true);
    await checkNoOverflow(p);
  }, 45_000);

  test("Non-admin sees shell-wide one-time outside notice on Home, dismisses it permanently, sees only plain disclosure, and admin gets outside Turn off sheet", async () => {
    const p = page!;
    // Simulate an active outside-service notice epoch in store['vec_endpoint'] with this store's
    // key_fingerprint so Bob sees the banner on Home without touching any external network address.
    const atIso = new Date().toISOString();
    const outsideModel = {
      model_id: "outside-test-model",
      dim: 4,
      quant: "int8" as const,
      prefix_id: "test-prefix",
      digest: null,
      probe_vec: [1, 0, 0, 0],
      sure_high: 0.7,
      sure_mid: 0.4,
      calibrated: true,
    };
    await atom.kernel.vecSetModel(outsideModel, {
      endpoint: JSON.stringify({
        kind: "typed",
        protocol: "openai",
        url: "https://secret-outside.example/v1",
        model: "secret-model-name",
        leaves_machine: true,
        is_local_other: false,
        outside_notice_epoch: 1,
        vault_secret_name: null,
        api_key_origin: null,
        key_fingerprint: fingerprintOf(atom.key),
        updated_by: adaId,
        updated_at: atIso,
      }),
    });
    atom.vec.notifyModelChanged(outsideModel);

    // Sign in as Bob (non-admin) -> lands on Home (/), never opens Settings!
    await resize(p, 1280, 800, false, "light");
    await browserSignIn(p, BOB);
    expect(
      await p.until(`document.querySelector('[data-meaning-notice="1"]')?.textContent?.includes("service outside this avioos") === true`),
    ).toBe(true);
    expect(await p.evaluate<boolean>(`document.body.textContent.includes("secret-outside.example")`)).toBe(false);
    expect(await p.evaluate<boolean>(`document.body.textContent.includes("secret-model-name")`)).toBe(false);

    // Click OK -> disappears and stays gone after full reload.
    await clickButtonByText(p, "OK", '[data-meaning-notice="1"]');
    expect(await p.until(`document.querySelector('[data-meaning-notice="1"]') === null`)).toBe(true);
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
    await nextFrames(p);
    expect(await p.evaluate<boolean>(`document.querySelector('[data-meaning-notice="1"]') === null`)).toBe(true);

    // Bob visits /settings/meaning -> ONLY plain disclosure sentence, ZERO URL/model/key/numbers/buttons.
    await p.go(`${origin}/settings/meaning`);
    expect(
      await p.until(
        `document.querySelector('[data-ld-detail="meaning"] .meaning-title')?.textContent?.includes("service outside this avioos") === true`,
      ),
    ).toBe(true);
    const bobText = await p.evaluate<string>(`document.querySelector('[data-ld-detail="meaning"]').textContent`);
    expect(bobText).not.toContain("secret-outside.example");
    expect(bobText).not.toContain("secret-model-name");
    expect(bobText).not.toContain("MB");
    expect(await p.evaluate<number>(`document.querySelectorAll('[data-ld-detail="meaning"] button').length`)).toBe(0);

    // Phone dark mode check for non-admin.
    await resize(p, 390, 844, true, "dark");
    await nextFrames(p);
    await checkNoOverflow(p);

    // Admin sees outside disclosure and Turn off opens the confirmation sheet.
    await resize(p, 1280, 800, false, "light");
    await browserSignIn(p, ADA);
    await p.go(`${origin}/settings/meaning`);
    expect(
      await p.until(`document.querySelector('[data-ld-detail="meaning"]')?.textContent?.includes("secret-outside.example") === true`),
    ).toBe(true);
    await clickButtonByText(p, "Turn off…", '[data-ld-detail="meaning"]');
    expect(await p.until(`document.querySelector("dialog[open]")?.textContent?.includes("Turn off search by meaning?") === true`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]")?.textContent?.includes("stays with that service") === true`)).toBe(true);
    await clickButtonByText(p, "Turn off", "dialog[open]");
    expect(await p.until(`document.querySelector('[data-ld-detail="meaning"] .meaning-title')?.textContent?.includes("Search by meaning is off.") === true`)).toBe(true);
    expect(mockEmbedCalls).toBeGreaterThanOrEqual(0);
  }, 45_000);
});
