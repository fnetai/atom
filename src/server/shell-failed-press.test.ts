// UX5, MK10, MK11: forced fast-500 / 404 Chrome checks for Bin confirmation sheets
// (`atoms-bin.tsx`) and `changes.tsx` (`DeleteSheet`), verifying:
// - failed Delete for good / Empty Bin stay open with the error inside and "Try again";
// - a repeated fast failure on "Try again" clears the old sentence (0 px height jump),
//   shows the 100 ms waiting spinner, and presents the error as a new DOM node >= 400 ms after press;
// - a retry that succeeds closes immediately (never delayed to 400 ms);
// - Escape and Cancel work during the 400 ms post-failure hold and a late failure says nothing;
// - 404 on Bin Delete for good closes calmly without "Try again" and refreshes the list.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import type { Id } from "../../contract/model";
import type { Log } from "./serve";
import { digestOf, guardOf } from "./secrets";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, expectFocus, openChrome, requireChromeInCi, resize, showPasswordSignIn, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

const log: Log = { info: () => {}, error: () => {} };
const PASS = "pass-failed-press-test-2026-long";
const PICS_DIR = process.env.FAILED_PRESS_PICS_DIR;

type DeleteMode = "pass" | "500" | "404" | "403";

interface FailedPressProxy {
  origin: string;
  port: number;
  setBinDeleteOne: (mode: DeleteMode) => void;
  setBinEmpty: (mode: DeleteMode) => void;
  setBinList: (mode: DeleteMode) => void;
  setAtomDelete: (mode: DeleteMode) => void;
  setAtomRename: (mode: DeleteMode) => void;
  setHoldMove: (on: boolean) => void;
  releaseMove: () => void;
  moveCount: () => number;
  resetMoveCount: () => void;
  moveHeld: () => number;
  setForceNoBin: (on: boolean) => void;
  stop: () => void;
}

