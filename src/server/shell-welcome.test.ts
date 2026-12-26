// OW4, OW8 to OW14: Chrome end-to-end tests for the Owner doors (Not set up, Make avioos yours
// with virtual WebAuthn passkey, passkey-first Sign in, Can't sign in?, Recovery + 60s stays
// removal + Home recovery Banner + OK / This wasn't me, /approve door, and You › Signing in).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, openChrome, requireChromeInCi, type Page } from "./testing/chrome";

const chrome = chromeOf();
const silent: Log = { info: () => {}, error: () => {} };
const TEST_KEY = "66".repeat(32);

describe("the owner in Chrome (OW4, OW8 to OW14)", () => {
  if (chrome === null) {
    test("UX8 Chrome not installed or fast tier", () => {
      requireChromeInCi(chrome, "Chrome is required to run shell-welcome.test.ts in CI");
    });
    return;
  }

  let dir = "";
  let sock = "";
  let atom!: Started;
  let page!: Page;

  async function socketPost(path: string, body: unknown) {
    const res = await fetch(`${atom.origin}${path}`, {
      unix: sock,
      method: "POST",
      headers: { host: `localhost:${atom.port}`, origin: atom.origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    } as RequestInit);
    return { status: res.status, body: (await res.json()) as any };
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "av-shell-welcome-"));
    sock = join(dir, "a.sock");
    atom = await start(
      testSettings({
        AVIOOS_STORE: join(dir, "atom.db"),
        AVIOOS_FILES: join(dir, "files"),
        AVIOOS_KEY: TEST_KEY,
        AVIOOS_PORT: "0",
        AVIOOS_SOCKET: sock,
      }),
      silent,
      { terminal: false, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    page = await openChrome(chrome);
    // Use an explicit desktop viewport so SideBar layout is deterministic across macOS and Linux headless Chrome.
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    // Enable virtual platform authenticator (CTAP2 internal resident key + user verification).
    await page.send("WebAuthn.enable");
    await page.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    await atom?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("OW4 OW8 OW10 OW11 OW12: Not set up -> Welcome passkey setup (strips fragment, survives reload) -> Home title -> Passkey-first Sign in -> Can't sign in?", async () => {
    // 1. Opening `/` before setup shows "avioos isn't set up yet" + `avioos open` command, NO form fields!
    await page.go(`${atom.origin}/`);
    expect(await page.until(`document.querySelector("h1")?.textContent?.includes("avioos isn't set up yet")`)).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelectorAll("input").length === 0`)).toBe(true);
    expect(await page.evaluate<string>(`document.querySelector(".door-command-text")?.textContent ?? ""`)).toBe("avioos open");

    // 2. Request a welcome link over the socket and open `/welcome#<token>`.
    const welcome = await socketPost("/api/v1/welcome", { name: "Ada" });
    expect(welcome.status).toBe(201);
    await page.go(`${atom.origin}/welcome#${welcome.body.token}`);

    // OW4: fragment is stripped IMMEDIATELY via replaceState, token kept in sessionStorage!
    expect(await page.until(`document.querySelector("h1")?.textContent === "Make avioos yours"`)).toBe(true);
    expect(await page.evaluate<string>(`location.hash`)).toBe("");
    expect(await page.evaluate<string>(`location.pathname`)).toBe("/welcome");
    expect(await page.evaluate<string>(`document.querySelector('input[name="name"]')?.value ?? ""`)).toBe("Ada");

    // OW4: reload keeps the waiting link (never says expired while still waiting!).
    await page.reload();
    expect(await page.until(`document.querySelector("h1")?.textContent === "Make avioos yours"`)).toBe(true);
    // OW8: recovery guidance is present on the welcome door.
    expect(await page.evaluate<boolean>(`document.body.textContent.includes("avioos recover")`)).toBe(true);

    // Create passkey via virtual authenticator -> lands on Home (today's date + First day welcome for Ada) and clears sessionStorage!
    expect(await page.press("Create a passkey")).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null && document.querySelector(".home-first-title")?.textContent?.includes("Ada")`)).toBe(true);
    expect(await page.evaluate<string>(`document.querySelector(".side-you")?.getAttribute("aria-label") ?? ""`)).toContain("Ada");
    expect(await page.evaluate<string | null>(`sessionStorage.getItem("avioos.welcome")`)).toBeNull();

    // 3. Sign out -> Sign-in door offers passkey first & "Can't sign in?" disclosure!
    expect(await page.until(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Sign out")`)).toBe(true);
    expect(await page.press("Sign out")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Sign in to avioos"`)).toBe(true);
    expect(await page.until(`[...document.querySelectorAll("button")].some(b => b.textContent?.includes("Sign in with a passkey"))`)).toBe(true);
    expect(await page.press("Can't sign in?")).toBe(true);
    expect(await page.until(`document.querySelector(".door-command-text")?.textContent === "avioos recover"`)).toBe(true);

    // Sign back in with passkey!
    expect(await page.press("Sign in with a passkey")).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null && document.querySelector(".side-you")?.getAttribute("aria-label")?.includes("Ada")`)).toBe(true);
  }, 30_000);

  test("OW13 OW14: /approve door approves a program key with passkey proof, then You › Signing in lists and removes it", async () => {
    // Request a key over the socket.
    const req = await socketPost("/api/v1/approvals", {
      kind: "key",
      name: "Agent Helper",
      permissions: ["atom.get", "atom.list"],
      days: 30,
    });
    expect(req.status).toBe(201);
    const { id, secret, code } = req.body as { id: string; secret: string; code: string };

    // Open `/approve#<id>` while signed in (`asShown` wraps name with FSI/PDI isolation).
    await page.go(`${atom.origin}/approve#${id}`);
    expect(await page.until(`document.querySelector("h1")?.textContent === 'Give "\u2068Agent Helper\u2069" a key?'`)).toBe(true);
    expect(await page.evaluate<string>(`location.hash`)).toBe("");
    // Plain-English permissions, NEVER raw ids!
    const text = await page.evaluate<string>(`document.body.textContent ?? ""`);
    expect(text).toContain("This key can");
    expect(text).toContain("Read your atoms");
    expect(text).toContain("See what atoms you have");
    expect(text).not.toContain("atom.get");
    // AG6: program-key approval page says plainly that a key is not an agent.
    expect(text).toContain("This is a key for a program, not an agent. Nothing it does asks you first, and its changes are recorded as yours.");
    expect(text).toContain("It can't change how anyone signs in or reveal your secrets.");

    // Confirm with passkey proof + enter code + click Allow!
    expect(await page.press("Confirm with passkey")).toBe(true);
    expect(await page.until(`document.body.textContent.includes("Identity confirmed with passkey")`)).toBe(true);
    await page.evaluate(`(() => {
      const input = document.querySelector('input[name="verify"]');
      input.value = ${JSON.stringify(code)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await page.press("Allow")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Done. You can go back to your terminal."`)).toBe(true);

    // Poll collects the approved key!
    const polled = await socketPost(`/api/v1/approvals/${id}/poll`, { secret });
    expect(polled.status).toBe(200);
    expect(polled.body.token).toStartWith("atom_");

    // Open Settings › Advanced › Keys for programs -> shows "Agent Helper" key, and Remove opens #161 confirmation sheet!
    await page.go(`${atom.origin}/settings/advanced`);
    expect(await page.until(`document.body.textContent.includes("Keys for programs") && document.body.textContent.includes("Agent Helper")`)).toBe(true);
    await page.evaluate(`(() => {
      const items = [...document.querySelectorAll(".ld-card")];
      const row = items.find(li => li.textContent?.includes("Agent Helper"));
      row?.querySelector("button")?.click();
    })()`);
    expect(await page.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() === "Remove key “Agent Helper”?"`)).toBe(true);
    expect(await page.evaluate<string>(`document.activeElement?.textContent?.trim() ?? ""`)).toBe("Cancel");
    await page.evaluate(`document.querySelector("dialog[open] button.danger").click()`);
    expect(await page.until(`document.querySelector("dialog[open]") === null && !document.body.textContent.includes("Agent Helper")`)).toBe(true);

    // AG16: `/approve` door for `kind: "agent"` shows plain-English agent summary (no `not an agent` notice) and approves with passkey proof!
    const agentReq = await socketPost("/api/v1/approvals", {
      kind: "agent",
      name: "Browser Agent",
      description: "Reads project notes",
      permissions: ["atom.get", "atom.list"],
      days: 30,
    });
    expect(agentReq.status).toBe(201);
    const { id: agentReqId, secret: agentReqSecret, code: agentReqCode } = agentReq.body as {
      id: string;
      secret: string;
      code: string;
    };
    await page.go(`${atom.origin}/approve#${agentReqId}`);
    expect(await page.until(`document.querySelector("h1")?.textContent === 'Create agent "\u2068Browser Agent\u2069" and give it a key?'`)).toBe(true);
    const agentText = await page.evaluate<string>(`document.body.textContent ?? ""`);
    expect(agentText).toContain("This agent can");
    expect(agentText).toContain("Reads project notes");
    expect(agentText).toContain("By default, it asks you first before deleting, moving, running a flow, or changing shared places.");
    expect(agentText).toContain("You can stop it anytime in You › Agents.");
    expect(agentText).not.toContain("This is a key for a program, not an agent.");
    // Requester description sits outside the trusted "This agent can" section!
    expect(await page.evaluate<boolean>(`document.querySelector("#approve-perms")?.closest("section")?.querySelector(".door-agent-desc") === null && document.querySelector(".door-agent-desc") !== null`)).toBe(true);
    expect(await page.press("Confirm with passkey")).toBe(true);
    expect(await page.until(`document.body.textContent.includes("Identity confirmed with passkey")`)).toBe(true);
    await page.evaluate(`(() => {
      const input = document.querySelector('input[name="verify"]');
      input.value = ${JSON.stringify(agentReqCode)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await page.press("Allow")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Done. You can go back to your terminal."`)).toBe(true);
    const agentPolled = await socketPost(`/api/v1/approvals/${agentReqId}/poll`, { secret: agentReqSecret });
    expect(agentPolled.status).toBe(200);
    expect(agentPolled.body.agent.name).toBe("Browser Agent");
    expect(agentPolled.body.token).toStartWith("atom_");
    // Remove the test agent & its key so the following recovery test sees only Ada's passkey.
    await atom.kernel.transaction(async tx => {
      await tx.remove(agentPolled.body.id as string);
      await tx.remove(agentPolled.body.agent.id as string);
    });

    // AG6: `kind: "login"` also displays the plain-English "not an agent" notice on `/approve`.
    await page.go(`${atom.origin}/you`);
    const loginReq = await socketPost("/api/v1/approvals", { kind: "login", name: "avioos-cli-default" });
    expect(loginReq.status).toBe(201);
    await page.go(`${atom.origin}/approve#${(loginReq.body as { id: string }).id}`);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Allow the command line?"`)).toBe(true);
    expect(await page.evaluate<string>(`document.body.textContent ?? ""`)).toContain(
      "This is a key for a program, not an agent. Nothing it does asks you first, and its changes are recorded as yours.",
    );
    expect(await page.press("Don't Allow")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Nothing was allowed. You can close this page."`)).toBe(true);
  }, 30_000);

  test("OW9: Recovery door lists old passkey in 'These can still sign in', removes it within 60s without proof, and shows recovery Banner on Home", async () => {
    // Sign out first so `/welcome#<token>` opens the recovery door.
    await page.go(`${atom.origin}/you`);
    expect(await page.until(`document.body.textContent.includes("Sign out")`)).toBe(true);
    expect(await page.press("Sign out")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Sign in to avioos"`)).toBe(true);

    const rec = await socketPost("/api/v1/welcome", { recover: "Ada" });
    expect(rec.status).toBe(201);
    await page.go(`${atom.origin}/welcome#${rec.body.token}`);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Get back into avioos"`)).toBe(true);

    // Recover with a new passkey on a fresh authenticator (the old passkey is in excludeCredentials).
    await page.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "usb",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    expect(await page.press("Create a passkey")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "These can still sign in as Ada"`)).toBe(true);
    expect(await page.evaluate<number>(`document.querySelectorAll(".door-list-item").length`)).toBe(1);

    // Remove the old passkey with 60s no-proof removal!
    expect(await page.press("Remove")).toBe(true);
    expect(await page.until(`document.querySelectorAll(".door-list-item").length === 0`)).toBe(true);

    // Click Done -> lands on Home with the recovery Banner ("You got back into avioos from ...")!
    expect(await page.press("Done")).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null && document.querySelector(".side-you")?.getAttribute("aria-label")?.includes("Ada")`)).toBe(true);
    expect(await page.until(`document.querySelector(".banner")?.textContent?.includes("You got back into avioos from")`)).toBe(true);

    // Expired welcome link while avioos is set up -> redirects to Sign-in with expired Banner + "Can't sign in?" open (OW11)!
    await page.go(`${atom.origin}/you`);
    expect(await page.until(`document.body.textContent.includes("Sign out")`)).toBe(true);
    expect(await page.press("Sign out")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Sign in to avioos"`)).toBe(true);
    await page.go(`${atom.origin}/welcome#expiredToken1234567890`);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Sign in to avioos"`)).toBe(true);
    expect(await page.until(`document.querySelector(".banner")?.textContent?.includes("This link has expired or was already used.")`)).toBe(true);
    expect(await page.evaluate<boolean>(`document.body.textContent.includes("avioos recover")`)).toBe(true);

    // Recover a SECOND time (leaving the current USB passkey intact!), sign back in with that pre-existing passkey,
    // and click "This wasn't me" on Home's recovery Banner (OW9)!
    const rec2 = await socketPost("/api/v1/welcome", { recover: true });
    expect(rec2.status).toBe(201);
    await page.go(`${atom.origin}/welcome#${rec2.body.token}`);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Get back into avioos"`)).toBe(true);
    expect(await page.press("Use a password instead")).toBe(true);
    expect(await page.until(`document.querySelector('input[name="password"]') !== null`)).toBe(true);
    await page.evaluate(`(() => {
      const p1 = document.querySelector('input[name="password"]');
      const p2 = document.querySelector('input[name="confirm"]');
      const set = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set(p1, "recovery-pw-2026!");
      set(p2, "recovery-pw-2026!");
    })()`);
    expect(await page.press("Continue")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "These can still sign in as Ada"`)).toBe(true);
    expect(await page.press("Done")).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null && document.querySelector(".side-you")?.getAttribute("aria-label")?.includes("Ada")`)).toBe(true);

    // Sign out, sign back in with the pre-existing USB passkey, verify both "OK" and "This wasn't me" appear, and click "This wasn't me"!
    await page.go(`${atom.origin}/you`);
    expect(await page.until(`document.body.textContent.includes("Sign out")`)).toBe(true);
    expect(await page.press("Sign out")).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Sign in to avioos"`)).toBe(true);
    // OW11: after password recovery, Sign-in remembers "password" as last choice; switch to passkey mode, then sign in with passkey!
    expect(await page.press("Sign in with a passkey")).toBe(true);
    expect(await page.until(`document.querySelector('input[name="password"]') === null`)).toBe(true);
    expect(await page.press("Sign in with a passkey")).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null && document.querySelector(".side-you")?.getAttribute("aria-label")?.includes("Ada")`)).toBe(true);
    expect(await page.until(`[...document.querySelectorAll(".banner-action")].some(b => b.textContent?.trim() === "This wasn't me")`)).toBe(true);
    expect(await page.evaluate<boolean>(`[...document.querySelectorAll(".banner-action")].some(b => b.textContent?.trim() === "OK")`)).toBe(true);
    expect(await page.press("This wasn't me")).toBe(true);
    expect(await page.until(`![...document.querySelectorAll(".banner-action")].some(b => b.textContent?.trim() === "This wasn't me")`)).toBe(true);
  }, 30_000);
});
