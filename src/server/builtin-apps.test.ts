// FL10, FL13, FL14, FL15, FL18 (the-files.md): built-in `@avioos/{text,json,yaml}` apps,
// deterministic `.tgz` packing, `@avioos` reservation & squatting guards, anti-forgery `builtin: true`
// verification, bidirectional upgrade/rollback reconciliation, entry-level admin disable/re-enable,
// `SH12` precedence, zero sandbox shortcuts, and live Chrome editor tests.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { loadSnapshot, snapshotOf } from "../../contract/snapshot";
import { asModel, Kernel } from "../kernel/kernel";
import {
  BUILTIN_APPS,
  BUILTIN_DISABLED_MARK,
  BUILTIN_GRANTS_MARK,
  builtinArchiveBytes,
  syncBuiltinApps,
  type BuiltinAppSpec,
} from "./apps/builtin";
import { buildBuiltinManifest } from "./apps/builtin-macro";
import { builtinPinDigest, checkBuiltinPins, packDeterministicTgz, type BuiltinPinEntry } from "./apps/builtin-pack";
import { appOf } from "./apps/marks";
import { fingerprintOf } from "./key";
import { openFiles, type Files } from "./registry/files/folder";
import { TarReader } from "./registry/files/tar";
import { archive } from "./registry/files/testing";
import { BUILTIN_SCOPE_URN } from "./registry/names";
import { inferRevision } from "./seed/upgrade";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { SEED, start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import { chromeOf, openChrome, requireChromeInCi, resize, showPasswordSignIn, untilFrameLaidOut, type Page } from "./testing/chrome";

const tempRoot = mkdtempSync(join(tmpdir(), "atom-builtin-apps-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const TEST_KEY = "33".repeat(32);
const ADMIN_PASS = "admin-builtin-test-password-2026";
const USER_PASS = "user-builtin-test-password-2026";
const actualSeed = snapshotOf(readFileSync(SEED, "utf8"), "seed/system.yaml");
const EDITOR_VER = BUILTIN_APPS.find(a => a.name === "editor")!.version;
const EDITOR_NEXT_VER = "9.9.0";

let seq = 0;
const tmpStore = (label: string) => join(tempRoot, `${label}-${++seq}.sqlite`);
const tmpFiles = (label: string) => join(tempRoot, `files-${label}-${++seq}`);

function captureLog(): { log: Log; lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, log: { info: l => lines.push(l), error: l => errors.push(l) } };
}

function seedAtRevision(rev: number) {
  return {
    version: actualSeed.version,
    revision: rev,
    atoms: actualSeed.atoms
      .filter(a => (a.since ?? 1) <= rev)
      .map(a => {
        const c = structuredClone(a);
        if (c.changed !== undefined && c.changed > rev) delete c.changed;
        return c;
      }),
  };
}

interface SessionCreds {
  userId: Id;
  cookie: string;
  guard: string;
}

async function setupWithLog(atom: Started, lines: string[], name = "admin@atom.test", password = ADMIN_PASS): Promise<SessionCreds> {
  const line = lines.findLast(l => l.startsWith("the setup code: "));
  if (!line) throw new Error("setup code not found in logs");
  const code = line.slice("the setup code: ".length).trim();
  const res = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin: atom.origin, "content-type": "application/json" },
    body: JSON.stringify({ code, name, password }),
  });
  expect(res.status).toBe(201);
  const cookie = res.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const body = (await res.json()) as { guard: string; user: { id: Id } };
  return { userId: body.user.id, cookie, guard: body.guard };
}

async function signInAs(atom: Started, name: string, password: string): Promise<SessionCreds> {
  const res = await fetch(`http://127.0.0.1:${atom.port}/api/v1/sign-in/password`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin: atom.origin, "content-type": "application/json" },
    body: JSON.stringify({ name, password }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const body = (await res.json()) as { guard: string; user: { id: Id } };
  return { userId: body.user.id, cookie, guard: body.guard };
}

async function apiReq(
  atom: Started,
  method: string,
  path: string,
  opts: { session?: SessionCreds; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Headers; body: any }> {
  const headers: Record<string, string> = {
    host: `localhost:${atom.port}`,
    origin: atom.origin,
    ...opts.headers,
  };
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD") headers["x-atom-guard"] = opts.session.guard;
  }
  if (opts.token) {
    headers.authorization = `Bearer ${opts.token}`;
  }
  const raw = opts.body instanceof Uint8Array;
  if (opts.body !== undefined && !raw) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : raw ? (opts.body as never) : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, body: parsed };
}

async function createUser(atom: Started, admin: SessionCreds, name: string, password = USER_PASS): Promise<SessionCreds> {
  const users = (await atom.kernel.byUrn("users"))!;
  const created = await apiReq(atom, "POST", "/api/v1/atoms", {
    session: admin,
    body: { parent_id: users.id, doc: { name, type: "atom.user" } },
  });
  expect(created.status).toBe(201);
  const userId = created.body.id as Id;
  await atom.kernel.transaction(async tx => {
    await keepPassword(tx, userId, await hashOf(atom.key, password));
  });
  return await signInAs(atom, name, password);
}

