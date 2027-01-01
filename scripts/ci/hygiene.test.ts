// P3 determinism & platform hygiene guards: prevents reintroducing flaky sleeps,
// locale-dependent test assertions, uncached Swift helper builds, hard-coded file counts,
// Docker anonymous volume leaks, same-selector wait-then-click pairs, or post-load raw
// Emulation.setDeviceMetricsOverride calls across macOS and Linux runs.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { compileNotifyHelperCached } from "../release/build-macos-bundle";
import { checkLaunchServices, parseLaunchServicesBundlePaths } from "../macos/clean-launchservices";
import { CLUSTER_TEST_TARGETS } from "../test-cluster";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function walkFiles(dir: string, predicate: (rel: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else {
      const rel = relative(REPO_ROOT, full).replace(/\\/g, "/");
      if (predicate(rel)) out.push(rel);
    }
  }
  return out.sort();
}

/** Strips JS/TS line & block comments while preserving string/template literals verbatim. */
function stripJsComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i]!;
        out += c;
        if (c === "\\" && i + 1 < src.length) {
          out += src[i + 1]!;
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Extracts comment-free argument bodies of every `fnName(...)` call outside strings and comments. */
function extractCallBodies(src: string, fnName: string): string[] {
  const clean = stripJsComments(src);
  const bodies: string[] = [];
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < clean.length) {
        if (clean[i] === "\\" && i + 1 < clean.length) {
          i += 2;
          continue;
        }
        if (clean[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (
      clean.startsWith(fnName, i) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(clean[i - 1]!))
    ) {
      let j = i + fnName.length;
      while (j < clean.length && /\s/.test(clean[j]!)) j++;
      if (clean[j] === "(") {
        const open = j;
        let depth = 0;
        let k = open;
        while (k < clean.length) {
          const c = clean[k]!;
          if (c === "'" || c === '"' || c === "`") {
            const q = c;
            k++;
            while (k < clean.length) {
              if (clean[k] === "\\" && k + 1 < clean.length) {
                k += 2;
                continue;
              }
              if (clean[k] === q) {
                k++;
                break;
              }
              k++;
            }
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") {
            depth--;
            if (depth === 0) {
              bodies.push(clean.slice(open + 1, k));
              i = k + 1;
              break;
            }
          }
          k++;
        }
        if (depth !== 0) break;
        continue;
      }
    }
    i++;
  }
  return bodies;
}

const PROD_BUNDLE_ID_RE = /["'`]com\.avioos\.avioos(?:\.notify)?["'`]/;

function checkBundleTestHygiene(rel: string, rawText: string): string[] {
  const issues: string[] = [];
  const clean = stripJsComments(rawText);
  const assembleCalls = extractCallBodies(rawText, "assembleMacBundle");
  if (assembleCalls.length > 0) {
    if (extractCallBodies(rawText, "unregisterTestBundlesUnder").length === 0) {
      issues.push(`${rel}: calls assembleMacBundle() without unregisterTestBundlesUnder() cleanup`);
    }
    for (const callBody of assembleCalls) {
      const hasBundleIdProp = /\bbundleId\s*(?::|[,}\s])/.test(callBody);
      if (!hasBundleIdProp || /\bbundleId\s*:\s*undefined\b/.test(callBody)) {
        issues.push(`${rel}: assembleMacBundle() call omits test-only bundleId`);
      }
      if (/\b(?:bundleId|notifyBundleId)\s*:\s*["'`]com\.avioos\.avioos(?:\.notify)?["'`]/.test(callBody)) {
        issues.push(`${rel}: assembleMacBundle() uses production com.avioos.avioos* bundleId`);
      }
    }
  }
  const zipCalls = extractCallBodies(rawText, "buildTestMacBundleZip");
  if (zipCalls.length > 0) {
    if (extractCallBodies(rawText, "unregisterTestBundlesUnder").length === 0) {
      issues.push(`${rel}: calls buildTestMacBundleZip() without unregisterTestBundlesUnder() cleanup`);
    }
    for (const callBody of zipCalls) {
      if (PROD_BUNDLE_ID_RE.test(callBody)) {
        issues.push(`${rel}: buildTestMacBundleZip() uses production com.avioos.avioos* bundleId`);
      }
    }
  }
  if (clean.includes("install.sh") && /Bun\.spawn(?:Sync)?\s*\(\s*\[\s*["']sh["']/.test(clean) && !clean.includes("AVIOOS_LSREGISTER")) {
    issues.push(`${rel}: executes install.sh without injecting AVIOOS_LSREGISTER`);
  }
  return issues;
}

const ALLOWED_TIMER_WAIT_RE = /\/\/\s*timer-wait:\s*(?:confirm\b.*\b(?:does|did)\s+not\b|(?:wait\s+)?past\s+the\s+(\d+(?:_\d+)*)\s*(ms|s)\s+guard\b)/i;

function getAllowedTimerWaitComment(lines: string[], idx: number): { ok: boolean; guardMs: number | null } {
  const check = (text: string): { ok: boolean; guardMs: number | null } | null => {
    const m = text.match(ALLOWED_TIMER_WAIT_RE);
    if (!m) return null;
    if (m[1] !== undefined) {
      const raw = Number(m[1].replaceAll("_", ""));
      const guardMs = m[2]!.toLowerCase() === "s" ? raw * 1000 : raw;
      return { ok: true, guardMs };
    }
    return { ok: true, guardMs: null };
  };
  const own = check(lines[idx] ?? "");
  if (own) return own;
  for (let j = idx - 1; j >= 0; j--) {
    const candidate = lines[j]!.trim();
    if (candidate === "") continue;
    return check(candidate) ?? { ok: false, guardMs: null };
  }
  return { ok: false, guardMs: null };
}

function parseLiteralMs(expr: string): number | null {
  const trimmed = expr.trim();
  return /^\d+(?:_\d+)*$/.test(trimmed) ? Number(trimmed.replaceAll("_", "")) : null;
}

/** Extracts the 2nd top-level argument of a `setTimeout(...)` call starting at `startIdx` in `raw`. */
function extractSecondArg(raw: string, openParenIdx: number): string | null {
  let depth = 1;
  let commaCount = 0;
  let argStart = -1;
  let i = openParenIdx + 1;
  while (i < raw.length && depth > 0) {
    const c = raw[i]!;
    if (c === "'" || c === '"' || c === "`") {
      const q = c;
      i++;
      while (i < raw.length) {
        if (raw[i] === "\\" && i + 1 < raw.length) {
          i += 2;
          continue;
        }
        if (raw[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) {
        return commaCount === 1 ? raw.slice(argStart, i) : null;
      }
    } else if (c === "," && depth === 1) {
      commaCount++;
      if (commaCount === 1) argStart = i + 1;
      else if (commaCount === 2) return raw.slice(argStart, i);
    }
    i++;
  }
  return null;
}

function isShortPollingLoop(lines: string[], idx: number, sleepMs: number): boolean {
  if (sleepMs > 150) return false;
  const line = lines[idx] ?? "";
  if (/\bfor\s*\([^)]*(?:Date\.now\s*\(|performance\.now\s*\(|deadline)/.test(line)) return true;
  // Walk backwards tracking brace depth to inspect only truly enclosing loop headers.
  let depth = 0;
  for (let j = idx - 1; j >= Math.max(0, idx - 20); j--) {
    const code = (lines[j] ?? "").replace(/\/\/.*$/, "");
    const opens = (code.match(/\{/g) ?? []).length;
    const closes = (code.match(/\}/g) ?? []).length;
    if (opens > closes && depth === 0) {
      const header = (j > 0 ? `${lines[j - 1]}\n` : "") + code;
      const before = lines.slice(Math.max(0, j - 3), j + 1).join("\n");
      if (/\b(?:while|for)\s*\([^)]*(?:Date\.now\s*\(|performance\.now\s*\(|!\s*[A-Za-z_$][\w$]*)/.test(header)) {
        return true;
      }
      const deadlineVarMatch = before.match(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:Date|performance)\.now\s*\(/);
      if (deadlineVarMatch && new RegExp(`\\b(?:while|for)\\s*\\([^)]*\\b${deadlineVarMatch[1]}\\b`).test(header)) {
        return true;
      }
      if (/\b(?:const|let)\s+[A-Za-z_$][\w$]*\s*=\s*[^;\n]*\b(?:deadline|started)\s*\+/.test(before) && /\b(?:while|for)\s*\(/.test(header)) {
        return true;
      }
    }
    depth += closes - opens;
    if (depth < 0) depth = 0;
  }
  return false;
}

/**
 * Checks a shell test file for blind Bun.sleep / Bun.sleepSync / bun `sleep` calls and `setTimeout(`.
 * Note: one look after a fixed number of animation frames (`requestAnimationFrame`) is intentionally not caught.
 */
function checkTimerWaits(rel: string, rawText: string): string[] {
  const issues: string[] = [];
  const lines = rawText.split(/\r?\n/);
  const bunSleepNames = new Set<string>();
  for (const m of rawText.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']bun["']/g)) {
    for (const part of m[1]!.split(",")) {
      const sm = part.trim().match(/^sleep(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (sm) bunSleepNames.add(sm[1] ?? "sleep");
    }
  }
  const bunSleepCallRe = bunSleepNames.size > 0 ? new RegExp(`(?<!\\.)\\b(?:${[...bunSleepNames].join("|")})\\s*\\(\\s*([^,)]*)`) : null;

  let inWaitFor = false;
  let waitForDepth = 0;
  let waitForSawDeadline = false;

  const lineStarts: number[] = [];
  let offset = 0;
  for (const l of lines) {
    lineStarts.push(offset);
    offset += l.length + 1;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const code = trimmed.startsWith("//") ? "" : line.replace(/\/\/.*$/, "");

    if (!inWaitFor && /^(?:export\s+)?(?:async\s+)?function\s+(?:waitFor|waitUntil)\b/.test(trimmed)) {
      const opens = (code.match(/\{/g) ?? []).length;
      const closes = (code.match(/\}/g) ?? []).length;
      if (opens > closes) {
        inWaitFor = true;
        waitForDepth = opens - closes;
        waitForSawDeadline = code.includes("deadline") || code.includes("Date.now()");
      }
    } else if (inWaitFor && code !== "") {
      if (code.includes("deadline") || code.includes("Date.now()")) waitForSawDeadline = true;
      waitForDepth += (code.match(/\{/g) ?? []).length - (code.match(/\}/g) ?? []).length;
      if (waitForDepth <= 0) {
        inWaitFor = false;
        waitForDepth = 0;
        waitForSawDeadline = false;
      }
    }

    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;

    const reason = getAllowedTimerWaitComment(lines, i);
    const checkDelayReason = (sleepMs: number | null, label: string): void => {
      if (!reason.ok) {
        issues.push(`${rel}:${i + 1}: ${label}: ${trimmed}`);
      } else if (reason.guardMs !== null && (sleepMs === null || reason.guardMs > sleepMs)) {
        issues.push(`${rel}:${i + 1}: timer-wait guard (${reason.guardMs} ms) exceeds sleep (${sleepMs ?? "non-literal"} ms): ${trimmed}`);
      }
    };

    // Flag every `setTimeout(` without an allowed reason unless its 2nd argument is a literal integer <= 50.
    for (const tm of code.matchAll(/\bsetTimeout\s*\(/g)) {
      const openIdx = lineStarts[i]! + tm.index! + tm[0].length - 1;
      const secondArg = extractSecondArg(rawText, openIdx);
      const ms = secondArg !== null ? parseLiteralMs(secondArg) : null;
      if (ms !== null && ms <= 50) continue;
      checkDelayReason(ms, `setTimeout(${secondArg?.trim() ?? "?"}) without allowed timer-wait reason`);
    }

    // Flag `Bun.sleepSync(` unconditionally unless it carries an allowed reason (never excused by poll loops).
    const syncMatch = code.match(/\bBun\.sleepSync\s*\(\s*([^,)]*)/);
    if (syncMatch) {
      checkDelayReason(parseLiteralMs(syncMatch[1] ?? ""), "unmarked or loose Bun.sleepSync reason");
    }

    // Flag `Bun.sleep(` and `sleep` imported from `"bun"`.
    const bunMatch = code.match(/\bBun\.sleep\s*\(\s*([^,)]*)/);
    const impMatch = bunSleepCallRe ? code.match(bunSleepCallRe) : null;
    for (const m of [bunMatch, impMatch]) {
      if (!m) continue;
      const ms = parseLiteralMs(m[1] ?? "");
      if (inWaitFor && waitForSawDeadline) continue;
      if (ms !== null && isShortPollingLoop(lines, i, ms)) continue;
      checkDelayReason(ms, "unmarked or loose Bun.sleep reason");
    }
  }
  return issues;
}

/**
 * Finds positive one-time `expect(await <page>.evaluate(... document.activeElement ...))` checks (should use `expectFocus`).
 * Note: `document.activeElement` read into a `const` or object literal is intentionally not caught.
 */
function findOneTimeActiveElementChecks(rel: string, rawText: string): string[] {
  const issues: string[] = [];
  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
    if (!line.includes("document.activeElement")) continue;
    if (!/\bexpect\s*\(\s*await\s+[A-Za-z_$][\w$]*!?\s*\.evaluate\b/.test(line)) continue;
    const prev = i > 0 ? lines[i - 1]!.trim() : "";
    if (/\/\/\s*focus-stayed:/.test(line) || /\/\/\s*focus-stayed:/.test(prev)) continue;
    // Allow negative checks: asserting focus is on body, or asserting focus is NOT on a non-body target.
    if (/document\.activeElement\s*===\s*document\.body\b/.test(line)) continue;
    if (/\.not\.toBe\(\s*["'`]BODY["'`]\s*\)/.test(line)) {
      issues.push(`${rel}:${i + 1}: one-time document.activeElement check in evaluate() — use expectFocus(): ${trimmed}`);
      continue;
    }
    if (/document\.activeElement(?:\?\.)?tagName\s*!==\s*["'`]IFRAME["'`]/.test(line)) continue;
    if (/\.not\.toBe\(/.test(line)) continue;
    issues.push(`${rel}:${i + 1}: one-time document.activeElement check in evaluate() — use expectFocus(): ${trimmed}`);
  }
  return issues;
}

describe("P3 determinism and hygiene guards", () => {
  test("timer-wait guard enforces allowed reasons, guard bounds, Bun.sleepSync, imported sleep, and all setTimeout forms", () => {
    const sample = [
      `import { sleep } from "bun";`,
      `async function waitFor(fn) {`,
      `  const deadline = Date.now() + 5000;`,
      `  while (Date.now() < deadline) {`,
      `    await Bun.sleep(40);`,
      `  }`,
      `}`,
      `await Bun.sleep(100);`,
      `// timer-wait: settle effects`,
      `await Bun.sleep(150);`,
      `// timer-wait: confirm late answer does not steal focus`,
      `await Bun.sleep(200);`,
      `// timer-wait: confirm it is not broken`,
      `await Bun.sleep(200);`,
      `// timer-wait: confirm do not drop`,
      `await Bun.sleep(200);`,
      `// timer-wait: wait past the 500 ms guard`,
      `await Bun.sleep(560);`,
      `// timer-wait: past the 200 ms guard`,
      `await Bun.sleep(150);`,
      `await p.evaluate(\`new Promise<void>(r => setTimeout(r, 250))\`);`,
      `await new Promise(r => setTimeout(r, 0));`,
      `await new Promise(r => setTimeout(r,`,
      `  50));`,
      `await new Promise(r => setTimeout(r, delayMs));`,
      `window.fetch = async (input, init) => {`,
      `  await new Promise(r => setTimeout(r, 200));`,
      `  return orig(input, init);`,
      `};`,
      `Bun.sleepSync(10);`,
      `await sleep(100);`,
      `for (let i = 0; i < 10; i++) {`,
      `  await Bun.sleep(50);`,
      `}`,
      `for (let step = 0; step < 5; step++) {`,
      `  await Bun.sleep(50);`,
      `}`,
      `let ready = false;`,
      `while (!ready) {`,
      `  await Bun.sleep(50);`,
      `}`,
      `const perfEnd = performance.now() + 1000;`,
      `while (performance.now() < perfEnd) {`,
      `  await Bun.sleep(25);`,
      `}`,
    ].join("\n");
    expect(checkTimerWaits("sample.test.ts", sample)).toEqual([
      `sample.test.ts:8: unmarked or loose Bun.sleep reason: await Bun.sleep(100);`,
      `sample.test.ts:10: unmarked or loose Bun.sleep reason: await Bun.sleep(150);`,
      `sample.test.ts:14: unmarked or loose Bun.sleep reason: await Bun.sleep(200);`,
      `sample.test.ts:16: unmarked or loose Bun.sleep reason: await Bun.sleep(200);`,
      `sample.test.ts:20: timer-wait guard (200 ms) exceeds sleep (150 ms): await Bun.sleep(150);`,
      `sample.test.ts:21: setTimeout(250) without allowed timer-wait reason: await p.evaluate(\`new Promise<void>(r => setTimeout(r, 250))\`);`,
      `sample.test.ts:25: setTimeout(delayMs) without allowed timer-wait reason: await new Promise(r => setTimeout(r, delayMs));`,
      `sample.test.ts:27: setTimeout(200) without allowed timer-wait reason: await new Promise(r => setTimeout(r, 200));`,
      `sample.test.ts:30: unmarked or loose Bun.sleepSync reason: Bun.sleepSync(10);`,
      `sample.test.ts:31: unmarked or loose Bun.sleep reason: await sleep(100);`,
      `sample.test.ts:33: unmarked or loose Bun.sleep reason: await Bun.sleep(50);`,
      `sample.test.ts:36: unmarked or loose Bun.sleep reason: await Bun.sleep(50);`,
    ]);
  });

  test("Chrome shell tests have no unmarked blind Bun.sleep calls or setTimeout > 50 ms", () => {
    const shellTests = walkFiles(join(REPO_ROOT, "src/server"), rel => /^src\/server\/(?:shell|part6b)-.*\.test\.ts$/.test(rel));
    expect(shellTests.length).toBeGreaterThan(0);

    const unmarked: string[] = [];
    for (const rel of shellTests) {
      unmarked.push(...checkTimerWaits(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(unmarked).toEqual([]);
  });

  test("activeElement guard flags positive one-time checks and allows body / negative / focus-stayed checks", () => {
    const sample = [
      `expect(await p.evaluate<boolean>(\`document.activeElement === document.querySelector(".a")\`)).toBe(true);`,
      `expect(await p.evaluate<boolean>(\`document.activeElement === document.body\`)).toBe(true);`,
      `expect(await p.evaluate<boolean>(\`document.activeElement?.tagName !== "IFRAME"\`)).toBe(true);`,
      `expect(await p.evaluate<string>(\`document.activeElement?.tagName ?? ""\`)).not.toBe("BODY");`,
      `// focus-stayed: stayed on title after resize`,
      `expect(await p.evaluate<boolean>(\`document.activeElement?.classList.contains("title")\`)).toBe(true);`,
      `await expectFocus(p, \`document.activeElement === document.querySelector(".a")\`);`,
    ].join("\n");
    expect(findOneTimeActiveElementChecks("sample.test.ts", sample)).toEqual([
      `sample.test.ts:1: one-time document.activeElement check in evaluate() — use expectFocus(): expect(await p.evaluate<boolean>(\`document.activeElement === document.querySelector(".a")\`)).toBe(true);`,
      `sample.test.ts:4: one-time document.activeElement check in evaluate() — use expectFocus(): expect(await p.evaluate<string>(\`document.activeElement?.tagName ?? ""\`)).not.toBe("BODY");`,
    ]);
  });

  test("Chrome shell tests use expectFocus for positive document.activeElement checks", () => {
    const shellTests = walkFiles(join(REPO_ROOT, "src/server"), rel => /^src\/server\/(?:shell|part6b)-.*\.test\.ts$/.test(rel));
    const offenders: string[] = [];
    for (const rel of shellTests) {
      offenders.push(...findOneTimeActiveElementChecks(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(offenders).toEqual([]);
  });

  test("the Find shortcut guard catches a modifier fixed to one system, on one line or over several", () => {
    const sample = [
      `await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "k", code: "KeyK", modifiers: 4 });`,
      `await p.send("Input.dispatchKeyEvent", {`,
      `  type: "keyDown",`,
      `  modifiers: 2,`,
      `  key: "k",`,
      `});`,
      `await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "k", code: "KeyK" });`,
      `await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", modifiers: 4 });`,
      `await pressFindKey(p);`,
    ].join("\n");
    expect(findRawFindKeys("sample.test.ts", sample)).toEqual([
      "sample.test.ts:1: the Find shortcut is ⌘K on a Mac and Ctrl+K elsewhere — use pressFindKey()",
      "sample.test.ts:2: the Find shortcut is ⌘K on a Mac and Ctrl+K elsewhere — use pressFindKey()",
    ]);
  });

  test("test files press the Find shortcut only through pressFindKey() in src/server/testing/chrome.ts", () => {
    const testFiles = walkFiles(join(REPO_ROOT, "src/server"), rel => /\.test\.tsx?$/.test(rel));
    expect(testFiles.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const rel of testFiles) offenders.push(...findRawFindKeys(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    expect(offenders).toEqual([]);
  });

  test("the mouse guard catches a point measured once and pressed after", () => {
    const sample = [
      `const at = await p.evaluate<Point>(\`(() => { const r = document.querySelector(".a").getBoundingClientRect(); return { x: r.left, y: r.top }; })()\`);`,
      `await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });`,
      `// mouse-at: a place in the frame, not a control`,
      `await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });`,
      `await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 20, y: 200, button: "left", clickCount: 1 });`,
      `await pressMouse(p, \`document.querySelector(".a")\`);`,
      `const hp = await handlePoint(p, ".split-handle");`,
      `await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", clickCount: 2 });`,
      `await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });`,
    ].join("\n");
    const words = "the element can move between measuring and the press: use pressMouse(), or say `// mouse-at: <why it cannot>`";
    expect(findPressesAtMeasuredPoints("sample.test.ts", sample)).toEqual([`sample.test.ts:2: ${words}`, `sample.test.ts:9: ${words}`]);
  });

  test("test files press a control with the mouse through pressMouse() in src/server/testing/chrome.ts", () => {
    const testFiles = walkFiles(join(REPO_ROOT, "src/server"), rel => /\.test\.tsx?$/.test(rel));
    expect(testFiles.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const rel of testFiles) offenders.push(...findPressesAtMeasuredPoints(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    expect(offenders).toEqual([]);
  });

  test("test files avoid OS-locale-dependent toLocale* or Intl.*Format(undefined) assertions", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => rel.endsWith(".test.ts")),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => rel.endsWith(".test.ts") && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    expect(testFiles.length).toBeGreaterThan(0);

    const localePattern = /\.\s*toLocale(?:Date|Time)?String\s*\(|new\s+Intl\.(?:DateTime|RelativeTime)Format\s*\(\s*undefined\b/;
    const offenders: string[] = [];
    for (const rel of testFiles) {
      const lines = readFileSync(join(REPO_ROOT, rel), "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
        if (localePattern.test(lines[i]!)) {
          offenders.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("test files use compileNotifyHelperCached instead of direct compileNotifyHelper", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => rel.endsWith(".test.ts")),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => rel.endsWith(".test.ts") && rel !== "scripts/ci/hygiene.test.ts"),
    ];

    const offenders: string[] = [];
    for (const rel of testFiles) {
      const lines = readFileSync(join(REPO_ROOT, rel), "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
        if (/\bcompileNotifyHelper\s*\(/.test(lines[i]!)) {
          offenders.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("chrome.test.ts discovers Chrome shell tests dynamically without a hard-coded count", () => {
    const src = readFileSync(join(REPO_ROOT, "src/server/testing/chrome.test.ts"), "utf8");
    expect(src).not.toMatch(/files\.length\)\.toBe\(\s*\d+\s*\)/);
  });

  test("Postgres test containers in scripts/ and oracle/ use tmpfs, com.avioos.test=1 label, and docker rm -fv", () => {
    const files = [
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => (rel.endsWith(".ts") || rel.endsWith(".sh")) && !rel.endsWith(".test.ts")),
      ...walkFiles(join(REPO_ROOT, "oracle"), rel => rel.endsWith(".sh") || rel.endsWith(".ts")),
    ];

    const pgFiles = files.filter(rel => /\bpostgres:\d/.test(readFileSync(join(REPO_ROOT, rel), "utf8")));
    expect(pgFiles.length).toBeGreaterThan(0);

    for (const rel of pgFiles) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect({ file: rel, hasTmpfs: text.includes("/var/lib/postgresql/data") && text.includes("--tmpfs") }).toEqual({
        file: rel,
        hasTmpfs: true,
      });
      expect({
        file: rel,
        hasTestLabel: text.includes("com.avioos.test=1"),
      }).toEqual({
        file: rel,
        hasTestLabel: true,
      });
    }

    const badDockerRm: string[] = [];
    for (const rel of files) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.trim().startsWith("//") || line.trim().startsWith("#")) continue;
        if (/docker\s+rm\s+(?:-f(?!v)\b|--force\b)/.test(line)) {
          badDockerRm.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
      if (/["']rm["']\s*,\s*(?:\r?\n\s*)?["'](?:-f|--force)["']/.test(text)) {
        badDockerRm.push(`${rel}: TS docker rm uses -f/--force without -v`);
      }
    }
    expect(badDockerRm).toEqual([]);
  });

  test.skipIf(process.platform !== "darwin")("compileNotifyHelperCached reuses hash-keyed binary, invalidates on source change, and rejects unsafe cacheDir", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "avioos-notify-cache-test-"));
    try {
      const cacheDir = join(sandbox, "cache");
      const first = compileNotifyHelperCached({ cacheDir });
      expect(existsSync(first)).toBe(true);
      const firstIno = statSync(first).ino;

      const second = compileNotifyHelperCached({ cacheDir });
      expect(second).toBe(first);
      expect(statSync(second).ino).toBe(firstIno);

      // Modifying source bytes produces a distinct hash-keyed cache entry.
      const altSource = join(sandbox, "alt.swift");
      const origSource = readFileSync(join(REPO_ROOT, "packaging/macos/notify/main.swift"), "utf8");
      writeFileSync(altSource, `${origSource}\n// p3-cache-invalidation-test\n`);
      const third = compileNotifyHelperCached({ sourcePath: altSource, cacheDir });
      expect(third).not.toBe(first);
      expect(existsSync(third)).toBe(true);

      // Rejects symlinked (both dangling and live) or world/group-accessible cache directories.
      const realDir = join(sandbox, "real");
      const symDir = join(sandbox, "sym");
      symlinkSync(realDir, symDir);
      expect(() => compileNotifyHelperCached({ cacheDir: symDir })).toThrow("Unsafe notify helper cache directory");
      compileNotifyHelperCached({ cacheDir: realDir });
      expect(() => compileNotifyHelperCached({ cacheDir: symDir })).toThrow("Unsafe notify helper cache directory");

      const looseDir = join(sandbox, "loose");
      compileNotifyHelperCached({ cacheDir: looseDir });
      chmodSync(looseDir, 0o755);
      expect(() => compileNotifyHelperCached({ cacheDir: looseDir })).toThrow("Unsafe notify helper cache directory");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60_000);

  test("#188/#221: tests never pollute macOS LaunchServices with production com.avioos.avioos* registrations", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => rel.endsWith(".test.ts")),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => rel.endsWith(".test.ts") && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    const offenders: string[] = [];
    for (const rel of testFiles) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      offenders.push(...checkBundleTestHygiene(rel, text));
    }
    expect(offenders).toEqual([]);

    // Self-check the guard against comment/string/syntax bypasses:
    expect(checkBundleTestHygiene("a.test.ts", `// assembleMacBundle({ binaryPath: "x" })\n`)).toEqual([]);
    expect(
      checkBundleTestHygiene(
        "b.test.ts",
        `unregisterTestBundlesUnder(tmp);\nassembleMacBundle({ binaryPath: "x", /* bundleId: "com.avioos.test.x" */ });\n`,
      ),
    ).toEqual(["b.test.ts: assembleMacBundle() call omits test-only bundleId"]);
    expect(
      checkBundleTestHygiene(
        "c.test.ts",
        `unregisterTestBundlesUnder(tmp);\nassembleMacBundle({ binaryPath: "x", bundleId: undefined });\n`,
      ),
    ).toEqual(["c.test.ts: assembleMacBundle() call omits test-only bundleId"]);
    expect(
      checkBundleTestHygiene(
        "d.test.ts",
        `unregisterTestBundlesUnder(tmp);\nassembleMacBundle({ binaryPath: "x", bundleId: \`com.avioos.avioos\` });\n`,
      ),
    ).toEqual(["d.test.ts: assembleMacBundle() uses production com.avioos.avioos* bundleId"]);
    expect(
      checkBundleTestHygiene(
        "e.test.ts",
        `unregisterTestBundlesUnder(tmp);\nassembleMacBundle({ binaryPath: "a)b", bundleId });\n`,
      ),
    ).toEqual([]);
    expect(
      checkBundleTestHygiene(
        "f.test.ts",
        `unregisterTestBundlesUnder(tmp);\nbuildTestMacBundleZip(raw, "1.0.0", "com.avioos.avioos");\n`,
      ),
    ).toEqual(["f.test.ts: buildTestMacBundleZip() uses production com.avioos.avioos* bundleId"]);

    // #221: buildTestMacBundleZip defaults to a test-only bundle ID (never production com.avioos.avioos).
    const testingZipSrc = readFileSync(join(REPO_ROOT, "src/cli/testing-zip.ts"), "utf8");
    expect(testingZipSrc).not.toContain("<string>com.avioos.avioos</string>");
    expect(testingZipSrc).toContain('bundleId = "com.avioos.test.zip"');

    // #221: preflight runs clean-launchservices.ts --check (dry-run) on macOS and fails on stale entries.
    const preflightRunSrc = readFileSync(join(REPO_ROOT, "scripts/preflight/run.ts"), "utf8");
    expect(preflightRunSrc).toContain("clean-launchservices.ts");
    expect(preflightRunSrc).toContain('"--check"');
    expect(preflightRunSrc).not.toContain('"--apply"');

    // Verify maintainer LaunchServices dump parser extracts only com.avioos.avioos* bundle blocks,
    // strips hex flags, and ignores non-bundle blocks or non-absolute/control-char paths.
    const sampleDump = [
      "--------------------------------------------------------------------------------",
      "bundle id:              1234",
      "path:                   /tmp/av-rel-abc/clean-apps/avioos.app (0x10)",
      "identifier:             com.avioos.avioos",
      "--------------------------------------------------------------------------------",
      "bundle id:              1235",
      "path:                   /Users/alice/Applications/avioos.app/Contents/Helpers/avioos-notify.app (0x11)",
      "identifier:             com.avioos.avioos.notify",
      "--------------------------------------------------------------------------------",
      "claim id:               9999",
      "path:                   /tmp/not-a-bundle/avioos.app",
      "identifier:             com.avioos.avioos",
      "--------------------------------------------------------------------------------",
      "bundle id:              1238",
      "path:                   relative/avioos.app",
      "identifier:             com.avioos.avioos",
      "--------------------------------------------------------------------------------",
      "bundle id:              1236",
      "path:                   /Applications/Safari.app",
      "identifier:             com.apple.Safari",
      "--------------------------------------------------------------------------------",
      "bundle id:              1237",
      "path:                   /tmp/av-rel-abc/clean-apps/avioos.app (0x10)",
      "identifier:             com.avioos.avioos",
    ].join("\n");
    expect(parseLaunchServicesBundlePaths(sampleDump)).toEqual([
      { bundleId: "com.avioos.avioos", path: "/tmp/av-rel-abc/clean-apps/avioos.app" },
      { bundleId: "com.avioos.avioos.notify", path: "/Users/alice/Applications/avioos.app/Contents/Helpers/avioos-notify.app" },
    ]);

    // #221: checkLaunchServices distinguishes the kept app + nested helper from stale temp registrations.
    const checked = checkLaunchServices({ keepApp: "/Users/alice/Applications/avioos.app", dumpText: sampleDump });
    expect(checked.entries.length).toBe(2);
    expect(checked.stale).toEqual([{ bundleId: "com.avioos.avioos", path: "/tmp/av-rel-abc/clean-apps/avioos.app" }]);

    const cleanOnlyDump = [
      "--------------------------------------------------------------------------------",
      "bundle id:              1235",
      "path:                   /Users/alice/Applications/avioos.app (0x11)",
      "identifier:             com.avioos.avioos",
      "--------------------------------------------------------------------------------",
      "bundle id:              1236",
      "path:                   /Users/alice/Applications/avioos.app/Contents/Helpers/avioos-notify.app (0x11)",
      "identifier:             com.avioos.avioos.notify",
    ].join("\n");
    expect(checkLaunchServices({ keepApp: "/Users/alice/Applications/avioos.app", dumpText: cleanOnlyDump }).stale).toEqual([]);
  });

  test("raced stream read guard catches Promise.race([reader.read(), ...]) and allows cached pending reads", () => {
    const sample = [
      `// Promise.race([reader.read(), Bun.sleep(50)])`,
      `const next = await Promise.race([`,
      `  reader.read(),`,
      `  Bun.sleep(50).then(() => null),`,
      `]);`,
      `this.#pending ??= this.#reader.read();`,
      `const ok = await Promise.race([this.#pending, Bun.sleep(50)]);`,
    ].join("\n");
    const found = findRacedStreamReads("sample.test.ts", sample);
    expect(found.length).toBe(1);
    expect(found[0]).toContain("StreamReader");
  });

  test("test files never pass a fresh .read() call directly inside Promise.race", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => /\.test\.tsx?$/.test(rel)),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => /\.test\.tsx?$/.test(rel) && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    const offenders: string[] = [];
    for (const rel of testFiles) {
      offenders.push(...findRacedStreamReads(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(offenders).toEqual([]);
  });

  test("direct globalThis DOM writes guard catches assignments, casts, bracket writes, aliases, and defineProperty", () => {
    const sample = [
      `// globalThis.window = {};`,
      `globalThis.window = {};`,
      `(globalThis as { document?: unknown }).document = {};`,
      `globalThis["localStorage"] = {};`,
      `Object.defineProperty(globalThis, "getComputedStyle", { value: () => ({}) });`,
      `const holder = globalThis as unknown as { document?: unknown };`,
      `holder.document = {};`,
      `const restore = installShellGlobals({ window: {} });`,
      `await page.evaluate(\`globalThis.window = {}\`);`,
      `const rx = /globalThis\\.window\\s*=/;`,
    ].join("\n");
    const found = findDirectGlobalDomWrites("sample.test.ts", sample);
    expect(found.length).toBe(5);
    expect(found.every(line => line.includes("installShellGlobals"))).toBe(true);
  });

  test("test files never write window, document, localStorage, or getComputedStyle directly on globalThis", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => /\.test\.tsx?$/.test(rel)),
      ...walkFiles(join(REPO_ROOT, "apps"), rel => /\.test\.tsx?$/.test(rel)),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => /\.test\.tsx?$/.test(rel) && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    const offenders: string[] = [];
    for (const rel of testFiles) {
      offenders.push(...findDirectGlobalDomWrites(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(offenders).toEqual([]);
  });

  test("wait-then-click guard detects same-selector until/waitFor -> evaluate(.click()) pairs without false alarms", () => {
    const sample = [
      `expect(await page.until(\`document.querySelector(".a")\`)).toBe(true);`,
      `await page.evaluate(\`document.querySelector(".a").click()\`);`,
      `await waitFor(() => p.evaluate<boolean>(\`Boolean([...document.querySelectorAll(".b")].find(x => x.textContent === "Go"))\`), Boolean, 5000, "Go");`,
      `await p.evaluate(\`[...document.querySelectorAll(".b")].find(x => x.textContent === "Go").click()\`);`,
      `expect(await page.until(\`document.querySelector(".g")\`)).toBe(true);`,
      `const unrelated = 1;`,
      `await page.evaluate<boolean>(\n  \`Boolean(document.querySelector(".g")?.click())\`\n);`,
      `expect(await page.until(\`!document.querySelector(".c")\`)).toBe(true);`,
      `await page.evaluate(\`document.querySelector(".c").click()\`);`,
      `expect(await page.until(\`document.querySelector(".d")\`)).toBe(true);`,
      `await page.evaluate(\`document.querySelector(".e").click()\`);`,
      `expect(await clickWhen(page, \`document.querySelector(".f")\`)).toBe(true);`,
    ].join("\n");
    const found = findWaitThenClickPairs("sample.test.ts", sample);
    expect(found).toEqual([
      `sample.test.ts:1: wait-then-click on .a — use clickWhen()`,
      `sample.test.ts:3: wait-then-click on .b — use clickWhen()`,
      `sample.test.ts:5: wait-then-click on .g — use clickWhen()`,
    ]);
  });

  test("Chrome shell tests have no same-selector wait-then-click pairs", () => {
    const shellTests = walkFiles(join(REPO_ROOT, "src/server"), rel => /^src\/server\/shell-.*\.test\.ts$/.test(rel));
    expect(shellTests.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const rel of shellTests) {
      offenders.push(...findWaitThenClickPairs(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(offenders).toEqual([]);
  });

  test("raw setDeviceMetricsOverride guard catches helper-wrapped and post-load calls without flagging pre-load setup", () => {
    const sample = [
      `beforeAll(async () => {`,
      `  page = await openChrome(chrome);`,
      `  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });`,
      `  await page.go(origin);`,
      `});`,
      `async function helper(p) {`,
      `  await p.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });`,
      `}`,
      `test("resizes after load", async () => {`,
      `  await page!.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });`,
      `});`,
      `test("fresh page pre-load ok", async () => {`,
      `  const p2 = await openChrome(chrome);`,
      `  await p2.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });`,
      `  await p2.go(origin);`,
      `});`,
      `test("fresh page post-load caught", async () => {`,
      `  const p3 = await openChrome(chrome);`,
      `  await p3.go(origin);`,
      `  await p3.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });`,
      `});`,
      `test("multiline send post-load caught", async () => {`,
      `  await page!.send(`,
      `    "Emulation.setDeviceMetricsOverride",`,
      `    { width: 390, height: 844, deviceScaleFactor: 1, mobile: true },`,
      `  );`,
      `});`,
    ].join("\n");
    expect(findPostLoadSetDeviceMetricsOverride("sample.test.ts", sample)).toEqual([
      `sample.test.ts:7: raw Emulation.setDeviceMetricsOverride inside helper — use resize(page, viewport, ready)`,
      `sample.test.ts:10: raw Emulation.setDeviceMetricsOverride after load on page — use resize(page, viewport, ready)`,
      `sample.test.ts:20: raw Emulation.setDeviceMetricsOverride after load on p3 — use resize(page, viewport, ready)`,
      `sample.test.ts:23: raw Emulation.setDeviceMetricsOverride after load on page — use resize(page, viewport, ready)`,
    ]);
  });

  test("server Chrome tests do not call raw Emulation.setDeviceMetricsOverride after page load or in helpers", () => {
    const testFiles = walkFiles(join(REPO_ROOT, "src/server"), rel => /^src\/server\/.*\.test\.ts$/.test(rel));
    const offenders: string[] = [];
    for (const rel of testFiles) {
      offenders.push(...findPostLoadSetDeviceMetricsOverride(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(offenders).toEqual([]);
  });

  test("raw Input.insertText guard catches direct calls and ignores comments", () => {
    const sample = [
      `// await page.send("Input.insertText", { text: "ok" });`,
      `await page.send("Input.insertText", { text: "a" });`,
      `await p.send('Input.insertText', { text: "b" });`,
      `await p.send(\`Input.insertText\`, { text: "c" });`,
      `await typeInFrame(p, evalFrame, "ok");`,
    ].join("\n");
    expect(findRawInsertTextCalls("sample.test.ts", sample)).toEqual([
      `sample.test.ts:2: raw Input.insertText — use typeInFrame() or typeInPage()`,
      `sample.test.ts:3: raw Input.insertText — use typeInFrame() or typeInPage()`,
      `sample.test.ts:4: raw Input.insertText — use typeInFrame() or typeInPage()`,
    ]);
  });

  test("test files call Input.insertText only through src/server/testing/chrome.ts", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => /\.test\.tsx?$/.test(rel) && rel !== "src/server/testing/chrome.test.ts"),
      ...walkFiles(join(REPO_ROOT, "apps"), rel => /\.test\.tsx?$/.test(rel)),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => /\.test\.tsx?$/.test(rel) && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    const offenders: string[] = [];
    for (const rel of testFiles) {
      offenders.push(...findRawInsertTextCalls(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(offenders).toEqual([]);
  });

  test("always-true wait guard catches trivial waits without flagging real predicates", () => {
    const sample = [
      `// await p.until(\`(() => true)()\`);`,
      `await p.until(\`(() => true)()\`);`,
      `await p.until("true");`,
      `await p.until(\`true\`);`,
      `await waitUntil(() => true);`,
      `await waitUntil(async () => true);`,
      `await waitFor(() => true, Boolean, 5000, "x");`,
      `await p.until(\`document.querySelector(".ok") !== null\`);`,
      `await waitUntil(async () => (await check()) === true);`,
    ].join("\n");
    expect(findAlwaysTrueWaits("sample.test.ts", sample)).toEqual([
      `sample.test.ts:2: always-true wait in until() — wait on the real condition`,
      `sample.test.ts:3: always-true wait in until() — wait on the real condition`,
      `sample.test.ts:4: always-true wait in until() — wait on the real condition`,
      `sample.test.ts:5: always-true wait in waitUntil() — wait on the real condition`,
      `sample.test.ts:6: always-true wait in waitUntil() — wait on the real condition`,
      `sample.test.ts:7: always-true wait in waitFor() — wait on the real condition`,
    ]);
  });

  test("test files have no waits on always-true conditions", () => {
    const testFiles = walkFiles(join(REPO_ROOT, "src"), rel => /\.test\.tsx?$/.test(rel));
    const offenders: string[] = [];
    for (const rel of testFiles) {
      offenders.push(...findAlwaysTrueWaits(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(offenders).toEqual([]);
  });

  test("raw .segmented-btn click guard catches single-line, optional-chaining, querySelectorAll, and multiline evaluate() calls", () => {
    const sample = [
      `// await page.evaluate(\`document.querySelector('.segmented-btn[data-view="list"]').click()\`);`,
      `await page.evaluate(\`document.querySelector('.segmented-btn[data-view="list"]').click()\`);`,
      `await p.evaluate(\`document.querySelector(".segmented-btn")?.click()\`);`,
      `await p.evaluate(\`[...document.querySelectorAll('.segmented-btn')][0].click()\`);`,
      `await page.evaluate(`,
      `  \`document.querySelector('.segmented-btn[data-view="tiles"]').click()\``,
      `);`,
      `expect(await clickWhen(page, \`document.querySelector('.segmented-btn[data-view="list"]')\`)).toBe(true);`,
      `await page.evaluate(\`document.querySelector('.segmented-btn[data-view="tiles"]').focus()\`);`,
      `const rect = await page.evaluate(\`document.querySelector('.segmented-btn[data-view="list"]').getBoundingClientRect()\`);`,
    ].join("\n");
    expect(findRawSegmentedBtnClicks("sample.test.ts", sample)).toEqual([
      `sample.test.ts:2: raw .segmented-btn click in evaluate() — use clickWhen()`,
      `sample.test.ts:3: raw .segmented-btn click in evaluate() — use clickWhen()`,
      `sample.test.ts:4: raw .segmented-btn click in evaluate() — use clickWhen()`,
      `sample.test.ts:5: raw .segmented-btn click in evaluate() — use clickWhen()`,
    ]);
  });

  test("test files never press .segmented-btn via raw .click() in evaluate()", () => {
    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => /\.test\.tsx?$/.test(rel)),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => /\.test\.tsx?$/.test(rel) && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    const offenders: string[] = [];
    for (const rel of testFiles) {
      offenders.push(...findRawSegmentedBtnClicks(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    expect(offenders).toEqual([]);
  });

  test("PostgreSQL test-list guard detects AVIOOS_TEST_POSTGRES and pgTest outside comments", () => {
    expect(usesPostgresTestEnv(`const url = process.env.AVIOOS_TEST_POSTGRES;`)).toBe(true);
    expect(usesPostgresTestEnv(`pgTest("parity", async () => {});`)).toBe(true);
    expect(usesPostgresTestEnv(`// mentions AVIOOS_TEST_POSTGRES and pgTest\n/* pgTest */`)).toBe(false);
    expect(usesPostgresTestEnv(`test("sqlite only", () => {});`)).toBe(false);
  });

  test("scripts/test-cluster.ts lists every test file that uses AVIOOS_TEST_POSTGRES or pgTest", () => {
    const listed = new Set(CLUSTER_TEST_TARGETS);
    const missingFiles = CLUSTER_TEST_TARGETS.filter(rel => !existsSync(join(REPO_ROOT, rel)));
    expect(missingFiles).toEqual([]);

    const testFiles = [
      ...walkFiles(join(REPO_ROOT, "src"), rel => /\.test\.tsx?$/.test(rel)),
      ...walkFiles(join(REPO_ROOT, "apps"), rel => /\.test\.tsx?$/.test(rel)),
      ...walkFiles(join(REPO_ROOT, "scripts"), rel => /\.test\.tsx?$/.test(rel) && rel !== "scripts/ci/hygiene.test.ts"),
    ];
    const missing = testFiles.filter(
      rel => usesPostgresTestEnv(readFileSync(join(REPO_ROOT, rel), "utf8")) && !listed.has(rel),
    );
    expect(missing).toEqual([]);
  });
});

function usesPostgresTestEnv(src: string): boolean {
  const clean = stripJsComments(src);
  return /\bAVIOOS_TEST_POSTGRES\b/.test(clean) || /\bpgTest\b/.test(clean);
}

function findRawSegmentedBtnClicks(rel: string, rawText: string): string[] {
  const clean = stripJsComments(rawText);
  const out: string[] = [];
  let i = 0;
  let line = 1;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < clean.length) {
        if (clean[i] === "\n") line++;
        if (clean[i] === "\\" && i + 1 < clean.length) {
          if (clean[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (clean[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (clean.startsWith("evaluate", i) && (i === 0 || !/[A-Za-z0-9_$]/.test(clean[i - 1]!))) {
      let j = i + "evaluate".length;
      let jLine = line;
      while (j < clean.length && /\s/.test(clean[j]!)) {
        if (clean[j] === "\n") jLine++;
        j++;
      }
      if (clean[j] === "<") {
        while (j < clean.length && clean[j] !== ">") {
          if (clean[j] === "\n") jLine++;
          j++;
        }
        if (clean[j] === ">") j++;
        while (j < clean.length && /\s/.test(clean[j]!)) {
          if (clean[j] === "\n") jLine++;
          j++;
        }
      }
      if (clean[j] === "(") {
        const startLine = line;
        const open = j;
        let depth = 0;
        let k = open;
        let kLine = jLine;
        while (k < clean.length) {
          const c = clean[k]!;
          if (c === "\n") kLine++;
          if (c === "'" || c === '"' || c === "`") {
            const q = c;
            k++;
            while (k < clean.length) {
              if (clean[k] === "\n") kLine++;
              if (clean[k] === "\\" && k + 1 < clean.length) {
                if (clean[k + 1] === "\n") kLine++;
                k += 2;
                continue;
              }
              if (clean[k] === q) {
                k++;
                break;
              }
              k++;
            }
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") {
            depth--;
            if (depth === 0) {
              const body = clean.slice(open + 1, k);
              if (body.includes("segmented-btn") && /(?:\?\.|\.)click\s*\(/.test(body)) {
                out.push(`${rel}:${startLine}: raw .segmented-btn click in evaluate() — use clickWhen()`);
              }
              i = k + 1;
              line = kLine;
              break;
            }
          }
          k++;
        }
        if (depth === 0) continue;
      }
    }
    i++;
  }
  return out;
}

function findRawInsertTextCalls(rel: string, rawText: string): string[] {
  const clean = stripJsComments(rawText);
  const lines = clean.split("\n");
  const out: string[] = [];
  const re = /["'`]Input\.insertText["'`]/;
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i]!)) {
      out.push(`${rel}:${i + 1}: raw Input.insertText — use typeInFrame() or typeInPage()`);
    }
  }
  return out;
}

/** Only presses sent by Chrome: an event made in the page (`new KeyboardEvent`) names its keys itself and is not looked at. */
function findRawFindKeys(rel: string, rawText: string): string[] {
  const issues: string[] = [];
  for (const call of rawText.matchAll(/["'`]Input\.dispatchKeyEvent["'`]\s*,\s*\{[^}]*\}/g)) {
    if (!/\bkey:\s*["'`]k["'`]/i.test(call[0]) || !/\bmodifiers:\s*[24]\b/.test(call[0])) continue;
    const line = rawText.slice(0, call.index).split("\n").length;
    issues.push(`${rel}:${line}: the Find shortcut is ⌘K on a Mac and Ctrl+K elsewhere — use pressFindKey()`);
  }
  return issues;
}

/**
 * Presses at a point that was measured in an earlier step (`at.x`), with no reason given on the line or above it.
 * A point from `handlePoint()` is fine: it waits until the divider rests.
 * Not seen: a loop over `["mousePressed", …]` whose `send` stands on the next line; a name that `handlePoint()` gives
 * once and that is measured another way elsewhere in the same file.
 */
function findPressesAtMeasuredPoints(rel: string, rawText: string): string[] {
  const issues: string[] = [];
  const lines = rawText.split("\n");
  const rested = new Set([...rawText.matchAll(/\b(\w+) = await handlePoint\(/g)].map(m => m[1]));
  for (const [i, line] of lines.entries()) {
    const point = /\bx: (?:[\w.]+ \+ )?(\w+)\.\w+/.exec(line)?.[1] ?? /\b(x), y\b/.exec(line)?.[1];
    if (!/["'`]mousePressed["'`]/.test(line) || point === undefined || rested.has(point)) continue;
    if (/\/\/ mouse-at: \S/.test(line) || /^\s*\/\/ mouse-at: \S/.test(lines[i - 1] ?? "")) continue;
    issues.push(`${rel}:${i + 1}: the element can move between measuring and the press: use pressMouse(), or say \`// mouse-at: <why it cannot>\``);
  }
  return issues;
}

function findAlwaysTrueWaits(rel: string, rawText: string): string[] {
  const clean = stripJsComments(rawText);
  const lines = clean.split("\n");
  const out: string[] = [];
  const callRe = /\b(until|waitFor|waitUntil)\s*\(\s*(?:(?:async\s*)?\(\s*\)\s*=>\s*true\s*(?:,|\))|true\s*(?:,|\))|["'`]\s*(?:\(\s*\(\s*\)\s*=>\s*true\s*\)\s*\(\s*\)|true)\s*["'`]\s*(?:,|\)))/;
  for (let i = 0; i < lines.length; i++) {
    const m = callRe.exec(lines[i]!);
    if (m !== null) {
      out.push(`${rel}:${i + 1}: always-true wait in ${m[1]}() — wait on the real condition`);
    }
  }
  return out;
}

const SHELL_GLOBAL_KEY_PATTERN = "window|document|localStorage|getComputedStyle";

/**
 * Finds direct writes to browser globals (`window`, `document`, `localStorage`, `getComputedStyle`)
 * on `globalThis` (or simple aliases of `globalThis`) inside a test file. Assigning `undefined`
 * during cleanup leaves `"window" in globalThis === true`, breaking later test files in the same
 * single-process CI run; callers must use `installShellGlobals` from `src/server/testing/shell-globals.ts`.
 */
function findDirectGlobalDomWrites(rel: string, source: string): string[] {
  const clean = stripJsComments(source);
  const aliases = new Set<string>(["globalThis"]);
  const aliasRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:\(\s*)?globalThis\b/g;
  let am: RegExpExecArray | null;
  while ((am = aliasRe.exec(clean)) !== null) {
    aliases.add(am[1]!);
  }
  const targetExpr = `(?:${[...aliases].join("|")})`;
  const castTarget = `(?:\\(\\s*${targetExpr}(?:\\s+as\\s+[^)]+)?\\s*\\)|${targetExpr})`;
  const dotAssignRe = new RegExp(`${castTarget}\\s*\\.\\s*(${SHELL_GLOBAL_KEY_PATTERN})\\s*=(?!=)`);
  const bracketAssignRe = new RegExp(`${castTarget}\\s*\\[\\s*["'\`](${SHELL_GLOBAL_KEY_PATTERN})["'\`]\\s*\\]\\s*=(?!=)`);
  const definePropRe = new RegExp(`Object\\s*\\.\\s*defineProperty\\s*\\(\\s*${castTarget}\\s*,\\s*["'\`](${SHELL_GLOBAL_KEY_PATTERN})["'\`]`);

  const offenders: string[] = [];
  const lines = clean.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/\bevaluate\s*(?:<[^>]*>)?\s*\(/.test(line)) continue;
    const hit = dotAssignRe.exec(line) ?? bracketAssignRe.exec(line) ?? definePropRe.exec(line);
    if (hit !== null) {
      offenders.push(
        `${rel}:${i + 1}: direct globalThis.${hit[1]} write — use installShellGlobals() from src/server/testing/shell-globals.ts (assigning undefined leaves "${hit[1]}" in globalThis and breaks later test files in the same process)`,
      );
    }
  }
  return offenders;
}

// Static guard for raw post-load/helper `Emulation.setDeviceMetricsOverride`.
// Known holes not detected: dynamic method names passed in variables, aliases of `page.send`,
// or calls spread across more than two lines / helper indirection without `openChrome`.
function findPostLoadSetDeviceMetricsOverride(rel: string, rawText: string): string[] {
  const lines = rawText.split(/\r?\n/);
  const out: string[] = [];
  const loadedInBeforeAll = new Set<string>();
  const goRe = /\b(\w+)!?\.(?:go|reload)\s*\(/g;
  const openRe = /(?:const|let)\s+(\w+)\s*=\s*await\s+(?:openChrome|openFreshPage)\b|\b(\w+)\s*=\s*await\s+(?:openChrome|openFreshPage)\b/;
  const setRe = /\b(\w+)!?\.\s*send\(\s*["']Emulation\.setDeviceMetricsOverride["']/;

  let depth = 0;
  let blockKind: "beforeAll" | "test" | "helper" | null = null;
  let blockDepth = 0;
  const loadedLocal = new Set<string>();
  const freshLocal = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;

    if (blockKind === null || depth <= blockDepth) {
      if (
        raw.includes("{") &&
        (/^(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(/.test(trimmed) ||
          /^(?:const|let)\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>/.test(trimmed))
      ) {
        blockKind = "helper";
        blockDepth = depth;
        loadedLocal.clear();
        freshLocal.clear();
      } else if (/^\s*(?:beforeAll|beforeEach)\s*\(/.test(raw)) {
        blockKind = "beforeAll";
        blockDepth = depth;
        loadedLocal.clear();
        freshLocal.clear();
      } else if (/^\s*test(?:\.\w+)?\s*\(/.test(raw)) {
        blockKind = "test";
        blockDepth = depth;
        loadedLocal.clear();
        freshLocal.clear();
      }
    }

    const openMatch = openRe.exec(raw);
    if (openMatch) {
      const name = openMatch[1] ?? openMatch[2]!;
      freshLocal.add(name);
      loadedLocal.delete(name);
    }

    const sendJoined = /\.\s*send\s*\(\s*$/.test(raw) && i + 1 < lines.length ? `${raw} ${lines[i + 1]!.trim()}` : raw;
    const setMatch = setRe.exec(sendJoined);
    if (setMatch) {
      const name = setMatch[1]!;
      if (blockKind === "helper" && !freshLocal.has(name)) {
        out.push(`${rel}:${i + 1}: raw Emulation.setDeviceMetricsOverride inside helper — use resize(page, viewport, ready)`);
      } else if (loadedLocal.has(name) || (!freshLocal.has(name) && loadedInBeforeAll.has(name))) {
        out.push(`${rel}:${i + 1}: raw Emulation.setDeviceMetricsOverride after load on ${name} — use resize(page, viewport, ready)`);
      }
    }

    for (const m of raw.matchAll(goRe)) {
      const name = m[1]!;
      loadedLocal.add(name);
      if (blockKind === "beforeAll") loadedInBeforeAll.add(name);
    }

    const opens = (raw.match(/\{/g) ?? []).length;
    const closes = (raw.match(/\}/g) ?? []).length;
    depth += opens - closes;
    if (blockKind !== null && depth < blockDepth) {
      blockKind = null;
    }
  }
  return out;
}

function findRacedStreamReads(rel: string, rawText: string): string[] {
  const lines = rawText.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
    if (!/Promise\.race\s*\(\s*\[/.test(lines[i]!)) continue;
    const block = lines
      .slice(i, Math.min(lines.length, i + 6))
      .filter(l => !l.trim().startsWith("//"))
      .join(" ");
    const raceEnd = block.indexOf("])");
    const inner = raceEnd >= 0 ? block.slice(0, raceEnd) : block;
    if (/\.\s*read\s*\(\s*\)/.test(inner)) {
      out.push(`${rel}:${i + 1}: direct .read() inside Promise.race drops chunks on timeout — use StreamReader or cache pending promise`);
    }
  }
  return out;
}

// Static guard for same-selector wait-then-click pairs (`until`/`waitFor` followed by `.evaluate(.click())`).
// Known holes not detected: selectors stored in variables, clicks inside helper functions,
// two different selectors targeting the same element, or more than one intervening statement.
function findWaitThenClickPairs(rel: string, rawText: string): string[] {
  const lines = rawText.split(/\r?\n/);
  const selRe = /querySelector(?:All)?\((["'`])((?:\\.|(?!\1).)+)\1\)/g;
  const negatedRe = /!\s*document\.querySelector|===\s*null|===\s*false|!==\s*true|\.length\s*===\s*0/;
  const evalRe = /\.evaluate(?:<[^>]+>)?\s*\(/;
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
    if (!/\.(?:until)\s*\(|\bwaitFor\s*\(/.test(raw)) continue;

    let end = i;
    if (!raw.trimEnd().endsWith(";")) {
      while (end < Math.min(lines.length - 1, i + 7) && !lines[end]!.trimEnd().endsWith(";")) {
        end++;
      }
    }
    const waitStmt = lines
      .slice(i, end + 1)
      .filter(l => !l.trim().startsWith("//"))
      .join(" ");
    if (negatedRe.test(waitStmt)) continue;

    const waitSels = new Set([...waitStmt.matchAll(selRe)].map(m => m[2]!));
    if (waitSels.size === 0) continue;

    // Allow up to 1 intervening non-empty statement line before the click statement.
    let j = end + 1;
    let skipped = 0;
    let matchedLine = "";
    while (j < lines.length && skipped <= 1) {
      const t = lines[j]!.trim();
      if (t === "" || t.startsWith("//")) {
        j++;
        continue;
      }
      if (evalRe.test(lines[j]!)) {
        let clickEnd = j;
        if (!lines[j]!.trimEnd().endsWith(";")) {
          while (clickEnd < Math.min(lines.length - 1, j + 7) && !lines[clickEnd]!.trimEnd().endsWith(";")) {
            clickEnd++;
          }
        }
        matchedLine = lines
          .slice(j, clickEnd + 1)
          .filter(l => !l.trim().startsWith("//"))
          .join(" ");
        break;
      }
      skipped++;
      j++;
    }
    if (matchedLine === "" || !matchedLine.includes(".click()")) continue;
    const clickSels = [...matchedLine.matchAll(selRe)].map(m => m[2]!);
    const hit = clickSels.find(s => waitSels.has(s));
    if (hit !== undefined) {
      out.push(`${rel}:${i + 1}: wait-then-click on ${hit} — use clickWhen()`);
    }
  }
  return out;
}
