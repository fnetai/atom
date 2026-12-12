// G16 to G21 (the-registry.md): the files of a version: an archive sent before it, named by
// its digest, read as it comes, kept beside the store, and read back as it was sent. What an
// archive may hold is asked of the reader itself in tar.test.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Atom, Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { archive, named, pax, tar, type TarEntry } from "./registry/files/testing";
import { WAITING_AT_MOST, WAITING_MS } from "./registry/files/waiting";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";

const lines: string[] = [];
const log: Log = { info: () => {}, error: line => void lines.push(line) };
const R = "/api/v1/registry";

let atom: Started;
let kernel: Kernel;
let registry: Atom;
let guestId: Id;
const users: Record<string, Id> = {};
const roles: Record<string, Id> = {};
/** The time the archives go by, which a test moves. */
let clock = 0;

type Answer = { status: number; body: any; headers: Headers };

const askedBy = (req: Request) => {
  const as = req.headers.get("x-test-as");
  return as === null ? ({ user: guestId, how: "guest" } as const) : ({ user: as, how: "token" } as const);
};

async function ask(method: string, path: string, as?: string, body?: unknown, headers: Record<string, string> = {}, on: Started = atom): Promise<Answer> {
  const sent: Record<string, string> = { host: `localhost:${on.port}`, ...headers };
  if (as !== undefined) sent["x-test-as"] = users[as]!;
  const raw = body instanceof Uint8Array || body instanceof ReadableStream;
  if (body !== undefined && !raw) sent["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${on.port}${path}`, { method, headers: sent, body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const type = answer.headers.get("content-type") ?? "";
  const text = type.startsWith("application/json") ? await answer.text() : "";
  return { status: answer.status, body: text === "" ? new Uint8Array(await answer.arrayBuffer()) : JSON.parse(text), headers: answer.headers };
}

/** The head of a request and nothing of its body, as it is written, and what is answered while the body is still owed. */
function head(lines: string[], on: Started = atom): Promise<string> {
  return new Promise(resolve => {
    let said = "";
    const socket = connect(on.port, "127.0.0.1", () => socket.write(`${lines.join("\r\n")}\r\nHost: localhost:${on.port}\r\n\r\n`));
    const done = () => {
      socket.destroy();
      resolve(said);
    };
    socket.on("data", data => {
      said += data;
      if (said.includes("}")) done();
    });
    socket.on("error", done);
    socket.on("close", done);
    setTimeout(done, 3000);
  });
}

/** An archive sent for a name. */
const send = (name: string, sent: { bytes: Uint8Array; digest: string }, as?: string, on: Started = atom) => ask("PUT", `${R}/${name}/files/${sent.digest}`, as, sent.bytes, {}, on);
const publish = (name: string, version: string, as: string | undefined, body: unknown, on: Started = atom) => ask("PUT", `${R}/${name}/${version}`, as, body, {}, on);
const fetched = (name: string, version: string, as?: string, headers?: Record<string, string>, on: Started = atom) => ask("GET", `${R}/${name}/${version}/files/build`, as, undefined, headers, on);

/** A package as `npm pack` lays it out. */
const pack = (text: string, more: TarEntry[] = []) => archive([{ path: "package/package.json", content: `{"name":"${text}"}` }, { path: "package/dist/index.js", content: `export default ${JSON.stringify(text)};` }, ...more]);

function grant(on: Atom | Id, to: Id, role: string, kind: "user" | "group" = "user"): void {
  const id = typeof on === "string" ? on : on.id;
  const lists = kernel.byUrn("rbac")!;
  const list = kernel.child(lists.id, id) ?? kernel.create({ parent_id: lists.id, doc: { name: id, type: "atom.rbac" } });
  if (kernel.child(list.id, kernel.byUrn("group/administrators")!.id) === null) kernel.create({ parent_id: list.id, doc: { name: kernel.byUrn("group/administrators")!.id, type: "atom.rbac.group", role_id: roles.owner! } });
  kernel.create({ parent_id: list.id, doc: { name: to, type: `atom.rbac.${kind}`, role_id: roles[role]! } });
}

const waitingOf = (user: string): { digest: string; for: string; until: number }[] => (kernel.child(kernel.byUrn("uploads")!.id, users[user]!)?.doc.waiting ?? []) as never;
const archiveOf = (digest: string) => kernel.child(kernel.byUrn("archives")!.id, digest);

beforeAll(async () => {
  atom = await start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0" }), log, { askedBy });
  kernel = atom.kernel;
  clock = Date.now();
  atom.archives.now = () => clock;
  guestId = kernel.byUrn("user/guest")!.id;
  users.root = kernel.byUrn("user/root")!.id;
  registry = kernel.byUrn("registry")!;
  for (const name of ["alice", "bob", "carol", "dave"]) users[name] = kernel.create({ parent_id: kernel.byUrn("users")!.id, doc: { name: `${name}@atom.test`, type: "atom.user" } }).id;
  roles.owner = kernel.byUrn("role/owner")!.id;
  roles.publisher = kernel.byUrn("role/publisher")!.id;
  const reader = kernel.create({ parent_id: kernel.byUrn("roles")!.id, doc: { name: "files-test-reader", type: "atom.role" } });
  kernel.create({ parent_id: reader.id, doc: { name: kernel.byUrn("permission/atom.get")!.id, type: "atom.role.permission" } });
  roles.reader = reader.id;
  grant(registry, users.alice!, "publisher");
  grant(registry, users.carol!, "publisher");
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the files of a version", () => {
  test("G16 an archive is sent before its version, named by its digest, and kept only when it is what it was sent as", async () => {
    const sent = pack("g16");
    // Sent for a name that is not there yet, by who could publish it: 201, with what it holds.
    const first = await send("@g16/pkg", sent, "alice");
    expect({ status: first.status, body: first.body }).toEqual({ status: 201, body: { digest: sent.digest, size: sent.bytes.length, count: 2 } });
    expect(atom.archives.files.has(sent.digest)).toBe(true);
    expect(kernel.child(registry.id, "@g16")).toBeNull();
    // Sent again while it waits for that name and that user: 200, and its hour begins again.
    const until = waitingOf("alice")[0]!.until;
    clock += 1000;
    expect({ status: (await send("@g16/pkg", sent, "alice")).status, until: waitingOf("alice")[0]!.until }).toEqual({ status: 200, until: until + 1000 });
    expect(waitingOf("alice")).toHaveLength(1);
    // Of any Content-Type.
    expect((await ask("PUT", `${R}/@g16/pkg/files/${sent.digest}`, "alice", sent.bytes, { "content-type": "application/json" })).status).toBe(200);
    // Who may send one is who could publish that name, asked before the body is read: who sees nothing, who may not create, the guest.
    grant(registry, users.dave!, "reader");
    expect((await send("@g16/pkg", sent, "bob")).body).toEqual({ error: "atom.not_found" });
    expect((await send("@g16/pkg", sent, "dave")).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await send("@g16/pkg", sent)).body).toEqual({ error: "atom.not_found" });
    expect(waitingOf("bob")).toEqual([]);
    // A digest is sha256- and 64 hex digits, lower case; a name and a scope as G1 says.
    for (const digest of ["sha256-abc", `sha256-${"A".repeat(64)}`, `sha512-${"a".repeat(64)}`, "a".repeat(64), `sha256-${"a".repeat(65)}`]) {
      expect({ digest, body: (await ask("PUT", `${R}/@g16/pkg/files/${digest}`, "alice", sent.bytes)).body }).toEqual({ digest, body: { error: "input.invalid" } });
    }
    expect((await ask("PUT", `${R}/@G16/pkg/files/${sent.digest}`, "alice", sent.bytes)).body).toEqual({ error: "input.invalid" });
    // An archive that is not the digest it was sent under: nothing of it is kept.
    const other = pack("g16-other");
    expect((await ask("PUT", `${R}/@g16/pkg/files/${other.digest}`, "alice", sent.bytes)).body).toEqual({ error: "files.invalid" });
    expect(atom.archives.files.has(other.digest)).toBe(false);
    expect(waitingOf("alice")).toHaveLength(1);
    // What is not gzip, gzip that is cut off, gzip of what is no tar, gzip with something after it, and no body at all.
    const whole = sent.bytes;
    const not = [new TextEncoder().encode("not gzip at all"), whole.subarray(0, whole.length - 9), Bun.gzipSync(new TextEncoder().encode("gzip, of no tar")), Buffer.concat([whole, new TextEncoder().encode("after")]), new Uint8Array(0), tar([{ path: "plain.tar", content: "not gzipped" }])];
    for (const bytes of not) {
      const bad = named(bytes);
      expect({ length: bytes.length, body: (await send("@g16/pkg", bad, "alice")).body }).toEqual({ length: bytes.length, body: { error: "files.invalid" } });
      expect(atom.archives.files.has(bad.digest)).toBe(false);
    }
    // G18 is asked of it as it is sent: a link, a path out of the archive, two paths that are one.
    for (const entries of [[{ path: "link", kind: "2" }], [{ path: "x", kind: "x", content: pax({ path: "../up" }) }, { path: "f", content: "" }], [{ path: "a.txt" }, { path: "A.TXT" }]] as TarEntry[][]) {
      const bad = archive(entries);
      expect({ entries: entries.length, body: (await send("@g16/pkg", bad, "alice")).body }).toEqual({ entries: entries.length, body: { error: "files.invalid" } });
      expect(atom.archives.files.has(bad.digest)).toBe(false);
    }
    // A second gzip stream after the first is read as more of what unpacks: zeros are nothing, another tar is something after the end.
    const zeros = named(Buffer.concat([whole, Bun.gzipSync(new Uint8Array(2048))]));
    expect((await send("@g16/pkg", zeros, "alice")).status).toBe(201);
    const second = named(Buffer.concat([whole, Bun.gzipSync(tar([{ path: "hidden.sh", content: "second" }]) as Uint8Array<ArrayBuffer>)]));
    expect((await send("@g16/pkg", second, "alice")).body).toEqual({ error: "files.invalid" });
    // As npm packs a long path: a pax header with the path, a time, and the size of the entry.
    const long = `package/${"a".repeat(120)}/${"b".repeat(136)}.txt`;
    expect(Buffer.byteLength(long)).toBe(269);
    const npm = archive([{ path: "package/package.json", content: "{}" }, { path: "PaxHeader/long", kind: "x", content: pax({ path: long, mtime: "499162500", size: "5" }) }, { path: "package/aaa", content: "12345" }]);
    expect((await send("@g16/pkg", npm, "alice")).body).toEqual({ digest: npm.digest, size: npm.bytes.length, count: 2 });
    // The guest sends none, whatever it is granted (G8).
    expect((await ask("PUT", `${R}/@g16`, "alice")).status).toBe(201);
    grant(kernel.child(registry.id, "@g16")!, kernel.byUrn("group/unauthenticated")!.id, "owner", "group");
    expect((await send("@g16/pkg", sent)).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    // Who may is asked before the body is read: each of these is answered while the whole body is still owed.
    const owed = (as: string | undefined, length: number) => head([`PUT ${R}/@g16/pkg/files/${sent.digest} HTTP/1.1`, ...(as === undefined ? [] : [`x-test-as: ${users[as]}`]), `Content-Length: ${length}`]);
    expect(await owed("bob", 1000)).toContain('{"error":"atom.not_found"}');
    expect(await owed("dave", 1000)).toContain('"error":"permission.denied"');
    expect(await owed(undefined, 1000)).toContain('"error":"permission.denied"');
    // And so is an archive that says it is longer than one may be (G19), and one more while eight are on their way (G17).
    expect(await owed("alice", 11 * 1024 * 1024)).toContain('{"error":"files.too_large"}');
    atom.archives.uploading.set(users.alice!, WAITING_AT_MOST);
    expect(await owed("alice", 1000)).toContain('{"error":"files.busy"}');
    atom.archives.uploading.delete(users.alice!);
    expect(await owed("alice", 1000)).toBe("");
    // Nothing is left on its way, whatever was refused.
    await Bun.sleep(50);
    expect([...atom.archives.uploading.entries()]).toEqual([]);
  });

  test("G17 a digest names an archive the same user sent for the same name within the hour, and no other", async () => {
    const sent = pack("g17");
    expect((await send("@g17/pkg", sent, "alice")).status).toBe(201);
    // The version names it, and says what it holds (G12).
    const made = await publish("@g17/pkg", "1.0.0", "alice", { kind: "fnet.package", files: { build: sent.digest } });
    expect(made.status).toBe(201);
    expect(made.body.version.files).toEqual({ build: { digest: sent.digest, size: sent.bytes.length, count: 2 } });
    const entry = kernel.child(kernel.child(registry.id, "@g17")!.id, "pkg")!;
    expect(kernel.child(entry.id, "1.0.0")!.doc.files).toEqual(made.body.version.files);
    // Named by more than one version of that name within its hour.
    expect((await publish("@g17/pkg", "1.0.1", "alice", { files: { build: sent.digest } })).status).toBe(201);
    // Not for another name, and not by another user, though Atom keeps the bytes and a version holds them.
    grant(kernel.child(registry.id, "@g17")!, users.carol!, "owner");
    expect((await publish("@g17/other", "1.0.0", "alice", { kind: "fnet.package", files: { build: sent.digest } })).body).toEqual({ error: "files.unknown" });
    expect((await publish("@g17/pkg", "1.0.2", "carol", { files: { build: sent.digest } })).body).toEqual({ error: "files.unknown" });
    expect(kernel.child(entry.id, "1.0.2")).toBeNull();
    // A digest nobody sent.
    expect((await publish("@g17/pkg", "1.0.2", "alice", { files: { build: `sha256-${"0".repeat(64)}` } })).body).toEqual({ error: "files.unknown" });
    // Carol sends the same bytes for that name herself: then they are hers to name. Atom keeps them once.
    expect((await send("@g17/pkg", sent, "carol")).status).toBe(201);
    expect((await publish("@g17/pkg", "1.0.2", "carol", { files: { build: sent.digest } })).status).toBe(201);
    expect(archiveOf(sent.digest)!.doc).toMatchObject({ size: sent.bytes.length, count: 2, waiting: 2, held: 3 });
    // After the hour it waits no more: a new version does not name it; the same publish of one that holds it is still answered (G6).
    clock += WAITING_MS + 1;
    expect((await publish("@g17/pkg", "1.0.3", "alice", { files: { build: sent.digest } })).body).toEqual({ error: "files.unknown" });
    expect((await publish("@g17/pkg", "1.0.0", "alice", { kind: "fnet.package", files: { build: sent.digest } })).status).toBe(200);
    expect((await publish("@g17/pkg", "1.0.0", "alice", { files: {} })).body).toEqual({ error: "version.exists" });
    // Sent again, it waits again; what stopped waiting is forgotten then.
    expect((await send("@g17/pkg", sent, "alice")).status).toBe(201);
    expect(waitingOf("alice").map(one => one.for)).toEqual(["@g17/pkg"]);
    expect((await publish("@g17/pkg", "1.0.3", "alice", { files: { build: sent.digest } })).status).toBe(201);
  });

  test("G17 a user has at most eight archives waiting or on their way", async () => {
    const sent = Array.from({ length: WAITING_AT_MOST + 1 }, (_, i) => pack(`g17b-${i}`));
    for (const [i, one] of sent.entries()) {
      clock += 1000;
      expect((await send(`@g17b/p${i}`, one, "alice")).status).toBe(201);
    }
    // A ninth took the place of the one that waited longest, whose bytes went, as nothing else named them.
    const waiting = waitingOf("alice").filter(one => one.for.startsWith("@g17b/"));
    expect(waiting.map(one => one.for)).toEqual(Array.from({ length: WAITING_AT_MOST }, (_, i) => `@g17b/p${i + 1}`));
    expect(waitingOf("alice")).toHaveLength(WAITING_AT_MOST);
    expect(atom.archives.files.has(sent[0]!.digest)).toBe(false);
    expect(archiveOf(sent[0]!.digest)).toBeNull();
    expect((await publish("@g17b/p0", "1.0.0", "alice", { kind: "fnet.flow", files: { build: sent[0]!.digest } })).body).toEqual({ error: "files.unknown" });
    expect((await publish("@g17b/p1", "1.0.0", "alice", { kind: "fnet.flow", files: { build: sent[1]!.digest } })).status).toBe(201);
    // While eight are on their way, one more is refused, before it is read.
    atom.archives.uploading.set(users.alice!, WAITING_AT_MOST);
    expect(await send("@g17b/p0", sent[0]!, "alice").then(answer => ({ status: answer.status, body: answer.body }))).toEqual({ status: 429, body: { error: "files.busy" } });
    atom.archives.uploading.set(users.alice!, WAITING_AT_MOST - 1);
    expect((await send("@g17b/p0", sent[0]!, "alice")).status).toBe(201);
    expect(atom.archives.uploading.get(users.alice!)).toBe(WAITING_AT_MOST - 1);
    atom.archives.uploading.delete(users.alice!);
    // An upload that has not ended in time is closed: nothing of it is kept.
    atom.archives.uploadMs = 100;
    const slow = pack("g17b-slow");
    const stalled = new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(slow.bytes.subarray(0, 20)) });
    const late = await ask("PUT", `${R}/@g17b/slow/files/${slow.digest}`, "alice", stalled).catch(error => ({ status: 0, body: String(error) }));
    atom.archives.uploadMs = 600_000;
    expect([0, 400]).toContain(late.status);
    if (late.status === 400) expect(late.body).toEqual({ error: "files.invalid" });
    expect(atom.archives.files.has(slow.digest)).toBe(false);
    expect([...atom.archives.uploading.entries()]).toEqual([]);
  });

  test("G18, G19 an archive is at most as long, and unpacks to at most, as the start settings say; and holds ten thousand entries at most", async () => {
    const sent = pack("g19", [{ path: "package/big.bin", content: crypto.getRandomValues(new Uint8Array(3000)) }]);
    const limits = { limit: atom.archives.limit, unpacked: atom.archives.unpackedLimit };
    try {
      // 10 MiB and 128 MiB unless said.
      expect(limits).toEqual({ limit: 10 * 1024 * 1024, unpacked: 128 * 1024 * 1024 });
      atom.archives.limit = sent.bytes.length - 1;
      // Longer than an archive may be: refused when its length is said, before it is read, and when it is not, as soon as it is known.
      const told = await send("@g19/pkg", sent, "alice");
      expect({ status: told.status, body: told.body }).toEqual({ status: 413, body: { error: "files.too_large" } });
      const pieces = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < sent.bytes.length; at += 500) controller.enqueue(sent.bytes.subarray(at, at + 500));
          controller.close();
        },
      });
      expect((await ask("PUT", `${R}/@g19/pkg/files/${sent.digest}`, "alice", pieces)).body).toEqual({ error: "files.too_large" });
      expect(atom.archives.files.has(sent.digest)).toBe(false);
      // As long as an archive may be, to the byte.
      atom.archives.limit = sent.bytes.length;
      expect((await send("@g19/pkg", sent, "alice")).status).toBe(201);
      // What it unpacks to: a small archive of much is refused as it is read.
      const bomb = archive([{ path: "zeros.bin", content: new Uint8Array(5 * 1024 * 1024) }]);
      expect(bomb.bytes.length).toBeLessThan(20_000);
      atom.archives.limit = limits.limit;
      atom.archives.unpackedLimit = 1024 * 1024;
      const unpacked = await send("@g19/pkg", bomb, "alice");
      expect({ status: unpacked.status, body: unpacked.body }).toEqual({ status: 413, body: { error: "files.too_large" } });
      atom.archives.unpackedLimit = limits.unpacked;
      expect((await send("@g19/pkg", bomb, "alice")).status).toBe(201);
      // One entry more than ten thousand.
      const many = archive(Array.from({ length: 10_001 }, (_, i) => ({ path: `f${i}`, content: "" })));
      const refused = await send("@g19/pkg", many, "alice");
      expect({ status: refused.status, body: refused.body }).toEqual({ status: 400, body: { error: "files.too_many" } });
      expect(atom.archives.files.has(many.digest)).toBe(false);
    } finally {
      atom.archives.limit = limits.limit;
      atom.archives.unpackedLimit = limits.unpacked;
    }
    // G19: an answer given before the body was read to the end closes the connection.
    const refused = await send("@g19/pkg", pack("g19-closed"), "bob");
    expect({ status: refused.status, connection: refused.headers.get("connection") }).toEqual({ status: 404, connection: "close" });
  }, 60_000);

  test("G20 the files are read as the archive that was sent, and as nothing a browser shows", async () => {
    const sent = pack("g20");
    expect((await send("@g20/pkg", sent, "alice")).status).toBe(201);
    expect((await publish("@g20/pkg", "1.0.0", "alice", { kind: "fnet.package", files: { build: sent.digest } })).status).toBe(201);
    expect((await publish("@g20/pkg", "1.0.1", "alice", {})).status).toBe(201);
    const got = await fetched("@g20/pkg", "1.0.0", "alice");
    expect(got.status).toBe(200);
    // The bytes that were sent, to the byte.
    expect(Buffer.from(got.body).equals(Buffer.from(sent.bytes))).toBe(true);
    expect(Object.fromEntries(["content-type", "content-encoding", "content-disposition", "x-content-type-options", "content-security-policy", "cache-control", "etag"].map(name => [name, got.headers.get(name)]))).toEqual({
      "content-type": "application/gzip",
      "content-encoding": null,
      "content-disposition": 'attachment; filename="pkg-1.0.0-build.tgz"',
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-cache",
      etag: `"${sent.digest}"`,
    });
    // What one has already is not sent again, after it is asked who may: who may not is told nothing by having the digest.
    const same = await fetched("@g20/pkg", "1.0.0", "alice", { "if-none-match": `"${sent.digest}"` });
    expect({ status: same.status, length: same.body.length, type: same.headers.get("content-type"), etag: same.headers.get("etag"), cache: same.headers.get("cache-control") }).toEqual({ status: 304, length: 0, type: null, etag: `"${sent.digest}"`, cache: "private, no-cache" });
    expect((await fetched("@g20/pkg", "1.0.0", "alice", { "if-none-match": '"sha256-other"' })).status).toBe(200);
    for (const as of ["bob", undefined]) {
      expect((await fetched("@g20/pkg", "1.0.0", as)).body).toEqual({ error: "atom.not_found" });
      expect((await fetched("@g20/pkg", "1.0.0", as, { "if-none-match": `"${sent.digest}"` })).status).toBe(404);
    }
    // To who may get the entry: a reader, and the guest of a public package.
    grant(kernel.child(registry.id, "@g20")!, kernel.byUrn("group/unauthenticated")!.id, "reader", "group");
    expect((await fetched("@g20/pkg", "1.0.0")).status).toBe(200);
    // A version without files, a version that is not there, a file a version has none of, a version that is none.
    expect((await fetched("@g20/pkg", "1.0.1", "alice")).body).toEqual({ error: "atom.not_found" });
    expect((await fetched("@g20/pkg", "9.9.9", "alice")).body).toEqual({ error: "atom.not_found" });
    expect((await ask("GET", `${R}/@g20/pkg/1.0.0/files/source`, "alice")).body).toEqual({ error: "input.invalid" });
    expect((await ask("GET", `${R}/@g20/pkg/latest/files/build`, "alice")).body).toEqual({ error: "input.invalid" });
    // A version that names an archive that is not in the folder: a fault of Atom's own, logged, never a 404.
    atom.archives.files.remove(sent.digest);
    lines.length = 0;
    const gone = await fetched("@g20/pkg", "1.0.0", "alice");
    expect({ status: gone.status, body: gone.body }).toEqual({ status: 500, body: { error: "server.failed" } });
    expect(lines.join("\n")).toContain("is not in the folder of archives");
  });

  test("G15, G21 a withdrawn version's files are not read, and its archive goes when nothing else names it", async () => {
    const sent = pack("g21");
    expect((await send("@g21/pkg", sent, "alice")).status).toBe(201);
    expect((await send("@g21/pkg", sent, "alice")).status).toBe(200);
    for (const version of ["1.0.0", "1.0.1"]) expect((await publish("@g21/pkg", version, "alice", { kind: "fnet.package", files: { build: sent.digest } })).status).toBe(201);
    // Sent twice, it waits once; two versions name it.
    expect(archiveOf(sent.digest)!.doc).toMatchObject({ waiting: 1, held: 2 });
    // The upload waits no more: the archive stays, for the versions that name it.
    clock += WAITING_MS + 1;
    expect((await send("@g21/sweep", pack("g21-sweep"), "alice")).status).toBe(201);
    expect(archiveOf(sent.digest)!.doc).toMatchObject({ waiting: 0, held: 2 });
    expect((await fetched("@g21/pkg", "1.0.1", "alice")).status).toBe(200);
    // Withdrawn: reading its files is 410; it still says what it held.
    const withdrawn = await ask("PUT", `${R}/@g21/pkg/1.0.0/withdrawn`, "root", { withdrawn: true });
    expect(withdrawn.body.version).toMatchObject({ withdrawn: true, files: { build: { digest: sent.digest, size: sent.bytes.length, count: 2 } } });
    expect(await fetched("@g21/pkg", "1.0.0", "alice").then(answer => ({ status: answer.status, body: answer.body }))).toEqual({ status: 410, body: { error: "files.withdrawn" } });
    expect((await fetched("@g21/pkg", "1.0.0", "alice", { "if-none-match": `"${sent.digest}"` })).status).toBe(410);
    // The bytes stay for the version that names them too, counted once though it is said again.
    expect((await ask("PUT", `${R}/@g21/pkg/1.0.0/withdrawn`, "root", { withdrawn: true })).status).toBe(200);
    expect(archiveOf(sent.digest)!.doc).toMatchObject({ waiting: 0, held: 1 });
    expect((await fetched("@g21/pkg", "1.0.1", "alice")).status).toBe(200);
    // Until it is withdrawn too: then nothing names the archive, and it goes, in that request.
    expect((await ask("PUT", `${R}/@g21/pkg/1.0.1/withdrawn`, "root", { withdrawn: true })).status).toBe(200);
    expect(atom.archives.files.has(sent.digest)).toBe(false);
    expect(archiveOf(sent.digest)).toBeNull();
    // A waiting upload keeps an archive too: withdrawn while it waits, the bytes stay until its hour ends.
    const kept = pack("g21-kept");
    expect((await send("@g21/kept", kept, "alice")).status).toBe(201);
    expect((await publish("@g21/kept", "1.0.0", "alice", { kind: "fnet.package", files: { build: kept.digest } })).status).toBe(201);
    expect((await ask("PUT", `${R}/@g21/kept/1.0.0/withdrawn`, "root", { withdrawn: true })).status).toBe(200);
    expect(archiveOf(kept.digest)!.doc).toMatchObject({ waiting: 1, held: 0 });
    expect(atom.archives.files.has(kept.digest)).toBe(true);
    clock += WAITING_MS + 1;
    expect((await send("@g21/again", pack("g21-again"), "alice")).status).toBe(201);
    expect(atom.archives.files.has(kept.digest)).toBe(false);
    expect(archiveOf(kept.digest)).toBeNull();
    // Its number is never published again, with the same bytes sent anew either.
    expect((await send("@g21/pkg", sent, "alice")).status).toBe(201);
    expect((await publish("@g21/pkg", "1.0.0", "alice", { files: { build: sent.digest } })).status).toBe(200);
    expect((await fetched("@g21/pkg", "1.0.0", "alice")).status).toBe(410);
    // W14: who sent what, and what is kept, is Atom's own: no request about atoms reaches it, of the administrators either.
    for (const urn of ["uploads", "archives"]) {
      const folder = kernel.byUrn(urn)!;
      expect((await ask("GET", `/api/v1/urn/${urn}`, "root")).status).toBe(404);
      expect((await ask("GET", `/api/v1/atoms/${folder.id}/children`, "root")).status).toBe(404);
      expect((await ask("DELETE", `/api/v1/atoms/${folder.id}`, "root")).status).toBe(404);
    }
  });

  test("G21 archives are kept beside the store, by their digest, for their owner alone; an upload is refused when the disk runs short", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-files-"));
    const settings = () => readSettings({ ATOM_STORE: join(folder, "atom.db"), ATOM_KEY_FILE: join(folder, "atom.key"), ATOM_PORT: "0" });
    let disk = await start(settings(), log, { askedBy });
    try {
      // The folder is the store's name with `.files`, made at the start, for its owner alone.
      const files = join(folder, "atom.db.files");
      expect(disk.archives.files.room()).toBeGreaterThan(0);
      expect(statSync(files).mode & 0o777).toBe(0o700);
      users.diskRoot = disk.kernel.byUrn("user/root")!.id;
      const sent = pack("g21-disk");
      expect((await send("@disk/pkg", sent, "diskRoot", disk)).status).toBe(201);
      expect((await publish("@disk/pkg", "1.0.0", "diskRoot", { kind: "fnet.package", files: { build: sent.digest } }, disk)).status).toBe(201);
      // One file, under its digest's name, readable by its owner alone; nothing is left of what was on its way.
      expect(readdirSync(files)).toEqual([sent.digest]);
      expect(statSync(join(files, sent.digest)).mode & 0o777).toBe(0o600);
      expect(Buffer.from(await Bun.file(join(files, sent.digest)).arrayBuffer()).equals(Buffer.from(sent.bytes))).toBe(true);
      // Refused ones leave nothing.
      expect((await ask("PUT", `${R}/@disk/pkg/files/${sent.digest}`, "diskRoot", pack("another").bytes, {}, disk)).body).toEqual({ error: "files.invalid" });
      expect(readdirSync(files)).toEqual([sent.digest]);
      // An upload is refused before it is read when the disk has less room left than the start settings say.
      expect(disk.archives.free).toBe(1024 * 1024 * 1024);
      disk.archives.free = Number.MAX_SAFE_INTEGER;
      const short = await send("@disk/pkg", pack("no-room"), "diskRoot", disk);
      expect({ status: short.status, body: short.body, connection: short.headers.get("connection") }).toEqual({ status: 507, body: { error: "files.no_space" }, connection: "close" });
      // Read back from the disk, with a part of it when a part is asked for.
      expect(Buffer.from((await fetched("@disk/pkg", "1.0.0", "diskRoot", undefined, disk)).body).equals(Buffer.from(sent.bytes))).toBe(true);
      // Started again: what the store names is there; what it does not name, and what was cut off on its way, goes.
      await disk.stop();
      writeFileSync(join(files, `sha256-${"f".repeat(64)}`), "bytes no atom names");
      writeFileSync(join(files, "incoming-left-behind"), "half an upload");
      disk = await start(settings(), log, { askedBy });
      expect(readdirSync(files)).toEqual([sent.digest]);
      expect(Buffer.from((await fetched("@disk/pkg", "1.0.0", "diskRoot", undefined, disk)).body).equals(Buffer.from(sent.bytes))).toBe(true);
    } finally {
      await disk.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