function makeFailedPressProxy(targetPort: () => number): FailedPressProxy {
  let binDeleteOne: DeleteMode = "pass";
  let binEmpty: DeleteMode = "pass";
  let binList: DeleteMode = "pass";
  let atomDelete: DeleteMode = "pass";
  let atomRename: DeleteMode = "pass";
  let holdMove = false;
  let moves = 0;
  const moveWaiters: Array<() => void> = [];
  let forceNoBin = false;
  const wsRelays = new WeakMap<object, { upstream: WebSocket; queue: Array<string | Uint8Array> }>();

  const server = Bun.serve<{ url: string; headers: Record<string, string> }>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/api/v1/watch" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const headers: Record<string, string> = { host: `localhost:${server.port}` };
        for (const name of ["origin", "cookie", "sec-websocket-protocol"]) {
          const val = req.headers.get(name);
          if (val !== null) headers[name] = val;
        }
        const ok = srv.upgrade(req, { data: { url: `ws://127.0.0.1:${targetPort()}${url.pathname}${url.search}`, headers } });
        if (ok) return undefined;
        return new Response("Upgrade failed", { status: 400 });
      }

      if (req.method === "PATCH" && url.pathname.startsWith("/api/v1/atoms/")) {
        if (atomRename === "500") return Response.json({ error: "server.failed" }, { status: 500 });
      }

      if (req.method === "POST" && /^\/api\/v1\/atoms\/[^/]+\/move$/.test(url.pathname)) {
        moves++;
        if (holdMove) {
          await new Promise<void>(resolve => moveWaiters.push(resolve));
        }
      }

      if (req.method === "GET" && url.pathname === "/api/v1/me/bin") {
        if (binList === "500") return Response.json({ error: "server.failed" }, { status: 500 });
      }

      if (req.method === "DELETE") {
        if (url.pathname === "/api/v1/me/bin") {
          if (binEmpty === "500") return Response.json({ error: "server.failed" }, { status: 500 });
          if (binEmpty === "403") return Response.json({ error: "permission.denied" }, { status: 403 });
          if (binEmpty === "404") return Response.json({ error: "atom.not_found" }, { status: 404 });
        } else if (url.pathname.startsWith("/api/v1/me/bin/")) {
          if (binDeleteOne === "500") return Response.json({ error: "server.failed" }, { status: 500 });
          if (binDeleteOne === "403") return Response.json({ error: "permission.denied" }, { status: 403 });
          if (binDeleteOne === "404") return Response.json({ error: "atom.not_found" }, { status: 404 });
        } else if (url.pathname.startsWith("/api/v1/atoms/")) {
          if (forceNoBin && url.searchParams.get("bin") === "required") {
            return Response.json({ error: "bin.not_allowed" }, { status: 400 });
          }
          if (url.searchParams.get("bin") !== "required") {
            if (atomDelete === "500") return Response.json({ error: "server.failed" }, { status: 500 });
            if (atomDelete === "403") return Response.json({ error: "permission.denied" }, { status: 403 });
            if (atomDelete === "404") return Response.json({ error: "atom.not_found" }, { status: 404 });
          }
        }
      }

      const upstream = new URL(`${url.pathname}${url.search}`, `http://127.0.0.1:${targetPort()}`);
      const headers = new Headers(req.headers);
      headers.set("host", `localhost:${server.port}`);
      return fetch(upstream, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        redirect: "manual",
      });
    },
    websocket: {
      open(ws) {
        const { url, headers } = ws.data;
        const queue: Array<string | Uint8Array> = [];
        const upstream = new WebSocket(url, { headers });
        upstream.binaryType = "arraybuffer";
        wsRelays.set(ws, { upstream, queue });
        upstream.onopen = () => {
          for (const frame of queue.splice(0)) upstream.send(frame);
        };
        upstream.onmessage = ev => {
          if (typeof ev.data === "string") ws.send(ev.data);
          else if (ev.data instanceof ArrayBuffer) ws.send(new Uint8Array(ev.data));
        };
        upstream.onclose = ev => {
          const valid = ev.code >= 1000 && ev.code < 5000 && ev.code !== 1005 && ev.code !== 1006 && ev.code !== 1015;
          if (valid) ws.close(ev.code, ev.reason);
          else ws.close();
        };
        upstream.onerror = () => ws.close();
      },
      message(ws, msg) {
        const relay = wsRelays.get(ws);
        if (!relay) return;
        const payload = typeof msg === "string" ? msg : new Uint8Array(msg);
        if (relay.upstream.readyState === WebSocket.OPEN) relay.upstream.send(payload);
        else relay.queue.push(payload);
      },
      close(ws, code, reason) {
        const relay = wsRelays.get(ws);
        if (!relay) return;
        if (relay.upstream.readyState === WebSocket.OPEN || relay.upstream.readyState === WebSocket.CONNECTING) {
          const valid = code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 && code !== 1015;
          if (valid) relay.upstream.close(code, reason);
          else relay.upstream.close();
        }
        wsRelays.delete(ws);
      },
    },
  });

  const port = server.port!;
  return {
    origin: `http://localhost:${port}`,
    port,
    setBinDeleteOne: m => (binDeleteOne = m),
    setBinEmpty: m => (binEmpty = m),
    setBinList: m => (binList = m),
    setAtomDelete: m => (atomDelete = m),
    setAtomRename: m => (atomRename = m),
    setHoldMove: on => {
      holdMove = on;
      if (!on) for (const fn of moveWaiters.splice(0)) fn();
    },
    releaseMove: () => {
      holdMove = false;
      for (const fn of moveWaiters.splice(0)) fn();
    },
    moveCount: () => moves,
    resetMoveCount: () => (moves = 0),
    moveHeld: () => moveWaiters.length,
    setForceNoBin: on => (forceNoBin = on),
    stop: () => {
      for (const fn of moveWaiters.splice(0)) fn();
      server.stop(true);
    },
  };
}

async function nextFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate(
    `new Promise(resolve => { let n = ${count}; const tick = () => (--n <= 0 ? resolve(undefined) : requestAnimationFrame(tick)); requestAnimationFrame(tick); })`,
  );
}

async function savePic(page: Page, name: string): Promise<void> {
  if (!PICS_DIR) return;
  mkdirSync(PICS_DIR, { recursive: true });
  const shot = await page.send("Page.captureScreenshot", { format: "png" });
  await Bun.write(`${PICS_DIR}/${name}.png`, Buffer.from(shot.data, "base64"));
}

async function pressEsc(page: Page): Promise<void> {
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
}

const chrome = chromeOf();
describe("Chrome availability (failed-press retry cue)", () => {
  test("Chrome is present in CI", () => {
    requireChromeInCi(chrome, "shell-failed-press.test.ts: Chrome is required in CI full tier");
  });
});

