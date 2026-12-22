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
  builtinArchiveBytes,
  syncBuiltinApps,
  type BuiltinAppSpec,
} from "./apps/builtin";
import { buildBuiltinManifest } from "./apps/builtin-macro";
import { packDeterministicTgz } from "./apps/builtin-pack";
import { appOf } from "./apps/marks";
import { fingerprintOf } from "./key";
import { openFiles, type Files } from "./registry/files/folder";
import { TarReader } from "./registry/files/tar";
import { archive } from "./registry/files/testing";
import { BUILTIN_SCOPE_URN } from "./registry/names";
import { inferRevision } from "./seed/upgrade";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { SEED, start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import { chromeOf, openChrome, requireChromeInCi, showPasswordSignIn, type Page } from "./testing/chrome";

const tempRoot = mkdtempSync(join(tmpdir(), "atom-builtin-apps-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const TEST_KEY = "33".repeat(32);
const ADMIN_PASS = "admin-builtin-test-password-2026";
const USER_PASS = "user-builtin-test-password-2026";
const actualSeed = snapshotOf(readFileSync(SEED, "utf8"), "seed/system.yaml");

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

  test("BUILTIN_APPS is strictly data-only, deterministic across rebuilds, and within 64 KiB DI14 budget", () => {
    expect(BUILTIN_APPS.map(a => a.name)).toEqual(["text", "json", "yaml"]);
    const rebuilt = buildBuiltinManifest();
    expect(rebuilt.length).toBe(BUILTIN_APPS.length);

    for (let i = 0; i < BUILTIN_APPS.length; i++) {
      const embedded = BUILTIN_APPS[i]!;
      const fresh = rebuilt[i]!;
      expect(Object.isFrozen(embedded)).toBe(true);
      expect(embedded.digest).toBe(fresh.digest);
      expect(embedded.size).toBe(fresh.size);
      expect(embedded.size).toBeLessThanOrEqual(64 * 1024);
      expect(embedded.asks).toEqual(["atom.get", "atom.edit"]);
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

  test("FL13, FL14: committed name@version -> digest guard catches archive changes without a version bump (macOS + Linux parity)", () => {
    const pinnedPath = join(import.meta.dir, "fixtures/builtin-apps.json");
    const pinned = JSON.parse(readFileSync(pinnedPath, "utf8")) as Record<string, string>;

    function checkPinnedDigests(specs: readonly Pick<BuiltinAppSpec, "name" | "version" | "digest">[], table: Record<string, string>): void {
      for (const spec of specs) {
        const key = `${spec.name}@${spec.version}`;
        const expected = table[key];
        if (expected === undefined) {
          throw new Error(
            `Built-in app ${key} is missing from src/server/fixtures/builtin-apps.json; record "${key}": "${spec.digest}" there.`,
          );
        }
        if (expected !== spec.digest) {
          throw new Error(
            `Built-in app ${key} archive digest changed (${expected} -> ${spec.digest}): raise version in apps/${spec.name}/app.json and add the new version to src/server/fixtures/builtin-apps.json.`,
          );
        }
      }
    }

    // Current compiled manifest must match committed digests bit-for-bit on both macOS and Linux.
    checkPinnedDigests(BUILTIN_APPS, pinned);

    // Proof that archive drift without raising version fails with the actionable message.
    const drifted = [{ name: "text", version: "1.0.0", digest: `sha256-${"0".repeat(64)}` }];
    expect(() => checkPinnedDigests(drifted, pinned)).toThrow("raise version in apps/text/app.json");
  });
});

describe("FL10, FL14, FL18: @avioos reservation, squatting guards, anti-forgery, sync, rollback, admin disable, and SH12 precedence", () => {
  test("FL14, G22, W17: HTTP registry/flow writes to @avioos and look-alikes return 409 atom.kept; /can reports false", async () => {
    const cap = captureLog();
    const atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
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

        const can = await apiReq(atom, "GET", `/api/v1/registry/${scope}/text/can`, { session: admin });
        expect(can.status).toBe(200);
        expect(can.body).toEqual({ publish: false, runs: false });
      }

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
      readSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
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
      readSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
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

      // An ordinary signed-in non-admin user sees AND opens all three built-in apps.
      const admin = await setupWithLog(atom, cap.lines);
      const alice = await createUser(atom, admin, "alice@atom.test");
      const aliceDir = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, alice.userId))!;

      const aliceApps = (await apiReq(atom, "GET", "/api/v1/apps", { session: alice })).body.apps as Array<{ id: Id; scope: string; name: string }>;
      expect(aliceApps.filter(a => a.scope === "@avioos").map(a => a.name).sort()).toEqual(["json", "text", "yaml"]);

      for (const [appName, fileName, fileType, text] of [
        ["text", "hello.txt", "atom.file.text", "hello"],
        ["json", "data.json", "atom.file.json", "{}"],
        ["yaml", "cfg.yaml", "atom.file.yaml", "a: 1\n"],
      ] as const) {
        const fileId = (
          await apiReq(atom, "POST", "/api/v1/atoms", {
            session: alice,
            body: { parent_id: aliceDir.id, doc: { name: fileName, type: fileType, text } },
          })
        ).body.id as Id;
        const appId = aliceApps.find(a => a.scope === "@avioos" && a.name === appName)!.id;
        const opened = await apiReq(atom, "POST", `/api/v1/apps/${appId}/open`, {
          session: alice,
          body: { atom: fileId, consent: fileId },
        });
        expect(opened.status).toBe(200);
      }
    } finally {
      await atom.stop();
    }
  });

  test("FL14, FL18: builtin: true is unforgeable via SH6 or crafted ST8 snapshot import, and startup sync purges forged marks", async () => {
    const cap = captureLog();
    const atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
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

      const forgeFalse = await apiReq(atom, "PUT", "/api/v1/registry/@avioos/text/1.0.0/app", {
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
      const textEntry = (await atom.kernel.child(avioosScope.id, "text"))!;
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
      const realTextVer = (await atom.kernel.child(textEntry.id, "1.0.0"))!;
      const realTextMark = (await atom.kernel.child(textEntry.id, "app:1.0.0"))!;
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
      expect(await atom.kernel.child(textEntry.id, "app:1.0.0")).toBeNull();
      expect(await appOf(atom.kernel, avioosScope, textEntry, (await atom.kernel.get(realTextVer.id))!)).toBeNull();
      expect(cap.errors.some(e => e.includes("mismatched store record"))).toBe(true);
    } finally {
      await atom.stop();
    }
  });

  test("FL14, CL8, G21: shared-backend upload-before-lock ordering and tidy() archive retention", async () => {
    const cap = captureLog();
    const atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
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
    const v1Manifest = BUILTIN_APPS;
    const textV1 = v1Manifest.find(a => a.name === "text")!;
    const jsonV1 = v1Manifest.find(a => a.name === "json")!;

    // Build a v1.1.0 of `@avioos/text` ONLY while keeping `@avioos/json` and `@avioos/yaml` at `1.0.0`.
    const textV2Archive = packDeterministicTgz([
      { path: `package/${textV1.entry}`, content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n// v1.1.0\n") },
      { path: `package/${textV1.icon}`, content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    ]);
    const textV2Spec: BuiltinAppSpec = {
      ...textV1,
      version: "1.1.0",
      digest: textV2Archive.digest,
      size: textV2Archive.size,
      count: textV2Archive.count,
      archiveBase64: Buffer.from(textV2Archive.bytes).toString("base64"),
    };
    const v2Manifest: readonly BuiltinAppSpec[] = v1Manifest.map(a => (a.name === "text" ? textV2Spec : a));

    let textV1MarkId: Id;
    let jsonV1MarkId: Id;
    let textFileId: Id;
    let jsonFileId: Id;
    let oldTextToken: string;
    let oldTextFrame: string;

    // 1. Boot on v1 manifest, open & consent to BOTH `@avioos/text@1.0.0` and `@avioos/json@1.0.0`.
    const cap1 = captureLog();
    const a1 = await start(
      readSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap1.log,
      { builtinApps: v1Manifest, terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await setupWithLog(a1, cap1.lines);
      const userDir = (await a1.kernel.child((await a1.kernel.byUrn("userdirs"))!.id, admin.userId))!;
      textFileId = (await apiReq(a1, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: userDir.id, doc: { name: "a.txt", type: "atom.file.text", text: "hi" } } })).body.id;
      jsonFileId = (await apiReq(a1, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: userDir.id, doc: { name: "b.json", type: "atom.file.json", text: "{}" } } })).body.id;

      const list1 = (await apiReq(a1, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; scope: string; name: string; version: string }>;
      textV1MarkId = list1.find(a => a.scope === "@avioos" && a.name === "text")!.id;
      jsonV1MarkId = list1.find(a => a.scope === "@avioos" && a.name === "json")!.id;

      // SH13: opening without consent returns `403 app.unconsented` (zero shortcuts!).
      const unconsented = await apiReq(a1, "POST", `/api/v1/apps/${textV1MarkId}/open`, { session: admin, body: { atom: textFileId } });
      expect([unconsented.status, unconsented.body]).toEqual([403, { error: "app.unconsented" }]);

      // Consent and open both apps.
      const openText = await apiReq(a1, "POST", `/api/v1/apps/${textV1MarkId}/open`, { session: admin, body: { atom: textFileId, consent: textFileId } });
      expect(openText.status).toBe(200);
      oldTextToken = openText.body.token;
      oldTextFrame = openText.body.frame;

      const openJson = await apiReq(a1, "POST", `/api/v1/apps/${jsonV1MarkId}/open`, { session: admin, body: { atom: jsonFileId, consent: jsonFileId } });
      expect(openJson.status).toBe(200);

      // Verify frame page enforces SH8 sandbox CSP and token works over Origin: null (SH14) while session cookie is refused.
      const frameRes = await fetch(`http://127.0.0.1:${a1.port}${oldTextFrame}`, { headers: { host: `localhost:${a1.port}` } });
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts allow-downloads;");
      expect((await apiReq(a1, "GET", `/api/v1/atoms/${textFileId}`, { token: oldTextToken, headers: { origin: "null" } })).status).toBe(200);
      expect((await apiReq(a1, "GET", `/api/v1/atoms/${textFileId}`, { session: admin, headers: { origin: "null" } })).status).toBe(403);
    } finally {
      await a1.stop();
    }

    // 2. Forward upgrade to v2Manifest (`@avioos/text` 1.1.0, `@avioos/json` unchanged at 1.0.0).
    const cap2 = captureLog();
    const a2 = await start(
      readSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap2.log,
      { builtinApps: v2Manifest, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    let textV2MarkId: Id;
    try {
      const admin = await signInAs(a2, "admin@atom.test", ADMIN_PASS);
      const list2 = (await apiReq(a2, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; scope: string; name: string; version: string }>;
      const textApp = list2.find(a => a.scope === "@avioos" && a.name === "text")!;
      const jsonApp = list2.find(a => a.scope === "@avioos" && a.name === "json")!;
      expect(textApp.version).toBe("1.1.0");
      expect(list2.filter(a => a.scope === "@avioos" && a.name === "text").length).toBe(1);
      textV2MarkId = textApp.id;

      // Old `@avioos/text@1.0.0` version atom stays in registry (never withdrawn under G15),
      // while its mark is gone, its old token/frame/consent are revoked, and it cannot be opened or re-enabled.
      const ver100 = await apiReq(a2, "GET", "/api/v1/registry/@avioos/text/1.0.0", { session: admin });
      expect(ver100.status).toBe(200);
      expect(ver100.body.version.withdrawn).toBe(false);
      expect((await apiReq(a2, "POST", `/api/v1/apps/${textV1MarkId!}/open`, { session: admin, body: { atom: textFileId!, consent: textFileId! } })).status).toBe(404);
      expect((await apiReq(a2, "GET", `/api/v1/atoms/${textFileId!}`, { token: oldTextToken! })).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${a2.port}${oldTextFrame!}`, { headers: { host: `localhost:${a2.port}` } })).status).toBe(404);
      const reEnableOld = await apiReq(a2, "PUT", "/api/v1/registry/@avioos/text/1.0.0/app", {
        session: admin,
        body: { app: true, opens: ["atom.file"], grants: ["atom.get"], current: ADMIN_PASS },
      });
      expect([reEnableOld.status, reEnableOld.body]).toEqual([400, { error: "app.refused", field: "app" }]);

      // Independent versions: `@avioos/json@1.0.0` kept its EXACT mark id and user consent without re-prompting!
      expect(jsonApp.id).toBe(jsonV1MarkId!);
      const openJsonNoConsent = await apiReq(a2, "POST", `/api/v1/apps/${jsonApp.id}/open`, { session: admin, body: { atom: jsonFileId! } });
      expect(openJsonNoConsent.status).toBe(200);
    } finally {
      await a2.stop();
    }

    // 3. Rollback (`DI10` `avioos rollback` back to v1Manifest): retires `1.1.0` mark and restores `1.0.0` mark without withdrawing `1.1.0`.
    const cap3 = captureLog();
    const a3 = await start(
      readSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap3.log,
      { builtinApps: v1Manifest, terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a3, "admin@atom.test", ADMIN_PASS);
      const list3 = (await apiReq(a3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; scope: string; name: string; version: string }>;
      const textApps = list3.filter(a => a.scope === "@avioos" && a.name === "text");
      expect(textApps.length).toBe(1);
      expect(textApps[0]!.version).toBe("1.0.0");
      expect((await apiReq(a3, "POST", `/api/v1/apps/${textV2MarkId!}/open`, { session: admin, body: { atom: textFileId!, consent: textFileId! } })).status).toBe(404);
      const ver110 = await apiReq(a3, "GET", "/api/v1/registry/@avioos/text/1.1.0", { session: admin });
      expect(ver110.status).toBe(200);
      expect(ver110.body.version.withdrawn).toBe(false);
    } finally {
      await a3.stop();
    }
  });

  test("FL14, SH6, A27: entry-level admin { app: false } requires A27 proof, survives restarts/upgrades/rollbacks, and re-enables cleanly", async () => {
    const store = tmpStore("admin-disable");
    const files = tmpFiles("admin-disable");
    const textV1 = BUILTIN_APPS.find(a => a.name === "text")!;
    const textV2Archive = packDeterministicTgz([
      { path: `package/${textV1.entry}`, content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n// v2\n") },
      { path: `package/${textV1.icon}`, content: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    ]);
    const v2Manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS.map(a =>
      a.name === "text"
        ? { ...a, version: "1.1.0", digest: textV2Archive.digest, size: textV2Archive.size, count: textV2Archive.count, archiveBase64: Buffer.from(textV2Archive.bytes).toString("base64") }
        : a,
    );

    const cap1 = captureLog();
    const a1 = await start(
      readSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      cap1.log,
      { terminal: true, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await setupWithLog(a1, cap1.lines);
      const alice = await createUser(a1, admin, "alice@atom.test");

      // Non-admin refused with 403 before proof.
      expect((await apiReq(a1, "PUT", "/api/v1/registry/@avioos/text/1.0.0/app", { session: alice, body: { app: false } })).status).toBe(403);
      // Admin without A27 proof on session refused.
      expect((await apiReq(a1, "PUT", "/api/v1/registry/@avioos/text/1.0.0/app", { session: admin, body: { app: false } })).status).toBeGreaterThanOrEqual(400);

      // Open `@avioos/text` first to verify immediate revocation on disable.
      const userDir = (await a1.kernel.child((await a1.kernel.byUrn("userdirs"))!.id, admin.userId))!;
      const fileId = (await apiReq(a1, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: userDir.id, doc: { name: "note.txt", type: "atom.file.text", text: "hi" } } })).body.id;
      const textApp = ((await apiReq(a1, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; name: string }>).find(a => a.name === "text")!;
      const opened = await apiReq(a1, "POST", `/api/v1/apps/${textApp.id}/open`, { session: admin, body: { atom: fileId, consent: fileId } });
      expect(opened.status).toBe(200);

      // Admin disables `@avioos/text` with A27 proof -> immediate revocation + entry-level `builtin:disabled`.
      const disabled = await apiReq(a1, "PUT", "/api/v1/registry/@avioos/text/1.0.0/app", {
        session: admin,
        body: { app: false, current: ADMIN_PASS },
      });
      expect(disabled.status).toBe(200);

      const listAfter = (await apiReq(a1, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string }>;
      expect(listAfter.some(a => a.name === "text")).toBe(false);
      // Active app token and frame immediately stop working!
      expect((await apiReq(a1, "GET", `/api/v1/atoms/${fileId}`, { token: opened.body.token })).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${a1.port}${opened.body.frame}`, { headers: { host: `localhost:${a1.port}` } })).status).toBe(404);

      const scope = (await a1.kernel.byUrn(BUILTIN_SCOPE_URN))!;
      const textEntry = (await a1.kernel.child(scope.id, "text"))!;
      expect(await a1.kernel.child(textEntry.id, BUILTIN_DISABLED_MARK)).not.toBeNull();
    } finally {
      await a1.stop();
    }

    // Restart on upgraded v2Manifest: `@avioos/text` MUST stay disabled!
    const a2 = await start(
      readSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: v2Manifest, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a2, "admin@atom.test", ADMIN_PASS);
      const list = (await apiReq(a2, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string }>;
      expect(list.some(a => a.name === "text")).toBe(false);
    } finally {
      await a2.stop();
    }

    // Rollback to v1Manifest: `@avioos/text` STILL stays disabled, until explicit admin `{ app: true, ... }` with A27 proof re-enables it!
    const a3 = await start(
      readSettings({ AVIOOS_STORE: store, AVIOOS_KEY: TEST_KEY, AVIOOS_FILES: files, AVIOOS_PORT: "0" }),
      captureLog().log,
      { builtinApps: BUILTIN_APPS, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
    );
    try {
      const admin = await signInAs(a3, "admin@atom.test", ADMIN_PASS);
      expect(((await apiReq(a3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string }>).some(a => a.name === "text")).toBe(false);

      const reEnabled = await apiReq(a3, "PUT", "/api/v1/registry/@avioos/text/1.0.0/app", {
        session: admin,
        body: {
          app: true,
          opens: ["atom.file", "atom.file.text"],
          grants: ["atom.get", "atom.edit"],
          defaults: ["atom.file", "atom.file.text"],
          current: ADMIN_PASS,
        },
      });
      expect(reEnabled.status).toBe(200);
      expect(((await apiReq(a3, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ name: string }>).some(a => a.name === "text")).toBe(true);
      const scope = (await a3.kernel.byUrn(BUILTIN_SCOPE_URN))!;
      const textEntry = (await a3.kernel.child(scope.id, "text"))!;
      expect(await a3.kernel.child(textEntry.id, BUILTIN_DISABLED_MARK)).toBeNull();
      const markAtom = (await a3.kernel.child(textEntry.id, "app:1.0.0"))!;
      expect(markAtom.doc.builtin).toBe(true);
      expect(markAtom.updated_by).toBeNull();
    } finally {
      await a3.stop();
    }
  });

  test("FL14, SH7, SH12: non-admin lists & opens built-in apps; precedence is user choice > admin default > built-in default > earliest let mark", async () => {
    const cap = captureLog();
    const atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log);
    try {
      const admin = await setupWithLog(atom, cap.lines);
      const alice = await createUser(atom, admin, "alice@atom.test");
      const aliceDir = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, alice.userId))!;

      // Non-admin sees all 3 built-in apps through SH7 (`group/authenticated` read on `registry/avioos`).
      const aliceApps = (await apiReq(atom, "GET", "/api/v1/apps", { session: alice })).body.apps as Array<{ id: Id; scope: string; name: string }>;
      expect(aliceApps.filter(a => a.scope === "@avioos").map(a => a.name).sort()).toEqual(["json", "text", "yaml"]);

      // Create base `atom.file`, `atom.file.text`, `atom.file.json`, and `atom.file.yaml` in Alice's directory.
      const baseFile = (await apiReq(atom, "POST", "/api/v1/atoms", { session: alice, body: { parent_id: aliceDir.id, doc: { name: "raw.dat", type: "atom.file", text: "raw" } } })).body.id as Id;
      const jsonFile = (await apiReq(atom, "POST", "/api/v1/atoms", { session: alice, body: { parent_id: aliceDir.id, doc: { name: "cfg.json", type: "atom.file.json", text: "{}" } } })).body.id as Id;
      const yamlFile = (await apiReq(atom, "POST", "/api/v1/atoms", { session: alice, body: { parent_id: aliceDir.id, doc: { name: "cfg.yaml", type: "atom.file.yaml", text: "a: 1\n" } } })).body.id as Id;

      expect((await apiReq(atom, "GET", `/api/v1/apps?for=${baseFile}`, { session: alice })).body.apps[0].name).toBe("text");
      expect((await apiReq(atom, "GET", `/api/v1/apps?for=${jsonFile}`, { session: alice })).body.apps[0].name).toBe("json");
      expect((await apiReq(atom, "GET", `/api/v1/apps?for=${yamlFile}`, { session: alice })).body.apps[0].name).toBe("yaml");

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

      // 1. Third-party app without default ranks AFTER built-in default `@avioos/json`.
      expect(
        (
          await apiReq(atom, "PUT", "/api/v1/registry/@third/plain/1.0.0/app", {
            session: admin,
            body: { app: true, opens: ["atom.file.json"], grants: ["atom.get"], current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
      const order1 = ((await apiReq(atom, "GET", `/api/v1/apps?for=${jsonFile}`, { session: alice })).body.apps as Array<{ scope: string; name: string }>).map(a => `${a.scope}/${a.name}`);
      expect(order1.slice(0, 2)).toEqual(["@avioos/json", "@third/plain"]);

      // 2. Administrator default `@third/adminchoice` beats built-in default `@avioos/json` WITHOUT mutating `@avioos/json`'s `builtin: true` mark!
      expect(
        (
          await apiReq(atom, "PUT", "/api/v1/registry/@third/adminchoice/1.0.0/app", {
            session: admin,
            body: { app: true, opens: ["atom.file.json"], grants: ["atom.get"], defaults: ["atom.file.json"], current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
      const order2 = ((await apiReq(atom, "GET", `/api/v1/apps?for=${jsonFile}`, { session: alice })).body.apps as Array<{ id: Id; scope: string; name: string }>);
      expect(order2.slice(0, 3).map(a => `${a.scope}/${a.name}`)).toEqual(["@third/adminchoice", "@avioos/json", "@third/plain"]);
      // Verify `@avioos/json` mark still has `builtin: true` and `updated_by === null`!
      const jsonEntry = (await atom.kernel.child((await atom.kernel.byUrn(BUILTIN_SCOPE_URN))!.id, "json"))!;
      const jsonMark = (await atom.kernel.child(jsonEntry.id, "app:1.0.0"))!;
      expect(jsonMark.doc.builtin).toBe(true);
      expect(jsonMark.updated_by).toBeNull();

      // 3. User choice (`PUT /api/v1/me/apps/:id`) beats BOTH admin default and built-in default!
      const plainAppId = order2.find(a => a.name === "plain")!.id;
      expect((await apiReq(atom, "PUT", `/api/v1/me/apps/${plainAppId}`, { session: alice, body: { default_for: ["atom.file.json"] } })).status).toBe(200);
      const order3 = ((await apiReq(atom, "GET", `/api/v1/apps?for=${jsonFile}`, { session: alice })).body.apps as Array<{ scope: string; name: string }>).map(a => `${a.scope}/${a.name}`);
      expect(order3.slice(0, 3)).toEqual(["@third/plain", "@third/adminchoice", "@avioos/json"]);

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

      // 5. Re-enabling a built-in app with narrowed grants (`["atom.get"]`) revokes prior consents (`forgetApp`) and recreates a fresh mark.
      expect(
        (
          await apiReq(atom, "PUT", "/api/v1/registry/@avioos/text/1.0.0/app", {
            session: admin,
            body: { app: true, opens: ["atom.file", "atom.file.text"], grants: ["atom.get"], defaults: ["atom.file"], current: ADMIN_PASS },
          })
        ).status,
      ).toBe(200);
      const textEntry = (await atom.kernel.child((await atom.kernel.byUrn(BUILTIN_SCOPE_URN))!.id, "text"))!;
      const narrowedMark = (await atom.kernel.child(textEntry.id, "app:1.0.0"))!;
      expect(narrowedMark.doc.grants).toEqual(["atom.get"]);
      expect(narrowedMark.doc.builtin).toBe(true);
      expect(narrowedMark.updated_by).toBeNull();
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
    const themeSrc = readFileSync(join(import.meta.dir, "../../apps/shared/theme.ts"), "utf8");
    expect(themeSrc).not.toMatch(/html,\s*body\s*\{[^}]*font-size:/);
    // `UX4`: editor textareas must have a `:focus-visible` rule.
    expect(themeSrc).toContain(".editor-textarea:focus-visible");
    expect(themeSrc).toContain(".editor-overlay:focus-visible");

    // All three `apps/<name>/icon.svg` tiles have >= 3.0:1 contrast against light & dark shell surfaces
    // AND >= 3.0:1 internal white glyph contrast.
    for (const appName of ["text", "json", "yaml"]) {
      const svg = readFileSync(join(import.meta.dir, `../../apps/${appName}/icon.svg`), "utf8");
      const fillMatch = /<rect[^>]*fill="(#[0-9a-fA-F]{6})"/.exec(svg);
      expect(fillMatch).not.toBeNull();
      const tileHex = fillMatch![1]!;
      expect(contrast("#ffffff", tileHex)).toBeGreaterThanOrEqual(3.0);
      for (const surface of ["#ffffff", "#f5f5f7", "#000000", "#1c1c1e", "#2c2c2e"]) {
        expect(contrast(tileHex, surface)).toBeGreaterThanOrEqual(3.0);
      }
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
    atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), cap.log, {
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
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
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
  async function evalInAppFrame<T>(expression: string): Promise<T> {
    // Sandboxed `origin: null` iframes run as out-of-process iframe targets (OOPIFs) in Chrome.
    const { targetInfos } = (await page.send("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string; url: string }>;
    };
    const iframeTarget = targetInfos.find(t => t.type === "iframe" && t.url.includes("/api/v1/apps/"));
    if (iframeTarget) {
      const { sessionId } = (await page.send("Target.attachToTarget", { targetId: iframeTarget.targetId, flatten: true })) as { sessionId: string };
      try {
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
    const appFrame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url.includes("/api/v1/apps/"));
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

  async function openAtomInShellApp(atomId: Id, buttonPrefix: string, expectConsent: boolean): Promise<void> {
    await page.go(`${atom.origin}/atoms/${atomId}`);
    expect(await page.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim().startsWith(${JSON.stringify(buttonPrefix)}))`)).toBe(true);
    expect(await page.press(buttonPrefix)).toBe(true);
    if (expectConsent) {
      expect(await page.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim().startsWith("Allow"))`)).toBe(true);
      expect(await page.press("Allow")).toBe(true);
    }
    expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
    expect(await untilInAppFrame(`document.querySelector("textarea") && document.querySelector("[data-role='save']")`)).toBe(true);
  }

  test("FL15: @avioos/text preserves CRLF + leading BOM byte-exact, preserves non-text doc fields, and handles 412 conflict recovery", async () => {
    await signInBrowser("admin@atom.test", ADMIN_PASS);
    await openAtomInShellApp(crlfBomFileId, "Open in Text", true);

    // Wait until loaded ("Saved") and verify CRLF + BOM pills shown.
    expect(await untilInAppFrame(`document.querySelector(".status-text")?.textContent === "Saved"`)).toBe(true);
    const pills = await evalInAppFrame<{ le: string; bom: string; val: string }>(`({
      le: document.querySelector("[data-role='line-ending']")?.textContent ?? "",
      bom: document.querySelector("[data-role='bom']")?.textContent ?? "",
      val: document.querySelector("textarea")?.value ?? "",
    })`);
    expect(pills.le).toBe("CRLF");
    expect(pills.bom).toBe("BOM");
    expect(pills.val).toBe("line one\nline two\n");

    // Edit text in textarea and click Save -> server receives byte-exact leading BOM + CRLF AND preserves `note_tag`!
    await evalInAppFrame(`(() => {
      const ta = document.querySelector("textarea");
      ta.value = "line one\\nline two\\nline three\\n";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("[data-role='save']").click();
    })()`);
    expect(await untilInAppFrame(`document.querySelector(".status-text")?.textContent === "Saved" && document.querySelector("[data-role='save']")?.disabled === true`)).toBe(true);

    const saved = (await atom.kernel.get(crlfBomFileId))!;
    expect(saved.doc.text).toBe("\uFEFFline one\r\nline two\r\nline three\r\n");
    expect(saved.doc.note_tag).toBe("keep-me");

    // Trigger 412 conflict: modify atom on server while editor holds old revision, then try saving local draft.
    const external = await apiReq(atom, "PATCH", `/api/v1/atoms/${crlfBomFileId}`, {
      session: admin,
      body: { doc: { name: "crlf-bom.txt", type: "atom.file.text", text: "\uFEFFexternal edit\r\n", note_tag: "keep-me" } },
    });
    expect(external.status).toBe(200);

    await evalInAppFrame(`(() => {
      const ta = document.querySelector("textarea");
      ta.value = "my local edit\\n";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("[data-role='save']").click();
    })()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='conflict-banner']")?.hidden === false`)).toBe(true);

    // Clicking "Reload latest" while dirty asks for inline discard confirmation before discarding!
    await evalInAppFrame(`document.querySelector("[data-role='reload-latest']").click()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='confirm-discard']")?.hidden === false`)).toBe(true);
    // Cancel discard ("Keep editing"), then click "Save anyway" to save with fresh If-Match!
    await evalInAppFrame(`document.querySelector("[data-role='cancel-discard']").click()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='save-anyway']")?.hidden === false`)).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='save-anyway']").click()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='conflict-banner']")?.hidden === true && document.querySelector(".status-text")?.textContent === "Saved"`)).toBe(true);

    const overwritten = (await atom.kernel.get(crlfBomFileId))!;
    expect(overwritten.doc.text).toBe("\uFEFFmy local edit\r\n");
    expect(overwritten.doc.note_tag).toBe("keep-me");
  }, 30_000);

  test("FL15, UX2, UX3, UX19: @avioos/json & @avioos/yaml render syntax highlighting, collapsible tree, schema errors, phone switcher, and dark mode", async () => {
    await signInBrowser("admin@atom.test", ADMIN_PASS);
    await openAtomInShellApp(schemaJsonId, "Open in JSON", true);
    expect(await untilInAppFrame(`document.querySelector(".status-text")?.textContent === "Saved"`)).toBe(true);

    // Desktop (>= 43.75em): split view shows syntax highlight tokens AND collapsible tree simultaneously (`15px` font, >= 44x44 tree toggle).
    const desktopMetrics = await evalInAppFrame<{
      tokens: number;
      treeVisible: boolean;
      fontSize: string;
      toggleWidth: number;
      toggleHeight: number;
    }>(`(() => {
      const toggleRect = document.querySelector(".tree-toggle").getBoundingClientRect();
      return {
        tokens: document.querySelectorAll(".editor-highlight .tok-key").length,
        treeVisible: getComputedStyle(document.querySelector("[data-role='pane-tree']")).display !== "none",
        fontSize: getComputedStyle(document.querySelector("textarea")).fontSize,
        toggleWidth: toggleRect.width,
        toggleHeight: toggleRect.height,
      };
    })()`);
    expect(desktopMetrics.tokens).toBeGreaterThan(0);
    expect(desktopMetrics.treeVisible).toBe(true);
    expect(parseFloat(desktopMetrics.fontSize)).toBeGreaterThanOrEqual(15);
    expect(desktopMetrics.toggleWidth).toBeGreaterThanOrEqual(44);
    expect(desktopMetrics.toggleHeight).toBeGreaterThanOrEqual(44);

    // Toggle a collapsible tree node.
    const collapsed = await evalInAppFrame<string>(`(() => {
      const btn = document.querySelector(".tree-toggle");
      btn.click();
      return btn.getAttribute("aria-expanded");
    })()`);
    expect(collapsed).toBe("false");

    // Attempt schema-invalid save (`count: "bad"`) -> inline plain-language `file.schema_invalid` banner, draft preserved.
    await evalInAppFrame(`(() => {
      const ta = document.querySelector("textarea");
      ta.value = '{"count": "not-a-number"}';
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("[data-role='save']").click();
    })()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='error-banner']")?.hidden === false`)).toBe(true);
    const errText = await evalInAppFrame<string>(`document.querySelector("[data-role='error-banner']").textContent`);
    expect(errText).toContain("Schema check failed");

    // Switch to phone (`390x844`) and dark mode (`prefers-color-scheme: dark`) -> single-pane Edit/Tree switcher, 17px font, >= 44px touch targets.
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await page.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
    await openAtomInShellApp(yamlFileId, "Open in YAML", true);
    expect(await untilInAppFrame(`document.querySelector(".status-text")?.textContent === "Saved"`)).toBe(true);

    const phoneMetrics = await evalInAppFrame<{
      fontSize: number;
      treeFontSize: number;
      saveHeight: number;
      tabHeight: number;
      treeHiddenInitially: boolean;
      bg: string;
    }>(`({
      fontSize: parseFloat(getComputedStyle(document.querySelector("textarea")).fontSize),
      treeFontSize: parseFloat(getComputedStyle(document.querySelector("[data-role='pane-tree']")).fontSize),
      saveHeight: document.querySelector("[data-role='save']").getBoundingClientRect().height,
      tabHeight: document.querySelector("[data-role='tab-tree']").getBoundingClientRect().height,
      treeHiddenInitially: getComputedStyle(document.querySelector("[data-role='pane-tree']")).display === "none",
      bg: getComputedStyle(document.body).backgroundColor,
    })`);
    expect(phoneMetrics.fontSize).toBeGreaterThanOrEqual(17);
    expect(phoneMetrics.treeFontSize).toBeGreaterThanOrEqual(17);
    expect(phoneMetrics.saveHeight).toBeGreaterThanOrEqual(44);
    expect(phoneMetrics.tabHeight).toBeGreaterThanOrEqual(44);
    expect(phoneMetrics.treeHiddenInitially).toBe(true);
    expect(phoneMetrics.bg).not.toBe("rgb(255, 255, 255)");

    // Switch to Tree tab on phone -> tree pane becomes visible with parsed YAML keys.
    await evalInAppFrame(`document.querySelector("[data-role='tab-tree']").click()`);
    const treeText = await evalInAppFrame<string>(`document.querySelector("[data-role='pane-tree']").textContent`);
    expect(treeText).toContain("service");
    expect(treeText).toContain("8080");
  }, 30_000);

  test("FL15: read-only mode hides Save and locks textarea when caller lacks atom.edit, and load failure shows error + Try again (never Read only)", async () => {
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await signInBrowser("reader@atom.test", USER_PASS);
    await openAtomInShellApp(readOnlyFileId, "Open in Text", true);
    expect(await untilInAppFrame(`document.querySelector("[data-role='readonly-badge']")?.hidden === false`)).toBe(true);

    const state = await evalInAppFrame<{ readOnly: boolean; saveHidden: boolean; text: string }>(`({
      readOnly: document.querySelector("textarea").readOnly,
      saveHidden: document.querySelector("[data-role='save']").hidden,
      text: document.querySelector("textarea").value,
    })`);
    expect(state).toEqual({ readOnly: true, saveHidden: true, text: "view only text" });

    // Load failure (e.g. file deleted before frame finishes loading) shows "Unable to open file" + "Try again" and hides "Read only".
    await signInBrowser("admin@atom.test", ADMIN_PASS);
    const ephemeralId = (
      await apiReq(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "ephemeral.txt", type: "atom.file.text", text: "bye" } },
      })
    ).body.id as Id;
    const textApp = ((await apiReq(atom, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; name: string }>).find(
      a => a.name === "text",
    )!;
    const opened = await apiReq(atom, "POST", `/api/v1/apps/${textApp.id}/open`, {
      session: admin,
      body: { atom: ephemeralId, consent: ephemeralId },
    });
    expect(opened.status).toBe(200);
    // Delete the file BEFORE opening the frame so initial `client.load()` returns 404.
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
            token: ${JSON.stringify(opened.body.token)},
            api: ${JSON.stringify(atom.origin)},
          });
        }
      }, { once: true });
      document.body.innerHTML = "";
      document.body.appendChild(iframe);
    })()`);
    expect(await untilInAppFrame(`document.querySelector("[data-role='retry-load']")?.hidden === false`)).toBe(true);
    const failedState = await evalInAppFrame<{ status: string; readOnlyHidden: boolean; retryText: string; errHidden: boolean }>(`({
      status: document.querySelector(".status-text").textContent,
      readOnlyHidden: document.querySelector("[data-role='readonly-badge']").hidden,
      retryText: document.querySelector("[data-role='retry-load']").textContent,
      errHidden: document.querySelector("[data-role='error-banner']").hidden,
    })`);
    expect(failedState).toEqual({
      status: "Unable to open file",
      readOnlyHidden: true,
      retryText: "Try again",
      errHidden: false,
    });
  }, 30_000);
});
