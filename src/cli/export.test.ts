// CL6, CL7 (ST8): streaming NDJSON export/import and registry archive transfer tests.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { snapshotOf } from "../../contract/snapshot";
import seedText from "../../seed/system.yaml" with { type: "text" };
import { Kernel } from "../kernel/kernel";
import { FORMAT } from "../kernel/store";
import { SECRET_FOLDERS } from "../server/atoms";
import { loadSeedFresh } from "../server/seed/upgrade";
import { dispatch, type DispatchContext } from "./dispatch";
import { EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./errors";

const dirs: string[] = [];

function makeDir(prefix = "atom-export-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const silentLog = { info() {}, error() {} };
const SEED = snapshotOf(seedText as unknown as string, "seed/system.yaml");

/** Builds a valid POSIX ustar tar.gz archive holding the given files. */
function makeTarGz(files: Record<string, string>): { bytes: Buffer; digest: string; size: number; count: number } {
  const blocks: Buffer[] = [];
  const entries = Object.entries(files);
  for (const [name, content] of entries) {
    const data = Buffer.from(content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      const padded = Math.ceil(data.length / 512) * 512;
      const body = Buffer.alloc(padded, 0);
      data.copy(body);
      blocks.push(body);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  const tar = Buffer.concat(blocks);
  const gz = Buffer.from(gzipSync(tar));
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(gz);
  return { bytes: gz, digest: `sha256-${hasher.digest("hex")}`, size: gz.length, count: entries.length };
}

/** Recomputes a valid NDJSON export stream's trailer sha256 over header + atom lines. */
function rehashStream(linesWithoutTrailer: string[], count: number): string {
  const body = linesWithoutTrailer.map(l => `${l}\n`).join("");
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(body);
  const sha256 = hasher.digest("hex");
  return `${body}${JSON.stringify({ kind: "trailer", count, sha256 })}\n`;
}

function cliCtx(base: string, extra: Partial<DispatchContext> = {}): DispatchContext {
  return {
    env: {
      HOME: base,
      XDG_CONFIG_HOME: join(base, "config"),
      XDG_DATA_HOME: join(base, "data"),
      XDG_STATE_HOME: join(base, "state"),
      ...(extra.env ?? {}),
    },
    platform: "linux",
    ...extra,
  };
}

describe("CL6, CL7 (ST8): avioos export and import", () => {
  test("round-trip preserves atom IDs, revisions, metadata, seed_revision, empty W14/recoveries shells, excludes secret descendants & governedSecret grants, leaves change empty, writes no key_fingerprint, and rebuilds search", async () => {
    const dir = makeDir();
    const srcDb = join(dir, "src.sqlite");
    const dstDb = join(dir, "dst.sqlite");
    const dumpFile = join(dir, "dump.ndjson");

    const src = await Kernel.open(srcDb, { unindexed: SECRET_FOLDERS });
    await loadSeedFresh(src, SEED, silentLog);
    await src.setKeyFingerprint("a".repeat(64));

    const typesFolder = (await src.byUrn("types"))!;
    await src.create({
      parent_id: typesFolder.id,
      doc: {
        name: "note.custom",
        type: "atom.type",
        extends: "atom",
        paths: [{ name: "body", type: "string", search: true }],
      },
    });
    const rootUser = (await src.byUrn("user/root"))!;
    const rootDir = (await src.byUrn("userdir/root"))!;
    const folder = await src.create(
      {
        parent_id: rootDir.id,
        doc: { name: "İstanbul Notları", type: "atom.folder", note: "has\u0000nul" },
        config: { custom: 42 },
      },
      rootUser.id,
    );
    const note = await src.create(
      {
        parent_id: folder.id,
        doc: { name: "Café Plan", type: "note.custom", body: "emerald harbor beacon" },
      },
      rootUser.id,
    );
    const updatedNote = await src.update(
      note.id,
      { doc: { name: "Café Plan", type: "note.custom", body: "emerald harbor beacon v2" } },
      rootUser.id,
    );
    // AG12: what an agent wrote keeps the agent beside the user it acted for.
    const byAgent = await src.create({ parent_id: folder.id, doc: { name: "by an agent", type: "atom" } }, { agent: "an-agent-id1", for: rootUser.id });

    // Populate descendants in every W14 secret folder + recoveries, plus a governedSecret grant list under rbac.
    const secretChildIds: string[] = [];
    for (const urn of [...SECRET_FOLDERS, "recoveries"]) {
      const secFolder = (await src.byUrn(urn))!;
      const child = await src.create({
        parent_id: secFolder.id,
        doc: { name: `secret-item-${urn}`, type: "atom", secret: "SHOULD_NEVER_EXPORT" },
      });
      secretChildIds.push(child.id);
    }
    const rbacFolder = (await src.byUrn("rbac"))!;
    const vaultChildId = secretChildIds[SECRET_FOLDERS.indexOf("vault")]!;
    const secretGrantList = await src.create({
      parent_id: rbacFolder.id,
      doc: { name: vaultChildId, type: "atom.rbac" },
    });
    const ownerRole = (await src.byUrn("role/owner"))!;
    const secretGrant = await src.create({
      parent_id: secretGrantList.id,
      doc: { name: rootUser.id, type: "atom.rbac.user", role_id: ownerRole.id },
    });

    const expectedSeedRev = await src.seedRevision();
    await src.close();

    // Export to file with --json
    const exp = await dispatch(["export", "--store", srcDb, "--out", dumpFile, "--json"], cliCtx(dir));
    expect(exp.exitCode).toBe(EXIT_OK);
    const expJson = JSON.parse(exp.stdout) as { atoms: number; archives: number; sha256: string; out: string };
    expect(expJson.atoms).toBeGreaterThan(10);
    expect(expJson.archives).toBe(0);
    expect(expJson.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Verify 0600 file mode on --out
    const outStat = lstatSync(dumpFile);
    expect(outStat.mode & 0o777).toBe(0o600);

    // Verify NDJSON content contains NO secret values, NO secret child IDs, NO governedSecret grant list/grant.
    const rawDump = readFileSync(dumpFile, "utf8");
    expect(rawDump).not.toContain("SHOULD_NEVER_EXPORT");
    for (const sid of secretChildIds) expect(rawDump).not.toContain(sid);
    expect(rawDump).not.toContain(secretGrantList.id);
    expect(rawDump).not.toContain(secretGrant.id);

    const lines = rawDump.trimEnd().split("\n");
    const header = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(header.kind).toBe("header");
    expect(header.version).toBe(1);
    expect(header.format).toBe(FORMAT);
    expect(header.seed_revision).toBe(expectedSeedRev);
    expect(header.unindexed).toEqual([...SECRET_FOLDERS].sort());
    const trailer = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
    expect(trailer.kind).toBe("trailer");
    expect(trailer.count).toBe(lines.length - 2);
    expect(trailer.sha256).toBe(expJson.sha256);

    // Import into fresh store
    const imp = await dispatch(["import", "--store", dstDb, "--in", dumpFile, "--json"], cliCtx(dir));
    expect(imp.exitCode).toBe(EXIT_OK);
    const impJson = JSON.parse(imp.stdout) as { atoms: number; archives: number; sha256: string; store: string };
    expect(impJson.atoms).toBe(expJson.atoms);
    expect(impJson.sha256).toBe(expJson.sha256);

    // Verify imported store state
    const dst = await Kernel.open(dstDb);
    try {
      expect(await dst.seedRevision()).toBe(expectedSeedRev);
      expect(await dst.keyFingerprint()).toBeNull();
      const ch = await dst.changes();
      expect(ch.changes).toEqual([]);
      expect(ch.last).toBe(0);

      // Exact IDs, revisions, docs (including \u0000 in JSON), configs, timestamps, created_by/updated_by preserved
      const impFolder = await dst.get(folder.id);
      expect(impFolder).not.toBeNull();
      expect(impFolder!.parent_id).toBe(rootDir.id);
      expect(impFolder!.doc).toEqual(folder.doc);
      expect(impFolder!.config).toEqual({ custom: 42 });
      expect(impFolder!.created_by).toBe(rootUser.id);

      const impNote = await dst.get(updatedNote.id);
      expect(impNote).not.toBeNull();
      expect(impNote!.revision).toBe(2);
      expect(impNote!.updated_at).toBe(updatedNote.updated_at);
      expect(impNote!.doc).toEqual(updatedNote.doc);
      expect(["created_via" in impNote!, "updated_via" in impNote!]).toEqual([false, false]);
      expect(await dst.get(byAgent.id)).toEqual(byAgent);

      // Every W14 secret folder + recoveries shell exists and is empty!
      for (const urn of [...SECRET_FOLDERS, "recoveries"]) {
        const shell = await dst.byUrn(urn);
        expect(shell).not.toBeNull();
        expect((await dst.children(shell!.id)).atoms).toEqual([]);
      }
      expect(await dst.get(secretGrantList.id)).toBeNull();
      expect(await dst.get(secretGrant.id)).toBeNull();

      // Derived search indexes rebuilt (Turkish folding, accent stripping, near match, text body search, W14 exclusion)
      expect((await dst.findAs(rootUser.id, "atom.get", "istanbul")).atoms.map(a => a.id)).toContain(folder.id);
      expect((await dst.findAs(rootUser.id, "atom.get", "cafe")).atoms.map(a => a.id)).toContain(note.id);
      expect((await dst.findAs(rootUser.id, "atom.get", "harbor", 20, undefined, undefined, "text")).atoms.map(a => a.id)).toContain(note.id);
      expect((await dst.findAs(rootUser.id, "atom.get", "vault")).atoms.some(a => a.urn === "vault")).toBe(false);
    } finally {
      await dst.close();
    }
  });

  test("stdout export and stdin import round-trip cleanly", async () => {
    const dir = makeDir();
    const srcDb = join(dir, "src.sqlite");
    const dstDb = join(dir, "dst.sqlite");

    const src = await Kernel.open(srcDb);
    const a = await src.create({ parent_id: null, doc: { name: "alpha", type: "atom.folder" } });
    const b = await src.create({ parent_id: a.id, doc: { name: "beta", type: "atom" } });
    await src.close();

    const exp = await dispatch(["export", "--store", srcDb], cliCtx(dir));
    expect(exp.exitCode).toBe(EXIT_OK);
    expect(exp.stdout).toContain(`"id":"${a.id}"`);
    expect(exp.stdout).toContain(`"id":"${b.id}"`);

    const imp = await dispatch(["import", "--store", dstDb, "--in", "-"], cliCtx(dir, { stdinBytes: Buffer.from(exp.stdout, "utf8") }));
    expect(imp.exitCode).toBe(EXIT_OK);

    const dst = await Kernel.open(dstDb);
    try {
      expect((await dst.get(b.id))?.parent_id).toBe(a.id);
    } finally {
      await dst.close();
    }
  });

  test("rejects tampered stream, truncated stream, trailing garbage, newer format, non-empty target, and smuggled secret descendants", async () => {
    const dir = makeDir();
    const srcDb = join(dir, "src.sqlite");
    const dumpFile = join(dir, "dump.ndjson");

    const src = await Kernel.open(srcDb, { unindexed: SECRET_FOLDERS });
    await loadSeedFresh(src, SEED, silentLog);
    await src.close();

    const exp = await dispatch(["export", "--store", srcDb, "--out", dumpFile], cliCtx(dir));
    expect(exp.exitCode).toBe(EXIT_OK);
    const lines = readFileSync(dumpFile, "utf8").trimEnd().split("\n");

    // 1. Tampered atom line -> store.failed (sha256 mismatch)
    const tampered = [...lines];
    tampered[1] = tampered[1]!.replace('"revision":1', '"revision":2');
    const tamperedFile = join(dir, "tampered.ndjson");
    writeFileSync(tamperedFile, `${tampered.join("\n")}\n`);
    const r1 = await dispatch(["import", "--store", join(dir, "t1.sqlite"), "--in", tamperedFile, "--json"], cliCtx(dir));
    expect(r1.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r1.stderr).error).toBe("store.failed");

    // 2. Truncated (missing trailer) -> store.failed
    const truncFile = join(dir, "trunc.ndjson");
    writeFileSync(truncFile, `${lines.slice(0, -1).join("\n")}\n`);
    const r2 = await dispatch(["import", "--store", join(dir, "t2.sqlite"), "--in", truncFile, "--json"], cliCtx(dir));
    expect(r2.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r2.stderr).error).toBe("store.failed");

    // 3. Trailing garbage after trailer -> store.failed
    const garbageFile = join(dir, "garbage.ndjson");
    writeFileSync(garbageFile, `${lines.join("\n")}\n{"kind":"atom"}\n`);
    const r3 = await dispatch(["import", "--store", join(dir, "t3.sqlite"), "--in", garbageFile, "--json"], cliCtx(dir));
    expect(r3.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r3.stderr).error).toBe("store.failed");

    // 4. Newer header format -> store.too_new
    const headerObj = JSON.parse(lines[0]!) as Record<string, unknown>;
    const futureLines = [JSON.stringify({ ...headerObj, format: FORMAT + 1 }), ...lines.slice(1, -1)];
    const futureFile = join(dir, "future.ndjson");
    writeFileSync(futureFile, rehashStream(futureLines, lines.length - 2));
    const r4 = await dispatch(["import", "--store", join(dir, "t4.sqlite"), "--in", futureFile, "--json"], cliCtx(dir));
    expect(r4.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r4.stderr).error).toBe("store.too_new");

    // 5. Non-empty target store -> store.failed (leaves existing data intact)
    const nonEmptyDb = join(dir, "nonempty.sqlite");
    const existing = await Kernel.open(nonEmptyDb);
    const keepAtom = await existing.create({ parent_id: null, doc: { name: "keep-me", type: "atom" } });
    await existing.close();
    const r5 = await dispatch(["import", "--store", nonEmptyDb, "--in", dumpFile, "--json"], cliCtx(dir));
    expect(r5.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r5.stderr).error).toBe("store.failed");
    const checkExisting = await Kernel.open(nonEmptyDb);
    expect((await checkExisting.get(keepAtom.id))?.name).toBe("keep-me");
    await checkExisting.close();

    // 6. Anti-smuggling: valid SHA-256 stream smuggling a child under `vault` or `recoveries` -> store.failed
    const atomObjs = lines.slice(1, -1).map(l => JSON.parse(l) as Record<string, unknown>);
    const vaultRow = atomObjs.find(a => a.urn === "vault")!;
    const smuggledAtom = JSON.stringify({
      kind: "atom",
      id: "Smuggled0001",
      parent_id: vaultRow.id,
      doc: { name: "smuggled", type: "vault.secret" },
      config: null,
      urn: null,
      revision: 1,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      created_by: null,
      updated_by: null,
    });
    const smuggledFile = join(dir, "smuggled.ndjson");
    writeFileSync(smuggledFile, rehashStream([...lines.slice(0, -1), smuggledAtom], atomObjs.length + 1));
    const smuggledTarget = join(dir, "t6.sqlite");
    const r6 = await dispatch(["import", "--store", smuggledTarget, "--in", smuggledFile, "--json"], cliCtx(dir));
    expect(r6.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r6.stderr).error).toBe("store.failed");

    // 7. ST16 violation: NUL in name -> store.failed
    const nulAtom = JSON.stringify({
      kind: "atom",
      id: "NulName00001",
      parent_id: null,
      doc: { name: "bad\u0000name", type: "atom" },
      config: null,
      urn: null,
      revision: 1,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      created_by: null,
      updated_by: null,
    });
    const nulFile = join(dir, "nul.ndjson");
    writeFileSync(nulFile, rehashStream([lines[0]!, nulAtom], 1));
    const r7 = await dispatch(["import", "--store", join(dir, "t7.sqlite"), "--in", nulFile, "--json"], cliCtx(dir));
    expect(r7.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r7.stderr).error).toBe("store.failed");
  });

  test("CLI flag validation: refuses --profile + --store, refuses credentials in --store argv, refuses symlinks, preserves rollback --store", async () => {
    const dir = makeDir();
    const db = join(dir, "a.sqlite");
    const k = await Kernel.open(db);
    await k.close();

    // --profile + --store -> input.invalid (exit 2)
    const r1 = await dispatch(["export", "--profile", "default", "--store", db, "--json"], cliCtx(dir));
    expect(r1.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(r1.stderr).error).toBe("input.invalid");

    // --store with credential-bearing postgres URL -> settings.invalid and NEVER echoes password
    const r2 = await dispatch(["export", "--store", "postgres://alice:SUPER_SECRET_PW@db.example:5432/atom", "--out", join(dir, "pg.ndjson"), "--json"], cliCtx(dir));
    expect(r2.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r2.stderr).error).toBe("settings.invalid");
    expect(r2.stderr).not.toContain("SUPER_SECRET_PW");

    // --json without --out -> input.invalid (exit 2)
    const r3 = await dispatch(["export", "--store", db, "--json"], cliCtx(dir));
    expect(r3.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(r3.stderr).error).toBe("input.invalid");

    // --out pointing to a symlink -> refused
    const realFile = join(dir, "real.ndjson");
    const linkFile = join(dir, "link.ndjson");
    writeFileSync(realFile, "untouched");
    symlinkSync(realFile, linkFile);
    const r4 = await dispatch(["export", "--store", db, "--out", linkFile, "--json"], cliCtx(dir));
    expect(r4.exitCode).toBe(EXIT_FAIL);
    expect(readFileSync(realFile, "utf8")).toBe("untouched");

    // --store-file works for 0600 file and K8s-style volume symlink to 0600 file (CL16), while refusing world-readable 0644 files
    const storeFile = join(dir, "store.txt");
    writeFileSync(storeFile, `${db}\n`, { mode: 0o600 });
    chmodSync(storeFile, 0o600);
    const outOk = join(dir, "ok.ndjson");
    const r5 = await dispatch(["export", "--store-file", storeFile, "--out", outOk, "--json"], cliCtx(dir));
    expect(r5.exitCode).toBe(EXIT_OK);

    const linkStoreFile = join(dir, "store-link.txt");
    symlinkSync(storeFile, linkStoreFile);
    const r6 = await dispatch(["export", "--store-file", linkStoreFile, "--out", join(dir, "ok2.ndjson"), "--json"], cliCtx(dir));
    expect(r6.exitCode).toBe(EXIT_OK);

    const openStoreFile = join(dir, "store-open.txt");
    writeFileSync(openStoreFile, `${db}\n`, { mode: 0o644 });
    chmodSync(openStoreFile, 0o644);
    const r6b = await dispatch(["export", "--store-file", openStoreFile, "--out", join(dir, "ok3.ndjson"), "--json"], cliCtx(dir));
    expect(r6b.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r6b.stderr).error).toBe("settings.invalid");

    // Remote profile refused on export
    const addRem = await dispatch(
      ["profile", "add", "team", "https://team.example.com", "--token-file", "-"],
      cliCtx(dir, { io: { isTTY: false, readLine: async () => "", readAll: async () => Buffer.from("tok_1234567890") } }),
    );
    expect(addRem.exitCode).toBe(EXIT_OK);
    const r7 = await dispatch(["export", "--profile", "team", "--out", join(dir, "rem.ndjson"), "--json"], cliCtx(dir));
    expect(r7.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(r7.stderr).error).toBe("input.invalid");

    // `avioos rollback --store` still parses --store as a boolean flag (not requiring a value)
    const r8 = await dispatch(["rollback", "--store", "--json"], cliCtx(dir, { isHomebrew: true }));
    expect(r8.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(r8.stderr).error).not.toBe("input.invalid");
  });

  test("CL7 --archives exports only non-withdrawn published versions, verifies G18/G19 & SHA-256, copies before lock, and populates registry.archive with exact held counts", async () => {
    const dir = makeDir();
    const srcDb = join(dir, "src.sqlite");
    // G21: default archive directory beside a store file is `${store}.files`.
    const srcFiles = `${srcDb}.files`;
    const archStage = join(dir, "archives-stage");
    const dumpFile = join(dir, "dump.ndjson");
    const dstDb = join(dir, "dst.sqlite");
    const dstFiles = `${dstDb}.files`;

    mkdirSync(srcFiles, { mode: 0o700 });
    const archA = makeTarGz({ "index.html": "<h1>hello</h1>", "app.js": "console.log(1);" });
    const archB = makeTarGz({ "only.txt": "withdrawn version bytes" });
    writeFileSync(join(srcFiles, archA.digest), archA.bytes, { mode: 0o600 });
    writeFileSync(join(srcFiles, archB.digest), archB.bytes, { mode: 0o600 });

    const src = await Kernel.open(srcDb, { unindexed: SECRET_FOLDERS });
    await loadSeedFresh(src, SEED, silentLog);

    const types = (await src.byUrn("types"))!;
    await src.create({ parent_id: types.id, doc: { name: "site.pkg", type: "atom.type", extends: "registry.entry" } });
    await src.create({ parent_id: types.id, doc: { name: "site.pkg.version", type: "atom.type", extends: "registry.version" } });

    const registry = (await src.byUrn("registry"))!;
    const scope = await src.create({ parent_id: registry.id, doc: { name: "@team", type: "registry.scope" } });
    const entry = await src.create({ parent_id: scope.id, doc: { name: "web", type: "site.pkg" } });

    // Two non-withdrawn versions referencing archA (so held === 2)
    await src.create({
      parent_id: entry.id,
      doc: {
        name: "1.0.0",
        type: "site.pkg.version",
        files: { build: { digest: archA.digest, size: archA.size, count: archA.count } },
      },
    });
    await src.create({
      parent_id: entry.id,
      doc: {
        name: "1.0.1",
        type: "site.pkg.version",
        files: { build: { digest: archA.digest, size: archA.size, count: archA.count } },
      },
    });
    // One withdrawn version referencing archB (must NOT be exported)
    await src.create({
      parent_id: entry.id,
      doc: {
        name: "0.9.0",
        type: "site.pkg.version",
        files: { build: { digest: archB.digest, size: archB.size, count: archB.count } },
      },
    });
    await src.create({
      parent_id: entry.id,
      doc: { name: "withdrawn:0.9.0", type: "registry.mark" },
    });
    await src.close();

    // Export with --archives
    const exp = await dispatch(["export", "--store", srcDb, "--out", dumpFile, "--archives", archStage, "--json"], cliCtx(dir));
    expect(exp.exitCode).toBe(EXIT_OK);
    const expJson = JSON.parse(exp.stdout) as { atoms: number; archives: number };
    expect(expJson.archives).toBe(1);
    expect(lstatSync(archStage).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(archStage, archA.digest)).mode & 0o777).toBe(0o600);
    expect(() => lstatSync(join(archStage, archB.digest))).toThrow();

    // Import with --archives into fresh store using default G21 `${dstDb}.files` (no AVIOOS_FILES override)
    const imp = await dispatch(["import", "--store", dstDb, "--in", dumpFile, "--archives", archStage, "--json"], cliCtx(dir));
    expect(imp.exitCode).toBe(EXIT_OK);
    const impJson = JSON.parse(imp.stdout) as { atoms: number; archives: number };
    expect(impJson.archives).toBe(1);

    // Verify archive file copied & 0600
    expect(readFileSync(join(dstFiles, archA.digest)).equals(archA.bytes)).toBe(true);
    expect(lstatSync(join(dstFiles, archA.digest)).mode & 0o777).toBe(0o600);

    // Verify registry.archive atom populated under archives with exact held = 2, waiting = 0, urn = null, and change empty
    const dst = await Kernel.open(dstDb);
    try {
      const archivesFolder = (await dst.byUrn("archives"))!;
      const rec = await dst.child(archivesFolder.id, archA.digest);
      expect(rec).not.toBeNull();
      expect(rec!.urn).toBeNull();
      expect(rec!.type).toBe("registry.archive");
      expect(rec!.doc).toEqual({
        name: archA.digest,
        type: "registry.archive",
        size: archA.size,
        count: archA.count,
        waiting: 0,
        held: 2,
      });
      expect((await dst.changes()).last).toBe(0);
    } finally {
      await dst.close();
    }

    // Corrupt archive in stage -> import fails closed with store.failed
    const badStage = join(dir, "bad-stage");
    mkdirSync(badStage, { mode: 0o700 });
    writeFileSync(join(badStage, archA.digest), Buffer.from("corrupted bytes"), { mode: 0o600 });
    const badImp = await dispatch(
      ["import", "--store", join(dir, "bad-dst.sqlite"), "--in", dumpFile, "--archives", badStage, "--json"],
      cliCtx(dir, { env: { AVIOOS_FILES: join(dir, "bad-files") } }),
    );
    expect(badImp.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(badImp.stderr).error).toBe("store.failed");

    // Symlink in stage -> import fails closed with store.failed
    const symStage = join(dir, "sym-stage");
    mkdirSync(symStage, { mode: 0o700 });
    symlinkSync(join(archStage, archA.digest), join(symStage, archA.digest));
    const symImp = await dispatch(
      ["import", "--store", join(dir, "sym-dst.sqlite"), "--in", dumpFile, "--archives", symStage, "--json"],
      cliCtx(dir, { env: { AVIOOS_FILES: join(dir, "sym-files") } }),
    );
    expect(symImp.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(symImp.stderr).error).toBe("store.failed");
  });

  test("CL6 hardening: --store before subcommand, --store-file no-echo, symlinked parent dir, grant list on secret folder, unindexed cap, G19 limits, and piped stdout backpressure", async () => {
    const dir = makeDir();
    const srcDb = join(dir, "src.sqlite");
    const src = await Kernel.open(srcDb, { unindexed: SECRET_FOLDERS });
    await loadSeedFresh(src, SEED, silentLog);

    // Add a grant list directly governing `system/recoveries` itself (W14 governedSecret must exclude it on export & reject on import)
    const rbac = (await src.byUrn("rbac"))!;
    const recoveries = (await src.byUrn("recoveries"))!;
    const recList = await src.create({ parent_id: rbac.id, doc: { name: recoveries.id, type: "atom.rbac" } });
    const recGrant = await src.create({ parent_id: recList.id, doc: { name: "u-leak", type: "atom.rbac.user", permissions: ["read"] } });

    // Add enough payload (~2.5 MiB) to exercise piped stdout backpressure when exported via subprocess
    const bigFolder = await src.create({ parent_id: null, doc: { name: "bulk", type: "atom.folder" } });
    const bigText = "x".repeat(64 * 1024);
    for (let i = 0; i < 40; i++) {
      await src.create({ parent_id: bigFolder.id, doc: { name: `doc-${i}`, type: "atom", body: bigText } });
    }
    await src.close();

    // 1. `--store <path> export` works when `--store` precedes subcommand, and symlinked parent dir works (macOS /tmp)
    const realOutDir = join(dir, "real-out");
    mkdirSync(realOutDir, { mode: 0o700 });
    const linkOutDir = join(dir, "link-out");
    symlinkSync(realOutDir, linkOutDir);
    const outViaLinkParent = join(linkOutDir, "dump.ndjson");
    const expRes = await dispatch(["--store", srcDb, "export", "--out", outViaLinkParent, "--json"], cliCtx(dir));
    expect(expRes.exitCode).toBe(EXIT_OK);
    const lines = readFileSync(outViaLinkParent, "utf8").trimEnd().split("\n");
    // Neither recList nor recGrant may appear in exported stream
    expect(lines.some(l => l.includes(recList.id) || l.includes(recGrant.id))).toBe(false);

    // 2. `--store postgres://user:topsecret@host/db export` refuses credentials with settings.invalid and never echoes secret
    const pgBefore = await dispatch(["--store", "postgres://user:topsecret@host/db", "export", "--out", join(dir, "pg.ndjson"), "--json"], cliCtx(dir));
    expect(pgBefore.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(pgBefore.stderr).error).toBe("settings.invalid");
    expect(pgBefore.stderr).not.toContain("topsecret");

    // 3. `--store-file` never echoes secret file contents in errors or import output
    const missingSecretStore = join(dir, "super-secret-path-token-999.sqlite");
    const sf = join(dir, "store.txt");
    writeFileSync(sf, `${missingSecretStore}\n`, { mode: 0o600 });
    const sfMiss = await dispatch(["export", "--store-file", sf, "--out", join(dir, "sf.ndjson"), "--json"], cliCtx(dir));
    expect(sfMiss.exitCode).toBe(EXIT_FAIL);
    expect(sfMiss.stderr).not.toContain("super-secret-path-token-999");

    const sfImp = await dispatch(["import", "--store-file", sf, "--in", outViaLinkParent, "--json"], cliCtx(dir));
    expect(sfImp.exitCode).toBe(EXIT_OK);
    expect(sfImp.stdout).not.toContain("super-secret-path-token-999");

    // 4. Smuggling a grant list governing `system/recoveries` on import is rejected with store.failed
    const header = lines[0]!;
    const atomLines = lines.slice(1, -1);
    const smuggledGrantList = JSON.stringify({
      kind: "atom",
      id: "smuggl000001",
      parent_id: rbac.id,
      doc: { name: recoveries.id, type: "atom.rbac" },
      config: null,
      urn: null,
      revision: 1,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      created_by: null,
      updated_by: null,
    });
    const hSmug = new Bun.CryptoHasher("sha256");
    hSmug.update(`${header}\n`);
    for (const a of atomLines) hSmug.update(`${a}\n`);
    hSmug.update(`${smuggledGrantList}\n`);
    const smugDump = [header, ...atomLines, smuggledGrantList, JSON.stringify({ kind: "trailer", count: atomLines.length + 1, sha256: hSmug.digest("hex") })].join("\n") + "\n";
    const smugRes = await dispatch(["import", "--store", join(dir, "smug-rbac.sqlite"), "--json"], cliCtx(dir, { stdinBytes: Buffer.from(smugDump, "utf8") }));
    expect(smugRes.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(smugRes.stderr).error).toBe("store.failed");

    // 5. `header.unindexed` cap (> 256 entries) rejected with store.failed
    const bigHeader = JSON.stringify({
      kind: "header",
      version: 1,
      format: 8,
      seed_revision: null,
      exported_at: "2026-01-01T00:00:00.000Z",
      unindexed: Array.from({ length: 257 }, (_, i) => `f-${i}`),
    });
    const hCap = new Bun.CryptoHasher("sha256");
    hCap.update(`${bigHeader}\n`);
    const capDump = `${bigHeader}\n${JSON.stringify({ kind: "trailer", count: 0, sha256: hCap.digest("hex") })}\n`;
    const capRes = await dispatch(["import", "--store", join(dir, "cap.sqlite"), "--json"], cliCtx(dir, { stdinBytes: Buffer.from(capDump, "utf8") }));
    expect(capRes.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(capRes.stderr).error).toBe("store.failed");

    // 6. G19 AVIOOS_FILES_LIMIT upper bound (1..1024 MiB)
    const limRes = await dispatch(
      ["export", "--store", srcDb, "--out", join(dir, "lim.ndjson"), "--json"],
      cliCtx(dir, { env: { AVIOOS_FILES_LIMIT: "1025" } }),
    );
    expect(limRes.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(limRes.stderr).error).toBe("settings.invalid");

    // 7. Piped stdout export via real subprocess (`main.ts`) flushes entire > 2.5 MiB NDJSON stream without truncation
    const mainTs = join(import.meta.dir, "main.ts");
    const proc = Bun.spawn([process.execPath, mainTs, "export", "--store", srcDb], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdoutBytes, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(stderrText).toBe("");
    expect(exitCode).toBe(0);
    const pipedText = Buffer.from(stdoutBytes).toString("utf8");
    expect(pipedText.length).toBeGreaterThan(2 * 1024 * 1024);
    const pipedLines = pipedText.trimEnd().split("\n");
    const trailer = JSON.parse(pipedLines[pipedLines.length - 1]!) as { kind: string; count: number; sha256: string };
    expect(trailer.kind).toBe("trailer");
    expect(trailer.count).toBe(pipedLines.length - 2);
    const pipedHash = new Bun.CryptoHasher("sha256");
    for (let i = 0; i < pipedLines.length - 1; i++) pipedHash.update(`${pipedLines[i]}\n`);
    expect(pipedHash.digest("hex")).toBe(trailer.sha256);
  });

  test("ST8 GR1 Format 17 export/import preserves text_by (user, empty system, null) and text_via, omitting nulls", async () => {
    const { Database } = await import("bun:sqlite");
    const { Kernel } = await import("../kernel/kernel");
    const dir = mkdtempSync(join(tmpdir(), "atom-export-text-by-"));
    try {
      const srcDb = join(dir, "src.sqlite");
      const dstDb = join(dir, "dst.sqlite");
      const k = await Kernel.open(srcDb, { unindexed: ["sessions", "vault", "agents", "held"] });
      const userNote = await k.create({ parent_id: null, doc: { name: "Alpha", type: "atom", text: "See [[Beta]]" } }, "alice");
      const agentNote = await k.create(
        { parent_id: null, doc: { name: "AgentNote", type: "atom", text: "by agent" } },
        { agent: "agent-1", for: "alice" },
      );
      const sysNote = await k.create({ parent_id: null, doc: { name: "SystemNote", type: "atom", text: "by system" } });
      const folder = await k.create({ parent_id: null, doc: { name: "Folder", type: "atom.folder" } }, "alice");
      await k.close();

      const outPath = join(dir, "dump.ndjson");
      const expRes = await dispatch(["export", "--store", srcDb, "--out", outPath, "--json"], cliCtx(dir));
      expect(expRes.exitCode).toBe(0);

      const text = readFileSync(outPath, "utf8");
      const lines = text
        .trimEnd()
        .split("\n")
        .map(l => JSON.parse(l) as Record<string, unknown>);
      const byId = new Map(lines.filter(o => o.kind === "atom").map(o => [o.id as string, o]));
      expect(byId.get(userNote.id)?.text_by).toBe("alice");
      expect("text_via" in byId.get(userNote.id)!).toBe(false);
      expect(byId.get(agentNote.id)?.text_by).toBe("alice");
      expect(byId.get(agentNote.id)?.text_via).toBe("agent-1");
      expect(byId.get(sysNote.id)?.text_by).toBe("");
      expect("text_via" in byId.get(sysNote.id)!).toBe(false);
      expect("text_by" in byId.get(folder.id)!).toBe(false);
      expect("text_via" in byId.get(folder.id)!).toBe(false);

      const impRes = await dispatch(["import", "--store", dstDb, "--in", outPath, "--json"], cliCtx(dir));
      expect(impRes.exitCode).toBe(0);

      const dstRaw = new Database(dstDb, { readonly: true });
      try {
        const readPair = (id: string) =>
          dstRaw.query("select text_by, text_via from atom where id = ?1").get(id) as { text_by: string | null; text_via: string | null };
        expect(readPair(userNote.id)).toEqual({ text_by: "alice", text_via: null });
        expect(readPair(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
        expect(readPair(sysNote.id)).toEqual({ text_by: "", text_via: null });
        expect(readPair(folder.id)).toEqual({ text_by: null, text_via: null });
      } finally {
        dstRaw.close(true);
      }

      // Tampering text_via breaks trailer.sha256 verification.
      const tampered = text.replace('"agent-1"', '"agent-2"');
      const tamperedPath = join(dir, "tampered.ndjson");
      writeFileSync(tamperedPath, tampered, "utf8");
      const badRes = await dispatch(["import", "--store", join(dir, "bad.sqlite"), "--in", tamperedPath, "--json"], cliCtx(dir));
      expect(badRes.exitCode).toBe(EXIT_FAIL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ST8 link lines: round-trip, ordering, trailer.link_count, tamper, code-enforced rbac/SECRET_FOLDERS refusal, U+0000/id/order refusal, drops, and duplicate winner", async () => {
    const dir = makeDir("atom-export-links-");
    const srcDb = join(dir, "src.sqlite");
    const dstDb = join(dir, "dst.sqlite");
    const dumpFile = join(dir, "links.ndjson");

    const src = await Kernel.open(srcDb, { unindexed: SECRET_FOLDERS });
    await loadSeedFresh(src, SEED, silentLog);
    const rootDir = (await src.byUrn("userdirs"))!;
    const rbacDir = (await src.byUrn("rbac"))!;
    const vaultDir = (await src.byUrn("vault"))!;
    const recoveriesDir = (await src.byUrn("recoveries"))!;
    const aliceDir = await src.create({ parent_id: rootDir.id, doc: { name: "alice", type: "atom.folder" } }, "alice");
    const targetA = await src.create({ parent_id: aliceDir.id, doc: { name: "Plan A", type: "atom", text: "" } }, "alice");
    const targetB = await src.create({ parent_id: aliceDir.id, doc: { name: "Plan B", type: "atom", text: "" } }, "alice");
    const note = await src.create(
      { parent_id: aliceDir.id, doc: { name: "Hub", type: "atom", text: "See [[Plan A]] and [[Plan B]]." } },
      "alice",
    );
    // Grant list governing a non-secret folder (exported in stream, still forbidden as link end!).
    const grantList = await src.create({ parent_id: rbacDir.id, doc: { name: aliceDir.id, type: "atom.rbac" } }, "alice");

    await src.transaction(async tx => {
      await tx.applyEdgeDiff({
        fromId: note.id,
        insertEdges: [
          { kind: "link", anchor_key: "plan a", to_id: targetA.id },
          { kind: "link", anchor_key: "plan b", to_id: targetB.id },
          { kind: "ref", anchor_key: "", to_id: targetA.id },
          { kind: "trigger", anchor_key: "", to_id: targetB.id },
        ],
      });
    });
    await src.close();

    // Export and inspect NDJSON wire shape.
    const exp = await dispatch(["export", "--store", srcDb, "--out", dumpFile, "--json"], cliCtx(dir));
    expect(exp.exitCode).toBe(EXIT_OK);
    const expJson = JSON.parse(exp.stdout) as { atoms: number; links: number; sha256: string };
    expect(expJson.links).toBe(2);

    const raw = readFileSync(dumpFile, "utf8");
    const rawLines = raw.trimEnd().split("\n");
    const parsed = rawLines.map(l => JSON.parse(l) as Record<string, unknown>);
    const header = parsed[0]!;
    const trailer = parsed.at(-1)!;
    expect(header.kind).toBe("header");
    expect(trailer.kind).toBe("trailer");
    expect(trailer.count).toBe(expJson.atoms);
    expect(trailer.link_count).toBe(2);
    expect(trailer.sha256).toBe(expJson.sha256);

    // Every atom line strictly precedes every link line; only 'link' edges appear.
    const firstLinkIdx = parsed.findIndex(o => o.kind === "link");
    expect(firstLinkIdx).toBe(expJson.atoms + 1);
    const linkObjs = parsed.slice(firstLinkIdx, -1);
    expect(linkObjs).toEqual([
      { kind: "link", from: note.id, key: "plan a", to: targetA.id },
      { kind: "link", from: note.id, key: "plan b", to: targetB.id },
    ]);

    // Round-trip import preserves 'link' edges and does not invent 'ref'/'trigger'.
    const imp = await dispatch(["import", "--store", dstDb, "--in", dumpFile, "--json"], cliCtx(dir));
    expect(imp.exitCode).toBe(EXIT_OK);
    const impJson = JSON.parse(imp.stdout) as { atoms: number; links: number };
    expect(impJson.atoms).toBe(expJson.atoms);
    expect(impJson.links).toBe(2);
    const dst = await Kernel.open(dstDb, { unindexed: SECRET_FOLDERS });
    try {
      const edges = await dst.edgesFrom([note.id], "link");
      expect(edges.map(e => [e.anchor_key, e.to_id])).toEqual([
        ["plan a", targetA.id],
        ["plan b", targetB.id],
      ]);
      expect(await dst.edgesFrom([note.id], "ref")).toEqual([]);
      expect(await dst.edgesFrom([note.id], "trigger")).toEqual([]);
    } finally {
      await dst.close();
    }

    // Tampering a link line breaks sha256 verification.
    const tamperedDump = join(dir, "tampered-link.ndjson");
    writeFileSync(tamperedDump, raw.replace('"plan a"', '"plan c"'), "utf8");
    expect((await dispatch(["import", "--store", join(dir, "t1.sqlite"), "--in", tamperedDump, "--json"], cliCtx(dir))).exitCode).toBe(EXIT_FAIL);

    const atomRawLines = rawLines.slice(1, firstLinkIdx);
    const headerWithEmptyUnindexed = JSON.stringify({ ...header, unindexed: [] });
    const rehashWithLinks = (hdr: string, bodyLines: string[], linkLines: string[]): string => {
      const all = [hdr, ...bodyLines, ...linkLines];
      const body = all.map(l => `${l}\n`).join("");
      const h = new Bun.CryptoHasher("sha256");
      h.update(body);
      const t = linkLines.length > 0
        ? { kind: "trailer", count: bodyLines.length, link_count: linkLines.length, sha256: h.digest("hex") }
        : { kind: "trailer", count: bodyLines.length, sha256: h.digest("hex") };
      return `${body}${JSON.stringify(t)}\n`;
    };
    const expectRefused = async (label: string, content: string) => {
      const p = join(dir, `${label}.ndjson`);
      writeFileSync(p, content, "utf8");
      const res = await dispatch(["import", "--store", join(dir, `${label}.sqlite`), "--in", p, "--json"], cliCtx(dir));
      expect(res.exitCode, label).toBe(EXIT_FAIL);
    };

    // Code-enforced refusal even when header.unindexed is tampered to [].
    await expectRefused(
      "refuse-rbac",
      rehashWithLinks(headerWithEmptyUnindexed, atomRawLines, [JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: rbacDir.id })]),
    );
    await expectRefused(
      "refuse-grant-list",
      rehashWithLinks(headerWithEmptyUnindexed, atomRawLines, [JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: grantList.id })]),
    );
    await expectRefused(
      "refuse-vault",
      rehashWithLinks(headerWithEmptyUnindexed, atomRawLines, [JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: vaultDir.id })]),
    );
    await expectRefused(
      "refuse-recoveries",
      rehashWithLinks(headerWithEmptyUnindexed, atomRawLines, [JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: recoveriesDir.id })]),
    );

    // U+0000 and ID-length framing refusals.
    await expectRefused(
      "refuse-nul-key",
      rehashWithLinks(rawLines[0]!, atomRawLines, [JSON.stringify({ kind: "link", from: note.id, key: "plan\u0000a", to: targetA.id })]),
    );
    await expectRefused(
      "refuse-nul-from",
      rehashWithLinks(rawLines[0]!, atomRawLines, [JSON.stringify({ kind: "link", from: "bad\u0000id", key: "plan a", to: targetA.id })]),
    );
    await expectRefused(
      "refuse-long-to",
      rehashWithLinks(rawLines[0]!, atomRawLines, [JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: "a".repeat(20) })]),
    );

    // Atom line after link line is refused.
    const outOfOrderBody = [rawLines[0]!, JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: targetA.id }), ...atomRawLines];
    const ooHash = new Bun.CryptoHasher("sha256");
    ooHash.update(outOfOrderBody.map(l => `${l}\n`).join(""));
    await expectRefused(
      "refuse-atom-after-link",
      `${outOfOrderBody.map(l => `${l}\n`).join("")}${JSON.stringify({ kind: "trailer", count: atomRawLines.length, link_count: 1, sha256: ooHash.digest("hex") })}\n`,
    );

    // Drops (non-folded, absent from text, >255B, self-loop, missing to) + duplicate first-valid-wins succeed cleanly.
    const dropFile = join(dir, "drops.ndjson");
    const dropDb = join(dir, "drops.sqlite");
    writeFileSync(
      dropFile,
      rehashWithLinks(rawLines[0]!, atomRawLines, [
        JSON.stringify({ kind: "link", from: note.id, key: "Plan A", to: targetA.id }),
        JSON.stringify({ kind: "link", from: note.id, key: "not in note", to: targetA.id }),
        JSON.stringify({ kind: "link", from: note.id, key: "z".repeat(256), to: targetA.id }),
        JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: note.id }),
        JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: "missing999" }),
        JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: targetA.id }),
        JSON.stringify({ kind: "link", from: note.id, key: "plan a", to: targetB.id }),
      ]),
      "utf8",
    );
    const dropImp = await dispatch(["import", "--store", dropDb, "--in", dropFile, "--json"], cliCtx(dir));
    expect(dropImp.exitCode).toBe(EXIT_OK);
    expect((JSON.parse(dropImp.stdout) as { links: number }).links).toBe(1);
    const dropDst = await Kernel.open(dropDb, { unindexed: SECRET_FOLDERS });
    try {
      const edges = await dropDst.edgesFrom([note.id], "link");
      expect(edges.map(e => [e.anchor_key, e.to_id])).toEqual([["plan a", targetA.id]]);
    } finally {
      await dropDst.close();
    }
  });
});
