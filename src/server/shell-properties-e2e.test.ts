// Chrome E2E tests for Markdown properties in `@avioos/editor` read mode and the Inspector (`FL19`, `UX17`).
// Covers XSS/BiDi/invisible/prototype-key rejection, 256 props in reader and Info, 400-char name & 60k-char value,
// 500 chips + 200-char chip cap, multiline scalars, fault 6-line & 2k-char caps in reader and Info, Empty note rule,
// real CDP mouse/keyboard non-navigating property links, reader/Info parity (plain + list/No/—/nested), JSON/YAML/text
// Info metadata under More, and light/dark screenshots.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import {
  chromeOf,
  clickWhen,
  expectFocus,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  showPasswordSignIn,
  signOut,
  type Page,
} from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "Markdown properties Chrome test: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-properties-password-123" };
const BEA = { name: "Bea", password: "bea-properties-password-123" };
const PICS_DIR = join(process.cwd(), "..", "shell-pictures", "properties");

let atom: Started;
let page: Page | null = null;
let origin = "";
let adaId: Id;
let adaDir: Id;
let adaCookie = "";
let adaGuard = "";
let folderId: Id;

const ids: Record<string, Id> = {};

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.guard ? { "X-Atom-Guard": opts.guard } : {}),
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

async function createFile(name: string, type: string, text: string): Promise<Id> {
  const res = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: folderId, doc: { name, type, text } },
  });
  expect(res.status).toBe(201);
  return String(res.data.id);
}

async function setScheme(p: Page, scheme: "light" | "dark"): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: scheme }],
  });
  await nextFrames(p, 2);
}

async function saveShot(p: Page, filename: string): Promise<void> {
  if (process.env.SAVE_PROPS_PICS !== "1") return;
  mkdirSync(PICS_DIR, { recursive: true });
  const shot = await p.send("Page.captureScreenshot", { format: "png" });
  const data = String((shot as { data?: string }).data ?? "");
  writeFileSync(join(PICS_DIR, filename), Buffer.from(data, "base64"));
}

async function frameEval<T>(p: Page, expr: string): Promise<T> {
  const shownSrc = await p.evaluate<string | null>(
    `document.querySelector(".frame-host iframe[data-frame-state='shown']")?.src ?? null`,
  );
  if (!shownSrc) throw new Error("No visible app iframe");
  const { targetInfos } = (await p.send("Target.getTargets")) as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>;
  };
  const iframeTarget = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
  if (iframeTarget) {
    const { sessionId } = (await p.send("Target.attachToTarget", { targetId: iframeTarget.targetId, flatten: true })) as { sessionId: string };
    try {
      const res = (await p.send(
        "Runtime.evaluate",
        { expression: expr, returnByValue: true, awaitPromise: true },
        sessionId,
      )) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
      }
      return res.result!.value;
    } finally {
      await p.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }
  const tree = (await p.send("Page.getFrameTree")) as {
    frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> };
  };
  const appFrame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
  if (!appFrame) throw new Error("No sandboxed app iframe found");
  const world = (await p.send("Page.createIsolatedWorld", {
    frameId: appFrame.frame.id,
    worldName: "properties-probe",
    grantUniveralAccess: false,
  })) as { executionContextId: number };
  const res = (await p.send("Runtime.evaluate", {
    contextId: world.executionContextId,
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  })) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  }
  return res.result!.value;
}

async function waitFrame(p: Page, readyExpr: string, label = "current frame"): Promise<void> {
  expect(await p.until(`document.querySelector(".frame-host iframe[data-frame-state='shown']") !== null`)).toBe(true);
  const deadline = Date.now() + 8_000;
  let last = "it answered no";
  while (Date.now() < deadline) {
    try {
      if (await frameEval<boolean>(p, `Boolean(${readyExpr})`)) return;
      last = "it answered no";
    } catch (error) {
      // Frame still attaching or reloading.
      last = error instanceof Error ? error.message : String(error);
    }
    await nextFrames(p, 2);
  }
  throw new Error(`Frame did not satisfy ${readyExpr} for ${label} (${last})`);
}

/** Presses a note in the tree and waits until its own frame stands in place of the one before. */
async function pressNoteAndWaitFrame(p: Page, id: Id, readyExpr: string, label: string): Promise<void> {
  const shown = `document.querySelector(".frame-host iframe[data-frame-state='shown']")?.src`;
  const before = await p.evaluate<string | null>(`${shown} ?? null`);
  expect(await clickWhen(p, `document.querySelector('[data-tree-id="${id}"]')`)).toBe(true);
  expect(await p.until(`(() => { const now = ${shown}; return now !== undefined && now !== ${JSON.stringify(before)}; })()`)).toBe(true);
  await waitFrame(p, readyExpr, label);
}

async function openAndWaitFrame(p: Page, id: Id | undefined, readyExpr: string): Promise<void> {
  if (!id) throw new Error(`Missing atom id for ${readyExpr}`);
  await p.go(`${origin}/atoms/${id}`);
  await waitFrame(p, readyExpr, `atom ${id}`);
}

