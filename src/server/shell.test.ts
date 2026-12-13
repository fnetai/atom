// SH1, SH3, SH4 (the-shell-and-its-apps.md): the shell is Atom's own page at its origin, its
// files under the names Bun's bundler gave them, keeping to itself, and small.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { SHELL_POLICY } from "./shell/files";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
let atom: Started;

const get = (path: string, method = "GET") => fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers: { host: `localhost:${atom.port}` } });

beforeAll(async () => {
  atom = await start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0" }), log);
});

afterAll(async () => {
  await atom.stop();
});

describe("the shell (SH1, SH3, SH4)", () => {
  test("SH1 SH3 a path that is not the API's answers the shell's page, whatever Accept says, keeping to itself", async () => {
    for (const path of ["/", "/files", "/shell", "/apix", "/a/b/c"]) {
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
    for (const name of new Set(names)) {
      const file = await get(`/${name}`);
      expect([name, file.status, file.headers.get("cache-control"), file.headers.get("x-content-type-options")]).toEqual([name, 200, "public, max-age=31536000, immutable", "nosniff"]);
      expect(file.headers.get("content-security-policy")).toBeNull();
      const body = new Uint8Array(await file.arrayBuffer());
      expect(body.byteLength).toBeGreaterThan(0);
      if (name.endsWith(".js")) expect(file.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      if (name.endsWith(".js") || name.endsWith(".css")) sent += body.byteLength;
    }
    expect(sent).toBeLessThanOrEqual(150 * 1024);
    // A name that is none of them is a path like any other: the page. A file asked by another method: 405.
    const none = await get("/chunk-00000000.js");
    expect([none.status, none.headers.get("content-type"), none.headers.get("cache-control")]).toEqual([200, "text/html; charset=utf-8", "no-cache"]);
    expect((await get(`/${names[0]}`, "POST")).status).toBe(405);
    // Under a file's name, a path below it is the page too: a file is only at Atom's root.
    expect((await get(`/x/${names[0]}`)).headers.get("content-type")).toBe("text/html; charset=utf-8");
  });
});
