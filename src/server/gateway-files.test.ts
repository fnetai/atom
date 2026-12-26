// GW9 at a request, GW10 to GW12, GW14 and the rest of GW15 (the-gateway.md): the files of
// a version, read out of its archive and answered under a host; what is unpacked for it; and
// what an address says it serves.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { join } from "node:path";
import type { Atom, Id, NewAtom } from "../../contract/model";
import type { Kernel, ReadTx } from "../kernel/kernel";
import type { Asker, Scope } from "./asker";
import { typeOf } from "./gateway/media";
import { matches, rangeOf } from "./gateway/sent";
import { openUnpacked, SHARES, SIZES_AT_MOST, type Limits } from "./gateway/unpacked";
import { openFiles } from "./registry/files/folder";
import { archive, type TarEntry } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const UNKNOWN = { error: "address.unknown" };

let atom: Started;
let kernel: Kernel;
const users: Record<string, Id> = {};

type Answer = { status: number; headers: Headers; bytes: Uint8Array; text: string; body: any };

const tested = (of: () => Kernel) =>
  (async (req: Request): Promise<Asker> => {
    const as = req.headers.get("x-test-as");
    if (as === null) return { user: (await of().byUrn("user/guest"))!.id, how: "guest" };
    // A session, to ask what is asked with one.
    if (req.headers.get("x-test-session") !== null) return { user: as, how: "session", session: "a-session" };
    const token = req.headers.get("x-test-token");
    if (token === null) return { user: as, how: "token" };
    const said = JSON.parse(token) as Partial<Scope>;
    return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null } };
  }) as unknown as (req: Request) => Asker;