async function framePointOf(p: Page, selector: string): Promise<{ x: number; y: number }> {
  const frameRect = await p.evaluate<{ left: number; top: number }>(`(() => {
    const el = document.querySelector(".frame-host iframe[data-frame-state='shown']");
    if (!el) throw new Error("No visible app iframe");
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top };
  })()`);
  const innerRect = await frameEval<{ left: number; top: number; width: number; height: number }>(
    p,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error("Missing element in frame: " + ${JSON.stringify(selector)});
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`,
  );
  await nextFrames(p, 2);
  return {
    x: frameRect.left + innerRect.left + innerRect.width / 2,
    y: frameRect.top + innerRect.top + innerRect.height / 2,
  };
}

async function realMouseClick(
  p: Page,
  pt: { x: number; y: number },
  opts: { button?: "left" | "middle"; modifiers?: number } = {},
): Promise<void> {
  const button = opts.button ?? "left";
  const modifiers = opts.modifiers ?? 0;
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, modifiers });
  // mouse-at: a link inside the app's frame, which pressMouse() cannot reach
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button, clickCount: 1, modifiers });
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button, clickCount: 1, modifiers });
}

async function setInput(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
}

async function ensureInfoOpen(p: Page): Promise<void> {
  const open = await p.evaluate<boolean>(`document.querySelector(".inspector .fields.info") !== null`);
  if (!open) {
    expect(await clickWhen(p, `document.querySelector('.atoms-tool-btn[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector .fields.info") !== null`)).toBe(true);
  }
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  origin = `http://localhost:${atom.port}`;
  const su = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ code: atom.gate.setup!.code, name: ADA.name, password: ADA.password }),
  });
  expect(su.status).toBe(201);
  adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const suBody = (await su.json()) as { user: { id: Id }; guard: string };
  adaId = suBody.user.id;
  adaGuard = suBody.guard;
  adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

  const folderRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: adaDir, doc: { name: "Notes", type: "atom.folder" } },
  });
  expect(folderRes.status).toBe(201);
  folderId = String(folderRes.data.id);

  ids.none = await createFile("00-none.md", "atom.file.markdown", "# Plain note\n\nNo properties here.");
  ids.empty = await createFile("00-empty.md", "atom.file.markdown", "");
  ids.onlyProps = await createFile("00-only-props.md", "atom.file.markdown", "---\ntitle: Metadata only\n---\n");
  ids.four = await createFile(
    "04-four.md",
    "atom.file.markdown",
    [
      "---",
      "version: 1.10",
      "zip: 007",
      "done: true",
      "due: 2027-03-02",
      "---",
      "# Quarterly Plan",
      "",
      "Body text below properties.",
    ].join("\n"),
  );
  ids.six = await createFile(
    "06-six.md",
    "atom.file.markdown",
    [
      "---",
      "status: active",
      "approved: true",
      "draft: false",
      "empty: null",
      "tags: [work, q1, planning]",
      "meta:",
      "  owner: ada",
      "  level: 2",
      "---",
      "# Six Properties",
    ].join("\n"),
  );
  const fourteenLines = ["---"];
  for (let i = 1; i <= 14; i++) fourteenLines.push(`prop_${String(i).padStart(2, "0")}: Value ${i}`);
  fourteenLines.push("---", "# Fourteen Properties");
  ids.fourteen = await createFile("14-fourteen.md", "atom.file.markdown", fourteenLines.join("\n"));

  ids.multiline = await createFile(
    "multiline.md",
    "atom.file.markdown",
    ["---", "summary: |", "  first line", "  second line", "  third line", "---", "# Multiline"].join("\n"),
  );
  ids.xss = await createFile(
    "security.md",
    "atom.file.markdown",
    [
      "---",
      'html: "<img src=x onerror=window.__xss=1>"',
      'js: "javascript:alert(1)"',
      'frag: "#section"',
      "site: https://example.test/docs",
      "mail: mailto:team@example.test",
      "homograph: https://\u0430pple.com/",
      'spoof: "https://bank.example@evil.test/"',
      'linkChips: ["https://\u0430pple.com/", "https://bank.example@evil.test/"]',
      'bidi: "safe\\u202Etext\\u200Bzero\\u2060wj\\u00ADshy"',
      "---",
      "# Security Check",
      "",
      "Safe body.",
    ].join("\n"),
  );

  // Fault with >6 lines (20 lines) to verify 6-line cap so the body stays visible.
  const faultLines = ["---", "__proto__: polluted"];
  for (let i = 1; i <= 20; i++) faultLines.push(`line_${i}: val_${i}`);
  faultLines.push("---", "# Body Still Shows");
  ids.protoLines = await createFile("proto-lines.md", "atom.file.markdown", faultLines.join("\n"));

  // Fault with one 10,000-char line to verify character cap.
  ids.protoLong = await createFile(
    "proto-long.md",
    "atom.file.markdown",
    ["---", `__proto__: ${"z".repeat(10_000)}`, "---", "# Body Still Shows"].join("\n"),
  );

  ids.longVal = await createFile(
    "long.md",
    "atom.file.markdown",
    ["---", `essay: ${"Long sentence for clamping and expanding. ".repeat(1500).trim()}`, "---", "# Long Value"].join("\n"),
  );
  ids.longName = await createFile(
    "long-name.md",
    "atom.file.markdown",
    ["---", `${"k".repeat(400)}: short value`, "---", "# Long Name"].join("\n"),
  );
  const chips500 = Array.from({ length: 500 }, (_, i) => `c${i}`);
  ids.manyChips = await createFile(
    "chips.md",
    "atom.file.markdown",
    ["---", `tags: [${chips500.join(", ")}]`, "---", "# Many Chips"].join("\n"),
  );
  ids.longChip = await createFile(
    "long-chip.md",
    "atom.file.markdown",
    ["---", `tags: [${"q".repeat(450)}]`, "---", "# Long Chip"].join("\n"),
  );
  ids.wrapChips = await createFile(
    "wrap-chips.md",
    "atom.file.markdown",
    [
      "---",
      'tags: ["ok", "שלום ok", "This is a long plain text chip with spaces that wraps across multiple lines in reader and Info"]',
      "emptyMap: {}",
      "---",
      "# Wrap Chips",
    ].join("\n"),
  );
  const p256Lines = ["---"];
  for (let i = 0; i < 256; i++) p256Lines.push(`k${String(i).padStart(3, "0")}: v${i}`);
  p256Lines.push("---", "# 256 Props");
  ids.props256 = await createFile("p256.md", "atom.file.markdown", p256Lines.join("\n"));

  ids.json = await createFile("data.json", "atom.file.json", '{"hello":"world"}');
  ids.jsonBroken = await createFile("broken.json", "atom.file.json", "{not valid");
  ids.yaml = await createFile("cfg.yaml", "atom.file.yaml", "hello: world\n");
  ids.text = await createFile("plain.txt", "atom.file.text", "Just plain text.\n");

  // Read-only viewer account (Bea) with atom.get + atom.list only on a shared broken-frontmatter note.
  const users = (await atom.kernel.byUrn("users"))!;
  const beaRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: users.id, doc: { name: BEA.name, type: "atom.user" } },
  });
  expect(beaRes.status).toBe(201);
  const beaId = String(beaRes.data.id) as Id;
  await atom.kernel.transaction(async tx => {
    await keepPassword(tx, beaId, await hashOf(atom.key, BEA.password));
  });
  const sharedFolder = (await atom.kernel.create({ parent_id: null, doc: { name: "SharedProps", type: "atom.folder" } })).id;
  const rbac = (await atom.kernel.byUrn("rbac"))!;
  const ownerRole = (await atom.kernel.byUrn("role/owner"))!;
  const readerRole = (await atom.kernel.byUrn("role/builtin-app-reader"))!;
  const acl = await atom.kernel.create({ parent_id: rbac.id, doc: { name: sharedFolder, type: "atom.rbac" } });
  await atom.kernel.create({ parent_id: acl.id, doc: { name: adaId, type: "atom.rbac.user", role_id: ownerRole.id } });
  await atom.kernel.create({ parent_id: acl.id, doc: { name: beaId, type: "atom.rbac.user", role_id: readerRole.id } });
  const roRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: sharedFolder, doc: { name: "readonly-fault.md", type: "atom.file.markdown", text: "---\nfoo: *alias\n---\n# Read only fault\n" } },
  });
  expect(roRes.status).toBe(201);
  ids.readOnlyFault = String(roRes.data.id) as Id;

  page = await openChrome(chrome);
  await resize(page, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
  await page.go(`${origin}/`);
  expect(await page.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
  await showPasswordSignIn(page);
  await setInput(page, '.sign-in input[name="name"]', ADA.name);
  await setInput(page, '.sign-in input[name="password"]', ADA.password);
  expect(await clickWhen(page, `document.querySelector('.sign-in button[type="submit"]')`)).toBe(true);
  expect(await page.until(`document.querySelector(".home-title") !== null`)).toBe(true);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe.skipIf(chrome === null)("FL19 / UX17: Markdown properties in reader and Info", () => {
  test("renders 0, empty-note, only-props, 4, 6, 14 properties, multiline lines, and fault caps in reader and Info", async () => {
    const p = page!;
    await setScheme(p, "light");

    // 0 properties with body: no properties block drawn.
    await openAndWaitFrame(p, ids.none, `document.querySelector('[data-role="preview-content"]')?.textContent?.includes("Plain note")`);
    expect(await frameEval<boolean>(p, `document.querySelector('[data-role="properties"]') === null`)).toBe(true);
    await saveShot(p, "00-none-light.png");

    // Truly empty note (no body, no properties) -> "Empty note." with zero properties block.
    await openAndWaitFrame(p, ids.empty, `document.querySelector('.md-empty') !== null`);
    expect(await frameEval<boolean>(p, `document.querySelector('[data-role="properties"]') === null`)).toBe(true);
    expect(await frameEval<string>(p, `document.querySelector('.md-empty')?.textContent?.trim() ?? ""`)).toBe("Empty note.");

    // Properties present with empty body -> properties shown, NO "Empty note.".
    await openAndWaitFrame(p, ids.onlyProps, `document.querySelectorAll(".md-prop-row").length === 1`);
    expect(await frameEval<number>(p, `document.querySelectorAll(".md-prop-row").length`)).toBe(1);
    expect(await frameEval<boolean>(p, `document.querySelector('.md-empty') === null`)).toBe(true);

    // 4 properties: raw numeric spellings (1.10, 007), tick + SR Yes, date.
    await openAndWaitFrame(p, ids.four, `document.querySelectorAll(".md-prop-row").length === 4`);
    expect(await frameEval<number>(p, `document.querySelectorAll(".md-prop-row").length`)).toBe(4);
    await saveShot(p, "04-four-light.png");
    await setScheme(p, "dark");
    await saveShot(p, "04-four-dark.png");
    await setScheme(p, "light");

    // Folded heading says "Properties (4)".
    await frameEval(p, `document.querySelector('[data-role="properties-toggle"]').click()`);
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').textContent.trim()`)).toContain("Properties (4)");
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').getAttribute("aria-expanded")`)).toBe("false");
    await saveShot(p, "04-folded-light.png");
    // Unfold again so subsequent checks open expanded (the fold preference persists across notes).
    await frameEval(p, `document.querySelector('[data-role="properties-toggle"]').click()`);
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').getAttribute("aria-expanded")`)).toBe("true");

    // 6 properties whole, no "more" button.
    await openAndWaitFrame(p, ids.six, `document.querySelectorAll(".md-prop-row").length === 6`);
    expect(await frameEval<number>(p, `document.querySelectorAll(".md-prop-row").length`)).toBe(6);
    expect(await frameEval<boolean>(p, `document.querySelector('[data-role="properties-more"]') === null`)).toBe(true);
    await saveShot(p, "06-six-light.png");

    // 14 properties: first 5 + "9 more".
    await openAndWaitFrame(p, ids.fourteen, `document.querySelector('[data-role="properties-more"]')?.textContent?.trim() === "9 more"`);
    expect(await frameEval<number>(p, `document.querySelectorAll(".md-prop-row").length`)).toBe(5);
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-more"]')?.textContent?.trim() ?? ""`)).toBe("9 more");
    await saveShot(p, "14-fourteen-light.png");
    await frameEval(p, `document.querySelector('[data-role="properties-more"]').click()`);
    expect(await frameEval<number>(p, `document.querySelectorAll(".md-prop-row").length`)).toBe(14);

    // Multiline scalar renders real lines (no ␊), clamped with "Show more".
    await openAndWaitFrame(p, ids.multiline, `document.querySelector(".md-prop-text")?.textContent?.includes("third line")`);
    const multiText = await frameEval<string>(p, `document.querySelector(".md-prop-text")?.textContent ?? ""`);
    expect(multiText).toContain("first line\nsecond line\nthird line");
    expect(multiText).not.toContain("␊");
    await waitFrame(p, `document.querySelector('[data-role="property-more"]')?.hidden === false`, "Show more of the long value");

    // Fault with >6 lines: capped at 6 in reader AND Info, UX6 guidance + quiet reason shown, warning tone, body still renders.
    await openAndWaitFrame(p, ids.protoLines, `document.querySelector(".md-props-fault") !== null`);
    const faultReader = await frameEval<{ title: string; guidance: string; reason: string; lines: number; body: string; bg: string; titleColor: string; guidanceColor: string; codeColor: string }>(p, `({
      title: document.querySelector(".md-props-fault-title")?.textContent?.trim() ?? "",
      guidance: document.querySelector(".md-props-fault-guidance")?.textContent?.trim() ?? "",
      reason: document.querySelector(".md-props-fault-reason")?.textContent?.trim() ?? "",
      lines: (document.querySelector(".md-props-fault code")?.textContent ?? "").split("\\n").length,
      body: document.querySelector('[data-role="preview-content"]')?.textContent ?? "",
      bg: getComputedStyle(document.querySelector(".md-props-fault")).backgroundColor,
      titleColor: getComputedStyle(document.querySelector(".md-props-fault-title")).color,
      guidanceColor: getComputedStyle(document.querySelector(".md-props-fault-guidance")).color,
      codeColor: getComputedStyle(document.querySelector(".md-props-fault .md-prop-code")).color,
    })`);
    expect(faultReader.title).toBe("These properties could not be read.");
    expect(faultReader.guidance).toBe("There is a mistake in the lines at the top of this note. Edit the note to correct it.");
    expect(faultReader.reason.length).toBeGreaterThan(0);
    expect(faultReader.lines).toBe(6);
    expect(faultReader.body).toContain("Body Still Shows");
    expect(faultReader.titleColor).not.toBe(faultReader.guidanceColor);
    expect(faultReader.guidanceColor).toBe(faultReader.codeColor);
    await saveShot(p, "fault-light.png");
    await p.evaluate(`document.querySelector(".frame-host iframe[data-frame-state='shown']")?.focus()`);
    const faultFocusedTag = await frameEval<string>(
      p,
      `(() => {
        document.querySelector(".md-props-fault .md-prop-more").click();
        return document.activeElement?.tagName ?? "";
      })()`,
    );
    expect(await frameEval<number>(p, `(document.querySelector(".md-props-fault code")?.textContent ?? "").split("\\n").length`)).toBeGreaterThan(6);
    expect(faultFocusedTag).toBe("PRE");

    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelector(".inspector .fields.info")?.textContent?.includes("Can view, edit") === true`)).toBe(true);
    expect(await p.until(`document.querySelector('[data-role="inspector-properties-fault"]') !== null`)).toBe(true);
    const faultInfo = await p.evaluate<{ title: string; guidance: string; reason: string; lines: number; bg: string; titleColor: string; guidanceColor: string; codeColor: string }>(`({
      title: document.querySelector('[data-role="inspector-properties-fault"] .prop-fault-title')?.textContent?.trim() ?? "",
      guidance: document.querySelector('[data-role="inspector-properties-fault"] .prop-fault-guidance')?.textContent?.trim() ?? "",
      reason: document.querySelector('[data-role="inspector-properties-fault"] .prop-fault-reason')?.textContent?.trim() ?? "",
      lines: (document.querySelector('[data-role="inspector-properties-fault"] code')?.textContent ?? "").split("\\n").length,
      bg: getComputedStyle(document.querySelector('[data-role="inspector-properties-fault"]')).backgroundColor,
      titleColor: getComputedStyle(document.querySelector('[data-role="inspector-properties-fault"] .prop-fault-title')).color,
      guidanceColor: getComputedStyle(document.querySelector('[data-role="inspector-properties-fault"] .prop-fault-guidance')).color,
      codeColor: getComputedStyle(document.querySelector('[data-role="inspector-properties-fault"] .prop-code')).color,
    })`);
    expect(faultInfo.title).toBe("These properties could not be read.");
    expect(faultInfo.guidance).toBe("There is a mistake in the lines at the top of this note. Edit the note to correct it.");
    expect(faultInfo.reason.length).toBeGreaterThan(0);
    expect(faultInfo.lines).toBe(6);
    expect(faultInfo.bg).toBe(faultReader.bg);
    expect(faultInfo.titleColor).toBe(faultReader.titleColor);
    expect(faultInfo.titleColor).not.toBe(faultInfo.guidanceColor);
    expect(faultInfo.guidanceColor).toBe(faultInfo.codeColor);

    // Fault with single 10,000-char line: capped at 2,000 chars in both reader and Info.
    await openAndWaitFrame(p, ids.protoLong, `document.querySelector(".md-props-fault code")?.textContent?.includes("zzzz")`);
    expect(await frameEval<number>(p, `(document.querySelector(".md-props-fault code")?.textContent ?? "").length`)).toBeLessThanOrEqual(2_010);
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelector(".inspector .fields.info")?.textContent?.includes("Can view, edit") === true`)).toBe(true);
    expect(await p.until(`document.querySelector('[data-role="inspector-properties-fault"]') !== null`)).toBe(true);
    expect(await p.evaluate<number>(`(document.querySelector('[data-role="inspector-properties-fault"] code')?.textContent ?? "").length`)).toBeLessThanOrEqual(2_010);
  }, 60_000);

  test("neutralizes XSS/invisibles and blocks real click, ⌘-click, middle-click, and Enter on property links", async () => {
    const p = page!;
    await openAndWaitFrame(p, ids.xss, `document.querySelector('[data-role="properties-more"]') !== null`);
    await frameEval(p, `document.querySelector('[data-role="properties-more"]').click()`);
    await waitFrame(p, `document.querySelectorAll(".md-prop-row").length === 9`, "expanded security properties");

    const sec = await frameEval<{ hasImg: boolean; xssRan: boolean; propsText: string; linkCount: number; linkHrefs: string[] }>(p, `(() => ({
      hasImg: document.querySelectorAll('[data-role="properties"] img').length > 0,
      xssRan: Boolean(window.__xss),
      propsText: document.querySelector('[data-role="properties"]')?.textContent ?? "",
      linkCount: document.querySelectorAll('[data-role="properties"] a').length,
      linkHrefs: [...document.querySelectorAll('[data-role="properties"] a')].map(a => a.getAttribute("href") ?? ""),
    }))()`);
    expect(sec.hasImg).toBe(false);
    expect(sec.xssRan).toBe(false);
    expect(sec.propsText).toContain("<img src=x onerror=window.__xss=1>");
    expect(sec.propsText).toContain("javascript:alert(1)");
    expect(sec.propsText).toContain("#section");
    expect(sec.propsText).toContain("\u2039U+202E\u203a");
    expect(sec.propsText).toContain("\u2039U+200B\u203a");
    expect(sec.propsText).toContain("\u2039U+2060\u203a");
    expect(sec.propsText).toContain("\u2039U+00AD\u203a");
    expect(sec.linkCount).toBe(6);
    expect(sec.linkHrefs).toEqual([
      "https://example.test/docs",
      "mailto:team@example.test",
      "https://xn--pple-43d.com/",
      "https://bank.example@evil.test/",
      "https://xn--pple-43d.com/",
      "https://bank.example@evil.test/",
    ]);

    const beforeHref = await frameEval<string>(p, `location.href`);
    const beforeRes = await frameEval<number>(p, `performance.getEntriesByType("resource").length`);
    const pt = await framePointOf(p, ".md-prop-link");

    // 1. Real left click opens link bar without navigating.
    await realMouseClick(p, pt, { button: "left" });
    expect(await frameEval<boolean>(p, `!document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);
    expect(await frameEval<string>(p, `document.querySelector('[data-role="link-url"]').value`)).toBe("https://example.test/docs");
    await frameEval(p, `document.querySelector('[data-role="link-close"]').click()`);
    expect(await frameEval<boolean>(p, `document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);

    // 2. Real middle click (auxclick) never navigates and opens link bar.
    await realMouseClick(p, pt, { button: "middle" });
    expect(await frameEval<boolean>(p, `!document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);
    await frameEval(p, `document.querySelector('[data-role="link-close"]').click()`);

    // 3. Real Meta/⌘ click never navigates and opens link bar.
    await realMouseClick(p, pt, { button: "left", modifiers: 4 });
    expect(await frameEval<boolean>(p, `!document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);
    await frameEval(p, `document.querySelector('[data-role="link-close"]').click()`);

    // 4. Real Enter key on focused link opens link bar without navigating.
    await frameEval(p, `document.querySelector('.md-prop-link').focus()`);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await frameEval<boolean>(p, `!document.querySelector('[data-role="link-bar"]').hidden`)).toBe(true);

    expect(await frameEval<string>(p, `location.href`)).toBe(beforeHref);
    expect(await frameEval<number>(p, `performance.getEntriesByType("resource").length`)).toBe(beforeRes);

    // Info renders only http:/https: values via webPropertyHref/webPropertyDisplayText (never mailto:, credentialed spoof, javascript:, #section, or keys).
    await ensureInfoOpen(p);
    expect(await clickWhen(p, `document.querySelector(".inspector .prop-list-more button")`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties .field-row").length === 9`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties a.prop-link").length === 3`)).toBe(true);
    const infoLinks = await p.evaluate<{
      hrefs: string[];
      texts: string[];
      targets: string[];
      rels: string[];
      dtLinks: number;
      spoofText: string;
      spoofLinks: number;
      chipText: string;
      chipLinks: number;
    }>(`(() => {
      const rows = [...document.querySelectorAll(".inspector .fields.properties .field-row")];
      const byName = name => rows.find(r => r.querySelector("dt")?.textContent?.trim() === name);
      const spoofRow = byName("spoof");
      const chipsRow = byName("linkChips");
      const secondChip = chipsRow?.querySelectorAll(".prop-chip")[1];
      return {
        hrefs: [...document.querySelectorAll(".inspector .fields.properties a.prop-link")].map(a => a.getAttribute("href") ?? ""),
        texts: [...document.querySelectorAll(".inspector .fields.properties a.prop-link")].map(a => a.textContent?.trim() ?? ""),
        targets: [...document.querySelectorAll(".inspector .fields.properties a.prop-link")].map(a => a.getAttribute("target") ?? ""),
        rels: [...document.querySelectorAll(".inspector .fields.properties a.prop-link")].map(a => a.getAttribute("rel") ?? ""),
        dtLinks: document.querySelectorAll(".inspector .fields.properties dt a").length,
        spoofText: spoofRow?.querySelector("dd")?.textContent?.trim() ?? "",
        spoofLinks: spoofRow?.querySelectorAll("a").length ?? -1,
        chipText: secondChip?.textContent?.trim() ?? "",
        chipLinks: secondChip?.querySelectorAll("a").length ?? -1,
      };
    })()`);
    expect(infoLinks).toEqual({
      hrefs: ["https://example.test/docs", "https://xn--pple-43d.com/", "https://xn--pple-43d.com/"],
      texts: ["https://example.test/docs", "https://xn--pple-43d.com/", "https://xn--pple-43d.com/"],
      targets: ["_blank", "_blank", "_blank"],
      rels: ["noopener noreferrer", "noopener noreferrer", "noopener noreferrer"],
      dtLinks: 0,
      spoofText: "https://bank.example@evil.test/",
      spoofLinks: 0,
      chipText: "https://bank.example@evil.test/",
      chipLinks: 0,
    });
  }, 45_000);

  test("clamps names/chips/values, checks reader/Info parity (with dates), Info metadata under More, and 256 props timing", async () => {
    const p = page!;
    // Clamped value "Show more" focuses the expanded value element itself in both reader and Info.
    await openAndWaitFrame(p, ids.longVal, `document.querySelector('[data-role="property-more"]') !== null && !document.querySelector('[data-role="property-more"]').hidden`);
    await saveShot(p, "long-cut-light.png");
    await waitFrame(p, `document.querySelector('[data-role="property-more"]')?.hidden === false`, "Show more of the long value");
    await p.evaluate(`document.querySelector(".frame-host iframe[data-frame-state='shown']")?.focus()`);
    const readerValFocus = await frameEval<boolean>(p, `(() => {
      document.querySelector('[data-role="property-more"]').click();
      const valEl = document.querySelector(".md-prop-text");
      return valEl !== null && document.activeElement === valEl;
    })()`);
    expect(readerValFocus).toBe(true);
    await saveShot(p, "long-open-light.png");
    await ensureInfoOpen(p);
    expect(await clickWhen(p, `[...document.querySelectorAll(".inspector .fields.properties button")].find(b => b.textContent.trim() === "Show more")`)).toBe(true);
    await expectFocus(
      p,
      `document.activeElement?.classList?.contains("prop-text") === true && Boolean(document.activeElement.closest(".inspector .fields.properties"))`,
      { label: "Info expanded value element focused after Show more" },
    );

    // Long property name clamped to 200 chars with zero dt/dd overlap in Info.
    await openAndWaitFrame(p, ids.longName, `document.querySelector(".md-prop-name") !== null`);
    expect(await frameEval<number>(p, `(document.querySelector(".md-prop-name")?.textContent ?? "").length`)).toBeLessThanOrEqual(201);
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelector(".inspector .fields.properties") !== null`)).toBe(true);
    const nameGeom = await p.evaluate<{ len: number; overlap: boolean }>(`(() => {
      const dt = document.querySelector(".inspector .fields.properties dt");
      const dd = document.querySelector(".inspector .fields.properties dd");
      const r1 = dt.getBoundingClientRect();
      const r2 = dd.getBoundingClientRect();
      const overlap = r1.right > r2.left + 1 && r1.bottom > r2.top + 1 && r2.right > r1.left + 1 && r2.bottom > r1.top + 1;
      return { len: dt.textContent.length, overlap };
    })()`);
    expect(nameGeom.len).toBeLessThanOrEqual(201);
    expect(nameGeom.overlap).toBe(false);

    // 500 chips (under FL7's 1,000-node server cap): 20 -> 220 (280 still left!) focuses exact chip index 20 ("c20") in both reader and Info.
    await openAndWaitFrame(p, ids.manyChips, `document.querySelectorAll(".md-prop-chip").length === 20`);
    expect(await frameEval<number>(p, `document.querySelectorAll(".md-prop-chip").length`)).toBe(20);
    await p.evaluate(`document.querySelector(".frame-host iframe[data-frame-state='shown']")?.focus()`);
    const readerChipFocus = await frameEval<{ count: number; focusedText: string; isChip20: boolean }>(p, `(() => {
      document.querySelector('[data-role="property-more"]').click();
      const chips = document.querySelectorAll(".md-prop-chip");
      return {
        count: chips.length,
        focusedText: document.activeElement?.textContent?.trim() ?? "",
        isChip20: document.activeElement === chips[20],
      };
    })()`);
    expect(readerChipFocus).toEqual({ count: 220, focusedText: "c20", isChip20: true });
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties :is(.prop-chip, .tag-chip)").length === 20`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll(".inspector .prop-more-row button")].find(b => b.textContent.trim() === "480 more")`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties :is(.prop-chip, .tag-chip)").length === 220`)).toBe(true);
    await expectFocus(
      p,
      `document.activeElement === document.querySelectorAll(".inspector .fields.properties :is(.prop-chip, .tag-chip)")[20] && document.activeElement?.textContent?.trim() === "c20"`,
      { label: "Info chip 20 (c20) focused after 480 more" },
    );

    await openAndWaitFrame(p, ids.longChip, `document.querySelectorAll(".md-prop-chip").length === 1`);
    expect(await frameEval<number>(p, `(document.querySelector(".md-prop-chip")?.textContent ?? "").length`)).toBeLessThanOrEqual(201);
    await frameEval(p, `document.querySelector('[data-role="property-more"]').click()`);
    expect(await frameEval<number>(p, `(document.querySelector(".md-prop-chip")?.textContent ?? "").length`)).toBe(450);

    // Plain-text wrapped chip gets data-wrapped="1" and small radius while short and mixed-direction one-line chips stay pills; emptyMap renders "—"; Info rows share 1-column rhythm at 1440px.
    await openAndWaitFrame(p, ids.wrapChips, `document.querySelectorAll(".md-prop-chip").length === 3`);
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties :is(.prop-chip, .tag-chip)").length === 3`)).toBe(true);
    await p.evaluate(`(() => {
      const chips = document.querySelectorAll(".inspector .fields.properties :is(.prop-chip, .tag-chip)");
      chips[2]?.scrollIntoView({ block: "center" });
    })()`);
    await nextFrames(p, 2);
    const infoWrap = await p.evaluate<{ shortWrapped: string; shortRadius: string; bidiWrapped: string; bidiRadius: string; longWrapped: string; longRadius: string; emptyText: string; propCols: number; infoCols: number }>(`(() => {
      const chips = document.querySelectorAll(".inspector .fields.properties :is(.prop-chip, .tag-chip)");
      const rows = document.querySelectorAll(".inspector .fields.properties .field-row");
      const propRow = document.querySelector(".inspector .fields.properties .field-row");
      const infoRow = document.querySelector(".inspector .fields.info .field-row");
      return {
        shortWrapped: chips[0]?.dataset?.wrapped ?? "",
        shortRadius: chips[0] ? getComputedStyle(chips[0]).borderTopLeftRadius : "",
        bidiWrapped: chips[1]?.dataset?.wrapped ?? "",
        bidiRadius: chips[1] ? getComputedStyle(chips[1]).borderTopLeftRadius : "",
        longWrapped: chips[2]?.dataset?.wrapped ?? "",
        longRadius: chips[2] ? getComputedStyle(chips[2]).borderTopLeftRadius : "",
        emptyText: rows[1]?.querySelector("dd")?.textContent?.trim() ?? "",
        propCols: propRow ? getComputedStyle(propRow).gridTemplateColumns.trim().split(/\\s+/).length : 0,
        infoCols: infoRow ? getComputedStyle(infoRow).gridTemplateColumns.trim().split(/\\s+/).length : 0,
      };
    })()`);
    expect(infoWrap.shortWrapped).toBe("");
    expect(infoWrap.bidiWrapped).toBe("");
    expect(infoWrap.bidiRadius).toBe(infoWrap.shortRadius);
    expect(infoWrap.longWrapped).toBe("1");
    expect(infoWrap.longRadius).toBe("6px");
    expect(infoWrap.emptyText).toBe("—");
    expect(infoWrap.propCols).toBe(1);
    expect(infoWrap.infoCols).toBe(1);

    // Narrow the reader viewport briefly so the plain-text chip wraps inside the reader too while the mixed-direction chip stays a pill.
    await resize(p, { width: 390, height: 844, mobile: false }, `document.documentElement.clientWidth === 390`);
    await openAndWaitFrame(p, ids.wrapChips, `document.querySelectorAll(".md-prop-chip[data-wrapped='1']").length === 1`);
    const readerWrap = await frameEval<{ shortWrapped: string; shortRadius: string; bidiWrapped: string; bidiRadius: string; longWrapped: string; longRadius: string; emptyText: string }>(p, `(() => {
      const chips = document.querySelectorAll(".md-prop-chip");
      const rows = document.querySelectorAll(".md-prop-row");
      return {
        shortWrapped: chips[0]?.dataset?.wrapped ?? "",
        shortRadius: chips[0] ? getComputedStyle(chips[0]).borderTopLeftRadius : "",
        bidiWrapped: chips[1]?.dataset?.wrapped ?? "",
        bidiRadius: chips[1] ? getComputedStyle(chips[1]).borderTopLeftRadius : "",
        longWrapped: chips[2]?.dataset?.wrapped ?? "",
        longRadius: chips[2] ? getComputedStyle(chips[2]).borderTopLeftRadius : "",
        emptyText: rows[1]?.querySelector("dd")?.textContent?.trim() ?? "",
      };
    })()`);
    expect(readerWrap.shortWrapped).toBe("");
    expect(readerWrap.bidiWrapped).toBe("");
    expect(readerWrap.bidiRadius).toBe(readerWrap.shortRadius);
    expect(readerWrap.longWrapped).toBe("1");
    expect(readerWrap.longRadius).toBe("6px");
    expect(readerWrap.emptyText).toBe("—");
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);

    // Full label/value parity between reader and Info on both 4 plain properties and 6 mixed properties (list, No, —, nested).
    for (const [id, expectedCount] of [
      [ids.four, 4],
      [ids.six, 6],
    ] as const) {
      await openAndWaitFrame(p, id, `document.querySelectorAll(".md-prop-row").length === ${expectedCount}`);
      await ensureInfoOpen(p);
      expect(await p.until(`document.querySelectorAll(".inspector .fields.properties .field-row").length === ${expectedCount}`)).toBe(true);
      const readerPairs = await frameEval<Array<[string, string]>>(
        p,
        `[...document.querySelectorAll(".md-prop-row")].map(r => [r.querySelector("dt").textContent.trim(), [...r.querySelectorAll("dd > :not([hidden])")].map(el => el.textContent).join("").trim()])`,
      );
      const infoPairs = await p.evaluate<Array<[string, string]>>(
        `[...document.querySelectorAll(".inspector .fields.properties .field-row")].map(r => [r.querySelector("dt").textContent.trim(), [...r.querySelectorAll("dd > :not([hidden])")].map(el => el.textContent).join("").trim()])`,
      );
      expect(infoPairs.length).toBe(readerPairs.length);
      for (let i = 0; i < readerPairs.length; i++) {
        expect(infoPairs[i]![0]).toBe(readerPairs[i]![0]);
        // Normalize trailing "Show more" text differences for clamped nested values (Info wraps Show more inside .prop-value-wrap).
        const norm = (s: string) => s.replace(/Show more$/, "").trim();
        expect(norm(infoPairs[i]![1])).toBe(norm(readerPairs[i]![1]));
      }
      if (id === ids.six) {
        const nestedReader = await frameEval<string>(p, `document.querySelector(".md-prop-code")?.textContent ?? ""`);
        expect(nestedReader).toContain("level: 2");
        expect(nestedReader).not.toContain("{");
        const nestedInfo = await p.evaluate<string>(`document.querySelector(".inspector .fields.properties .prop-code")?.textContent ?? ""`);
        expect(nestedInfo).toContain("level: 2");
        expect(nestedInfo).not.toContain("{");
      }
      if (id === ids.four) await saveShot(p, "info-beside-light.png");
    }

    // JSON (valid & broken), YAML, text: Size, Parse error (only when broken), quiet Encoding / Content type / SHA-256 under More.
    for (const [id, expectErr] of [
      [ids.json, false],
      [ids.jsonBroken, true],
      [ids.yaml, false],
      [ids.text, false],
    ] as const) {
      await p.go(`${origin}/atoms/${id}`);
      expect(await p.until(`document.querySelector(".frame-host iframe[data-frame-state='shown']") !== null`)).toBe(true);
      await ensureInfoOpen(p);
      const beforeMore = await p.evaluate<{ headings: string[]; infoText: string }>(`({
        headings: [...document.querySelectorAll(".inspector .section-heading")].map(h => h.textContent),
        infoText: document.querySelector(".inspector .fields.info")?.textContent ?? "",
      })`);
      expect(beforeMore.headings).not.toContain("Content");
      expect(beforeMore.infoText).toContain("Size");
      expect(beforeMore.infoText.includes("Parse error")).toBe(expectErr);
      expect(await clickWhen(p, `[...document.querySelectorAll(".inspector button")].find(b => b.textContent.trim() === "More")`)).toBe(true);
      expect(await p.until(`document.querySelector(".inspector .fields.info-more")?.textContent?.includes("SHA-256") === true`)).toBe(true);
      const afterMore = await p.evaluate<{ text: string; quietCount: number }>(`({
        text: document.querySelector(".inspector .fields.info-more")?.textContent ?? "",
        quietCount: document.querySelectorAll(".inspector .fields.info-more .kv-quiet").length,
      })`);
      expect(afterMore.text).toContain("Encoding");
      expect(afterMore.text).toContain("Content type");
      expect(afterMore.text).toContain("SHA-256");
      expect(afterMore.quietCount).toBeGreaterThanOrEqual(3);
    }

    // 256 properties in Info (5 + "251 more" -> 256) and reader, focusing exact row 5 ("k005").
    await openAndWaitFrame(p, ids.props256, `document.querySelector('[data-role="properties-more"]')?.textContent?.trim() === "251 more"`);
    await p.evaluate(`document.querySelector(".frame-host iframe[data-frame-state='shown']")?.focus()`);
    const expandResult = await frameEval<{ focusedTag: string; inRow5: boolean; row5Key: string }>(
      p,
      `(() => {
        document.querySelector('[data-role="properties-more"]').click();
        const rows = document.querySelectorAll(".md-prop-row");
        const el = document.activeElement;
        return {
          focusedTag: el?.tagName ?? "",
          inRow5: Boolean(rows[5]?.contains(el)),
          row5Key: rows[5]?.querySelector("dt")?.textContent?.trim() ?? "",
        };
      })()`,
    );
    expect(expandResult.row5Key).toBe("k005");
    expect(expandResult.inRow5).toBe(true);
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties .field-row").length === 5`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll(".inspector .prop-list-more button")].find(b => b.textContent.trim() === "251 more")`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties .field-row").length === 256`)).toBe(true);
    await expectFocus(
      p,
      `(() => {
        const rows = document.querySelectorAll(".inspector .fields.properties .field-row");
        return rows[5]?.querySelector("dt")?.textContent?.trim() === "k005" && Boolean(rows[5]?.contains(document.activeElement));
      })()`,
      { label: "Info property row 5 (k005) focused after 251 more" },
    );

    // Phone 390px Info expand buttons meet >= 44 px touch target, plus light & dark screenshots.
    await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    try {
      await resize(p, { width: 390, height: 844, mobile: true }, `document.querySelector(".shell.narrow") !== null && !matchMedia("(hover: hover) and (pointer: fine)").matches`);
      await p.go(`${origin}/atoms/${ids.props256}`);
      expect(await clickWhen(p, `document.querySelector('.top-bar button[aria-label^="Info "]')`)).toBe(true);
      expect(await p.until(`document.querySelector(".prop-list-more button") !== null`)).toBe(true);
      const phoneBtnH = await p.evaluate<number>(`Math.round(document.querySelector(".prop-list-more button").getBoundingClientRect().height)`);
      expect(phoneBtnH).toBeGreaterThanOrEqual(44);
      await p.go(`${origin}/atoms/${ids.four}`);
      expect(await p.until(`document.querySelector(".frame-host iframe[data-frame-state='shown']") !== null`)).toBe(true);
      await saveShot(p, "04-phone-light.png");
      await setScheme(p, "dark");
      await saveShot(p, "04-phone-dark.png");
    } finally {
      await p.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
    }
  }, 60_000);

  test("FL19, SH11: folding Properties persists across notes and reloads, Info stays open, and failed PUT is silent", async () => {
    const p = page!;
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
    await setScheme(p, "light");

    // Start expanded on Note A (`ids.four`).
    await openAndWaitFrame(p, ids.four, `document.querySelector('[data-role="properties-toggle"]')?.getAttribute("aria-expanded") === "true"`);

    // Fold on Note A -> PUT /api/v1/me/prefs persists show_properties: false.
    await frameEval(p, `document.querySelector('[data-role="properties-toggle"]').click()`);
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').textContent.trim()`)).toContain("Properties (4)");
    // Wait for server persistence by polling GET /api/v1/me/prefs inside the page.
    expect(
      await p.evaluate<boolean>(`(async () => {
        for (let i = 0; i < 40; i++) {
          const r = await fetch("/api/v1/me/prefs");
          const d = await r.json();
          if (d.show_properties === false) return true;
          await new Promise(res => setTimeout(res, 25));
        }
        return false;
      })()`),
    ).toBe(true);

    // Open Note B (`ids.six`) -> starts folded as "Properties (6)", while Info ALWAYS shows Properties.
    await openAndWaitFrame(p, ids.six, `document.querySelector('[data-role="properties-toggle"]')?.textContent?.includes("Properties (6)")`);
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').getAttribute("aria-expanded")`)).toBe("false");
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties .field-row").length === 6`)).toBe(true);

    // Reload keeps folded state on the cold-reloaded frame itself.
    await p.reload();
    await waitFrame(p, `document.querySelector('[data-role="properties-toggle"]')?.textContent?.includes("Properties (6)")`, "reloaded folded frame");
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').getAttribute("aria-expanded")`)).toBe("false");

    // Unfold on Note B -> Note A starts expanded again.
    await frameEval(p, `document.querySelector('[data-role="properties-toggle"]').click()`);
    expect(
      await p.evaluate<boolean>(`(async () => {
        for (let i = 0; i < 40; i++) {
          const r = await fetch("/api/v1/me/prefs");
          const d = await r.json();
          if (d.show_properties === true) return true;
          await new Promise(res => setTimeout(res, 25));
        }
        return false;
      })()`),
    ).toBe(true);
    await openAndWaitFrame(p, ids.four, `document.querySelector('[data-role="properties-toggle"]')?.getAttribute("aria-expanded") === "true"`);

    // Folding the fault block persists show_properties: false, and unfolding restores true.
    await openAndWaitFrame(p, ids.protoLines, `document.querySelector(".md-props-fault .md-props-toggle") !== null`);
    await frameEval(p, `document.querySelector(".md-props-fault .md-props-toggle").click()`);
    expect(await frameEval<string>(p, `document.querySelector(".md-props-fault .md-props-toggle").getAttribute("aria-expanded")`)).toBe("false");
    expect(
      await p.evaluate<boolean>(`(async () => {
        for (let i = 0; i < 40; i++) {
          const r = await fetch("/api/v1/me/prefs");
          const d = await r.json();
          if (d.show_properties === false) return true;
          await new Promise(res => setTimeout(res, 25));
        }
        return false;
      })()`),
    ).toBe(true);
    await frameEval(p, `document.querySelector(".md-props-fault .md-props-toggle").click()`);
    expect(await frameEval<string>(p, `document.querySelector(".md-props-fault .md-props-toggle").getAttribute("aria-expanded")`)).toBe("true");
    expect(
      await p.evaluate<boolean>(`(async () => {
        for (let i = 0; i < 40; i++) {
          const r = await fetch("/api/v1/me/prefs");
          const d = await r.json();
          if (d.show_properties === true) return true;
          await new Promise(res => setTimeout(res, 25));
        }
        return false;
      })()`),
    ).toBe(true);
    await openAndWaitFrame(p, ids.four, `document.querySelector('[data-role="properties-toggle"]')?.getAttribute("aria-expanded") === "true"`);

    // Folding followed immediately by reload persists via pagehide keepalive PUT.
    await frameEval(p, `document.querySelector('[data-role="properties-toggle"]').click()`);
    await p.reload();
    await waitFrame(p, `document.querySelector('[data-role="properties-toggle"]')?.textContent?.includes("Properties (4)")`, "immediate-reload folded frame");
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').getAttribute("aria-expanded")`)).toBe("false");
    await frameEval(p, `document.querySelector('[data-role="properties-toggle"]').click()`);
    expect(
      await p.evaluate<boolean>(`(async () => {
        for (let i = 0; i < 40; i++) {
          const r = await fetch("/api/v1/me/prefs");
          const d = await r.json();
          if (d.show_properties === true) return true;
          await new Promise(res => setTimeout(res, 25));
        }
        return false;
      })()`),
    ).toBe(true);

    // Failed PUT /api/v1/me/prefs (500): local fold stays, zero failure banner, next opening in the same page and after reload follows server (expanded).
    await p.evaluate(`(() => {
      window.__samePageMark = true;
      window.__origFetchPrefs = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/me/prefs") && init?.method === "PUT") {
          return Promise.resolve(new Response(JSON.stringify({ error: "store.failed" }), { status: 500, headers: { "content-type": "application/json" } }));
        }
        return window.__origFetchPrefs(input, init);
      };
    })()`);
    try {
      await frameEval(p, `document.querySelector('[data-role="properties-toggle"]').click()`);
      expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').getAttribute("aria-expanded")`)).toBe("false");
      await nextFrames(p, 4);
      expect(await p.evaluate<boolean>(`document.querySelector(".banner.failure") === null`)).toBe(true);
      // Second opening in the SAME page (click inside the shell, no reload/navigation) follows the server value (expanded).
      const hasSixRow = () =>
        p.evaluate<boolean>(`document.querySelector('[data-tree-id="${ids.six}"]') !== null`);
      if (!(await hasSixRow())) {
        const backClicked = await p.evaluate<boolean>(`(() => {
          const back = document.querySelector(".explorer-back");
          if (back) { back.click(); return true; }
          const toggle = document.querySelector("[data-tree-toggle]");
          if (toggle && toggle.getAttribute("aria-expanded") === "false") { toggle.click(); return true; }
          return false;
        })()`);
        if (backClicked) {
          await p.until(`document.querySelector('[data-tree-id="${ids.six}"]') !== null`);
        }
      }
      await pressNoteAndWaitFrame(
        p,
        ids.six!,
        `document.querySelectorAll(".md-prop-row").length === 6 && document.querySelector('[data-role="properties-toggle"]')?.getAttribute("aria-expanded") === "true"`,
        "same-page second opening",
      );
      expect(await p.evaluate<boolean>(`window.__samePageMark === true`)).toBe(true);
    } finally {
      await p.evaluate(`if (window.__origFetchPrefs) { window.fetch = window.__origFetchPrefs; delete window.__origFetchPrefs; } delete window.__samePageMark;`);
    }
    // Reload restores server state (true -> expanded) on the cold-reloaded frame itself.
    await p.reload();
    await waitFrame(p, `document.querySelector('[data-role="properties-toggle"]')?.getAttribute("aria-expanded") === "true"`, "reloaded expanded frame");
  }, 60_000);

  test("FL19: Properties render the same rows in Focus (reader and Info)", async () => {
    const p = page!;
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
    await setScheme(p, "light");

    await p.go(`${origin}/atoms/${folderId}`);
    expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions .button.quiet")].find(b => b.textContent.trim() === "Focus")`)).toBe(true);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && !document.documentElement.hasAttribute("data-move")`)).toBe(true);
    await pressNoteAndWaitFrame(p, ids.four!, `document.querySelectorAll(".md-prop-row").length === 4`, "Focus note properties");
    const rowsOf = (row: string) =>
      `[...document.querySelectorAll('${row}')].map(r => [r.querySelector("dt").textContent.trim(), [...r.querySelectorAll("dd > :not([hidden])")].map(el => el.textContent).join("").trim()])`;
    const inReader = await frameEval<[string, string][]>(p, rowsOf(".md-prop-row"));
    expect(inReader.map(([name]) => name)).toEqual(["version", "zip", "done", "due"]);
    expect(inReader.every(([, value]) => value !== "")).toBe(true);

    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelectorAll(".inspector .fields.properties .field-row").length === 4`)).toBe(true);
    expect(await p.evaluate<[string, string][]>(rowsOf(".inspector .fields.properties .field-row"))).toEqual(inReader);

    expect(await clickWhen(p, `[...document.querySelectorAll(".focus-desk button")].find(b => b.textContent.trim() === "Leave Focus")`)).toBe(true);
    expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null && document.querySelector(".side-bar") !== null && !document.documentElement.hasAttribute("data-move")`)).toBe(true);
  }, 45_000);

  test("FL19, SH11: read-only viewer sees broken-properties fault without Edit guidance in reader and Info", async () => {
    const p = page!;
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.documentElement.clientWidth === 1440`);
    await setScheme(p, "light");

    // Sign out Ada via You and sign in as read-only viewer Bea.
    expect(await signOut(p)).toBe(true);
    expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
    await showPasswordSignIn(p);
    await setInput(p, '.sign-in input[name="name"]', BEA.name);
    await setInput(p, '.sign-in input[name="password"]', BEA.password);
    expect(await clickWhen(p, `document.querySelector('.sign-in button[type="submit"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);

    await openAndWaitFrame(p, ids.readOnlyFault, `document.querySelector(".md-props-fault-guidance") !== null`);
    const readerGuidance = await frameEval<string>(p, `document.querySelector(".md-props-fault-guidance")?.textContent?.trim() ?? ""`);
    expect(readerGuidance).toBe("There is a mistake in the lines at the top of this note.");
    expect(readerGuidance).not.toContain("Edit the note to correct it.");

    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelector(".inspector .fields.info")?.textContent?.includes("Can view only") === true`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector .prop-fault-guidance") !== null`)).toBe(true);
    const infoGuidance = await p.evaluate<string>(`document.querySelector(".inspector .prop-fault-guidance")?.textContent?.trim() ?? ""`);
    expect(infoGuidance).toBe("There is a mistake in the lines at the top of this note.");
    expect(infoGuidance).not.toContain("Edit the note to correct it.");
  }, 45_000);

  test("FL19: queries always stands last as one collapsed line (count + Show) with focus restore in reader and Info", async () => {
    const p = page!;
    const queries = Array.from({ length: 22 }, (_, i) => `  - "query item ${i + 1} for testing"`).join("\n");
    const md = [
      "---",
      "queries:",
      queries,
      "tags:",
      "  - heating",
      "  - house",
      "  - decision",
      "supersedes: First idea for heating",
      "---",
      "",
      "# What we decided about heating",
      "",
      "We take a heat pump and keep the radiators we have.",
      "",
    ].join("\n");
    const qNoteId = await createFile("Queries note.md", "atom.file.markdown", md);
    const saveQueryShot = async (filename: string) => {
      if (process.env.SAVE_QUERIES_PICS !== "1") return;
      const outDir = process.env.QUERIES_PICS_DIR ?? join(PICS_DIR, "..", "queries");
      mkdirSync(outDir, { recursive: true });
      const shot = await p.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(outDir, filename), Buffer.from(String((shot as { data?: string }).data ?? ""), "base64"));
    };

    // Sign back in as Ada (editor) after the previous read-only Bea test.
    expect(await signOut(p)).toBe(true);
    expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
    await showPasswordSignIn(p);
    await setInput(p, '.sign-in input[name="name"]', ADA.name);
    await setInput(p, '.sign-in input[name="password"]', ADA.password);
    expect(await clickWhen(p, `document.querySelector('.sign-in button[type="submit"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);

    // Desktop light: reader + Info order and collapsed state.
    await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);
    await setScheme(p, "light");
    await openAndWaitFrame(p, qNoteId, `document.querySelector('[data-role="queries-summary"]') !== null`);
    const readerOrder = await frameEval<string[]>(p, `[...document.querySelectorAll(".md-prop-row dt")].map(dt => dt.textContent.trim())`);
    expect(readerOrder).toEqual(["tags", "supersedes", "queries"]);
    expect(await frameEval<string>(p, `document.querySelector('[data-role="queries-summary"] .md-prop-queries-count')?.textContent?.trim() ?? ""`)).toBe("22");
    expect(await frameEval<boolean>(p, `document.querySelector('[data-role="queries-expanded"]')?.hidden === true`)).toBe(true);
    expect(await frameEval<string>(p, `document.querySelector('[data-role="queries-summary"] button')?.getAttribute("aria-expanded") ?? ""`)).toBe("false");

    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelector('.inspector [data-role="queries-summary"]') !== null`)).toBe(true);
    const infoOrder = await p.evaluate<string[]>(`[...document.querySelectorAll(".inspector .fields.properties .field-row dt")].map(dt => dt.textContent.trim())`);
    expect(infoOrder).toEqual(["tags", "supersedes", "queries"]);
    expect(await p.evaluate<string>(`document.querySelector('.inspector [data-role="queries-summary"] .prop-queries-count')?.textContent?.trim() ?? ""`)).toBe("22");
    expect(await p.evaluate<boolean>(`document.querySelector('.inspector [data-role="queries-expanded"]') === null`)).toBe(true);
    await saveQueryShot("desktop-light-collapsed.png");

    // Expand in Info -> focuses first query, shows 20 + "2 more" + "Show fewer", then collapse returns focus to Show.
    expect(await clickWhen(p, `document.querySelector('.inspector [data-role="queries-summary"] button')`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector .prop-queries-item").length === 20`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "query item 1 for testing"`, { label: "Info first query focused" });
    await saveQueryShot("desktop-light-expanded.png");
    expect(await clickWhen(p, `[...document.querySelectorAll(".inspector .prop-queries-actions button")].find(b => b.textContent.trim() === "2 more")`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector .prop-queries-item").length === 22`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "query item 21 for testing"`, { label: "Info first newly revealed query focused" });
    expect(await clickWhen(p, `[...document.querySelectorAll(".inspector .prop-queries-actions button")].find(b => b.textContent.trim() === "Show fewer")`)).toBe(true);
    expect(await p.until(`document.querySelector('.inspector [data-role="queries-summary"] button') !== null`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent?.trim() === "Show" && document.activeElement?.closest('.inspector [data-role="queries-summary"]') !== null`, { label: "Info Show button focused after Show fewer" });

    // Expand in reader iframe -> focuses first query, "2 more" reveals 22, "Show fewer" returns focus to Show.
    await p.evaluate(`document.querySelector(".frame-host iframe[data-frame-state='shown']")?.focus()`);
    expect(await frameEval<boolean>(p, `(() => { const b = document.querySelector('[data-role="queries-summary"] button'); b?.click(); return !!b; })()`)).toBe(true);
    expect(await frameEval<number>(p, `document.querySelectorAll(".md-prop-queries-item").length`)).toBe(20);
    expect(await frameEval<string>(p, `document.activeElement?.textContent?.trim() ?? ""`)).toBe("query item 1 for testing");
    expect(await frameEval<boolean>(p, `(() => { const b = [...document.querySelectorAll(".md-prop-queries-actions button")].find(x => x.textContent.trim() === "2 more"); b?.click(); return !!b; })()`)).toBe(true);
    expect(await frameEval<number>(p, `document.querySelectorAll(".md-prop-queries-item").length`)).toBe(22);
    expect(await frameEval<string>(p, `document.activeElement?.textContent?.trim() ?? ""`)).toBe("query item 21 for testing");
    expect(await frameEval<boolean>(p, `(() => { const b = [...document.querySelectorAll(".md-prop-queries-actions button")].find(x => x.textContent.trim() === "Show fewer"); b?.click(); return !!b; })()`)).toBe(true);
    expect(await frameEval<string>(p, `document.activeElement?.textContent?.trim() ?? ""`)).toBe("Show");
    expect(await frameEval<boolean>(p, `document.querySelector('[data-role="queries-expanded"]')?.hidden === true`)).toBe(true);

    // Desktop dark screenshot (collapsed + expanded).
    await setScheme(p, "dark");
    await saveQueryShot("desktop-dark-collapsed.png");
    expect(await clickWhen(p, `document.querySelector('.inspector [data-role="queries-summary"] button')`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector .prop-queries-item").length === 22`)).toBe(true);
    await saveQueryShot("desktop-dark-expanded.png");
    expect(await clickWhen(p, `[...document.querySelectorAll(".inspector .prop-queries-actions button")].find(b => b.textContent.trim() === "Show fewer")`)).toBe(true);

    // Phone light + dark screenshots (390x844, reader collapsed + expanded).
    await resize(p, { width: 390, height: 844, mobile: true }, `document.documentElement.clientWidth === 390`);
    await setScheme(p, "light");
    await saveQueryShot("phone-light-collapsed.png");
    expect(await frameEval<boolean>(p, `(() => { const b = document.querySelector('[data-role="queries-summary"] button'); b?.click(); return !!b; })()`)).toBe(true);
    expect(await frameEval<boolean>(p, `document.querySelector('[data-role="queries-expanded"]')?.hidden === false`)).toBe(true);
    await saveQueryShot("phone-light-expanded.png");
    await setScheme(p, "dark");
    await saveQueryShot("phone-dark-expanded.png");
    expect(await frameEval<boolean>(p, `(() => { const b = [...document.querySelectorAll(".md-prop-queries-actions button")].find(x => x.textContent.trim() === "Show fewer"); b?.click(); return !!b; })()`)).toBe(true);
    await saveQueryShot("phone-dark-collapsed.png");
  }, 60_000);
});
