// G16 to G21 (the-registry.md): the files of a version: an archive sent before it, named by
// its digest, read as it comes, kept beside the store, and read back as it was sent. What an
// archive may hold is asked of the reader itself in tar.test.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { archive, named, pax, tar, type TarEntry } from "./registry/files/testing";
import { gone, release, WAITING_AT_MOST, WAITING_MS } from "./registry/files/waiting";
import { newest, writers } from "./record/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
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
  // W10: a token, and a session, that Atom does not know.
  if (as === "no-token") throw new AtomError("token.unknown");
  if (as === "no-session") throw new AtomError("session.unknown");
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

/** A connection on which the head of a request was sent and its body is still owed: held open until it is ended. */
function owing(lines: string[], on: Started = atom): Promise<Socket> {
  return new Promise(resolve => {
    const socket = connect(on.port, "127.0.0.1", () => socket.write(`${lines.join("\r\n")}\r\nHost: localhost:${on.port}\r\n\r\n`, () => resolve(socket)));
    socket.on("error", () => {});
  });
}

/** The head of a request and `some` of its body, as it is written, and what is answered while the rest is still owed. */
function head(lines: string[], on: Started = atom, some: Uint8Array = new Uint8Array(0)): Promise<string> {
  return new Promise(resolve => {
    let said = "";
    const socket = connect(on.port, "127.0.0.1", () => {
      socket.write(`${lines.join("\r\n")}\r\nHost: localhost:${on.port}\r\n\r\n`);
      if (some.length > 0) socket.write(some);
    });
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

async function grant(on: Atom | Id, to: Id, role: string, kind: "user" | "group" = "user"): Promise<void> {
  const id = typeof on === "string" ? on : on.id;
  const lists = (await kernel.byUrn("rbac"))!;
  const list = (await kernel.child(lists.id, id)) ?? (await kernel.create({ parent_id: lists.id, doc: { name: id, type: "atom.rbac" } }));
  const admins = (await kernel.byUrn("group/administrators"))!.id;
  if ((await kernel.child(list.id, admins)) === null) await kernel.create({ parent_id: list.id, doc: { name: admins, type: "atom.rbac.group", role_id: roles.owner! } });
  await kernel.create({ parent_id: list.id, doc: { name: to, type: `atom.rbac.${kind}`, role_id: roles[role]! } });
}

const waitingOf = async (user: string): Promise<{ digest: string; for: string; until: number }[]> => ((await kernel.child((await kernel.byUrn("uploads"))!.id, users[user]!))?.doc.waiting ?? []) as never;
const archiveOf = async (digest: string) => kernel.child((await kernel.byUrn("archives"))!.id, digest);

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy });
  kernel = atom.kernel;
  clock = Date.now();
  atom.archives.now = () => clock;
  guestId = (await kernel.byUrn("user/guest"))!.id;
  users.root = (await kernel.byUrn("user/root"))!.id;
  registry = (await kernel.byUrn("registry"))!;
  const usersFolder = (await kernel.byUrn("users"))!.id;
  for (const name of ["alice", "bob", "carol", "dave"]) users[name] = (await kernel.create({ parent_id: usersFolder, doc: { name: `${name}@atom.test`, type: "atom.user" } })).id;
  roles.owner = (await kernel.byUrn("role/owner"))!.id;
  roles.publisher = (await kernel.byUrn("role/publisher"))!.id;
  const reader = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "files-test-reader", type: "atom.role" } });
  await kernel.create({ parent_id: reader.id, doc: { name: (await kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
  roles.reader = reader.id;
  await grant(registry, users.alice!, "publisher");
  await grant(registry, users.carol!, "publisher");
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the files of a version", () => {
  test("G16 an archive is sent before its version, named by its digest, and kept only when it is what it was sent as", async () => {
    const sent = pack("g16");
    // Sent for a name that is not there yet, by who could publish it: 201, with what it holds.
    const before = await newest(kernel);
    const first = await send("@g16/pkg", sent, "alice");
    expect({ status: first.status, body: first.body }).toEqual({ status: 201, body: { digest: sent.digest, size: sent.bytes.length, count: 2 } });
    // C3 (the-record-of-changes.md): what Atom keeps of an archive that was sent is written in the name of who sent it.
    expect(await writers(kernel, before)).toEqual([users.alice!]);
    expect(atom.archives.files.has(sent.digest)).toBe(true);
    expect(await kernel.child(registry.id, "@g16")).toBeNull();
    // Sent again while it waits for that name and that user: 200, and its hour begins again.
    const until = (await waitingOf("alice"))[0]!.until;
    clock += 1000;
    expect({ status: (await send("@g16/pkg", sent, "alice")).status, until: (await waitingOf("alice"))[0]!.until }).toEqual({ status: 200, until: until + 1000 });
    expect(await waitingOf("alice")).toHaveLength(1);
    // Of any Content-Type.
    expect((await ask("PUT", `${R}/@g16/pkg/files/${sent.digest}`, "alice", sent.bytes, { "content-type": "application/json" })).status).toBe(200);
    // Who may send one is who could publish that name, asked before the body is read: who sees nothing, who may not create, the guest.
    await grant(registry, users.dave!, "reader");
    expect((await send("@g16/pkg", sent, "bob")).body).toEqual({ error: "atom.not_found" });
    expect((await send("@g16/pkg", sent, "dave")).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await send("@g16/pkg", sent)).body).toEqual({ error: "atom.not_found" });
    expect(await waitingOf("bob")).toEqual([]);
    // A digest is sha256- and 64 hex digits, lower case; a name and a scope as G1 says.
    for (const digest of ["sha256-abc", `sha256-${"A".repeat(64)}`, `sha512-${"a".repeat(64)}`, "a".repeat(64), `sha256-${"a".repeat(65)}`]) {
      expect({ digest, body: (await ask("PUT", `${R}/@g16/pkg/files/${digest}`, "alice", sent.bytes)).body }).toEqual({ digest, body: { error: "input.invalid" } });
    }
    expect((await ask("PUT", `${R}/@G16/pkg/files/${sent.digest}`, "alice", sent.bytes)).body).toEqual({ error: "input.invalid" });
    // An archive that is not the digest it was sent under: nothing of it is kept.
    const other = pack("g16-other");
    expect((await ask("PUT", `${R}/@g16/pkg/files/${other.digest}`, "alice", sent.bytes)).body).toEqual({ error: "files.invalid" });
    expect(atom.archives.files.has(other.digest)).toBe(false);
    expect(await waitingOf("alice")).toHaveLength(1);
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
    // What is sent is gzip to its last byte: what follows the gzip and begins with a NUL, which the unpacker does not read, is refused, whatever it is.
    for (const after of [Uint8Array.of(0), new Uint8Array(1024), Buffer.concat([Uint8Array.of(0), new TextEncoder().encode("anything at all")]), Buffer.concat([Uint8Array.of(0), second.bytes.subarray(whole.length)])]) {
      const padded = named(Buffer.concat([whole, after]));
      expect({ after: after.length, body: (await send("@g16/pkg", padded, "alice")).body }).toEqual({ after: after.length, body: { error: "files.invalid" } });
      expect(atom.archives.files.has(padded.digest)).toBe(false);
    }
    // As npm packs a long path: a pax header with the path, a time, and the size of the entry.
    const long = `package/${"a".repeat(120)}/${"b".repeat(136)}.txt`;
    expect(Buffer.byteLength(long)).toBe(269);
    const npm = archive([{ path: "package/package.json", content: "{}" }, { path: "PaxHeader/long", kind: "x", content: pax({ path: long, mtime: "499162500", size: "5" }) }, { path: "package/aaa", content: "12345" }]);
    expect((await send("@g16/pkg", npm, "alice")).body).toEqual({ digest: npm.digest, size: npm.bytes.length, count: 2 });
    // The guest sends none, whatever it is granted (G8).
    expect((await ask("PUT", `${R}/@g16`, "alice")).status).toBe(201);
    await grant((await kernel.child(registry.id, "@g16"))!, (await kernel.byUrn("group/unauthenticated"))!.id, "owner", "group");
    expect((await send("@g16/pkg", sent)).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    // Who may is asked before the body is read: each of these is answered while the whole body is still owed.
    const owed = (as: string | undefined, length: number) => head([`PUT ${R}/@g16/pkg/files/${sent.digest} HTTP/1.1`, ...(as === undefined ? [] : [`x-test-as: ${users[as]}`]), `Content-Length: ${length}`]);
    expect(await owed("bob", 1000)).toContain('{"error":"atom.not_found"}');
    expect(await owed("dave", 1000)).toContain('"error":"permission.denied"');
    expect(await owed(undefined, 1000)).toContain('"error":"permission.denied"');
    // And so is an archive that says it is longer than one may be (G19), and one more while eight are on their way (G17).
    expect(await owed("alice", 11 * 1024 * 1024)).toContain('{"error":"files.too_large"}');
    atom.archives.uploading.set(users.alice!, WAITING_AT_MOST);
    const busyHead = await owed("alice", 1000);
    expect(busyHead).toContain('{"error":"files.busy","wait":1}');
    expect(busyHead.toLowerCase()).toContain("retry-after: 1");
    // G7: its length is asked only of who may send one, and after whether it may come now.
    expect(await owed("bob", 11 * 1024 * 1024)).toContain('{"error":"atom.not_found"}');
    expect(await owed("dave", 11 * 1024 * 1024)).toContain('"error":"permission.denied"');
    expect(await owed("alice", 11 * 1024 * 1024)).toContain('{"error":"files.busy","wait":1}');
    atom.archives.uploading.delete(users.alice!);
    // G19: a token that is unknown closes the connection too; a session that is unknown is answered as for any request.
    const unknown = async (as: string) => (await head([`PUT ${R}/@g16/pkg/files/${sent.digest} HTTP/1.1`, `x-test-as: ${as}`, "Content-Length: 1000"])).toLowerCase();
    expect(await unknown("no-token")).toContain('{"error":"token.unknown"}');
    expect(await unknown("no-token")).toContain("connection: close");
    expect(await unknown("no-session")).toContain('{"error":"session.unknown"}');
    expect(await unknown("no-session")).not.toContain("connection: close");
    expect(await owed("alice", 1000)).toBe("");
    // Nothing is left on its way, whatever was refused.
    await Bun.sleep(50);
    expect([...atom.archives.uploading.entries()]).toEqual([]);
  }, 20_000);

  test("G17 a digest names an archive the same user sent for the same name within the hour, and no other", async () => {
    const sent = pack("g17");
    expect((await send("@g17/pkg", sent, "alice")).status).toBe(201);
    // The version names it, and says what it holds (G12).
    const made = await publish("@g17/pkg", "1.0.0", "alice", { kind: "fnet.package", files: { build: sent.digest } });
    expect(made.status).toBe(201);
    expect(made.body.version.files).toEqual({ build: { digest: sent.digest, size: sent.bytes.length, count: 2 } });
    const entry = (await kernel.child((await kernel.child(registry.id, "@g17"))!.id, "pkg"))!;
    expect((await kernel.child(entry.id, "1.0.0"))!.doc.files).toEqual(made.body.version.files);
    // Named by more than one version of that name within its hour.
    expect((await publish("@g17/pkg", "1.0.1", "alice", { files: { build: sent.digest } })).status).toBe(201);
    // Not for another name, and not by another user, though Atom keeps the bytes and a version holds them.
    await grant((await kernel.child(registry.id, "@g17"))!, users.carol!, "owner");
    expect((await publish("@g17/other", "1.0.0", "alice", { kind: "fnet.package", files: { build: sent.digest } })).body).toEqual({ error: "files.unknown" });
    expect((await publish("@g17/pkg", "1.0.2", "carol", { files: { build: sent.digest } })).body).toEqual({ error: "files.unknown" });
    expect(await kernel.child(entry.id, "1.0.2")).toBeNull();
    // A digest nobody sent.
    expect((await publish("@g17/pkg", "1.0.2", "alice", { files: { build: `sha256-${"0".repeat(64)}` } })).body).toEqual({ error: "files.unknown" });
    // Carol sends the same bytes for that name herself: then they are hers to name. Atom keeps them once.
    expect((await send("@g17/pkg", sent, "carol")).status).toBe(201);
    expect((await publish("@g17/pkg", "1.0.2", "carol", { files: { build: sent.digest } })).status).toBe(201);
    expect((await archiveOf(sent.digest))!.doc).toMatchObject({ size: sent.bytes.length, count: 2, waiting: 2, held: 3 });
    // After the hour it waits no more: a new version does not name it; the same publish of one that holds it is still answered (G6).
    clock += WAITING_MS + 1;
    expect((await publish("@g17/pkg", "1.0.3", "alice", { files: { build: sent.digest } })).body).toEqual({ error: "files.unknown" });
    expect((await publish("@g17/pkg", "1.0.0", "alice", { kind: "fnet.package", files: { build: sent.digest } })).status).toBe(200);
    expect((await publish("@g17/pkg", "1.0.0", "alice", { files: {} })).body).toEqual({ error: "version.exists" });
    // Sent again, it waits again; what stopped waiting is forgotten then.
    expect((await send("@g17/pkg", sent, "alice")).status).toBe(201);
    expect((await waitingOf("alice")).map(one => one.for)).toEqual(["@g17/pkg"]);
    expect((await publish("@g17/pkg", "1.0.3", "alice", { files: { build: sent.digest } })).status).toBe(201);
  });

  test("G17 a user has at most eight archives waiting or on their way", async () => {
    const sent = Array.from({ length: WAITING_AT_MOST + 1 }, (_, i) => pack(`g17b-${i}`));
    for (const [i, one] of sent.entries()) {
      // The first is sent again before the ninth comes: its hour begins again, and the second is then the one that waited longest.
      if (i === WAITING_AT_MOST) {
        clock += 1000;
        expect((await send("@g17b/p0", sent[0]!, "alice")).status).toBe(200);
      }
      clock += 1000;
      expect((await send(`@g17b/p${i}`, one, "alice")).status).toBe(201);
    }
    // A ninth took the place of the one that waited longest, whose bytes went, as nothing else named them.
    const waiting = (await waitingOf("alice")).filter(one => one.for.startsWith("@g17b/"));
    expect(waiting.map(one => one.for).sort()).toEqual(["@g17b/p0", ...Array.from({ length: WAITING_AT_MOST - 1 }, (_, i) => `@g17b/p${i + 2}`)]);
    expect(await waitingOf("alice")).toHaveLength(WAITING_AT_MOST);
    expect(atom.archives.files.has(sent[1]!.digest)).toBe(false);
    expect(await archiveOf(sent[1]!.digest)).toBeNull();
    expect(atom.archives.files.has(sent[0]!.digest)).toBe(true);
    expect((await publish("@g17b/p1", "1.0.0", "alice", { kind: "fnet.flow", files: { build: sent[1]!.digest } })).body).toEqual({ error: "files.unknown" });
    expect((await publish("@g17b/p2", "1.0.0", "alice", { kind: "fnet.flow", files: { build: sent[2]!.digest } })).status).toBe(201);
    // Eight uploads on their way, each with its body still owed: they are counted as they begin, and a ninth is refused before it is read.
    const put = (name: string) => [`PUT ${R}/@g17b/${name}/files/${sent[0]!.digest} HTTP/1.1`, `x-test-as: ${users.alice}`, "Content-Length: 1000"];
    const open = await Promise.all(Array.from({ length: WAITING_AT_MOST }, (_, i) => owing(put(`open${i}`))));
    await Bun.sleep(100);
    expect(atom.archives.uploading.get(users.alice!)).toBe(WAITING_AT_MOST);
    const ninthHead = await head(put("ninth"));
    expect(ninthHead).toContain('{"error":"files.busy","wait":1}');
    expect(ninthHead.toLowerCase()).toContain("retry-after: 1");
    // Another user's are counted apart; and when they end, cut off as these are, none is left on its way.
    expect(await head([`PUT ${R}/@g17b/ninth/files/${sent[0]!.digest} HTTP/1.1`, `x-test-as: ${users.carol}`, "Content-Length: 1000"])).toBe("");
    for (const socket of open) socket.destroy();
    await Bun.sleep(100);
    expect([...atom.archives.uploading.entries()]).toEqual([]);
    // While eight are on their way, one more is refused, before it is read.
    atom.archives.uploading.set(users.alice!, WAITING_AT_MOST);
    expect(await send("@g17b/p0", sent[0]!, "alice").then(answer => ({ status: answer.status, body: answer.body, retry: answer.headers.get("retry-after") }))).toEqual({ status: 429, body: { error: "files.busy", wait: 1 }, retry: "1" });
    atom.archives.uploading.set(users.alice!, WAITING_AT_MOST - 1);
    expect((await send("@g17b/p0", sent[0]!, "alice")).status).toBe(200);
    expect(atom.archives.uploading.get(users.alice!)).toBe(WAITING_AT_MOST - 1);
    atom.archives.uploading.delete(users.alice!);
    // An upload that has not ended in time is closed, as an archive that did not come whole: ten minutes, unless a test says less.
    expect(atom.archives.uploadMs).toBe(10 * 60_000);
    atom.archives.uploadMs = 100;
    const slow = pack("g17b-slow");
    const late = await head([`PUT ${R}/@g17b/slow/files/${slow.digest} HTTP/1.1`, `x-test-as: ${users.alice}`, `Content-Length: ${slow.bytes.length}`], atom, slow.bytes.subarray(0, 20));
    atom.archives.uploadMs = 10 * 60_000;
    expect(late).toStartWith("HTTP/1.1 400");
    expect(late).toContain('{"error":"files.invalid"}');
    expect(late.toLowerCase()).toContain("connection: close");
    expect(atom.archives.files.has(slow.digest)).toBe(false);
    expect([...atom.archives.uploading.entries()]).toEqual([]);
  }, 20_000);

  test("G18, G19 an archive is at most as long, and unpacks to at most, as the start settings say; and holds ten thousand entries at most", async () => {
    const sent = pack("g19", [{ path: "package/big.bin", content: crypto.getRandomValues(new Uint8Array(3000)) }]);
    const limits = { limit: atom.archives.limit, unpacked: atom.archives.unpackedLimit };
    try {
      // 10 MiB and 128 MiB unless said.
      expect(limits).toEqual({ limit: 10 * 1024 * 1024, unpacked: 128 * 1024 * 1024 });
      atom.archives.limit = sent.bytes.length - 1;
      // Longer than an archive may be: refused when its length is said, before it is read, and when it is not, as soon as it is known.
      const told = await send("@g19/pkg", sent, "alice");
      expect({ status: told.status, body: told.body, connection: told.headers.get("connection") }).toEqual({ status: 413, body: { error: "files.too_large" }, connection: "close" });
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
    await grant((await kernel.child(registry.id, "@g20"))!, (await kernel.byUrn("group/unauthenticated"))!.id, "reader", "group");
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
    expect((await archiveOf(sent.digest))!.doc).toMatchObject({ waiting: 1, held: 2 });
    // The upload waits no more: the archive stays, for the versions that name it.
    clock += WAITING_MS + 1;
    expect((await send("@g21/sweep", pack("g21-sweep"), "alice")).status).toBe(201);
    expect((await archiveOf(sent.digest))!.doc).toMatchObject({ waiting: 0, held: 2 });
    expect((await fetched("@g21/pkg", "1.0.1", "alice")).status).toBe(200);
    // Withdrawn: reading its files is 410; it still says what it held.
    const withdrawn = await ask("PUT", `${R}/@g21/pkg/1.0.0/withdrawn`, "root", { withdrawn: true });
    expect(withdrawn.body.version).toMatchObject({ withdrawn: true, files: { build: { digest: sent.digest, size: sent.bytes.length, count: 2 } } });
    expect(await fetched("@g21/pkg", "1.0.0", "alice").then(answer => ({ status: answer.status, body: answer.body }))).toEqual({ status: 410, body: { error: "files.withdrawn" } });
    expect((await fetched("@g21/pkg", "1.0.0", "alice", { "if-none-match": `"${sent.digest}"` })).status).toBe(410);
    // The bytes stay for the version that names them too, counted once though it is said again.
    expect((await ask("PUT", `${R}/@g21/pkg/1.0.0/withdrawn`, "root", { withdrawn: true })).status).toBe(200);
    expect((await archiveOf(sent.digest))!.doc).toMatchObject({ waiting: 0, held: 1 });
    expect((await fetched("@g21/pkg", "1.0.1", "alice")).status).toBe(200);
    // Until it is withdrawn too: then nothing names the archive, and it goes, in that request.
    expect((await ask("PUT", `${R}/@g21/pkg/1.0.1/withdrawn`, "root", { withdrawn: true })).status).toBe(200);
    expect(atom.archives.files.has(sent.digest)).toBe(false);
    expect(await archiveOf(sent.digest)).toBeNull();
    // The bytes go after the transaction that let the archive go has held, and only if nothing names them then:
    // a transaction that is undone removes none.
    const undone = pack("g21-undone");
    expect((await send("@g21/undone", undone, "alice")).status).toBe(201);
    expect((await publish("@g21/undone", "1.0.0", "alice", { kind: "fnet.package", files: { build: undone.digest } })).status).toBe(201);
    clock += WAITING_MS + 1;
    expect((await send("@g21/sweep", pack("g21-sweep-2"), "alice")).status).toBe(201);
    expect((await archiveOf(undone.digest))!.doc).toMatchObject({ waiting: 0, held: 1 });
    await expect(
      kernel.transaction(async tx => {
        await release(tx, atom.archives.files, undone.digest);
        expect(await tx.child((await tx.byUrn("archives"))!.id, undone.digest)).toBeNull();
        throw new Error("undone");
      }),
    ).rejects.toThrow("undone");
    await gone(kernel, atom.archives.files);
    expect((await archiveOf(undone.digest))!.doc).toMatchObject({ waiting: 0, held: 1 });
    expect(atom.archives.files.has(undone.digest)).toBe(true);
    expect((await fetched("@g21/undone", "1.0.0", "alice")).status).toBe(200);
    // A waiting upload keeps an archive too: withdrawn while it waits, the bytes stay until its hour ends.
    const kept = pack("g21-kept");
    expect((await send("@g21/kept", kept, "alice")).status).toBe(201);
    expect((await publish("@g21/kept", "1.0.0", "alice", { kind: "fnet.package", files: { build: kept.digest } })).status).toBe(201);
    expect((await ask("PUT", `${R}/@g21/kept/1.0.0/withdrawn`, "root", { withdrawn: true })).status).toBe(200);
    expect((await archiveOf(kept.digest))!.doc).toMatchObject({ waiting: 1, held: 0 });
    expect(atom.archives.files.has(kept.digest)).toBe(true);
    clock += WAITING_MS + 1;
    expect((await send("@g21/again", pack("g21-again"), "alice")).status).toBe(201);
    expect(atom.archives.files.has(kept.digest)).toBe(false);
    expect(await archiveOf(kept.digest)).toBeNull();
    // Its number is never published again, with the same bytes sent anew either.
    expect((await send("@g21/pkg", sent, "alice")).status).toBe(201);
    expect((await publish("@g21/pkg", "1.0.0", "alice", { files: { build: sent.digest } })).status).toBe(200);
    expect((await fetched("@g21/pkg", "1.0.0", "alice")).status).toBe(410);
    // A52: a store that was started before the seed had these folders has none: sending an archive, and naming one, say so; the rest of the registry goes on.
    const folders = { uploads: (await kernel.byUrn("uploads"))!, archives: (await kernel.byUrn("archives"))! };
    for (const urn of ["uploads", "archives"] as const) {
      await kernel.update(folders[urn].id, { urn: null });
      try {
        lines.length = 0;
        const refused = await send("@g21/none", pack("g21-none"), "alice");
        expect({ urn, status: refused.status, body: refused.body }).toEqual({ urn, status: 500, body: { error: "store.failed" } });
        expect(lines.join("\n")).toContain(`the store has no ${urn}`);
        expect((await publish("@g21/none", "1.0.0", "alice", { kind: "fnet.flow", files: { build: sent.digest } })).status).toBe(urn === "uploads" ? 500 : 400);
        expect((await publish("@g21/plain", `1.0.${urn.length}`, "alice", { kind: "fnet.flow" })).status).toBe(201);
      } finally {
        await kernel.update(folders[urn].id, { urn });
      }
    }
    // W14: who sent what, and what is kept, is Atom's own: no request about atoms reaches it, of the administrators either.
    for (const urn of ["uploads", "archives"]) {
      const folder = (await kernel.byUrn(urn))!;
      expect((await ask("GET", `/api/v1/urn/${urn}`, "root")).status).toBe(404);
      expect((await ask("GET", `/api/v1/atoms/${folder.id}/children`, "root")).status).toBe(404);
      expect((await ask("DELETE", `/api/v1/atoms/${folder.id}`, "root")).status).toBe(404);
    }
  });

  test("G21 archives are kept beside the store, by their digest, for their owner alone; an upload is refused when the disk runs short", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-files-"));
    const settings = () => testSettings({ AVIOOS_STORE: join(folder, "atom.db"), AVIOOS_KEY_FILE: join(folder, "atom.key"), AVIOOS_PORT: "0" });
    let disk = await start(settings(), log, { askedBy, builtinApps: [] });
    try {
      // The folder is the store's name with `.files`, made at the start, for its owner alone.
      const files = join(folder, "atom.db.files");
      expect(disk.archives.files.room()).toBeGreaterThan(0);
      expect(statSync(files).mode & 0o777).toBe(0o700);
      users.diskRoot = (await disk.kernel.byUrn("user/root"))!.id;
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
      lines.length = 0;
      const short = await send("@disk/pkg", pack("no-room"), "diskRoot", disk);
      expect({ status: short.status, body: short.body, connection: short.headers.get("connection") }).toEqual({ status: 507, body: { error: "files.no_space" }, connection: "close" });
      // An answer, as any refusal is: not a fault of Atom's own, and not logged.
      expect(lines).toEqual([]);
      disk.archives.free = 1024 * 1024 * 1024;
      // Read back from the disk; a part of it when a part is asked for, which is not promised: a store in memory answers the whole.
      expect(Buffer.from((await fetched("@disk/pkg", "1.0.0", "diskRoot", undefined, disk)).body).equals(Buffer.from(sent.bytes))).toBe(true);
      const part = await fetched("@disk/pkg", "1.0.0", "diskRoot", { range: "bytes=0-9" }, disk);
      expect({ status: part.status, bytes: Buffer.from(part.body).equals(Buffer.from(sent.bytes.subarray(0, 10))), etag: part.headers.get("etag"), cache: part.headers.get("cache-control") }).toEqual({ status: 206, bytes: true, etag: `"${sent.digest}"`, cache: "private, no-cache" });
      // A disk that fills while an archive is written says so by its name; any other fault of the disk is Atom's own, and logged.
      const begin = disk.archives.files.begin.bind(disk.archives.files);
      for (const [code, answer] of [["ENOSPC", { status: 507, body: { error: "files.no_space" } }], ["EIO", { status: 500, body: { error: "store.failed" } }]] as const) {
        disk.archives.files.begin = () => {
          const incoming = begin();
          return { ...incoming, write: () => { throw Object.assign(new Error(code), { code }); } };
        };
        lines.length = 0;
        const failed = await send("@disk/pkg", pack(`disk-${code}`), "diskRoot", disk);
        disk.archives.files.begin = begin;
        expect({ code, status: failed.status, body: failed.body }).toEqual({ code, ...answer });
        expect({ code, logged: lines.length > 0 }).toEqual({ code, logged: code === "EIO" });
        expect(readdirSync(files)).toEqual([sent.digest]);
      }
      // What stands in an archive's place and is no file of its own, a link here, is no archive: never followed.
      const linked = pack("g21-linked");
      expect((await send("@disk/pkg", linked, "diskRoot", disk)).status).toBe(201);
      expect((await publish("@disk/pkg", "1.0.1", "diskRoot", { files: { build: linked.digest } }, disk)).status).toBe(201);
      unlinkSync(join(files, linked.digest));
      symlinkSync(join(folder, "atom.key"), join(files, linked.digest));
      expect(disk.archives.files.has(linked.digest)).toBe(false);
      expect((await fetched("@disk/pkg", "1.0.1", "diskRoot", undefined, disk)).body).toEqual({ error: "server.failed" });
      unlinkSync(join(files, linked.digest));
      // Two Atoms on one store: a second one starting leaves alone what is on its way to the first.
      const waiting = pack("g21-two");
      expect((await send("@disk/two", waiting, "diskRoot", disk)).status).toBe(201);
      const open = await owing([`PUT ${R}/@disk/two/files/${waiting.digest} HTTP/1.1`, `x-test-as: ${users.diskRoot}`, `Content-Length: ${waiting.bytes.length}`], disk);
      open.write(waiting.bytes.subarray(0, 10));
      await Bun.sleep(100);
      const begun = readdirSync(files).filter(name => name.startsWith("incoming-"));
      expect(begun).toHaveLength(1);
      const other = await start(settings(), log, { askedBy, builtinApps: [] });
      try {
        expect(readdirSync(files)).toContain(begun[0]!);
        // What the first one keeps, the second reads.
        expect(Buffer.from((await fetched("@disk/pkg", "1.0.0", "diskRoot", undefined, other)).body).equals(Buffer.from(sent.bytes))).toBe(true);
      } finally {
        await other.stop();
      }
      const ended = new Promise<string>(resolve => {
        let said = "";
        open.on("data", data => {
          said += data;
          if (said.includes("}")) resolve(said);
        });
      });
      open.write(waiting.bytes.subarray(10));
      expect(await ended).toStartWith("HTTP/1.1 200");
      open.destroy();
      expect(readdirSync(files).filter(name => name.startsWith("incoming-"))).toEqual([]);
      // Started again: what the store names is there. What it does not name goes, and what an upload left behind
      // longer ago than an upload may take; an upload that waits no more is forgotten, and its archive with it.
      const uploads = (await disk.kernel.child((await disk.kernel.byUrn("uploads"))!.id, users.diskRoot!))!;
      expect((uploads.doc.waiting as unknown[]).length).toBe(3);
      await disk.kernel.update(uploads.id, { doc: { ...uploads.doc, waiting: (uploads.doc.waiting as { for: string }[]).map(one => ({ ...one, until: 1 })) as never } });
      await disk.stop();
      writeFileSync(join(files, `sha256-${"f".repeat(64)}`), "bytes no atom names");
      writeFileSync(join(files, "incoming-just-begun"), "half an upload, of another Atom perhaps");
      writeFileSync(join(files, "incoming-left-behind"), "half an upload");
      const hourAgo = new Date(Date.now() - 3600_000);
      utimesSync(join(files, "incoming-left-behind"), hourAgo, hourAgo);
      disk = await start(settings(), log, { askedBy, builtinApps: [] });
      expect(readdirSync(files).sort()).toEqual(["incoming-just-begun", sent.digest].sort());
      expect((await disk.kernel.child((await disk.kernel.byUrn("uploads"))!.id, users.diskRoot!))!.doc.waiting).toEqual([]);
      expect(await disk.kernel.child((await disk.kernel.byUrn("archives"))!.id, waiting.digest)).toBeNull();
      expect((await disk.kernel.child((await disk.kernel.byUrn("archives"))!.id, sent.digest))!.doc).toMatchObject({ waiting: 0, held: 1 });
      expect(Buffer.from((await fetched("@disk/pkg", "1.0.0", "diskRoot", undefined, disk)).body).equals(Buffer.from(sent.bytes))).toBe(true);
      // A folder of archives that others can open or write is not started on: who can write there can put a link in an archive's place.
      await disk.stop();
      chmodSync(files, 0o755);
      const open755 = await start(settings(), log, { askedBy }).then(started => started.stop().then(() => "started"), error => (error instanceof AtomError ? error.code : String(error)));
      expect(open755).toBe("settings.invalid");
      chmodSync(files, 0o700);
      // Nor on what is no folder.
      writeFileSync(join(folder, "a-file"), "");
      const onFile = await start(testSettings({ AVIOOS_STORE: join(folder, "atom.db"), AVIOOS_KEY_FILE: join(folder, "atom.key"), AVIOOS_PORT: "0", AVIOOS_FILES: join(folder, "a-file") }), log, { askedBy }).then(started => started.stop().then(() => "started"), error => (error instanceof AtomError ? error.code : String(error)));
      expect(onFile).toBe("settings.invalid");
      mkdirSync(join(folder, "elsewhere"), { mode: 0o700 });
      disk = await start(testSettings({ AVIOOS_STORE: join(folder, "atom.db"), AVIOOS_KEY_FILE: join(folder, "atom.key"), AVIOOS_PORT: "0", AVIOOS_FILES: join(folder, "elsewhere") }), log, { askedBy });
      // The folder the start settings name is the one that is asked: the archive this store names is not in it.
      expect((await fetched("@disk/pkg", "1.0.0", "diskRoot", undefined, disk)).body).toEqual({ error: "server.failed" });
    } finally {
      await disk.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
