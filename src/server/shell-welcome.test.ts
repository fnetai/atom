// OW4, OW8 to OW14: Chrome end-to-end tests for the Owner doors (Not set up, Make avioos yours
// with virtual WebAuthn passkey, passkey-first Sign in, Can't sign in?, Recovery + 60s stays
// removal + Home recovery Banner + OK / This wasn't me, /approve door, and Ways to sign in).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, expectFocus, openChrome, requireChromeInCi, resize, showPasswordSignIn, signOut, type Page } from "./testing/chrome";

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
    expect(await signOut(page)).toBe(true);
    expect(await page.until(`document.querySelector("h1")?.textContent === "Sign in to avioos"`)).toBe(true);
    expect(await page.until(`[...document.querySelectorAll("button")].some(b => b.textContent?.includes("Sign in with a passkey"))`)).toBe(true);
    expect(await page.press("Can't sign in?")).toBe(true);
    expect(await page.until(`document.querySelector(".door-command-text")?.textContent === "avioos recover"`)).toBe(true);

    // Sign back in with passkey!
    expect(await page.press("Sign in with a passkey")).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null && document.querySelector(".side-you")?.getAttribute("aria-label")?.includes("Ada")`)).toBe(true);
  }, 30_000);

  test("OW13 OW14: /approve door approves a program key with passkey proof, then Ways to sign in lists and removes it", async () => {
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
    await expectFocus(page, `document.activeElement?.textContent?.trim() === "Cancel"`);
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
    expect(agentText).toContain("You can stop it anytime in You › Who works for you.");
    expect(agentText).not.toContain("This is a key for a program, not an agent.");
    // Requester description sits outside the trusted "This agent can" section and is labelled as the requester's own words.
    expect(await page.evaluate<boolean>(`document.querySelector("#approve-perms")?.closest("section")?.querySelector(".door-agent-desc") === null && document.querySelector(".door-agent-desc")?.textContent === "What it says about itself: \u2068Reads project notes\u2069"`)).toBe(true);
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
    // Sign out first so `/welcome#<token>` opens the recovery door. The page is still the closed approval, without the shell's bars.
    await page.go(`${atom.origin}/you`);
    expect(await page.until(`document.querySelector(".side-you") !== null`)).toBe(true);
    expect(await signOut(page)).toBe(true);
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

    // Remove the old passkey with 60s no-proof removal (assert explicit aria-label, OW9)!
    expect(await page.evaluate<string>(`document.querySelector(".door-list-item button")?.getAttribute("aria-label") ?? ""`)).toMatch(/^Remove passkey “.+”$/);
    expect(await page.press("Remove")).toBe(true);
    expect(await page.until(`document.querySelectorAll(".door-list-item").length === 0`)).toBe(true);

    // Click Done -> lands on Home with the recovery Banner ("You got back into avioos from ...")!
    expect(await page.press("Done")).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null && document.querySelector(".side-you")?.getAttribute("aria-label")?.includes("Ada")`)).toBe(true);
    expect(await page.until(`document.querySelector(".banner")?.textContent?.includes("You got back into avioos from")`)).toBe(true);

    // Expired welcome link while avioos is set up -> redirects to Sign-in with expired Banner + "Can't sign in?" open (OW11)!
    expect(await signOut(page)).toBe(true);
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
    expect(await signOut(page)).toBe(true);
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

  test("OW10: Door renders flat 1fr 1fr split from 900 px with clipped half mark, phone flat mark, sticky low window, RTL, forced-colors, zero CSP errors, and 503 fallback", async () => {
    const flatSvg = readFileSync(join(import.meta.dir, "../../assets/atom-mark-flat.svg"), "utf8");
    expect(flatSvg).not.toContain("<filter");
    expect(flatSvg).not.toContain("<linearGradient");
    expect(flatSvg).toContain("prefers-color-scheme:dark");

    expect(await signOut(page)).toBe(true);
    await resize(page, { width: 1440, height: 900, mobile: false }, `innerWidth === 1440`);
    await page.send("Log.enable");
    await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__cspErrors = [];
        document.addEventListener("securitypolicyviolation", e => window.__cspErrors.push(e.violatedDirective + ":" + e.blockedURI));
        window.__maskFrames = [];
        const recordMask = () => {
          const pm = document.querySelector(".door-panel-mark");
          if (pm) {
            const cs = getComputedStyle(pm);
            window.__maskFrames.push(cs.maskImage || cs.webkitMaskImage || "");
          }
        };
        const obs = new MutationObserver(() => recordMask());
        obs.observe(document, { childList: true, subtree: true });
        requestAnimationFrame(() => { recordMask(); requestAnimationFrame(recordMask); });
      })()`,
    });
    await page.go(`${atom.origin}/`);
    expect(await page.until(`document.querySelector(".door-panel-mark") !== null && document.querySelector("h1.door-title") !== null`)).toBe(true);

    // D1/C1: no drawn frame ever has mask-image: none (no grey square flash before paint).
    const maskFrames = await page.evaluate<string[]>(`window.__maskFrames ?? []`);
    expect(maskFrames.length).toBeGreaterThan(0);
    for (const mf of maskFrames) {
      expect(mf).not.toBe("none");
      expect(mf).not.toBe("");
    }

    // Wide 1440x900: 1fr 1fr split, form left, decorative panel right, flat (no shadow/border), mark centred on divider.
    const wide = await page.evaluate<{
      mains: number;
      h1s: number;
      ariaHidden: string | null;
      formLeft: number;
      formRight: number;
      panelLeft: number;
      panelRight: number;
      panelOverflow: string;
      panelBg: string;
      sideToken: string;
      pmBg: string;
      expectedTone: string;
      leadColor: string;
      softToken: string;
      borders: string[];
      shadows: string[];
      markDisplay: string;
      pmHeight: number;
      pmCenterX: number;
      titleOutline: string;
      maskSet: boolean;
      csp: string[];
      hostText: string;
    }>(`(() => {
      const toRgb = (cssColor, prop = "backgroundColor") => {
        const probe = document.createElement("div");
        probe.style[prop] = cssColor;
        probe.style.display = "none";
        document.body.appendChild(probe);
        const val = getComputedStyle(probe)[prop];
        probe.remove();
        return val;
      };
      const form = document.querySelector(".door-form");
      const panel = document.querySelector(".door-panel");
      const card = document.querySelector(".door-card");
      const smallMark = document.querySelector(".door-mark");
      const pm = document.querySelector(".door-panel-mark");
      const title = document.querySelector("h1.door-title");
      const lead = document.querySelector(".door-lead");
      const fr = form.getBoundingClientRect();
      const pr = panel.getBoundingClientRect();
      const mr = pm.getBoundingClientRect();
      const pcs = getComputedStyle(panel);
      const fcs = getComputedStyle(form);
      const ccs = getComputedStyle(card);
      const smcs = getComputedStyle(smallMark);
      const pmcs = getComputedStyle(pm);
      const tcs = getComputedStyle(title);
      const lcs = getComputedStyle(lead);
      return {
        mains: document.querySelectorAll("main").length,
        h1s: document.querySelectorAll("h1").length,
        ariaHidden: panel.getAttribute("aria-hidden"),
        formLeft: Math.round(fr.left),
        formRight: Math.round(fr.right),
        panelLeft: Math.round(pr.left),
        panelRight: Math.round(pr.right),
        panelOverflow: pcs.overflow,
        panelBg: pcs.backgroundColor,
        sideToken: toRgb("var(--side)"),
        pmBg: pmcs.backgroundColor,
        expectedTone: toRgb("color-mix(in srgb, var(--line) 70%, var(--side))"),
        leadColor: lcs.color,
        softToken: toRgb("var(--soft)", "color"),
        borders: [fcs.borderTopStyle, fcs.borderRightStyle, fcs.borderBottomStyle, fcs.borderLeftStyle, pcs.borderTopStyle, pcs.borderRightStyle, pcs.borderBottomStyle, pcs.borderLeftStyle, ccs.borderTopStyle, ccs.borderRightStyle, ccs.borderBottomStyle, ccs.borderLeftStyle],
        shadows: [fcs.boxShadow, pcs.boxShadow, ccs.boxShadow],
        markDisplay: smcs.display,
        pmHeight: Math.round(mr.height),
        pmCenterX: Math.round(mr.left + mr.width / 2),
        titleOutline: tcs.outlineStyle,
        maskSet: (pmcs.maskImage || pmcs.webkitMaskImage || "").includes("atom-mark-flat"),
        csp: window.__cspErrors ?? [],
        hostText: lead?.textContent?.trim() ?? "",
      };
    })()`);
    expect(wide.mains).toBe(1);
    expect(wide.h1s).toBe(1);
    expect(wide.ariaHidden).toBe("true");
    expect(wide.formLeft).toBe(0);
    expect(wide.formRight).toBe(720);
    expect(wide.panelLeft).toBe(720);
    expect(wide.panelRight).toBe(1440);
    expect(wide.panelOverflow).toBe("hidden");
    expect(wide.panelBg).toBe(wide.sideToken);
    expect(wide.pmBg).toBe(wide.expectedTone);
    expect(wide.leadColor).toBe(wide.softToken);
    expect(wide.borders.every(b => b === "none")).toBe(true);
    expect(wide.shadows.every(s => s === "none")).toBe(true);
    expect(wide.markDisplay).toBe("none");
    expect(Math.abs(wide.pmHeight - Math.round(900 * 0.88))).toBeLessThanOrEqual(2);
    expect(Math.abs(wide.pmCenterX - 720)).toBeLessThanOrEqual(2);
    expect(wide.titleOutline).toBe("none");
    expect(wide.maskSet).toBe(true);
    expect(wide.csp).toEqual([]);
    expect(wide.hostText).toBe(`localhost:${atom.port}`);

    // Dark theme panel ground & mark tone mix check.
    await page.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    });
    const dark = await page.evaluate<{ panelBg: string; sideToken: string; pmBg: string; expectedTone: string }>(`(() => {
      const toRgb = cssColor => {
        const probe = document.createElement("div");
        probe.style.backgroundColor = cssColor;
        probe.style.display = "none";
        document.body.appendChild(probe);
        const val = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return val;
      };
      return {
        panelBg: getComputedStyle(document.querySelector(".door-panel")).backgroundColor,
        sideToken: toRgb("var(--side)"),
        pmBg: getComputedStyle(document.querySelector(".door-panel-mark")).backgroundColor,
        expectedTone: toRgb("color-mix(in srgb, var(--line) 41%, var(--side))"),
      };
    })()`);
    expect(dark.panelBg).toBe(dark.sideToken);
    expect(dark.pmBg).toBe(dark.expectedTone);
    await page.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    });

    // Exact 899 px vs 900 px split breakpoint.
    await resize(page, { width: 899, height: 800, mobile: false }, `innerWidth === 899`);
    expect(await page.evaluate<string>(`getComputedStyle(document.querySelector(".door-panel")).display`)).toBe("none");
    await resize(page, { width: 900, height: 800, mobile: false }, `innerWidth === 900`);
    expect(await page.evaluate<string>(`getComputedStyle(document.querySelector(".door-panel")).display`)).toBe("block");
    await resize(page, { width: 1440, height: 900, mobile: false }, `innerWidth === 1440`);

    // RTL: form stands on the right half, panel on the left, mark stays centred on divider and unmirrored.
    await page.evaluate(`document.documentElement.dir = "rtl"`);
    const rtl = await page.evaluate<{ formLeft: number; panelRight: number; pmCenterX: number; pmTransform: string }>(`(() => {
      const fr = document.querySelector(".door-form").getBoundingClientRect();
      const pr = document.querySelector(".door-panel").getBoundingClientRect();
      const pm = document.querySelector(".door-panel-mark");
      const mr = pm.getBoundingClientRect();
      return {
        formLeft: Math.round(fr.left),
        panelRight: Math.round(pr.right),
        pmCenterX: Math.round(mr.left + mr.width / 2),
        pmTransform: getComputedStyle(pm).transform,
      };
    })()`);
    expect(rtl.formLeft).toBe(720);
    expect(rtl.panelRight).toBe(720);
    expect(Math.abs(rtl.pmCenterX - 720)).toBeLessThanOrEqual(2);
    expect(rtl.pmTransform).not.toContain("-1");
    await page.evaluate(`document.documentElement.dir = ""`);

    // forced-colors: CanvasText dividing edge on form, panel mark hidden, quiet buttons zero negative margins.
    await page.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "forced-colors", value: "active" },
      ],
    });
    const forced = await page.evaluate<{ pmDisplay: string; borderStyle: string; footMargin: string; bannerBorder: string }>(`(() => {
      const qb = document.querySelector(".door-foot > .button.quiet");
      const probe = document.createElement("div");
      probe.className = "banner info";
      document.body.appendChild(probe);
      const bannerBorder = getComputedStyle(probe).borderTopStyle;
      probe.remove();
      return {
        pmDisplay: getComputedStyle(document.querySelector(".door-panel-mark")).display,
        borderStyle: getComputedStyle(document.querySelector(".door-form")).borderRightStyle,
        footMargin: qb ? getComputedStyle(qb).marginLeft : "0px",
        bannerBorder,
      };
    })()`);
    expect(forced.pmDisplay).toBe("none");
    expect(forced.borderStyle).toBe("solid");
    expect(forced.footMargin).toBe("0px");
    expect(forced.bannerBorder).toBe("solid");
    await page.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "forced-colors", value: "none" },
      ],
    });

    // Low window (1280x500): panel stays sticky while form scrolls.
    await resize(page, { width: 1280, height: 500, mobile: false }, `innerWidth === 1280 && innerHeight === 500`);
    const lowWin = await page.evaluate<{ pos: string; panelH: number }>(`(() => {
      const panel = document.querySelector(".door-panel");
      return { pos: getComputedStyle(panel).position, panelH: Math.round(panel.getBoundingClientRect().height) };
    })()`);
    expect(lowWin.pos).toBe("sticky");
    expect(lowWin.panelH).toBe(500);

    // Narrow phone (390x844), long 63-char host label wrapping (S1), and short keyboard-open height (390x480).
    await resize(page, { width: 390, height: 844, mobile: true }, `innerWidth === 390`);
    const phone = await page.evaluate<{ panelDisplay: string; markW: number; markBottom: number; titleTop: number; longOverflow: boolean }>(`(() => {
      const panel = document.querySelector(".door-panel");
      const mark = document.querySelector(".door-mark");
      const title = document.querySelector("h1.door-title");
      const lead = document.querySelector(".door-lead");
      const oldLead = lead.textContent;
      lead.textContent = "a".repeat(63) + ".example.com";
      const longOverflow = document.documentElement.scrollWidth > window.innerWidth;
      lead.textContent = oldLead;
      const mr = mark.getBoundingClientRect();
      const tr = title.getBoundingClientRect();
      return {
        panelDisplay: getComputedStyle(panel).display,
        markW: Math.round(mr.width),
        markBottom: Math.round(mr.bottom),
        titleTop: Math.round(tr.top),
        longOverflow,
      };
    })()`);
    expect(phone.panelDisplay).toBe("none");
    expect(phone.markW).toBe(56);
    expect(phone.markBottom).toBeLessThanOrEqual(phone.titleTop);
    expect(phone.longOverflow).toBe(false);

    await resize(page, { width: 390, height: 480, mobile: true }, `innerHeight === 480`);
    const kb = await page.evaluate<{ btnBottom: number }>(`(() => ({
      btnBottom: Math.round(document.querySelector(".door-body .button").getBoundingClientRect().bottom),
    }))()`);
    expect(kb.btnBottom).toBeLessThanOrEqual(480);

    // Missing atom-mark-flat.svg fallback (503): no broken <img> on narrow phone, and wide panel stays an even --side.
    const markPath = await page.evaluate<string>(`new URL(document.querySelector(".door-mark").src).pathname`);
    const fbSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async req => {
        const u = new URL(req.url);
        if (u.pathname === markPath) return new Response("unavailable", { status: 503 });
        const res = await fetch(`${atom.origin}${u.pathname}${u.search}`, {
          method: req.method,
          headers: { host: `localhost:${atom.port}` },
        });
        return new Response(res.body, { status: res.status, headers: res.headers });
      },
    });
    try {
      await resize(page, { width: 390, height: 844, mobile: true }, `innerWidth === 390`);
      await page.go(`http://localhost:${fbSrv.port}/`);
      expect(await page.until(`document.querySelector("h1.door-title") !== null`)).toBe(true);
      expect(await page.until(`document.querySelector(".door-mark") === null`)).toBe(true);
      await resize(page, { width: 1440, height: 900, mobile: false }, `innerWidth === 1440`);
      const fbWide = await page.evaluate<{ panelBg: string; sideToken: string; panelDisplay: string }>(`(() => {
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--side)";
        probe.style.display = "none";
        document.body.appendChild(probe);
        const sideToken = getComputedStyle(probe).backgroundColor;
        probe.remove();
        const panel = document.querySelector(".door-panel");
        const pcs = getComputedStyle(panel);
        return { panelBg: pcs.backgroundColor, sideToken, panelDisplay: pcs.display };
      })()`);
      expect(fbWide.panelDisplay).toBe("block");
      expect(fbWide.panelBg).toBe(fbWide.sideToken);
    } finally {
      fbSrv.stop(true);
    }
  }, 30_000);

  test("OW11: step-2 wrong code shows exact message, selects code, and Start over keeps name while clearing password and code", async () => {
    const { codeAt, stepOf } = await import("./steps");
    const { hashOf, keepPassword, passwordAtomOf } = await import("./store/passwords");
    const stepPassword = "step-test-password-2026!";
    // "This wasn't me" in OW9 removed the recovery password; set a fresh password for Ada so we can enroll TOTP and test step 2.
    const adaId = await atom.kernel.transaction(async tx => {
      const ada = (await tx.child((await tx.byUrn("users"))!.id, "Ada"))!;
      await keepPassword(tx, ada.id, await hashOf(atom.gate.key, stepPassword));
      return ada.id;
    });
    const pwRes = await fetch(`${atom.origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { host: `localhost:${atom.port}`, origin: atom.origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "Ada", password: stepPassword }),
    });
    expect(pwRes.status).toBe(200);
    const pwData = (await pwRes.json()) as { guard: string };
    const sessCookie = pwRes.headers.getSetCookie().find(c => c.startsWith(`avioos-session-${atom.port}=`))!.split(";")[0]!;
    const hdrs = { host: `localhost:${atom.port}`, origin: atom.origin, "content-type": "application/json", cookie: sessCookie, "x-atom-guard": pwData.guard };
    const appRes = await fetch(`${atom.origin}/api/v1/me/ways/app`, { method: "POST", headers: hdrs, body: JSON.stringify({ current: stepPassword }) });
    expect(appRes.status).toBe(201);
    const appData = (await appRes.json()) as { secret: string };
    const secret = Buffer.from(
      appData.secret
        .split("")
        .map(c => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0"))
        .join("")
        .match(/.{8}/g)!
        .map(b => parseInt(b, 2)),
    );
    const confRes = await fetch(`${atom.origin}/api/v1/me/ways/app/confirm`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ code: codeAt(secret, stepOf(Date.now())) }),
    });
    expect(confRes.status).toBe(200);
    const waysRes = await fetch(`${atom.origin}/api/v1/me/ways`, { headers: { host: `localhost:${atom.port}`, origin: atom.origin, cookie: sessCookie } });
    const appId = ((await waysRes.json()) as { ways: { id: string; kind: string }[] }).ways.find(w => w.kind === "app")!.id;
    try {
      await resize(page, { width: 1280, height: 800, mobile: false }, `innerWidth === 1280`);
      await page.go(`${atom.origin}/`);
      if (await page.evaluate<boolean>(`document.querySelector(".side-you") !== null`)) {
        expect(await signOut(page)).toBe(true);
      }
      expect(await page.until(`document.querySelector("h1")?.textContent === "Sign in to avioos"`)).toBe(true);
      await showPasswordSignIn(page);
      expect(await page.until(`document.querySelector('input[name="password"]') !== null`)).toBe(true);
      await page.evaluate(`(() => {
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(document.querySelector('input[name="name"]'), "Ada");
        set(document.querySelector('input[name="password"]'), ${JSON.stringify(stepPassword)});
      })()`);
      expect(await page.press("Sign in")).toBe(true);
      expect(await page.until(`document.querySelector('input[name="code"]') !== null && !document.querySelector('input[name="code"]').closest('[hidden]')`)).toBe(true);

      // Wrong code -> exact message, code focused & selected.
      await page.evaluate(`(() => {
        const el = document.querySelector('input[name="code"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "000000");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      expect(await page.press("Sign in")).toBe(true);
      expect(await page.until(`document.querySelector(".door-error")?.textContent === "That code doesn't match. Try again, or start over."`)).toBe(true);
      await expectFocus(page, `document.activeElement === document.querySelector('input[name="code"]')`);
      const codeSel = await page.evaluate<{ start: number | null; end: number | null }>(`(() => {
        const el = document.querySelector('input[name="code"]');
        return { start: el?.selectionStart ?? null, end: el?.selectionEnd ?? null };
      })()`);
      expect(codeSel).toEqual({ start: 0, end: 6 });

      // "Start over" quiet button in foot keeps name, clears password & code, focuses password.
      expect(await page.evaluate<boolean>(`document.querySelector(".door-foot button.quiet")?.textContent?.trim() === "Start over"`)).toBe(true);
      expect(await page.press("Start over")).toBe(true);
      expect(await page.until(`document.querySelector('input[name="password"]')?.value === "" && document.querySelector('input[name="name"]')?.value === "Ada"`)).toBe(true);
      await expectFocus(page, `document.activeElement === document.querySelector('input[name="password"]')`);
      expect(await page.evaluate<string>(`document.querySelector('input[name="code"]').value`)).toBe("");
    } finally {
      await fetch(`${atom.origin}/api/v1/me/ways/${appId}`, {
        method: "DELETE",
        headers: hdrs,
        body: JSON.stringify({ current: stepPassword, code: codeAt(secret, stepOf(Date.now()) + 1) }),
      });
      await atom.kernel.transaction(async tx => {
        const pw = await passwordAtomOf(tx, adaId);
        if (pw !== null) await tx.remove(pw.id);
      });
    }
  }, 30_000);
});
