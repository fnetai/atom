// SH1, SH3, SH4 (the-shell-and-its-apps.md): the shell is Atom's own page at its origin, its
// files under the names Bun's bundler gave them, keeping to itself, and small.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { SHELL_BUILD, SHELL_POLICY, shellOf } from "./shell/files";
import { buildProgram } from "./testing/build-program";
import { installShellGlobals } from "./testing/shell-globals";
import { ensureCss } from "../shell/ui/css";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
let atom: Started;

const get = (path: string, method = "GET") => fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers: { host: `localhost:${atom.port}` } });

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
});

afterAll(async () => {
  await atom.stop();
});

describe("the shell (SH1, SH3, SH4)", () => {
  test("SH1 SH3 SC1 a path that is not the API's answers the shell's page, whatever Accept says, keeping to itself: the shell's addresses among them", async () => {
    for (const path of ["/", "/files", "/shell", "/parts", "/try/parts", "/apix", "/a/b/c", "/waiting", "/waiting/x", "/atoms", "/atoms/0123456789abcdefghjkmnpqrs", "/sites", "/sites/x", "/activity", "/activity/runs/x", "/activity/triggers", "/activity/triggers/x", "/activity/agents", "/activity/agents/x", "/activity/processes", "/vault", "/vault/service_key", "/you", "/you/account", "/you/sessions", "/you/agents", "/you/agents/x", "/you/shares", "/settings", "/settings/updates", "/settings/meaning", "/settings/notifications", "/settings/apps", "/settings/storage", "/settings/advanced"]) {
      const page = await fetch(`http://127.0.0.1:${atom.port}${path}`, { headers: { host: `localhost:${atom.port}`, accept: "application/json" } });
      const text = await page.text();
      expect([path, page.status, page.headers.get("content-type"), page.headers.get("cache-control")]).toEqual([path, 200, "text/html; charset=utf-8", "no-cache"]);
      expect(page.headers.get("content-security-policy")).toBe(SHELL_POLICY);
      expect([page.headers.get("x-content-type-options"), page.headers.get("referrer-policy")]).toEqual(["nosniff", "no-referrer"]);
      expect(text).toContain('<div id="atom"');
    }
    expect(SHELL_POLICY).toContain("frame-ancestors 'none'");
    expect(SHELL_POLICY).toContain("script-src 'self'");
    // The API's paths are the API's.
    for (const path of ["/api", "/api/v1", "/api/v1/nowhere", "/api/v2/x"]) {
      const answer = await get(path);
      expect([path, answer.status, await answer.json()]).toEqual([path, 404, { error: "path.unknown" }]);
    }
    expect(((await (await get("/health")).json()) as { up: boolean }).up).toBe(true);
    // Another method: 405, with what is let.
    const posted = await get("/files", "POST");
    expect([posted.status, posted.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    const head = await get("/", "HEAD");
    // The length the GET would carry, and no body (RFC 9110, 8.6).
    expect([head.status, await head.text(), head.headers.get("content-length")]).toEqual([200, "", String(Buffer.byteLength(await (await get("/")).text()))]);
  });

  test("SH1 SH4 the shell's files are under the names the bundler gave them, kept for good, and what Home needs is at most 150 KiB", async () => {
    const page = await (await get("/")).text();
    const names = [...page.matchAll(/(?:href|src)="\/([a-z0-9-]+-[a-z0-9]{8}\.[a-z0-9]+)"/g)].map(found => found[1]!);
    // The script, the stylesheet and the icons.
    expect(names.filter(name => name.endsWith(".js")).length).toBe(1);
    expect(names.filter(name => name.endsWith(".css")).length).toBe(1);
    expect(names.length).toBeGreaterThanOrEqual(5);
    let sent = Buffer.byteLength(page);
    let entryJs = "";
    for (const name of new Set(names)) {
      const file = await get(`/${name}`);
      expect([name, file.status, file.headers.get("cache-control"), file.headers.get("x-content-type-options")]).toEqual([name, 200, "public, max-age=31536000, immutable", "nosniff"]);
      // A script or a stylesheet has no policy of its own; a picture opened by itself runs nothing.
      expect(file.headers.get("content-security-policy")).toBe(file.headers.get("content-type")!.startsWith("image/") ? "sandbox; default-src 'none'; style-src 'unsafe-inline'" : null);
      const body = new Uint8Array(await file.arrayBuffer());
      expect(body.byteLength).toBeGreaterThan(0);
      if (name.endsWith(".js")) {
        expect(file.headers.get("content-type")).toBe("text/javascript;charset=utf-8");
        entryJs = new TextDecoder().decode(body);
      }
      if (name.endsWith(".css")) {
        expect(file.headers.get("content-type")).toBe("text/css;charset=utf-8");
        // SH4: Home's entry stylesheet holds only shared tokens/components/frame/Home styles (lazy views load theirs on demand).
        expect(body.byteLength).toBeLessThanOrEqual(32 * 1024);
      }
      if (name.endsWith(".js") || name.endsWith(".css")) sent += body.byteLength;
    }
    // Include any transitively statically imported JS chunks referenced from the entry script in Home's 150 KiB budget.
    const seenStatic = new Set<string>(names.map(n => `/${n}`));
    const staticQueue: string[] = [];
    const lazyChunks = new Set<string>();
    const lazyCssRefs = new Set<string>();
    const entryCssNames = names.filter(name => name.endsWith(".css"));
    const collectRefs = (code: string) => {
      for (const m of code.matchAll(/(?:import|export)[^"]*from\s*"([^"]+)"|import\s*"([^"]+)"/g)) {
        const dep = m[1] ?? m[2];
        if (dep !== undefined && !seenStatic.has(dep)) {
          seenStatic.add(dep);
          staticQueue.push(dep);
        }
      }
      for (const m of code.matchAll(/import\("([^"]+)"\)/g)) lazyChunks.add(m[1]!);
      for (const m of code.matchAll(/"\/([a-z0-9-]+-[a-z0-9]{8}\.css)"/g)) lazyCssRefs.add(m[1]!);
    };
    collectRefs(entryJs);
    while (staticQueue.length > 0) {
      const chunk = staticQueue.shift()!;
      const file = await get(chunk);
      expect([chunk, file.status, file.headers.get("content-type")]).toEqual([chunk, 200, "text/javascript;charset=utf-8"]);
      const bytes = new Uint8Array(await file.arrayBuffer());
      sent += bytes.byteLength;
      collectRefs(new TextDecoder().decode(bytes));
    }
    expect(sent).toBeLessThanOrEqual(150 * 1024);
    // SH3 + SH4: every direct and transitive lazy chunk is root-absolute, served as JS with immutable cache headers (never HTML fallback).
    expect(lazyChunks.size).toBeGreaterThanOrEqual(4);
    const seenLazy = new Set<string>();
    const lazyBodyByPath = new Map<string, { size: number; code: string }>();
    const lazyQueue = [...lazyChunks];
    while (lazyQueue.length > 0) {
      const chunk = lazyQueue.shift()!;
      if (seenLazy.has(chunk)) continue;
      seenLazy.add(chunk);
      expect(chunk).toMatch(/^\/chunk-[a-z0-9]{8}\.js$/);
      const file = await get(chunk);
      expect([chunk, file.status, file.headers.get("content-type"), file.headers.get("cache-control"), file.headers.get("x-content-type-options")]).toEqual([
        chunk,
        200,
        "text/javascript;charset=utf-8",
        "public, max-age=31536000, immutable",
        "nosniff",
      ]);
      const body = new Uint8Array(await file.arrayBuffer());
      expect(body.byteLength).toBeGreaterThan(0);
      const code = new TextDecoder().decode(body);
      lazyBodyByPath.set(chunk, { size: body.byteLength, code });
      for (const m of code.matchAll(/(?:import|export)[^"]*from\s*"([^"]+)"|import\s*"([^"]+)"|import\("([^"]+)"\)/g)) {
        const dep = m[1] ?? m[2] ?? m[3];
        if (dep !== undefined && !seenStatic.has(dep) && !seenLazy.has(dep)) lazyQueue.push(dep);
      }
      for (const m of code.matchAll(/"\/([a-z0-9-]+-[a-z0-9]{8}\.css)"/g)) lazyCssRefs.add(m[1]!);
    }
    // SH1, SH4: zero orphaned CSS assets — every emitted `.css` file is either index.html's entry stylesheet or referenced by JS for `ensureCss`.
    expect(lazyCssRefs.size).toBeGreaterThanOrEqual(10);
    for (const css of lazyCssRefs) {
      expect(entryCssNames).not.toContain(css);
      const file = await get(`/${css}`);
      expect([css, file.status, file.headers.get("content-type"), file.headers.get("cache-control"), file.headers.get("x-content-type-options"), file.headers.get("referrer-policy")]).toEqual([
        css,
        200,
        "text/css;charset=utf-8",
        "public, max-age=31536000, immutable",
        "nosniff",
        "no-referrer",
      ]);
      expect(file.headers.get("content-security-policy")).toBeNull();
      const body = new Uint8Array(await file.arrayBuffer());
      expect(body.byteLength).toBeGreaterThan(0);
      expect(body.byteLength).toBeLessThanOrEqual(16 * 1024);
    }
    const bundledCss = [...(await shellOf()).files.keys()].filter(file => file.endsWith(".css")).sort();
    const expectedCss = [...new Set([...entryCssNames, ...lazyCssRefs])].sort();
    expect(bundledCss).toEqual(expectedCss);
    // SH4: per-route incremental JS budget — no single lazy route's static dependency graph balloons past 96 KiB beyond Home's entry chunk.
    for (const rootChunk of lazyChunks) {
      const visited = new Set<string>(seenStatic);
      const stack = [rootChunk];
      let incrementalJs = 0;
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const info = lazyBodyByPath.get(cur);
        if (info === undefined) continue;
        incrementalJs += info.size;
        for (const m of info.code.matchAll(/(?:import|export)[^"]*from\s*"([^"]+)"|import\s*"([^"]+)"/g)) {
          const dep = m[1] ?? m[2];
          if (dep !== undefined && !visited.has(dep)) stack.push(dep);
        }
      }
      expect([rootChunk, incrementalJs <= 96 * 1024]).toEqual([rootChunk, true]);
    }
    // SH4: neither Atoms' nor Activity's static dependency graph pulls in `src/shell/asks-more.ts`.
    const metaBuild = await Bun.build({
      entrypoints: [join(import.meta.dir, "../shell/index.html")],
      ...SHELL_BUILD,
      metafile: true,
    });
    expect(metaBuild.success).toBe(true);
    const metaInputs = metaBuild.metafile!.inputs;
    const staticReach = (entryKey: string): Set<string> => {
      const seen = new Set<string>();
      const stack = [entryKey];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const imp of metaInputs[cur]?.imports ?? []) {
          if (imp.kind === "dynamic-import" || imp.external) continue;
          if (!seen.has(imp.path)) stack.push(imp.path);
        }
      }
      return seen;
    };
    const atomsKey = Object.keys(metaInputs).find(k => k.endsWith("src/shell/views/atoms.tsx"))!;
    const activityKey = Object.keys(metaInputs).find(k => k.endsWith("src/shell/views/activity.tsx"))!;
    const asksMoreKey = Object.keys(metaInputs).find(k => k.endsWith("src/shell/asks-more.ts"))!;
    const mainKey = Object.keys(metaInputs).find(k => k.endsWith("src/shell/main.tsx"))!;
    const liveTransportKey = Object.keys(metaInputs).find(k => k.endsWith("src/shell/live-transport.ts"))!;
    const watchBudgetKey = Object.keys(metaInputs).find(k => k.endsWith("src/shell/watch-budget.ts"))!;
    expect(Boolean(atomsKey && activityKey && asksMoreKey)).toBe(true);
    expect(Boolean(mainKey && liveTransportKey && watchBudgetKey)).toBe(true);
    expect([...staticReach(atomsKey)].includes(asksMoreKey)).toBe(false);
    expect([...staticReach(activityKey)].includes(asksMoreKey)).toBe(false);
    expect([...staticReach(mainKey)].includes(liveTransportKey)).toBe(false);
    expect([...staticReach(mainKey)].includes(watchBudgetKey)).toBe(false);
    // A name that is none of them is a path like any other: the page. A file asked by another method: 405.
    const none = await get("/chunk-00000000.js");
    expect([none.status, none.headers.get("content-type"), none.headers.get("cache-control")]).toEqual([200, "text/html; charset=utf-8", "no-cache"]);
    expect((await get(`/${names[0]}`, "POST")).status).toBe(405);
    // Under a file's name, a path below it is the page too: a file is only at Atom's root.
    expect((await get(`/x/${names[0]}`)).headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  test("SH4 SH21 compiled program build holds Home entry payload within 150 KiB", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-shell-budget-"));
    try {
      const bin = join(folder, "avioos");
      const metaPath = join(folder, "meta.json");
      buildProgram(bin, { metafile: metaPath });
      const meta = (await Bun.file(metaPath).json()) as {
        outputs: Record<string, { bytes: number; inputs: Record<string, unknown>; imports: Array<{ path: string; kind: string }> }>;
      };
      const outputs = meta.outputs;
      const htmlEntries = Object.entries(outputs).filter(([k]) => /^\.\/index-[a-z0-9]+\.html$/.test(k));
      expect(htmlEntries.length).toBe(1);
      const cssEntries = Object.entries(outputs).filter(([k, v]) => k.endsWith(".css") && v.bytes > 20 * 1024);
      expect(cssEntries.length).toBe(1);
      expect(cssEntries[0]![1].bytes).toBeLessThanOrEqual(32 * 1024);
      const mainEntry = Object.entries(outputs).find(
        ([k, v]) => k.endsWith(".js") && Object.keys(v.inputs).some(i => i.endsWith("src/shell/main.tsx")),
      );
      expect(mainEntry).toBeDefined();

      let sent = htmlEntries[0]![1].bytes + cssEntries[0]![1].bytes;
      const seen = new Set<string>();
      const queue = [mainEntry![0]];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        const info = outputs[cur];
        expect(info).toBeDefined();
        sent += info!.bytes;
        for (const imp of info!.imports) {
          if (imp.kind === "import-statement" && !seen.has(imp.path)) queue.push(imp.path);
        }
      }
      expect(sent).toBeLessThanOrEqual(150 * 1024);
      // UX7: `try/parts/` must never be bundled into the compiled release program.
      for (const [outPath, info] of Object.entries(outputs)) {
        expect(outPath).not.toContain("try/parts");
        for (const inputPath of Object.keys(info.inputs)) {
          expect(inputPath).not.toContain("try/parts");
        }
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 15_000);

  test("SH1 a file's name changes with what it holds, and is the same for the same content built in one place: what is kept for good is never stale", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-shell-"));
    try {
      writeFileSync(join(folder, "index.html"), '<!doctype html><link rel="stylesheet" href="./a.css"><script type="module" src="./a.ts"></script>');
      const names = async (css: string, script: string) => {
        writeFileSync(join(folder, "a.css"), css);
        writeFileSync(join(folder, "a.ts"), script);
        const made = await Bun.build({ entrypoints: [join(folder, "index.html")], ...SHELL_BUILD });
        expect(made.success).toBe(true);
        return made.outputs.map(output => output.path.slice(output.path.lastIndexOf("/") + 1)).filter(name => !name.endsWith(".html")).sort();
      };
      const first = await names("body{color:red}", "document.title = 'one';");
      expect(first.length).toBe(2);
      expect(await names("body{color:red}", "document.title = 'one';")).toEqual(first);
      const css = await names("body{color:blue}", "document.title = 'one';");
      const script = await names("body{color:red}", "document.title = 'two';");
      expect(css.find(name => name.endsWith(".css"))).not.toBe(first.find(name => name.endsWith(".css")));
      expect(script.find(name => name.endsWith(".js"))).not.toBe(first.find(name => name.endsWith(".js")));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("SH3 SH4 ensureCss validates paths, deduplicates links, cleans listeners, and recovers from sync/async errors", async () => {
    // No-op when `document` is absent or no hrefs are passed (valid hashed paths only).
    await expect(ensureCss()).resolves.toBeUndefined();
    await expect(ensureCss("/no-dom-00000000.css")).resolves.toBeUndefined();

    // SH3 defense-in-depth: refuse cross-origin, protocol-relative, data:, relative, nested, query/fragment, and traversal paths.
    for (const bad of [
      "https://evil.test/a-11111111.css",
      "//evil.test/a-11111111.css",
      "data:text/css,body{}",
      "vault-11111111.css",
      "/api/v1/me",
      "/sub/a-11111111.css",
      "/a-11111111.css?x=1",
      "/a-11111111.css#x",
      "/../a-11111111.css",
    ]) {
      await expect(ensureCss(bad)).rejects.toThrow(/Refused unsafe stylesheet path/);
    }

    type FakeLink = {
      rel: string;
      href: string;
      sheet: object | null | undefined;
      listeners: Record<string, Array<() => void>>;
      getAttribute(name: string): string | null;
      addEventListener(type: string, fn: () => void): void;
      removeEventListener(type: string, fn: () => void): void;
      emit(type: string): void;
      remove(): void;
    };
    const links: FakeLink[] = [];
    let syncErrorNext = false;
    const makeLink = (href = "", sheet: object | null | undefined = null): FakeLink => {
      const link: FakeLink = {
        rel: "",
        href,
        sheet,
        listeners: { load: [], error: [] },
        getAttribute(name) {
          return name === "href" ? link.href : name === "rel" ? link.rel : null;
        },
        addEventListener(type, fn) {
          (link.listeners[type] ??= []).push(fn);
        },
        removeEventListener(type, fn) {
          const list = link.listeners[type];
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        },
        emit(type) {
          for (const fn of [...(link.listeners[type] ?? [])]) fn();
        },
        remove() {
          const i = links.indexOf(link);
          if (i >= 0) links.splice(i, 1);
        },
      };
      return link;
    };

    const restore = installShellGlobals({
      document: {
        head: {
          querySelectorAll: () => links.filter(l => l.rel === "stylesheet"),
          appendChild: (node: FakeLink) => {
            links.push(node);
            if (syncErrorNext) {
              syncErrorNext = false;
              node.emit("error");
            }
            return node;
          },
        },
        createElement: () => makeLink(),
      },
    });
    try {
      // Unsafe paths never touch document.head.
      await expect(ensureCss("https://evil.test/a-11111111.css")).rejects.toThrow(/Refused unsafe stylesheet path/);
      expect(links.length).toBe(0);

      // Existing already-loaded stylesheet is reused immediately without adding a duplicate <link>.
      const preloaded = makeLink("/preloaded-11111111.css", {});
      preloaded.rel = "stylesheet";
      links.push(preloaded);
      await ensureCss("/preloaded-11111111.css");
      expect(links.length).toBe(1);

      // Concurrent calls share one <link> element, resolve together, and remove both listeners on load.
      const p1 = ensureCss("/view-22222222.css");
      const p2 = ensureCss("/view-22222222.css");
      expect(links.filter(l => l.href === "/view-22222222.css").length).toBe(1);
      const viewLink = links.find(l => l.href === "/view-22222222.css")!;
      viewLink.emit("load");
      await Promise.all([p1, p2]);
      expect(viewLink.listeners.load!.length).toBe(0);
      expect(viewLink.listeners.error!.length).toBe(0);
      // Subsequent call hits cache without adding another link.
      await ensureCss("/view-22222222.css");
      expect(links.filter(l => l.href === "/view-22222222.css").length).toBe(1);

      // Failed stylesheet removes its <link>, cleans listeners, and clears cache so a retry succeeds.
      const failed = ensureCss("/flaky-33333333.css");
      const badLink = links.find(l => l.href === "/flaky-33333333.css")!;
      expect(badLink).toBeDefined();
      badLink.emit("error");
      await expect(failed).rejects.toThrow(/Failed to load stylesheet/);
      expect(badLink.listeners.load!.length).toBe(0);
      expect(badLink.listeners.error!.length).toBe(0);
      expect(links.some(l => l.href === "/flaky-33333333.css")).toBe(false);

      const retried = ensureCss("/flaky-33333333.css");
      const goodLink = links.find(l => l.href === "/flaky-33333333.css")!;
      expect(goodLink).toBeDefined();
      goodLink.emit("load");
      await expect(retried).resolves.toBeUndefined();

      // Synchronous error during appendChild must NOT poison the cache for a retry.
      syncErrorNext = true;
      await expect(ensureCss("/syncerr-44444444.css")).rejects.toThrow(/Failed to load stylesheet/);
      expect(links.some(l => l.href === "/syncerr-44444444.css")).toBe(false);
      const syncRetry = ensureCss("/syncerr-44444444.css");
      links.find(l => l.href === "/syncerr-44444444.css")!.emit("load");
      await expect(syncRetry).resolves.toBeUndefined();
    } finally {
      restore();
    }
  });
});
