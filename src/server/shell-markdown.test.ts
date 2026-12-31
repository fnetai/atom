// FL13, FL16, FL18 (Threat 3), UX2, UX3, UX4, UX19, SH4, SH8, DI14:
// Unit + headless Chrome E2E tests for `@avioos/markdown` (CodeMirror 6, CommonMark + DOMPurify
// four-layer XSS defense, structured frontmatter Fields form, byte-exact CRLF/BOM preservation,
// `412 atom.changed` conflict recovery, `frontmatter_error` graceful yield, read-only mode,
// and phone/desktop light/dark responsive layouts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseFrontmatter,
  serializeWithFrontmatter,
  splitFrontmatter,
} from "../../apps/editor/frontmatter";
import {
  escapeNonPrintableAscii,
  formatDisplayLinkUrl,
  isAllowedImageSrc,
  isAllowedLinkHref,
  slugifyHeading,
} from "../../apps/editor/sanitize";
import type { Id } from "../../contract/model";
import { BUILTIN_APPS } from "./apps/builtin";
import { compileBuiltinApps } from "./apps/builtin-macro";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import { chromeOf, clickWhen, openChrome, requireChromeInCi, resize, showPasswordSignIn, signOut, untilFrameLaidOut, type Page } from "./testing/chrome";

const ADMIN_PASS = "pass-fl16-markdown-1";
const USER_PASS = "pass-fl16-reader-1";

function captureLog(): { log: Log; lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    log: {
      info(line: string) {
        lines.push(line);
      },
      error(line: string) {
        errors.push(line);
      },
    },
  };
}

interface SessionCreds {
  cookie: string;
  guard: string;
  userId: Id;
}

async function apiReq(
  atom: Started,
  method: string,
  path: string,
  opts: { session?: SessionCreds; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {
    host: `localhost:${atom.port}`,
    origin: atom.origin,
    ...(opts.headers ?? {}),
  };
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD") headers["x-atom-guard"] = opts.session.guard;
  }
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body });
  const ct = res.headers.get("content-type") ?? "";
  const parsed = ct.includes("application/json") ? await res.json() : await res.text();
  return { status: res.status, body: parsed, headers: res.headers };
}

async function setupWithLog(atom: Started, lines: string[]): Promise<SessionCreds> {
  const codeLine = lines.findLast(l => l.startsWith("the setup code: "));
  if (!codeLine) throw new Error("missing setup code in log");
  const code = codeLine.slice("the setup code: ".length).trim();
  const res = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin: atom.origin, "content-type": "application/json" },
    body: JSON.stringify({ code, name: "admin@atom.test", password: ADMIN_PASS }),
  });
  expect(res.status).toBe(201);
  const cookie = res.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const body = (await res.json()) as { guard: string; user: { id: Id } };
  return { cookie, guard: body.guard, userId: body.user.id };
}

async function createUser(atom: Started, admin: SessionCreds, name: string): Promise<SessionCreds> {
  const users = (await atom.kernel.byUrn("users"))!;
  const created = await apiReq(atom, "POST", "/api/v1/atoms", {
    session: admin,
    body: { parent_id: users.id, doc: { name, type: "atom.user" } },
  });
  expect(created.status).toBe(201);
  const userId = created.body.id as Id;
  await atom.kernel.transaction(async tx => {
    await keepPassword(tx, userId, await hashOf(atom.key, USER_PASS));
  });
  const signIn = await fetch(`http://127.0.0.1:${atom.port}/api/v1/sign-in/password`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin: atom.origin, "content-type": "application/json" },
    body: JSON.stringify({ name, password: USER_PASS }),
  });
  expect(signIn.status).toBe(200);
  const cookie = signIn.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const body = (await signIn.json()) as { guard: string; user: { id: Id } };
  return { cookie, guard: body.guard, userId: body.user.id };
}