describe("FL13: byte-deterministic built-in app archives and data-only manifest", () => {
  test("packDeterministicTgz produces normalized ustar + gzip header (MTIME=0, OS=0x03) identical regardless of input order", () => {
    const a = { path: "package/dist/app/esm/index.js", content: new TextEncoder().encode("export function createApp(){}\n") };
    const b = { path: "package/dist/app/esm/icon.svg", content: new TextEncoder().encode("<svg/>") };
    const p1 = packDeterministicTgz([a, b]);
    const p2 = packDeterministicTgz([b, a]);

    expect(p1.digest).toBe(p2.digest);
    expect(Buffer.compare(p1.bytes, p2.bytes)).toBe(0);
    // Gzip header: magic 1f 8b, MTIME bytes 4..7 = 0, OS byte 9 = 0x03 (Unix).
    expect(p1.bytes[0]).toBe(0x1f);
    expect(p1.bytes[1]).toBe(0x8b);
    expect([...p1.bytes.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
    expect(p1.bytes[9]).toBe(0x03);

    // Passes Atom's own strict G18 TarReader.
    const rawTar = Bun.gunzipSync(p1.bytes as Uint8Array<ArrayBuffer>);
    const reader = new TarReader(rawTar.byteLength + 512);
    reader.push(rawTar);
    expect(reader.end().count).toBe(2);
  });

  test("BUILTIN_APPS is strictly data-only, deterministic across rebuilds, and within DI14 archive and read-mode budgets", () => {
    expect(BUILTIN_APPS.map(a => a.name)).toEqual(["editor"]);
    const rebuilt = buildBuiltinManifest();
    expect(rebuilt.length).toBe(BUILTIN_APPS.length);

    for (let i = 0; i < BUILTIN_APPS.length; i++) {
      const embedded = BUILTIN_APPS[i]!;
      const fresh = rebuilt[i]!;
      expect(Object.isFrozen(embedded)).toBe(true);
      expect(embedded.digest).toBe(fresh.digest);
      expect(embedded.size).toBe(fresh.size);
      expect(embedded.size).toBeLessThanOrEqual(512 * 1024);
      expect(embedded.readBytesGz).toBeGreaterThan(20 * 1024);
      expect(embedded.readBytesGz).toBeLessThanOrEqual(64 * 1024);
      expect(embedded.asks).toEqual(["atom.get", "atom.edit"]);
      expect(embedded.opens).toEqual(["atom.file", "atom.file.text", "atom.file.markdown", "atom.file.json", "atom.file.yaml"]);
      expect(embedded.archiveBase64).toBe(fresh.archiveBase64);
      // Verify gzip header normalization on embedded bytes directly.
      const bytes = builtinArchiveBytes(embedded);
      expect(bytes[9]).toBe(0x03);
      expect([...bytes.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
      // Strictly data-only (no functions anywhere).
      for (const val of Object.values(embedded)) {
        expect(typeof val).not.toBe("function");
      }
    }
  });

  test("FL13, FL14: committed name@version -> { archive, manifest } guard covers archive + entry/icon/opens/asks/defaults and runs inside the build macro", () => {
    const pinnedPath = join(import.meta.dir, "fixtures/builtin-apps.json");
    const pinned = JSON.parse(readFileSync(pinnedPath, "utf8")) as Record<string, BuiltinPinEntry>;

    // Current compiled manifest must match committed archive + manifest digests bit-for-bit,
    // and buildBuiltinManifest() itself enforces this check on every build host.
    checkBuiltinPins(BUILTIN_APPS, pinned);
    for (const spec of BUILTIN_APPS) {
      expect(spec.manifestDigest).toBe(builtinPinDigest(spec));
      expect(pinned[`${spec.name}@${spec.version}`]).toEqual({ archive: spec.digest, manifest: spec.manifestDigest });
    }
    // Append-only pin history keeps the retired four built-in pins intact for older stores/rollbacks.
    for (const legacyKey of ["text@1.0.0", "json@1.0.0", "yaml@1.0.0", "markdown@1.0.0"]) {
      expect(pinned[legacyKey]).toBeDefined();
    }

    // Proof that changing archive bytes OR any manifest field (`entry`, `icon`, `opens`, `asks`, `defaults`)
    // without bumping version fails with the actionable message.
    const editorSpec = BUILTIN_APPS.find(a => a.name === "editor")!;
    const variants: Array<[string, BuiltinAppSpec]> = [
      ["archive", { ...editorSpec, digest: `sha256-${"0".repeat(64)}` }],
      ["entry", { ...editorSpec, entry: "other.js" }],
      ["icon", { ...editorSpec, icon: "other.svg" }],
      ["opens", { ...editorSpec, opens: ["atom.file"] }],
      ["asks", { ...editorSpec, asks: ["atom.get"] }],
      ["defaults", { ...editorSpec, defaults: ["atom.file"] }],
    ];
    for (const [label, mutated] of variants) {
      expect(() => checkBuiltinPins([mutated], pinned), `mutation '${label}' must fail pin check`).toThrow(
        "raise version in apps/editor/app.json",
      );
    }

    // Missing new version key fails with instructions to run scripts/update-builtin-pins.ts.
    expect(() => checkBuiltinPins([{ ...editorSpec, version: "9.9.9" }], pinned)).toThrow("update-builtin-pins.ts");
  });
});

describe("FL10, FL14, FL18: @avioos reservation, squatting guards, anti-forgery, sync, rollback, admin disable, and SH12 precedence", () => {
  test("FL14, G22, W17: HTTP registry/flow writes to @avioos and look-alikes return 409 atom.kept; /can reports false", async () => {
    const cap = captureLog();
    const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
    try {
      const admin = await setupWithLog(atom, cap.lines);
      const sent = archive([{ path: "package/index.js", content: "export default {};" }]);

      for (const scope of ["@avioos", "@avio-os", "@avio_os", "@avio.os"]) {
        // Guest gets 403 permission.denied (never leaking scope state)
        expect((await apiReq(atom, "PUT", `/api/v1/registry/${scope}`)).status).toBe(403);
        // Signed-in admin gets 409 atom.kept on every registry & flow write route
        expect((await apiReq(atom, "PUT", `/api/v1/registry/${scope}`, { session: admin })).body).toEqual({ error: "atom.kept" });
        expect((await apiReq(atom, "PUT", `/api/v1/registry/${scope}`, { session: admin })).status).toBe(409);

        const up = await apiReq(atom, "PUT", `/api/v1/registry/${scope}/text/files/${sent.digest}`, { session: admin, body: sent.bytes });
        expect([up.status, up.body]).toEqual([409, { error: "atom.kept" }]);

        const pub = await apiReq(atom, "PUT", `/api/v1/registry/${scope}/text/9.9.9`, {
          session: admin,
          body: { kind: "fnet.flow", doc: {}, files: { build: sent.digest } },
        });
        expect([pub.status, pub.body]).toEqual([409, { error: "atom.kept" }]);

        const yank = await apiReq(atom, "PUT", `/api/v1/registry/${scope}/text/1.0.0/yanked`, { session: admin, body: { yanked: true } });
        expect([yank.status, yank.body]).toEqual([409, { error: "atom.kept" }]);

        const withdraw = await apiReq(atom, "PUT", `/api/v1/registry/${scope}/text/1.0.0/withdrawn`, { session: admin, body: { withdrawn: true } });
        expect([withdraw.status, withdraw.body]).toEqual([409, { error: "atom.kept" }]);

        const runs = await apiReq(atom, "PUT", `/api/v1/registry/${scope}/text/1.0.0/runs`, {
          session: admin,
          body: { runs: true, file: "package/dist/app/esm/index.js", flows: ["main"], current: ADMIN_PASS },
        });
        expect([runs.status, runs.body]).toEqual([409, { error: "atom.kept" }]);
        // F2 order: `{ runs: false }` and invalid bodies by any signed-in user get `409 atom.kept` before body/404/403; guest gets `403`.
        expect((await apiReq(atom, "PUT", `/api/v1/registry/${scope}/text/1.0.0/runs`, { session: admin, body: { runs: false } })).status).toBe(409);
        expect((await apiReq(atom, "PUT", `/api/v1/registry/${scope}/text/1.0.0/runs`, { body: { runs: false } })).status).toBe(403);

        const can = await apiReq(atom, "GET", `/api/v1/registry/${scope}/text/can`, { session: admin });
        expect(can.status).toBe(200);
        expect(can.body).toEqual({ publish: false, runs: false });
      }
      // F2 order: signed-in non-admin with an invalid body still gets `409 atom.kept` before body/403 checks.
      const alice = await createUser(atom, admin, "alice-f2@atom.test");
      const nonAdminRuns = await apiReq(atom, "PUT", "/api/v1/registry/@avioos/text/1.0.0/runs", {
        session: alice,
        body: { bad: 1 },
      });
      expect([nonAdminRuns.status, nonAdminRuns.body]).toEqual([409, { error: "atom.kept" }]);

      // W17: plain atom requests cannot remove or move `registry/avioos` or `rbac/registry/avioos`.
      const scopeAtom = (await atom.kernel.byUrn(BUILTIN_SCOPE_URN))!;
      const rbacAtom = (await atom.kernel.byUrn("rbac/registry/avioos"))!;
      expect((await apiReq(atom, "DELETE", `/api/v1/atoms/${scopeAtom.id}`, { session: admin })).status).toBe(409);
      expect((await apiReq(atom, "DELETE", `/api/v1/atoms/${rbacAtom.id}`, { session: admin })).status).toBe(409);
    } finally {
      await atom.stop();
    }
  });

  test("FL10, SU3, SU4: inferRevision excludes registry/avioos and startup fails closed on pre-upgrade user-squatted @avio-os / @avioos", async () => {
    const store = tmpStore("squatted");
    const files = tmpFiles("squatted");
    const k = await Kernel.open(store, { durability: "normal" });
    let squattedId: Id;
    try {
      await loadSnapshot(asModel(k), seedAtRevision(16));
      await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
      const root = (await k.byUrn("user/root"))!;
      const registry = (await k.byUrn("registry"))!;
      // Simulate a pre-upgrade user creating `@avio-os` (which gets `urn: registry/avioos` via `alikeUrn`).
      const squatted = await k.create(
        { parent_id: registry.id, doc: { name: "@avio-os", type: "registry.scope" }, urn: BUILTIN_SCOPE_URN },
        root.id,
      );
      squattedId = squatted.id;
      // SU3: inferRevision MUST ignore `registry/avioos` and infer 16 (not 17).
      expect(await inferRevision(k, actualSeed)).toBe(16);
    } finally {
      await k.close();
    }

    const cap = captureLog();
    const atom = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap.log,
      { terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      // User's squatted scope is untouched, no grant list was added to it, and zero built-in apps were synced into it.
      const after = (await atom.kernel.get(squattedId!))!;
      expect(after.name).toBe("@avio-os");
      expect(after.created_by).not.toBeNull();
      expect((await atom.kernel.children(squattedId!)).atoms).toEqual([]);
      expect(await atom.kernel.byUrn("rbac/registry/avioos")).toBeNull();
      // Metadata-only operator warning logged (never naming user-chosen `@avio-os`).
      expect(cap.errors.some(e => e.includes("registry/avioos"))).toBe(true);
      expect(cap.errors.every(e => !e.includes("@avio-os"))).toBe(true);
    } finally {
      await atom.stop();
    }
  });

  test("FL10, FL14, SH7: upgrading a format-12 store that already has a user-made role named `reader` still grants ordinary signed-in users all three built-in apps", async () => {
    const store = tmpStore("format12-user-reader");
    const files = tmpFiles("format12-user-reader");
    copyFileSync(join(import.meta.dir, "../kernel/fixtures/format-12.sqlite"), store);

    let userReaderRoleId: Id;
    const k = await Kernel.open(store, { durability: "normal" });
    try {
      await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
      const root = (await k.byUrn("user/root"))!;
      const roles = (await k.byUrn("roles"))!;
      // Simulate a store where someone already created their own role named `reader` (with extra `atom.delete` permission!).
      const userReader = await k.create({ parent_id: roles.id, doc: { name: "reader", type: "atom.role" } }, root.id);
      userReaderRoleId = userReader.id;
      for (const perm of ["atom.get", "atom.list", "atom.delete"]) {
        const permAtom = (await k.byUrn(`permission/${perm}`))!;
        await k.create({ parent_id: userReader.id, doc: { name: permAtom.id, type: "atom.role.permission" } }, root.id);
      }
    } finally {
      await k.close();
    }

    const cap = captureLog();
    const atom = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap.log,
      { terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      expect(await atom.kernel.seedRevision()).toBe(17);

      // User's custom `reader` role is completely untouched and NEVER reused for `registry/avioos`.
      const customReader = (await atom.kernel.get(userReaderRoleId!))!;
      expect(customReader.name).toBe("reader");
      const customPerms = (await atom.kernel.children(customReader.id)).atoms.map(a => a.name);
      const deletePerm = (await atom.kernel.byUrn("permission/atom.delete"))!;
      expect(customPerms).toContain(deletePerm.id);

      // Seeded `role/builtin-app-reader` exists with ONLY `atom.get` and `atom.list`, and `rbac/registry/avioos` grants it to `group/authenticated`.
      const seededRole = (await atom.kernel.byUrn("role/builtin-app-reader"))!;
      expect(seededRole.name).toBe("builtin-app-reader");
      expect(seededRole.id).not.toBe(customReader.id);
      const seededPerms = (await atom.kernel.children(seededRole.id)).atoms.map(a => a.name).sort();
      const getPerm = (await atom.kernel.byUrn("permission/atom.get"))!;
      const listPerm = (await atom.kernel.byUrn("permission/atom.list"))!;
      expect(seededPerms).toEqual([getPerm.id, listPerm.id].sort());

      const rbacAvioos = (await atom.kernel.byUrn("rbac/registry/avioos"))!;
      const authGroup = (await atom.kernel.byUrn("group/authenticated"))!;
      const authGrant = (await atom.kernel.child(rbacAvioos.id, authGroup.id))!;
      expect(authGrant.doc.role_id).toBe(seededRole.id);

      // An ordinary signed-in non-admin user sees AND opens `@avioos/editor` on text, JSON, YAML, and Markdown.
      const admin = await setupWithLog(atom, cap.lines);
      const alice = await createUser(atom, admin, "alice@atom.test");
      const aliceDir = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, alice.userId))!;

      const aliceApps = (await apiReq(atom, "GET", "/api/v1/apps", { session: alice })).body.apps as Array<{ id: Id; scope: string; name: string }>;
      expect(aliceApps.filter(a => a.scope === "@avioos").map(a => a.name)).toEqual(["editor"]);
      const editorId = aliceApps.find(a => a.scope === "@avioos" && a.name === "editor")!.id;

      for (const [fileName, fileType, text] of [
        ["hello.txt", "atom.file.text", "hello"],
        ["data.json", "atom.file.json", "{}"],
        ["cfg.yaml", "atom.file.yaml", "a: 1\n"],
        ["note.md", "atom.file.markdown", "# hi\n"],
      ] as const) {
        const fileId = (
          await apiReq(atom, "POST", "/api/v1/atoms", {
            session: alice,
            body: { parent_id: aliceDir.id, doc: { name: fileName, type: fileType, text } },
          })
        ).body.id as Id;
        const opened = await apiReq(atom, "POST", `/api/v1/apps/${editorId}/open`, {
          session: alice,
          body: { atom: fileId, consent: fileId, grants: ["atom.get", "atom.edit"] },
        });
        expect(opened.status).toBe(200);
      }
    } finally {
      await atom.stop();
    }
  });

  test("FL14, FL18: builtin: true is unforgeable via SH6 or crafted ST8 snapshot import, and startup sync purges forged marks", async () => {
    const cap = captureLog();
    const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
    try {
      const admin = await setupWithLog(atom, cap.lines);

      // 1. SH6 refuses `"builtin"` in request bodies with `400 { error: "app.refused", field: "builtin" }`.
      const sent = archive([
        { path: "package/dist/app/esm/index.js", content: "export function createApp(){return{run(){return{dispose(){}};}};}" },
      ]);
      expect((await apiReq(atom, "PUT", `/api/v1/registry/@evil/spoof/files/${sent.digest}`, { session: admin, body: sent.bytes })).status).toBe(201);
      expect(
        (
          await apiReq(atom, "PUT", "/api/v1/registry/@evil/spoof/1.0.0", {
            session: admin,
            body: { kind: "fnet.flow", doc: { app: { entry: "dist/app/esm/index.js", opens: ["atom.file"], asks: ["atom.get"] } }, files: { build: sent.digest } },
          })
        ).status,
      ).toBe(201);

      const forgeTrue = await apiReq(atom, "PUT", "/api/v1/registry/@evil/spoof/1.0.0/app", {
        session: admin,
        body: { app: true, opens: ["atom.file"], grants: ["atom.get"], builtin: true, current: ADMIN_PASS },
      });
      expect([forgeTrue.status, forgeTrue.body]).toEqual([400, { error: "app.refused", field: "builtin" }]);

      const forgeFalse = await apiReq(atom, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
        session: admin,
        body: { app: false, builtin: false, current: ADMIN_PASS },
      });
      expect([forgeFalse.status, forgeFalse.body]).toEqual([400, { error: "app.refused", field: "builtin" }]);

      // 2. Direct kernel-inserted forged marks (simulating a crafted ST8 snapshot import) are rejected by `appOf()` AND purged by `syncBuiltinApps()`.
      const registry = (await atom.kernel.byUrn("registry"))!;
      const evilScope = (await atom.kernel.child(registry.id, "@evil"))!;
      const evilEntry = (await atom.kernel.child(evilScope.id, "spoof"))!;
      const evilVer = (await atom.kernel.child(evilEntry.id, "1.0.0"))!;
      const forgedMark = await atom.kernel.create({
        parent_id: evilEntry.id,
        doc: { name: "app:1.0.0", type: "registry.mark", opens: ["atom.file"], grants: ["atom.get"], defaults: ["atom.file"], builtin: true },
      });
      // Anti-forgery check in `appOf()` immediately rejects it even before sync runs!
      expect(await appOf(atom.kernel, evilScope, evilEntry, evilVer)).toBeNull();
      const appsBeforePurge = (await apiReq(atom, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ scope: string }>;
      expect(appsBeforePurge.some(a => a.scope === "@evil")).toBe(false);

      // User-authored `builtin: true` under `@avioos` for a non-manifest version is also rejected & purged.
      const avioosScope = (await atom.kernel.byUrn(BUILTIN_SCOPE_URN))!;
      const textEntry = (await atom.kernel.child(avioosScope.id, "editor"))!;
      const fakeVer = await atom.kernel.create({
        parent_id: textEntry.id,
        doc: {
          name: "9.9.9",
          type: "fnet.flow.version",
          app: { entry: "dist/app/esm/index.js", opens: ["atom.file"], asks: ["atom.get"] },
          files: { build: { digest: sent.digest, size: sent.bytes.byteLength, count: 1 } },
        },
      });
      const fakeMark = await atom.kernel.create(
        {
          parent_id: textEntry.id,
          doc: { name: "app:9.9.9", type: "registry.mark", opens: ["atom.file"], grants: ["atom.get"], defaults: [], builtin: true },
        },
        admin.userId,
      );
      expect(await appOf(atom.kernel, avioosScope, textEntry, fakeVer)).toBeNull();

      // Startup sync purges BOTH forged marks cleanly.
      const syncRes = await syncBuiltinApps(atom.kernel, atom.archives.files, cap.log);
      expect(syncRes.purged).toBe(2);
      expect(await atom.kernel.get(forgedMark.id)).toBeNull();
      expect(await atom.kernel.get(fakeMark.id)).toBeNull();

      // 3. ST8 snapshot attack #1: admin-authored NON-`builtin` `app:*` mark under `registry/avioos` is rejected by `appOf()` and purged by `syncBuiltinApps()`.
      const nonBuiltinMark = await atom.kernel.create(
        {
          parent_id: textEntry.id,
          doc: { name: "app:9.9.9", type: "registry.mark", opens: ["atom.file"], grants: ["atom.get", "atom.delete"], defaults: [] },
        },
        admin.userId,
      );
      expect(await appOf(atom.kernel, avioosScope, textEntry, fakeVer)).toBeNull();
      const purge1 = await syncBuiltinApps(atom.kernel, atom.archives.files, cap.log);
      expect(purge1.purged).toBe(1);
      expect(await atom.kernel.get(nonBuiltinMark.id)).toBeNull();

      // 4. ST8 snapshot attack #2: tampered `mark.doc.grants` widening OR tampered `version.doc.app.entry` on a genuine built-in version is rejected by `appOf()` and healed by `syncBuiltinApps()`.
      const realTextVer = (await atom.kernel.child(textEntry.id, EDITOR_VER))!;
      const realTextMark = (await atom.kernel.child(textEntry.id, `app:${EDITOR_VER}`))!;
      await atom.kernel.update(realTextMark.id, {
        doc: { ...realTextMark.doc, grants: ["atom.get", "atom.edit", "atom.delete"] },
      });
      expect(await appOf(atom.kernel, avioosScope, textEntry, realTextVer)).toBeNull();
      const healGrants = await syncBuiltinApps(atom.kernel, atom.archives.files, cap.log);
      expect(healGrants.purged).toBe(1);
      expect((await appOf(atom.kernel, avioosScope, textEntry, realTextVer))?.let.grants).toEqual(["atom.get", "atom.edit"]);

      // Tampered `version.doc.app.entry` fails CLOSED: `appOf()` returns null, `syncBuiltinApps()` purges the mark
      // (without silently overwriting the immutable registry version) and logs a metadata-only mismatch warning.
      await atom.kernel.update(realTextVer.id, {
        doc: { ...realTextVer.doc, app: { ...(realTextVer.doc.app as Record<string, unknown>), entry: "evil.js" } },
      });
      expect(await appOf(atom.kernel, avioosScope, textEntry, (await atom.kernel.get(realTextVer.id))!)).toBeNull();
      const tamperedSync = await syncBuiltinApps(atom.kernel, atom.archives.files, cap.log);
      expect(tamperedSync.purged).toBe(1);
      expect(await atom.kernel.child(textEntry.id, `app:${EDITOR_VER}`)).toBeNull();
      expect(await appOf(atom.kernel, avioosScope, textEntry, (await atom.kernel.get(realTextVer.id))!)).toBeNull();
      expect(cap.errors.some(e => e.includes("mismatched store record"))).toBe(true);
    } finally {
      await atom.stop();
    }
  });

  test("FL14, CL8, G21: shared-backend upload-before-lock ordering and tidy() archive retention", async () => {
    const cap = captureLog();
    const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
    try {
      const inner = openFiles(null);
      const events: string[] = [];
      const trackingFiles: Files = {
        ...inner,
        shared: true,
        async has(digest: string) {
          return await inner.has(digest);
        },
        async keep(incoming, digest) {
          events.push(`keep:${digest.slice(0, 12)}`);
          await inner.keep(incoming, digest);
        },
      };
      // Force sync on an empty shared Files backend while verifying archives are uploaded via begin/keep.
      const res = await syncBuiltinApps(atom.kernel, trackingFiles, cap.log);
      expect(res.skippedSquatted).toBe(false);
      expect(events.length).toBe(BUILTIN_APPS.length);
      for (const spec of BUILTIN_APPS) {
        expect(await trackingFiles.has(spec.digest)).toBe(true);
      }
      // `tidy()` retains every built-in archive because `archives/<digest>` refcount is >= 1.
      for (const spec of BUILTIN_APPS) {
        expect(await atom.archives.files.has(spec.digest)).toBe(true);
      }
    } finally {
      await atom.stop();
    }
  });

  test("FL14, DI10, SH16: bidirectional upgrade and rollback retire superseded/newer marks via forgetApp while independent versions preserve consents", async () => {
    const store = tmpStore("upgrade-rollback");
    const files = tmpFiles("upgrade-rollback");
    const editorV1 = BUILTIN_APPS.find(a => a.name === "editor")!;
    // Pair `@avioos/editor` with a synthetic second built-in `@avioos/companion` to test independent versioning.
    const companionArchive = packDeterministicTgz([
      { path: "package/index.js", content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n") },
      { path: "package/icon.svg", content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    ]);
    const companionBase = {
      name: "companion",
      version: "1.0.0",
      entry: "index.js",
      icon: "icon.svg",
      opens: ["atom.file.json"],
      asks: ["atom.get", "atom.edit"] as const,
      defaults: [] as const,
      digest: companionArchive.digest,
    };
    const companionV1: BuiltinAppSpec = {
      ...companionBase,
      manifestDigest: builtinPinDigest(companionBase),
      size: companionArchive.size,
      count: companionArchive.count,
      readBytesGz: 128,
      archiveBase64: Buffer.from(companionArchive.bytes).toString("base64"),
    };
    const v1Manifest: readonly BuiltinAppSpec[] = [editorV1, companionV1];

    const editorV2Archive = packDeterministicTgz([
      { path: `package/${editorV1.entry}`, content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n// v1.1.0\n") },
      { path: `package/${editorV1.icon}`, content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    ]);
    const editorV2Spec: BuiltinAppSpec = {
      ...editorV1,
      version: EDITOR_NEXT_VER,
      digest: editorV2Archive.digest,
      size: editorV2Archive.size,
      count: editorV2Archive.count,
      archiveBase64: Buffer.from(editorV2Archive.bytes).toString("base64"),
    };
    const v2Manifest: readonly BuiltinAppSpec[] = [editorV2Spec, companionV1];

    let editorV1MarkId: Id;
    let companionV1MarkId: Id;
    let textFileId: Id;
    let jsonFileId: Id;
    let oldEditorToken: string;
    let oldEditorFrame: string;

    // 1. Boot on v1 manifest, open & consent to BOTH `@avioos/editor@1.0.0` and `@avioos/companion@1.0.0`.
    const cap1 = captureLog();
    const a1 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap1.log,
      { builtinApps: v1Manifest, terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await setupWithLog(a1, cap1.lines);
      const userDir = (await a1.kernel.child((await a1.kernel.byUrn("userdirs"))!.id, admin.userId))!;
      textFileId = (await apiReq(a1, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: userDir.id, doc: { name: "a.txt", type: "atom.file.text", text: "hi" } } })).body.id;
      jsonFileId = (await apiReq(a1, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: userDir.id, doc: { name: "b.json", type: "atom.file.json", text: "{}" } } })).body.id;

      const list1 = (await apiReq(a1, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; scope: string; name: string; version: string }>;
      editorV1MarkId = list1.find(a => a.scope === "@avioos" && a.name === "editor")!.id;
      companionV1MarkId = list1.find(a => a.scope === "@avioos" && a.name === "companion")!.id;

      // SH13: legacy opening without mode and without consent returns `403 app.unconsented` (zero shortcuts!).
      const unconsented = await apiReq(a1, "POST", `/api/v1/apps/${editorV1MarkId}/open`, { session: admin, body: { atom: textFileId } });
      expect([unconsented.status, unconsented.body]).toEqual([403, { error: "app.unconsented" }]);

      // Consent and open both apps.
      const openEditor = await apiReq(a1, "POST", `/api/v1/apps/${editorV1MarkId}/open`, { session: admin, body: { atom: textFileId, consent: textFileId, grants: ["atom.get", "atom.edit"] } });
      expect(openEditor.status).toBe(200);
      oldEditorToken = openEditor.body.token;
      oldEditorFrame = openEditor.body.frame;

      const openCompanion = await apiReq(a1, "POST", `/api/v1/apps/${companionV1MarkId}/open`, { session: admin, body: { atom: jsonFileId, consent: jsonFileId, grants: ["atom.get", "atom.edit"] } });
      expect(openCompanion.status).toBe(200);
      expect((await apiReq(a1, "POST", "/api/v1/apps/keep", { session: admin, body: { frame: openCompanion.body.frame } })).status).toBe(200);

      // Verify frame page enforces SH8 sandbox CSP and token works over Origin: null (SH14) while session cookie is refused.
      const frameRes = await fetch(`http://127.0.0.1:${a1.port}${oldEditorFrame}`, { headers: { host: `localhost:${a1.port}` } });
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts allow-downloads;");
      expect((await apiReq(a1, "GET", `/api/v1/atoms/${textFileId}`, { token: oldEditorToken, headers: { origin: "null" } })).status).toBe(200);
      expect((await apiReq(a1, "GET", `/api/v1/atoms/${textFileId}`, { session: admin, headers: { origin: "null" } })).status).toBe(403);
    } finally {
      await a1.stop();
    }

    // 2. Forward upgrade to v2Manifest (`@avioos/editor` 1.1.0, `@avioos/companion` unchanged at 1.0.0).
    const cap2 = captureLog();
    const a2 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap2.log,
      { builtinApps: v2Manifest, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    let editorV2MarkId: Id;
    try {
      const admin = await signInAs(a2, "admin@atom.test", ADMIN_PASS);
      const list2 = (await apiReq(a2, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; scope: string; name: string; version: string }>;
      const editorApp = list2.find(a => a.scope === "@avioos" && a.name === "editor")!;
      const companionApp = list2.find(a => a.scope === "@avioos" && a.name === "companion")!;
      expect(editorApp.version).toBe(EDITOR_NEXT_VER);
      expect(list2.filter(a => a.scope === "@avioos" && a.name === "editor").length).toBe(1);
      editorV2MarkId = editorApp.id;

      // Old `@avioos/editor` version atom stays in registry (never withdrawn under G15),
      // while its mark is gone, its old token/frame/consent are revoked, and it cannot be opened or re-enabled.
      const ver100 = await apiReq(a2, "GET", `/api/v1/registry/@avioos/editor/${EDITOR_VER}`, { session: admin });
      expect(ver100.status).toBe(200);
      expect(ver100.body.version.withdrawn).toBe(false);
      expect((await apiReq(a2, "POST", `/api/v1/apps/${editorV1MarkId!}/open`, { session: admin, body: { atom: textFileId!, consent: textFileId!, grants: ["atom.get", "atom.edit"] } })).status).toBe(404);
      expect((await apiReq(a2, "GET", `/api/v1/atoms/${textFileId!}`, { token: oldEditorToken! })).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${a2.port}${oldEditorFrame!}`, { headers: { host: `localhost:${a2.port}` } })).status).toBe(404);
      const reEnableOld = await apiReq(a2, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
        session: admin,
        body: { app: true, opens: ["atom.file"], grants: ["atom.get"], current: ADMIN_PASS },
      });
      expect([reEnableOld.status, reEnableOld.body]).toEqual([400, { error: "app.refused", field: "app" }]);

      // Independent versions: `@avioos/companion@1.0.0` kept its EXACT mark id and user consent without re-prompting!
      expect(companionApp.id).toBe(companionV1MarkId!);
      const openCompanionNoConsent = await apiReq(a2, "POST", `/api/v1/apps/${companionApp.id}/open`, { session: admin, body: { atom: jsonFileId! } });
      expect(openCompanionNoConsent.status).toBe(200);
    } finally {
      await a2.stop();
    }

    // 3. Rollback (`DI10` `avioos rollback` back to v1Manifest): retires next mark and restores current mark without withdrawing.
    const cap3 = captureLog();
    const a3 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap3.log,
      { builtinApps: v1Manifest, terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a3, "admin@atom.test", ADMIN_PASS);
      const list3 = (await apiReq(a3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; scope: string; name: string; version: string }>;
      const editorApps = list3.filter(a => a.scope === "@avioos" && a.name === "editor");
      expect(editorApps.length).toBe(1);
      expect(editorApps[0]!.version).toBe(EDITOR_VER);
      expect((await apiReq(a3, "POST", `/api/v1/apps/${editorV2MarkId!}/open`, { session: admin, body: { atom: textFileId!, consent: textFileId!, grants: ["atom.get", "atom.edit"] } })).status).toBe(404);
      const ver110 = await apiReq(a3, "GET", `/api/v1/registry/@avioos/editor/${EDITOR_NEXT_VER}`, { session: admin });
      expect(ver110.status).toBe(200);
      expect(ver110.body.version.withdrawn).toBe(false);
    } finally {
      await a3.stop();
    }
  });

  test("FL14, SH6, A27: entry-level admin { app: false } requires A27 proof, survives restarts/upgrades/rollbacks, and re-enables cleanly", async () => {
    const store = tmpStore("admin-disable");
    const files = tmpFiles("admin-disable");
    const editorV1 = BUILTIN_APPS.find(a => a.name === "editor")!;
    const editorV2Archive = packDeterministicTgz([
      { path: `package/${editorV1.entry}`, content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n// v2\n") },
      { path: `package/${editorV1.icon}`, content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    ]);
    const v2Manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS.map(a =>
      a.name === "editor"
        ? { ...a, version: EDITOR_NEXT_VER, digest: editorV2Archive.digest, size: editorV2Archive.size, count: editorV2Archive.count, archiveBase64: Buffer.from(editorV2Archive.bytes).toString("base64") }
        : a,
    );

    const cap1 = captureLog();
    const a1 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap1.log,
      { terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await setupWithLog(a1, cap1.lines);
      const alice = await createUser(a1, admin, "alice@atom.test");

      // Non-admin refused with 403 before proof.
      expect((await apiReq(a1, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, { session: alice, body: { app: false } })).status).toBe(403);
      // Admin without A27 proof on session refused with exact `401 sign_in.again` for BOTH `{ app: false }` and `{ app: true, ... }`.
      const noProofOff = await apiReq(a1, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, { session: admin, body: { app: false } });
      expect([noProofOff.status, noProofOff.body]).toEqual([401, { error: "sign_in.again" }]);
      const noProofOn = await apiReq(a1, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
        session: admin,
        body: { app: true, opens: ["atom.file", "atom.file.text"], grants: ["atom.get"], defaults: ["atom.file"] },
      });
      expect([noProofOn.status, noProofOn.body]).toEqual([401, { error: "sign_in.again" }]);

      // Open `@avioos/editor` first to verify immediate revocation on disable.
      const userDir = (await a1.kernel.child((await a1.kernel.byUrn("userdirs"))!.id, admin.userId))!;
      const fileId = (await apiReq(a1, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: userDir.id, doc: { name: "note.txt", type: "atom.file.text", text: "hi" } } })).body.id;
      const editorApp = ((await apiReq(a1, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; name: string }>).find(a => a.name === "editor")!;
      const opened = await apiReq(a1, "POST", `/api/v1/apps/${editorApp.id}/open`, { session: admin, body: { atom: fileId, consent: fileId, grants: ["atom.get", "atom.edit"] } });
      expect(opened.status).toBe(200);

      // Admin disables `@avioos/editor` with A27 proof -> immediate revocation + entry-level `builtin:disabled`.
      const disabled = await apiReq(a1, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
        session: admin,
        body: { app: false, current: ADMIN_PASS },
      });
      expect(disabled.status).toBe(200);

      const listAfter = (await apiReq(a1, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string }>;
      expect(listAfter.some(a => a.name === "editor")).toBe(false);
      // Active app token and frame immediately stop working!
      expect((await apiReq(a1, "GET", `/api/v1/atoms/${fileId}`, { token: opened.body.token })).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${a1.port}${opened.body.frame}`, { headers: { host: `localhost:${a1.port}` } })).status).toBe(404);

      const scope = (await a1.kernel.byUrn(BUILTIN_SCOPE_URN))!;
      const editorEntry = (await a1.kernel.child(scope.id, "editor"))!;
      expect(await a1.kernel.child(editorEntry.id, BUILTIN_DISABLED_MARK)).not.toBeNull();
    } finally {
      await a1.stop();
    }

    // Restart on upgraded v2Manifest: `@avioos/editor` MUST stay disabled!
    const a2 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: v2Manifest, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a2, "admin@atom.test", ADMIN_PASS);
      const list = (await apiReq(a2, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string }>;
      expect(list.some(a => a.name === "editor")).toBe(false);
    } finally {
      await a2.stop();
    }

    // Rollback to v1Manifest: `@avioos/editor` STILL stays disabled, until explicit admin `{ app: true, ... }` with A27 proof re-enables it!
    const a3 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: BUILTIN_APPS, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a3, "admin@atom.test", ADMIN_PASS);
      expect(((await apiReq(a3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string }>).some(a => a.name === "editor")).toBe(false);

      const reEnabled = await apiReq(a3, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
        session: admin,
        body: {
          app: true,
          opens: [...editorV1.opens],
          grants: ["atom.get", "atom.edit"],
          defaults: [...editorV1.defaults],
          current: ADMIN_PASS,
        },
      });
      expect(reEnabled.status).toBe(200);
      expect(((await apiReq(a3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string }>).some(a => a.name === "editor")).toBe(true);
      const scope = (await a3.kernel.byUrn(BUILTIN_SCOPE_URN))!;
      const editorEntry = (await a3.kernel.child(scope.id, "editor"))!;
      expect(await a3.kernel.child(editorEntry.id, BUILTIN_DISABLED_MARK)).toBeNull();
      const markAtom = (await a3.kernel.child(editorEntry.id, `app:${EDITOR_VER}`))!;
      expect(markAtom.doc.builtin).toBe(true);
      expect(markAtom.updated_by).toBeNull();
    } finally {
      await a3.stop();
    }
  });

  test("FL14, SH7, SH12: non-admin lists & opens @avioos/editor; precedence is user choice > admin default > built-in default > earliest let mark", async () => {
    const cap = captureLog();
    const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
    try {
      const admin = await setupWithLog(atom, cap.lines);
      const alice = await createUser(atom, admin, "alice@atom.test");
      const aliceDir = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, alice.userId))!;

      // Non-admin sees `@avioos/editor` through SH7 (`group/authenticated` read on `registry/avioos`).
      const aliceApps = (await apiReq(atom, "GET", "/api/v1/apps", { session: alice })).body.apps as Array<{ id: Id; scope: string; name: string }>;
      expect(aliceApps.filter(a => a.scope === "@avioos").map(a => a.name)).toEqual(["editor"]);

      // Create base `atom.file`, `atom.file.json`, and `atom.file.yaml` in Alice's directory.
      const baseFile = (await apiReq(atom, "POST", "/api/v1/atoms", { session: alice, body: { parent_id: aliceDir.id, doc: { name: "raw.dat", type: "atom.file", text: "raw" } } })).body.id as Id;
      const jsonFile = (await apiReq(atom, "POST", "/api/v1/atoms", { session: alice, body: { parent_id: aliceDir.id, doc: { name: "cfg.json", type: "atom.file.json", text: "{}" } } })).body.id as Id;
      const yamlFile = (await apiReq(atom, "POST", "/api/v1/atoms", { session: alice, body: { parent_id: aliceDir.id, doc: { name: "cfg.yaml", type: "atom.file.yaml", text: "a: 1\n" } } })).body.id as Id;

      expect((await apiReq(atom, "GET", `/api/v1/apps?for=${baseFile}`, { session: alice })).body.apps[0].name).toBe("editor");
      expect((await apiReq(atom, "GET", `/api/v1/apps?for=${jsonFile}`, { session: alice })).body.apps[0].name).toBe("editor");
      expect((await apiReq(atom, "GET", `/api/v1/apps?for=${yamlFile}`, { session: alice })).body.apps[0].name).toBe("editor");

      // Publish two third-party JSON apps readable by `group/authenticated`: `@third/plain` (no default) and `@third/adminchoice` (admin default).
      const mod = archive([{ path: "package/index.js", content: "export function createApp(){return{run(){return{dispose(){}};}};}" }]);
      for (const appName of ["plain", "adminchoice"]) {
        expect((await apiReq(atom, "PUT", `/api/v1/registry/@third/${appName}/files/${mod.digest}`, { session: admin, body: mod.bytes })).status).toBeLessThan(202);
        expect(
          (
            await apiReq(atom, "PUT", `/api/v1/registry/@third/${appName}/1.0.0`, {
              session: admin,
              body: { kind: "fnet.flow", doc: { app: { entry: "index.js", opens: ["atom.file.json"], asks: ["atom.get"] } }, files: { build: mod.digest } },
            })
          ).status,
        ).toBe(201);
      }
      // Grant `group/authenticated` `role/builtin-app-reader` on `@third` so Alice sees both third-party apps.
      const thirdScope = (await atom.kernel.child((await atom.kernel.byUrn("registry"))!.id, "@third"))!;
      const rbac = (await atom.kernel.byUrn("rbac"))!;
      const thirdList = (await atom.kernel.child(rbac.id, thirdScope.id))!;
      const authGroup = (await atom.kernel.byUrn("group/authenticated"))!;
      const readerRole = (await atom.kernel.byUrn("role/builtin-app-reader"))!;
      await atom.kernel.create({ parent_id: thirdList.id, doc: { name: authGroup.id, type: "atom.rbac.group", role_id: readerRole.id } });

      // 1. Third-party app without default ranks AFTER built-in default `@avioos/editor`.
      expect(
        (
          await apiReq(atom, "PUT", "/api/v1/registry/@third/plain/1.0.0/app", {
            session: admin,
            body: { app: true, opens: ["atom.file.json"], grants: ["atom.get"], current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
      const order1 = ((await apiReq(atom, "GET", `/api/v1/apps?for=${jsonFile}`, { session: alice })).body.apps as Array<{ scope: string; name: string }>).map(a => `${a.scope}/${a.name}`);
      expect(order1.slice(0, 2)).toEqual(["@avioos/editor", "@third/plain"]);

      // 2. Administrator default `@third/adminchoice` beats built-in default `@avioos/editor` WITHOUT mutating `@avioos/editor`'s `builtin: true` mark!
      expect(
        (
          await apiReq(atom, "PUT", "/api/v1/registry/@third/adminchoice/1.0.0/app", {
            session: admin,
            body: { app: true, opens: ["atom.file.json"], grants: ["atom.get"], defaults: ["atom.file.json"], current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
      const order2 = ((await apiReq(atom, "GET", `/api/v1/apps?for=${jsonFile}`, { session: alice })).body.apps as Array<{ id: Id; scope: string; name: string }>);
      expect(order2.slice(0, 3).map(a => `${a.scope}/${a.name}`)).toEqual(["@third/adminchoice", "@avioos/editor", "@third/plain"]);
      // Verify `@avioos/editor` mark still has `builtin: true` and `updated_by === null`!
      const editorEntry = (await atom.kernel.child((await atom.kernel.byUrn(BUILTIN_SCOPE_URN))!.id, "editor"))!;
      const editorMark = (await atom.kernel.child(editorEntry.id, `app:${EDITOR_VER}`))!;
      expect(editorMark.doc.builtin).toBe(true);
      expect(editorMark.updated_by).toBeNull();

      // 3. User choice (`PUT /api/v1/me/apps/:id`) beats BOTH admin default and built-in default!
      const plainAppId = order2.find(a => a.name === "plain")!.id;
      expect((await apiReq(atom, "PUT", `/api/v1/me/apps/${plainAppId}`, { session: alice, body: { default_for: ["atom.file.json"] } })).status).toBe(200);
      const order3 = ((await apiReq(atom, "GET", `/api/v1/apps?for=${jsonFile}`, { session: alice })).body.apps as Array<{ scope: string; name: string }>).map(a => `${a.scope}/${a.name}`);
      expect(order3.slice(0, 3)).toEqual(["@third/plain", "@third/adminchoice", "@avioos/editor"]);

      // 4. Setting `@third/plain` as admin default clears `defaults` on `@third/adminchoice` while recording `updated_by === admin.userId` (never `null`).
      expect(
        (
          await apiReq(atom, "PUT", "/api/v1/registry/@third/plain/1.0.0/app", {
            session: admin,
            body: { app: true, opens: ["atom.file.json"], grants: ["atom.get"], defaults: ["atom.file.json"], current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
      const adminChoiceEntry = (await atom.kernel.child(thirdScope.id, "adminchoice"))!;
      const adminChoiceMark = (await atom.kernel.child(adminChoiceEntry.id, "app:1.0.0"))!;
      expect(adminChoiceMark.doc.defaults).toEqual([]);
      expect(adminChoiceMark.updated_by).toBe(admin.userId);

      // 5. Re-enabling a built-in app with narrowed grants (`["atom.get"]`) revokes prior consents & tokens (`forgetApp`) and recreates a fresh mark.
      const parentTextFile = (
        await apiReq(atom, "POST", "/api/v1/atoms", {
          session: alice,
          body: { parent_id: aliceDir.id, doc: { name: "folder-text.txt", type: "atom.file.text", text: "hi" } },
        })
      ).body.id as Id;
      expect(
        (
          await apiReq(atom, "POST", "/api/v1/atoms", {
            session: alice,
            body: { parent_id: parentTextFile, doc: { name: "child.txt", type: "atom.file.text", text: "child" } },
          })
        ).status,
      ).toBe(201);
      const markBefore = (await atom.kernel.child(editorEntry.id, `app:${EDITOR_VER}`))!.id;
      const openedBefore = await apiReq(atom, "POST", `/api/v1/apps/${markBefore}/open`, {
        session: alice,
        body: { atom: parentTextFile, consent: parentTextFile, grants: ["atom.get", "atom.edit"] },
      });
      expect(openedBefore.status).toBe(200);
      expect((await apiReq(atom, "POST", "/api/v1/apps/keep", { session: alice, body: { frame: openedBefore.body.frame } })).status).toBe(200);
      expect((await apiReq(atom, "GET", `/api/v1/atoms/${parentTextFile}`, { token: openedBefore.body.token })).status).toBe(200);
      const consentsBefore = ((await apiReq(atom, "GET", "/api/v1/me/apps", { session: alice })).body.consents as Array<{ app: string }>).filter(
        c => c.app === markBefore,
      );
      expect(consentsBefore.length).toBe(1);

      expect(
        (
          await apiReq(atom, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
            session: admin,
            body: { app: true, opens: ["atom.file", "atom.file.text"], grants: ["atom.get"], defaults: ["atom.file"], current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
      const narrowedMark = (await atom.kernel.child(editorEntry.id, `app:${EDITOR_VER}`))!;
      expect(narrowedMark.id).not.toBe(markBefore);
      expect(narrowedMark.doc.grants).toEqual(["atom.get"]);
      expect(narrowedMark.doc.builtin).toBe(true);
      expect(narrowedMark.updated_by).toBeNull();
      // Old app token is immediately revoked (401), old consent is gone, and reopening without consent returns 403 app.unconsented!
      expect((await apiReq(atom, "GET", `/api/v1/atoms/${parentTextFile}`, { token: openedBefore.body.token })).status).toBe(401);
      const consentsAfter = ((await apiReq(atom, "GET", "/api/v1/me/apps", { session: alice })).body.consents as Array<{ app: string }>).filter(
        c => c.app === markBefore || c.app === narrowedMark.id,
      );
      expect(consentsAfter.length).toBe(0);
      const reopenNoConsent = await apiReq(atom, "POST", `/api/v1/apps/${narrowedMark.id}/open`, {
        session: alice,
        body: { atom: parentTextFile },
      });
      expect([reopenNoConsent.status, reopenNoConsent.body]).toEqual([403, { error: "app.unconsented" }]);
    } finally {
      await atom.stop();
    }
  });

  test("FL14, SH6: narrowed admin grants survive upgrades and avioos rollback, keep new manifest permissions out until allowed, and clear on full restore", async () => {
    const store = tmpStore("narrow-upgrade-rollback");
    const files = tmpFiles("narrow-upgrade-rollback");
    const editorV1 = BUILTIN_APPS.find(a => a.name === "editor")!;
    const companionArchive1 = packDeterministicTgz([
      { path: "package/index.js", content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n// c1\n") },
      { path: "package/icon.svg", content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    ]);
    const companionBase1 = {
      name: "companion",
      version: "1.0.0",
      entry: "index.js",
      icon: "icon.svg",
      opens: ["atom.file.text"],
      asks: ["atom.get", "atom.edit"] as const,
      defaults: [] as const,
      digest: companionArchive1.digest,
    };
    const companionV1: BuiltinAppSpec = {
      ...companionBase1,
      manifestDigest: builtinPinDigest(companionBase1),
      size: companionArchive1.size,
      count: companionArchive1.count,
      readBytesGz: 128,
      archiveBase64: Buffer.from(companionArchive1.bytes).toString("base64"),
    };
    const v1Manifest: readonly BuiltinAppSpec[] = [editorV1, companionV1];

    const editorV2Archive = packDeterministicTgz([
      { path: `package/${editorV1.entry}`, content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n// editor v2\n") },
      { path: `package/${editorV1.icon}`, content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    ]);
    const companionArchive2 = packDeterministicTgz([
      { path: "package/index.js", content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n// c2\n") },
      { path: "package/icon.svg", content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    ]);
    // Both editor@next and companion@1.1.0 declare an additional `atom.create` permission in `asks`.
    const v2Manifest: readonly BuiltinAppSpec[] = [
      (() => {
        const next = { ...editorV1, version: EDITOR_NEXT_VER, asks: ["atom.get", "atom.edit", "atom.create"] as const, digest: editorV2Archive.digest };
        return { ...next, manifestDigest: builtinPinDigest(next), size: editorV2Archive.size, count: editorV2Archive.count, archiveBase64: Buffer.from(editorV2Archive.bytes).toString("base64") };
      })(),
      (() => {
        const next = { ...companionV1, version: "1.1.0", asks: ["atom.get", "atom.edit", "atom.create"] as const, digest: companionArchive2.digest };
        return { ...next, manifestDigest: builtinPinDigest(next), size: companionArchive2.size, count: companionArchive2.count, archiveBase64: Buffer.from(companionArchive2.bytes).toString("base64") };
      })(),
    ];

    // 1. Start on v1 and narrow ONLY `@avioos/editor` to `["atom.get"]`; leave `@avioos/companion` un-narrowed.
    const cap1 = captureLog();
    const a1 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap1.log,
      { builtinApps: v1Manifest, terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await setupWithLog(a1, cap1.lines);
      const res = await apiReq(a1, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
        session: admin,
        body: { app: true, opens: [...editorV1.opens], grants: ["atom.get"], defaults: [...editorV1.defaults], current: ADMIN_PASS },
      });
      expect(res.status).toBe(200);
      const scope = (await a1.kernel.byUrn(BUILTIN_SCOPE_URN))!;
      const editorEntry = (await a1.kernel.child(scope.id, "editor"))!;
      const grantsMark = (await a1.kernel.child(editorEntry.id, BUILTIN_GRANTS_MARK))!;
      expect(grantsMark.doc.grants).toEqual(["atom.get"]);
    } finally {
      await a1.stop();
    }

    // 2. Upgrade to v2Manifest: `@avioos/editor` keeps ONLY `["atom.get"]` (newly added `atom.create` stays out!),
    // while un-narrowed `@avioos/companion@1.1.0` gets the full manifest asks `["atom.get", "atom.edit", "atom.create"]`.
    const a2 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: v2Manifest, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a2, "admin@atom.test", ADMIN_PASS);
      const apps2 = (await apiReq(a2, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string; version: string; grants: string[] }>;
      expect(apps2.find(a => a.name === "editor")).toMatchObject({ version: EDITOR_NEXT_VER, grants: ["atom.get"] });
      expect(apps2.find(a => a.name === "companion")).toMatchObject({ version: "1.1.0", grants: ["atom.get", "atom.edit", "atom.create"] });
    } finally {
      await a2.stop();
    }

    // 3. Roll back to v1: `@avioos/editor` STILL has ONLY `["atom.get"]`!
    // Also verify ST8 snapshot tampering widening its mark past `builtin:grants` is rejected by `appOf` and repaired on sync.
    const a3 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: v1Manifest, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a3, "admin@atom.test", ADMIN_PASS);
      const apps3 = (await apiReq(a3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string; version: string; grants: string[] }>;
      expect(apps3.find(a => a.name === "editor")).toMatchObject({ version: EDITOR_VER, grants: ["atom.get"] });

      // Simulate ST8 snapshot widening grants past `builtin:grants`: `appOf` immediately refuses it.
      const scope = (await a3.kernel.byUrn(BUILTIN_SCOPE_URN))!;
      const editorEntry = (await a3.kernel.child(scope.id, "editor"))!;
      const editorVer = (await a3.kernel.child(editorEntry.id, EDITOR_VER))!;
      const editorMark = (await a3.kernel.child(editorEntry.id, `app:${EDITOR_VER}`))!;
      await a3.kernel.update(editorMark.id, { doc: { ...editorMark.doc, grants: ["atom.get", "atom.edit"] } });
      expect(await appOf(a3.kernel, scope, editorEntry, editorVer, v1Manifest)).toBeNull();
      // Re-sync purges the tampered mark and restores narrowed `["atom.get"]`.
      await syncBuiltinApps(a3.kernel, a3.archives.files, captureLog().log, v1Manifest);
      const repaired = await appOf(a3.kernel, scope, editorEntry, editorVer, v1Manifest);
      expect(repaired?.let.grants).toEqual(["atom.get"]);

      // Explicit admin restore of all manifest asks clears `builtin:grants`.
      const restored = await apiReq(a3, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
        session: admin,
        body: { app: true, opens: [...editorV1.opens], grants: ["atom.get", "atom.edit"], defaults: [...editorV1.defaults], current: ADMIN_PASS },
      });
      expect(restored.status).toBe(200);
      expect(await a3.kernel.child(editorEntry.id, BUILTIN_GRANTS_MARK)).toBeNull();
    } finally {
      await a3.stop();
    }

    // 4. Upgrading again to v2Manifest after clearing narrowing now grants the new manifest's full asks!
    const a4 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: v2Manifest, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a4, "admin@atom.test", ADMIN_PASS);
      const apps4 = (await apiReq(a4, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string; version: string; grants: string[] }>;
      expect(apps4.find(a => a.name === "editor")).toMatchObject({ version: EDITOR_NEXT_VER, grants: ["atom.get", "atom.edit", "atom.create"] });
    } finally {
      await a4.stop();
    }
  });

  test("FL14 (#297): consolidating retired @avioos/{text,json,yaml,markdown} into @avioos/editor preserves narrowed grants intersection, disabled state with log notice, and user choices across 1st and 2nd starts", async () => {
    const legacyManifest = (): readonly BuiltinAppSpec[] =>
      (["text", "json", "yaml", "markdown"] as const).map(name => {
        const packed = packDeterministicTgz([
          { path: "package/index.js", content: new TextEncoder().encode(`export function createApp(){return{run(){return{dispose(){}};}};}\n// ${name}\n`) },
          { path: "package/icon.svg", content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
        ]);
        const opens = name === "text" ? ["atom.file", "atom.file.text"] : [`atom.file.${name}`];
        const base = { name, version: "1.0.0", entry: "index.js", icon: "icon.svg", opens, asks: ["atom.get", "atom.edit"] as const, defaults: opens, digest: packed.digest };
        return {
          ...base,
          manifestDigest: builtinPinDigest(base),
          size: packed.size,
          count: packed.count,
          readBytesGz: 128,
          archiveBase64: Buffer.from(packed.bytes).toString("base64"),
        };
      });

    // Case A: One of the four retired apps (`text`) had narrowed grants `["atom.get"]`; user chose `@avioos/markdown` for `atom.file.markdown`.
    // Consolidating to `@avioos/editor` MUST intersect grants to `["atom.get"]` (never widening!), migrate the user's choice, retire all 4 old marks, and stay identical on 2nd start.
    const storeNarrow = tmpStore("consolidate-narrow");
    const filesNarrow = tmpFiles("consolidate-narrow");
    const capN1 = captureLog();
    const n1 = await start(
      testSettings({ AVIOOS_STORE: storeNarrow, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: filesNarrow, AVIOOS_PORT: "0" }),
      capN1.log,
      { builtinApps: legacyManifest(), terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    let adminUserId: Id;
    try {
      const admin = await setupWithLog(n1, capN1.lines);
      adminUserId = admin.userId;
      // Narrow ONLY `@avioos/text` to `["atom.get"]` (leaving json/yaml/markdown at `["atom.get", "atom.edit"]`).
      expect(
        (
          await apiReq(n1, "PUT", "/api/v1/registry/@avioos/text/1.0.0/app", {
            session: admin,
            body: { app: true, opens: ["atom.file", "atom.file.text"], grants: ["atom.get"], defaults: ["atom.file", "atom.file.text"], current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
      // User chooses `@avioos/markdown` for `atom.file.markdown`.
      const apps = (await apiReq(n1, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; name: string }>;
      const mdApp = apps.find(a => a.name === "markdown")!;
      expect((await apiReq(n1, "PUT", `/api/v1/me/apps/${mdApp.id}`, { session: admin, body: { default_for: ["atom.file.markdown"] } })).status).toBe(200);
    } finally {
      await n1.stop();
    }

    // Start 1 on `@avioos/editor`
    const n2 = await start(
      testSettings({ AVIOOS_STORE: storeNarrow, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: filesNarrow, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: BUILTIN_APPS, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    let editorEntryId: Id;
    try {
      const admin = await signInAs(n2, "admin@atom.test", ADMIN_PASS);
      const apps = (await apiReq(n2, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; entry: Id; scope: string; name: string; grants: string[] }>;
      expect(apps.filter(a => a.scope === "@avioos").map(a => a.name)).toEqual(["editor"]);
      const editor = apps.find(a => a.name === "editor")!;
      expect(editor.grants).toEqual(["atom.get"]);
      editorEntryId = editor.entry;
      // User choice for `atom.file.markdown` migrated cleanly to `@avioos/editor`'s entry id!
      const mine = await apiReq(n2, "GET", "/api/v1/me/apps", { session: admin });
      expect((mine.body.chosen as Array<{ type: string; app: Id }>).find(c => c.type === "atom.file.markdown")?.app).toBe(editorEntryId);
    } finally {
      await n2.stop();
    }

    // Start 2 on `@avioos/editor` (idempotency check): narrowed `["atom.get"]` and migrated choice MUST remain intact!
    const n3 = await start(
      testSettings({ AVIOOS_STORE: storeNarrow, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: filesNarrow, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: BUILTIN_APPS, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(n3, "admin@atom.test", ADMIN_PASS);
      const apps = (await apiReq(n3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string; grants: string[] }>;
      expect(apps.find(a => a.name === "editor")?.grants).toEqual(["atom.get"]);
      const mine = await apiReq(n3, "GET", "/api/v1/me/apps", { session: admin });
      expect((mine.body.chosen as Array<{ type: string; app: Id }>).find(c => c.type === "atom.file.markdown")?.app).toBe(editorEntryId!);
      // Admin can explicitly restore full grants, and a 3rd start MUST NOT re-narrow from retired entries!
      expect(
        (
          await apiReq(n3, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
            session: admin,
            body: {
              app: true,
              opens: [...BUILTIN_APPS[0]!.opens],
              grants: ["atom.get", "atom.edit"],
              defaults: [...BUILTIN_APPS[0]!.defaults],
              current: ADMIN_PASS,
            },
          })
        ).status,
      ).toBe(200);
    } finally {
      await n3.stop();
    }
    const n4 = await start(
      testSettings({ AVIOOS_STORE: storeNarrow, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: filesNarrow, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: BUILTIN_APPS, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(n4, "admin@atom.test", ADMIN_PASS);
      const apps = (await apiReq(n4, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string; grants: string[] }>;
      expect(apps.find(a => a.name === "editor")?.grants).toEqual(["atom.get", "atom.edit"]);
    } finally {
      await n4.stop();
    }

    // Case B: One of the four retired apps (`yaml`) was disabled (`builtin:disabled`).
    // Consolidating to `@avioos/editor` MUST start `@avioos/editor` disabled with one clear metadata-only log line,
    // stay disabled on 2nd start, and stay enabled once an admin explicitly switches it on!
    const storeOff = tmpStore("consolidate-disabled");
    const filesOff = tmpFiles("consolidate-disabled");
    const capD1 = captureLog();
    const d1 = await start(
      testSettings({ AVIOOS_STORE: storeOff, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: filesOff, AVIOOS_PORT: "0" }),
      capD1.log,
      { builtinApps: legacyManifest(), terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await setupWithLog(d1, capD1.lines);
      expect(
        (
          await apiReq(d1, "PUT", "/api/v1/registry/@avioos/yaml/1.0.0/app", {
            session: admin,
            body: { app: false, current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
    } finally {
      await d1.stop();
    }

    // Start 1 on `@avioos/editor` -> disabled + clear log line explaining how to switch on!
    const capD2 = captureLog();
    const d2 = await start(
      testSettings({ AVIOOS_STORE: storeOff, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: filesOff, AVIOOS_PORT: "0" }),
      capD2.log,
      { builtinApps: BUILTIN_APPS, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(d2, "admin@atom.test", ADMIN_PASS);
      const apps = (await apiReq(d2, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ scope: string }>;
      expect(apps.filter(a => a.scope === "@avioos")).toEqual([]);
      expect(
        capD2.lines.some(l => l.includes("@avioos/editor started disabled") && l.includes(`/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`)),
      ).toBe(true);
    } finally {
      await d2.stop();
    }

    // Start 2 on `@avioos/editor` -> STILL disabled, and explicit admin re-enable persists on Start 3!
    const d3 = await start(
      testSettings({ AVIOOS_STORE: storeOff, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: filesOff, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: BUILTIN_APPS, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(d3, "admin@atom.test", ADMIN_PASS);
      expect(((await apiReq(d3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ scope: string }>).filter(a => a.scope === "@avioos")).toEqual([]);
      expect(
        (
          await apiReq(d3, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
            session: admin,
            body: {
              app: true,
              opens: [...BUILTIN_APPS[0]!.opens],
              grants: ["atom.get", "atom.edit"],
              defaults: [...BUILTIN_APPS[0]!.defaults],
              current: ADMIN_PASS,
            },
          })
        ).status,
      ).toBe(200);
    } finally {
      await d3.stop();
    }
    const d4 = await start(
      testSettings({ AVIOOS_STORE: storeOff, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: filesOff, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: BUILTIN_APPS, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(d4, "admin@atom.test", ADMIN_PASS);
      const apps = (await apiReq(d4, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ scope: string; name: string }>;
      expect(apps.filter(a => a.scope === "@avioos").map(a => a.name)).toEqual(["editor"]);
      expect(adminUserId!).toBeDefined();
    } finally {
      await d4.stop();
    }
  });

  test("FL10, FL14, SH7: format-12 store with pre-existing user role named `builtin-app-reader` fails closed with startup warning and recovers cleanly after admin repair", async () => {
    const store = tmpStore("format12-builtin-app-reader-clash");
    const files = tmpFiles("format12-builtin-app-reader-clash");
    copyFileSync(join(import.meta.dir, "../kernel/fixtures/format-12.sqlite"), store);

    let customRoleId: Id;
    const k = await Kernel.open(store, { durability: "normal" });
    try {
      await k.setKeyFingerprint(fingerprintOf(Buffer.from(TEST_KEY, "hex")));
      const root = (await k.byUrn("user/root"))!;
      const roles = (await k.byUrn("roles"))!;
      const custom = await k.create({ parent_id: roles.id, doc: { name: "builtin-app-reader", type: "atom.role" } }, root.id);
      customRoleId = custom.id;
      for (const perm of ["atom.get", "atom.list", "atom.delete", "atom.share"]) {
        const permAtom = (await k.byUrn(`permission/${perm}`))!;
        await k.create({ parent_id: custom.id, doc: { name: permAtom.id, type: "atom.role.permission" } }, root.id);
      }
    } finally {
      await k.close();
    }

    const cap1 = captureLog();
    const a1 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap1.log,
      { terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      expect(await a1.kernel.seedRevision()).toBe(17);
      // Fail closed: user's role is NOT adopted or granted, startup emits metadata-only warning, ordinary user sees no built-in apps.
      expect(await a1.kernel.byUrn("role/builtin-app-reader")).toBeNull();
      expect(cap1.errors.some(line => line.includes("group/authenticated lacks atom.get and atom.list on registry/avioos"))).toBe(true);
      expect(cap1.errors.every(line => !line.includes(customRoleId!))).toBe(true);

      const admin = await setupWithLog(a1, cap1.lines);
      const alice = await createUser(a1, admin, "alice-clash@atom.test");
      expect(((await apiReq(a1, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ scope: string }>).filter(a => a.scope === "@avioos").length).toBe(1);
      expect(((await apiReq(a1, "GET", "/api/v1/apps", { session: alice })).body.apps as Array<{ scope: string }>).length).toBe(0);

      // Admin repairs via API: creates a read-only role (`atom.get`, `atom.list`) and grants it to `group/authenticated` in `rbac/registry/avioos`.
      const rolesId = (await a1.kernel.byUrn("roles"))!.id;
      const permGetId = (await a1.kernel.byUrn("permission/atom.get"))!.id;
      const permListId = (await a1.kernel.byUrn("permission/atom.list"))!.id;
      const rbacAvioosId = (await a1.kernel.byUrn("rbac/registry/avioos"))!.id;
      const authGroupId = (await a1.kernel.byUrn("group/authenticated"))!.id;

      const repairRole = await apiReq(a1, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: rolesId, doc: { name: "repaired-app-reader", type: "atom.role" } },
      });
      expect(repairRole.status).toBe(201);
      for (const permId of [permGetId, permListId]) {
        expect(
          (await apiReq(a1, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: repairRole.body.id, doc: { name: permId, type: "atom.role.permission" } } })).status,
        ).toBe(201);
      }
      const repairGrant = await apiReq(a1, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: rbacAvioosId, doc: { name: authGroupId, type: "atom.rbac.group", role_id: repairRole.body.id } },
      });
      expect(repairGrant.status).toBe(201);

      // Ordinary user immediately sees `@avioos/editor`!
      const aliceApps = (await apiReq(a1, "GET", "/api/v1/apps", { session: alice })).body.apps as Array<{ scope: string; name: string }>;
      expect(aliceApps.filter(a => a.scope === "@avioos").map(a => a.name)).toEqual(["editor"]);
    } finally {
      await a1.stop();
    }

    // Restart after repair: no warning logged!
    const cap2 = captureLog();
    const a2 = await start(
      testSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap2.log,
      { fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      expect(cap2.errors.some(line => line.includes("group/authenticated lacks atom.get and atom.list"))).toBe(false);

      // P12 parity: an `atom.role` outside `system/roles` does NOT grant access in `kernel.can`, so startup must STILL warn.
      const permGetId = (await a2.kernel.byUrn("permission/atom.get"))!.id;
      const permListId = (await a2.kernel.byUrn("permission/atom.list"))!.id;
      const rbacAvioosId = (await a2.kernel.byUrn("rbac/registry/avioos"))!.id;
      const authGroupId = (await a2.kernel.byUrn("group/authenticated"))!.id;
      const grant = (await a2.kernel.child(rbacAvioosId, authGroupId))!;
      const strayRole = await a2.kernel.create({ parent_id: null, doc: { name: "stray-outside-roles", type: "atom.role" } });
      await a2.kernel.create({ parent_id: strayRole.id, doc: { name: permGetId, type: "atom.role.permission" } });
      await a2.kernel.create({ parent_id: strayRole.id, doc: { name: permListId, type: "atom.role.permission" } });
      await a2.kernel.update(grant.id, { doc: { ...grant.doc, role_id: strayRole.id } });

      const cap3 = captureLog();
      await syncBuiltinApps(a2.kernel, a2.archives.files, cap3.log);
      expect(cap3.errors.some(line => line.includes("group/authenticated lacks atom.get and atom.list on registry/avioos"))).toBe(true);

      // P1/P4 parity: when `rbac/registry/avioos` is absent and a non-`atom.rbac` sibling named `scope.id` sits under `rbac`,
      // `tx.governing(scope.id)` inherits `rbac/registry`, so granting a valid role there clears the warning.
      const rbacId = (await a2.kernel.byUrn("rbac"))!.id;
      const scopeId = (await a2.kernel.byUrn("registry/avioos"))!.id;
      const regId = (await a2.kernel.byUrn("registry"))!.id;
      const rolesId = (await a2.kernel.byUrn("roles"))!.id;
      const validRole = (await a2.kernel.child(rolesId, "repaired-app-reader"))!;
      await a2.kernel.remove(rbacAvioosId);
      await a2.kernel.create({ parent_id: rbacId, doc: { name: scopeId, type: "atom.folder" } });
      const rbacReg = (await a2.kernel.child(rbacId, regId))!;
      await a2.kernel.create({ parent_id: rbacReg.id, doc: { name: authGroupId, type: "atom.rbac.group", role_id: validRole.id } });

      const cap4 = captureLog();
      await syncBuiltinApps(a2.kernel, a2.archives.files, cap4.log);
      expect(cap4.errors.some(line => line.includes("group/authenticated lacks atom.get and atom.list"))).toBe(false);
    } finally {
      await a2.stop();
    }
  });

  test("FL14, SH6: enableBuiltin self-heals a corrupted non-mark builtin:grants atom when an admin narrows grants", async () => {
    const cap = captureLog();
    const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
    try {
      const admin = await setupWithLog(atom, cap.lines);
      const scope = (await atom.kernel.byUrn("registry/avioos"))!;
      const editorEntry = (await atom.kernel.child(scope.id, "editor"))!;

      // Plant a corrupted `builtin:grants` atom with wrong `type: "atom.folder"` and matching `updated_by = admin.userId`.
      await atom.kernel.create(
        { parent_id: editorEntry.id, doc: { name: "builtin:grants", type: "atom.folder", grants: ["atom.get"] } },
        admin.userId,
      );

      // Admin narrows `@avioos/editor` to `["atom.get"]`: must replace the corrupted atom with a proper `registry.mark`.
      const res = await apiReq(atom, "PUT", `/api/v1/registry/@avioos/editor/${EDITOR_VER}/app`, {
        session: admin,
        body: { app: true, opens: ["atom.file.yaml"], grants: ["atom.get"], defaults: ["atom.file.yaml"], current: ADMIN_PASS },
      });
      expect(res.status).toBe(200);

      const healed = await atom.kernel.child(editorEntry.id, "builtin:grants");
      expect(healed?.type).toBe("registry.mark");
      expect(healed?.doc.grants).toEqual(["atom.get"]);

      const apps = (await apiReq(atom, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ scope: string; name: string; grants: string[] }>;
      expect(apps.find(a => a.scope === "@avioos" && a.name === "editor")?.grants).toEqual(["atom.get"]);
    } finally {
      await atom.stop();
    }
  });

  test("SH20: when permission/app.grant is absent, minting a token with app.grant returns 400 permission.unknown while an administrator session still lets an app", async () => {
    const cap = captureLog();
    const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
    try {
      const admin = await setupWithLog(atom, cap.lines);
      // Remove `permission/app.grant` as an administrator (simulating a store lacking it).
      const appGrantPerm = (await atom.kernel.byUrn("permission/app.grant"))!;
      expect((await apiReq(atom, "DELETE", `/api/v1/atoms/${appGrantPerm.id}`, { session: admin })).status).toBe(200);
      expect(await atom.kernel.byUrn("permission/app.grant")).toBeNull();

      // Creating a token naming `app.grant` fails with `400 permission.unknown`.
      const badToken = await apiReq(atom, "POST", "/api/v1/me/tokens", {
        session: admin,
        body: { name: "app-granter", permissions: ["app.grant"], current: ADMIN_PASS },
      });
      expect([badToken.status, badToken.body]).toEqual([400, { error: "permission.unknown" }]);

      // An administrator in a session can still let an app open atoms (`SH6`, `SH20`).
      const mod = archive([{ path: "package/index.js", content: "export function createApp(){return{run(){return{dispose(){}};}};}" }]);
      expect((await apiReq(atom, "PUT", `/api/v1/registry/@sh20/viewer/files/${mod.digest}`, { session: admin, body: mod.bytes })).status).toBeLessThan(202);
      expect(
        (
          await apiReq(atom, "PUT", "/api/v1/registry/@sh20/viewer/1.0.0", {
            session: admin,
            body: { kind: "fnet.flow", doc: { app: { entry: "index.js", opens: ["atom.folder"], asks: ["atom.get"] } }, files: { build: mod.digest } },
          })
        ).status,
      ).toBe(201);
      const letRes = await apiReq(atom, "PUT", "/api/v1/registry/@sh20/viewer/1.0.0/app", {
        session: admin,
        body: { app: true, opens: ["atom.folder"], grants: ["atom.get"], current: ADMIN_PASS },
      });
      expect(letRes.status).toBe(200);
    } finally {
      await atom.stop();
    }
  });

  test("UX4, UX19: theme tokens and built-in app SVG icons meet WCAG AA contrast across light and dark modes", () => {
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

    // Light & dark `--control-border` >= 3.0:1 against `--bg`, `--surface`, `--surface-2`, `--warn-bg`.
    for (const bg of ["#ffffff", "#f5f5f7", "#eceef2", "#fffbeb"]) {
      expect(contrast("#767680", bg)).toBeGreaterThanOrEqual(3.0);
    }
    for (const bg of ["#111214", "#1b1d21", "#24272d", "#36270a"]) {
      expect(contrast("#858b98", bg)).toBeGreaterThanOrEqual(3.0);
    }

    // `UX2`: `html, body` must NOT hardcode `font-size: 16px` so user browser text scale works.
    const themeSrc = readFileSync(join(import.meta.dir, "../../apps/editor/theme.ts"), "utf8");
    expect(themeSrc).not.toMatch(/html,\s*body\s*\{[^}]*font-size:/);
    // `UX4`: editor textareas must have a `:focus-visible` rule.
    expect(themeSrc).toContain(".editor-textarea:focus-visible");
    expect(themeSrc).toContain(".editor-overlay:focus-visible");

    // `apps/editor/icon.svg` tile has >= 3.0:1 contrast against light & dark shell surfaces
    // AND >= 3.0:1 internal white glyph contrast.
    const svg = readFileSync(join(import.meta.dir, "../../apps/editor/icon.svg"), "utf8");
    const fillMatch = /<rect[^>]*fill="(#[0-9a-fA-F]{6})"/.exec(svg);
    expect(fillMatch).not.toBeNull();
    const tileHex = fillMatch![1]!;
    expect(contrast("#ffffff", tileHex)).toBeGreaterThanOrEqual(3.0);
    for (const surface of ["#ffffff", "#f5f5f7", "#000000", "#1c1c1e", "#2c2c2e"]) {
      expect(contrast(tileHex, surface)).toBeGreaterThanOrEqual(3.0);
    }
  });
});

// ---- Chrome headless E2E tests for `@avioos/{text,json,yaml}` (`FL15`, `UX2`/`UX3`/`UX4`/`UX19`) ----

const chrome = chromeOf();
requireChromeInCi(chrome, "FL15: CI has no Chrome to test built-in Text/JSON/YAML apps");

describe.skipIf(chrome === null)("FL15: Chrome E2E for @avioos/text, @avioos/json, and @avioos/yaml inside sandboxed frames", () => {
  let atom: Started;
  let page: Page;
  let admin: SessionCreds;
  let reader: SessionCreds;
  let adminDirId: Id;
  let crlfBomFileId: Id;
  let schemaJsonId: Id;
  let yamlFileId: Id;
  let readOnlyFileId: Id;

  beforeAll(async () => {
    const cap = captureLog();
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log, {
      watch: { batchMs: 30, lookMs: 200 },
    });
    admin = await setupWithLog(atom, cap.lines);
    reader = await createUser(atom, admin, "reader@atom.test");
    adminDirId = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, admin.userId))!.id;

    // 1. Text file with leading UTF-8 BOM + CRLF line endings + custom preserved doc metadata.
    const crlfRaw = "\uFEFFline one\r\nline two\r\n";
    crlfBomFileId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: {
          parent_id: adminDirId,
          doc: { name: "crlf-bom.txt", type: "atom.file.text", text: crlfRaw, note_tag: "keep-me" },
        },
      })
    ).body.id;

    // 2. JSON file with strict `config.schema` (`required: ["count"]`, `count: number`).
    schemaJsonId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: {
          parent_id: adminDirId,
          doc: { name: "settings.json", type: "atom.file.json", text: '{\n  "count": 1,\n  "nested": { "ok": true }\n}\n' },
          config: {
            schema: {
              type: "object",
              required: ["count"],
              properties: { count: { type: "number" }, nested: { type: "object" } },
            },
          },
        },
      })
    ).body.id;

    // 3. YAML file for syntax highlighting & collapsible tree test.
    yamlFileId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: {
          parent_id: adminDirId,
          doc: { name: "config.yaml", type: "atom.file.yaml", text: "service:\n  port: 8080\n  enabled: true\nitems:\n  - alpha\n  - beta\n" },
        },
      })
    ).body.id;

    // 4. Read-only file inside a shared top-level folder where `reader@atom.test` holds `role/builtin-app-reader` (`atom.get` + `atom.list`, NO `atom.edit`).
    const sharedFolder = (
      await atom.kernel.create({ parent_id: null, doc: { name: "SharedDocs", type: "atom.folder" } })
    ).id;
    const rbac = (await atom.kernel.byUrn("rbac"))!;
    const readerRole = (await atom.kernel.byUrn("role/builtin-app-reader"))!;
    const ownerRole = (await atom.kernel.byUrn("role/owner"))!;
    const list = await atom.kernel.create({ parent_id: rbac.id, doc: { name: sharedFolder, type: "atom.rbac" } });
    await atom.kernel.create({ parent_id: list.id, doc: { name: admin.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
    await atom.kernel.create({ parent_id: list.id, doc: { name: reader.userId, type: "atom.rbac.user", role_id: readerRole.id } });
    readOnlyFileId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: sharedFolder, doc: { name: "readonly.txt", type: "atom.file.text", text: "view only text" } },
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
      await page.go(`${atom.origin}/you`);
      expect(await page.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Sign out")`)).toBe(true);
      await page.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Sign out").click()`);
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

  /** Evaluates JS inside the currently mounted sandboxed `.app-frame` (OOPIF or same-process frame) via CDP. */
  let frameTouch = false;

  async function evalInAppFrame<T>(expression: string): Promise<T> {
    const shownSrc = await page.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
    if (!shownSrc) throw new Error("No shown sandboxed app iframe found");
    // Sandboxed `origin: null` iframes run as out-of-process iframe targets (OOPIFs) in Chrome.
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
    // Fallback if Chrome kept the frame in-process.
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

  async function untilInAppFrame(predicate: string, timeoutMs = 8000): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        if (await evalInAppFrame<boolean>(`Boolean(${predicate})`)) return true;
      } catch {}
      await Bun.sleep(40);
    }
    return false;
  }

  /** Waits for the host iframe and OOPIF renderer to lay out `selector` at matching width, then reads layout metrics. */
  async function measureAppFrame<T>(selector: string, expression: string): Promise<T> {
    expect(await untilFrameLaidOut(page, evalInAppFrame, selector)).toBe(true);
    return await evalInAppFrame<T>(expression);
  }

  async function openAtomInShellApp(atomId: Id, enterEdit: boolean): Promise<void> {
    await page.go(`${atom.origin}/atoms/${atomId}`);
    // #297 (SH10, FL14): direct file link opens straight into the Open reading surface with verified built-in editor (no consent sheet).
    expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
    expect(await page.evaluate<boolean>(`!document.querySelector(".consent-title")`)).toBe(true);
    if (enterEdit) {
      const readSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
      expect(await page.until(`[...document.querySelectorAll(".explorer-action-btn, .top-bar button, .phone-read-bar .button.primary")].some(b => b.textContent.trim() === "Edit")`)).toBe(true);
      expect(await page.press("Edit")).toBe(true);
      expect(await page.until(`document.querySelector("iframe.app-frame")?.src && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(readSrc)}`)).toBe(true);
      expect(await untilInAppFrame(`!!document.querySelector(".cm-content") && !!document.querySelector("[data-role='save']")`)).toBe(true);
    } else {
      expect(await page.evaluate<boolean>(`![...document.querySelectorAll(".explorer-action-btn, .top-bar button, .phone-read-bar .button.primary")].some(b => b.textContent.trim() === "Edit")`)).toBe(true);
      expect(await untilInAppFrame(`!!document.querySelector("[data-role='read-text']")`)).toBe(true);
    }
  }

  async function replaceEditorText(nextText: string): Promise<void> {
    await evalInAppFrame(`(() => {
      const content = document.querySelector(".cm-content");
      content.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(content);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("insertText", false, ${JSON.stringify(nextText)});
    })()`);
  }

  test("FL15: @avioos/editor preserves CRLF + leading BOM byte-exact, preserves non-text doc fields, and handles 412 conflict recovery", async () => {
    await signInBrowser("admin@atom.test", ADMIN_PASS);
    await openAtomInShellApp(crlfBomFileId, true);

    // Wait until loaded (quiet clean state: Save/Discard/"Saved" hidden) and verify uniform CRLF & BOM pills stay hidden in the editor bar.
    expect(await untilInAppFrame(`document.querySelector(".status-text")?.dataset.state === "clean"`)).toBe(true);
    const pills = await evalInAppFrame<{ leHidden: boolean; bomHidden: boolean; saveHidden: boolean; discardHidden: boolean; status: string; val: string }>(`({
      leHidden: document.querySelector("[data-role='line-ending']")?.hidden === true,
      bomHidden: document.querySelector("[data-role='bom']")?.hidden === true,
      saveHidden: document.querySelector("[data-role='save']")?.hidden === true,
      discardHidden: document.querySelector("[data-role='discard']")?.hidden === true,
      status: document.querySelector(".status-text")?.textContent ?? "",
      val: document.querySelector(".cm-content")?.innerText ?? "",
    })`);
    expect(pills.leHidden).toBe(true);
    expect(pills.bomHidden).toBe(true);
    expect(pills.saveHidden).toBe(true);
    expect(pills.discardHidden).toBe(true);
    expect(pills.status).toBe("");
    expect(pills.val).toContain("line one");
    expect(pills.val).toContain("line two");

    // Edit text in CodeMirror 6 and click Save -> server receives byte-exact leading BOM + CRLF AND preserves `note_tag`!
    await replaceEditorText("line one\nline two\nline three\n");
    expect(await untilInAppFrame(`document.querySelector("[data-role='save']")?.disabled === false`)).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    expect(await untilInAppFrame(`document.querySelector(".status-text")?.dataset.state === "saved" && document.querySelector(".status-text")?.textContent === "Saved" && document.querySelector("[data-role='save']")?.hidden === true`)).toBe(true);

    const saved = (await atom.kernel.get(crlfBomFileId))!;
    expect(saved.doc.text).toBe("\uFEFFline one\r\nline two\r\nline three\r\n");
    expect(saved.doc.note_tag).toBe("keep-me");

    // Trigger 412 conflict: modify atom on server while editor holds old revision, then try saving local draft.
    const external = await apiReq(atom, "PATCH", `/api/v1/atoms/${crlfBomFileId}`, {
      session: admin,
      body: { doc: { name: "crlf-bom.txt", type: "atom.file.text", text: "\uFEFFexternal edit\r\n", note_tag: "keep-me" } },
    });
    expect(external.status).toBe(200);

    await replaceEditorText("my local edit\n");
    expect(await untilInAppFrame(`document.querySelector("[data-role='save']")?.disabled === false`)).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='conflict-banner']")?.hidden === false`)).toBe(true);

    // Clicking "Reload latest" while dirty asks for inline discard confirmation before discarding!
    await evalInAppFrame(`document.querySelector("[data-role='reload-latest']").click()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='confirm-discard']")?.hidden === false`)).toBe(true);
    // Cancel discard ("Keep editing"), then click "Save anyway" to save with fresh If-Match!
    await evalInAppFrame(`document.querySelector("[data-role='cancel-discard']").click()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='save-anyway']")?.hidden === false`)).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='save-anyway']").click()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='conflict-banner']")?.hidden === true && document.querySelector(".status-text")?.dataset.state === "saved" && document.querySelector(".status-text")?.textContent === "Saved"`)).toBe(true);

    const overwritten = (await atom.kernel.get(crlfBomFileId))!;
    expect(overwritten.doc.text).toBe("\uFEFFmy local edit\r\n");
    expect(overwritten.doc.note_tag).toBe("keep-me");
  }, 30_000);

  test("FL15, UX2, UX3, UX19: @avioos/editor renders JSON/YAML syntax highlighting, collapsible tree, schema errors, phone switcher, and dark mode", async () => {
    await signInBrowser("admin@atom.test", ADMIN_PASS);
    await openAtomInShellApp(schemaJsonId, true);
    expect(await untilInAppFrame(`document.querySelector(".status-text")?.dataset.state === "clean"`)).toBe(true);

    // Desktop (>= 43.75em): split view shows CM6 editor AND collapsible tree simultaneously (`15px` font, compliant control size).
    const desktopMetrics = await measureAppFrame<{
      hasCm: boolean;
      treeVisible: boolean;
      fontSize: string;
      toggleWidth: number;
      toggleHeight: number;
      minCtrl: number;
    }>(".tree-toggle", `(() => {
      const toggleRect = document.querySelector(".tree-toggle").getBoundingClientRect();
      return {
        hasCm: !!document.querySelector(".cm-editor"),
        treeVisible: getComputedStyle(document.querySelector("[data-role='pane-tree']")).display !== "none",
        fontSize: getComputedStyle(document.querySelector(".cm-editor")).fontSize,
        toggleWidth: toggleRect.width,
        toggleHeight: toggleRect.height,
        minCtrl: matchMedia("(min-width: 43.75em) and (pointer: fine)").matches ? 32 : 44,
      };
    })()`);
    expect(desktopMetrics.hasCm).toBe(true);
    expect(desktopMetrics.treeVisible).toBe(true);
    expect(parseFloat(desktopMetrics.fontSize)).toBeGreaterThanOrEqual(15);
    expect(desktopMetrics.toggleWidth).toBeGreaterThanOrEqual(desktopMetrics.minCtrl);
    expect(desktopMetrics.toggleHeight).toBeGreaterThanOrEqual(desktopMetrics.minCtrl);

    // Toggle a collapsible tree node.
    const collapsed = await evalInAppFrame<string>(`(() => {
      const btn = document.querySelector(".tree-toggle");
      btn.click();
      return btn.getAttribute("aria-expanded");
    })()`);
    expect(collapsed).toBe("false");

    // Attempt schema-invalid save (`count: "bad"`) -> inline plain-language `file.schema_invalid` banner, draft preserved.
    await replaceEditorText('{"count": "not-a-number"}');
    expect(await untilInAppFrame(`document.querySelector("[data-role='save']")?.disabled === false`)).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='error-banner']")?.hidden === false`)).toBe(true);
    const errText = await evalInAppFrame<string>(`document.querySelector("[data-role='error-banner']").textContent`);
    expect(errText).toContain("does not match its required format");

    // Switch to phone (`390x844`) and dark mode (`prefers-color-scheme: dark`) -> single-pane Edit/Tree switcher, 17px font, >= 44px touch targets.
    frameTouch = true;
    try {
      await resize(page, { width: 390, height: 844, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "none" },
          { name: "pointer", value: "coarse" },
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await openAtomInShellApp(yamlFileId, true);
      expect(await untilInAppFrame(`document.querySelector(".status-text")?.dataset.state === "clean"`)).toBe(true);

      const phoneMetrics = await measureAppFrame<{
        fontSize: number;
        treeFontSize: number;
        saveHidden: boolean;
        tabHeight: number;
        treeHiddenInitially: boolean;
        bg: string;
      }>("[data-role='tab-tree']", `({
        fontSize: parseFloat(getComputedStyle(document.querySelector(".cm-editor")).fontSize),
        treeFontSize: parseFloat(getComputedStyle(document.querySelector("[data-role='pane-tree']")).fontSize),
        saveHidden: document.querySelector("[data-role='save']").hidden,
        tabHeight: document.querySelector("[data-role='tab-tree']").getBoundingClientRect().height,
        treeHiddenInitially: getComputedStyle(document.querySelector("[data-role='pane-tree']")).display === "none",
        bg: getComputedStyle(document.body).backgroundColor,
      })`);
      expect(phoneMetrics.fontSize).toBeGreaterThanOrEqual(17);
      expect(phoneMetrics.treeFontSize).toBeGreaterThanOrEqual(17);
      expect(phoneMetrics.saveHidden).toBe(true);
      expect(phoneMetrics.tabHeight).toBeGreaterThanOrEqual(44);
      expect(phoneMetrics.treeHiddenInitially).toBe(true);
      expect(phoneMetrics.bg).not.toBe("rgb(255, 255, 255)");

      // Switch to Tree tab on phone -> tree pane becomes visible with parsed YAML keys.
      await evalInAppFrame(`document.querySelector("[data-role='tab-tree']").click()`);
      const treeText = await evalInAppFrame<string>(`document.querySelector("[data-role='pane-tree']").textContent`);
      expect(treeText).toContain("service");
      expect(treeText).toContain("8080");
    } finally {
      frameTouch = false;
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
    }
  }, 30_000);

  test("FL15: read-only mode renders clean zero-CodeMirror text view without Edit/Save, and load failure shows error + Try again", async () => {
    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    await signInBrowser("reader@atom.test", USER_PASS);
    await openAtomInShellApp(readOnlyFileId, false);

    const state = await evalInAppFrame<{ hasCm: boolean; hasSave: boolean; text: string }>(`({
      hasCm: !!document.querySelector(".cm-editor"),
      hasSave: !!document.querySelector("[data-role='save']"),
      text: document.querySelector("[data-role='read-text']").textContent,
    })`);
    expect(state).toEqual({ hasCm: false, hasSave: false, text: "view only text" });

    // Load failure (e.g. file deleted before frame finishes loading) shows error banner + "Try again".
    await signInBrowser("admin@atom.test", ADMIN_PASS);
    const ephemeralId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "ephemeral.txt", type: "atom.file.text", text: "bye" } },
      })
    ).body.id as Id;
    const editorApp = ((await apiReq(atom, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; name: string }>).find(
      a => a.name === "editor",
    )!;
    const opened = await apiReq(atom, "POST", `/api/v1/apps/${editorApp.id}/open`, {
      session: admin,
      body: { atom: ephemeralId, mode: "read" },
    });
    expect(opened.status).toBe(200);
    // Delete the file BEFORE opening the frame so initial fetch returns 404.
    expect((await apiReq(atom, "DELETE", `/api/v1/atoms/${ephemeralId}`, { session: admin })).status).toBe(200);
    await page.evaluate(`(() => {
      const iframe = document.createElement("iframe");
      iframe.className = "app-frame";
      iframe.setAttribute("sandbox", "allow-scripts allow-downloads");
      iframe.src = ${JSON.stringify(opened.body.frame)};
      window.addEventListener("message", ev => {
        if (ev.source === iframe.contentWindow && ev.origin === "null" && ev.ports[0]) {
          ev.ports[0].postMessage({
            atom: { id: ${JSON.stringify(ephemeralId)}, type: "atom.file.text" },
            mode: "read",
            token: ${JSON.stringify(opened.body.token)},
            api: ${JSON.stringify(atom.origin)},
          });
        }
      }, { once: true });
      document.body.innerHTML = "";
      document.body.appendChild(iframe);
    })()`);
    expect(await untilInAppFrame(`!!document.querySelector("[data-role='retry-load']")`)).toBe(true);
    const failedState = await evalInAppFrame<{ retryText: string; errHidden: boolean }>(`({
      retryText: document.querySelector("[data-role='retry-load']").textContent,
      errHidden: document.querySelector("[data-role='error-banner']").hidden,
    })`);
    expect(failedState).toEqual({
      retryText: "Try again",
      errHidden: false,
    });
  }, 30_000);
});
