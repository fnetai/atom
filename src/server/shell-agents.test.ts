// AG4, AG5, AG11, AG13, AG16, UX1–UX4, UX7, OW15: Chrome end-to-end tests for You › Agents,
// one-time key reveal & 8-trigger wipe, Activity › Agents (changes, put-back, approximate reads,
// requests, W3/admin redaction, live updates), and Stop all agents (You + ⌘K, focus=cancel, Enter guard).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { AGENT_WORDS } from "../shell/agent-words";
import { WAITING_WORDS } from "../shell/waiting-words";
import { keepHeldCall } from "./agents/held";
import { AGENT, ownerFolderOf } from "./agents/kept";
import type { Asker } from "./asker";
import type { HelperRequest, NotificationPermission } from "./notifications/macos";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, followWatch, nextFrames, openChrome, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, untilLaidOut, watchReady, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "AG13: CI has no Chrome to check Agents shell views");
const log: Log = { info: () => {}, error: () => {} };

const ADMIN = { name: "admin@atom.test", password: "admin-agents-pass-12345" };
const ALICE = { name: "alice@atom.test", password: "alice-agents-pass-12345" };
const BOB = { name: "bob@atom.test", password: "bob-agents-pass-12345" };

let atom: Started;
let page: Page | null = null;
let origin: string;
let adminCookie: string;
let adminGuard: string;
let aliceId: Id;
let aliceDir: Id;
let aliceCookie: string;
let aliceGuard: string;

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; bearer?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { host: new URL(origin).host, origin };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard) headers["x-atom-guard"] = opts.guard;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function signInApi(creds: { name: string; password: string }): Promise<{ cookie: string; guard: string }> {
  const res = await fetch(`${origin}/api/v1/sign-in/password`, {
    method: "POST",
    headers: { host: new URL(origin).host, origin, "content-type": "application/json" },
    body: JSON.stringify(creds),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const meRes = await apiReq("GET", "/api/v1/me", { cookie });
  return { cookie, guard: String(meRes.data.guard) };
}

async function resize(p: Page, width: number, height: number, mobile: boolean, scheme: "light" | "dark" = "light"): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  await chromeResize(
    p,
    { width, height, mobile },
    `innerHeight === ${height} && matchMedia("(prefers-color-scheme: ${scheme})").matches && ${shellReady(height)}`,
  );
}

async function setInput(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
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

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  origin = `http://localhost:${atom.port}`;
  const setupCode = atom.gate.setup!.code;
  const setupRes = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ code: setupCode, name: ADMIN.name, password: ADMIN.password }),
  });
  expect(setupRes.status).toBe(201);
  adminCookie = setupRes.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  adminGuard = ((await setupRes.json()) as { guard: string }).guard;

  // Create Alice & Bob (ordinary non-admin users with their own directories + RBAC owner/admin grants).
  const usersId = (await atom.kernel.byUrn("users"))!.id;
  for (const user of [ALICE, BOB]) {
    const created = await apiReq("POST", "/api/v1/atoms", {
      cookie: adminCookie,
      guard: adminGuard,
      body: { parent_id: usersId, doc: { name: user.name, type: "atom.user" } },
    });
    expect(created.status).toBe(201);
    const uid = String(created.data.id) as Id;
    const pw = await apiReq("PUT", `/api/v1/users/${uid}/password`, {
      cookie: adminCookie,
      guard: adminGuard,
      body: { password: user.password, current: ADMIN.password },
    });
    expect(pw.status).toBe(200);
  }
  const aliceSess = await signInApi(ALICE);
  aliceCookie = aliceSess.cookie;
  aliceGuard = aliceSess.guard;
  const meAlice = await apiReq("GET", "/api/v1/me", { cookie: aliceCookie });
  aliceId = String((meAlice.data.user as { id: string }).id) as Id;
  const userdirs = (await atom.kernel.byUrn("userdirs"))!;
  aliceDir = (await atom.kernel.child(userdirs.id, aliceId))!.id;

  page = await openChrome(chrome);
  await followWatch(page);
  await resize(page, 1280, 800, false, "light");
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe.skipIf(chrome === null)("Agents in the shell (AG4, AG5, AG11, AG13, AG16)", () => {
  test("You › Agents: 3 sections, create walkthrough, one-time key reveal & 8-trigger wipe, narrow vs widen proof, 7-day Extend, Stop & Start", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");
    await browserSignIn(p, ALICE);

    await p.go(`${origin}/you/agents`);
    expect(
      await p.until(
        `document.querySelector('[data-ld-detail="agents"]') !== null && document.querySelector(".you").textContent.includes(${JSON.stringify(AGENT_WORDS.noAgents)})`,
      ),
    ).toBe(true);
    const entryTitles = await p.evaluate<string[]>(`[...document.querySelectorAll(".ld-list .ld-entry-title")].map(el => el.textContent.trim())`);
    expect(entryTitles).toEqual(["Who you are", "Where you are signed in", "Who works for you", "What you share, and with whom"]);

    // Install clipboard stub to verify Copy key & Copy settings for MCP host (never includes key!).
    await p.evaluate(`(() => {
      window.__clips = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text) => { window.__clips.push(text); } },
      });
    })()`);

    // 1. Create agent walk-through with single A27 proof + default first key.
    await p.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Connect an agent").click()`);
    expect(await p.until(`document.querySelector("dialog[open] #agent-create-name") !== null`)).toBe(true);
    await setInput(p, "dialog[open] #agent-create-name", "Code Agent");
    await setInput(p, "dialog[open] #agent-create-desc", "Helps organize notes");
    // Verify 5 default Asks you first switches are checked.
    const switchesOn = await p.evaluate<number>(`document.querySelectorAll('dialog[open] button[role="switch"][aria-checked="true"]').length`);
    expect(switchesOn).toBe(5);
    await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);

    // 2. Key reveal sheet: focus on Done (NOT textarea), key shown once, zero storage leak, @media print hides it, Copy settings has zero key!
    expect(await p.until(`document.querySelector("dialog[open] #agent-revealed-key") !== null`)).toBe(true);
    const revealInfo = await p.evaluate<{ keyVal: string; activeText: string; activeTag: string; hasStorageLeak: boolean }>(`(() => {
      const ta = document.querySelector("dialog[open] #agent-revealed-key");
      window.__agentKeyTa = ta;
      const val = ta.value;
      const leak = Object.values(localStorage).some(v => v.includes(val)) || Object.values(sessionStorage).some(v => v.includes(val));
      return {
        keyVal: val,
        activeText: document.activeElement?.textContent?.trim() ?? "",
        activeTag: document.activeElement?.tagName ?? "",
        hasStorageLeak: leak,
      };
    })()`);
    expect(revealInfo.keyVal).toMatch(/^atom_/);
    expect(revealInfo.activeTag).toBe("BUTTON");
    expect(revealInfo.activeText).toBe("Done");
    expect(revealInfo.hasStorageLeak).toBe(false);

    // @media print suppresses #agent-revealed-key!
    await p.send("Emulation.setEmulatedMedia", { media: "print" });
    expect(await p.evaluate<string>(`getComputedStyle(document.querySelector("#agent-revealed-key")).display`)).toBe("none");
    await p.send("Emulation.setEmulatedMedia", { media: "screen" });

    // Copy key & Copy settings for Claude Code (snippet MUST NOT contain the secret key!).
    await p.evaluate(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === "Copy key").click()`);
    await p.evaluate(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === "Claude Code").click()`);
    expect(await p.until(`window.__clips.length >= 2`)).toBe(true);
    const clips = await p.evaluate<string[]>(`window.__clips`);
    expect(clips[0]).toBe(revealInfo.keyVal);
    expect(clips[1]).toContain('"avioos"');
    expect(clips[1]).toContain('"Code Agent"');
    expect(clips[1]).not.toContain(revealInfo.keyVal);

    // Done closes sheet and synchronously wipes detached textarea `.value`!
    await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    expect(await p.evaluate<string>(`window.__agentKeyTa.value`)).toBe("");

    // 3. Open agent detail page `/you/agents/<id>`, test blur/beforeprint/pagehide/⌘K wipe triggers on New key.
    expect(await clickWhen(p, `document.querySelector(".you-agent-item .ld-link-row")`)).toBe(true);
    expect(await p.until(`location.pathname.startsWith("/you/agents/") && document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
    const agentId = (await p.evaluate<string>(`location.pathname`)).slice("/you/agents/".length);
    expect(await p.evaluate<string>(`document.title`)).toBe("Code Agent – You – avioos");
    const detailActions = await p.evaluate<{
      topBeforeFirstSection: boolean;
      topLabels: string[];
      topAllPlain: boolean;
      footIsLast: boolean;
      footCount: number;
      footIsDanger: boolean;
      removeIsDanger: boolean;
      stopIsPlainUnderHead: boolean;
      hasOldClasses: boolean;
      cardBg: string;
      listBg: string;
      backWeight: string;
      activityRowTitle: string;
      activityRowDetail: string;
    }>(`(() => {
      const pageEl = document.querySelector(".agent-page");
      const head = pageEl.querySelector(".ld-detail-head");
      const actionGroups = [...pageEl.querySelectorAll(":scope > .ld-actions")];
      const topGroup = actionGroups[0];
      const footGroup = actionGroups.at(-1);
      const firstSection = pageEl.querySelector(":scope > section");
      const topButtons = topGroup ? [...topGroup.querySelectorAll("button")] : [];
      const footButtons = footGroup ? [...footGroup.querySelectorAll("button")] : [];
      const stopBtn = topButtons.find(b => b.textContent?.includes("Stop "));
      const removeBtn = footButtons.find(b => b.textContent?.includes("Remove "));
      const row = document.querySelector('[aria-labelledby="agent-activity-link"] .row');
      const card = document.querySelector(".agent-page .agent-card");
      const listCard = document.querySelector(".agent-page .list.inset");
      const back = document.querySelector(".agent-page .back");
      const stopAfterHead = Boolean(head && stopBtn && (head.compareDocumentPosition(stopBtn) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
      return {
        topBeforeFirstSection: Boolean(topGroup && firstSection && (topGroup.compareDocumentPosition(firstSection) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
        topLabels: topButtons.map(b => b.textContent?.trim() ?? ""),
        topAllPlain: topButtons.length === 2 && topButtons.every(b => b.classList.contains("button") && b.classList.contains("plain") && !b.classList.contains("danger")),
        footIsLast: Boolean(footGroup && pageEl.lastElementChild === footGroup),
        footCount: footButtons.length,
        footIsDanger: Boolean(footButtons.length === 1 && footButtons[0].classList.contains("button") && footButtons[0].classList.contains("danger")),
        removeIsDanger: Boolean(removeBtn?.classList.contains("button") && removeBtn?.classList.contains("danger")),
        stopIsPlainUnderHead: Boolean(stopBtn?.classList.contains("button") && stopBtn?.classList.contains("plain") && stopAfterHead),
        hasOldClasses: document.querySelector(".agent-foot-danger, .agent-actions-row") !== null,
        cardBg: card ? getComputedStyle(card).backgroundColor : "",
        listBg: listCard ? getComputedStyle(listCard).backgroundColor : "",
        backWeight: back ? getComputedStyle(back).fontWeight : "",
        activityRowTitle: row?.querySelector(".row-title")?.textContent?.trim() ?? "",
        activityRowDetail: row?.querySelector(".row-detail")?.textContent?.trim() ?? "",
      };
    })()`);
    expect(detailActions.cardBg).toBe(detailActions.listBg);
    expect(detailActions.cardBg).not.toBe("rgb(255, 255, 255)");
    expect({
      topBeforeFirstSection: detailActions.topBeforeFirstSection,
      topLabels: detailActions.topLabels,
      topAllPlain: detailActions.topAllPlain,
      footIsLast: detailActions.footIsLast,
      footCount: detailActions.footCount,
      footIsDanger: detailActions.footIsDanger,
      removeIsDanger: detailActions.removeIsDanger,
      stopIsPlainUnderHead: detailActions.stopIsPlainUnderHead,
      hasOldClasses: detailActions.hasOldClasses,
      backWeight: detailActions.backWeight,
      activityRowTitle: detailActions.activityRowTitle,
      activityRowDetail: detailActions.activityRowDetail,
    }).toEqual({
      topBeforeFirstSection: true,
      topLabels: [AGENT_WORDS.extendButton, "Stop Code Agent…"],
      topAllPlain: true,
      footIsLast: true,
      footCount: 1,
      footIsDanger: true,
      removeIsDanger: true,
      stopIsPlainUnderHead: true,
      hasOldClasses: false,
      backWeight: "400",
      activityRowTitle: "Open in Activity",
      activityRowDetail: "Changes, requests, and reads",
    });

    for (const trigger of ["blur", "beforeprint", "pagehide", "find"] as const) {
      await p.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === ${JSON.stringify(AGENT_WORDS.newKeyButton)}).click()`);
      expect(await p.until(`document.querySelector("dialog[open] #agent-new-key-name") !== null`)).toBe(true);
      await setInput(p, "dialog[open] #agent-new-key-name", `Key-${trigger}`);
      await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
      await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector("dialog[open] #agent-revealed-key") !== null`)).toBe(true);
      await p.evaluate(`window.__wipeTa = document.querySelector("dialog[open] #agent-revealed-key")`);
      if (trigger === "find") {
        await p.evaluate(`(() => {
          const mac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: mac, ctrlKey: !mac, bubbles: true }));
        })()`);
        expect(await p.until(`document.querySelector(".find-scrim") !== null && document.querySelector("dialog[open] #agent-revealed-key") === null`)).toBe(true);
        expect(await p.evaluate<string>(`window.__wipeTa.value`)).toBe("");
        await p.evaluate(`document.querySelector(".find-scrim").click()`);
        expect(await p.until(`document.querySelector(".find-scrim") === null`)).toBe(true);
      } else {
        await p.evaluate(`window.dispatchEvent(new Event(${JSON.stringify(trigger)}))`);
        expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
        expect(await p.evaluate<string>(`window.__wipeTa.value`)).toBe("");
        if (trigger === "beforeprint") await p.evaluate(`window.dispatchEvent(new Event("afterprint"))`);
      }
    }

    // 4. Narrowing saves with NO proof; widening requires A27 proof.
    await p.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Edit…").click()`);
    expect(await p.until(`document.querySelector("dialog[open] #agent-edit-name") !== null`)).toBe(true);
    // Select "Read only" (narrowing) -> NO ProofFields rendered!
    await p.evaluate(`document.querySelector('dialog[open] input[name="agent-perms-preset"][value="read"], dialog[open] #agent-perms-preset').click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") === null`)).toBe(true);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector(".agent-page").textContent`)).not.toContain("Change items");

    // Re-open Edit and widen back to "Read and change" -> ProofFields rendered!
    await p.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Edit…").click()`);
    expect(await p.until(`document.querySelector("dialog[open] #agent-edit-name") !== null`)).toBe(true);
    await p.evaluate(`document.querySelectorAll('dialog[open] input[name="agent-perms-preset"]')[1].click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    // 5. Stop agent sheet: focus=cancel, Enter closes WITHOUT stopping; explicit Stop stops it and focuses Start again; Start again works with proof.
    await p.evaluate(`[...document.querySelectorAll(".agent-page .ld-actions button")].find(b => b.textContent.includes("Stop")).click()`);
    expect(await p.until(`document.querySelector("dialog[open] .sheet-cancel") !== null`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "Cancel"`);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector(".agent-pill").textContent.trim()`)).toBe("Active");

    // Explicit Stop -> Stopped, focus moves to Start again (never body).
    await p.evaluate(`[...document.querySelectorAll(".agent-page .ld-actions button")].find(b => b.textContent.includes("Stop")).click()`);
    expect(await p.until(`document.querySelector('dialog[open] button.danger') !== null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector('dialog[open] button[type="submit"]') === null`)).toBe(true);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector(".agent-pill")?.textContent?.trim() === "Stopped"`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "Start again"`, { label: "Stop focuses Start again" });

    // Start again with proof -> Active again!
    await p.evaluate(`[...document.querySelectorAll(".agent-page .ld-actions button")].find(b => b.textContent.trim() === "Start again").click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector(".agent-pill")?.textContent?.trim() === "Active"`)).toBe(true);

    // 6. 7-day expiring agent row on /you/agents shows "Stops working …" + sibling Extend button (44 px touch / 36 px fine pointer, zero nested buttons).
    const soonUntil = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const soonPatch = await apiReq("PATCH", `/api/v1/me/agents/${agentId}`, {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: { until: soonUntil },
    });
    expect(soonPatch.status).toBe(200);
    await p.go(`${origin}/you/agents`);
    expect(await p.until(`document.querySelector('.you-agent-extend button')?.textContent?.trim() === "Extend"`)).toBe(true);
    expect(await untilLaidOut(p, ".you-agent-extend button")).toBe(true);
    const expiringCheck = await p.evaluate<{ text: string; nested: boolean; btnH: number }>(`(() => {
      const row = document.querySelector(".you-agent-item");
      const btn = row.querySelector(".you-agent-extend button");
      return {
        text: row.textContent ?? "",
        nested: row.querySelector("button button") !== null,
        btnH: btn.getBoundingClientRect().height,
      };
    })()`);
    expect(expiringCheck.text).toContain("Stops working");
    expect(expiringCheck.nested).toBe(false);
    // Fine-pointer desktop buttons are 36 px (--btn-height: 2.25rem; coarse touch stays 44 px, UX3).
    expect(expiringCheck.btnH).toBeGreaterThanOrEqual(35.5);

    // Click sibling Extend -> submits with proof and removes Extend button!
    await p.evaluate(`document.querySelector(".you-agent-extend button").click()`);
    expect(await p.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
    await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector(".you-agent-extend button") === null`)).toBe(true);
  }, 60_000);

  test("Activity › Agents: segment visibility, approximate reads, diff + Put back (200 & 409), W3 & admin redaction, live removal step-up", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");

    // 1. Bob (non-admin with 0 agents): no Agents segment and `/activity/agents` & `/activity/agents/x` silently redirect to `/activity` with zero LINK_GONE banner.
    await browserSignIn(p, BOB);
    await p.go(`${origin}/activity/agents/nonexistent-id`);
    expect(await p.until(`location.pathname === "/activity"`)).toBe(true);
    expect(await p.evaluate<boolean>(`!document.querySelector("#activity-tab-agents") && document.querySelector(".banner") === null`)).toBe(true);
    await p.go(`${origin}/activity/agents`);
    expect(await p.until(`location.pathname === "/activity"`)).toBe(true);
    expect(await p.evaluate<boolean>(`!document.querySelector("#activity-tab-agents")`)).toBe(true);

    // 2. Seed an atom in Alice's directory and a fresh active agent + key for Alice.
    const noteRes = await apiReq("POST", "/api/v1/atoms", {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: { parent_id: aliceDir, doc: { name: "Budget", type: "atom", summary: "Original summary" } },
    });
    expect(noteRes.status).toBe(201);
    const noteId = String(noteRes.data.id);

    const agRes = await apiReq("POST", "/api/v1/me/agents", {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: {
        name: "Activity Helper",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
        atoms: [aliceDir],
        until: new Date(Date.now() + 30 * 86400_000).toISOString(),
        key_name: "Runner",
        current: ALICE.password,
      },
    });
    expect(agRes.status).toBe(201);
    const helperId = String(agRes.data.id);
    const helperToken = String((agRes.data.key as { token: string }).token);

    // Agent performs reads, updates Budget, and triggers a held delete that Alice refuses.
    expect((await apiReq("GET", `/api/v1/atoms/${noteId}`, { bearer: helperToken })).status).toBe(200);
    expect((await apiReq("GET", `/api/v1/atoms/${noteId}`, { bearer: helperToken })).status).toBe(200);
    const patchNote = await apiReq("PATCH", `/api/v1/atoms/${noteId}`, {
      bearer: helperToken,
      body: { doc: { name: "Budget", type: "atom", summary: "Agent edited summary" } },
    });
    expect(patchNote.status).toBe(200);
    const delHeld = await apiReq("DELETE", `/api/v1/atoms/${noteId}?reason=SECRET_REASON_SHOULD_NOT_LEAK_TO_ADMIN`, {
      bearer: helperToken,
    });
    expect(delHeld.status).toBe(202);
    const heldId = String((delHeld.data.held_call as { id: string }).id);
    expect(
      (await apiReq("POST", `/api/v1/held-calls/${heldId}/answer`, { cookie: aliceCookie, guard: aliceGuard, body: { answer: "refuse" } })).status,
    ).toBe(200);

    // 3. Alice sees `Runs · Triggers · Agents` (NO Processes) in Activity and inspects Activity Helper.
    await browserSignIn(p, ALICE);
    await p.go(`${origin}/activity`);
    expect(await p.until(`document.querySelectorAll('[role="tab"]').length === 3`)).toBe(true);
    const aliceTabs = await p.evaluate<string[]>(`[...document.querySelectorAll('[role="tab"]')].map(t => t.textContent.trim())`);
    expect(aliceTabs).toEqual(["Runs", "Triggers", "Agents"]);

    await p.evaluate(`document.querySelector("#activity-tab-agents").click()`);
    expect(await clickWhen(p, `location.pathname === "/activity/agents" ? document.querySelector('[data-live-id="agent:${helperId}"]') : null`)).toBe(true);
    expect(await p.until(`location.pathname === "/activity/agents/${helperId}" && document.querySelector(".agent-reads-line") !== null`)).toBe(true);

    const detailText = await p.evaluate<string>(`document.querySelector(".activity-detail").textContent`);
    // The head says it, with what it says of the agent's use.
    expect(await p.evaluate<string>(`document.querySelector(".ld-detail-head .agent-reads-line")?.textContent ?? ""`)).toBe("About 2 reads in the last 30 days");
    expect(detailText).toContain("Original summary");
    expect(detailText).toContain("Agent edited summary");
    expect(detailText).toContain("You didn’t allow it");
    expect(detailText).not.toMatch(/\b(held call|hold rule|token|allowing)\b/i);

    // Click Put back -> restores "Original summary" in the store!
    await p.evaluate(`[...document.querySelectorAll(".agent-change-item button")].find(b => b.textContent.trim() === "Put back").click()`);
    expect(await p.until(`document.querySelector(".activity-detail .banner.info")?.textContent?.includes("Put back.") ?? false`)).toBe(true);
    const restored = await apiReq("GET", `/api/v1/atoms/${noteId}`, { cookie: aliceCookie });
    expect((restored.data.doc as { summary: string }).summary).toBe("Original summary");

    // 409 atom.changed calm banner: agent edits again, Alice opens detail (sees Put back), Alice edits atom externally, then clicks Put back!
    expect(
      (await apiReq("PATCH", `/api/v1/atoms/${noteId}`, { bearer: helperToken, body: { doc: { name: "Budget", type: "atom", summary: "Second agent edit" } } })).status,
    ).toBe(200);
    await p.go(`${origin}/activity/agents/${helperId}`);
    expect(await p.until(`[...document.querySelectorAll(".agent-change-item button")].some(b => b.textContent.trim() === "Put back")`)).toBe(true);
    expect(
      (await apiReq("PATCH", `/api/v1/atoms/${noteId}`, { cookie: aliceCookie, guard: aliceGuard, body: { doc: { name: "Budget", type: "atom", summary: "Alice manual edit" } } })).status,
    ).toBe(200);
    await p.evaluate(`[...document.querySelectorAll(".agent-change-item button")].find(b => b.textContent.trim() === "Put back").click()`);
    expect(await p.until(`document.querySelector(".activity-detail .banner.info")?.textContent?.includes(${JSON.stringify(AGENT_WORDS.putBackChanged)}) ?? false`)).toBe(true);

    // The list names the agent before its detail has come: what the detail holds is waited for, not its title.
    // 4. Admin viewing Alice's agent: sees owner attribution, ZERO reason/put-back, can Stop, and live removal steps up cleanly!
    await browserSignIn(p, ADMIN);
    await p.go(`${origin}/activity/agents/${helperId}`);
    expect(
      await p.until(
        `(document.querySelector(".ld-detail-title")?.textContent?.includes("Activity Helper") ?? false) && document.querySelectorAll('[role="tab"]').length === 4 && (document.querySelector(".activity-detail")?.textContent?.includes("Not allowed") ?? false)`,
      ),
    ).toBe(true);
    const adminView = await p.evaluate<{ text: string; hasPutBack: boolean; tabs: string[] }>(`({
      text: document.querySelector(".ld-detail-inner").textContent,
      hasPutBack: [...document.querySelectorAll(".activity-detail button")].some(b => b.textContent.trim() === "Put back"),
      tabs: [...document.querySelectorAll('[role="tab"]')].map(t => t.textContent.trim()),
    })`);
    expect(adminView.tabs).toEqual(["Runs", "Triggers", "Agents", "Processes"]);
    expect(adminView.text).toContain("alice@atom.test");
    expect(adminView.text).toContain("Not allowed");
    expect(adminView.text).not.toContain("SECRET_REASON_SHOULD_NOT_LEAK_TO_ADMIN");
    expect(adminView.hasPutBack).toBe(false);

    // Verify 4-tab admin SegmentedControl renders all 4 labels without truncation at 390, 820, and 1280!
    await p.go(`${origin}/activity/agents`);
    expect(await p.until(`document.querySelectorAll('[role="tab"]').length === 4`)).toBe(true);
    for (const [w, h, mobile] of [[390, 844, true], [820, 1180, false], [1280, 800, false]] as const) {
      await resize(p, w, h, mobile, "light");
      expect(await untilLaidOut(p, '[role="tab"]', { frames: 2 })).toBe(true);
      const clipped = await p.evaluate<string[]>(`[...document.querySelectorAll('[role="tab"]')].filter(t => t.scrollWidth > t.clientWidth + 1).map(t => t.textContent.trim())`);
      expect([w, clipped]).toEqual([w, []]);
    }
    await p.go(`${origin}/activity/agents/${helperId}`);
    // The head stands before the answer: what the detail holds is waited for.
    expect(await p.until(`document.querySelector(".ld-detail-title")?.textContent?.includes("Activity Helper") === true && document.querySelector("#activity-agent-requests") !== null`)).toBe(true);

    // Admin stops Alice's agent via plain Stop button in .ld-actions -> confirmation sheet -> focus moves to title.
    // Also verify Activity › an agent uses the unified .ld-detail-title-row head (icon + title + badge) and actions before first section.
    const adminStopCheck = await p.evaluate<{
      isPlain: boolean;
      hasOldClass: boolean;
      hasUnifiedHead: boolean;
      actionsBeforeSection: boolean;
    }>(`(() => {
      const detail = document.querySelector(".activity-detail");
      const titleRow = detail?.querySelector(".ld-detail-head .ld-detail-title-row");
      const actions = detail?.querySelector(":scope > .ld-actions");
      const firstSection = detail?.querySelector(":scope > section");
      const btn = [...detail.querySelectorAll(":scope > .ld-actions button")].find(b => b.textContent.includes("Stop"));
      return {
        isPlain: Boolean(btn?.classList.contains("button") && btn?.classList.contains("plain")),
        hasOldClass: document.querySelector(".agent-actions-row") !== null,
        hasUnifiedHead: Boolean(titleRow?.querySelector("svg") && titleRow?.querySelector(".ld-detail-title") && titleRow?.querySelector(".agent-pill")),
        actionsBeforeSection: Boolean(actions && firstSection && (actions.compareDocumentPosition(firstSection) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
      };
    })()`);
    expect(adminStopCheck).toEqual({ isPlain: true, hasOldClass: false, hasUnifiedHead: true, actionsBeforeSection: true });
    expect(await clickWhen(p, `[...document.querySelectorAll(".activity-detail .ld-actions button")].find(b => b.textContent.includes("Stop"))`)).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] .sheet-cancel") !== null`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "Cancel"`);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector(".ld-detail-inner .agent-pill")?.textContent?.trim() === "Stopped"`)).toBe(true);
    await expectFocus(p, `document.activeElement?.matches(".activity-detail-pane .ld-detail-title") === true`, { label: "Activity Stop focuses agent title" });

    // Live removal by Alice while Admin views `/activity/agents/${helperId}` steps up calmly to `/activity/agents`!
    expect(await watchReady(p)).toBe(true);
    expect((await apiReq("DELETE", `/api/v1/me/agents/${helperId}`, { cookie: aliceCookie, guard: aliceGuard })).status).toBe(200);
    expect(await p.until(`location.pathname === "/activity/agents"`)).toBe(true);
  }, 60_000);

  test("Stop all agents (⌘K + You › Agents, Enter guard, no proof) and responsive 3-size light/dark RTL layout", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");

    // Ensure Alice has 2 active agents including one with an RTL Arabic name.
    const rtlRes = await apiReq("POST", "/api/v1/me/agents", {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: {
        name: "وكيل البرمجة",
        permissions: ["atom.get", "atom.list"],
        atoms: [aliceDir],
        until: new Date(Date.now() + 30 * 86400_000).toISOString(),
        key_name: "RTL Key",
        current: ALICE.password,
      },
    });
    expect(rtlRes.status).toBe(201);
    const rtlId = String(rtlRes.data.id);
    const rtlToken = String((rtlRes.data.key as { token: string }).token);

    await browserSignIn(p, ALICE);

    // 1. Open ⌘K, pick "Stop all agents" -> StopAllAgentsSheet opens with focus on Cancel; Enter does NOT stop!
    await p.evaluate(`(() => {
      const mac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: mac, ctrlKey: !mac, bubbles: true }));
    })()`);
    expect(await p.until(`document.querySelector(".find-input") !== null && document.querySelector("#find-group-actions") !== null`)).toBe(true);
    await setInput(p, ".find-input", "Stop all");
    expect(await clickWhen(p, `[...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes("Stop all agents"))`)).toBe(true);

    expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.includes("Stop all 2 agents?") ?? false`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "Cancel"`);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    // Key MUST still work because Enter closed Cancel instead of stopping!
    expect((await apiReq("GET", `/api/v1/atoms/${aliceDir}`, { bearer: rtlToken })).status).toBe(200);

    // 2. Responsive check across 3 viewports × light & dark on /you/agents and /activity/agents/<rtlId> (zero overflow, RTL isolated).
    for (const [url, drawn] of [
      [`${origin}/you/agents`, ".you-agent-item"],
      [`${origin}/you/agents/${rtlId}`, "#agent-keys"],
      [`${origin}/activity/agents/${rtlId}`, "#activity-agent-requests"],
    ] as const) {
      await p.go(url);
      expect(await p.until(`document.body.textContent.includes("وكيل البرمجة") && document.querySelector(${JSON.stringify(drawn)}) !== null`)).toBe(true);
      for (const [w, h, mobile] of [[390, 844, true], [820, 1180, false], [1280, 800, false]] as const) {
        for (const scheme of ["light", "dark"] as const) {
          await resize(p, w, h, mobile, scheme);
          expect(await untilLaidOut(p, ".main", { frames: 2 })).toBe(true);
          const overflow = await p.evaluate<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`);
          expect([url, w, h, scheme, overflow]).toEqual([url, w, h, scheme, false]);
          // UX22: a view has one top bar, also where a detail stands under a bar drawn before its part had loaded.
          expect([url, w, await p.evaluate<number>(`document.querySelectorAll(".main .top-bar").length`)]).toEqual([url, w, 1]);
        }
      }
    }

    // On a phone the bar's way back from an agent goes back a step, so that the phone's own Back does not open the agent again.
    await resize(p, 390, 844, true, "light");
    await p.go(`${origin}/activity/agents`);
    expect(await clickWhen(p, `document.querySelector('[data-live-id="agent:${rtlId}"]')`)).toBe(true);
    expect(await p.until(`location.pathname === "/activity/agents/${rtlId}" && document.querySelector(".ld-detail-title")?.textContent?.includes("وكيل") === true`)).toBe(true);
    const agentStep = await p.evaluate<number>(`history.state?.pos ?? -1`);
    expect(await clickWhen(p, `document.querySelector(".main .top-bar .back")`)).toBe(true);
    expect(await p.until(`location.pathname === "/activity/agents" && document.querySelector('[data-live-id="agent:${rtlId}"]') !== null`)).toBe(true);
    expect(await p.evaluate<number>(`history.state?.pos ?? -1`)).toBe(agentStep - 1);

    // 3. #161, Part 6a: Settings › Advanced › Keys for programs AND You › Agents key row Remove both open RemoveKeySheet with #160 safety.
    await resize(p, 1280, 800, false, "light");
    const progKeyRes = await apiReq("POST", "/api/v1/me/tokens", {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: { name: "CI Deploy", permissions: ["atom.get", "atom.list"], days: 7, current: ALICE.password },
    });
    expect(progKeyRes.status).toBe(201);
    const progToken = String(progKeyRes.data.token);

    // 3a. Settings › Advanced › Keys for programs › Remove opens confirmation sheet; Enter closes without removing; explicit Remove ends key!
    await p.go(`${origin}/settings/advanced`);
    expect(await p.until(`document.querySelector('[aria-labelledby="settings-program-keys"] .ld-card-title')?.textContent?.includes("CI Deploy") ?? false`)).toBe(true);
    await p.evaluate(`document.querySelector('[aria-labelledby="settings-program-keys"] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() === "Remove key “CI Deploy”?"`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .sheet-words")?.textContent?.trim() ?? ""`)).toBe("Programs using it stop working now.");
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "Cancel"`);
    expect(await p.evaluate<boolean>(`document.querySelector('dialog[open] button[type="submit"]') === null`)).toBe(true);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    expect((await apiReq("GET", `/api/v1/atoms/${aliceDir}`, { bearer: progToken })).status).toBe(200);

    await p.evaluate(`document.querySelector('[aria-labelledby="settings-program-keys"] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open] button.danger") !== null`)).toBe(true);
    // Network failure keeps RemoveKeySheet open with an inline failure banner; retrying then succeeds!
    await p.evaluate(`(() => {
      const orig = window.fetch;
      let failOnce = true;
      window.fetch = (input, init) => {
        const u = typeof input === "string" ? input : input.url;
        if (failOnce && init?.method === "DELETE" && u.includes("/api/v1/me/tokens/")) {
          failOnce = false;
          return Promise.reject(new TypeError("offline"));
        }
        return orig(input, init);
      };
    })()`);
    await p.evaluate(`document.querySelector("dialog[open] button.danger").click()`);
    expect(await p.until(`document.querySelector("dialog[open] .banner.failure") !== null`)).toBe(true);
    expect((await apiReq("GET", `/api/v1/atoms/${aliceDir}`, { bearer: progToken })).status).toBe(200);
    await p.evaluate(`document.querySelector("dialog[open] button.danger").click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector('ul[aria-labelledby="settings-program-keys"]') === null`)).toBe(true);
    expect((await apiReq("GET", `/api/v1/atoms/${aliceDir}`, { bearer: progToken })).status).toBe(401);

    // 3b. You › Agents › Agent detail › Keys › Remove uses the exact same confirmation sheet!
    await p.go(`${origin}/you/agents/${rtlId}`);
    expect(await p.until(`document.querySelector('[aria-labelledby="agent-keys"] .ld-card-title')?.textContent?.includes("RTL Key") ?? false`)).toBe(true);
    await p.evaluate(`document.querySelector('[aria-labelledby="agent-keys"] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() === "Remove key “RTL Key”?"`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector("dialog[open] .sheet-words")?.textContent?.trim() ?? ""`)).toBe("Programs using it stop working now.");
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "Cancel"`);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    expect((await apiReq("GET", `/api/v1/atoms/${aliceDir}`, { bearer: rtlToken })).status).toBe(200);

    await p.evaluate(`document.querySelector('[aria-labelledby="agent-keys"] button.danger').click()`);
    expect(await clickWhen(p, `document.querySelector("dialog[open] button.danger")`)).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector('ul[aria-labelledby="agent-keys"]') === null`)).toBe(true);
    expect((await apiReq("GET", `/api/v1/atoms/${aliceDir}`, { bearer: rtlToken })).status).toBe(401);

    // Mint a fresh key on the agent so step 4 still verifies Stop all revokes active agent keys too.
    const freshKeyRes = await apiReq("POST", `/api/v1/me/agents/${rtlId}/keys`, {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: { name: "StopAll Key", current: ALICE.password },
    });
    expect(freshKeyRes.status).toBe(201);
    const freshRtlToken = String(freshKeyRes.data.token);

    // 4. Stop all agents from You › Agents actions (no proof) -> stops both agents and revokes keys immediately!
    await p.go(`${origin}/you/agents`);
    expect(await clickWhen(p, `[...document.querySelectorAll('[data-ld-detail="agents"] .ld-actions button')].find(b => b.textContent.trim() === ${JSON.stringify(AGENT_WORDS.stopAllButton)})`)).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.includes("Stop all 2 agents?") ?? false`)).toBe(true);
    await p.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && ![...document.querySelectorAll('[data-ld-detail="agents"] .ld-actions button')].some(b => b.textContent.trim() === ${JSON.stringify(AGENT_WORDS.stopAllButton)})`)).toBe(true);
    // Key now fails with 401 token.ended!
    const afterStop = await apiReq("GET", `/api/v1/atoms/${aliceDir}`, { bearer: freshRtlToken });
    expect(afterStop.status).toBe(401);
    expect(afterStop.data.error).toBe("token.ended");
  }, 60_000);

  test("Stop all agents with one active agent asks to stop this agent with button Stop", async () => {
    const p = page!;
    const soloRes = await apiReq("POST", "/api/v1/me/agents", {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: {
        name: "Solo Agent",
        permissions: ["atom.get", "atom.list"],
        atoms: [aliceDir],
        until: new Date(Date.now() + 30 * 86400_000).toISOString(),
        key_name: "k",
        current: ALICE.password,
      },
    });
    expect(soloRes.status).toBe(201);
    try {
      await browserSignIn(p, ALICE);
      await resize(p, 1280, 800, false, "light");
      await p.go(`${origin}/you/agents`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-ld-detail="agents"] .ld-actions button')].find(b => b.textContent.trim() === ${JSON.stringify(AGENT_WORDS.stopAllButton)})`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] .sheet-title") !== null`)).toBe(true);
      const sheet = await p.evaluate<{ title: string; primary: string; body: string }>(`({
        title: document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() ?? "",
        primary: document.querySelector("dialog[open] button.danger")?.textContent?.trim() ?? "",
        body: document.querySelector("dialog[open] .sheet-words")?.textContent?.trim() ?? "",
      })`);
      expect(sheet.title).toBe("Stop this agent?");
      expect(sheet.primary).toBe("Stop");
      expect(sheet.body).not.toContain("these agents");
    } finally {
      await apiReq("DELETE", `/api/v1/me/agents/${soloRes.data.id}`, { cookie: aliceCookie, guard: aliceGuard });
    }
  }, 60_000);

  test("UX22 AG4: You › agent stays inside ListDetail at 1440/820, uses Who works for you Back on phone, and wipes revealed key on section switch", async () => {
    const p = page!;
    const agRes = await apiReq("POST", "/api/v1/me/agents", {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: {
        name: "Detail Layout Agent",
        permissions: ["atom.get", "atom.list"],
        atoms: [aliceDir],
        until: new Date(Date.now() + 30 * 86400_000).toISOString(),
        key_name: "k",
        current: ALICE.password,
      },
    });
    expect(agRes.status).toBe(201);
    const agId = String(agRes.data.id);
    const ag2Res = await apiReq("POST", "/api/v1/me/agents", {
      cookie: aliceCookie,
      guard: aliceGuard,
      body: {
        name: "Sibling Layout Agent",
        permissions: ["atom.get", "atom.list"],
        atoms: [aliceDir],
        until: new Date(Date.now() + 30 * 86400_000).toISOString(),
        key_name: "k2",
        current: ALICE.password,
      },
    });
    expect(ag2Res.status).toBe(201);
    const ag2Id = String(ag2Res.data.id);
    try {
      await browserSignIn(p, ALICE);
      // Compare exact detail title left edge across /you/account and /you/agents/<id> at 1440 and 820.
      for (const w of [1440, 820]) {
        await resize(p, w, 900, false, "light");
        await p.go(`${origin}/you/account`);
        expect(await p.until(`document.querySelector(".ld-list-pane") !== null && document.querySelector(".ld-detail-title") !== null`)).toBe(true);
        const refRect = await p.evaluate<{ left: number; top: number }>(`(() => {
          const r = document.querySelector(".ld-detail-title").getBoundingClientRect();
          return { left: r.left, top: r.top };
        })()`);

        await p.go(`${origin}/you/agents/${agId}`);
        expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
        const agInfo = await p.evaluate<{ hasList: boolean; current: string; titleLeft: number; titleTop: number; backTop: number; backBottom: number; hasSignOut: boolean }>(`(() => {
          const list = document.querySelector(".ld-list-pane");
          const cur = list?.querySelector('[aria-current="page"]')?.textContent ?? "";
          const title = document.querySelector(".agent-page .ld-detail-title");
          const back = document.querySelector(".agent-page .back");
          const r = title?.getBoundingClientRect() ?? { left: -999, top: -999 };
          const br = back?.getBoundingClientRect() ?? { top: -999, bottom: -999 };
          return {
            hasList: Boolean(list),
            current: cur,
            titleLeft: r.left,
            titleTop: r.top,
            backTop: br.top,
            backBottom: br.bottom,
            hasSignOut: Boolean(list?.textContent?.includes("Sign out")),
          };
        })()`);
        expect([w, agInfo.hasList, agInfo.hasSignOut, agInfo.current.includes("Who works for you")]).toEqual([w, true, true, true]);
        expect(Math.abs(agInfo.titleLeft - refRect.left)).toBeLessThanOrEqual(32);
        expect(Math.abs(agInfo.backTop - refRect.top)).toBeLessThanOrEqual(4);
        expect(agInfo.titleTop).toBeGreaterThan(agInfo.backBottom);

        // Clicking "Who works for you" in the left list returns to /you/agents.
        expect(await clickWhen(p, `document.querySelector('.ld-list-pane [data-entry-id="agents"]')`)).toBe(true);
        expect(await p.until(`location.pathname === "/you/agents" && document.querySelector(".agent-page") === null`)).toBe(true);
      }

      // Wide screen: fresh load puts focus on "Who works for you" (no blue ring on title); pressing an agent row focuses title.
      await resize(p, 1440, 900, false, "light");
      await p.go(`${origin}/you/agents/${agId}`);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("data-entry-id") === "agents"`, { label: "Wide fresh load focuses Who works for you" });
      expect(await p.evaluate<string>(`document.querySelector(".agent-page .back")?.textContent?.trim() ?? ""`)).toBe("Who works for you");
      expect(await clickWhen(p, `document.querySelector(".agent-page .back")`)).toBe(true);
      expect(await p.until(`location.pathname === "/you/agents" && document.querySelector(".agent-page") === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.closest('[data-agent-id="${agId}"]') !== null`);

      // Clicking the agent row focuses its title once loaded.
      expect(await clickWhen(p, `document.querySelector('[data-agent-id="${agId}"] .ld-link-row')`)).toBe(true);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.matches(".agent-page .ld-detail-title") === true`, { label: "Pressing agent row focuses title" });
      await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      expect(await p.until(`location.pathname === "/you/agents" && document.querySelector(".agent-page") === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.closest('[data-agent-id="${agId}"]') !== null`);

      await p.go(`${origin}/you/agents/${agId}`);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      await p.evaluate(`document.querySelector('.ld-list-pane [data-entry-id="agents"]').focus()`);
      await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      expect(await p.until(`location.pathname === "/you/agents" && document.querySelector(".agent-page") === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.closest('[data-agent-id="${agId}"]') !== null`);

      // Width crossing (1280 -> 390 -> 1280) keeps half-typed New key sheet & revealed key with zero extra GET.
      await resize(p, 1280, 900, false, "light");
      await p.go(`${origin}/you/agents/${agId}`);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      const agGetsBefore = await p.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/api/v1/me/agents/${agId}")).length`);
      expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === ${JSON.stringify(AGENT_WORDS.newKeyButton)})`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] #agent-new-key-name") !== null`)).toBe(true);
      await setInput(p, "dialog[open] #agent-new-key-name", "CrossWidthKey");
      await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
      await resize(p, 390, 844, true, "light");
      expect(await p.evaluate<{ name: string; pwLen: number; inDialog: boolean }>(`({
        name: document.querySelector("dialog[open] #agent-new-key-name")?.value ?? "",
        pwLen: (document.querySelector("dialog[open] #vault-proof-password")?.value ?? "").length,
        inDialog: Boolean(document.querySelector("dialog[open]")?.contains(document.activeElement)),
      })`)).toEqual({ name: "CrossWidthKey", pwLen: ALICE.password.length, inDialog: true });
      await resize(p, 1280, 900, false, "light");
      const agGetsAfter = await p.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/api/v1/me/agents/${agId}")).length`);
      expect(agGetsAfter).toBe(agGetsBefore);
      await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector("dialog[open] #agent-revealed-key") !== null`)).toBe(true);
      const crossToken = await p.evaluate<string>(`document.querySelector("dialog[open] #agent-revealed-key").value`);
      expect(crossToken.length).toBeGreaterThan(10);
      await resize(p, 390, 844, true, "light");
      expect(await p.evaluate<{ token: string; inDialog: boolean }>(`({
        token: document.querySelector("dialog[open] #agent-revealed-key")?.value ?? "",
        inDialog: Boolean(document.querySelector("dialog[open]")?.contains(document.activeElement)),
      })`)).toEqual({ token: crossToken, inDialog: true });
      await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel")?.click()`);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

      // Failed /me/agents list (503) still renders /you/agents/<id> and Stop button.
      await resize(p, 1280, 900, false, "light");
      const { identifier: failListScript } = await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const orig = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if ((init?.method ?? "GET").toUpperCase() === "GET" && new URL(url, location.origin).pathname === "/api/v1/me/agents") {
              return new Response(JSON.stringify({ error: "store.busy" }), { status: 503, headers: { "content-type": "application/json" } });
            }
            return orig(input, init);
          };
        })()`,
      });
      try {
        await p.go(`${origin}/you/agents/${agId}`);
        expect(await p.until(`document.querySelector(".agent-page .ld-detail-title")?.textContent?.includes("Detail Layout Agent") === true`)).toBe(true);
        expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".agent-page .ld-actions button")].some(b => b.textContent?.includes("Stop "))`)).toBe(true);
      } finally {
        await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: failListScript });
      }

      // Create-agent key reveal via YouPlaces wipes synchronously when switching section.
      await p.go(`${origin}/you/agents`);
      expect(await p.until(`document.querySelector(".you-agent-item") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Connect an agent")`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] #agent-create-name") !== null`)).toBe(true);
      await setInput(p, "dialog[open] #agent-create-name", "CreateWipeAgent");
      await setInput(p, "dialog[open] #agent-create-key-name", "CreateWipeKey");
      await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
      await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector("dialog[open] #agent-revealed-key") !== null`)).toBe(true);
      const createToken = await p.evaluate<string>(`document.querySelector("dialog[open] #agent-revealed-key").value`);
      await p.evaluate(`window.__createWipeTa = document.querySelector("dialog[open] #agent-revealed-key")`);
      await p.evaluate(`history.pushState({ pos: (history.state?.pos ?? 0) + 1 }, "", "/you/account"); dispatchEvent(new PopStateEvent("popstate", { state: history.state }));`);
      expect(await p.until(`location.pathname === "/you/account" && document.querySelector("#agent-revealed-key") === null`)).toBe(true);
      expect(await p.evaluate<string>(`window.__createWipeTa.value`)).toBe("");
      expect(await p.evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(createToken)})`)).toBe(false);

      // Expiring agent Extend sheet closes on Back/Forward section change.
      const soonRes = await apiReq("POST", "/api/v1/me/agents", {
        cookie: aliceCookie,
        guard: aliceGuard,
        body: {
          name: "Expiring Layout Agent",
          permissions: ["atom.get"],
          atoms: [aliceDir],
          until: new Date(Date.now() + 3 * 86400_000).toISOString(),
          key_name: "k",
          current: ALICE.password,
        },
      });
      expect(soonRes.status).toBe(201);
      const soonId = String(soonRes.data.id);
      try {
        await p.go(`${origin}/you/agents`);
        expect(await clickWhen(p, `document.querySelector('[data-agent-id="${soonId}"] .you-agent-extend button')`)).toBe(true);
        expect(await p.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
        await p.evaluate(`history.pushState({ pos: (history.state?.pos ?? 0) + 1 }, "", "/you/account"); dispatchEvent(new PopStateEvent("popstate", { state: history.state }));`);
        expect(await p.until(`location.pathname === "/you/account" && document.querySelector("dialog[open]") === null`)).toBe(true);
      } finally {
        await apiReq("DELETE", `/api/v1/me/agents/${soonId}`, { cookie: aliceCookie, guard: aliceGuard });
      }

      // One-time key wipe when switching to another agent beside it.
      await resize(p, 1440, 900, false, "light");
      await p.go(`${origin}/you/agents/${agId}`);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === ${JSON.stringify(AGENT_WORDS.newKeyButton)})`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] #agent-new-key-name") !== null`)).toBe(true);
      await setInput(p, "dialog[open] #agent-new-key-name", "SiblingWipeKey");
      await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
      await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector("dialog[open] #agent-revealed-key") !== null`)).toBe(true);
      const siblingToken = await p.evaluate<string>(`document.querySelector("dialog[open] #agent-revealed-key").value`);
      expect(siblingToken.length).toBeGreaterThan(10);
      await p.evaluate(`window.__siblingWipeTa = document.querySelector("dialog[open] #agent-revealed-key")`);
      await p.evaluate(`history.pushState({ pos: (history.state?.pos ?? 0) + 1 }, "", "/you/agents/${ag2Id}"); dispatchEvent(new PopStateEvent("popstate", { state: history.state }));`);
      expect(await p.until(`location.pathname === "/you/agents/${ag2Id}" && document.querySelector("#agent-revealed-key") === null && document.querySelector(".agent-page .ld-detail-title")?.textContent?.includes("Sibling Layout Agent")`)).toBe(true);
      expect(await p.evaluate<string>(`window.__siblingWipeTa.value`)).toBe("");
      expect(await p.evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(siblingToken)})`)).toBe(false);

      // One-time key wipe when switching to another section in You's list.
      await resize(p, 1440, 900, false, "light");
      await p.go(`${origin}/you/agents/${agId}`);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === ${JSON.stringify(AGENT_WORDS.newKeyButton)})`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog[open] #agent-new-key-name") !== null`)).toBe(true);
      await setInput(p, "dialog[open] #agent-new-key-name", "SwitchWipeKey");
      await setInput(p, "dialog[open] #vault-proof-password", ALICE.password);
      await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector("dialog[open] #agent-revealed-key") !== null`)).toBe(true);
      const token = await p.evaluate<string>(`document.querySelector("dialog[open] #agent-revealed-key").value`);
      expect(token.length).toBeGreaterThan(10);
      await p.evaluate(`window.__switchWipeTa = document.querySelector("dialog[open] #agent-revealed-key")`);
      // Simulate switching section directly via popstate while the key is revealed.
      await p.evaluate(`history.pushState({ pos: (history.state?.pos ?? 0) + 1 }, "", "/you/account"); dispatchEvent(new PopStateEvent("popstate", { state: history.state }));`);
      expect(await p.until(`location.pathname === "/you/account" && document.querySelector("#agent-revealed-key") === null`)).toBe(true);
      expect(await p.evaluate<string>(`window.__switchWipeTa.value`)).toBe("");
      expect(await p.evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(token)})`)).toBe(false);

      // Phone: fresh load leaves focus off title; Back says "Who works for you", and steps back to /you/agents.
      await resize(p, 390, 844, true, "light");
      await p.go(`${origin}/you/agents/${agId}`);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.activeElement === document.body`)).toBe(true);
      const backLabel = await p.evaluate<string>(`document.querySelector(".top-bar .back-label")?.textContent?.trim() ?? ""`);
      expect(backLabel).toBe("Who works for you");
      expect(await clickWhen(p, `document.querySelector(".top-bar .back")`)).toBe(true);
      expect(await p.until(`location.pathname === "/you/agents" && document.querySelector(".agent-page") === null`)).toBe(true);

      // Phone: entering agent via row click, stepping Back, then browser Forward focuses h1.ld-detail-title (never body).
      expect(await clickWhen(p, `document.querySelector('[data-agent-id="${agId}"] .ld-link-row')`)).toBe(true);
      expect(await p.until(`location.pathname === "/you/agents/${agId}" && document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.matches("h1.ld-detail-title") === true`, { label: "Phone row press focuses agent h1" });
      await p.evaluate(`history.back()`);
      expect(await p.until(`location.pathname === "/you/agents" && document.querySelector(".agent-page") === null`)).toBe(true);
      await p.evaluate(`history.forward()`);
      expect(await p.until(`location.pathname === "/you/agents/${agId}" && document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.matches("h1.ld-detail-title") === true`, { label: "Phone Forward focuses agent h1" });

      // "Manage in You" from Activity › an agent focuses agent title at both 1440 and 390.
      for (const [w, h, mobile] of [[1440, 900, false], [390, 844, true]] as const) {
        await resize(p, w, h, mobile, "light");
        await p.go(`${origin}/activity/agents/${agId}`);
        expect(await p.until(`document.querySelector(".activity-detail .ld-actions button") !== null`)).toBe(true);
        expect(await clickWhen(p, `[...document.querySelectorAll(".activity-detail .ld-actions button")].find(b => b.textContent?.trim() === ${JSON.stringify(AGENT_WORDS.manageInYou)})`)).toBe(true);
        expect(await p.until(`location.pathname === "/you/agents/${agId}" && document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
        await expectFocus(p, `document.activeElement?.matches(".agent-page .ld-detail-title") === true`, { label: `Manage in You focuses agent title at ${w}` });
      }

      // Tablet (768x1024): Back to list focuses the agent row both after a fresh load and after pressing a row; deleted row falls back to list entry.
      await resize(p, 768, 1024, false, "light");
      await p.go(`${origin}/you/agents/${agId}`);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector(".agent-page .back")`)).toBe(true);
      expect(await p.until(`location.pathname === "/you/agents" && document.querySelector(".agent-page") === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.closest('[data-agent-id="${agId}"]') !== null`, { label: "Tablet fresh-load Back focuses agent row" });

      expect(await clickWhen(p, `document.querySelector('[data-agent-id="${ag2Id}"] .ld-link-row')`)).toBe(true);
      expect(await p.until(`location.pathname === "/you/agents/${ag2Id}" && document.querySelector(".agent-page .ld-detail-title") !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector(".agent-page .back")`)).toBe(true);
      expect(await p.until(`location.pathname === "/you/agents" && document.querySelector(".agent-page") === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.closest('[data-agent-id="${ag2Id}"]') !== null`, { label: "Tablet row-press Back focuses agent row" });

      const goneRes = await apiReq("POST", "/api/v1/me/agents", {
        cookie: aliceCookie,
        guard: aliceGuard,
        body: {
          name: "Gone Focus Agent",
          permissions: ["atom.get"],
          atoms: [aliceDir],
          until: new Date(Date.now() + 30 * 86400_000).toISOString(),
          key_name: "k",
          current: ALICE.password,
        },
      });
      expect(goneRes.status).toBe(201);
      const goneId = String(goneRes.data.id);
      await p.go(`${origin}/you/agents/${goneId}`);
      expect(await p.until(`document.querySelector(".agent-page .ld-detail-title")?.textContent?.includes("Gone Focus Agent") === true`)).toBe(true);
      // The page hears that the agent is gone before the answer to its own Remove: it is not news to the person who removed it.
      expect(await watchReady(p)).toBe(true);
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        const letGo = Promise.withResolvers();
        window.__letRemoveGo = () => letGo.resolve();
        window.__goneRead = false;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const res = await orig(input, init);
          if (new URL(url, location.origin).pathname === "/api/v1/me/agents/${goneId}") {
            if ((init?.method ?? "GET").toUpperCase() === "DELETE") await letGo.promise;
            else if (res.status === 404) window.__goneRead = true;
          }
          return res;
        };
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll(".agent-page > .ld-actions button")].find(b => b.textContent?.includes("Remove "))`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('dialog[open] button.danger')`)).toBe(true);
      expect(await p.until(`window.__goneRead === true`)).toBe(true);
      await p.evaluate(`window.__letRemoveGo()`);
      expect(await p.until(`location.pathname === "/you/agents" && document.querySelector('[data-agent-id="${goneId}"]') === null && document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.body.innerText.includes("That agent is no longer here.")`)).toBe(false);
      await expectFocus(p, `document.activeElement?.getAttribute("data-entry-id") === "agents"`, { label: "Removed agent falls back to Who works for you entry" });
      // Switching away and back does not replay the cleared row wish.
      expect(await clickWhen(p, `document.querySelector('.ld-list-pane [data-entry-id="account"]')`)).toBe(true);
      expect(await p.until(`location.pathname === "/you/account"`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.ld-list-pane [data-entry-id="agents"]')`)).toBe(true);
      expect(await p.until(`location.pathname === "/you/agents"`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("data-entry-id") === "agents"`, { label: "Cleared wish does not replay on return" });
    } finally {
      await apiReq("DELETE", `/api/v1/me/agents/${ag2Id}`, { cookie: aliceCookie, guard: aliceGuard });
      await apiReq("DELETE", `/api/v1/me/agents/${agId}`, { cookie: aliceCookie, guard: aliceGuard });
    }
  }, 60_000);

  test("AG15: Waiting contextual notification prompt and You › Notifications toggle on local Mac profile", async () => {
    const p = page!;
    const tmpDir = mkdtempSync(join(tmpdir(), "avioos-shell-notif-"));
    const profileDir = join(tmpDir, "maclocal");
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const settingsPath = join(profileDir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        store: join(profileDir, "store.sqlite"),
        files: join(profileDir, "files"),
        key_file: join(profileDir, "store.key"),
        port: 0,
        profile_name: "maclocal",
        updates: false,
      }),
      { mode: 0o600 },
    );

    const helperCalls: HelperRequest[] = [];
    let perm: NotificationPermission = "not_asked";
    let denyNextRequest = false;
    let failNextRequest = false;
    const macAtom = await start(testSettings({ AVIOOS_SETTINGS: settingsPath }), log, {
      notifications: {
        platform: "darwin",
        runner: async req => {
          helperCalls.push(req);
          if (req.op === "status") return { ok: true, status: perm, outcome: "ok" };
          if (req.op === "request") {
            if (failNextRequest) {
              failNextRequest = false;
              return { ok: false, outcome: "request_failed" };
            }
            perm = denyNextRequest ? "denied" : "allowed";
            return { ok: true, status: perm, outcome: "ok" };
          }
          return { ok: true, outcome: "ok" };
        },
      },
    });

    try {
      const macOrigin = `http://localhost:${macAtom.port}`;
      const macCode = macAtom.gate.setup!.code;
      const macSetup = await fetch(`${macOrigin}/api/v1/setup`, {
        method: "POST",
        headers: { host: `localhost:${macAtom.port}`, origin: macOrigin, "content-type": "application/json" },
        body: JSON.stringify({ code: macCode, name: "macowner", password: "mac-owner-pass-12345" }),
      });
      expect(macSetup.status).toBe(201);
      const macCookie = macSetup.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const meRes = await fetch(`${macOrigin}/api/v1/me`, {
        headers: { host: `localhost:${macAtom.port}`, origin: macOrigin, cookie: macCookie },
      });
      const ownerId = String(((await meRes.json()) as { user: { id: string } }).user.id);

      // Seed 1 waiting held call so Waiting shows the contextual macOS notification prompt.
      await macAtom.kernel.transaction(async tx => {
        const users = (await tx.byUrn("users"))!;
        const note = await tx.create({ parent_id: users.id, doc: { name: "Budget", type: "atom.note" } });
        const folder = await ownerFolderOf(tx, ownerId, true);
        const created = await tx.create({
          parent_id: folder.id,
          doc: {
            name: "pending",
            type: AGENT,
            label: "Mac Helper Agent",
            permissions: ["atom.get", "atom.delete"],
            holds: [{ action: "delete" }],
            made: new Date().toISOString(),
            until: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          },
        });
        const agent = await tx.update(created.id, { doc: { ...created.doc, name: created.id } });
        const agentAsker: Asker = {
          user: ownerId,
          how: "token",
          agent: { id: agent.id, owner: ownerId },
          scope: { token: "tok", permissions: ["atom.get", "atom.delete"], atoms: null },
        };
        await keepHeldCall(
          tx,
          agentAsker,
          {
            door: "api",
            action: "delete",
            args: { id: note.id },
            snapshot: { target: { id: note.id, name: "Budget", type: "atom.note" } },
            meta: { reason: "Clean up old budget", untilMs: Date.now() + 86_400_000 },
          },
          Date.now(),
        );
      });

      // Sign in as the Mac owner in Chrome.
      await resize(p, 1280, 800, false, "light");
      await p.send("Network.clearBrowserCookies");
      await p.go(`${macOrigin}/`);
      expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
      await showPasswordSignIn(p);
      await setInput(p, '.sign-in input[name="name"]', "macowner");
      await setInput(p, '.sign-in input[name="password"]', "mac-owner-pass-12345");
      await p.evaluate(`document.querySelector('.sign-in button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);

      // 1. Open /waiting -> contextual macOS notification prompt Banner appears with "Turn on" and "Not now"!
      await p.go(`${macOrigin}/waiting`);
      expect(
        await p.until(`document.body.textContent.includes(${JSON.stringify(WAITING_WORDS.notifyPrompt)})`),
      ).toBe(true);

      // 1a. #188: when macOS helper fails `request`, Waiting shows a plain-English failure banner (role="alert")
      // with "Try again" + "Not now", keeps the waiting list intact, and retries cleanly!
      failNextRequest = true;
      await p.evaluate(`[...document.querySelectorAll(".banner-action")].find(el => el.textContent.trim() === ${JSON.stringify(WAITING_WORDS.notifyTurnOn)}).click()`);
      expect(
        await p.until(`document.querySelector('.banner.failure[role="alert"]')?.textContent?.includes(${JSON.stringify(WAITING_WORDS.notifyRequestFailed)}) ?? false`),
      ).toBe(true);
      expect(
        await p.evaluate<boolean>(`document.querySelector(".ask-row")?.textContent?.includes("Mac Helper Agent") ?? false`),
      ).toBe(true);
      expect(
        await p.evaluate<boolean>(`[...document.querySelectorAll(".banner.failure .banner-action")].some(el => el.textContent.trim() === ${JSON.stringify(WAITING_WORDS.notifyTryAgain)})`),
      ).toBe(true);

      // Focus and activate "Try again" -> banner stays mounted while retrying, succeeds, hides failure banner,
      // and UX4 recovers focus to the view title instead of dropping it to document.body!
      await p.evaluate(`(() => {
        const btn = [...document.querySelectorAll(".banner.failure .banner-action")].find(el => el.textContent.trim() === ${JSON.stringify(WAITING_WORDS.notifyTryAgain)});
        btn.focus();
        btn.click();
      })()`);
      expect(
        await p.until(`document.querySelector(".banner.failure") === null && !document.body.textContent.includes(${JSON.stringify(WAITING_WORDS.notifyPrompt)})`),
      ).toBe(true);
      expect(await p.until(`document.activeElement?.classList?.contains("top-bar-title") === true`)).toBe(true);
      expect(helperCalls.some(c => c.op === "request")).toBe(true);
      expect(helperCalls.some(c => c.op === "notify" && c.count === 1 && c.profile === "maclocal")).toBe(true);

      // 2. Navigate to /settings/notifications -> Notifications section shows "Notify me on this Mac" switch ON!
      await p.go(`${macOrigin}/settings/notifications`);
      expect(await p.until(`document.querySelector("#settings-notify-mac") !== null`)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector("#settings-notify-mac")?.getAttribute("aria-checked")`)).toBe("true");
      expect(await p.evaluate<boolean>(`document.body.textContent.includes(${JSON.stringify(AGENT_WORDS.notifyOnThisMac)})`)).toBe(true);

      // 3. Toggle switch OFF via keyboard Space -> retains focus on #settings-notify-mac, calls clear-all, aria-checked="false"!
      helperCalls.length = 0;
      await p.evaluate(`document.querySelector("#settings-notify-mac").focus()`);
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
      expect(await p.until(`document.querySelector("#settings-notify-mac")?.getAttribute("aria-checked") === "false"`)).toBe(true);
      await nextFrames(p, 2);
      // focus-stayed: toggle keeps focus after state change
      expect(await p.evaluate<string>(`document.activeElement?.id ?? ""`)).toBe("settings-notify-mac");
      expect(helperCalls).toEqual([{ op: "clear-all" }]);

      // 3a. #201, Part 6a: With notifications OFF in avioos and an item waiting, Waiting shows the quiet off hint
      // with "Manage in Settings" (navigating to /settings/notifications) and "OK" (dismissing with UX4 focus recovery to top-bar-title)!
      await p.go(`${macOrigin}/waiting`);
      expect(
        await p.until(`document.querySelector('.banner.info[role="status"]')?.textContent?.includes(${JSON.stringify(WAITING_WORDS.notifyOff)}) ?? false`),
      ).toBe(true);
      expect(
        await p.evaluate<boolean>(`[...document.querySelectorAll(".banner.info .banner-action")].some(el => el.textContent.trim() === ${JSON.stringify(WAITING_WORDS.notifyManageInSettings)})`),
      ).toBe(true);
      await p.evaluate(`[...document.querySelectorAll(".banner.info .banner-action")].find(el => el.textContent.trim() === ${JSON.stringify(WAITING_WORDS.notifyManageInSettings)}).click()`);
      expect(await p.until(`location.pathname === "/settings/notifications" && document.querySelector("#settings-notify-mac") !== null`)).toBe(true);

      // Return to /waiting, dismiss the off hint with "OK" -> banner closes and focus recovers to .top-bar-title!
      await p.go(`${macOrigin}/waiting`);
      expect(
        await p.until(`document.querySelector('.banner.info[role="status"]')?.textContent?.includes(${JSON.stringify(WAITING_WORDS.notifyOff)}) ?? false`),
      ).toBe(true);
      await p.evaluate(`(() => {
        const btn = [...document.querySelectorAll(".banner.info .banner-action")].find(el => el.textContent.trim() === ${JSON.stringify(WAITING_WORDS.notifyOk)});
        btn.focus();
        btn.click();
      })()`);
      expect(await p.until(`document.querySelector(".banner.info") === null`)).toBe(true);
      expect(await p.until(`document.activeElement?.classList?.contains("top-bar-title") === true`)).toBe(true);

      // Navigate back to /settings/notifications for 3b, 3c, & 4.
      // 3b. Force focus onto #settings-notify-mac in a MutationObserver (runs in microtask after commit,
      // BEFORE ListDetail's passive useEffect) and prove late reload focus never steals focus back!
      const earlyFocusScript = await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__didEarlyFocus = false;
          window.__earlyFocusStolen = null;
          const attach = () => {
            const obs = new MutationObserver(() => {
              const sw = document.querySelector("#settings-notify-mac");
              if (sw && !window.__didEarlyFocus) {
                window.__didEarlyFocus = true;
                sw.focus();
                obs.disconnect();
                requestAnimationFrame(() => requestAnimationFrame(() => {
                  setTimeout(() => {
                    window.__earlyFocusStolen = document.activeElement?.id ?? document.activeElement?.tagName ?? "none";
                  }, 50);
                }));
              }
            });
            obs.observe(document.documentElement, { childList: true, subtree: true });
          };
          if (document.documentElement) attach();
          else document.addEventListener("DOMContentLoaded", attach, { once: true });
        })();`,
      });
      try {
        await p.go(`${macOrigin}/settings/notifications`);
        expect(await p.until(`window.__didEarlyFocus === true && window.__earlyFocusStolen !== null`)).toBe(true);
        expect(await p.evaluate<string>(`window.__earlyFocusStolen`)).toBe("settings-notify-mac");
      } finally {
        await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: earlyFocusScript.identifier });
      }

      // 3b-dialog & 3b-input: prove the open-dialog and text-field branches also keep focus when
      // late reload focus arrives in ListDetail.
      const branchScript = await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__branchFocusResult = null;
          window.__branchDidFocus = false;
          const attach = () => {
            const obs = new MutationObserver(() => {
              const sw = document.querySelector("#settings-notify-mac");
              if (!sw || window.__branchDidFocus) return;
              window.__branchDidFocus = true;
              obs.disconnect();
              const mode = sessionStorage.getItem("__ldFocusBranch");
              if (mode === "dialog") {
                const dlg = document.createElement("dialog");
                dlg.open = true;
                const btn = document.createElement("button");
                btn.id = "tmp-dlg-btn";
                btn.textContent = "OK";
                dlg.appendChild(btn);
                document.body.appendChild(dlg);
                btn.focus();
              } else if (mode === "input") {
                const inp = document.createElement("input");
                inp.id = "tmp-top-input";
                document.body.appendChild(inp);
                inp.focus();
              }
              requestAnimationFrame(() => requestAnimationFrame(() => {
                setTimeout(() => {
                  window.__branchFocusResult = document.activeElement?.id ?? document.activeElement?.tagName ?? "none";
                }, 50);
              }));
            });
            obs.observe(document.documentElement, { childList: true, subtree: true });
          };
          if (document.documentElement) attach();
          else document.addEventListener("DOMContentLoaded", attach, { once: true });
        })();`,
      });
      try {
        await p.evaluate(`sessionStorage.setItem("__ldFocusBranch", "dialog")`);
        await p.go(`${macOrigin}/settings/notifications`);
        expect(await p.until(`window.__branchDidFocus === true && window.__branchFocusResult !== null`)).toBe(true);
        expect(await p.evaluate<string>(`window.__branchFocusResult`)).toBe("tmp-dlg-btn");

        await p.evaluate(`sessionStorage.setItem("__ldFocusBranch", "input")`);
        await p.go(`${macOrigin}/settings/notifications`);
        expect(await p.until(`window.__branchDidFocus === true && window.__branchFocusResult !== null`)).toBe(true);
        expect(await p.evaluate<string>(`window.__branchFocusResult`)).toBe("tmp-top-input");
        await p.evaluate(`sessionStorage.removeItem("__ldFocusBranch")`);
      } finally {
        await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: branchScript.identifier });
      }

      // 3b-back: on wide You, Back from "Who works for you" returns focus to the list entry
      // (both when the detail title was focused AND when "Connect an agent" was focused — never to a reused control!).
      await p.go(`${macOrigin}/you/sessions`);
      expect(await clickWhen(p, `document.querySelector('[data-entry-id="agents"]')`)).toBe(true);
      expect(await p.until(`document.querySelector('[data-ld-detail="agents"] .ld-detail-title') !== null`)).toBe(true);
      await p.evaluate(`document.querySelector('[data-ld-detail="agents"] .ld-detail-title').focus()`);
      await p.evaluate(`history.back()`);
      expect(await p.until(`location.pathname === "/you/sessions" && document.activeElement?.getAttribute("data-entry-id") === "sessions"`)).toBe(true);

      await p.evaluate(`document.querySelector('[data-entry-id="agents"]').click()`);
      expect(await p.until(`[...document.querySelectorAll('[data-ld-detail="agents"] button')].some(b => b.textContent?.includes("Connect an agent"))`)).toBe(true);
      await p.evaluate(`[...document.querySelectorAll('[data-ld-detail="agents"] button')].find(b => b.textContent?.includes("Connect an agent")).focus()`);
      await p.evaluate(`history.back()`);
      expect(await p.until(`location.pathname === "/you/sessions" && document.activeElement?.getAttribute("data-entry-id") === "sessions"`)).toBe(true);

      // Reload normally and wait for ListDetail's own reload focus before starting 3b keyboard flow.
      await p.go(`${macOrigin}/settings/notifications`);
      expect(
        await p.until(`document.querySelector("#settings-notify-mac") !== null && document.activeElement?.getAttribute("data-entry-id") === "notifications"`),
      ).toBe(true);

      // 3b. #188: Toggle switch ON when macOS helper fails `request` -> stays aria-checked="false",
      // displays plain-English error under #settings-notify-mac-error, and keeps focus on #settings-notify-mac!
      perm = "not_asked";
      failNextRequest = true;
      await p.evaluate(`document.querySelector("#settings-notify-mac").focus()`);
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
      expect(
        await p.until(`document.querySelector("#settings-notify-mac-error")?.textContent?.includes(${JSON.stringify(AGENT_WORDS.notifyRequestFailed)}) ?? false`),
      ).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector("#settings-notify-mac")?.getAttribute("aria-checked")`)).toBe("false");
      await nextFrames(p, 2);
      // focus-stayed: toggle keeps focus after state change
      expect(await p.evaluate<string>(`document.activeElement?.id ?? ""`)).toBe("settings-notify-mac");

      // 4. Toggle switch ON when macOS permission is denied -> clears error, shows calm System Settings note & zero overflow on phone dark!
      denyNextRequest = true;
      await p.evaluate(`document.querySelector("#settings-notify-mac").click()`);
      expect(
        await p.until(
          `document.querySelector("#settings-notify-mac")?.getAttribute("aria-checked") === "true" && (document.querySelector("#settings-notify-mac-error")?.textContent?.trim() ?? "") === ""`,
        ),
      ).toBe(true);
      expect(
        await p.until(`document.body.textContent.includes(${JSON.stringify(AGENT_WORDS.notifyDeniedHint)})`),
      ).toBe(true);
      await resize(p, 390, 844, true, "dark");
      await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      expect(await p.evaluate<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)).toBe(false);

      // 4a. #201: Reload /waiting on phone dark with enabled=true & permission="denied" ->
      // shows single denied hint banner (no "Manage in Settings" detour, no duplicate notice), zero overflow, and "OK" recovers focus!
      await p.go(`${macOrigin}/waiting`);
      expect(
        await p.until(`document.querySelector('.banner.info[role="status"]')?.textContent?.includes(${JSON.stringify(WAITING_WORDS.notifyDenied)}) ?? false`),
      ).toBe(true);
      expect(await p.evaluate<number>(`document.querySelectorAll(".banner.info").length`)).toBe(1);
      expect(
        await p.evaluate<boolean>(`[...document.querySelectorAll(".banner.info .banner-action")].some(el => el.textContent.trim() === ${JSON.stringify(WAITING_WORDS.notifyManageInSettings)})`),
      ).toBe(false);
      await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      expect(await p.evaluate<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)).toBe(false);
      await p.evaluate(`(() => {
        const btn = [...document.querySelectorAll(".banner.info .banner-action")].find(el => el.textContent.trim() === ${JSON.stringify(WAITING_WORDS.notifyOk)});
        btn.focus();
        btn.click();
      })()`);
      expect(await p.until(`document.querySelector(".banner.info") === null`)).toBe(true);
      expect(await p.until(`document.activeElement?.classList?.contains("top-bar-title") === true`)).toBe(true);

      // 4b. #201: Empty Waiting (after declining the waiting item) -> no banner shown and zero /api/v1/system/notifications fetches!
      await p.evaluate(`document.querySelector(".ask-row")?.click()`);
      expect(await p.until(`(() => { const b = [...document.querySelectorAll("button")].find(b => b.textContent.trim() === ${JSON.stringify(WAITING_WORDS.dontAllow)}); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent.trim() === ${JSON.stringify(WAITING_WORDS.dontAllow)})`)).toBe(true);
      expect(await p.until(`document.body.textContent.includes(${JSON.stringify(WAITING_WORDS.emptyTitle)})`)).toBe(true);
      await p.go(`${macOrigin}/waiting`);
      expect(await p.until(`document.body.textContent.includes(${JSON.stringify(WAITING_WORDS.emptyTitle)})`)).toBe(true);
      await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      expect(await p.evaluate<boolean>(`document.querySelector(".banner.info") === null`)).toBe(true);
      expect(
        await p.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/api/v1/system/notifications")).length`),
      ).toBe(0);
    } finally {
      await macAtom.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