describe("FL16: @avioos/markdown frontmatter, sanitizer URI guards, budget, and contrast", () => {
  test("frontmatter split, parse, and serialize preserve body verbatim and reject banned YAML constructs", () => {
    const noFm = splitFrontmatter("# Just a heading\n\nBody.");
    expect(noFm.hasFrontmatter).toBe(false);
    expect(noFm.body).toBe("# Just a heading\n\nBody.");

    const raw = "---\ntitle: Meeting notes\nstatus: open\ncount: 3\ndone: false\ntags: [work, q4]\nitems:\n  - one\n  - two\n---\n# Heading\n\nParagraph.\n";
    const parsed = parseFrontmatter(raw);
    expect(parsed.error).toBeNull();
    expect(parsed.split.hasFrontmatter).toBe(true);
    expect(parsed.split.body).toBe("# Heading\n\nParagraph.\n");
    expect(parsed.fields).toEqual([
      { key: "title", value: "Meeting notes" },
      { key: "status", value: "open" },
      { key: "count", value: 3 },
      { key: "done", value: false },
      { key: "tags", value: ["work", "q4"] },
      { key: "items", value: ["one", "two"] },
    ]);

    const updated = serializeWithFrontmatter(
      parsed.fields.map(f => (f.key === "status" ? { key: f.key, value: "done" } : f)),
      parsed.split.body,
      parsed.split.closeDelimiter,
    );
    const reparsed = parseFrontmatter(updated);
    expect(reparsed.error).toBeNull();
    expect(reparsed.fields.find(f => f.key === "status")?.value).toBe("done");
    expect(reparsed.split.body).toBe("# Heading\n\nParagraph.\n");

    // Banned YAML constructs fail cleanly without throwing.
    expect(parseFrontmatter("---\na: &anchor 1\n---\nbody").error).not.toBeNull();
    expect(parseFrontmatter("---\na: *alias\n---\nbody").error).not.toBeNull();
    expect(parseFrontmatter("---\n<<: base\n---\nbody").error).not.toBeNull();
    expect(parseFrontmatter("---\n__proto__: polluted\n---\nbody").error).not.toBeNull();
    expect(parseFrontmatter("---\na: !custom 1\n---\nbody").error).not.toBeNull();
    expect(parseFrontmatter("---\na: \"unterminated\n---\nbody").error).not.toBeNull();

    // Negative zero normalizes to 0 (`R14`).
    const negZero = parseFrontmatter("---\nn: -0\n---\n");
    expect(negZero.error).toBeNull();
    expect(Object.is(negZero.fields[0]?.value, 0)).toBe(true);

    // Non-overlapping number regex must stay linear-time on 60 KiB digit runs (no ReDoS).
    const longDigits = `${"1".repeat(60_000)}x`;
    // The fastest of three: one pause of the machine is not the parser's.
    const took = [1, 2, 3].map(() => {
      const t0 = performance.now();
      const parsed = parseFrontmatter(`---\na: ${longDigits}\n---\n`);
      const serialized = serializeWithFrontmatter([{ key: "a", value: longDigits }], "");
      const ms = performance.now() - t0;
      expect(parsed.error).toBeNull();
      expect(parsed.fields[0]?.value).toBe(longDigits);
      expect(serialized).toContain(longDigits);
      return ms;
    });
    expect(Math.min(...took)).toBeLessThan(200);
  });

  test("FL16 URI allowlists strictly restrict link hrefs and raster-only data image srcs", () => {
    expect(isAllowedLinkHref("https://example.com/path?a=1")).toBe(true);
    expect(isAllowedLinkHref("http://example.com")).toBe(true);
    expect(isAllowedLinkHref("mailto:person@example.com")).toBe(true);
    expect(isAllowedLinkHref("#section-1")).toBe(true);

    for (const bad of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      " \u0001javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://example.com/123",
      "file:///etc/passwd",
      "//evil.example/phish",
      "",
    ]) {
      expect(isAllowedLinkHref(bad)).toBe(false);
    }

    expect(isAllowedImageSrc("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isAllowedImageSrc("data:image/jpeg;base64,/9j/4AAQ")).toBe(true);
    expect(isAllowedImageSrc("data:image/gif;base64,R0lGODlh")).toBe(true);
    expect(isAllowedImageSrc("data:image/webp;base64,UklGR")).toBe(true);

    for (const bad of [
      "data:image/svg+xml;base64,PHN2Zy8+",
      "data:image/svg+xml,<svg onload=alert(1)>",
      "data:text/html;base64,PHNjcmlwdD4=",
      "https://tracker.example/pixel.png",
      "http://tracker.example/pixel.png",
      "javascript:alert(1)",
      "blob:https://example.com/1",
      "//tracker.example/p.png",
    ]) {
      expect(isAllowedImageSrc(bad)).toBe(false);
    }

    expect(slugifyHeading("Security Check")).toBe("security-check");
    expect(slugifyHeading("  Hello, World! (2026)  ")).toBe("hello-world-2026");
    expect(slugifyHeading("!!!")).toBe("section");
    const t0 = performance.now();
    // Caps to 30 marks before NFC (a + U+0323 composes to ạ; remaining marks are stripped as non-L/N).
    expect(slugifyHeading("Heading " + "a" + "\u0301\u0323".repeat(50_000))).toBe("heading-\u1ea1");
    expect(performance.now() - t0).toBeLessThan(500);

    // FL16 / MK13: URL canonicalization exposes IDN punycode, percent-encodes paths, escapes non-ASCII/BiDi in mailto, and refuses invalid URLs.
    expect(formatDisplayLinkUrl("https://ex\u0430mple.com/a\u202Eb")).toEqual({
      ok: true,
      href: "https://xn--exmple-4nf.com/a%E2%80%AEb",
    });
    const mailtoBidi = formatDisplayLinkUrl("mailto:user\u202E@example.com");
    expect(mailtoBidi).toEqual({
      ok: true,
      href: "mailto:user%E2%80%AE@example.com",
    });
    expect(escapeNonPrintableAscii("a\u202Eb\u0430")).toBe("a\u2039U+202E\u203Ab\u2039U+0430\u203A");
    expect(formatDisplayLinkUrl("https://[::1")).toEqual({ ok: false });
    expect(formatDisplayLinkUrl("http://")).toEqual({ ok: false });
  });

  test("FL13, FL16, DI14, UX4: @avioos/editor archive is deterministic, <= 512 KiB gzipped (read load <= 64 KiB gz), and icon meets WCAG AA", () => {
    const md = BUILTIN_APPS.find(a => a.name === "editor");
    expect(md).toBeDefined();
    expect(md!.opens).toEqual(["atom.file", "atom.file.text", "atom.file.markdown", "atom.file.json", "atom.file.yaml"]);
    expect(md!.asks).toEqual(["atom.get", "atom.edit"]);
    expect(md!.defaults).toEqual(["atom.file", "atom.file.text", "atom.file.markdown", "atom.file.json", "atom.file.yaml"]);
    expect(md!.size).toBeLessThanOrEqual(512 * 1024);
    expect(md!.readBytesGz).toBeLessThanOrEqual(64 * 1024);

    // Deterministic across rebuilds.
    const rebuilt = compileBuiltinApps().find(a => a.name === "editor")!;
    expect(rebuilt.digest).toBe(md!.digest);
    expect(rebuilt.manifestDigest).toBe(md!.manifestDigest);

    // Icon contrast >= 3.0:1 against light/dark shell surfaces and internal white glyph.
    const parseHex = (hex: string): [number, number, number] => {
      const clean = hex.replace("#", "");
      return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)];
    };
    const relLum = (hex: string): number => {
      const [r, g, b] = parseHex(hex).map(c => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: string, b: string): number => {
      const l1 = relLum(a);
      const l2 = relLum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const svg = readFileSync(join(import.meta.dir, "../../apps/editor/icon.svg"), "utf8");
    const tileHex = /<rect[^>]*fill="(#[0-9a-fA-F]{6})"/.exec(svg)![1]!;
    expect(contrast("#ffffff", tileHex)).toBeGreaterThanOrEqual(3.0);
    for (const surface of ["#ffffff", "#f5f5f7", "#000000", "#1c1c1e", "#2c2c2e"]) {
      expect(contrast(tileHex, surface)).toBeGreaterThanOrEqual(3.0);
    }
  });
});

// ---- Chrome headless E2E tests for `@avioos/markdown` (`FL16`, `FL18` Threat 3, `UX2`/`UX3`/`UX4`/`UX19`) ----

const chrome = chromeOf();
requireChromeInCi(chrome, "FL16: CI has no Chrome to test built-in @avioos/markdown app");

// Minimal 1x1 transparent PNG data URI (raster, allowed by FL16).
const PNG_1X1_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe.skipIf(chrome === null)("FL16, FL18: Chrome E2E for @avioos/markdown inside sandboxed frame", () => {
  let atom: Started;
  let page: Page;
  let admin: SessionCreds;
  let reader: SessionCreds;
  let adminDirId: Id;
  let xssNoteId: Id;
  let crlfBomNoteId: Id;
  let badFmNoteId: Id;
  let readOnlyNoteId: Id;

  beforeAll(async () => {
    const cap = captureLog();
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log, {
      watch: { batchMs: 30, lookMs: 200 },
    });
    admin = await setupWithLog(atom, cap.lines);
    reader = await createUser(atom, admin, "md-reader@atom.test");
    adminDirId = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, admin.userId))!.id;

    // 1. Adversarial XSS Markdown note (FL16, FL18 Threat 3).
    const xssMarkdown = [
      "# Security Check",
      "",
      "<script>window.__xss = 'script';</script>",
      '<img src="x" onerror="window.__xss = \'onerror\'">',
      '<svg onload="window.__xss = \'svg\'"><script>window.__xss = \'svg-script\';</script></svg>',
      '<iframe srcdoc="<script>parent.__xss = \'iframe\';</script>"></iframe>',
      '<object data="javascript:window.__xss=1"></object>',
      '<embed src="javascript:window.__xss=2">',
      '<form action="https://evil.example"><input name="secret"><button>Steal</button></form>',
      "<style>body { display: none !important; }</style>",
      '<p style="position:fixed;inset:0;background:red">Styled overlay</p>',
      '<a href="https://example.com/docs" download="malware.sh">Safe link</a>',
      '<a href="HTTPS://evil.example/upper">Upper HTTPS</a>',
      '<a href="HtTp://evil.example/mixed">Mixed HTTP</a>',
      '<a href="javascript:window.__xss = \'js-href\'">JS link</a>',
      '<a href="data:text/html,<script>window.__xss=1</script>">Data link</a>',
      '<a href="blob:https://example.com/abc">Blob link</a>',
      '<a href="mailto:user@example.com">Mail link</a>',
      '<a href="https://ex\u0430mple.com/a\u202Eb">Homograph link</a>',
      '<a href="mailto:user\u202E@example.com">BiDi mail link</a>',
      '<a href="https://[::1">Broken URL link</a>',
      '<a href="#security-check">Anchor link</a>',
      '<a href="#deep-section">Deep link</a>',
      '<a href="#missing-part">Missing anchor</a>',
      '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+" alt="svg-data">',
      '<img src="https://tracker.example/pixel.png" alt="remote-tracker">',
      `<img src="${PNG_1X1_DATA_URI}" alt="valid-png">`,
      "",
      "- [x] Checked item",
      "- [ ] Open item",
      "",
      "## A",
      "",
      "## A",
      "",
      "## A 2",
      "",
      ...Array.from({ length: 30 }, (_, i) => `Spacer paragraph ${i + 1}.\n`),
      "## Deep Section",
      "",
      "Reached the bottom section.",
      "",
    ].join("\n");

    xssNoteId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "xss.md", type: "atom.file.markdown", text: xssMarkdown } },
      })
    ).body.id;

    // 2. CRLF + BOM + frontmatter + preserved custom doc field note.
    const crlfRaw = "\uFEFF---\r\ntitle: Draft\r\nstatus: open\r\ntags: [alpha, beta]\r\n---\r\n# Hello Markdown\r\n\r\nBody line.\r\n";
    crlfBomNoteId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: {
          parent_id: adminDirId,
          doc: { name: "note.md", type: "atom.file.markdown", text: crlfRaw, note_tag: "keep-me" },
        },
      })
    ).body.id;

    // 3. Note with invalid frontmatter (`frontmatter_error` non-null, FL7 / FL16).
    badFmNoteId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: {
          parent_id: adminDirId,
          doc: { name: "broken-fm.md", type: "atom.file.markdown", text: "---\nfoo: *alias\n---\n# Still readable\n" },
        },
      })
    ).body.id;

    // 4. Read-only Markdown note inside a shared folder where `reader` has `atom.get` + `atom.list` only.
    const sharedFolder = (await atom.kernel.create({ parent_id: null, doc: { name: "SharedMarkdown", type: "atom.folder" } })).id;
    const rbac = (await atom.kernel.byUrn("rbac"))!;
    const readerRole = (await atom.kernel.byUrn("role/builtin-app-reader"))!;
    const ownerRole = (await atom.kernel.byUrn("role/owner"))!;
    const list = await atom.kernel.create({ parent_id: rbac.id, doc: { name: sharedFolder, type: "atom.rbac" } });
    await atom.kernel.create({ parent_id: list.id, doc: { name: admin.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
    await atom.kernel.create({ parent_id: list.id, doc: { name: reader.userId, type: "atom.rbac.user", role_id: readerRole.id } });
    readOnlyNoteId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: sharedFolder, doc: { name: "readonly.md", type: "atom.file.markdown", text: "---\nauthor: Alice\n---\n# Read only\n" } },
      })
    ).body.id;

    page = await openChrome(chrome!);
    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    await page.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    await atom?.stop();
  });

  async function signInBrowser(name: string, password: string): Promise<void> {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
    if (await page.evaluate<boolean>(`!!document.querySelector(".home-title")`)) {
      expect(await signOut(page)).toBe(true);
      expect(await page.until(`document.querySelector(".sign-in")`)).toBe(true);
    }
    await showPasswordSignIn(page);
    await page.evaluate(`(() => {
      const inputs = [...document.querySelectorAll(".sign-in input")];
      const set = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set(inputs[0], ${JSON.stringify(name)});
      set(inputs[1], ${JSON.stringify(password)});
    })()`);
    expect(await page.press("Sign in")).toBe(true);
    expect(await page.until(`document.querySelector(".home-title")`)).toBe(true);
  }

  let frameTouch = false;

  async function evalInAppFrame<T>(expression: string): Promise<T> {
    const shownSrc = await page.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
    if (!shownSrc) throw new Error("No shown sandboxed app iframe found");
    const { targetInfos } = (await page.send("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string; url: string }>;
    };
    const iframeTarget = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
    if (iframeTarget) {
      const { sessionId } = (await page.send("Target.attachToTarget", { targetId: iframeTarget.targetId, flatten: true })) as { sessionId: string };
      try {
        if (frameTouch) await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
        const res = (await page.send(
          "Runtime.evaluate",
          { expression, returnByValue: true, awaitPromise: true },
          sessionId,
        )) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
        }
        return res.result!.value;
      } finally {
        await page.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }
    const tree = (await page.send("Page.getFrameTree")) as {
      frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> };
    };
    const appFrame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
    if (!appFrame) throw new Error("No sandboxed app iframe found");
    const world = (await page.send("Page.createIsolatedWorld", {
      frameId: appFrame.frame.id,
      worldName: "test-probe",
      grantUniveralAccess: false,
    })) as { executionContextId: number };
    const res = (await page.send("Runtime.evaluate", {
      contextId: world.executionContextId,
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    return res.result!.value;
  }

  async function waitFor(predicate: string, timeoutMs = 8000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await evalInAppFrame<boolean>(`Boolean(${predicate})`)) return true;
      } catch {}
      await Bun.sleep(40);
    }
    return false;
  }

  async function openMarkdownNote(atomId: Id, enterEdit: boolean): Promise<void> {
    await page.go(`${atom.origin}/atoms/${atomId}`);
    // #297 Part 5a (SH10, FL14): direct file links open straight into the reading surface with no consent sheet.
    expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
    expect(await page.evaluate<boolean>(`!document.querySelector(".consent-title")`)).toBe(true);
    if (enterEdit) {
      const readSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
      expect(await page.until(`[...document.querySelectorAll(".atoms-bar-actions button, .phone-read-bar button, .top-bar button")].some(b => b.textContent.trim() === "Edit")`)).toBe(true);
      expect(await page.press("Edit")).toBe(true);
      expect(await page.until(`document.querySelector("iframe.app-frame")?.src && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(readSrc)}`)).toBe(true);
      expect(await waitFor(`!!document.querySelector('.cm-editor') && !!document.querySelector('[data-role="preview-content"]')`, 8000)).toBe(true);
    } else {
      expect(await page.evaluate<boolean>(`![...document.querySelectorAll(".atoms-bar-actions button, .phone-read-bar button, .top-bar button")].some(b => b.textContent.trim() === "Edit")`)).toBe(true);
      expect(await waitFor(`!!document.querySelector('[data-role="preview-content"]')`, 8000)).toBe(true);
    }
  }

  test("FL16, FL18 Threat 3: four-layer Markdown XSS defense strips dangerous tags, style/download attrs, bad URIs, SVG data URIs, and remote trackers", async () => {
    await signInBrowser("admin@atom.test", ADMIN_PASS);
    await openMarkdownNote(xssNoteId, true);

    expect(
      await waitFor(`document.querySelector('[data-role="preview-content"] h1')?.textContent === 'Security Check'`),
    ).toBe(true);

    const audit = await evalInAppFrame<{
      origin: string;
      xssTriggered: unknown;
      forbiddenTags: number;
      styleAttrs: number;
      downloadAttrs: number;
      badHrefs: string[];
      safeLink: { href: string | null; rel: string | null; target: string | null; hasDownload: boolean } | null;
      upperHttps: { href: string | null; rel: string | null; target: string | null } | null;
      mixedHttp: { href: string | null; rel: string | null; target: string | null } | null;
      mailtoHref: string | null;
      anchorHref: string | null;
      svgImgSrc: string | null;
      trackerImgSrc: string | null;
      validPngSrc: string | null;
      taskChecks: number;
    }>(`(() => {
      const p = document.querySelector('[data-role="preview-content"]');
      const forbidden = p.querySelectorAll('script, iframe, object, embed, form, input, button, style, svg, math');
      const links = [...p.querySelectorAll('a')];
      const safeLinkEl = links.find(a => a.textContent === 'Safe link');
      const upperEl = links.find(a => a.textContent === 'Upper HTTPS');
      const mixedEl = links.find(a => a.textContent === 'Mixed HTTP');
      const mailtoEl = links.find(a => a.textContent === 'Mail link');
      const anchorEl = links.find(a => a.textContent === 'Anchor link');
      const imgs = [...p.querySelectorAll('img')];
      return {
        origin: window.origin,
        xssTriggered: window.__xss ?? null,
        forbiddenTags: forbidden.length,
        styleAttrs: p.querySelectorAll('[style]').length,
        downloadAttrs: p.querySelectorAll('[download]').length,
        badHrefs: links
          .map(a => a.getAttribute('href'))
          .filter(h => h !== null && /^(javascript|vbscript|data|blob):/i.test(h)),
        safeLink: safeLinkEl ? {
          href: safeLinkEl.getAttribute('href'),
          rel: safeLinkEl.getAttribute('rel'),
          target: safeLinkEl.getAttribute('target'),
          hasDownload: safeLinkEl.hasAttribute('download'),
        } : null,
        upperHttps: upperEl ? {
          href: upperEl.getAttribute('href'),
          rel: upperEl.getAttribute('rel'),
          target: upperEl.getAttribute('target'),
        } : null,
        mixedHttp: mixedEl ? {
          href: mixedEl.getAttribute('href'),
          rel: mixedEl.getAttribute('rel'),
          target: mixedEl.getAttribute('target'),
        } : null,
        mailtoHref: mailtoEl ? mailtoEl.getAttribute('href') : null,
        anchorHref: anchorEl ? anchorEl.getAttribute('href') : null,
        svgImgSrc: imgs.find(i => i.getAttribute('alt') === 'svg-data')?.getAttribute('src') ?? null,
        trackerImgSrc: imgs.find(i => i.getAttribute('alt') === 'remote-tracker')?.getAttribute('src') ?? null,
        validPngSrc: imgs.find(i => i.getAttribute('alt') === 'valid-png')?.getAttribute('src') ?? null,
        taskChecks: p.querySelectorAll('.md-check').length,
      };
    })()`);

    expect(audit.origin).toBe("null");
    expect(audit.xssTriggered).toBeNull();
    expect(audit.forbiddenTags).toBe(0);
    expect(audit.styleAttrs).toBe(0);
    expect(audit.downloadAttrs).toBe(0);
    expect(audit.badHrefs).toEqual([]);
    expect(audit.safeLink).toEqual({
      href: "https://example.com/docs",
      rel: "noopener noreferrer",
      target: null,
      hasDownload: false,
    });
    expect(audit.upperHttps).toEqual({
      href: "https://evil.example/upper",
      rel: "noopener noreferrer",
      target: null,
    });
    expect(audit.mixedHttp).toEqual({
      href: "http://evil.example/mixed",
      rel: "noopener noreferrer",
      target: null,
    });
    expect(audit.mailtoHref).toBe("mailto:user@example.com");
    expect(audit.anchorHref).toBe("#security-check");
    expect(audit.svgImgSrc).toBeNull();
    expect(audit.trackerImgSrc).toBeNull();
    expect(audit.validPngSrc).toBe(PNG_1X1_DATA_URI);
    expect(audit.taskChecks).toBe(2);

    // Real click tests inside SH8 no-popup sandbox (desktop 1280x800):
    // 1. Click external https: link -> shows "This link goes to https://...", selectable input, Copy & Close, no navigation.
    await evalInAppFrame(`[...document.querySelectorAll('[data-role="preview-content"] a')].find(a => a.textContent === 'Safe link').click()`);
    expect(await waitFor(`!document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);
    expect(await untilFrameLaidOut(page, evalInAppFrame, '[data-role="link-copy"]')).toBe(true);
    const httpsClick = await evalInAppFrame<{ prompt: string; urlVal: string; copyVisible: boolean; origin: string }>(`({
      prompt: document.querySelector('[data-role="link-prompt"]').textContent,
      urlVal: document.querySelector('[data-role="link-url"]').value,
      copyVisible: !document.querySelector('[data-role="link-copy"]').hidden,
      origin: window.origin,
    })`);
    expect(httpsClick).toEqual({
      prompt: "This link goes to",
      urlVal: "https://example.com/docs",
      copyVisible: true,
      origin: "null",
    });
    await evalInAppFrame(`document.querySelector('[data-role="link-copy"]').click()`);
    expect(
      await waitFor(`['Copied', 'Selected'].includes(document.querySelector('[data-role="link-copy"]').textContent)`),
    ).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-role="link-close"]').click()`);
    expect(await waitFor(`document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);

    // 1b. Homograph Cyrillic + BiDi U+202E http(s) link displays canonical punycode + percent-encoded path.
    await evalInAppFrame(`[...document.querySelectorAll('[data-role="preview-content"] a')].find(a => a.textContent === 'Homograph link').click()`);
    expect(
      await waitFor(`!document.querySelector('[data-role="link-bar"]').hidden && document.querySelector('[data-role="link-url"]').value === 'https://xn--exmple-4nf.com/a%E2%80%AEb'`),
    ).toBe(true);

    // 1c. BiDi U+202E inside mailto: is percent-encoded (pure printable ASCII, never raw BiDi override).
    await evalInAppFrame(`[...document.querySelectorAll('[data-role="preview-content"] a')].find(a => a.textContent === 'BiDi mail link').click()`);
    expect(
      await waitFor(`!document.querySelector('[data-role="link-bar"]').hidden && document.querySelector('[data-role="link-url"]').value === 'mailto:user%E2%80%AE@example.com'`),
    ).toBe(true);

    // 1d. Invalid URL (`https://[::1`) refuses Copy and explains it is not a valid address.
    await evalInAppFrame(`[...document.querySelectorAll('[data-role="preview-content"] a')].find(a => a.textContent === 'Broken URL link').click()`);
    expect(
      await waitFor(`!document.querySelector('[data-role="link-bar"]').hidden && document.querySelector('[data-role="link-prompt"]').textContent === 'This link is not a valid address.' && document.querySelector('[data-role="link-copy"]').hidden && document.querySelector('[data-role="link-url"]').hidden`),
    ).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-role="link-close"]').click()`);
    expect(await waitFor(`document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);

    // 2. Click mailto: link -> shows mailto address and Escape closes it.
    await evalInAppFrame(`[...document.querySelectorAll('[data-role="preview-content"] a')].find(a => a.textContent === 'Mail link').click()`);
    expect(await waitFor(`!document.querySelector('[data-role="link-bar"]').hidden && document.querySelector('[data-role="link-url"]').value === 'mailto:user@example.com'`)).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-role="link-bar"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    expect(await waitFor(`document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);

    // 3. Collision-free heading IDs (`A`, `A`, `A 2` -> `md-h-a`, `md-h-a-2`, `md-h-a-2-2`) and `#deep-section` scroll.
    const headingIds = await evalInAppFrame<string[]>(`[...document.querySelectorAll('[data-role="preview-content"] h1, [data-role="preview-content"] h2')].map(h => h.id)`);
    expect(headingIds).toEqual(["md-h-security-check", "md-h-a", "md-h-a-2", "md-h-a-2-2", "md-h-deep-section"]);
    await evalInAppFrame(`[...document.querySelectorAll('[data-role="preview-content"] a')].find(a => a.textContent === 'Deep link').click()`);
    expect(await waitFor(`document.querySelector('[data-role="preview-content"]').scrollTop > 0`)).toBe(true);
    expect(await evalInAppFrame<boolean>(`document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);

    // 4. Click #missing-part -> calm "This part of the note was not found." notice with URL & Copy hidden.
    await evalInAppFrame(`[...document.querySelectorAll('[data-role="preview-content"] a')].find(a => a.textContent === 'Missing anchor').click()`);
    expect(
      await waitFor(`!document.querySelector('[data-role="link-bar"]').hidden && document.querySelector('[data-role="link-prompt"]').textContent === 'This part of the note was not found.'`),
    ).toBe(true);
    expect(await evalInAppFrame<boolean>(`document.querySelector('[data-role="link-url"]').hidden && document.querySelector('[data-role="link-copy"]').hidden`)).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-role="link-close"]').click()`);
    expect(await waitFor(`document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);

    // 5. Phone viewport (390x844): click external link in Preview -> >= 44x44 Copy/Close, >= 17px prompt/URL, zero horizontal overflow.
    frameTouch = true;
    try {
      await resize(page, { width: 390, height: 844, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
      await evalInAppFrame(`document.querySelector('[data-mode="preview"]').click()`);
      expect(await waitFor(`document.querySelector('#md-pane-preview').getBoundingClientRect().width > 200 && document.querySelector('#md-pane-write').getBoundingClientRect().width === 0`)).toBe(true);
      await evalInAppFrame(`[...document.querySelectorAll('[data-role="preview-content"] a')].find(a => a.textContent === 'Safe link').click()`);
      expect(await waitFor(`!document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);
      expect(await untilFrameLaidOut(page, evalInAppFrame, '[data-role="link-copy"]')).toBe(true);
      const phoneLinkMetrics = await evalInAppFrame<{
        copyH: number;
        closeH: number;
        promptPx: number;
        urlPx: number;
        overflowX: boolean;
      }>(`(() => {
        const copy = document.querySelector('[data-role="link-copy"]');
        const close = document.querySelector('[data-role="link-close"]');
        const prompt = document.querySelector('[data-role="link-prompt"]');
        const url = document.querySelector('[data-role="link-url"]');
        return {
          copyH: copy.getBoundingClientRect().height,
          closeH: close.getBoundingClientRect().height,
          promptPx: parseFloat(getComputedStyle(prompt).fontSize),
          urlPx: parseFloat(getComputedStyle(url).fontSize),
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
        };
      })()`);
      expect(phoneLinkMetrics.copyH).toBeGreaterThanOrEqual(44);
      expect(phoneLinkMetrics.closeH).toBeGreaterThanOrEqual(44);
      expect(phoneLinkMetrics.promptPx).toBeGreaterThanOrEqual(17);
      expect(phoneLinkMetrics.urlPx).toBeGreaterThanOrEqual(17);
      expect(phoneLinkMetrics.overflowX).toBe(false);
    } finally {
      frameTouch = false;
      // Restore desktop viewport for subsequent tests.
      await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    }
  }, 30_000);

  test("FL16: CodeMirror 6 + Fields form preserves CRLF, BOM, and non-text doc fields, and handles 412 conflict recovery", async () => {
    await openMarkdownNote(crlfBomNoteId, true);
    expect(
      await waitFor(`document.querySelector('[data-role="preview-content"] h1')?.textContent === 'Hello Markdown'`),
    ).toBe(true);

    // Frontmatter delimiters must NOT leak into Preview (`<hr>` count = 0).
    expect(await evalInAppFrame<number>(`document.querySelectorAll('[data-role="preview-content"] hr').length`)).toBe(0);
    // Uniform CRLF and BOM pills stay hidden in the editor bar (shown in Info -> More; only mixed line endings show in the bar).
    expect(await evalInAppFrame<boolean>(`document.querySelector('[data-role="line-ending"]').hidden`)).toBe(true);
    expect(await evalInAppFrame<boolean>(`document.querySelector('[data-role="bom"]').hidden`)).toBe(true);

    await page.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
    expect(await untilFrameLaidOut(page, evalInAppFrame, "#md-pane-preview", { minWidth: 201 })).toBe(true);
    // Desktop (`1280x800`) split view: `.mode-tabs` must be visibly rendered (`inline-flex`),
    // `Write` tab hidden, `Preview` + `Fields` tabs >= 44px, both Write + Preview visible simultaneously,
    // `Tab` must NOT trap focus inside CodeMirror, and `.cm-focused` shows a visible focus ring.
    const desktopLayout = await evalInAppFrame<{
      tabsDisplay: string;
      writeTabDisplay: string;
      previewTabRect: { w: number; h: number };
      fieldsTabRect: { w: number; h: number };
      minCtrl: number;
      fine: boolean;
      writePaneW: number;
      previewPaneW: number;
      fieldsPaneW: number;
      cmFontPx: number;
      programmaticOutlineStyle: string;
      kbOutlineStyle: string;
      tabDefaultPrevented: boolean;
    }>(`(() => {
      const tabs = document.querySelector('.mode-tabs');
      const writeTab = document.querySelector('[data-mode="write"]');
      const previewTab = document.querySelector('[data-mode="preview"]');
      const fieldsTab = document.querySelector('[data-mode="fields"]');
      const pr = previewTab.getBoundingClientRect();
      const fr = fieldsTab.getBoundingClientRect();
      const cm = document.querySelector('.cm-editor');
      const content = document.querySelector('.cm-content');
      content.focus();
      const programmaticOutlineStyle = getComputedStyle(cm).outlineStyle;
      const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      content.dispatchEvent(tabEv);
      // UX4: keyboard Tab arrival into the editor shows the inset accent focus ring (hidden on programmatic focus/tap).
      previewTab.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      content.focus();
      cm.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      const kbOutlineStyle = getComputedStyle(cm).outlineStyle;
      return {
        tabsDisplay: getComputedStyle(tabs).display,
        writeTabDisplay: getComputedStyle(writeTab).display,
        previewTabRect: { w: pr.width, h: pr.height },
        fieldsTabRect: { w: fr.width, h: fr.height },
        minCtrl: matchMedia("(min-width: 43.75em) and (pointer: fine)").matches ? 32 : 44,
        fine: matchMedia("(hover: hover) and (pointer: fine)").matches,
        writePaneW: document.querySelector('#md-pane-write').getBoundingClientRect().width,
        previewPaneW: document.querySelector('#md-pane-preview').getBoundingClientRect().width,
        fieldsPaneW: document.querySelector('#md-pane-fields').getBoundingClientRect().width,
        cmFontPx: parseFloat(getComputedStyle(cm).fontSize),
        programmaticOutlineStyle,
        kbOutlineStyle,
        tabDefaultPrevented: tabEv.defaultPrevented,
      };
    })()`);
    expect(["flex", "inline-flex"]).toContain(desktopLayout.tabsDisplay);
    expect(desktopLayout.writeTabDisplay).toBe("none");
    expect(desktopLayout.previewTabRect.w).toBeGreaterThan(0);
    expect(desktopLayout.previewTabRect.h).toBeGreaterThanOrEqual(desktopLayout.minCtrl);
    expect(desktopLayout.fieldsTabRect.w).toBeGreaterThan(0);
    expect(desktopLayout.fieldsTabRect.h).toBeGreaterThanOrEqual(desktopLayout.minCtrl);
    expect(desktopLayout.writePaneW).toBeGreaterThan(200);
    expect(desktopLayout.previewPaneW).toBeGreaterThan(200);
    expect(desktopLayout.fieldsPaneW).toBe(0);
    if (process.platform === "darwin") expect(desktopLayout.fine).toBe(true);
    expect(desktopLayout.cmFontPx).toBe(desktopLayout.fine ? 15 : 17);
    expect(desktopLayout.programmaticOutlineStyle).toBe("none");
    expect(desktopLayout.kbOutlineStyle).not.toBe("none");
    expect(desktopLayout.tabDefaultPrevented).toBe(false);

    // Direct CodeMirror 6 multiline edit + `Mod-s` shortcut saves byte-exact CRLF + BOM + live Preview update!
    await evalInAppFrame(`(() => {
      const content = document.querySelector('.cm-content');
      content.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(content);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, '\\nSecond paragraph.\\nThird line.');
    })()`);
    expect(await waitFor(`document.querySelector('[data-role="preview-content"]').textContent.includes('Second paragraph.')`)).toBe(true);
    expect(await waitFor(`!document.querySelector('[data-role="save"]').disabled`)).toBe(true);
    // Trigger Mod-s (`Ctrl+s` / `Meta+s`) inside CodeMirror.
    await evalInAppFrame(`(() => {
      const content = document.querySelector('.cm-content');
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    expect(await waitFor(`document.querySelector('.status-text').dataset.state === 'saved'`)).toBe(true);

    const afterCmSave = await apiReq(atom, "GET", `/api/v1/atoms/${crlfBomNoteId}`, { session: admin });
    expect(afterCmSave.status).toBe(200);
    expect(afterCmSave.body.doc.text.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(afterCmSave.body.doc.text).toContain("Second paragraph.\r\nThird line.");
    expect(afterCmSave.body.doc.text.replace(/\r\n/g, "").includes("\n")).toBe(false);
    expect(afterCmSave.body.doc.note_tag).toBe("keep-me");

    // Keyboard ArrowRight on Preview tab switches to Fields with roving tabIndex, keeping Write pane visible.
    await evalInAppFrame(`(() => {
      const previewTab = document.querySelector('[data-mode="preview"]');
      previewTab.focus();
      previewTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    })()`);
    expect(await waitFor(`document.querySelector('[data-mode="fields"]').getAttribute('aria-selected') === 'true' && !!document.querySelector('[data-field-key="status"] input')`)).toBe(true);
    expect(await untilFrameLaidOut(page, evalInAppFrame, "#md-pane-fields", { minWidth: 201 })).toBe(true);
    expect(await evalInAppFrame<boolean>(`document.querySelector('#md-pane-write').getBoundingClientRect().width > 200 && document.querySelector('#md-pane-fields').getBoundingClientRect().width > 200`)).toBe(true);

    // Typing (`input` event, before blur) immediately enables Save!
    await evalInAppFrame(`(() => {
      const statusInput = document.querySelector('[data-field-key="status"] input');
      statusInput.value = 'done';
      statusInput.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    expect(await waitFor(`!document.querySelector('[data-role="save"]').disabled`)).toBe(true);

    await evalInAppFrame(`(() => {
      document.querySelector('[data-role="new-field-key"]').value = 'priority';
      document.querySelector('[data-role="new-field-kind"]').value = 'number';
      document.querySelector('[data-role="new-field-value"]').value = '2';
      document.querySelector('[data-role="add-field-form"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    expect(await waitFor(`!document.querySelector('[data-role="save"]').disabled`)).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-role="save"]').click()`);
    expect(await waitFor(`document.querySelector('.status-text').dataset.state === 'saved'`)).toBe(true);

    // Server record must preserve leading BOM, CRLF line endings, custom `note_tag`, and recomputed `doc.fields`.
    const afterSave = await apiReq(atom, "GET", `/api/v1/atoms/${crlfBomNoteId}`, { session: admin });
    expect(afterSave.status).toBe(200);
    expect(afterSave.body.doc.text.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(afterSave.body.doc.text.replace(/\r\n/g, "").includes("\n")).toBe(false);
    expect(afterSave.body.doc.note_tag).toBe("keep-me");
    expect(afterSave.body.doc.fields).toEqual({
      title: "Draft",
      status: "done",
      tags: ["alpha", "beta"],
      priority: 2,
    });

    // External concurrent edit -> Save triggers 412 conflict banner -> Reload confirm -> Save anyway succeeds.
    const bumped = await apiReq(atom, "PATCH", `/api/v1/atoms/${crlfBomNoteId}`, {
      session: admin,
      headers: { "If-Match": `"${afterSave.body.revision}"` },
      body: {
        doc: {
          name: "note.md",
          type: "atom.file.markdown",
          note_tag: "keep-me",
          text: afterSave.body.doc.text + "External line.\r\n",
        },
      },
    });
    expect(bumped.status).toBe(200);

    await evalInAppFrame(`(() => {
      const titleInput = document.querySelector('[data-field-key="title"] input');
      titleInput.value = 'Final';
      titleInput.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await evalInAppFrame(`document.querySelector('[data-role="save"]').click()`);
    expect(await waitFor(`!document.querySelector('[data-role="conflict-banner"]').hidden`)).toBe(true);

    // Pressing Reload latest while dirty asks confirmation first.
    await evalInAppFrame(`document.querySelector('[data-role="reload-latest"]').click()`);
    expect(await waitFor(`!document.querySelector('[data-role="confirm-discard"]').hidden`)).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-role="cancel-discard"]').click()`);
    await evalInAppFrame(`document.querySelector('[data-role="save-anyway"]').click()`);
    expect(await waitFor(`document.querySelector('[data-role="conflict-banner"]').hidden && document.querySelector('.status-text').dataset.state === 'saved'`)).toBe(true);

    const afterForce = await apiReq(atom, "GET", `/api/v1/atoms/${crlfBomNoteId}`, { session: admin });
    expect(afterForce.body.doc.fields.title).toBe("Final");
    expect(afterForce.body.doc.note_tag).toBe("keep-me");

    // 413 file.too_large: exceeding 1 MiB inline text cap shows inline error banner without wiping the editor draft.
    await evalInAppFrame(`(() => {
      const content = document.querySelector('.cm-content');
      content.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(content);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, '\\n' + 'x'.repeat(1060000));
    })()`);
    expect(await waitFor(`!document.querySelector('[data-role="save"]').disabled`)).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-role="save"]').click()`);
    expect(await waitFor(`!document.querySelector('[data-role="error-banner"]').hidden && document.querySelector('[data-role="error-banner"]').textContent.includes('too large')`)).toBe(true);
    // CodeMirror virtualizes DOM rows, so verify the oversized draft remains intact and dirty (not wiped).
    expect(
      await evalInAppFrame<boolean>(
        `document.querySelector('.cm-content').textContent.includes('xxxxxxxxxx') && !document.querySelector('[data-role="save"]').disabled`,
      ),
    ).toBe(true);
  }, 30_000);

  test("FL16, UX2, UX3, UX19: frontmatter_error yields cleanly without wiping draft; read-only mode; phone switcher + dark mode", async () => {
    // 1. Malformed frontmatter note yields gracefully in Fields without wiping raw draft.
    await openMarkdownNote(badFmNoteId, true);
    expect(
      await waitFor(`document.querySelector('[data-role="preview-content"] h1')?.textContent === 'Still readable'`),
    ).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-mode="fields"]').click()`);
    expect(await waitFor(`!document.querySelector('[data-role="fields-error"]').hidden && !!document.querySelector('[data-role="edit-raw"]')`)).toBe(true);
    // Raw draft in CodeMirror is completely intact.
    expect(await evalInAppFrame<string>(`document.querySelector('.cm-content').textContent`)).toContain("foo: *alias");

    // 2. Phone viewport (390x844) + dark mode: single-pane Write / Preview / Fields switcher + >= 44x44 targets + >= 17px font.
    frameTouch = true;
    try {
      await resize(page, { width: 390, height: 844, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      expect(
        await waitFor(
          `getComputedStyle(document.body).backgroundColor === 'rgb(28, 28, 30)' && document.querySelector('#md-pane-write').getBoundingClientRect().width === 0 && document.querySelector('#md-pane-fields').getBoundingClientRect().width > 200`,
        ),
      ).toBe(true);
      const phoneMetrics = await evalInAppFrame<{
        tabCount: number;
        minTabHeight: number;
        editorFontPx: number;
        fieldsErrorFontPx: number;
        darkBg: string;
        paneWidths: { w: number; p: number; f: number };
      }>(`(() => {
        const tabs = [...document.querySelectorAll('.mode-tab')];
        const heights = tabs.map(t => t.getBoundingClientRect().height);
        const cm = document.querySelector('.cm-editor');
        const errMsg = document.querySelector('.md-fields-error-msg');
        const w = document.querySelector('#md-pane-write').getBoundingClientRect().width;
        const p = document.querySelector('#md-pane-preview').getBoundingClientRect().width;
        const f = document.querySelector('#md-pane-fields').getBoundingClientRect().width;
        return {
          tabCount: tabs.length,
          minTabHeight: Math.min(...heights),
          editorFontPx: parseFloat(getComputedStyle(cm).fontSize),
          fieldsErrorFontPx: parseFloat(getComputedStyle(errMsg).fontSize),
          darkBg: getComputedStyle(document.body).backgroundColor,
          paneWidths: { w, p, f },
        };
      })()`);
      expect(phoneMetrics.tabCount).toBe(3);
      expect(phoneMetrics.minTabHeight).toBeGreaterThanOrEqual(44);
      expect(phoneMetrics.editorFontPx).toBeGreaterThanOrEqual(17);
      expect(phoneMetrics.fieldsErrorFontPx).toBeGreaterThanOrEqual(17);
      expect(phoneMetrics.darkBg).toBe("rgb(28, 28, 30)");
      expect(phoneMetrics.paneWidths.w).toBe(0);
      expect(phoneMetrics.paneWidths.p).toBe(0);
      expect(phoneMetrics.paneWidths.f).toBeGreaterThan(200);
    } finally {
      frameTouch = false;
    }

    // Switch through Write and Preview on phone: strictly one pane visible at a time.
    await evalInAppFrame(`document.querySelector('[data-mode="write"]').click()`);
    expect(await waitFor(`document.querySelector('#md-pane-write').getBoundingClientRect().width > 200 && document.querySelector('#md-pane-preview').getBoundingClientRect().width === 0 && document.querySelector('#md-pane-fields').getBoundingClientRect().width === 0`)).toBe(true);
    await evalInAppFrame(`document.querySelector('[data-mode="preview"]').click()`);
    expect(await waitFor(`document.querySelector('#md-pane-preview').getBoundingClientRect().width > 200 && document.querySelector('#md-pane-write').getBoundingClientRect().width === 0 && document.querySelector('#md-pane-fields').getBoundingClientRect().width === 0`)).toBe(true);

    // Restore desktop viewport for read-only check.
    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    await page.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });

    // 3. Read-only user (`atom.get` only): renders rendered Markdown ONLY with zero CodeMirror loaded!
    await signInBrowser("md-reader@atom.test", USER_PASS);
    await openMarkdownNote(readOnlyNoteId, false);
    const readOnlyAudit = await evalInAppFrame<{
      hasCm: boolean;
      hasSave: boolean;
      heading: string;
      editChunks: string[];
    }>(`({
      hasCm: !!document.querySelector('.cm-editor'),
      hasSave: !!document.querySelector('[data-role="save"]'),
      heading: document.querySelector('[data-role="preview-content"] h1')?.textContent ?? "",
      editChunks: performance
        .getEntriesByType("resource")
        .map(r => r.name)
        .filter(n => /\\/(edit|lang-[a-z]+)-[a-z0-9]+\\.js/.test(n)),
    })`);
    expect(readOnlyAudit).toEqual({
      hasCm: false,
      hasSave: false,
      heading: "Read only",
      editChunks: [],
    });
  }, 30_000);
});
