// SH1, SH3, SH4 (the-shell-and-its-apps.md): the shell is Atom's own page at its origin, its
// files under the names Bun's bundler gave them, keeping to itself, and small.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { SHELL_BUILD, SHELL_POLICY, shellOf } from "./shell/files";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
let atom: Started;

const get = (path: string, method = "GET") => fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers: { host: `localhost:${atom.port}` } });

beforeAll(async () => {
  atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
});

afterAll(async () => {
  await atom.stop();
});

describe("the shell (SH1, SH3, SH4)", () => {
  test("SH1 SH3 SC1 a path that is not the API's answers the shell's page, whatever Accept says, keeping to itself: the shell's addresses among them", async () => {
    for (const path of ["/", "/files", "/shell", "/apix", "/a/b/c", "/waiting", "/waiting/x", "/atoms", "/atoms/0123456789abcdefghjkmnpqrs", "/sites", "/sites/x", "/activity", "/activity/runs/x", "/activity/triggers", "/activity/triggers/x", "/activity/processes", "/vault", "/vault/service_key", "/you"]) {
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
      if (name.endsWith(".js") || name.endsWith(".css")) sent += body.byteLength;
    }
    // Include any transitively statically imported JS chunks referenced from the entry script in Home's 150 KiB budget.
    const seenStatic = new Set<string>(names.map(n => `/${n}`));
    const staticQueue: string[] = [];
    const lazyChunks = new Set<string>();
    const collectRefs = (code: string) => {
      for (const m of code.matchAll(/(?:import|export)[^"]*from\s*"([^"]+)"|import\s*"([^"]+)"/g)) {
        const dep = m[1] ?? m[2];
        if (dep !== undefined && !seenStatic.has(dep)) {
          seenStatic.add(dep);
          staticQueue.push(dep);
        }
      }
      for (const m of code.matchAll(/import\("([^"]+)"\)/g)) lazyChunks.add(m[1]!);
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
    // SH1, SH4: single bundled stylesheet (never orphaned view CSS emitted outside index.html).
    const bundledCss = [...(await shellOf()).files.keys()].filter(file => file.endsWith(".css"));
    expect(bundledCss).toEqual(names.filter(name => name.endsWith(".css")));
    // SH3 + SH4: every direct and transitive lazy chunk is root-absolute, served as JS with immutable cache headers (never HTML fallback).
    expect(lazyChunks.size).toBeGreaterThanOrEqual(4);
    const seenLazy = new Set<string>();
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
      for (const m of code.matchAll(/(?:import|export)[^"]*from\s*"([^"]+)"|import\("([^"]+)"\)/g)) {
        const dep = m[1] ?? m[2];
        if (dep !== undefined && !seenStatic.has(dep) && !seenLazy.has(dep)) lazyQueue.push(dep);
      }
    }
    // A name that is none of them is a path like any other: the page. A file asked by another method: 405.
    const none = await get("/chunk-00000000.js");
    expect([none.status, none.headers.get("content-type"), none.headers.get("cache-control")]).toEqual([200, "text/html; charset=utf-8", "no-cache"]);
    expect((await get(`/${names[0]}`, "POST")).status).toBe(405);
    // Under a file's name, a path below it is the page too: a file is only at Atom's root.
    expect((await get(`/x/${names[0]}`)).headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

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
});