if (chrome !== null) {
  describe("failed press keeps sheet open and holds repeated retry failures to 400 ms (UX5, MK10, MK11)", () => {
    let atom: Started;
    let proxy: FailedPressProxy;
    let cookie = "";
    let guard = "";
    let dirId = "";

    const apiReq = async (method: string, path: string, body?: unknown) => {
      const headers: Record<string, string> = {
        host: `localhost:${proxy.port}`,
        origin: proxy.origin,
        cookie,
        "x-atom-guard": guard,
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };

    const makeBinnedFile = async (name: string): Promise<Id> => {
      const created = await apiReq("POST", "/api/v1/atoms", {
        parent_id: dirId,
        doc: { name, type: "atom.file.text", text: "hi" },
      });
      expect(created.status).toBe(201);
      const id = (created.data as { id: Id }).id;
      const del = await apiReq("DELETE", `/api/v1/atoms/${id}?bin=required`);
      expect(del.status).toBe(200);
      return (del.data as { bin: Id }).bin;
    };

    const signIn = async (p: Page) => {
      await showPasswordSignIn(p);
      await p.evaluate(`(() => {
        const inputs = document.querySelectorAll(".sign-in form input");
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(inputs[0], "admin@atom.test");
        set(inputs[1], ${JSON.stringify(PASS)});
      })()`);
      await p.press("Sign in");
      expect(await p.until(`Boolean(document.querySelector(".home-title"))`)).toBe(true);
    };

    const openBinDeleteSheet = async (p: Page, name: string) => {
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bin-row")].find(r => r.textContent?.includes(${JSON.stringify(name)}))?.querySelector(".atoms-bin-dots")`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('[role="menuitem"], dialog[open] button')].find(b => b.textContent?.trim() === "Delete for good")`)).toBe(true);
      expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet .button.danger:not([disabled])"))`)).toBe(true);
      await nextFrames(p, 2);
    };

    beforeAll(async () => {
      let targetPort = 0;
      proxy = makeFailedPressProxy(() => targetPort);
      atom = await start(
        testSettings({
          AVIOOS_STORE: ":memory:",
          AVIOOS_PORT: "0",
          AVIOOS_ORIGIN: proxy.origin,
          AVIOOS_HOSTS: `localhost:${proxy.port}`,
        }),
        log,
        { terminal: false },
      );
      targetPort = atom.port;
      const setupRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
        method: "POST",
        headers: { host: `localhost:${proxy.port}`, origin: proxy.origin, "content-type": "application/json" },
        body: JSON.stringify({ code: atom.gate.setup!.code, name: "admin@atom.test", password: PASS }),
      });
      const setupData = (await setupRes.json()) as { user: { id: string } };
      const sess = await atom.kernel.transaction(tx => makeSession(tx, setupData.user.id, "password"));
      cookie = `${atom.gate.cookie}=${sess.token}`;
      guard = guardOf(atom.gate.key, digestOf(sess.token));
      const meData = (await apiReq("GET", "/api/v1/me")).data as { directory: string };
      dirId = meData.directory;
      await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });
    }, 60_000);

    beforeEach(() => {
      proxy.setBinDeleteOne("pass");
      proxy.setBinEmpty("pass");
      proxy.setBinList("pass");
      proxy.setAtomDelete("pass");
      proxy.setAtomRename("pass");
      proxy.setHoldMove(false);
      proxy.resetMoveCount();
      proxy.setForceNoBin(false);
    });

    afterAll(async () => {
      proxy?.stop();
      await atom?.stop();
    });

    test("phone (390x844): Bin Delete for good keeps sheet open, holds repeated 500 to 400 ms with steady height, allows Esc/Cancel, and succeeds without delay", async () => {
      await makeBinnedFile("PhoneBin.txt");
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 390, height: 844, mobile: true }, `document.documentElement.clientHeight === 844`);
        await signIn(p);
        await p.go(`${proxy.origin}/atoms/bin`);
        expect(await p.until(`[...document.querySelectorAll(".atoms-bin-row")].some(r => r.textContent?.includes("PhoneBin.txt"))`)).toBe(true);

        await openBinDeleteSheet(p, "PhoneBin.txt");

        // Fast 500 #1 -> sheet stays open, error inside, primary says "Try again", no outside failure banner.
        proxy.setBinDeleteOne("500");
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        await nextFrames(p, 2);
        const first = await p.evaluate<{ label: string; outsideFail: boolean; height: number }>(`(() => {
          window.__prevErr = document.querySelector('dialog[open] .sheet-line.failure[role="alert"]');
          return {
            label: document.querySelector("dialog[open] .button.danger").textContent.trim(),
            outsideFail: Boolean(document.querySelector(".main .banner.failure")),
            height: Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height),
          };
        })()`);
        expect(first.label).toBe("Try again");
        expect(first.outsideFail).toBe(false);
        await savePic(p, "bin-390-failed");

        // Fast 500 #2 -> error node cleared immediately, spinner visible, height steady, new DOM node >= 400 ms later.
        const tRetry = Date.now();
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`!document.querySelector('dialog[open] .sheet-line.failure[role="alert"]')`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.danger .spinner"))`)).toBe(true);
        const waitHeight = await p.evaluate<number>(`Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height)`);
        expect(waitHeight).toBe(first.height);
        await savePic(p, "bin-390-waiting-again");

        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        const elapsed = Date.now() - tRetry;
        expect(elapsed).toBeGreaterThanOrEqual(380);
        const second = await p.evaluate<{ isNewNode: boolean; height: number; label: string }>(`(() => ({
          isNewNode: document.querySelector('dialog[open] .sheet-line.failure[role="alert"]') !== window.__prevErr,
          height: Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height),
          label: document.querySelector("dialog[open] .button.danger").textContent.trim(),
        }))()`);
        expect(second.isNewNode).toBe(true);
        expect(second.height).toBe(first.height);
        expect(second.label).toBe("Try again");
        await savePic(p, "bin-390-failed-again");

        // Escape during the 400 ms post-failure hold closes immediately and stays silent.
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.danger .spinner"))`)).toBe(true);
        await pressEsc(p);
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        // timer-wait: confirm late failure after Escape does not reopen sheet or show failure banner
        await Bun.sleep(500);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector("dialog[open]"))`)).toBe(false);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".main .banner.failure"))`)).toBe(false);

        // Cancel during the 400 ms post-failure hold closes immediately and stays silent.
        await openBinDeleteSheet(p, "PhoneBin.txt");
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.danger .spinner"))`)).toBe(true);
        await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        // timer-wait: confirm late failure after Cancel does not reopen sheet or show failure banner
        await Bun.sleep(500);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector("dialog[open]"))`)).toBe(false);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".main .banner.failure"))`)).toBe(false);

        // Retry that succeeds closes immediately (never delayed to 400 ms).
        await openBinDeleteSheet(p, "PhoneBin.txt");
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        proxy.setBinDeleteOne("pass");
        const tSuccess = Date.now();
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        expect(Date.now() - tSuccess).toBeLessThan(350);
        expect(await p.until(`![...document.querySelectorAll(".atoms-bin-row")].some(r => r.textContent?.includes("PhoneBin.txt"))`)).toBe(true);

        // 403 on Bin Delete for good is final: primary disappears, cancel says OK, and focus moves to OK.
        await makeBinnedFile("PhoneForbidden.txt");
        await p.go(`${proxy.origin}/atoms/bin`);
        expect(await p.until(`[...document.querySelectorAll(".atoms-bin-row")].some(r => r.textContent?.includes("PhoneForbidden.txt"))`)).toBe(true);
        await openBinDeleteSheet(p, "PhoneForbidden.txt");
        proxy.setBinDeleteOne("403");
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        await nextFrames(p, 2);
        const finalInfo = await p.evaluate<{ hasDanger: boolean; cancelText: string }>(`(() => ({
          hasDanger: Boolean(document.querySelector("dialog[open] .button.danger")),
          cancelText: document.querySelector("dialog[open] .sheet-cancel")?.textContent?.trim() ?? "",
        }))()`);
        expect(finalInfo.hasDanger).toBe(false);
        expect(finalInfo.cancelText).toBe("OK");
        await expectFocus(p, `document.activeElement === document.querySelector("dialog[open] .sheet-cancel")`, {
          label: "OK button focused after Bin 403 final error",
        });
        await savePic(p, "bin-390-403-ok");
      } finally {
        await p.close();
      }
    }, 60_000);

    test("desktop (1280x800): Bin Delete for good 500x2, 404 closes calmly and refreshes, and Empty Bin retries inside sheet", async () => {
      const deskA = await makeBinnedFile("DeskBinA.txt");
      await makeBinnedFile("DeskBinB.txt");
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await p.go(`${proxy.origin}/atoms/bin`);
        expect(await p.until(`[...document.querySelectorAll(".atoms-bin-row")].some(r => r.textContent?.includes("DeskBinA.txt"))`)).toBe(true);

        await openBinDeleteSheet(p, "DeskBinA.txt");
        proxy.setBinDeleteOne("500");
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        await nextFrames(p, 2);
        const height1 = await p.evaluate<number>(`(() => {
          window.__prevDeskErr = document.querySelector('dialog[open] .sheet-line.failure[role="alert"]');
          return Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height);
        })()`);
        await savePic(p, "bin-1280-failed");

        const tRetry = Date.now();
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`!document.querySelector('dialog[open] .sheet-line.failure[role="alert"]')`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.danger .spinner"))`)).toBe(true);
        expect(await p.evaluate<number>(`Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height)`)).toBe(height1);
        await savePic(p, "bin-1280-waiting-again");
        await savePic(p, "bin-1280-waiting-light");

        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        expect(Date.now() - tRetry).toBeGreaterThanOrEqual(380);
        const deskSecond = await p.evaluate<{ isNewNode: boolean; height: number }>(`(() => ({
          isNewNode: document.querySelector('dialog[open] .sheet-line.failure[role="alert"]') !== window.__prevDeskErr,
          height: Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height),
        }))()`);
        expect(deskSecond.isNewNode).toBe(true);
        expect(deskSecond.height).toBe(height1);
        await savePic(p, "bin-1280-failed-again");

        // Capture red button waiting in dark mode (1280x800).
        await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.danger .spinner"))`)).toBe(true);
        await nextFrames(p, 2);
        await savePic(p, "bin-1280-waiting-dark");
        await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);

        // Real 404 on retry (item removed from Bin elsewhere) closes calmly (no "Try again"), announces info, and refreshes list.
        const goneRes = await apiReq("DELETE", `/api/v1/me/bin/${deskA}`);
        expect(goneRes.status).toBe(200);
        proxy.setBinDeleteOne("pass");
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        expect(await p.until(`document.querySelector(".main .banner.info")?.textContent?.includes("no longer in the Bin") === true`)).toBe(true);
        expect(await p.until(`![...document.querySelectorAll(".atoms-bin-row")].some(r => r.textContent?.includes("DeskBinA.txt"))`)).toBe(true);

        // Empty Bin + quiet refresh both failing with 500 keep the visible rows intact after Cancel.
        proxy.setBinEmpty("500");
        proxy.setBinList("500");
        await p.evaluate(`[...document.querySelectorAll(".atoms-bin-pane button")].find(b => b.textContent?.trim() === "Empty Bin").click()`);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet .button.danger:not([disabled])"))`)).toBe(true);
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        expect(await p.evaluate<string>(`document.querySelector("dialog[open] .button.danger").textContent.trim()`)).toBe("Try again");
        await nextFrames(p, 3);
        await p.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".atoms-bin-row")].some(r => r.textContent?.includes("DeskBinB.txt"))`)).toBe(true);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".main .banner.failure"))`)).toBe(false);

        // Empty Bin fast 500 stays open with error inside & "Try again", then succeeds on retry.
        proxy.setBinList("pass");
        proxy.setBinEmpty("500");
        await p.evaluate(`[...document.querySelectorAll(".atoms-bin-pane button")].find(b => b.textContent?.trim() === "Empty Bin").click()`);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet .button.danger:not([disabled])"))`)).toBe(true);
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        expect(await p.evaluate<string>(`document.querySelector("dialog[open] .button.danger").textContent.trim()`)).toBe("Try again");
        proxy.setBinEmpty("pass");
        const tEmpty = Date.now();
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        expect(Date.now() - tEmpty).toBeLessThan(350);
        expect(await p.until(`document.querySelector(".main .banner.info")?.textContent?.includes("now empty") === true`)).toBe(true);
      } finally {
        await p.close();
      }
    }, 60_000);

    test("desktop (1280x800): changes.tsx DeleteSheet holds repeated fast 500 to 400 ms, Escape works during wait, and success is immediate", async () => {
      const created = await apiReq("POST", "/api/v1/atoms", {
        parent_id: dirId,
        doc: { name: "DeleteMe.txt", type: "atom.file.text", text: "bye" },
      });
      expect(created.status).toBe(201);
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await p.go(`${proxy.origin}/atoms`);
        expect(await p.until(`[...document.querySelectorAll('[role="row"]')].some(r => r.textContent?.includes("DeleteMe.txt"))`)).toBe(true);

        const openDeleteFallback = async () => {
          proxy.setForceNoBin(true);
          expect(await clickWhen(p, `[...document.querySelectorAll('[role="row"]')].find(r => r.textContent?.includes("DeleteMe.txt"))`)).toBe(true);
          await p.evaluate(`(() => {
            const row = [...document.querySelectorAll('[role="row"]')].find(r => r.textContent?.includes("DeleteMe.txt"));
            const btn = row.querySelector('button[aria-haspopup="menu"]');
            btn.click();
          })()`);
          expect(await clickWhen(p, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.includes("Move to Bin"))`)).toBe(true);
          expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet .button.danger:not([disabled])"))`)).toBe(true);
          await nextFrames(p, 2);
        };

        await openDeleteFallback();
        proxy.setAtomDelete("500");
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        const h1 = await p.evaluate<number>(`(() => {
          window.__prevDelErr = document.querySelector('dialog[open] .sheet-line.failure[role="alert"]');
          return Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height);
        })()`);
        expect(await p.evaluate<string>(`document.querySelector("dialog[open] .button.danger").textContent.trim()`)).toBe("Try again");

        const tRetry = Date.now();
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`!document.querySelector('dialog[open] .sheet-line.failure[role="alert"]')`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.danger .spinner"))`)).toBe(true);
        expect(await p.evaluate<number>(`Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height)`)).toBe(h1);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        expect(Date.now() - tRetry).toBeGreaterThanOrEqual(380);
        const info = await p.evaluate<{ isNewNode: boolean; height: number }>(`(() => ({
          isNewNode: document.querySelector('dialog[open] .sheet-line.failure[role="alert"]') !== window.__prevDelErr,
          height: Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height),
        }))()`);
        expect(info.isNewNode).toBe(true);
        expect(info.height).toBe(h1);

        // Escape during wait closes cleanly.
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.danger .spinner"))`)).toBe(true);
        await pressEsc(p);
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        // timer-wait: confirm late failure after Escape does not reopen sheet
        await Bun.sleep(500);
        expect(await p.evaluate<boolean>(`Boolean(document.querySelector("dialog[open]"))`)).toBe(false);

        // Reopen, fail once, retry with pass -> immediate close (< 350 ms).
        await openDeleteFallback();
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`Boolean(document.querySelector('dialog[open] .sheet-line.failure[role="alert"]'))`)).toBe(true);
        proxy.setAtomDelete("pass");
        const tSuccess = Date.now();
        await p.evaluate(`document.querySelector("dialog[open] .button.danger").click()`);
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        expect(Date.now() - tSuccess).toBeLessThan(350);
        expect(await p.until(`![...document.querySelectorAll('[role="row"]')].some(r => r.textContent?.includes("DeleteMe.txt"))`)).toBe(true);
      } finally {
        await p.close();
      }
    }, 60_000);

    test("desktop (1280x800): RenameSheet keeps permanent field live region and steady height on 500x2", async () => {
      const created = await apiReq("POST", "/api/v1/atoms", {
        parent_id: dirId,
        doc: { name: "RenameMe.txt", type: "atom.file.text", text: "hi" },
      });
      expect(created.status).toBe(201);
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await p.go(`${proxy.origin}/atoms`);
        expect(await p.until(`[...document.querySelectorAll('[role="row"]')].some(r => r.textContent?.includes("RenameMe.txt"))`)).toBe(true);

        expect(await clickWhen(p, `[...document.querySelectorAll('[role="row"]')].find(r => r.textContent?.includes("RenameMe.txt"))`)).toBe(true);
        await p.evaluate(`(() => {
          const row = [...document.querySelectorAll('[role="row"]')].find(r => r.textContent?.includes("RenameMe.txt"));
          row.querySelector('button[aria-haspopup="menu"]').click();
        })()`);
        expect(await clickWhen(p, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.includes("Rename"))`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] input"))`)).toBe(true);
        await p.evaluate(`(() => {
          const el = document.querySelector("dialog[open] input");
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "Renamed.txt");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          window.__liveFieldErr = document.querySelector("dialog[open] .field-error");
        })()`);

        proxy.setAtomRename("500");
        await p.evaluate(`document.querySelector("dialog[open] .button.primary").click()`);
        expect(await p.until(`document.querySelector("dialog[open] .field-error")?.textContent?.trim().length > 0`)).toBe(true);
        await nextFrames(p, 2);
        const h1 = await p.evaluate<number>(`Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height)`);
        expect(await p.evaluate<string>(`document.querySelector("dialog[open] .button.primary").textContent.trim()`)).toBe("Try again");
        expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] .field-error") === window.__liveFieldErr`)).toBe(true);

        const tRetry = Date.now();
        await p.evaluate(`document.querySelector("dialog[open] .button.primary").click()`);
        expect(await p.until(`document.querySelector("dialog[open] .field-error-held") !== null`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.primary .spinner"))`)).toBe(true);
        expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] .field-error") === window.__liveFieldErr`)).toBe(true);
        expect(await p.evaluate<number>(`Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height)`)).toBe(h1);

        expect(await p.until(`document.querySelector("dialog[open] .field-error-held") === null && document.querySelector("dialog[open] .field-error")?.textContent?.trim().length > 0`)).toBe(true);
        expect(Date.now() - tRetry).toBeGreaterThanOrEqual(380);
        expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] .field-error") === window.__liveFieldErr`)).toBe(true);
        expect(await p.evaluate<number>(`Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height)`)).toBe(h1);
      } finally {
        await p.close();
      }
    }, 60_000);

    test("desktop (1280x800): MoveSheet keeps in-flight move alive when tapping a folder row (one request, Banner shown)", async () => {
      const destA = await apiReq("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "MoveDestA", type: "atom.folder" } });
      expect(destA.status).toBe(201);
      const destB = await apiReq("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "MoveDestB", type: "atom.folder" } });
      expect(destB.status).toBe(201);
      const mover = await apiReq("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "MoveItem.txt", type: "atom.file.text", text: "move" } });
      expect(mover.status).toBe(201);
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await p.go(`${proxy.origin}/atoms`);
        expect(await p.until(`[...document.querySelectorAll('[role="row"]')].some(r => r.textContent?.includes("MoveItem.txt"))`)).toBe(true);

        expect(await clickWhen(p, `[...document.querySelectorAll('[role="row"]')].find(r => r.textContent?.includes("MoveItem.txt"))`)).toBe(true);
        await p.evaluate(`(() => {
          const row = [...document.querySelectorAll('[role="row"]')].find(r => r.textContent?.includes("MoveItem.txt"));
          row.querySelector('button[aria-haspopup="menu"]').click();
        })()`);
        expect(await clickWhen(p, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.includes("Move to"))`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .sheet"))`)).toBe(true);

        // Open MoveDestA and wait until atom.create resolves so Move here is enabled.
        expect(await clickWhen(p, `[...document.querySelectorAll("dialog[open] .row")].find(r => r.textContent?.includes("MoveDestA"))`)).toBe(true);
        expect(await p.until(`document.querySelector("dialog[open] .move-heading")?.textContent?.includes("MoveDestA") === true`)).toBe(true);
        expect(await p.until(`document.querySelector("dialog[open] .button.primary")?.disabled === false`)).toBe(true);

        // Start a slow move and try navigating up while in flight.
        proxy.setHoldMove(true);
        proxy.resetMoveCount();
        await p.evaluate(`document.querySelector("dialog[open] .button.primary").click()`);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] .button.primary .spinner"))`)).toBe(true);
        expect(proxy.moveHeld()).toBe(1);

        // Tap Back to parent folder while in flight: must NOT abort the move.
        await p.evaluate(`document.querySelector("dialog[open] .move-up")?.click()`);
        await nextFrames(p, 2);
        expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] .move-heading")?.textContent?.includes("MoveDestA") === true`)).toBe(true);

        // Release the move -> sheet closes, Banner shown, exactly one request sent.
        proxy.releaseMove();
        expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
        expect(await p.until(`document.querySelector(".moved-banner")?.textContent?.includes("Moved to") === true`)).toBe(true);
        expect(proxy.moveCount()).toBe(1);
      } finally {
        await p.close();
      }
    }, 60_000);
  });
}