/** A request under a name (none: Atom's own), as a user (none: the guest). */
async function ask(name: string | null, path: string, more: { method?: string; as?: string; headers?: Record<string, string>; body?: unknown; on?: Started } = {}): Promise<Answer> {
  const on = more.on ?? atom;
  const headers: Record<string, string> = { host: name === null ? `localhost:${on.port}` : `${name}:${on.port}`, ...more.headers };
  if (more.as !== undefined) headers["x-test-as"] = users[more.as] ?? more.as;
  const raw = more.body instanceof Uint8Array;
  if (more.body !== undefined && !raw) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${on.port}${path}`, { method: more.method ?? "GET", headers, body: more.body === undefined ? undefined : raw ? (more.body as never) : JSON.stringify(more.body), redirect: "manual" });
  const bytes = new Uint8Array(await answer.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  let body: unknown = null;
  if ((answer.headers.get("content-type") ?? "").startsWith("application/json")) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: answer.status, headers: answer.headers, bytes, text, body };
}

/** A request written byte for byte, for a path a client would make plain itself: its status and its body. */
function raw(name: string, path: string, on: Started = atom): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(on.port, "127.0.0.1");
    let got = "";
    socket.on("connect", () => socket.write(Buffer.from(`GET ${path} HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n\r\n`, "latin1")));
    socket.on("data", piece => (got += piece.toString("latin1")));
    socket.on("error", reject);
    socket.on("close", () => resolve({ status: Number(got.split(" ")[1] ?? 0), text: got.split("\r\n\r\n").slice(1).join("\r\n\r\n") }));
  });
}

/** An archive as `npm pack` lays it out: everything below `package/`. */
const packed = (files: Record<string, string | Uint8Array>, more: TarEntry[] = []) => archive([...Object.entries(files).map(([path, content]) => ({ path: `package/${path}`, content })), ...more]);

/** A version published with an archive, as its user. */
async function published(name: string, version: string, files: Record<string, string | Uint8Array>, as = "alice", on: Started = atom, more: TarEntry[] = []): Promise<string> {
  const sent = packed(files, more);
  expect((await ask(null, `${R}/${name}/files/${sent.digest}`, { method: "PUT", as, body: sent.bytes, on })).status).toBeLessThan(202);
  expect((await ask(null, `${R}/${name}/${version}`, { method: "PUT", as, body: { kind: "fnet.flow", files: { build: sent.digest } }, on })).status).toBe(201);
  return sent.digest;
}

const made = (parent: Atom | Id, doc: Record<string, unknown>, as: Id = users.alice!, on: Kernel = kernel): Promise<Atom> => on.create({ parent_id: typeof parent === "string" ? parent : parent.id, doc: doc as NewAtom["doc"] }, as);
const host = async (name: string, serves?: unknown, as?: Id) => made((await kernel.byUrn("gateway"))!, { name, type: "gateway.host", ...(serves === undefined ? {} : { serves }) }, as);
const address = (parent: Atom | Id, name: string, serves?: unknown, as?: Id) => made(parent, { name, type: "gateway.address", ...(serves === undefined ? {} : { serves }) }, as);
const files = (of: string, more: Record<string, unknown> = {}) => ({ files: { of, folder: "package/site", ...more } });

/** A grant list of its own for an atom, with the administrators in it, and the grants given. */
async function listed(on: Atom | Id, ...grants: [Id, string, ("user" | "group")?][]): Promise<Atom> {
  const id = typeof on === "string" ? on : on.id;
  const lists = (await kernel.byUrn("rbac"))!;
  const list = (await kernel.child(lists.id, id)) ?? (await kernel.create({ parent_id: lists.id, doc: { name: id, type: "atom.rbac" } }));
  const admins = (await kernel.byUrn("group/administrators"))!.id;
  if ((await kernel.child(list.id, admins)) === null) await kernel.create({ parent_id: list.id, doc: { name: admins, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
  for (const [to, role, kind] of grants) await kernel.create({ parent_id: list.id, doc: { name: to, type: `atom.rbac.${kind ?? "user"}`, role_id: (await kernel.byUrn(`role/${role}`))!.id } });
  return list;
}

const BIG = new Uint8Array(300_000).map((_, i) => i % 251);
const SITE = {
  "package.json": '{"name":"site"}',
  "site/index.html": "<!doctype html><title>home</title>",
  "site/index.js": "export const home = 1;",
  "site/app.MJS": "export {};",
  "site/style.css": "body{}",
  "site/data.json": "{}",
  "site/a b.txt": "a space",
  "site/ünï.txt": "unicode",
  "site/empty.txt": "",
  "site/assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
  "site/assets/blob.bin": new Uint8Array([0, 1, 2, 3]),
  "site/assets/noext": "no extension",
  "site/assets/.hidden": "a dot file",
  "site/assets/big.bin": BIG,
  "site/docs/index.html": "<title>docs</title>",
  "site/docs/guide.html": "<title>guide</title>",
  "site/docs/deep/page.html": "<title>deep</title>",
  "site/private/secret.html": "<title>the host's own file at a covered path</title>",
  "site/200.html": "<title>fallback</title>",
  "site/main.html": "<title>another index</title>",
  "other/index.html": "<title>outside the folder</title>",
};

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: tested(() => kernel), askedOnHost: tested(() => kernel) });
  kernel = atom.kernel;
  users.root = (await kernel.byUrn("user/root"))!.id;
  users.guest = (await kernel.byUrn("user/guest"))!.id;
  const usersFolder = (await kernel.byUrn("users"))!.id;
  for (const name of ["alice", "bob"]) users[name] = (await ask(null, A, { method: "POST", as: "root", body: { parent_id: usersFolder, doc: { name: `${name}@atom.test`, type: "atom.user" } } })).body.id;
  // alice publishes; what she writes under `gateway` is written past the requests about atoms, with her as its writer.
  await listed((await kernel.byUrn("registry"))!, [users.alice!, "publisher"]);
  await published("@acme/site", "1.0.0", SITE);
  await host("site.localhost", files("@acme/site", { version: "1.0.0" }));
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the gateway serves files", () => {
  test("GW10 files are a folder of a version: a file, a folder's index, the slash a folder is asked with", async () => {
    const at = (path: string, more: Parameters<typeof ask>[2] = {}) => ask("site.localhost", path, more);
    // A file below the folder, by its path; the folder itself answers its index.
    expect((await at("/")).text).toBe(SITE["site/index.html"]);
    expect((await at("/index.html")).text).toBe(SITE["site/index.html"]);
    expect((await at("/index.js")).text).toBe(SITE["site/index.js"]);
    expect((await at("/docs/guide.html")).text).toBe(SITE["site/docs/guide.html"]);
    expect((await at("/docs/deep/page.html")).text).toBe(SITE["site/docs/deep/page.html"]);
    expect((await at("/docs/")).text).toBe(SITE["site/docs/index.html"]);
    expect((await at("/assets/big.bin")).bytes).toEqual(BIG);
    expect((await at("/empty.txt")).bytes.length).toBe(0);
    expect((await at("/empty.txt")).status).toBe(200);
    // Each part is read as a part of a path is: its percent-encoding off once, as UTF-8, byte for byte.
    expect((await at("/a%20b.txt")).text).toBe("a space");
    expect((await at("/%C3%BCn%C3%AF.txt")).text).toBe("unicode");
    expect((await at("/%69ndex.js")).text).toBe(SITE["site/index.js"]);
    for (const path of ["/Index.html", "/INDEX.JS", "/docs/Guide.html", "/index%252Ejs", "/a+b.txt"]) expect({ path, ...(await at(path)) }).toMatchObject({ path, status: 404, body: UNKNOWN });
    // The query is not read.
    expect((await at("/index.js?v=2&x")).text).toBe(SITE["site/index.js"]);

    // A folder asked without its `/`: the same path with it, and the same query.
    for (const [path, location] of [["/docs", "/docs/"], ["/docs?a=1&b=%20", "/docs/?a=1&b=%20"], ["/docs/deep", "/docs/deep/"], ["/assets", "/assets/"]] as const) {
      const answered = await at(path);
      expect({ path, status: answered.status, location: answered.headers.get("location"), cache: answered.headers.get("cache-control"), bytes: answered.bytes.length }).toEqual({ path, status: 308, location, cache: "no-cache", bytes: 0 });
    }
    // A folder without an index, a file asked as a folder, and what names nothing: nothing.
    for (const path of ["/assets/", "/index.js/", "/docs/guide.html/", "/docs/guide.html/x", "/nothing", "/nothing/", "/docs/nothing.html", "/docs/deep/page.html/"]) {
      expect({ path, ...(await at(path)) }).toMatchObject({ path, status: 404, body: UNKNOWN });
    }
    // Nothing above the folder, and nothing beside it, is reached: what the platform leaves of a path, and what it does not.
    for (const path of ["/../package.json", "/..%2Fpackage.json", "/%2e%2e/package.json", "/..%2f..%2fother/index.html", "/docs/..%2f..%2f..%2fpackage.json", "/docs%2Fguide.html", "/docs\\guide.html/..%5c..%5cpackage.json", "//index.html", "///index.html", "//package/package.json", "/docs//guide.html", "/%00", "/index.html%00", "/assets/big.bin%2f", "/\\index.html", "/docs/\\guide.html"]) {
      const answered = await raw("site.localhost", path);
      expect({ path, status: answered.status, leaked: answered.text.includes("outside the folder") || answered.text.includes('"name":"site"') }).toEqual({ path, status: 404, leaked: false });
    }
    // What a path may not be in an archive names no file (G18): a name of a device, a colon.
    for (const path of ["/con", "/a:b", "/docs/nul.txt"]) expect({ path, status: (await at(path)).status }).toEqual({ path, status: 404 });

    // Files are answered to GET and HEAD; another method is refused by name.
    const head = await at("/index.js", { method: "HEAD" });
    expect({ status: head.status, length: head.headers.get("content-length"), type: head.headers.get("content-type"), bytes: head.bytes.length }).toEqual({ status: 200, length: String(SITE["site/index.js"].length), type: "text/javascript; charset=utf-8", bytes: 0 });
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "PROPFIND"]) {
      const answered = await at("/index.js", { method });
      expect({ method, status: answered.status, body: answered.body, allow: answered.headers.get("allow") }).toEqual({ method, status: 405, body: { error: "method.unknown" }, allow: "GET, HEAD" });
    }

    // The archive's root when no folder is said; an index and a fallback of one's own.
    await host("root.localhost", { files: { of: "@acme/site", version: "1.0.0" } });
    expect((await ask("root.localhost", "/package/package.json")).text).toBe(SITE["package.json"]);
    expect((await ask("root.localhost", "/")).status).toBe(404);
    expect((await ask("root.localhost", "/package")).headers.get("location")).toBe("/package/");
    await host("main.localhost", files("@acme/site", { version: "1.0.0", index: "main.html", fallback: "200.html" }));
    expect((await ask("main.localhost", "/")).text).toBe(SITE["site/main.html"]);
    // `index` is a path below each folder; `fallback` one below the folder that is served.
    await host("pages.localhost", files("@acme/site", { version: "1.0.0", index: "deep/page.html" }));
    expect((await ask("pages.localhost", "/docs/")).text).toBe(SITE["site/docs/deep/page.html"]);
    // Anything else answers the fallback, with 200, when one is said and is a file.
    for (const path of ["/nothing", "/a/b/c?x=1", "/index.js/", "/assets/", "/..%2Fpackage.json", "/%00"]) {
      const answered = await ask("main.localhost", path);
      expect({ path, status: answered.status, text: answered.text, type: answered.headers.get("content-type") }).toEqual({ path, status: 200, text: SITE["site/200.html"], type: "text/html; charset=utf-8" });
    }
    expect((await ask("main.localhost", "/index.js")).text).toBe(SITE["site/index.js"]);
    expect((await ask("main.localhost", "/docs")).status).toBe(308);
    // A fallback that is no file of the archive, and a folder that is none of it: nothing.
    await host("nofb.localhost", files("@acme/site", { version: "1.0.0", fallback: "missing.html" }));
    expect((await ask("nofb.localhost", "/nothing")).status).toBe(404);
    await host("nofolder.localhost", { files: { of: "@acme/site", version: "1.0.0", folder: "package/nowhere", fallback: "index.html" } });
    for (const path of ["/", "/index.html", "/x"]) expect({ path, status: (await ask("nofolder.localhost", path)).status }).toEqual({ path, status: 404 });
    // A folder that is a file of the archive serves nothing: under a host, and at an address asked without a `/`.
    const afile = await host("afile.localhost", { files: { of: "@acme/site", version: "1.0.0", folder: "package/site/index.js" } });
    await address(afile, "at", { files: { of: "@acme/site", version: "1.0.0", folder: "package/site/index.js" } });
    for (const path of ["/", "/x", "/at", "/at/"]) expect({ path, status: (await ask("afile.localhost", path)).status }).toEqual({ path, status: 404 });

    // An archive whose files lie at its root, and a folder it names that holds nothing.
    const flat = archive([{ path: "index.html", content: "at the root" }, { path: "empty", kind: "5" }, { path: "named/", kind: "5" }, { path: "named/a.txt", content: "a" }]);
    expect((await ask(null, `${R}/@acme/flat/files/${flat.digest}`, { method: "PUT", as: "alice", body: flat.bytes })).status).toBe(201);
    expect((await ask(null, `${R}/@acme/flat/1.0.0`, { method: "PUT", as: "alice", body: { kind: "fnet.flow", files: { build: flat.digest } } })).status).toBe(201);
    const flatHost = await host("flat.localhost", { files: { of: "@acme/flat" } });
    await address(flatHost, "sub", { files: { of: "@acme/flat" } });
    expect((await ask("flat.localhost", "/")).text).toBe("at the root");
    expect((await ask("flat.localhost", "/sub")).headers.get("location")).toBe("/sub/");
    expect((await ask("flat.localhost", "/sub/")).text).toBe("at the root");
    // A folder is a folder though nothing lies in it: asked for its `/`, and then it has no index.
    expect((await ask("flat.localhost", "/empty")).headers.get("location")).toBe("/empty/");
    expect((await ask("flat.localhost", "/empty/")).status).toBe(404);
    expect((await ask("flat.localhost", "/named")).status).toBe(308);
    expect((await ask("flat.localhost", "/named/a.txt")).text).toBe("a");
  });

  test("GW11 a file is answered as what its name says it is, may be kept and asked again, and in parts", async () => {
    const at = (path: string, more: Parameters<typeof ask>[2] = {}) => ask("site.localhost", path, more);
    const types: [string, string | null][] = [
      ["/index.html", "text/html; charset=utf-8"], ["/index.js", "text/javascript; charset=utf-8"], ["/app.MJS", "text/javascript; charset=utf-8"], ["/style.css", "text/css; charset=utf-8"],
      ["/data.json", "application/json; charset=utf-8"], ["/a%20b.txt", "text/plain; charset=utf-8"], ["/assets/logo.svg", "image/svg+xml"],
      ["/assets/blob.bin", null], ["/assets/noext", null], ["/assets/.hidden", null],
    ];
    for (const [path, type] of types) {
      const answered = await at(path);
      // A name that ends in nothing of the list is bytes to keep, not to show.
      expect({ path, status: answered.status, type: answered.headers.get("content-type"), disposition: answered.headers.get("content-disposition") }).toEqual({ path, status: 200, type: type ?? "application/octet-stream", disposition: type === null ? "attachment" : null });
      expect({ path, sniff: answered.headers.get("x-content-type-options"), ranges: answered.headers.get("accept-ranges"), cache: answered.headers.get("cache-control"), length: answered.headers.get("content-length") }).toEqual({ path, sniff: "nosniff", ranges: "bytes", cache: "no-cache", length: String(answered.bytes.length) });
      expect([...answered.headers.keys()].filter(key => key === "set-cookie" || key === "vary" || key === "content-encoding" || key.startsWith("access-control-"))).toEqual([]);
    }
    expect(["a.html", "a.HTML", "x/y.webmanifest", "a.map", "a.woff2", "a.png", "a.jpg", "a.jpeg", "a.gif", "a.webp", "a.avif", "a.ico", "a.woff", "a.ttf", "a.xml", "a.wasm", "a.pdf", "a.mp4", "a.webm", "a.mp3"].map(typeOf)).toEqual([
      "text/html; charset=utf-8", "text/html; charset=utf-8", "application/manifest+json; charset=utf-8", "application/json; charset=utf-8", "font/woff2", "image/png", "image/jpeg", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/x-icon", "font/woff", "font/ttf",
      "application/xml; charset=utf-8", "application/wasm", "application/pdf", "video/mp4", "video/webm", "audio/mpeg",
    ]);
    expect(["a", ".html", "a.", "a.exe", "a.html/b", "x.html/noext", "a.htm", "x/.html", "a.b/.css"].map(typeOf)).toEqual([null, null, null, null, null, null, null, null, null]);
    // What a token opened is its asker's alone to keep.
    expect((await at("/index.js", { as: "alice" })).headers.get("cache-control")).toBe("private, no-cache");

    // An ETag that is another for another file, and the same for the same; asked again with it: 304, without a body or a type.
    const first = await at("/index.js");
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    expect((await at("/index.js")).headers.get("etag")).toBe(etag);
    expect((await at("/style.css")).headers.get("etag")).not.toBe(etag);
    for (const said of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const again = await at("/index.js", { headers: { "if-none-match": said } });
      expect({ said, status: again.status, bytes: again.bytes.length, type: again.headers.get("content-type"), etag: again.headers.get("etag"), cache: again.headers.get("cache-control") }).toEqual({ said, status: 304, bytes: 0, type: null, etag, cache: "no-cache" });
    }
    for (const said of ['"other"', etag.slice(1, -1), ""]) expect({ said, status: (await at("/index.js", { headers: { "if-none-match": said } })).status }).toEqual({ said, status: 200 });
    expect(matches(null, etag)).toBe(false);
    // Another when the address was changed, and when another archive is served.
    const site = (await kernel.child((await kernel.byUrn("gateway"))!.id, "site.localhost"))!;
    await kernel.update(site.id, { doc: { ...site.doc, note: "changed" } }, users.alice!);
    const changed = (await at("/index.js")).headers.get("etag")!;
    expect(changed).not.toBe(etag);
    expect((await at("/index.js", { headers: { "if-none-match": etag } })).status).toBe(200);

    // One range of bytes: that part, 206; one that begins past the end: 416; several, and what is no range: the whole.
    const big = (range: string) => at("/assets/big.bin", { headers: { range } });
    for (const [range, from, to] of [["bytes=0-4", 0, 5], ["bytes=5-9", 5, 10], ["bytes=299990-", 299_990, 300_000], ["bytes=-10", 299_990, 300_000], ["bytes=100-100", 100, 101], ["bytes=299999-400000", 299_999, 300_000], ["bytes=-400000", 0, 300_000], ["bytes=0-", 0, 300_000]] as const) {
      const part = await big(range);
      expect({ range, status: part.status, said: part.headers.get("content-range"), length: part.headers.get("content-length"), type: part.headers.get("content-type") }).toEqual({ range, status: 206, said: `bytes ${from}-${to - 1}/300000`, length: String(to - from), type: "application/octet-stream" });
      expect(part.bytes).toEqual(BIG.subarray(from, to));
    }
    for (const range of ["bytes=300000-", "bytes=300000-300001", "bytes=999999-", "bytes=-0"]) {
      const past = await big(range);
      expect({ range, status: past.status, body: past.body, said: past.headers.get("content-range") }).toEqual({ range, status: 416, body: { error: "range.unsatisfiable" }, said: "bytes */300000" });
    }
    for (const range of ["bytes=0-4,10-14", "bytes=5-4", "bytes=-", "bytes=a-b", "items=0-4", "0-4", ""]) {
      const whole = await big(range);
      expect({ range, status: whole.status, said: whole.headers.get("content-range"), bytes: whole.bytes.length }).toEqual({ range, status: 200, said: null, bytes: 300_000 });
    }
    expect((await at("/empty.txt", { headers: { range: "bytes=0-" } })).status).toBe(416);
    expect(rangeOf("bytes=0-0", 1)).toEqual({ from: 0, to: 1 });
    expect(rangeOf(null, 10)).toBe("whole");
    // A part of a HEAD, and a 304 before a part.
    const headPart = await at("/assets/big.bin", { method: "HEAD", headers: { range: "bytes=0-9" } });
    expect({ status: headPart.status, length: headPart.headers.get("content-length"), bytes: headPart.bytes.length }).toEqual({ status: 206, length: "10", bytes: 0 });
    const bigTag = (await at("/assets/big.bin")).headers.get("etag")!;
    expect((await at("/assets/big.bin", { headers: { range: "bytes=0-9", "if-none-match": bigTag } })).status).toBe(304);
  });

  test("GW10 a range gives the highest version that satisfies it, found again at each request", async () => {
    await published("@acme/app", "1.0.0", { "site/index.html": "one" });
    await published("@acme/app", "2.0.0", { "site/index.html": "two" });
    await host("app.localhost", files("@acme/app", { version: "^1.0.0" }));
    await host("any.localhost", files("@acme/app"));
    await host("pinned.localhost", files("@acme/app", { version: "1.1.0" }));
    const at = async (name: string) => {
      const answered = await ask(name, "/");
      return answered.status === 200 ? answered.text : answered.status;
    };
    expect(await at("app.localhost")).toBe("one");
    expect(await at("any.localhost")).toBe("two");
    // A version that is not there: nothing, until it is published.
    expect(await at("pinned.localhost")).toBe(404);
    const before = (await ask("app.localhost", "/")).headers.get("etag");
    // Publishing is all a new version takes to be served.
    await published("@acme/app", "1.1.0", { "site/index.html": "one point one" });
    expect(await at("app.localhost")).toBe("one point one");
    expect(await at("pinned.localhost")).toBe("one point one");
    expect((await ask("app.localhost", "/")).headers.get("etag")).not.toBe(before);
    expect((await ask("app.localhost", "/", { headers: { "if-none-match": before! } })).status).toBe(200);
    // Two versions of one archive: another version is another ETag, though the bytes are the same.
    const same = packed({ "site/index.html": "the same bytes" });
    expect((await ask(null, `${R}/@acme/twice/files/${same.digest}`, { method: "PUT", as: "alice", body: same.bytes })).status).toBe(201);
    for (const version of ["1.0.0", "1.0.1"]) expect((await ask(null, `${R}/@acme/twice/${version}`, { method: "PUT", as: "alice", body: { kind: "fnet.flow", files: { build: same.digest } } })).status).toBe(201);
    await host("twice.localhost", files("@acme/twice", { version: "~1.0.0" }));
    const newest = (await ask("twice.localhost", "/")).headers.get("etag")!;
    expect((await ask(null, `${R}/@acme/twice/1.0.1/yanked`, { method: "PUT", as: "alice", body: { yanked: true } })).status).toBe(200);
    const older = await ask("twice.localhost", "/", { headers: { "if-none-match": newest } });
    expect({ status: older.status, text: older.text, other: older.headers.get("etag") !== newest }).toEqual({ status: 200, text: "the same bytes", other: true });
    // A prerelease is given only by a range that names one.
    await published("@acme/app", "1.2.0-rc.1", { "site/index.html": "a release candidate" });
    expect(await at("app.localhost")).toBe("one point one");
    // Taken back: a range gives it no more; its number still does.
    expect((await ask(null, `${R}/@acme/app/1.1.0/yanked`, { method: "PUT", as: "alice", body: { yanked: true } })).status).toBe(200);
    expect(await at("app.localhost")).toBe("one");
    expect(await at("pinned.localhost")).toBe("one point one");
    // Withdrawn: its files are its no more, by its number neither.
    expect((await ask(null, `${R}/@acme/app/1.1.0/withdrawn`, { method: "PUT", as: "root", body: { withdrawn: true } })).status).toBe(200);
    expect(await at("pinned.localhost")).toBe(404);
    expect(await at("app.localhost")).toBe("one");
    // A withdrawn version that was not taken back is given by no range either.
    await published("@acme/app", "1.3.0", { "site/index.html": "one point three" });
    expect(await at("app.localhost")).toBe("one point three");
    expect((await ask(null, `${R}/@acme/app/1.3.0/withdrawn`, { method: "PUT", as: "root", body: { withdrawn: true } })).status).toBe(200);
    expect(await at("app.localhost")).toBe("one");
    // No version satisfies: nothing.
    await host("none.localhost", files("@acme/app", { version: "^3.0.0" }));
    expect(await at("none.localhost")).toBe(404);
    // A version without an archive gives nothing.
    expect((await ask(null, `${R}/@acme/bare/1.0.0`, { method: "PUT", as: "alice", body: { kind: "fnet.flow" } })).status).toBe(201);
    await host("bare.localhost", files("@acme/bare"));
    expect(await at("bare.localhost")).toBe(404);
  });

  test("GW9 an address serves no more than who last wrote it may get, asked again at every request", async () => {
    await published("@bobs/page", "1.0.0", { "site/index.html": "bob's" }, "root");
    const scope = (await kernel.child((await kernel.byUrn("registry"))!.id, "@bobs"))!;
    const grant = await listed(scope, [users.bob!, "publisher"]);
    const h = await host("bobs.localhost", files("@bobs/page"), users.bob!);
    const at = async () => {
      const answered = await ask("bobs.localhost", "/");
      return answered.status === 200 ? answered.text : answered.status;
    };
    // bob may get the entry: what he wrote serves it, to a visitor who holds nothing on the entry.
    expect(await kernel.can(users.guest!, "atom.get", (await kernel.child(scope.id, "page"))!.id)).toBe(false);
    expect(await at()).toBe("bob's");
    // He may get it no more: the address serves nothing, at the next request.
    const his = (await kernel.child(grant.id, users.bob!))!;
    await kernel.remove(his.id);
    expect(await at()).toBe(404);
    await kernel.create({ parent_id: grant.id, doc: his.doc });
    expect(await at()).toBe("bob's");
    // He is off: nothing; on again, it serves.
    const bob = (await kernel.get(users.bob!))!;
    await kernel.update(bob.id, { doc: { ...bob.doc, off: true } });
    expect(await at()).toBe(404);
    await kernel.update(bob.id, { doc: bob.doc });
    expect(await at()).toBe("bob's");
    // Whoever changes it answers for it from then on: one who may not get the entry, written past the requests, serves nothing.
    await kernel.update(h.id, { doc: { ...h.doc, note: 1 } }, users.alice!);
    expect(await at()).toBe(404);
    await kernel.update(h.id, { doc: h.doc }, users.root!);
    expect(await at()).toBe("bob's");
    // An atom that names nobody, or what is no user, serves nothing.
    const anon = await kernel.create({ parent_id: (await kernel.byUrn("gateway"))!.id, doc: { name: "anon.localhost", type: "gateway.host", serves: files("@bobs/page") } });
    expect(anon.updated_by).toBeNull();
    expect((await ask("anon.localhost", "/")).status).toBe(404);
    await kernel.update(anon.id, { doc: anon.doc }, scope.id);
    expect((await ask("anon.localhost", "/")).status).toBe(404);
    // What is no user answers for nothing, though a grant names it.
    const thing = await kernel.create({ parent_id: (await kernel.byUrn("userdir/root"))!.id, doc: { name: "gw9-not-a-user", type: "atom.folder" } });
    await kernel.create({ parent_id: grant.id, doc: { name: thing.id, type: "atom.rbac.user", role_id: (await kernel.byUrn("role/owner"))!.id } });
    await kernel.update(anon.id, { doc: anon.doc }, thing.id);
    expect({ can: await kernel.can(thing.id, "atom.get", (await kernel.child(scope.id, "page"))!.id), status: (await ask("anon.localhost", "/")).status }).toEqual({ can: true, status: 404 });
    // An entry that is not there.
    await host("noentry.localhost", files("@bobs/nothing"), users.root!);
    await host("noscope.localhost", files("@nobody/page"), users.root!);
    for (const name of ["noentry.localhost", "noscope.localhost"]) expect({ name, status: (await ask(name, "/")).status }).toEqual({ name, status: 404 });
  });

  test("GW4, GW10, GW15 a covered path answers the fallback or nothing, never a file; and the order of what is asked", async () => {
    const h = await host("cover.localhost", files("@acme/site", { version: "1.0.0" }));
    const withFallback = await host("coverfb.localhost", files("@acme/site", { version: "1.0.0", fallback: "200.html" }));
    for (const parent of [h, withFallback]) await listed(await address(parent, "private", { redirect: { to: "/kept" } }));
    // The host has a file of its own at that very path: it is not answered where an address that may not be opened covers it.
    for (const path of ["/private/secret.html", "/private", "/private/", "/private/x"]) {
      expect({ path, ...(await ask("cover.localhost", path)) }).toMatchObject({ path, status: 404, body: UNKNOWN });
      expect({ path, text: (await ask("coverfb.localhost", path)).text }).toEqual({ path, text: SITE["site/200.html"] });
    }
    // Who may open it is answered by it; beside it the host's files are as they are.
    expect((await ask("cover.localhost", "/private/secret.html", { as: "root" })).headers.get("location")).toBe("/kept");
    expect((await ask("cover.localhost", "/docs/guide.html")).text).toBe(SITE["site/docs/guide.html"]);

    // The order: who may, then the method, then what it gives now, then whether it changed, then which part.
    const closed = await host("closed.localhost", files("@acme/site", { version: "1.0.0" }));
    await listed(closed);
    expect((await ask("closed.localhost", "/index.js", { method: "POST" })).status).toBe(404);
    await host("gone.localhost", files("@acme/site", { version: "9.9.9" }));
    expect((await ask("gone.localhost", "/index.js", { method: "POST" })).status).toBe(405);
    expect((await ask("gone.localhost", "/index.js", { headers: { "if-none-match": "*", range: "bytes=999999-" } })).status).toBe(404);
    expect((await ask("site.localhost", "/nothing", { headers: { "if-none-match": "*", range: "bytes=999999-" } })).status).toBe(404);
    expect((await ask("site.localhost", "/docs", { headers: { "if-none-match": "*", range: "bytes=999999-" } })).status).toBe(308);
    expect((await ask("site.localhost", "/index.js", { headers: { "if-none-match": "*", range: "bytes=999999-" } })).status).toBe(304);
    expect((await ask("site.localhost", "/index.js", { headers: { range: "bytes=999999-" } })).status).toBe(416);
  });

  test("GW14 an address can be asked what it serves", async () => {
    const said = async (at: string, as?: string) => {
      const answered = await ask(null, `/api/v1/gateway/served?at=${encodeURIComponent(at)}`, { as });
      return answered.status === 200 ? answered.body : { status: answered.status, ...answered.body };
    };
    const h = await host("said.localhost", files("@acme/app", { version: "^1.0.0" }));
    const moved = await address(h, "moved", { redirect: { to: "/new/", status: 301, rest: true } });
    const hidden = await address(h, "hidden", files("@acme/site"));
    await listed(hidden);
    const none = await address(h, "none", files("@acme/app", { version: "^9.0.0" }));
    const bare = await address(h, "bare", files("@acme/bare"));
    const unseen = await address(h, "unseen", files("@bobs/page"), users.root!);
    const orphan = await address(h, "orphan", files("@bobs/page"));
    const before = atom.unpacked.bytes();

    // To who may get the atom: the address, what it serves, whether the guest may open it, and what it gives now.
    expect(await said("said.localhost/", "alice")).toEqual({ status: 404, error: "address.unknown" });
    expect(await said("said.localhost/", "root")).toEqual({ address: { id: h.id }, serves: "files", open: { guest: true }, version: "1.0.0" });
    expect(await said("said.localhost/any/path/below", "root")).toEqual({ address: { id: h.id }, serves: "files", open: { guest: true }, version: "1.0.0" });
    expect(await said("said.localhost", "root")).toMatchObject({ address: { id: h.id } });
    expect(await said("said.localhost/moved/x", "root")).toEqual({ address: { id: moved.id }, serves: "redirect", open: { guest: true }, to: "/new/", status: 301 });
    expect(await said("said.localhost/hidden", "root")).toEqual({ address: { id: hidden.id }, serves: "files", open: { guest: false }, version: "1.0.0" });
    // Why it gives nothing.
    expect(await said("said.localhost/none", "root")).toEqual({ address: { id: none.id }, serves: "files", open: { guest: true }, nothing: "version" });
    expect(await said("said.localhost/bare", "root")).toEqual({ address: { id: bare.id }, serves: "files", open: { guest: true }, nothing: "archive" });
    expect(await said("said.localhost/orphan", "root")).toEqual({ address: { id: orphan.id }, serves: "files", open: { guest: true }, nothing: "writer" });
    // The version is said only to who may get the entry.
    await listed(unseen, [users.alice!, "owner"]);
    expect(await said("said.localhost/unseen", "root")).toEqual({ address: { id: unseen.id }, serves: "files", open: { guest: false }, version: "1.0.0" });
    expect(await said("said.localhost/unseen", "alice")).toEqual({ address: { id: unseen.id }, serves: "files", open: { guest: false } });
    // An atom that may not be got is passed over as if it were not there, covering nothing; and where there is none: nothing.
    await listed(h, [users.alice!, "owner"], [(await kernel.byUrn("group/unauthenticated"))!.id, "visitor", "group"]);
    expect(await said("said.localhost/hidden/x", "alice")).toEqual({ address: { id: h.id }, serves: "files", open: { guest: true }, version: "1.0.0" });
    expect(await said("said.localhost/", "bob")).toEqual({ status: 404, error: "address.unknown" });
    expect(await said("said.localhost/")).toEqual({ status: 404, error: "address.unknown" });
    expect(await said("nobody.localhost/", "root")).toEqual({ status: 404, error: "address.unknown" });
    // A folder that is none of the archive is said once the archive is unpacked, as it is when a file of it was asked for; to who may get the entry.
    const wrong = await address(h, "wrong-folder", { files: { of: "@acme/app", version: "1.0.0", folder: "dist/app/esm" } });
    const right = await address(h, "right-folder", { files: { of: "@acme/app", version: "1.0.0", folder: "package/site" } });
    const atRoot = await address(h, "no-folder", { files: { of: "@acme/app", version: "1.0.0" } });
    await listed(wrong, [users.bob!, "owner"]);
    expect((await ask("said.localhost", "/wrong-folder/", { as: "root" })).status).toBe(404);
    expect(await said("said.localhost/wrong-folder", "root")).toEqual({ address: { id: wrong.id }, serves: "files", open: { guest: false }, version: "1.0.0", nothing: "folder" });
    expect(await said("said.localhost/wrong-folder", "bob")).toEqual({ address: { id: wrong.id }, serves: "files", open: { guest: false } });
    expect(await said("said.localhost/right-folder", "root")).toEqual({ address: { id: right.id }, serves: "files", open: { guest: true }, version: "1.0.0" });
    expect(await said("said.localhost/no-folder", "root")).toEqual({ address: { id: atRoot.id }, serves: "files", open: { guest: true }, version: "1.0.0" });
    // As many permissions are asked of what is not there as of what may not be got, and no more than of a request under a host.
    const asked = async (at: string) => {
      let count = 0;
      const can = kernel.can.bind(kernel);
      const reading = kernel.reading.bind(kernel);
      const wrap = (tx: ReadTx): ReadTx => ({
        ...tx,
        can: (...args) => (count++, tx.can(...args)),
        reading: work => tx.reading(inner => work(wrap(inner))),
      });
      kernel.can = (...args: Parameters<typeof can>) => (count++, can(...args));
      kernel.reading = work => reading(tx => work(wrap(tx)));
      try {
        expect(await said(at)).toEqual({ status: 404, error: "address.unknown" });
      } finally {
        kernel.can = can;
        kernel.reading = reading;
      }
      return count;
    };
    expect(await asked("said.localhost/hidden")).toBe(await asked("said.localhost/nobody-made-this"));
    expect(await asked("said.localhost/")).toBe(await asked("nobody.localhost/"));
    // How many is said by the path alone: one for the host and one for each part, four at most.
    for (const [at, count] of [["said.localhost/", 1], ["said.localhost/hidden", 2], ["said.localhost/hidden/a", 3], ["said.localhost/nobody/a", 3], ["said.localhost/hidden/a/b/c/d/e/f", 4], ["nobody.localhost/a/b/c/d/e/f", 4]] as const) {
      expect({ at, asked: await asked(at) }).toEqual({ at, asked: count });
    }
    // It is of the API: asked under Atom's own name, with a session too; under a host it is a path as any other.
    expect((await ask("said.localhost", "/api/v1/gateway/served?at=said.localhost/")).status).toBe(404);
    // With a session too.
    expect((await ask(null, "/api/v1/gateway/served?at=said.localhost/moved", { as: "root", headers: { "x-test-session": "1" } })).body).toMatchObject({ address: { id: moved.id }, serves: "redirect" });
    // Why files give nothing, each said by its name: an entry that is not there is the writer's; a withdrawn version has no archive.
    const noEntry = await address(h, "no-entry", files("@acme/nothing-there"), users.root!);
    const withdrawn = await address(h, "withdrawn", files("@acme/app", { version: "1.1.0" }), users.root!);
    expect(await said("said.localhost/no-entry", "root")).toMatchObject({ address: { id: noEntry.id }, nothing: "writer" });
    expect(await said("said.localhost/withdrawn", "root")).toMatchObject({ address: { id: withdrawn.id }, nothing: "archive" });
    // The path is read as a request's is: `.` and `..` taken out, a `\` a `/`, each part's percent-encoding off once.
    for (const at of ["said.localhost/x/../moved/y", "said.localhost/./moved", "said.localhost/x\\..\\moved\\y", "said.localhost/%6Doved", "said.localhost//moved/../moved", "said.localhost/moved?q#f"]) {
      expect({ at, ...(await said(at, "root")) }).toMatchObject({ at, address: { id: at.includes("//") ? h.id : moved.id } });
    }
    expect(await said("said.localhost//moved", "root")).toMatchObject({ address: { id: h.id } });
    // An `at` that is no name with a path.
    for (const at of ["", "localhost", "Said.localhost/", "said.localhost:4280/", "http://said.localhost/", "/x", "said.localhost?x", "127.0.0.1/", "u@said.localhost/"]) expect({ at, ...(await said(at, "root")) }).toEqual({ at, status: 400, error: "input.invalid" });
    expect((await ask(null, "/api/v1/gateway/served", { as: "root" })).status).toBe(400);
    // It changes nothing and unpacks nothing.
    expect(atom.unpacked.bytes()).toBe(before);
    const unserved = await published("@acme/unserved", "1.0.0", { "site/index.html": "never asked for" });
    await address(h, "unserved", files("@acme/unserved"));
    await address(h, "unserved-wrong", { files: { of: "@acme/unserved", folder: "nowhere" } });
    expect(await said("said.localhost/unserved", "alice")).toMatchObject({ serves: "files", version: "1.0.0" });
    // What is not unpacked is not unpacked to say it: a wrong folder of it is not known yet.
    expect(await said("said.localhost/unserved-wrong", "alice")).toEqual({ address: { id: expect.any(String) }, serves: "files", open: { guest: true }, version: "1.0.0" });
    expect(atom.unpacked.has(unserved)).toBe(false);
    expect(atom.unpacked.bytes()).toBe(before);
  });

  test("GW12 an archive is unpacked once, into one file beside the archives, and goes with its archive", async () => {
    const digest = await published("@acme/once", "1.0.0", { "site/index.html": "once", "site/a.txt": "a" });
    await host("once.localhost", files("@acme/once"));
    // Made once though many ask at once: what is kept of it is what it unpacks to, once.
    const before = atom.unpacked.bytes();
    const size = (await openUnpacked(atom.archives.files, null, { all: 1e9, one: 1e9, free: 0, keepMs: 0, atOnce: 1, now: () => 0 }).of(digest, "@acme")).size;
    expect(atom.unpacked.has(digest)).toBe(false);
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => ask("once.localhost", i % 2 === 0 ? "/" : "/a.txt")));
    expect(many.map(one => one.text)).toEqual(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? "once" : "a")));
    expect(atom.unpacked.has(digest)).toBe(true);
    expect((await ask("once.localhost", "/")).text).toBe("once");
    expect(atom.unpacked.bytes() - before).toBe(size);
    // Withdrawn, the version's files are its no more: nothing is answered of them, though the archive may wait an hour yet for the one who sent it (G17).
    expect((await ask(null, `${R}/@acme/once/1.0.0/withdrawn`, { method: "PUT", as: "root", body: { withdrawn: true } })).status).toBe(200);
    expect((await ask("once.localhost", "/")).status).toBe(404);
    expect((await ask("once.localhost", "/a.txt")).status).toBe(404);
    // What was unpacked goes with its archive, when that goes.
    const bytes = atom.unpacked.bytes();
    atom.archives.files.remove(digest);
    expect(atom.unpacked.has(digest)).toBe(false);
    expect(atom.unpacked.bytes()).toBeLessThan(bytes);
  });

  test("GW12 on disk: one file for an archive, no name of it a name on disk, made again when it is missing, read again when it is there", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-gateway-"));
    const settings = (more: Record<string, string> = {}) => testSettings({ AVIOOS_STORE: join(folder, "atom.db"), AVIOOS_KEY_FILE: join(folder, "atom.key"), AVIOOS_PORT: "0", ...more });
    let disk = await start(settings(), log, { askedBy: tested(() => disk.kernel), askedOnHost: tested(() => disk.kernel), builtinApps: [] });
    const unpacked = join(folder, "atom.db.files", "unpacked");
    try {
      const k = disk.kernel;
      users.diskRoot = (await k.byUrn("user/root"))!.id;
      const digest = await published("@disk/site", "1.0.0", { "site/index.html": "on disk", "site/Odd Dir/évil name.txt": "a name no disk is given" }, "diskRoot", disk);
      const other = await published("@disk/other", "1.0.0", { "site/index.html": "another" }, "diskRoot", disk);
      const diskGateway = (await k.byUrn("gateway"))!;
      for (const [name, of] of [["disk.localhost", "@disk/site"], ["other.localhost", "@disk/other"]] as const) await made(diskGateway, { name, type: "gateway.host", serves: files(of) }, users.diskRoot, k);
      // Nothing is unpacked, and no folder made for it, until a file is asked for.
      expect(existsSync(unpacked)).toBe(false);
      expect((await ask("disk.localhost", "/", { on: disk })).text).toBe("on disk");
      expect((await ask("disk.localhost", "/Odd%20Dir/%C3%A9vil%20name.txt", { on: disk })).text).toBe("a name no disk is given");
      // One file, named by its archive's digest and the sum of its own bytes, and by nothing the archive holds, in a folder of its owner alone.
      const named = (of: string) => expect.stringMatching(new RegExp(`^${of}\\.[0-9a-f]{64}\\.tar$`));
      expect(readdirSync(unpacked)).toEqual([named(digest)]);
      const one = join(unpacked, readdirSync(unpacked)[0]!);
      expect(new Bun.CryptoHasher("sha256").update(readFileSync(one)).digest("hex")).toBe(one.split(".").at(-2)!);
      expect(statSync(unpacked).mode & 0o777).toBe(0o700);
      expect(statSync(one).mode & 0o777).toBe(0o600);
      expect(statSync(one).size % 512).toBe(0);
      expect(readdirSync(join(folder, "atom.db.files")).sort()).toEqual([digest, other, "unpacked"].sort());
      // Missing, or not as long as it was made: made again before a file is answered from it.
      unlinkSync(one);
      expect((await ask("disk.localhost", "/", { on: disk })).text).toBe("on disk");
      expect(existsSync(one)).toBe(true);
      const whole = statSync(one).size;
      writeFileSync(one, "short");
      expect((await ask("disk.localhost", "/", { on: disk })).text).toBe("on disk");
      expect(statSync(one).size).toBe(whole);
      expect((await ask("other.localhost", "/", { on: disk })).text).toBe("another");
      expect(readdirSync(unpacked).length).toBe(2);
      expect(readdirSync(unpacked)).toEqual(expect.arrayContaining([named(digest), named(other)]));
      // The whole of a file is a 200 that says nothing of where it lies in that one file.
      const all = await ask("disk.localhost", "/index.html", { on: disk });
      expect({ status: all.status, text: all.text, said: all.headers.get("content-range"), length: all.headers.get("content-length"), disposition: all.headers.get("content-disposition") }).toEqual({ status: 200, text: "on disk", said: null, length: "7", disposition: null });
      const none = await ask("disk.localhost", "/index.html", { on: disk, method: "HEAD" });
      expect({ status: none.status, said: none.headers.get("content-range"), length: none.headers.get("content-length") }).toEqual({ status: 200, said: null, length: "7" });
      // A part of a file, from its place in that one file.
      const part = await ask("disk.localhost", "/index.html", { on: disk, headers: { range: "bytes=3-6" } });
      expect({ status: part.status, text: part.text, said: part.headers.get("content-range") }).toEqual({ status: 206, text: "disk", said: "bytes 3-6/7" });
      // It goes with its archive.
      disk.archives.files.remove(other);
      expect(readdirSync(unpacked)).toEqual([named(digest)]);
      expect(readdirSync(join(folder, "atom.db.files")).sort()).toEqual([digest, "unpacked"].sort());

      // When Atom starts: one whose archive is gone is removed, and what a making left behind long ago; anything else is left.
      const gone = `sha256-${"0".repeat(64)}.${"0".repeat(64)}.tar`;
      for (const name of [gone, "making-long-ago", "making-just-now", "a-stranger"]) writeFileSync(join(unpacked, name), "x");
      const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(join(unpacked, "making-long-ago"), longAgo, longAgo);
      const before = statSync(one);
      await disk.stop();
      disk = await start(settings(), log, { askedBy: tested(() => disk.kernel), askedOnHost: tested(() => disk.kernel) });
      expect(readdirSync(unpacked).sort()).toEqual(["a-stranger", "making-just-now", one.split("/").at(-1)!]);
      // One that is there is read again where it lies: nothing is unpacked for it, and it is the file it was.
      expect(disk.unpacked.has(digest)).toBe(false);
      expect((await ask("disk.localhost", "/", { on: disk })).text).toBe("on disk");
      expect(disk.unpacked.has(digest)).toBe(true);
      expect({ ino: statSync(one).ino, mtime: statSync(one).mtimeMs }).toEqual({ ino: before.ino, mtime: before.mtimeMs });
      // If an unpacked file vanishes on disk while the server is live, intact() detects it and re-unpacks cleanly (never returning a bare 404).
      rmSync(one);
      expect(existsSync(one)).toBe(false);
      expect(await ask("disk.localhost", "/", { on: disk })).toMatchObject({ status: 200, text: "on disk" });
      expect(existsSync(one)).toBe(true);
      // One whose bytes are not the bytes its name says is not taken, though it reads as a tar (zeros do) and is as long: it is made again.
      for (const lost of [new Uint8Array(whole), new Uint8Array(whole - 512), readFileSync(one).fill(0x58, 600, 601)]) {
        await disk.stop();
        writeFileSync(one, lost);
        disk = await start(settings(), log, { askedBy: tested(() => disk.kernel), askedOnHost: tested(() => disk.kernel) });
        expect((await ask("disk.localhost", "/Odd%20Dir/%C3%A9vil%20name.txt", { on: disk })).text).toBe("a name no disk is given");
        expect((await ask("disk.localhost", "/", { on: disk })).text).toBe("on disk");
        expect(new Bun.CryptoHasher("sha256").update(readFileSync(one)).digest("hex")).toBe(one.split(".").at(-2)!);
      }

      // Without the room the start settings ask of the disk, none is made: 507, an answer and not a fault; one that is there is still read.
      await disk.stop();
      const lines: string[] = [];
      disk = await start(settings({ AVIOOS_FILES_FREE: "1048576" }), { info: () => {}, error: line => void lines.push(line) }, { askedBy: tested(() => disk.kernel), askedOnHost: tested(() => disk.kernel) });
      expect((await ask("disk.localhost", "/", { on: disk })).text).toBe("on disk");
      disk.unpacked.drop(digest);
      expect(existsSync(one)).toBe(false);
      const full = await ask("disk.localhost", "/", { on: disk });
      expect({ status: full.status, body: full.body, logged: lines }).toEqual({ status: 507, body: { error: "files.no_space" }, logged: [] });
      expect(existsSync(one)).toBe(false);
      // What stands in the folder's place and is no folder of its own is not followed: Atom does not start, and what it points at is left.
      await disk.stop();
      const refusal = async () => {
        try {
          disk = await start(settings(), log);
          return "started";
        } catch (error) {
          return (error as { code?: string }).code ?? "";
        }
      };
      rmSync(unpacked, { recursive: true });
      writeFileSync(unpacked, "not a folder");
      expect(await refusal()).toBe("settings.invalid");
      rmSync(unpacked);
      const elsewhere = join(folder, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, gone), "another's");
      symlinkSync(elsewhere, unpacked);
      expect(await refusal()).toBe("settings.invalid");
      expect(readdirSync(elsewhere)).toEqual([gone]);
    } finally {
      await disk.stop().catch(() => {});
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("GW12 one is made under another name and given its own when it is whole; two Atoms on one store read each other's", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-unpacked-"));
    try {
      const archives = openFiles(folder);
      const put = (content: Uint8Array): string => {
        const sent = archive([{ path: "a.bin", content }]);
        const incoming = archives.begin();
        incoming.write(sent.bytes);
        incoming.finish();
        archives.keep(incoming, sent.digest);
        return sent.digest;
      };
      // Bytes that do not pack: the unpacking takes more than one turn.
      const large = put(crypto.getRandomValues(new Uint8Array(65_536)).reduce((all, _, i, part) => (all.set(part, (i % 64) * 65_536), all), new Uint8Array(64 * 65_536)).fill(7, 0, 1));
      const limits: Limits = { all: 1e9, one: 1e9, free: 0, keepMs: 600_000, atOnce: 2, now: () => Date.now() };
      const first = openUnpacked(archives, folder, limits);
      const unpacked = join(folder, "unpacked");
      const making = first.of(large, "@acme");
      const seen = new Set<string>();
      const watching = setInterval(() => {
        if (existsSync(unpacked)) for (const name of readdirSync(unpacked)) seen.add(name.startsWith("making-") ? "making-" : name);
      }, 0);
      const opened = await making;
      clearInterval(watching);
      // While it was made it had a name of its own; whole, it has its digest's, and nothing else is left.
      expect(seen.has("making-")).toBe(true);
      expect(readdirSync(unpacked)).toEqual([expect.stringMatching(new RegExp(`^${large}\\.[0-9a-f]{64}\\.tar$`))]);
      const its = join(unpacked, readdirSync(unpacked)[0]!);
      expect(statSync(its).size).toBe(opened.size);

      // One whose archive goes while it is made goes too, and nothing of it is left.
      const leaving = put(crypto.getRandomValues(new Uint8Array(65_536)).reduce((all, _, i, part) => (all.set(part, (i % 64) * 65_536), all), new Uint8Array(64 * 65_536)).fill(9, 0, 1));
      const left = first.of(leaving, "@acme");
      setTimeout(() => archives.remove(leaving), 0);
      expect(await left.then(() => "unpacked", error => error.code)).toBe("address.unknown");
      expect({ has: first.has(leaving), names: readdirSync(unpacked) }).toEqual({ has: false, names: [its.split("/").at(-1)!] });
      // What stands under an archive's digest and is not what its name says is removed, and the archive unpacked.
      const planted = join(unpacked, `${large}.${"f".repeat(64)}.tar`);
      first.drop(large);
      writeFileSync(planted, new Uint8Array(1024));
      expect((await first.of(large, "@acme")).files.get("a.bin")!.size).toBe(64 * 65_536);
      expect({ planted: existsSync(planted), its: existsSync(its) }).toEqual({ planted: false, its: true });

      // Another Atom that starts on the same store leaves what the first one has, and a making on its way.
      writeFileSync(join(unpacked, "making-on-its-way"), "x");
      let reads = 0;
      const body = archives.body;
      archives.body = digest => (reads++, body(digest));
      const second = openUnpacked(archives, folder, limits);
      expect(readdirSync(unpacked).sort()).toEqual(["making-on-its-way", its.split("/").at(-1)!]);
      // It reads what is there, and unpacks nothing for it.
      const theirs = await second.of(large, "@acme");
      expect({ reads, size: theirs.size, place: theirs.files.get("a.bin") }).toEqual({ reads: 0, size: opened.size, place: opened.files.get("a.bin") });
      expect(second.bytes()).toBe(opened.size);
      // When one of them removes it, the other makes it again when it is next asked for.
      second.drop(large);
      expect(existsSync(its)).toBe(false);
      expect((await first.of(large, "@acme")).size).toBe(opened.size);
      expect({ reads, there: existsSync(its) }).toEqual({ reads: 1, there: true });
      archives.body = body;
      // When an Atom starts, of what is there the ones made longest ago past the limit go: what earlier runs unpacked does not gather.
      const older = put(new Uint8Array(4096).fill(3));
      await first.of(older, "@acme");
      const olderName = readdirSync(unpacked).find(name => name.startsWith(older))!;
      const ago = new Date(Date.now() - 60_000);
      utimesSync(join(unpacked, olderName), ago, ago);
      // What comes to the limit exactly is kept: 5,632 bytes is what the older one unpacks to.
      openUnpacked(archives, folder, { ...limits, all: opened.size + 5632 });
      expect(readdirSync(unpacked).sort()).toEqual(["making-on-its-way", olderName, its.split("/").at(-1)!].sort());
      openUnpacked(archives, folder, { ...limits, all: opened.size + 100 });
      expect(readdirSync(unpacked).sort()).toEqual(["making-on-its-way", its.split("/").at(-1)!].sort());
      // It goes with its archive, also where an Atom has not read it: a third, which knows nothing of it, lets it go.
      expect(existsSync(its)).toBe(true);
      const third = openUnpacked(archives, folder, limits);
      expect(third.has(large)).toBe(false);
      third.drop(large);
      expect(existsSync(its)).toBe(false);
      expect(readdirSync(unpacked)).toEqual(["making-on-its-way"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("GW12 all that is unpacked is held to a limit, and no more is unpacked than can be kept", async () => {
    // The settings: at most 1,048,576 MiB, and never less than four times what one archive may unpack to, so that a quarter of it holds any one archive.
    expect(testSettings({ AVIOOS_STORE: ":memory:" }).gatewayUnpackedLimit).toBe(1024 * 1024 * 1024);
    expect(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_GATEWAY_UNPACKED_LIMIT: "2048" }).gatewayUnpackedLimit).toBe(2048 * 1024 * 1024);
    expect(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_FILES_UNPACKED_LIMIT: "256" }).gatewayUnpackedLimit).toBe(1024 * 1024 * 1024);
    expect(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_FILES_UNPACKED_LIMIT: "4096" }).gatewayUnpackedLimit).toBe(4 * 4096 * 1024 * 1024);
    const invalid = (env: Record<string, string>) => {
      try {
        testSettings({ AVIOOS_STORE: ":memory:", ...env });
        return "started";
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    const wrong: Record<string, string>[] = [{ AVIOOS_GATEWAY_UNPACKED_LIMIT: "0" }, { AVIOOS_GATEWAY_UNPACKED_LIMIT: "1048577" }, { AVIOOS_GATEWAY_UNPACKED_LIMIT: "x" }, { AVIOOS_GATEWAY_UNPACKED_LIMIT: "511" }, { AVIOOS_GATEWAY_UNPACKED_LIMIT: "64", AVIOOS_FILES_UNPACKED_LIMIT: "64" }, { AVIOOS_GATEWAY_UNPACKED_LIMIT: "255", AVIOOS_FILES_UNPACKED_LIMIT: "64" }];
    for (const env of wrong) expect({ env, is: invalid(env) }).toEqual({ env, is: "settings.invalid" });
    expect(invalid({ AVIOOS_GATEWAY_UNPACKED_LIMIT: "256", AVIOOS_FILES_UNPACKED_LIMIT: "64" })).toBe("started");
    expect(invalid({ AVIOOS_GATEWAY_UNPACKED_LIMIT: "512" })).toBe("started");

    // The keeping itself, with a clock of the test's: archives of one file of 10 KiB each (each unpacks to 11,776 bytes: a header, the file, the end), and room for four.
    const archives = openFiles(null);
    const put = (label: string): string => {
      const sent = archive([{ path: "a.bin", content: new Uint8Array(10_240).fill(label.charCodeAt(0)) }]);
      const incoming = archives.begin();
      incoming.write(sent.bytes);
      incoming.finish();
      archives.keep(incoming, sent.digest);
      return sent.digest;
    };
    const [a, b, c, d, e, f, g, h] = ["a", "b", "c", "d", "e", "f", "g", "h"].map(put) as [string, string, string, string, string, string, string, string];
    const size = 11_776;
    let now = 1_000_000;
    // Of the limit, a quarter is one scope's to keep from going: here, one archive.
    expect(SHARES).toBe(4);
    const limits: Limits = { all: 4 * size + 100, one: 1024 * 1024, free: 0, keepMs: 600_000, atOnce: 2, now: () => now };
    const kept = openUnpacked(archives, null, limits);
    const failed = async (digest: string, owner: string) => {
      try {
        await kept.of(digest, owner);
        return "unpacked";
      } catch (error) {
        return `${(error as { code?: string }).code} ${(error as { about?: string }).about ?? ""}`.trim();
      }
    };
    const has = () => [a, b, c, d, e, f, g].map((digest, i) => (kept.has(digest) ? "abcdefg"[i] : "")).join("");
    let reads = 0;
    const body = archives.body;
    archives.body = digest => (reads++, body(digest));

    // One scope unpacks four, a second apart: all that the limit holds.
    expect((await kept.of(a, "@one")).size).toBe(size);
    expect((await kept.of(a, "@one")).files.get("a.bin")).toEqual({ at: 512, size: 10_240 });
    for (const digest of [b, c, d]) {
      now += 1000;
      await kept.of(digest, "@one");
    }
    expect({ has: has(), bytes: kept.bytes(), reads }).toEqual({ has: "abcd", bytes: 4 * size, reads: 4 });
    // Another scope's is unpacked all the same: of what one scope made within ten minutes only a quarter of the limit, its newest, is kept from going;
    // of the rest the one read longest ago goes first.
    now += 1000;
    expect(await failed(e, "@two")).toBe("unpacked");
    expect(has()).toBe("bcde");
    // Reading one is what keeps it from going first.
    now += 1000;
    await kept.of(b, "@one");
    now += 1000;
    expect(await failed(f, "@three")).toBe("unpacked");
    expect(has()).toBe("bdef");
    now += 1000;
    expect(await failed(g, "@four")).toBe("unpacked");
    expect(has()).toBe("defg");
    // Now each of four scopes has its quarter, made within ten minutes: a fifth scope's does not fit. It is unpacked once, to learn that, and nothing of it is kept.
    reads = 0;
    now += 1000;
    expect(await failed(h, "@five")).toBe("files.busy 595");
    expect({ reads, has: has(), bytes: kept.bytes() }).toEqual({ reads: 1, has: "defg", bytes: 4 * size });
    // Asked again, it is not unpacked to learn it again, whoever asks; and the wait is until the one made longest ago that is kept may go.
    expect(SIZES_AT_MOST).toBe(10_000);
    now += 97_000;
    expect(await failed(h, "@five")).toBe("files.busy 498");
    expect(await failed(h, "@one")).toBe("files.busy 498");
    expect(reads).toBe(1);
    // What is there is still answered.
    expect((await kept.of(d, "@one")).size).toBe(size);
    now += 497_000;
    expect(await failed(h, "@five")).toBe("files.busy 1");
    // Ten minutes after `d` was made it may go, and it does, though it was read since: counted from when it was made, not from when it was read.
    now += 1000;
    expect(await failed(h, "@five")).toBe("unpacked");
    expect({ has: has(), h: kept.has(h), reads }).toEqual({ has: "efg", h: true, reads: 2 });
    // It goes with its archive: dropped, it is no more counted.
    kept.drop(h);
    expect({ has: has(), h: kept.has(h), bytes: kept.bytes() }).toEqual({ has: "efg", h: false, bytes: 3 * size });
    kept.drop(h);
    expect(kept.bytes()).toBe(3 * size);
    // What one scope has past its quarter is not kept, however lately it was made: asking for its own in turn puts out its own, and nobody else's.
    now += 700_000;
    for (const digest of [a, b, c, d]) {
      now += 1000;
      expect(await failed(digest, "@one")).toBe("unpacked");
    }
    now += 1000;
    expect(await failed(e, "@two")).toBe("unpacked");
    for (const digest of [a, b, c, d, a, b]) {
      now += 1000;
      expect(await failed(digest, "@one")).toBe("unpacked");
      expect(kept.has(e)).toBe(true);
    }
    archives.body = body;

    // A quarter of the limit, and no more, is one scope's to keep: with room for six, three scopes that made two each keep one each, and a fourth scope's is unpacked.
    const six = openUnpacked(archives, null, { ...limits, all: 6 * size + 100 });
    for (const [digest, owner] of [[a, "@one"], [b, "@one"], [c, "@two"], [d, "@two"], [e, "@three"], [f, "@three"]] as const) {
      now += 1000;
      await six.of(digest, owner);
    }
    now += 1000;
    expect(await six.of(g, "@four").then(() => "unpacked", error => `${error.code} ${error.about}`)).toBe("unpacked");
    expect([a, b, c, d, e, f, g].map(digest => six.has(digest))).toEqual([false, true, true, true, true, true, true]);
    // The wait is until the one made longest ago that is kept from going may go: what is not kept may go now, and is not waited for.
    const big = (() => {
      const sent = archive([{ path: "big.bin", content: new Uint8Array(20_480) }]);
      const incoming = archives.begin();
      incoming.write(sent.bytes);
      incoming.finish();
      archives.keep(incoming, sent.digest);
      return sent.digest;
    })();
    const four = openUnpacked(archives, null, limits);
    const madeAt: Record<string, number> = {};
    for (const [digest, owner] of [[a, "@one"], [b, "@one"], [c, "@two"], [d, "@three"]] as const) {
      now += 1000;
      madeAt[digest] = now;
      await four.of(digest, owner);
    }
    // The big one does not fit: unpacked once to learn it, and what may go went for it in vain.
    now += 1000;
    expect(await four.of(big, "@four").then(() => "unpacked", error => error.code)).toBe("files.busy");
    expect([a, b, c, d].map(digest => four.has(digest))).toEqual([false, true, true, true]);
    // `@one` makes its older one again: that is its newest now, and the one it made before is kept no more, though it is the oldest there.
    now += 1000;
    await four.of(a, "@one");
    now += 1000;
    const waited = await four.of(big, "@four").then(() => "unpacked", error => `${error.code} ${error.about}`);
    expect(waited).toBe(`files.busy ${(madeAt[c]! + limits.keepMs - now) / 1000}`);
    expect(madeAt[b]!).toBeLessThan(madeAt[c]!);

    // A scope's newest are kept, up to the first that would pass its quarter, and nothing it made before that: an older one that would still fit is not kept.
    const i = put("i");
    const quarter = openUnpacked(archives, null, { ...limits, all: 120_000 });
    // `@one`: a small one, then the big one, then a small one: the newest is kept (11,776 of 30,000), the big one would pass (33,792), and so the oldest is not kept either.
    for (const [digest, owner] of [[a, "@one"], [big, "@one"], [b, "@one"], [c, "@two"], [d, "@two"], [e, "@two"], [f, "@three"], [g, "@three"], [h, "@three"]] as const) {
      now += 1000;
      await quarter.of(digest, owner);
    }
    expect(quarter.bytes()).toBe(8 * size + 22_016);
    now += 1000;
    await quarter.of(big, "@one");
    now += 1000;
    // One more does not fit beside them: of what is not kept, the one read longest ago goes, which is `@one`'s oldest; the big one, read since, stays.
    await quarter.of(i, "@four");
    expect({ oldest: quarter.has(a), big: quarter.has(big), newest: quarter.has(b), bytes: quarter.bytes() }).toEqual({ oldest: false, big: true, newest: true, bytes: 8 * size + 22_016 });

    // At most two archives are being unpacked at once; a third is told to ask again in a second, and the same one is made once.
    const slow = openUnpacked(archives, null, { ...limits, all: 1024 * 1024 });
    const both = [slow.of(a, "@one"), slow.of(b, "@one"), slow.of(a, "@one")];
    expect(await slow.of(c, "@one").then(() => "unpacked", error => `${error.code} ${error.about}`)).toBe("files.busy 1");
    const opened = await Promise.all(both);
    expect(opened[0]).toBe(opened[2]!);
    expect((await slow.of(c, "@one")).size).toBe(size);
    // An archive that went before it was made gives nothing.
    const going = slow.of(d, "@one");
    archives.remove(d);
    expect(await going.then(() => "unpacked", error => error.code)).toBe("address.unknown");
    expect(slow.has(d)).toBe(false);
    // One archive unpacks to no more than G18 allows; one that cannot be read now is a fault of Atom's own.
    const tight = openUnpacked(archives, null, { ...limits, one: 11_000 });
    expect(await tight.of(a, "@one").then(() => "unpacked", error => (error instanceof Error ? error.message : String(error)))).toBe(`the archive ${a} could not be unpacked`);
    // A disk that fills while one is made is an answer, as it is of an upload, and nothing of it is left.
    let dropped = 0;
    const full = openUnpacked(archives, { found: () => null, remove() {}, begin: () => ({ write: () => { throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }); }, done: () => { throw new Error("never whole"); }, drop: () => void dropped++ }) }, limits);
    expect(await full.of(a, "@one").then(() => "unpacked", error => error.code)).toBe("files.no_space");
    expect({ dropped, has: full.has(a), bytes: full.bytes() }).toEqual({ dropped: 1, has: false, bytes: 0 });

    // Over HTTP: no more can be unpacked now is 429, with how long to wait, and not a fault that is logged.
    const lines: string[] = [];
    const small = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FILES_UNPACKED_LIMIT: "1", AVIOOS_GATEWAY_UNPACKED_LIMIT: "4" }), { info: () => {}, error: line => void lines.push(line) }, { askedBy: tested(() => small.kernel), askedOnHost: tested(() => small.kernel) });
    try {
      users.smallRoot = (await small.kernel.byUrn("user/root"))!.id;
      // Five scopes, each with an archive that unpacks to a little less than a quarter of the limit.
      const names = ["one", "two", "three", "four", "five"];
      const smallGateway = (await small.kernel.byUrn("gateway"))!;
      for (const name of names) {
        await published(`@${name}/site`, "1.0.0", { "site/index.html": name, "site/fill.bin": new Uint8Array(990_000) }, "smallRoot", small);
        await made(smallGateway, { name: `${name}.localhost`, type: "gateway.host", serves: files(`@${name}/site`) }, users.smallRoot, small.kernel);
      }
      for (const name of names.slice(0, 4)) expect((await ask(`${name}.localhost`, "/", { on: small })).text).toBe(name);
      const busy = await ask("five.localhost", "/", { on: small });
      const busyRetry = Number(busy.headers.get("retry-after"));
      expect({ status: busy.status, body: busy.body, wait: busyRetry > 590, cache: busy.headers.get("cache-control") }).toEqual({ status: 429, body: { error: "files.busy", wait: busyRetry }, wait: true, cache: "no-store" });
      // A path that names no file of it is answered the same: whether it does is known from what is unpacked (GW15).
      expect((await ask("five.localhost", "/nothing", { on: small })).status).toBe(429);
      expect((await ask("one.localhost", "/", { on: small })).text).toBe("one");
      expect(lines).toEqual([]);
    } finally {
      await small.stop();
    }
  });
});
