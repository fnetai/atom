// CL1–CL7: PostgreSQL 16+ kernel contract, concurrency, search parity, EXPLAIN plans, ST9
// multi-process contention, CL5 AVIOOS_UPGRADE_COPY guard, and ST8 SQLite <-> PostgreSQL round-trip.
// Strictly gated on `AVIOOS_TEST_POSTGRES` (reports as skipped when unset, never as passed).

import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { contract } from "../../contract";
import { AtomError, type Atom, type Id, type Model } from "../../contract/model";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { exportStore, importStore } from "../cli/export";
import type { ProfileEnv } from "../cli/profiles";
import { SECRET_FOLDERS } from "../server/atoms";
import { asModel, Kernel, SqliteKernel } from "./kernel";
import { englishFormQueryPlan, pgTsFormsOnlyQueryOf, pgTsFormsQueryOf, pgTsSlotQueryOf } from "./english";
import { registerSearchPlacesTests } from "./search-places-tests";
import { FOLDING, SORTING } from "./fold";
import { Marks } from "./mark";
import { compareCodePoints, compareNames, sortKey } from "../shared/sort-key";
import { parsePostgresUrl } from "./pg-url";
import { backfillSortKeysPg, backfillTagsPg } from "./postgres";
import { pgSearchSql } from "./search/postgres";
import { buildPgPartialPlacesQuerySql } from "./search/postgres-partial";
import { buildPgPlacesQuerySql, CLOSED_FOLDER_SKIP_MOST } from "./search/postgres-places";
import { FIND_READS, MATCHES_MOST, nearPiecesOf, ROOTS_MATCHES_MOST, withSearchBounds, withSearchWorkCounter } from "./search-rank";
import { FORMAT } from "./store";
import { packQuantizedVec } from "./vec/quantize";
import { VecFiller } from "./vec/filler";
import { VEC_PARK_MS, type VecModelState, type VecRowInput } from "./vec-store";

const seedFile = Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url));

const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "atom-pg-test-")));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

function dbUrlFor(baseUrl: string, dbName: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function createTempDatabase(baseUrl: string, opts: { encoding?: string; template?: string } = {}): Promise<{ dbName: string; url: string; drop: () => Promise<void> }> {
  const dbName = `atom_t_${randomBytes(6).toString("hex")}`;
  const admin = new SQL(parsePostgresUrl(baseUrl));
  try {
    const templateClause = opts.template ? ` TEMPLATE ${opts.template}` : "";
    const encodingClause = opts.encoding ? ` ENCODING '${opts.encoding}'` : " ENCODING 'UTF8'";
    const localeClause = opts.encoding && opts.encoding !== "UTF8" ? " LC_COLLATE 'C' LC_CTYPE 'C'" : "";
    await admin.unsafe(`CREATE DATABASE "${dbName}"${templateClause}${encodingClause}${localeClause}`);
  } finally {
    await admin.close();
  }
  const url = dbUrlFor(baseUrl, dbName);
  return {
    dbName,
    url,
    async drop() {
      const cleanup = new SQL(parsePostgresUrl(baseUrl));
      try {
        await cleanup.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
        await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      } finally {
        await cleanup.close();
      }
    },
  };
}

async function withFreshDb<T>(fn: (url: string, dbName: string) => Promise<T>): Promise<T> {
  const db = await createTempDatabase(PG_URL);
  try {
    return await fn(db.url, db.dbName);
  } finally {
    await db.drop();
  }
}

async function catchCode(work: () => Promise<unknown>): Promise<string | null> {
  try {
    await work();
    return null;
  } catch (error) {
    return error instanceof AtomError ? error.code : `OTHER:${String(error)}`;
  }
}

// Run the full shared contract suite (`record`, `hierarchy`, `snapshot`, `permissions`, `types`, `changes`)
// against PostgreSQL whenever `AVIOOS_TEST_POSTGRES` is provided.
if (PG_URL !== "") {
  contract({
    name: "postgres-kernel",
    oracle: false,
    open: async () => {
      const db = await createTempDatabase(PG_URL);
      // Match SQLite `:memory:` contract runner throughput (no per-atom VM WAL fsync on 20k-atom P11 test);
      // dedicated PostgreSQL tests below run with default `durability: "full"`.
      const kernel = await Kernel.open(db.url, { durability: "normal" });
      const model = asModel(kernel);
      const origClose = model.close.bind(model);
      const wrapped: Model = {
        ...model,
        async close() {
          try {
            await origClose();
          } finally {
            await db.drop();
          }
        },
      };
      return wrapped;
    },
  });
}

describe.skipIf(!PG_URL)("CL1–CL7: PostgreSQL kernel", () => {
  test("CL2: UTF-8 text doc/config fidelity, R13 no-NUL parity, COLLATE C order, non-UTF8 & alien schema refusal", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url);
      try {
        // Exact JSON key order, numeric form (`1.0`), and JSON-escaped `\u0000` in doc/config (`text`, never `jsonb`).
        const a = await k.create({
          parent_id: null,
          doc: { z: 1, a: 2, name: "Zebra", type: "atom.folder", note: "has\u0000nul" },
          config: { b: 1, a: 2 },
        });
        const got = await k.get(a.id);
        expect(got).not.toBeNull();
        expect(Object.keys(got!.doc)).toEqual(["z", "a", "name", "type", "note"]);
        expect(got!.doc.note).toBe("has\u0000nul");
        expect(Object.keys(got!.config!)).toEqual(["b", "a"]);

        // R13: raw NUL forbidden in name, type, and urn.
        expect(await catchCode(() => k.create({ parent_id: null, doc: { name: "bad\u0000name", type: "atom.folder" } }))).toBe("atom.name_invalid");
        expect(await catchCode(() => k.create({ parent_id: null, doc: { name: "ok", type: "bad\u0000type" } }))).toBe("atom.type_invalid");
        expect(await catchCode(() => k.create({ parent_id: null, doc: { name: "ok2", type: "atom.folder" }, urn: "bad\u0000urn" }))).toBe("atom.urn_invalid");

        // H14 natural, case- and accent-folded order: Alpha < alpha < beta < élan < Zeta.
        const parent = await k.create({ parent_id: null, doc: { name: "order-root", type: "atom.folder" } });
        for (const n of ["élan", "alpha", "Alpha", "beta", "Zeta"]) {
          await k.create({ parent_id: parent.id, doc: { name: n, type: "atom.folder" } });
        }
        const kids = await k.children(parent.id, { limit: 100 });
        expect(kids.atoms.map(x => x.name)).toEqual(["Alpha", "alpha", "beta", "élan", "Zeta"]);
      } finally {
        await k.close();
      }
    });

    // Non-UTF8 database fails closed with `store.unsupported` leaving DB untouched.
    const asciiDb = await createTempDatabase(PG_URL, { encoding: "SQL_ASCII", template: "template0" });
    try {
      expect(await catchCode(() => Kernel.open(asciiDb.url))).toBe("store.unsupported");
      const verify = new SQL(parsePostgresUrl(asciiDb.url));
      try {
        const tables = await verify<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
        expect([...tables]).toEqual([]);
      } finally {
        await verify.close();
      }
    } finally {
      await asciiDb.drop();
    }

    // Alien schema (one table missing / foreign tables) fails closed with `store.failed`.
    await withFreshDb(async url => {
      const raw = new SQL(parsePostgresUrl(url));
      try {
        await raw`CREATE TABLE alien_table (id integer primary key)`;
      } finally {
        await raw.close();
      }
      expect(await catchCode(() => Kernel.open(url))).toBe("store.failed");
    });
  });

  test("CL3, ST11, ST12, ST13, ST18, C5, C7, VT7: isolation, advisory write lock timeouts, savepoints, too_new, active-tx close refusal", async () => {
    await withFreshDb(async url => {
      const k1 = await Kernel.open(url);
      const k2 = await Kernel.open(url, { wait: 150 });
      const kZero = await Kernel.open(url, { wait: 0 });
      const kInf = await Kernel.open(url, { wait: Infinity });
      try {
        // ST18: ReadTx refuses writes and nested write transactions; C7: WriteTx refuses changes().
        expect(
          await catchCode(() =>
            k1.reading(async () => {
              await k1.create({ parent_id: null, doc: { name: "nope", type: "atom.folder" } });
            }),
          ),
        ).toBe("input.invalid");
        expect(
          await catchCode(() =>
            k1.reading(async () => {
              await k1.transaction(async () => {});
            }),
          ),
        ).toBe("input.invalid");
        expect(
          await catchCode(() =>
            k1.transaction(async () => {
              await k1.changes(0, 10);
            }),
          ),
        ).toBe("input.invalid");

        // C5: rolled-back transaction and rolled-back savepoint leave zero gaps in change numbers.
        const root = await k1.create({ parent_id: null, doc: { name: "r1", type: "atom.folder" } });
        await k1.transaction(async tx => {
          await tx.create({ parent_id: root.id, doc: { name: "kept", type: "atom.folder" } });
          try {
            await tx.transaction(async inner => {
              await inner.create({ parent_id: root.id, doc: { name: "rolled-back", type: "atom.folder" } });
              throw new Error("abort savepoint");
            });
          } catch {
            // Expected rollback.
          }
          await tx.create({ parent_id: root.id, doc: { name: "kept2", type: "atom.folder" } });
        });
        try {
          await k1.transaction(async tx => {
            await tx.create({ parent_id: root.id, doc: { name: "whole-abort", type: "atom.folder" } });
            throw new Error("abort outer");
          });
        } catch {
          // Expected rollback.
        }
        const after = await k1.create({ parent_id: root.id, doc: { name: "after", type: "atom.folder" } });
        const ch = await k1.changes(0, 100);
        expect(ch.changes.map(c => c.number)).toEqual([1, 2, 3, 4]);
        expect(ch.last).toBe(4);
        expect(after.name).toBe("after");

        // ST13: close() refuses while a transaction is active; REPEATABLE READ snapshot isolation + VT7 tryTransaction + ST11 wait: 0/finite/Infinity.
        let releaseLock!: () => void;
        const holdLock = new Promise<void>(resolve => {
          releaseLock = resolve;
        });
        let lockAcquired!: () => void;
        const lockReady = new Promise<void>(resolve => {
          lockAcquired = resolve;
        });

        const holder = k1.transaction(async tx => {
          await tx.create({ parent_id: root.id, doc: { name: "during-lock", type: "atom.folder" } });
          lockAcquired();
          await holdLock;
        });
        await lockReady;

        let infWrite!: Promise<import("../../contract/model").Atom>;
        try {
          // ST13: close() while active transaction fails with store.busy / input.invalid.
          expect(await catchCode(() => k1.close())).toBe("input.invalid");

          // ST18: reading() does NOT block on an active write lock and sees consistent MVCC snapshot.
          const snapNames = await k2.reading(async tx => {
            const kids = await tx.children(root.id, { limit: 100 });
            return kids.atoms.map(x => x.name);
          });
          expect(snapNames).not.toContain("during-lock");

          // VT7: tryTransaction() fails immediately with `store.busy` without waiting.
          expect(
            await catchCode(() =>
              k2.tryTransaction(async tx => {
                await tx.create({ parent_id: root.id, doc: { name: "should-not-run", type: "atom.folder" } });
                return "ran";
              }),
            ),
          ).toBe("store.busy");

          // wait: 0 returns store.busy immediately.
          expect(await catchCode(() => kZero.create({ parent_id: root.id, doc: { name: "zero-wait", type: "atom.folder" } }))).toBe("store.busy");

          // finite wait: 150ms times out with store.busy.
          expect(await catchCode(() => k2.create({ parent_id: root.id, doc: { name: "timeout-wait", type: "atom.folder" } }))).toBe("store.busy");

          // wait: Infinity waits until holder releases and succeeds!
          infWrite = kInf.create({ parent_id: root.id, doc: { name: "inf-wait", type: "atom.folder" } });
          await Bun.sleep(50);
        } finally {
          releaseLock();
          await holder;
        }
        const infAtom = await infWrite;
        expect(infAtom.name).toBe("inf-wait");

        // ST12: format > FORMAT fails with store.too_new both on live reads/writes and fresh open.
        const raw = new SQL(parsePostgresUrl(url));
        try {
          await raw`UPDATE store SET value = ${String(FORMAT + 1)} WHERE name = 'format'`;
        } finally {
          await raw.close();
        }
        expect(await catchCode(() => k1.get(root.id))).toBe("store.too_new");
        expect(await catchCode(() => k1.create({ parent_id: root.id, doc: { name: "too-new", type: "atom.folder" } }))).toBe("store.too_new");
        expect(await k1.ping()).toBe(false);
        expect(await catchCode(() => Kernel.open(url))).toBe("store.too_new");
      } finally {
        await kInf.close();
        await kZero.close();
        await k2.close();
        await k1.close();
      }
    });
  });

  test("CL5: AVIOOS_UPGRADE_COPY refuses unacknowledged non-empty older-format PG upgrade and succeeds when matched", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url);
      await k.create({ parent_id: null, doc: { name: "existing", type: "atom.folder" } });
      await k.close();

      // Simulate an older format store (format 9) on a non-empty database, without format 10's
      // agent columns (AG12) or format 11's `agent_trail`/`agent_reads` tables (AG13).
      const oldFormat = 9;
      const raw = new SQL(parsePostgresUrl(url));
      try {
        await raw`UPDATE store SET value = ${String(oldFormat)} WHERE name = 'format'`;
        await raw.unsafe("DROP INDEX IF EXISTS atom_ix_order, link_wake_ix_atom");
        await raw.unsafe("DROP TABLE IF EXISTS atom_tag, atom_vec, vec_state, vec_queue, atom_edge, atom_link_pending, link_wake, bin_link, draft, opened, bin_grant, bin_atom, bin, agent_trail, agent_reads");
        await raw.unsafe("ALTER TABLE atom DROP COLUMN created_via, DROP COLUMN updated_via, DROP COLUMN sort_key, DROP COLUMN IF EXISTS text_by, DROP COLUMN IF EXISTS text_via");
        await raw.unsafe("ALTER TABLE change DROP COLUMN for_user, DROP COLUMN allowed_by");
        await raw.unsafe("DELETE FROM store WHERE name = 'sorting'");
      } finally {
        await raw.close();
      }

      // Without AVIOOS_UPGRADE_COPY -> refused with `store.failed` naming current format, leaving DB untouched.
      let errMsg = "";
      try {
        await Kernel.open(url);
      } catch (error) {
        expect(error instanceof AtomError && error.code === "store.failed").toBe(true);
        errMsg = (error as Error).message;
      }
      expect(errMsg).toContain(`AVIOOS_UPGRADE_COPY=${oldFormat}`);

      // Mismatched AVIOOS_UPGRADE_COPY -> also refused.
      expect(await catchCode(() => Kernel.open(url, { upgradeCopy: oldFormat - 1 }))).toBe("store.failed");

      // CL5, ST11: an older replica holding a reading of `atom` holds back format 10's `ALTER TABLE`; the
      // upgrade waits no longer than its bound, fails `store.busy`, and leaves the store at format 9.
      const older = new SQL(parsePostgresUrl(url));
      try {
        const reading = await older.reserve();
        try {
          await reading`BEGIN`;
          await reading`SELECT id FROM atom LIMIT 1`;
          const began = Date.now();
          expect(await catchCode(() => Kernel.open(url, { upgradeCopy: oldFormat, upgradeSeconds: 1 }))).toBe("store.busy");
          expect(Date.now() - began).toBeLessThan(10_000);
          const [still] = await older<{ value: string }[]>`SELECT value FROM store WHERE name = 'format'`;
          expect(still!.value).toBe(String(oldFormat));
          await reading`ROLLBACK`;
        } finally {
          reading.release();
        }
      } finally {
        await older.close();
      }

      // Matching AVIOOS_UPGRADE_COPY -> upgrades cleanly to FORMAT and preserves data.
      const upgraded = await Kernel.open(url, { upgradeCopy: oldFormat });
      try {
        const roots = await upgraded.children(null, { limit: 10 });
        expect(roots.atoms.map(a => a.name)).toEqual(["existing"]);
        expect(await upgraded.ping()).toBe(true);
        // AG12: what was there says no agent; what an agent writes now keeps the agent and the user it acted for
        expect("created_via" in roots.atoms[0]!).toBe(false);
        const before = (await upgraded.changes(Number.MAX_SAFE_INTEGER)).last;
        const made = await upgraded.create({ parent_id: roots.atoms[0]!.id, doc: { name: "by an agent", type: "atom" } }, { agent: "an-agent-id1", for: "a-user-id12" });
        expect([made.created_by, made.created_via, (await upgraded.get(made.id))!.updated_via]).toEqual(["a-user-id12", "an-agent-id1", "an-agent-id1"]);
        const [change] = (await upgraded.changes(before)).changes;
        expect([change!.by, change!.for]).toEqual(["an-agent-id1", "a-user-id12"]);
      } finally {
        await upgraded.close();
      }

      // Stale AVIOOS_UPGRADE_COPY after already at FORMAT -> ignored cleanly.
      const reopened = await Kernel.open(url, { upgradeCopy: oldFormat });
      await reopened.close();

      // ST5: a store at format 9 that already has one of format 10's columns fails at the upgrade, loudly, and stays as it was.
      const stray = new SQL(parsePostgresUrl(url));
      try {
        await stray`UPDATE store SET value = ${String(oldFormat)} WHERE name = 'format'`;
        await stray.unsafe("DROP INDEX IF EXISTS atom_ix_order, link_wake_ix_atom");
        await stray.unsafe("DROP TABLE IF EXISTS atom_tag, atom_vec, vec_state, vec_queue, atom_edge, atom_link_pending, link_wake, bin_link, draft, opened, bin_grant, bin_atom, bin, agent_trail, agent_reads");
        await stray.unsafe("ALTER TABLE atom DROP COLUMN updated_via, DROP COLUMN sort_key, DROP COLUMN IF EXISTS text_by, DROP COLUMN IF EXISTS text_via");
        await stray.unsafe("ALTER TABLE change DROP COLUMN for_user, DROP COLUMN allowed_by");
        await stray.unsafe("DELETE FROM store WHERE name = 'sorting'");
        expect(await catchCode(() => Kernel.open(url, { upgradeCopy: oldFormat }))).toBe("store.failed");
        const [left] = await stray<{ value: string }[]>`SELECT value FROM store WHERE name = 'format'`;
        expect(left!.value).toBe(String(oldFormat));
      } finally {
        await stray.close();
      }
    });
  });

  test("AG13: format 10 -> 11 upgrade, agent_trail (caps, 30d expiry, revision counts), and lock-free agent_reads on PostgreSQL", async () => {
    await withFreshDb(async url => {
      const k0 = await Kernel.open(url);
      const root = await k0.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
      const agentAtom = await k0.create({ parent_id: root.id, doc: { name: "agent-row", type: "atom.agent" } });
      await k0.close();

      // Simulate format 10 (no agent_trail or agent_reads).
      const raw = new SQL(parsePostgresUrl(url));
      try {
        await raw`UPDATE store SET value = '10' WHERE name = 'format'`;
        await raw.unsafe("DROP INDEX IF EXISTS atom_ix_order");
        await raw.unsafe("DROP TABLE IF EXISTS atom_tag, atom_vec, vec_state, vec_queue, atom_edge, atom_link_pending, link_wake, bin_link, draft, opened, bin_grant, bin_atom, bin, agent_trail, agent_reads");
        await raw.unsafe("ALTER TABLE atom DROP COLUMN sort_key, DROP COLUMN IF EXISTS text_by, DROP COLUMN IF EXISTS text_via");
        await raw.unsafe("DELETE FROM store WHERE name = 'sorting'");
      } finally {
        await raw.close();
      }

      const k = await Kernel.open(url, { upgradeCopy: 10 });
      try {
        const baseNow = 1_750_000_000_000;
        const changesBefore = (await k.changes(Number.MAX_SAFE_INTEGER)).last;

        // Record two updates in agent_trail with a 2-row cap; third refuses `agent.trail_full`.
        const seq1 = await k.transaction(tx =>
          tx.recordAgentTrail(
            {
              ownerId: "owner-1",
              agentId: agentAtom.id,
              atomId: root.id,
              kind: "updated",
              atMs: baseNow,
              at: new Date(baseNow).toISOString(),
              allowedBy: null,
              revision: 2,
              name: "root",
              type: "atom.folder",
              parentId: null,
              fromParent: null,
              atoms: null,
              wasDoc: JSON.stringify({ name: "root", type: "atom.folder" }),
              wasConfig: null,
              wasUrn: null,
            },
            { maxCount: 2, maxBytes: 1024 * 1024 },
          ),
        );
        const seq2 = await k.transaction(tx =>
          tx.recordAgentTrail(
            {
              ownerId: "owner-1",
              agentId: agentAtom.id,
              atomId: root.id,
              kind: "updated",
              atMs: baseNow + 1000,
              at: new Date(baseNow + 1000).toISOString(),
              allowedBy: "owner-1",
              revision: 3,
              name: "root",
              type: "atom.folder",
              parentId: null,
              fromParent: null,
              atoms: null,
              wasDoc: JSON.stringify({ name: "root", type: "atom.folder" }),
              wasConfig: null,
              wasUrn: null,
            },
            { maxCount: 2, maxBytes: 1024 * 1024 },
          ),
        );
        expect(seq2).toBeGreaterThan(seq1);
        expect(
          await catchCode(() =>
            k.transaction(tx =>
              tx.recordAgentTrail(
                {
                  ownerId: "owner-1",
                  agentId: agentAtom.id,
                  atomId: root.id,
                  kind: "created",
                  atMs: baseNow + 2000,
                  at: new Date(baseNow + 2000).toISOString(),
                  allowedBy: null,
                  revision: 1,
                  name: "x",
                  type: "atom",
                  parentId: root.id,
                  fromParent: null,
                  atoms: null,
                  wasDoc: null,
                  wasConfig: null,
                  wasUrn: null,
                },
                { maxCount: 2, maxBytes: 1024 * 1024 },
              ),
            ),
          ),
        ).toBe("agent.trail_full");

        // Zero C1 changes emitted by agent_trail writes.
        expect((await k.changes(Number.MAX_SAFE_INTEGER)).last).toBe(changesBefore);

        // Queries: usage, list, point get, revision counts, per-agent counts.
        expect((await k.agentTrailUsage("owner-1", baseNow + 2000, { maxCount: 2 })).full).toBe(true);
        const page = await k.listAgentTrail(agentAtom.id, baseNow + 2000, { limit: 1 });
        expect(page.entries.map(e => e.seq)).toEqual([seq2]);
        expect(page.nextSeq).toBe(seq2);
        const page2 = await k.listAgentTrail(agentAtom.id, baseNow + 2000, { limit: 10, afterSeq: page.nextSeq! });
        expect(page2.entries.map(e => e.seq)).toEqual([seq1]);
        expect((await k.getAgentTrailEntry(agentAtom.id, seq1, baseNow + 2000))?.revision).toBe(2);
        expect(await k.countAgentTrailRevisions(agentAtom.id, root.id, 1, 3)).toBe(2);
        expect((await k.agentTrailCountsByAgent("owner-1", baseNow + 2000)).get(agentAtom.id)?.count).toBe(2);

        // Additive agent_reads skips non-existent agents and emits zero C1 changes.
        await k.addAgentReads(
          [
            { agentId: agentAtom.id, ownerId: "owner-1", day: "2026-12-20", count: 3 },
            { agentId: "deleted-agent-id", ownerId: "owner-1", day: "2026-12-20", count: 9 },
          ],
          "2026-11-20",
        );
        await k.addAgentReads([{ agentId: agentAtom.id, ownerId: "owner-1", day: "2026-12-20", count: 4 }], "2026-11-20");
        expect(await k.listAgentReads(agentAtom.id, "2026-11-20")).toEqual([{ day: "2026-12-20", count: 7 }]);
        expect(await k.listAgentReads("deleted-agent-id", "2026-11-20")).toEqual([]);
        expect((await k.agentReadTotalsByAgent("owner-1", "2026-11-20")).get(agentAtom.id)).toBe(7);
        expect((await k.changes(Number.MAX_SAFE_INTEGER)).last).toBe(changesBefore);

        // Cleanup removes trail & reads.
        await k.transaction(tx => tx.deleteAgentTrailAndReads({ agentId: agentAtom.id }));
        expect((await k.listAgentTrail(agentAtom.id, baseNow + 2000)).entries).toEqual([]);
        expect(await k.listAgentReads(agentAtom.id, "2026-11-20")).toEqual([]);

        // ST12: addAgentReads refuses with `store.too_new` when the store advances past FORMAT.
        const bump = new SQL(parsePostgresUrl(url));
        try {
          await bump`UPDATE store SET value = ${String(FORMAT + 1)} WHERE name = 'format'`;
        } finally {
          await bump.close();
        }
        expect(
          await catchCode(() =>
            k.addAgentReads([{ agentId: agentAtom.id, ownerId: "owner-1", day: "2026-12-20", count: 1 }], "2026-11-20"),
          ),
        ).toBe("store.too_new");
      } finally {
        await k.close();
      }
    });
  });

  test("CL4, SC8–SC13, SR1–SR12: PostgreSQL search parity (Turkish/accents/punctuation/emoji/CJK/>2046B tokens/W14) + EXPLAIN (FORMAT JSON) plan checks", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { unindexed: ["secret-box"] });
      try {
        // Set up users, permissions, roles, & root grant so findAs can read everything cleanly.
        const user = await k.create({ parent_id: null, doc: { name: "alice", type: "atom.user" } });
        const perms = await k.create({ parent_id: null, doc: { name: "permissions", type: "atom.folder" }, urn: "permissions" });
        const permGet = await k.create({ parent_id: perms.id, doc: { name: "atom.get", type: "atom.permission" }, urn: "permission/atom.get" });
        const roles = await k.create({ parent_id: null, doc: { name: "roles", type: "atom.folder" }, urn: "roles" });
        const readerRole = await k.create({ parent_id: roles.id, doc: { name: "reader", type: "atom.role" } });
        await k.create({ parent_id: readerRole.id, doc: { name: permGet.id, type: "atom.role.permission" } });
        const rbac = await k.create({ parent_id: null, doc: { name: "rbac", type: "atom.folder" }, urn: "rbac" });
        const types = await k.create({ parent_id: null, doc: { name: "types", type: "atom.folder" }, urn: "types" });
        await k.create({
          parent_id: types.id,
          doc: {
            name: "note.doc",
            type: "atom.type",
            paths: [{ name: "body", type: "string", search: true }],
          },
        });
        const workspace = await k.create({ parent_id: null, doc: { name: "workspace", type: "atom.folder" } });
        const secret = await k.create({ parent_id: null, doc: { name: "secret-box", type: "atom.folder" }, urn: "secret-box" });
        await k.create({ parent_id: secret.id, doc: { name: "hidden-trigram-needle", type: "note.doc", body: "supersecretword" } });

        // Grant alice atom.get on workspace and secret (W14 unindexed still excludes secret!).
        const g1 = await k.create({ parent_id: rbac.id, doc: { name: workspace.id, type: "atom.rbac" } });
        await k.create({ parent_id: g1.id, doc: { name: user.id, type: "atom.rbac.user", role_id: readerRole.id } });
        const g2 = await k.create({ parent_id: rbac.id, doc: { name: secret.id, type: "atom.rbac" } });
        await k.create({ parent_id: g2.id, doc: { name: user.id, type: "atom.rbac.user", role_id: readerRole.id } });

        // Multicultural, punctuation, emoji, CJK, near-match, and > 2046-byte token test atoms.
        const samples = [
          { name: "İstanbul Öğrenci Rehberi", body: "Türkçe büyük Iğdır harfleri" },
          { name: "Café Résumé", body: "accented latin résumé" },
          { name: "Αθήνα Ελλάδα", body: "ελληνικά κείμενα" },
          { name: "Ёжик в тумане", body: "кириллица ежик" },
          { name: "東京都港区ビル", body: "日本語テスト" },
          { name: "release-v1.2-final", body: "dash a-b punctuation" },
          { name: "rocket 🔥🚀✨ launch", body: "emoji test" },
          { name: "first-written-item", body: "sharedtoken alpha" },
          { name: "second-written-item", body: "sharedtoken beta" },
          { name: "long-token-holder", body: `${"x".repeat(3000)} findabletail` },
        ];
        for (const s of samples) {
          await k.create({ parent_id: workspace.id, doc: { name: s.name, type: "note.doc", body: s.body } });
        }

        // Exact & Turkish SC9 folding.
        expect((await k.findAs(user.id, "atom.get", "istanbul")).atoms.some(a => a.name === "İstanbul Öğrenci Rehberi")).toBe(true);
        expect((await k.findAs(user.id, "atom.get", "ogrenci")).atoms.some(a => a.name === "İstanbul Öğrenci Rehberi")).toBe(true);
        expect((await k.findAs(user.id, "atom.get", "igdir", 20, undefined, undefined, "text")).atoms.some(a => a.name === "İstanbul Öğrenci Rehberi")).toBe(true);
        // Accents (Latin, Greek, Cyrillic).
        expect((await k.findAs(user.id, "atom.get", "cafe")).atoms.some(a => a.name === "Café Résumé")).toBe(true);
        expect((await k.findAs(user.id, "atom.get", "αθηνα")).atoms.some(a => a.name === "Αθήνα Ελλάδα")).toBe(true);
        expect((await k.findAs(user.id, "atom.get", "ежик")).atoms.some(a => a.name === "Ёжик в тумане")).toBe(true);
        // Trigram substrings: CJK, punctuation `v1.2`, emoji `🔥🚀✨`.
        expect((await k.findAs(user.id, "atom.get", "大阪港")).atoms.some(a => a.name === "東京都港区ビル")).toBe(false);
        expect((await k.findAs(user.id, "atom.get", "京都港")).atoms.some(a => a.name === "東京都港区ビル")).toBe(true);
        expect((await k.findAs(user.id, "atom.get", "京都港区")).atoms.some(a => a.name === "東京都港区ビル")).toBe(true);
        expect((await k.findAs(user.id, "atom.get", "v1.2")).atoms.some(a => a.name === "release-v1.2-final")).toBe(true);
        expect((await k.findAs(user.id, "atom.get", "🔥🚀✨")).atoms.some(a => a.name === "rocket 🔥🚀✨ launch")).toBe(true);
        // Near match (SR2: single-word 1-edit Damerau-Levenshtein).
        expect((await k.findAs(user.id, "atom.get", "relesae")).atoms.some(a => a.name === "release-v1.2-final")).toBe(true);
        // Content search: SR7 last-written-first + > 2046-byte token didn't crash 54000.
        const contentHits = await k.findAs(user.id, "atom.get", "sharedtoken", 20, undefined, undefined, "text");
        expect(contentHits.atoms.map(a => a.name)).toEqual(["second-written-item", "first-written-item"]);
        expect((await k.findAs(user.id, "atom.get", "findabletail", 20, undefined, undefined, "text")).atoms.some(a => a.name === "long-token-holder")).toBe(true);
        // SC12: unindexed folder excluded from both name and content search.
        expect((await k.findAs(user.id, "atom.get", "hidden-trigram-needle")).atoms).toEqual([]);
        expect((await k.findAs(user.id, "atom.get", "supersecretword")).atoms).toEqual([]);
        // SC10, UX9 (#261): all six built-in ID-named atom types are never matched by search while atoms inside `atom.user.directory` remain searchable.
        const pgGroups = await k.create({ parent_id: null, doc: { name: "groups", type: "atom.group.folder" }, urn: "groups" });
        const pgGroup = await k.create({ parent_id: pgGroups.id, doc: { name: "editors", type: "atom.group" } });
        const pgMembers = await k.create({ parent_id: pgGroup.id, doc: { name: "members", type: "atom.group.member.folder" } });
        await k.create({ parent_id: pgMembers.id, doc: { name: user.id, type: "atom.group.member" } });
        const pgUserdirs = await k.create({ parent_id: null, doc: { name: "user.directories", type: "atom.user.directory.folder" }, urn: "userdirs" });
        const pgUdir = await k.create({ parent_id: pgUserdirs.id, doc: { name: user.id, type: "atom.user.directory" } });
        const pgInsideDir = await k.create({ parent_id: pgUdir.id, doc: { name: `${user.id} inside note`, type: "note.doc", body: "pg dir child" } });
        const gRoles = await k.create({ parent_id: rbac.id, doc: { name: roles.id, type: "atom.rbac" } });
        await k.create({ parent_id: gRoles.id, doc: { name: user.id, type: "atom.rbac.user", role_id: readerRole.id } });
        await k.create({ parent_id: gRoles.id, doc: { name: pgGroup.id, type: "atom.rbac.group", role_id: readerRole.id } });
        const gRbac = await k.create({ parent_id: rbac.id, doc: { name: rbac.id, type: "atom.rbac" } });
        await k.create({ parent_id: gRbac.id, doc: { name: user.id, type: "atom.rbac.user", role_id: readerRole.id } });
        const gGroups = await k.create({ parent_id: rbac.id, doc: { name: pgGroups.id, type: "atom.rbac" } });
        await k.create({ parent_id: gGroups.id, doc: { name: user.id, type: "atom.rbac.user", role_id: readerRole.id } });
        const gUdirs = await k.create({ parent_id: rbac.id, doc: { name: pgUserdirs.id, type: "atom.rbac" } });
        await k.create({ parent_id: gUdirs.id, doc: { name: user.id, type: "atom.rbac.user", role_id: readerRole.id } });
        const idRolePerm = await k.create({ parent_id: readerRole.id, doc: { name: "OMbjBvXRRtys", type: "atom.role.permission" } });
        const idTypes = new Set(["atom.rbac", "atom.rbac.user", "atom.rbac.group", "atom.role.permission", "atom.group.member", "atom.user.directory"]);
        expect((await k.findAs(user.id, "atom.get", "reader")).atoms.some(a => a.id === readerRole.id)).toBe(true);
        for (const q of ["OMbjBvXRRtys", "OMbjBvXRRtyz", workspace.id, pgGroup.id, user.id]) {
          expect((await k.findAs(user.id, "atom.get", q, 50)).atoms.filter(a => idTypes.has(a.type))).toEqual([]);
        }
        // Child inside `atom.user.directory` remains searchable (even when its name shares `pgUdir.name`).
        expect((await k.findAs(user.id, "atom.get", user.id, 50, undefined, pgUdir.id)).atoms.map(a => a.id)).toEqual([pgInsideDir.id]);
        await k.remove(idRolePerm.id);
        await k.remove(gUdirs.id);
        await k.remove(gGroups.id);
        await k.remove(gRbac.id);
        await k.remove(gRoles.id);
        await k.remove(pgUserdirs.id);
        await k.remove(pgGroups.id);

        // FL9: PostgreSQL parity for the closed 5-URN `type/atom.file*` allowlist, create fast-path,
        // bounded `doc.fields` projection, non-file `type/*` non-leakage, and W14 exclusion.
        await k.create({
          parent_id: types.id,
          doc: { name: "atom.file", type: "atom.type", paths: [{ name: "text", type: "string", optional: true, search: true }] },
          urn: "type/atom.file",
        });
        await k.create({
          parent_id: types.id,
          doc: { name: "atom.file.markdown", type: "atom.type", extends: "atom.file" },
          urn: "type/atom.file.markdown",
        });
        await k.create({
          parent_id: types.id,
          doc: { name: "sneaky.builtin", type: "atom.type", extends: "atom.file.markdown", paths: [{ name: "text", type: "string", optional: true, search: true }] },
          urn: "type/sneaky.builtin",
        });
        await k.create({
          parent_id: types.id,
          doc: { name: "custom.pg.note", type: "atom.type", extends: "atom.file.markdown", paths: [{ name: "summary", type: "string", optional: true, search: true }] },
        });
        await k.create({
          parent_id: workspace.id,
          doc: {
            name: "pg-guide.md",
            type: "atom.file.markdown",
            fields: { author: "PgAdaLovelace", tags: ["pgfronttag"] },
            text: "Markdown body pgbodyneedle here.",
          },
        });
        await k.create({
          parent_id: workspace.id,
          doc: {
            name: "pg-custom.md",
            type: "custom.pg.note",
            summary: "pgcustomsumkw",
            fields: { topic: "pgcustomfrontkw" },
            text: "pgcustombodykw",
          },
        });
        await k.create({
          parent_id: workspace.id,
          doc: { name: "pg-sneaky", type: "sneaky.builtin", fields: { tag: "pgsneakykw" }, text: "pgsneakykw" },
        });
        await k.create({
          parent_id: secret.id,
          doc: { name: "pg-secret.md", type: "atom.file.markdown", fields: { tag: "pgsecretfront" }, text: "pgsecretbody" },
        });
        expect((await k.findAs(user.id, "atom.get", "pgadalovelace", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["pg-guide.md"]);
        expect((await k.findAs(user.id, "atom.get", "pgfronttag", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["pg-guide.md"]);
        expect((await k.findAs(user.id, "atom.get", "pgbodyneedle", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["pg-guide.md"]);
        expect((await k.findAs(user.id, "atom.get", "pgcustomsumkw", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["pg-custom.md"]);
        expect((await k.findAs(user.id, "atom.get", "pgcustomfrontkw", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["pg-custom.md"]);
        expect((await k.findAs(user.id, "atom.get", "pgcustombodykw", 20, undefined, undefined, "text")).atoms.map(a => a.name)).toEqual(["pg-custom.md"]);
        expect((await k.findAs(user.id, "atom.get", "pgsneakykw", 20, undefined, undefined, "text")).atoms).toEqual([]);
        expect((await k.findAs(user.id, "atom.get", "pgsecretfront", 20, undefined, undefined, "text")).atoms).toEqual([]);
        expect((await k.findAs(user.id, "atom.get", "pgsecretbody", 20, undefined, undefined, "text")).atoms).toEqual([]);

        // CL4: EXPLAIN (FORMAT JSON) plan verification — populate 1,500 rows + ANALYZE and verify
        // real default-planner GIN/B-tree index usage (zero sequential scans).
        await k.transaction(async tx => {
          for (let i = 0; i < 1500; i++) {
            await tx.create({
              parent_id: workspace.id,
              doc: { name: `item-${String(i).padStart(4, "0")}-record`, type: "note.doc", body: `payload word${i} commonbucket` },
            });
          }
        });

        const raw = new SQL(parsePostgresUrl(url));
        try {
          await raw`VACUUM ANALYZE atom, name_key, name_text, name_del, atom_text`;
          const collectNodeTypes = (plan: Record<string, unknown>, out: string[] = []): string[] => {
            if (typeof plan["Node Type"] === "string") out.push(plan["Node Type"]);
            if (Array.isArray(plan.Plans)) {
              for (const child of plan.Plans) collectNodeTypes(child as Record<string, unknown>, out);
            }
            return out;
          };

          const [pKey] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON) SELECT id FROM name_key WHERE word = 0 AND key >= 'item-0010' AND key < 'item-0010\uFFFF' LIMIT 20
          `;
          expect(collectNodeTypes(pKey!["QUERY PLAN"][0]!.Plan).some(t => t.includes("Index"))).toBe(true);

          const [pTrgm] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON) SELECT id FROM name_text WHERE name_trgm @> ARRAY['v1.','1.2']::text[] AND strpos(name, 'v1.2') > 0 LIMIT 20
          `;
          const trgmNodes = collectNodeTypes(pTrgm!["QUERY PLAN"][0]!.Plan);
          expect(trgmNodes.some(t => t.includes("Bitmap Index Scan") || t.includes("Index"))).toBe(true);
          expect(trgmNodes).not.toContain("Seq Scan");

          const [pTsv] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON) SELECT id FROM atom_text WHERE tsv @@ '''word123'''::tsquery ORDER BY seq DESC LIMIT 1000
          `;
          const tsvNodes = collectNodeTypes(pTsv!["QUERY PLAN"][0]!.Plan);
          expect(tsvNodes.some(t => t.includes("Bitmap Index Scan") || t.includes("Index"))).toBe(true);
          expect(tsvNodes).not.toContain("Seq Scan");

          const [pDel] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON) SELECT id FROM name_del WHERE del = 'cafe' LIMIT 20
          `;
          expect(collectNodeTypes(pDel!["QUERY PLAN"][0]!.Plan).some(t => t.includes("Index"))).toBe(true);

          // SR13: pinned plans for subtree probe and small-folder text lookup.
          const [pSubtree] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON)
            SELECT id, parent_id, path, name, type, system, urn, updated_at
            FROM atom
            WHERE path >= 'a/' AND path < 'a0'
            ORDER BY path ASC
            LIMIT 1001
          `;
          const subNodes = collectNodeTypes(pSubtree!["QUERY PLAN"][0]!.Plan);
          expect(subNodes.some(t => t.includes("Index Scan"))).toBe(true);
          expect(subNodes).not.toContain("Seq Scan");

          const [pTextByIds] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON)
            SELECT id FROM atom_text
            WHERE id = ANY(ARRAY['id-1','id-2']::text[])
              AND tsv @@ '''word123'''::tsquery
            ORDER BY seq DESC
            LIMIT 2
          `;
          const tbiNodes = collectNodeTypes(pTextByIds!["QUERY PLAN"][0]!.Plan);
          expect(tbiNodes.some(t => t.includes("Index Scan"))).toBe(true);
          expect(tbiNodes).not.toContain("Seq Scan");
        } finally {
          await raw.close();
        }
      } finally {
        await k.close();
      }
    });
  });

  test("SR13: PostgreSQL place { under } / { outside } parity, 1,000/1,001 boundary, hidden subfolder, and > 1,000 outside + 1 inside", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { unindexed: ["sessions"] });
      try {
        await loadSnapshot(asModel(k), await readSnapshot(join(import.meta.dir, "..", "..", "seed", "system.yaml")));
        const root = (await k.byUrn("user/root"))!;
        const alice = await k.create({ parent_id: (await k.byUrn("users"))!.id, doc: { name: "sr13-alice", type: "atom.user" } });
        const role = await k.create({ parent_id: (await k.byUrn("roles"))!.id, doc: { name: "sr13-reader", type: "atom.role" } });
        await k.create({ parent_id: role.id, doc: { name: (await k.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
        const rbac = (await k.byUrn("rbac"))!;
        const grant = async (place: Atom, users: Atom[]) => {
          const list = await k.create({ parent_id: rbac.id, doc: { name: place.id, type: "atom.rbac" } });
          for (const u of users) await k.create({ parent_id: list.id, doc: { name: u.id, type: "atom.rbac.user", role_id: role.id } });
        };

        const scopeDir = await k.create({ parent_id: null, doc: { name: "PgFocus", type: "atom.folder" } });
        const hiddenSub = await k.create({ parent_id: scopeDir.id, doc: { name: "PgHidden", type: "atom.folder" } });
        const outsideDir = await k.create({ parent_id: null, doc: { name: "PgOutside", type: "atom.folder" } });
        await grant(scopeDir, [alice, root]);
        await grant(hiddenSub, [root]);
        await grant(outsideDir, [alice, root]);

        await k.transaction(async tx => {
          for (let i = 0; i < FIND_READS + 5; i++) {
            await tx.create({ parent_id: outsideDir.id, doc: { name: `pgflood-${i}`, type: "atom.file.text", text: "pgneedle flood" } });
          }
        });
        const insideName = await k.create({ parent_id: scopeDir.id, doc: { name: "pgflood-inside", type: "atom.file.text", text: "pgneedle inside" } });
        const hiddenHit = await k.create({ parent_id: hiddenSub.id, doc: { name: "pgflood-secret", type: "atom.file.text", text: "pgneedle secret" } });

        // > 1,000 outside + 1 inside found (name and text).
        const underName = await k.findAs(alice.id, "atom.get", "pgflood", 20, undefined, undefined, "names", { under: scopeDir.id });
        const underText = await k.findAs(alice.id, "atom.get", "pgneedle", 20, undefined, undefined, "text", { under: scopeDir.id });
        expect(underName.atoms.map(a => a.id)).toEqual([insideName.id]);
        expect(underText.atoms.map(a => a.id)).toEqual([insideName.id]);

        // Hidden subfolder match in neither part; `scopeDir` itself in `{ outside }`.
        const outName = await k.findAs(alice.id, "atom.get", "pgflood", 20, undefined, undefined, "names", { outside: scopeDir.id });
        expect(outName.atoms.map(a => a.id)).not.toContain(insideName.id);
        expect(outName.atoms.map(a => a.id)).not.toContain(hiddenHit.id);
        expect((await k.findAs(alice.id, "atom.get", "PgFocus", 20, undefined, undefined, "names", { outside: scopeDir.id })).atoms.map(a => a.id)).toContain(scopeDir.id);

        // 1,000 vs 1,001 boundary with > 1,000 matching atoms outside:
        // closed subfolder (998 -> 999 hidden) keeps the same answer; visible 1,001+ flips to index road.
        const leakHid = await k.create({ parent_id: scopeDir.id, doc: { name: "PgLeakHid", type: "atom.folder" } });
        await grant(leakHid, [root]);
        await k.transaction(async tx => {
          for (let i = 0; i < FIND_READS - 2; i++) await tx.create({ parent_id: leakHid.id, doc: { name: `lh-${i}`, type: "atom" } });
        });
        expect((await k.findAs(alice.id, "atom.get", "pgflood", 20, undefined, undefined, "names", { under: scopeDir.id })).atoms.map(a => a.id)).toEqual([insideName.id]);
        await k.create({ parent_id: leakHid.id, doc: { name: "lh-extra", type: "atom" } });
        expect((await k.findAs(alice.id, "atom.get", "pgflood", 20, undefined, undefined, "names", { under: scopeDir.id })).atoms.map(a => a.id)).toEqual([insideName.id]);

        const thousand = await k.create({ parent_id: null, doc: { name: "PgThousand", type: "atom.folder" } });
        await grant(thousand, [alice]);
        await k.transaction(async tx => {
          for (let i = 0; i < FIND_READS; i++) await tx.create({ parent_id: thousand.id, doc: { name: `f-${i}`, type: "atom" } });
        });
        // Small-folder `more: true` when > limit matches exist (tested at exactly 1,000 visible, before `pglargehit` tips to index road).
        const smallMore = await k.findAs(alice.id, "atom.get", "f-", 2, undefined, undefined, "names", { under: thousand.id });
        expect(smallMore.atoms).toHaveLength(2);
        expect(smallMore.more).toBe(true);

        const largeInside = await k.create({ parent_id: thousand.id, doc: { name: "pglargehit", type: "atom" } });
        await k.create({ parent_id: outsideDir.id, doc: { name: "pglargehit", type: "atom" } });
        const largeRes = await k.findAs(alice.id, "atom.get", "pglargehit", 20, undefined, undefined, "names", { under: thousand.id });
        expect(largeRes.atoms.map(a => a.id)).toEqual([largeInside.id]);
        expect(largeRes.more).toBe(false);

        // `ID_NAMED_TYPES` and secret folders excluded on the small-folder road.
        const pgIdTarget = await k.create({ parent_id: null, doc: { name: "PgIdNamedTarget", type: "atom.folder" } });
        const pgIdNamed = await k.create({ parent_id: rbac.id, doc: { name: pgIdTarget.id, type: "atom.rbac" } });
        expect((await k.findAs(root.id, "atom.get", pgIdTarget.id, 20, undefined, undefined, "names", { under: rbac.id })).atoms.map(a => a.id)).not.toContain(pgIdNamed.id);
        const sessionsDir = (await k.byUrn("sessions"))!;
        const sysDir = (await k.byUrn("system"))!;
        const pgSecretChild = await k.create({ parent_id: sessionsDir.id, doc: { name: "pgsecretneedle", type: "atom" } });
        expect((await k.findAs(root.id, "atom.get", "pgsecretneedle", 20, undefined, undefined, "names", { under: sysDir.id })).atoms.map(a => a.id)).not.toContain(pgSecretChild.id);

        // Seeded equivalence proof: small-folder `{ under }` === unscoped `findAs` filtered strictly to `eqScope` descendants.
        const noteType = await k.create({
          parent_id: (await k.byUrn("types"))!.id,
          doc: { name: "pgsr13.note", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
        });
        const eqScope = await k.create({ parent_id: null, doc: { name: "PgEqScope", type: "atom.folder" } });
        const eqInner = await k.create({ parent_id: eqScope.id, doc: { name: "PgEqInner", type: "atom.folder" } });
        const eqOwn = await k.create({ parent_id: eqScope.id, doc: { name: "PgEqOwn", type: "atom.folder" } });
        const eqSecret = await k.create({ parent_id: eqScope.id, doc: { name: "PgEqSecret", type: "atom.folder" } });
        await grant(eqScope, [alice, root]);
        await grant(eqSecret, [root]);
        const seededNames = [
          "café",
          "cafe",
          "Cafe Plan",
          "My cafe-notes",
          "ogrenci",
          "Öğrenci Listesi",
          "Işık",
          "isik",
          "ışık planı",
          "İSTANBUL",
          "istanbul guide",
          "a",
          "ab",
          "🚀 Launch",
          "launch 🚀 notes",
          "alpha-very-long-document-name-for-sr13-equivalence-proof-1",
          "alpha-very-long-document-name-for-sr13-equivalence-proof-2",
          "nots",
          "note",
          "note",
        ];
        for (let i = 0; i < seededNames.length; i++) {
          const parent = i % 3 === 0 ? eqInner.id : i % 3 === 1 ? eqOwn.id : eqScope.id;
          await k.create({
            parent_id: parent,
            doc: { name: seededNames[i]!, type: "pgsr13.note", body: i % 2 === 0 ? "sr13bodyword alpha" : "other text" },
          });
        }
        await k.create({ parent_id: eqSecret.id, doc: { name: "cafe secret", type: "pgsr13.note", body: "sr13bodyword hidden" } });
        const eqPrefix = eqScope.path.join("/") + "/";
        const eqQueries = ["cafe", "café", "ogrenci", "ışık", "isik", "istanbul", "a", "ab", "🚀", "note", "noet", "sr13bodyword", "alpha-very-long"];
        for (const q of eqQueries) {
          const full = await k.findAs(alice.id, "atom.get", q, 50, undefined, eqOwn.id, "all");
          const under = await k.findAs(alice.id, "atom.get", q, 50, undefined, eqOwn.id, "all", { under: eqScope.id });
          const expected = full.atoms
            .filter(a => a.path.join("/").startsWith(eqPrefix))
            .map(a => ({ id: a.id, found: a.found, matched: a.matched }));
          const actual = under.atoms.map(a => ({ id: a.id, found: a.found, matched: a.matched }));
          expect([q, expected.length > 0]).toEqual([q, true]);
          if (q === "sr13bodyword") {
            expect(under.atoms.some(a => a.found === "text")).toBe(true);
          }
          expect([q, actual]).toEqual([q, expected]);
        }
        void noteType;
      } finally {
        await k.close();
      }
    });
  }, 60_000);

  test("ST9, C5: multi-process contention against PostgreSQL preserves gap-free commit-ordered change numbers and sibling uniqueness", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url);
      const root = await k.create({ parent_id: null, doc: { name: "contend-root", type: "atom.folder" } });
      await k.close();

      // Write a tiny child worker script inside tempDir that opens PostgresKernel independently
      // and executes 25 concurrent writes + updates + deliberate duplicate-name contention.
      const workerPath = join(tempDir, "pg-contend-worker.ts");
      const kernelMod = join(import.meta.dir, "kernel.ts");
      writeFileSync(
        workerPath,
        `import { Kernel } from ${JSON.stringify(kernelMod)};
const url = process.env.WORKER_PG_URL!;
const rootId = process.env.WORKER_ROOT_ID!;
const wid = process.env.WORKER_ID!;
const k = await Kernel.open(url, { wait: 15000 });
try {
  // Contend on one shared sibling name across all workers: exactly 1 succeeds, others get atom.name_taken.
  let wonShared = false;
  try {
    await k.create({ parent_id: rootId, doc: { name: "shared-race", type: "atom.folder" } });
    wonShared = true;
  } catch (e: any) {
    if (e?.code !== "atom.name_taken") throw e;
  }
  for (let i = 0; i < 20; i++) {
    const a = await k.create({ parent_id: rootId, doc: { name: \`w\${wid}-item-\${i}\`, type: "atom.folder", n: i } });
    await k.update(a.id, { doc: { name: a.name, type: "atom.folder", n: i + 100 } });
  }
  console.log(JSON.stringify({ wid, wonShared }));
} finally {
  await k.close();
}
`,
      );

      const workers = Array.from({ length: 4 }, (_, idx) =>
        Bun.spawn(["bun", workerPath], {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, WORKER_PG_URL: url, WORKER_ROOT_ID: root.id, WORKER_ID: String(idx) },
        }),
      );

      const results = await Promise.all(
        workers.map(async proc => {
          const [stdout, stderr, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          return { code, stdout: stdout.trim(), stderr: stderr.trim() };
        }),
      );

      for (const r of results) {
        if (r.code !== 0) throw new Error(`worker failed: ${r.stderr}`);
      }
      const parsed = results.map(r => JSON.parse(r.stdout) as { wid: string; wonShared: boolean });
      expect(parsed.filter(p => p.wonShared).length).toBe(1);

      // Verify exact gap-free contiguous C5 change numbers:
      // 1 (root) + 1 (shared-race) + 4 * 20 * 2 (create + update) = 162!
      const verify = await Kernel.open(url);
      try {
        const ch = await verify.changes(0, 1000);
        expect(ch.last).toBe(162);
        expect(ch.changes.length).toBe(162);
        expect(ch.changes.map(c => c.number)).toEqual(Array.from({ length: 162 }, (_, i) => i + 1));
        const kids = await verify.children(root.id, { limit: 1000 });
        expect(kids.atoms.length).toBe(81);
      } finally {
        await verify.close();
      }
    });
  }, 30_000);

  test("ST8, CL6, CL7: SQLite -> PostgreSQL -> SQLite export/import round-trip preserves IDs, shells, search, and archives", async () => {
    await withFreshDb(async pgUrl => {
      const workDir = mkdtempSync(join(tempDir, "st8-roundtrip-"));
      const sqliteSrc = join(workDir, "src.sqlite");
      const sqliteDst = join(workDir, "dst.sqlite");
      const pgUrlFile = join(workDir, "pg.url");
      writeFileSync(pgUrlFile, `${pgUrl}\n`, { mode: 0o600 });
      chmodSync(pgUrlFile, 0o600);

      const ndjson1 = join(workDir, "from-sqlite.ndjson");
      const ndjson2 = join(workDir, "from-pg.ndjson");
      const profileEnv: ProfileEnv = { env: { HOME: workDir }, platform: process.platform, channel: "stable" };

      // 1. Populate SQLite source store with users, secret folder shell + secret child, content, and a published registry version archive!
      const srcFilesDir = `${sqliteSrc}.files`;
      const pgFilesDir = join(workDir, "pg-files");
      const archStage1 = join(workDir, "arch-stage-1");
      const archStage2 = join(workDir, "arch-stage-2");
      mkdirSync(srcFilesDir, { mode: 0o700, recursive: true });
      mkdirSync(pgFilesDir, { mode: 0o700, recursive: true });

      // Build a real POSIX ustar `.tar.gz` archive for a published registry version.
      const fileContent = Buffer.from("export default function() { return 'ok'; }\n", "utf8");
      const hdr = Buffer.alloc(512, 0);
      hdr.write("flow.js", 0, 7, "utf8");
      hdr.write("0000644\0", 100, 8, "ascii");
      hdr.write("0000000\0", 108, 8, "ascii");
      hdr.write("0000000\0", 116, 8, "ascii");
      hdr.write(`${fileContent.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
      hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
      hdr.fill(0x20, 148, 156);
      hdr[156] = 0x30;
      hdr.write("ustar\0", 257, 6, "ascii");
      hdr.write("00", 263, 2, "ascii");
      let csum = 0;
      for (let i = 0; i < 512; i++) csum += hdr[i]!;
      hdr.write(`${csum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
      const bodyPad = Buffer.alloc(Math.ceil(fileContent.length / 512) * 512, 0);
      fileContent.copy(bodyPad);
      const gzBytes = Buffer.from(gzipSync(Buffer.concat([hdr, bodyPad, Buffer.alloc(1024, 0)])));
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(gzBytes);
      const archDigest = `sha256-${hasher.digest("hex")}`;
      writeFileSync(join(srcFilesDir, archDigest), gzBytes, { mode: 0o600 });

      const kSrc = await SqliteKernel.open(sqliteSrc, { unindexed: ["sign-in", "vault"] });
      let noteId: Id;
      let signInId: Id;
      try {
        await kSrc.setSeedRevision(7);
        await kSrc.setKeyFingerprint("a".repeat(64));
        const types = await kSrc.create({ parent_id: null, doc: { name: "types", type: "atom.folder" }, urn: "types" });
        await kSrc.create({
          parent_id: types.id,
          doc: { name: "demo.note", type: "atom.type", paths: [{ name: "body", type: "string", search: true }] },
        });
        await kSrc.create({ parent_id: types.id, doc: { name: "site.pkg", type: "atom.type", extends: "registry.entry" } });
        await kSrc.create({ parent_id: types.id, doc: { name: "site.pkg.version", type: "atom.type", extends: "registry.version" } });
        const registry = await kSrc.create({ parent_id: null, doc: { name: "registry", type: "atom.folder" }, urn: "registry" });
        await kSrc.create({ parent_id: null, doc: { name: "archives", type: "atom.folder" }, urn: "archives" });
        const scope = await kSrc.create({ parent_id: registry.id, doc: { name: "@demo", type: "registry.scope" } });
        const entry = await kSrc.create({ parent_id: scope.id, doc: { name: "app", type: "site.pkg" } });
        await kSrc.create({
          parent_id: entry.id,
          doc: { name: "1.0.0", type: "site.pkg.version", files: { build: { digest: archDigest, size: gzBytes.length, count: 1 } } },
        });
        const signIn = await kSrc.create({ parent_id: null, doc: { name: "sign-in", type: "atom.folder" }, urn: "sign-in" });
        signInId = signIn.id;
        await kSrc.create({ parent_id: signIn.id, doc: { name: "secret-pw", type: "atom.user.password", hash: "topsecret" } });
        const docs = await kSrc.create({ parent_id: null, doc: { name: "docs", type: "atom.folder" } });
        const note = await kSrc.create({
          parent_id: docs.id,
          doc: { name: "migration-guide", type: "demo.note", body: "postgres roundtrip keyword" },
        });
        noteId = note.id;
      } finally {
        await kSrc.close();
      }

      // Verify CL6/CL16 CLI credential & secret-file protections on PostgreSQL targets:
      // 1) Embedded credentials in `--store` argv refused with `settings.invalid` (never echoing password).
      const credErr = await importStore({ store: pgUrl, inPath: ndjson1, env: {}, profileEnv }).then(() => null, e => e);
      expect(credErr?.code).toBe("settings.invalid");
      // 2) World-readable `0644` `--store-file` / `AVIOOS_STORE_FILE` refused by `readSecretFile` (CL16).
      const badModeFile = join(workDir, "bad-mode.url");
      writeFileSync(badModeFile, `${pgUrl}\n`, { mode: 0o644 });
      chmodSync(badModeFile, 0o644);
      const badModeErr = await importStore({ storeFile: badModeFile, inPath: ndjson1, env: {}, profileEnv }).then(() => null, e => e);
      expect(badModeErr?.code).toBe("settings.invalid");
      // 3) Kubernetes-style symlink (`..data/pg.url`) pointing to a `0600` secret file is accepted via `AVIOOS_STORE_FILE`.
      const symUrlFile = join(workDir, "k8s-pg.url");
      symlinkSync(pgUrlFile, symUrlFile);

      // 2. Export SQLite (with `--archives`) -> import into PostgreSQL via `AVIOOS_STORE_FILE` + `AVIOOS_FILES`.
      const exp1 = await exportStore({ store: sqliteSrc, out: ndjson1, archives: archStage1, env: {}, profileEnv });
      expect(exp1.atoms).toBe(12);
      expect(exp1.archives).toBe(1);
      expect(lstatSync(join(archStage1, archDigest)).mode & 0o777).toBe(0o600);

      const impPg = await importStore({
        inPath: ndjson1,
        archives: archStage1,
        env: { AVIOOS_STORE_FILE: symUrlFile, AVIOOS_FILES: pgFilesDir },
        profileEnv,
      });
      expect(impPg.atoms).toBe(13); // 12 exported atoms + 1 imported `registry.archive` child atom
      expect(impPg.archives).toBe(1);
      expect(impPg.store).toBe("(from store-file)");
      expect(readFileSync(join(pgFilesDir, archDigest)).equals(gzBytes)).toBe(true);

      // 3. Verify PostgreSQL store directly: IDs preserved, empty shell, no key_fingerprint, empty change, registry.archive refcount, search rebuilt!
      const kPg = await Kernel.open(pgUrl);
      try {
        const gotNote = await kPg.get(noteId!);
        expect(gotNote).not.toBeNull();
        expect(gotNote!.name).toBe("migration-guide");
        expect((await kPg.children(signInId!, { limit: 10 })).atoms).toEqual([]);
        expect(await kPg.seedRevision()).toBe(7);
        expect(await kPg.keyFingerprint()).toBeNull();
        expect((await kPg.changes(0, 10)).last).toBe(0);
        const archivesFolder = (await kPg.byUrn("archives"))!;
        const archAtom = await kPg.child(archivesFolder.id, archDigest);
        expect(archAtom).not.toBeNull();
        expect(archAtom!.doc.held).toBe(1);
        expect(archAtom!.doc.waiting).toBe(0);
        // Verify search index works on imported PostgreSQL atoms.
        const user = await kPg.create({ parent_id: null, doc: { name: "reader", type: "atom.user" } });
        const perms = await kPg.create({ parent_id: null, doc: { name: "permissions", type: "atom.folder" }, urn: "permissions" });
        const permGet = await kPg.create({ parent_id: perms.id, doc: { name: "atom.get", type: "atom.permission" }, urn: "permission/atom.get" });
        const roles = await kPg.create({ parent_id: null, doc: { name: "roles", type: "atom.folder" }, urn: "roles" });
        const role = await kPg.create({ parent_id: roles.id, doc: { name: "reader", type: "atom.role" } });
        await kPg.create({ parent_id: role.id, doc: { name: permGet.id, type: "atom.role.permission" } });
        const rbac = await kPg.create({ parent_id: null, doc: { name: "rbac", type: "atom.folder" }, urn: "rbac" });
        const gl = await kPg.create({ parent_id: rbac.id, doc: { name: gotNote!.parent_id!, type: "atom.rbac" } });
        await kPg.create({ parent_id: gl.id, doc: { name: user.id, type: "atom.rbac.user", role_id: role.id } });
        const found = await kPg.findAs(user.id, "atom.get", "roundtrip", 10, undefined, undefined, "text");
        expect(found.atoms.map(a => a.id)).toEqual([noteId!]);
      } finally {
        await kPg.close();
      }

      // 4. Export PostgreSQL (with `--archives` + `AVIOOS_FILES`) -> import back into fresh SQLite store!
      const exp2 = await exportStore({
        storeFile: pgUrlFile,
        out: ndjson2,
        archives: archStage2,
        env: { AVIOOS_FILES: pgFilesDir },
        profileEnv,
      });
      expect(exp2.atoms).toBeGreaterThanOrEqual(12);
      expect(exp2.archives).toBe(1);
      const impSqlite = await importStore({ store: sqliteDst, inPath: ndjson2, archives: archStage2, env: {}, profileEnv });
      expect(impSqlite.atoms).toBe(exp2.atoms + 1); // +1 imported `registry.archive` child atom
      expect(impSqlite.archives).toBe(1);
      expect(readFileSync(join(`${sqliteDst}.files`, archDigest)).equals(gzBytes)).toBe(true);

      const kDst = await SqliteKernel.open(sqliteDst);
      try {
        expect((await kDst.get(noteId!))?.name).toBe("migration-guide");
        expect(await kDst.seedRevision()).toBe(7);
        expect((await kDst.changes(0, 10)).last).toBe(0);
      } finally {
        await kDst.close();
      }
    });
  });

  test("C6 & A45: change pruning bounds kept rows and setKeyFingerprint atomically clears ephemeral on key replacement", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { plan: { format: FORMAT, steps: {}, kept: 5 } });
      try {
        for (let i = 0; i < 12; i++) {
          await k.create({ parent_id: null, doc: { name: `c6-${i}`, type: "atom.folder" } });
        }
        const ch = await k.changes(0, 100);
        expect(ch.missed).toBe(true);
        expect(ch.last).toBe(12);
        expect(ch.first).toBe(8);
        const tail = await k.changes(7, 100);
        expect(tail.missed).toBe(false);
        expect(tail.changes.map(c => c.number)).toEqual([8, 9, 10, 11, 12]);

        // A45: replacing key_fingerprint atomically deletes all `ephemeral` rows in the same write tx (and rolls back on tx error).
        const now = Date.now();
        await k.setKeyFingerprint("1".repeat(64));
        await k.ephemeral!.put("proof", "digest-a", Buffer.from("sealed-a"), now + 60_000, 100, now);
        expect(await k.ephemeral!.get("proof", "digest-a", now)).not.toBeNull();

        // Rollback preserves ephemeral row when key replacement transaction aborts.
        await expect(
          k.transaction(async tx => {
            await tx.setKeyFingerprint("2".repeat(64));
            throw new AtomError("input.invalid", "abort");
          }),
        ).rejects.toThrow();
        expect(await k.keyFingerprint()).toBe("1".repeat(64));
        expect(await k.ephemeral!.get("proof", "digest-a", now)).not.toBeNull();

        // Committed key replacement atomically wipes all `ephemeral` rows.
        await k.setKeyFingerprint("2".repeat(64));
        expect(await k.keyFingerprint()).toBe("2".repeat(64));
        expect(await k.ephemeral!.get("proof", "digest-a", now)).toBeNull();
      } finally {
        await k.close();
      }
    });
  });

  test("FL12, ST9: PostgreSQL scanPlacesAs and getMany match SQLite semantics (permissions, exclusions, probeChildren, bounds)", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url);
      try {
        const sys = await k.create({ parent_id: null, doc: { name: "system", type: "atom.folder", system: true }, urn: "system" });
        const perms = await k.create({ parent_id: sys.id, doc: { name: "permissions", type: "atom.folder", system: true }, urn: "permissions" });
        const roles = await k.create({ parent_id: sys.id, doc: { name: "roles", type: "atom.folder", system: true }, urn: "roles" });
        const rbac = await k.create({ parent_id: sys.id, doc: { name: "rbac", type: "atom.folder", system: true }, urn: "rbac" });
        const pGet = await k.create({ parent_id: perms.id, doc: { name: "atom.get", type: "atom.permission", system: true } });
        const pList = await k.create({ parent_id: perms.id, doc: { name: "atom.list", type: "atom.permission", system: true } });
        const rBoth = await k.create({ parent_id: roles.id, doc: { name: "reader", type: "atom.role", system: true } });
        await k.create({ parent_id: rBoth.id, doc: { name: pGet.id, type: "atom.role.permission", system: true } });
        await k.create({ parent_id: rBoth.id, doc: { name: pList.id, type: "atom.role.permission", system: true } });

        const alice = "pg-alice-001";
        const root = await k.create({ parent_id: null, doc: { name: "root", type: "atom.folder" } });
        const rootList = await k.create({ parent_id: rbac.id, doc: { name: root.id, type: "atom.rbac", system: true } });
        await k.create({ parent_id: rootList.id, doc: { name: alice, type: "atom.rbac.user", role_id: rBoth.id, system: true } });

        const alpha = await k.create({ parent_id: root.id, doc: { name: "alpha", type: "atom.folder" } });
        const beta = await k.create({ parent_id: root.id, doc: { name: "beta", type: "atom.folder" } });
        const secret = await k.create({ parent_id: root.id, doc: { name: "secret", type: "atom.folder" } });
        const hidden = await k.create({ parent_id: root.id, doc: { name: "hidden", type: "atom.folder" } });
        await k.create({ parent_id: rbac.id, doc: { name: hidden.id, type: "atom.rbac", system: true } });

        const aChild = await k.create({ parent_id: alpha.id, doc: { name: "a.txt", type: "atom.file.text", text: "hello" } });
        const aSub = await k.create({ parent_id: alpha.id, doc: { name: "sub", type: "atom.folder" } });
        const aDeep = await k.create({ parent_id: aSub.id, doc: { name: "deep.txt", type: "atom.file.text", text: "deep" } });
        const betaHidden = await k.create({ parent_id: beta.id, doc: { name: "only-hidden", type: "atom.folder" } });
        await k.create({ parent_id: rbac.id, doc: { name: betaHidden.id, type: "atom.rbac", system: true } });
        await k.create({ parent_id: secret.id, doc: { name: "vault-like", type: "atom.file.text", text: "secret" } });
        await k.create({ parent_id: hidden.id, doc: { name: "unseen", type: "atom.file.text", text: "nope" } });

        // Breadth depth 1 + W3-safe probeChildren + needsMore loop (`gamma` has [00-hidden, 01-visible])
        const gamma = await k.create({ parent_id: root.id, doc: { name: "gamma", type: "atom.folder" } });
        const gammaHidden = await k.create({ parent_id: gamma.id, doc: { name: "00-hidden", type: "atom.folder" } });
        await k.create({ parent_id: rbac.id, doc: { name: gammaHidden.id, type: "atom.rbac", system: true } });
        const gammaVisible = await k.create({ parent_id: gamma.id, doc: { name: "01-visible", type: "atom.file.text", text: "ok" } });

        const d1 = await k.scanPlacesAs(alice, root.id, {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "breadth",
          maxDepth: 1,
          excluding: [secret.id],
          probeChildren: true,
        });
        expect(d1.places.map(p => p.name)).toEqual(["alpha", "beta", "gamma"]);
        expect(d1.hasChildren.has(alpha.id)).toBe(true);
        expect(d1.hasChildren.has(beta.id)).toBe(false);
        expect(d1.hasChildren.has(gamma.id)).toBe(true);
        expect(d1.hasChildren.has(root.id)).toBe(false);
        expect(d1.truncated).toBe(false);

        // Breadth depth 2 + limit truncation
        const d2 = await k.scanPlacesAs(alice, root.id, {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "breadth",
          maxDepth: 2,
          excluding: [secret.id],
          probeChildren: true,
        });
        expect(d2.places.map(p => p.name)).toEqual(["alpha", "beta", "gamma", "a.txt", "sub", "01-visible"]);
        expect(d2.hasChildren.has(aSub.id)).toBe(true);
        expect(d2.truncated).toBe(false);

        // `excluding` ancestor of root returns empty; `allow` prunes subtree.
        const underEx = await k.scanPlacesAs(alice, alpha.id, { permission: "atom.get", excluding: [root.id] });
        expect(underEx.places).toEqual([]);
        expect(underEx.visited).toBe(0);

        // Path scan + deterministic `maxVisited` right before excluded `shut` subtree
        const pathScan = await k.scanPlacesAs(alice, root.id, {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "path",
          excluding: [secret.id],
        });
        expect(pathScan.places.map(p => p.id).sort()).toEqual([alpha.id, beta.id, gamma.id, aChild.id, aSub.id, aDeep.id, gammaVisible.id].sort());
        expect(pathScan.truncated).toBe(false);

        const orderedTop = [alpha, beta, gamma].sort((a, b) => (a.id < b.id ? -1 : 1));
        const midShut = orderedTop[1]!;
        const beforeShut = await k.scanPlacesAs(alice, root.id, {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "path",
          excluding: [midShut.id, secret.id, hidden.id],
        });
        const midShutPath = midShut.path.join("/");
        const beforeCount = beforeShut.places.filter(p => p.path < midShutPath).length;
        expect(beforeCount).toBeGreaterThan(0);
        const exactShutBoundary = await k.scanPlacesAs(alice, root.id, {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "path",
          maxVisited: beforeCount,
          excluding: [midShut.id, secret.id, hidden.id],
        });
        expect(exactShutBoundary.visited).toBe(beforeCount);
        expect(exactShutBoundary.truncated).toBe(true);

        // Multi-top `scanPlacesAs`: parity with SQLite (tops first, limit, depth below tops, overlapping tops deduplicated).
        expect(await k.scanPlacesAs(alice, [], { permission: "atom.get" })).toEqual({
          places: [],
          hasChildren: new Set(),
          visited: 0,
          truncated: false,
        });
        const multiBreadth = await k.scanPlacesAs(alice, [alpha.id, gamma.id], {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "breadth",
          maxDepth: 1,
          probeChildren: true,
          excluding: [secret.id, hidden.id],
        });
        expect(multiBreadth.places.map(p => p.id)).toEqual([alpha.id, gamma.id, aChild.id, aSub.id, gammaVisible.id]);
        expect(multiBreadth.hasChildren.has(alpha.id)).toBe(true);
        expect(multiBreadth.hasChildren.has(gamma.id)).toBe(true);
        expect(multiBreadth.hasChildren.has(aSub.id)).toBe(true);
        expect(multiBreadth.truncated).toBe(false);

        const multiBreadthLimited = await k.scanPlacesAs(alice, [alpha.id, gamma.id], {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "breadth",
          maxDepth: 1,
          limit: 3,
          excluding: [secret.id, hidden.id],
        });
        expect(multiBreadthLimited.places.map(p => p.id)).toEqual([alpha.id, gamma.id, aChild.id]);
        expect(multiBreadthLimited.truncated).toBe(true);

        const overlapBreadth = await k.scanPlacesAs(alice, [aSub.id, alpha.id], {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "breadth",
          maxDepth: 2,
          excluding: [secret.id, hidden.id],
        });
        expect(new Set(overlapBreadth.places.map(p => p.id)).size).toBe(overlapBreadth.places.length);
        expect(overlapBreadth.places.map(p => p.id)).toEqual([aSub.id, alpha.id, aDeep.id, aChild.id]);

        const multiPath = await k.scanPlacesAs(alice, [alpha.id, gamma.id], {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "path",
          excluding: [secret.id, hidden.id],
        });
        expect(multiPath.places[0]!.id).toBe(alpha.id);
        expect(new Set(multiPath.places.map(p => p.id)).size).toBe(multiPath.places.length);
        expect(multiPath.places.map(p => p.id).sort()).toEqual([alpha.id, aChild.id, aSub.id, aDeep.id, gamma.id, gammaVisible.id].sort());
        expect(multiPath.truncated).toBe(false);

        const overlapPath = await k.scanPlacesAs(alice, [aSub.id, alpha.id], {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "path",
          excluding: [secret.id, hidden.id],
        });
        expect(new Set(overlapPath.places.map(p => p.id)).size).toBe(overlapPath.places.length);
        expect(overlapPath.places.map(p => p.id).sort()).toEqual([alpha.id, aChild.id, aSub.id, aDeep.id].sort());

        const multiPathLimited = await k.scanPlacesAs(alice, [alpha.id, gamma.id], {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "path",
          limit: 5,
          excluding: [secret.id, hidden.id],
        });
        expect(multiPathLimited.places.length).toBe(5);
        expect(multiPathLimited.truncated).toBe(true);

        // Path-mode visit-budget boundary and breadth-mode overlapping-top hasChildren parity.
        const exactBudgetScan = await k.scanPlacesAs(alice, [alpha.id, gamma.id], {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "path",
          maxVisited: 5,
          excluding: [secret.id, hidden.id],
        });
        expect(exactBudgetScan.visited).toBe(5);
        expect(exactBudgetScan.truncated).toBe(true);

        const overlapParentOnly = await k.transaction(async tx => {
          const p = await tx.create({ parent_id: root.id, doc: { name: "pg-only-parent", type: "atom.folder" } });
          const c = await tx.create({ parent_id: p.id, doc: { name: "pg-only-child", type: "atom.folder" } });
          return { p, c };
        });
        const overlapHasChild = await k.scanPlacesAs(alice, [overlapParentOnly.p.id, overlapParentOnly.c.id], {
          permission: "atom.list",
          alsoPermission: "atom.get",
          order: "breadth",
          maxDepth: 1,
          probeChildren: true,
          excluding: [secret.id, hidden.id],
        });
        expect(overlapHasChild.hasChildren.has(overlapParentOnly.p.id)).toBe(true);

        // Batched getMany preserves requested order, keeps duplicates, omits missing IDs.
        const many = await k.getMany([aDeep.id, "missing-pg", aChild.id, aDeep.id]);
        expect(many.map(a => a.id)).toEqual([aDeep.id, aChild.id, aDeep.id]);

        // EXPLAIN (FORMAT JSON): confirm breadth JOIN LATERAL, probeChildren, path scan, and getMany use indexes (zero Seq Scan / Hash Join).
        const raw = new SQL(parsePostgresUrl(url));
        const collectNodeTypes = (plan: Record<string, unknown>, out: string[] = []): string[] => {
          if (typeof plan["Node Type"] === "string") out.push(plan["Node Type"]);
          if (Array.isArray(plan.Plans)) {
            for (const child of plan.Plans) collectNodeTypes(child as Record<string, unknown>, out);
          }
          return out;
        };
        try {
          // Seed 40 distinct folders x 10 children so `parent_id` has realistic selectivity for PostgreSQL's planner.
          await k.transaction(async tx => {
            for (let f = 0; f < 40; f++) {
              const dir = await tx.create({ parent_id: root.id, doc: { name: `pad-dir-${String(f).padStart(3, "0")}`, type: "atom.folder" } });
              for (let i = 0; i < 10; i++) {
                await tx.create({ parent_id: dir.id, doc: { name: `pad-${String(i).padStart(3, "0")}.txt`, type: "atom.file.text", text: "pad".repeat(40) } });
              }
            }
          });
          await raw`VACUUM ANALYZE atom`;
          const frontierIds = [alpha.id, beta.id, gamma.id];
          const alphaPath = alpha.path.join("/");
          const [pBreadth] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON)
            SELECT c.id, c.parent_id, c.path, c.name, c.type, c.system
            FROM (
              SELECT pid COLLATE "C" AS pid, ord
              FROM unnest(${raw.array(frontierIds, "TEXT")}::text[]) WITH ORDINALITY AS u(pid, ord)
              ORDER BY ord ASC
              OFFSET 0
            ) p
            JOIN LATERAL (
              SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system
              FROM atom a
              WHERE coalesce(a.parent_id, '') = p.pid
              ORDER BY a.name ASC
              LIMIT 50
            ) c ON true
            ORDER BY p.ord ASC, c.name ASC
            LIMIT 50
          `;
          const breadthNodes = collectNodeTypes(pBreadth!["QUERY PLAN"][0]!.Plan);
          expect(breadthNodes.some(t => t.includes("Index"))).toBe(true);
          expect(breadthNodes).not.toContain("Seq Scan");
          expect(breadthNodes).not.toContain("Hash Join");

          const [pProbe] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON)
            SELECT c.id, c.parent_id, c.path, c.name, c.type, c.system
            FROM (
              SELECT pid COLLATE "C" AS pid, ord
              FROM unnest(${raw.array(frontierIds, "TEXT")}::text[]) WITH ORDINALITY AS u(pid, ord)
              ORDER BY ord ASC
              OFFSET 0
            ) p
            JOIN LATERAL (
              SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system
              FROM atom a
              WHERE coalesce(a.parent_id, '') = p.pid
              ORDER BY a.name ASC
              LIMIT 1
            ) c ON true
            ORDER BY p.ord ASC
            LIMIT 50
          `;
          const probeNodes = collectNodeTypes(pProbe!["QUERY PLAN"][0]!.Plan);
          expect(probeNodes.some(t => t.includes("Index"))).toBe(true);
          expect(probeNodes).not.toContain("Seq Scan");
          expect(probeNodes).not.toContain("Hash Join");

          const [pPath] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON)
            SELECT id, parent_id, path, name, type, system
            FROM atom
            WHERE path >= ${`${alphaPath}/`} AND path < ${`${alphaPath}0`}
            ORDER BY path ASC
            LIMIT 200
          `;
          const pathNodes = collectNodeTypes(pPath!["QUERY PLAN"][0]!.Plan);
          expect(pathNodes.some(t => t.includes("Index"))).toBe(true);
          expect(pathNodes).not.toContain("Seq Scan");

          const [pMany] = await raw<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON)
            SELECT * FROM atom WHERE id = ANY(${raw.array([alpha.id, beta.id], "TEXT")})
          `;
          const manyNodes = collectNodeTypes(pMany!["QUERY PLAN"][0]!.Plan);
          expect(manyNodes.some(t => t.includes("Index"))).toBe(true);
          expect(manyNodes).not.toContain("Seq Scan");
        } finally {
          await raw.close();
        }
      } finally {
        await k.close();
      }
    });
  });

  test("#297 Format 14+15 PG parity: upgrade 13->15 in one start (AVIOOS_UPGRADE_COPY=13), 14->15 draft.base, lock-free draft/opened, childrenAsLight, and Bin/BulkSubtree", async () => {
    await withFreshDb(async url => {
      // 1) Simulate Format 13 -> 15 upgrade in ONE start with AVIOOS_UPGRADE_COPY=13.
      const initK = await Kernel.open(url);
      await loadSnapshot(asModel(initK), await readSnapshot(seedFile));
      const rootUser = (await initK.byUrn("user/root"))!;
      const rootDir = (await initK.byUrn("userdir/root"))!;
      const folder = await initK.create({ parent_id: rootDir.id, doc: { name: "PgBox", type: "atom.folder" } }, rootUser.id);
      const child1 = await initK.create({ parent_id: folder.id, doc: { name: "PgNote1", type: "atom", body: "hello postgres" } }, rootUser.id);
      const child2 = await initK.create({ parent_id: folder.id, doc: { name: "PgNote2", type: "atom", body: "second note" } }, rootUser.id);
      await initK.close();

      const raw = new SQL(parsePostgresUrl(url));
      try {
        await raw`UPDATE store SET value = '13' WHERE name = 'format'`;
        await raw.unsafe("DROP INDEX IF EXISTS atom_ix_order");
        await raw.unsafe("DROP TABLE IF EXISTS atom_tag, atom_vec, vec_state, vec_queue, atom_edge, atom_link_pending, link_wake, bin_link, draft, opened, bin_grant, bin_atom, bin");
        await raw.unsafe("ALTER TABLE atom DROP COLUMN sort_key, DROP COLUMN IF EXISTS text_by, DROP COLUMN IF EXISTS text_via");
        await raw.unsafe("DELETE FROM store WHERE name = 'sorting'");
      } finally {
        await raw.close();
      }

      // Unacknowledged and mismatched upgradeCopy fail; AVIOOS_UPGRADE_COPY=13 upgrades 13 -> 15 in one start!
      expect(await catchCode(() => Kernel.open(url))).toBe("store.failed");
      expect(await catchCode(() => Kernel.open(url, { upgradeCopy: 14 }))).toBe("store.failed");
      const k = await Kernel.open(url, { upgradeCopy: 13 });
      const k2 = await Kernel.open(url);
      try {
        // 2) `childrenAsLight` returns light rows with `urn` and without `doc`/`config`.
        const light = await k.childrenAsLight(rootUser.id, "atom.list", folder.id, { limit: 10 }, "atom.get");
        expect(light.atoms.map(a => a.name)).toEqual(["PgNote1", "PgNote2"]);
        expect(light.atoms[0]!.urn).toBeNull();
        expect("doc" in (light.atoms[0] as unknown as Record<string, unknown>)).toBe(false);
        expect("config" in (light.atoms[0] as unknown as Record<string, unknown>)).toBe(false);
        const lightRoots = await k.childrenAsLight(rootUser.id, "atom.list", null, { limit: 20 }, "atom.get");
        expect(lightRoots.atoms.some(a => a.urn === "system")).toBe(true);

        // 3) `putDraft`, `deleteDraft`, and `recordOpened` execute OUTSIDE `STORE_WRITE_LOCK`!
        // Hold `STORE_WRITE_LOCK` in `k` while `k2` writes draft + opened concurrently without blocking!
        let releaseLock!: () => void;
        let lockHeld!: () => void;
        const heldPromise = new Promise<void>(r => { lockHeld = r; });
        const releasePromise = new Promise<void>(r => { releaseLock = r; });
        const txHolder = k.transaction(async tx => {
          await tx.update(child1.id, { doc: { ...child1.doc, note: "holding lock" } }, rootUser.id);
          lockHeld();
          await releasePromise;
        }, rootUser.id);

        await heldPromise;
        const nowMs = Date.now();
        const sampleBase = "b".repeat(64);
        const unicodeDraft = "concurrent draft ğüşiöç 🚀";
        await k2.putDraft({ userId: rootUser.id, atomId: child1.id, app: "@avioos/editor", revision: 1, base: sampleBase, text: unicodeDraft, at: nowMs });
        await k2.putDraft({ userId: rootUser.id, atomId: child2.id, app: "@avioos/editor", revision: 1, base: null, text: "to delete", at: nowMs });
        expect((await k2.getDraft(rootUser.id, child2.id))?.base).toBeNull();
        expect(await k2.deleteDraft(rootUser.id, child2.id)).toBe(true);
        await k2.recordOpened([{ userId: rootUser.id, atomId: child1.id, at: nowMs }]);
        const gotDraft = await k2.getDraft(rootUser.id, child1.id);
        expect(gotDraft?.text).toBe(unicodeDraft);
        expect(gotDraft?.base).toBe(sampleBase);
        const draftMetas = await k2.listDraftMetas(rootUser.id);
        expect(draftMetas.length).toBe(1);
        expect(draftMetas[0]).toMatchObject({ atomId: child1.id, app: "@avioos/editor", base: sampleBase, size: Buffer.byteLength(unicodeDraft, "utf8") });
        expect("text" in (draftMetas[0] as unknown as Record<string, unknown>)).toBe(false);
        expect(await k2.getDraft(rootUser.id, child2.id)).toBeNull();
        expect((await k2.listOpened(rootUser.id)).map(o => o.atomId)).toEqual([child1.id]);
        // CL2 parity: raw NUL in draft text and invalid `base` refused with input.invalid.
        expect(await catchCode(() => k2.putDraft({ userId: rootUser.id, atomId: child1.id, app: "@avioos/editor", revision: 1, base: null, text: "bad\u0000", at: nowMs }))).toBe("input.invalid");
        expect(await catchCode(() => k2.putDraft({ userId: rootUser.id, atomId: child1.id, app: "@avioos/editor", revision: 1, base: "", text: "ok", at: nowMs }))).toBe("input.invalid");
        expect(await catchCode(() => k2.putDraft({ userId: rootUser.id, atomId: child1.id, app: "@avioos/editor", revision: 1, base: "x\u0000y", text: "ok", at: nowMs }))).toBe("input.invalid");
        expect(await catchCode(() => k2.putDraft({ userId: rootUser.id, atomId: child1.id, app: "@avioos/editor", revision: 1, base: "x".repeat(129), text: "ok", at: nowMs }))).toBe("input.invalid");
        // FL15: `reconcileDraftAfterSave` executes OUTSIDE `STORE_WRITE_LOCK` (rebase same-base, skip other-base, delete equal-text).
        const nextBase = "c".repeat(64);
        const otherBase = "d".repeat(64);
        expect(await k2.reconcileDraftAfterSave(rootUser.id, child1.id, "@avioos/editor", "older-saved", otherBase, 2, nextBase)).toBe("none");
        expect((await k2.getDraft(rootUser.id, child1.id, "@avioos/editor"))?.base).toBe(sampleBase);
        expect(await k2.reconcileDraftAfterSave(rootUser.id, child1.id, "@avioos/editor", "older-saved", sampleBase, 2, nextBase)).toBe("rebased");
        const rebased = await k2.getDraft(rootUser.id, child1.id, "@avioos/editor");
        expect(rebased?.text).toBe(unicodeDraft);
        expect(rebased?.revision).toBe(2);
        expect(rebased?.base).toBe(nextBase);
        expect(await k2.reconcileDraftAfterSave(rootUser.id, child1.id, "@avioos/editor", unicodeDraft, nextBase, 3, otherBase)).toBe("deleted");
        expect(await k2.getDraft(rootUser.id, child1.id, "@avioos/editor")).toBeNull();
        // Restore child1 draft for downstream purge checks.
        await k2.putDraft({ userId: rootUser.id, atomId: child1.id, app: "@avioos/editor", revision: 1, base: sampleBase, text: unicodeDraft, at: nowMs });
        releaseLock();
        await txHolder;

        // Verify LIGHT_ATOM_SQL_PG uses Index Scan on atom_pkey (no Seq Scan).
        const rawPlan = new SQL(parsePostgresUrl(url));
        const nodeTypesOf = (plan: Record<string, unknown>): string[] => {
          const out: string[] = [];
          if (typeof plan["Node Type"] === "string") out.push(plan["Node Type"]);
          if (Array.isArray(plan.Plans)) {
            for (const sub of plan.Plans) out.push(...nodeTypesOf(sub as Record<string, unknown>));
          }
          return out;
        };
        try {
          const [pLight] = await rawPlan<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }[]>`
            EXPLAIN (FORMAT JSON)
            SELECT id, parent_id, path, name, type, system, updated_at, updated_by, updated_via
            FROM atom
            WHERE id = ANY(${rawPlan.array([child1.id, child2.id], "TEXT")}::text[])
          `;
          const lightNodes = nodeTypesOf(pLight!["QUERY PLAN"][0]!.Plan);
          expect(lightNodes.some(t => t.includes("Index"))).toBe(true);
          expect(lightNodes).not.toContain("Seq Scan");
        } finally {
          await rawPlan.close();
        }

        // 4) Move subtree to Bin (`moveToBin`) WITH non-empty `grants`, list/read Bin, and restore via `insertBulkSubtree` (1 `created` change, `atoms: 3`).
        const adminsGroup = (await k.byUrn("group/administrators"))!.id;
        const ownerRole = (await k.byUrn("role/owner"))!.id;
        const stats = await k.subtreeBinStats(folder.id, 5000, 32 * 1024 * 1024);
        expect(stats?.atoms).toBe(3);
        const moved = await k.moveToBin({
          atomId: folder.id,
          binId: "pg-bin-1",
          ownerId: rootUser.id,
          by: rootUser.id,
          byVia: null,
          byAllowedBy: null,
          fromParent: rootDir.id,
          name: folder.name,
          rootId: folder.id,
          rootType: folder.type,
          at: nowMs,
          atoms: stats!.atoms,
          bytes: stats!.bytes,
          grants: [
            { atomId: folder.id, kind: "list", principalId: "", roleId: "" },
            { atomId: folder.id, kind: "group", principalId: adminsGroup, roleId: ownerRole },
            { atomId: folder.id, kind: "user", principalId: rootUser.id, roleId: ownerRole },
          ],
          shareCount: 1,
          asked: rootUser.id,
        });
        expect(moved.removed).toBe(3);
        expect((await k.listBin(rootUser.id, nowMs)).entries.map(e => e.id)).toEqual(["pg-bin-1"]);
        expect((await k.binGrants("pg-bin-1")).length).toBe(3);
        // Draft & opened kept while in Bin!
        expect((await k.getDraft(rootUser.id, child1.id))?.text).toBe(unicodeDraft);
        // CL2 parity: binAtomIds returns unexpired binned IDs for matching owner(s) alone.
        expect([...(await k.binAtomIds([rootUser.id], [child1.id, "not-there"], nowMs))]).toEqual([child1.id]);
        expect([...(await k.binAtomIds([rootUser.id, null], [child1.id, folder.id], nowMs))].sort()).toEqual([child1.id, folder.id].sort());
        expect((await k.binAtomIds([null], [child1.id], nowMs)).size).toBe(0);
        expect((await k.binAtomIds([rootUser.id], [child1.id], nowMs + 31 * 86_400_000)).size).toBe(0);

        const rows = await k.binAtoms("pg-bin-1");
        expect(rows.length).toBe(3);
        const beforeChange = (await k.changes(Number.MAX_SAFE_INTEGER)).last;
        await k.insertBulkSubtree({
          atoms: rows.map(r => ({
            id: r.id,
            parent_id: r.parent_id,
            path: r.path,
            name: r.name,
            type: r.type,
            system: r.system,
            doc: JSON.parse(r.doc),
            docText: r.doc,
            config: r.config === null ? null : JSON.parse(r.config),
            configText: r.config,
            urn: r.urn,
            revision: r.id === folder.id ? r.revision + 1 : r.revision,
            created_at: r.created_at,
            updated_at: r.updated_at,
            created_by: r.created_by,
            updated_by: r.updated_by,
            created_via: r.created_via,
            updated_via: r.updated_via,
            text_by: r.text_by,
            text_via: r.text_via,
          })),
          grants: [
            {
              atomId: folder.id,
              grants: [
                { kind: "group", principalId: adminsGroup, roleId: ownerRole },
                { kind: "user", principalId: rootUser.id, roleId: ownerRole },
              ],
            },
          ],
          rootId: folder.id,
          by: rootUser.id,
          deleteBinId: "pg-bin-1",
        });
        const afterChanges = (await k.changes(beforeChange)).changes;
        expect(afterChanges.length).toBe(1);
        expect(afterChanges[0]!.kind).toBe("created");
        expect(afterChanges[0]!.atoms).toBe(3);
        expect((await k.get(folder.id))?.revision).toBe(folder.revision + 1);
        expect((await k.get(child2.id))?.name).toBe("PgNote2");
        const rbacFolder = (await k.byUrn("rbac"))!;
        expect(await k.child(rbacFolder.id, folder.id)).not.toBeNull();

        // 4b) #297: `canMany` and `binGrantSnapshot` match single `can` / grant lists on PostgreSQL.
        const snap = await k.binGrantSnapshot([folder.id, child1.id]);
        expect(snap.map(g => `${g.atomId}:${g.kind}:${g.principalId}`).sort()).toEqual(
          [
            `${folder.id}:list:`,
            `${folder.id}:group:${adminsGroup}`,
            `${folder.id}:user:${rootUser.id}`,
          ].sort(),
        );
        const perms = ["atom.get", "atom.delete", "system.get"];
        const checkIds = [folder.id, child1.id, "missing-pg-id"];
        const bulk = await k.canMany(rootUser.id, perms, checkIds);
        for (const aid of checkIds) {
          for (const perm of perms) {
            expect(bulk.get(aid)?.has(perm) ?? false).toBe(await k.can(rootUser.id, perm, aid));
          }
        }

        // 5) Transfer Bin to admin + expired purge removes drafts/opened too.
        await k.moveToBin({
          atomId: folder.id,
          binId: "pg-bin-2",
          ownerId: rootUser.id,
          by: rootUser.id,
          byVia: null,
          byAllowedBy: null,
          fromParent: rootDir.id,
          name: folder.name,
          rootId: folder.id,
          rootType: folder.type,
          at: nowMs,
          atoms: 3,
          bytes: stats!.bytes,
          grants: [],
          shareCount: 0,
          asked: rootUser.id,
        });
        expect(await k.transferBinToAdmin(rootUser.id)).toBe(1);
        const adminList = await k.listBin(null, nowMs);
        expect(adminList.entries[0]?.wasOwner).toBe(rootUser.id);
        const purged = await k.purgeExpiredBinStep(nowMs + 31 * 24 * 60 * 60 * 1000);
        expect(purged.purgedEntries).toBe(1);
        expect(await k.getDraft(rootUser.id, child1.id)).toBeNull();
        expect(await k.listOpened(rootUser.id)).toEqual([]);

        // 6) ST12: putDraft, deleteDraft, and recordOpened refuse with `store.too_new` if store format advances.
        const bump = new SQL(parsePostgresUrl(url));
        try {
          await bump`UPDATE store SET value = ${String(FORMAT + 1)} WHERE name = 'format'`;
        } finally {
          await bump.close();
        }
        expect(await catchCode(() => k2.putDraft({ userId: rootUser.id, atomId: child1.id, app: "@avioos/editor", revision: 1, base: null, text: "late", at: nowMs }))).toBe("store.too_new");
        expect(await catchCode(() => k2.deleteDraft(rootUser.id, child1.id))).toBe("store.too_new");
        expect(await catchCode(() => k2.reconcileDraftAfterSave(rootUser.id, child1.id, "@avioos/editor", "x", null, 2, null))).toBe("store.too_new");
        expect(await catchCode(() => k2.recordOpened([{ userId: rootUser.id, atomId: child1.id, at: nowMs }]))).toBe("store.too_new");
      } finally {
        await k2.close();
        await k.close();
      }
    });

    // 7) Format 14 -> 15 PG upgrade preserves pre-existing format-14 drafts with `base: null`.
    await withFreshDb(async url => {
      const initK = await Kernel.open(url);
      await loadSnapshot(asModel(initK), await readSnapshot(seedFile));
      const rootUser = (await initK.byUrn("user/root"))!;
      const rootDir = (await initK.byUrn("userdir/root"))!;
      const note = await initK.create({ parent_id: rootDir.id, doc: { name: "F14Draft", type: "atom" } }, rootUser.id);
      await initK.close();

      const raw = new SQL(parsePostgresUrl(url));
      try {
        await raw`DROP INDEX IF EXISTS atom_ix_order`;
        await raw.unsafe("DROP TABLE IF EXISTS atom_tag, atom_vec, vec_state, vec_queue, atom_edge, atom_link_pending, link_wake, bin_link");
        await raw`ALTER TABLE atom DROP COLUMN sort_key, DROP COLUMN IF EXISTS text_by, DROP COLUMN IF EXISTS text_via`;
        await raw`ALTER TABLE bin_atom DROP COLUMN IF EXISTS text_by, DROP COLUMN IF EXISTS text_via`;
        await raw`DELETE FROM store WHERE name = 'sorting'`;
        await raw`ALTER TABLE draft DROP COLUMN base`;
        await raw`UPDATE store SET value = '14' WHERE name = 'format'`;
        await raw`
          INSERT INTO draft (user_id, atom_id, app, revision, text, at)
          VALUES (${rootUser.id}, ${note.id}, '@avioos/editor', 1, 'pre-upgrade draft', ${Date.now()})
        `;
      } finally {
        await raw.close();
      }

      expect(await catchCode(() => Kernel.open(url))).toBe("store.failed");
      const upgraded = await Kernel.open(url, { upgradeCopy: 14 });
      try {
        const d = await upgraded.getDraft(rootUser.id, note.id);
        expect(d?.text).toBe("pre-upgrade draft");
        expect(d?.base).toBeNull();
        const sha = "e".repeat(64);
        await upgraded.putDraft({ userId: rootUser.id, atomId: note.id, app: "@avioos/editor", revision: 1, base: sha, text: "with base", at: Date.now() + 1 });
        expect((await upgraded.getDraft(rootUser.id, note.id))?.base).toBe(sha);
      } finally {
        await upgraded.close();
      }
    });
  });

  test("#309 Format 15 -> 16 PG upgrade: sort_key NOT NULL, atom_ix_order SQL, batchSize 50, write paths, and two-kernel stale SORTING", async () => {
    await withFreshDb(async url => {
      const initK = await Kernel.open(url);
      await loadSnapshot(asModel(initK), await readSnapshot(seedFile));
      const rootUser = (await initK.byUrn("user/root"))!;
      const rootDir = (await initK.byUrn("userdir/root"))!;
      const f2 = await initK.create({ parent_id: rootDir.id, doc: { name: "file 2", type: "atom" } }, rootUser.id);
      const f10 = await initK.create({ parent_id: rootDir.id, doc: { name: "file 10", type: "atom" } }, rootUser.id);
      await initK.close();

      const raw = new SQL(parsePostgresUrl(url));
      try {
        await raw`DROP INDEX IF EXISTS atom_ix_order`;
        await raw.unsafe("DROP TABLE IF EXISTS atom_tag, atom_vec, vec_state, vec_queue, atom_edge, atom_link_pending, link_wake, bin_link");
        await raw`ALTER TABLE atom DROP COLUMN sort_key, DROP COLUMN IF EXISTS text_by, DROP COLUMN IF EXISTS text_via`;
        await raw`ALTER TABLE bin_atom DROP COLUMN IF EXISTS text_by, DROP COLUMN IF EXISTS text_via`;
        await raw`DELETE FROM store WHERE name = 'sorting'`;
        await raw`UPDATE store SET value = '15' WHERE name = 'format'`;
      } finally {
        await raw.close();
      }

      expect(await catchCode(() => Kernel.open(url))).toBe("store.failed");
      const upgraded = await Kernel.open(url, { upgradeCopy: 15 });
      const checkAll = async (label: string) => {
        const db = new SQL(parsePostgresUrl(url));
        try {
          const rows = await db<{ id: string; name: string; sort_key: string }[]>`SELECT id, name, sort_key FROM atom`;
          expect(rows.length, label).toBeGreaterThan(50);
          for (const r of rows) expect(r.sort_key, `${label}: ${r.name}`).toBe(sortKey(r.name));
        } finally {
          await db.close();
        }
      };

      try {
        expect("sort_key" in (await upgraded.get(f2.id))!).toBe(false);
        expect("sort_key" in (await upgraded.get(f10.id))!).toBe(false);
        // Exercise create, rename (update), move, and bulk insert, checking whole table after each.
        const dest = await upgraded.create({ parent_id: rootDir.id, doc: { name: "dest 1", type: "atom.folder" } }, rootUser.id);
        await checkAll("after create");
        await upgraded.update(f2.id, { doc: { name: "file 30b", type: "atom" } }, rootUser.id);
        await checkAll("after rename");
        await upgraded.move(f10.id, dest.id, rootUser.id);
        await checkAll("after move");
        const bulkId = "bulk-309-pg-0001";
        await upgraded.transaction(tx =>
          tx.insertBulkSubtree({
            rootId: bulkId,
            atoms: [
              {
                id: bulkId,
                parent_id: dest.id,
                path: `${dest.path}${bulkId}/`,
                name: "Bulk 2",
                type: "atom",
                system: false,
                doc: { name: "Bulk 2", type: "atom" },
                docText: JSON.stringify({ name: "Bulk 2", type: "atom" }),
                config: null,
                configText: null,
                urn: null,
                revision: 1,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                created_by: rootUser.id,
                updated_by: rootUser.id,
                created_via: null,
                updated_via: null,
                text_by: null,
                text_via: null,
              },
            ],
            grants: [],
            by: rootUser.id,
          }),
        );
        await checkAll("after bulk insert");
      } finally {
        await upgraded.close();
      }

      const check = new SQL(parsePostgresUrl(url));
      try {
        const [sortingRow] = await check<{ value: string }[]>`SELECT value FROM store WHERE name = 'sorting'`;
        expect(sortingRow?.value).toBe(SORTING);
        const [ix] = await check<{ indexdef: string }[]>`
          SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'atom' AND indexname = 'atom_ix_order'
        `;
        expect(ix?.indexdef).toMatch(
          /^CREATE INDEX atom_ix_order ON \w+\.atom USING btree \(COALESCE\(parent_id, ''::text\), sort_key, name\)$/,
        );

        // Multi-batch backfill (batchSize = 50) + unchanged-row skip (IS DISTINCT FROM).
        await check`UPDATE store SET value = 'wrong-sorting-00' WHERE name = 'sorting'`;
        await check`UPDATE atom SET sort_key = 'BROKEN'`;
        await check.begin(async pgTx => {
          await backfillSortKeysPg(pgTx, 50);
        });
        const fixedRows = await check<{ id: string; name: string; sort_key: string; xmin: string }[]>`
          SELECT id, name, sort_key, xmin::text AS xmin FROM atom ORDER BY id
        `;
        expect(fixedRows.length).toBeGreaterThan(50);
        for (const r of fixedRows) expect(r.sort_key).toBe(sortKey(r.name));
        await check.begin(async pgTx => {
          await backfillSortKeysPg(pgTx, 50);
        });
        const afterNoop = await check<{ id: string; xmin: string }[]>`SELECT id, xmin::text AS xmin FROM atom ORDER BY id`;
        expect(afterNoop.map(r => r.xmin)).toEqual(fixedRows.map(r => r.xmin));

        // Corrupt SORTING + keys and verify reopen repairs both.
        await check`UPDATE store SET value = 'wrong-sorting-00' WHERE name = 'sorting'`;
        await check`UPDATE atom SET sort_key = 'BROKEN'`;
      } finally {
        await check.close();
      }

      const rebuilt = await Kernel.open(url);
      await rebuilt.close();
      await checkAll("after reopen rebuild");

      // Two-kernel stale SORTING write clears mark without refusing (create, nested rollback restore, rename, bulk insert).
      const kA = await Kernel.open(url);
      const kB = await Kernel.open(url);
      try {
        const setStaleMark = async () => {
          const r = new SQL(parsePostgresUrl(url));
          try {
            await r`UPDATE store SET value = 'other-sorting-00' WHERE name = 'sorting'`;
            await r`UPDATE atom SET sort_key = 'OTHER_KEY'`;
          } finally {
            await r.close();
          }
        };
        const readMark = async () => {
          const r = new SQL(parsePostgresUrl(url));
          try {
            const [mark] = await r<{ value: string }[]>`SELECT value FROM store WHERE name = 'sorting'`;
            return mark?.value ?? null;
          } finally {
            await r.close();
          }
        };

        // create
        await setStaleMark();
        const added = await kA.create({ parent_id: rootDir.id, doc: { name: "stale write 2", type: "atom" } }, rootUser.id);
        const mid = new SQL(parsePostgresUrl(url));
        try {
          const [mark] = await mid<{ value: string }[]>`SELECT value FROM store WHERE name = 'sorting'`;
          expect(mark).toBeUndefined();
          const [addedRow] = await mid<{ name: string; sort_key: string }[]>`SELECT name, sort_key FROM atom WHERE id = ${added.id}`;
          expect(addedRow!.sort_key).toBe(sortKey(addedRow!.name));
          const [oldRow] = await mid<{ sort_key: string }[]>`SELECT sort_key FROM atom WHERE id = ${f2.id}`;
          expect(oldRow!.sort_key).toBe("OTHER_KEY");
        } finally {
          await mid.close();
        }

        // nested rollback restores sortingChecked so outer create still clears the foreign mark
        await setStaleMark();
        await kA.transaction(async tx => {
          try {
            await tx.transaction(async inner => {
              await inner.create({ parent_id: rootDir.id, doc: { name: "rolled-back-309", type: "atom" } }, rootUser.id);
              throw new Error("force rollback");
            });
          } catch {
            // expected rollback
          }
          await tx.create({ parent_id: rootDir.id, doc: { name: "outer-after-rb", type: "atom" } }, rootUser.id);
        });
        expect(await readMark()).toBeNull();

        // rename (update)
        await setStaleMark();
        await kA.update(added.id, { doc: { name: "stale renamed 9", type: "atom" } }, rootUser.id);
        expect(await readMark()).toBeNull();

        // bulk insert
        await setStaleMark();
        const bulkStaleId = "bulk-309-stale-1";
        await kA.transaction(tx =>
          tx.insertBulkSubtree({
            rootId: bulkStaleId,
            atoms: [
              {
                id: bulkStaleId,
                parent_id: rootDir.id,
                path: `${rootDir.path}${bulkStaleId}/`,
                name: "Bulk Stale 3",
                type: "atom",
                system: false,
                doc: { name: "Bulk Stale 3", type: "atom" },
                docText: JSON.stringify({ name: "Bulk Stale 3", type: "atom" }),
                config: null,
                configText: null,
                urn: null,
                revision: 1,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                created_by: rootUser.id,
                updated_by: rootUser.id,
                created_via: null,
                updated_via: null,
                text_by: null,
                text_via: null,
              },
            ],
            grants: [],
            by: rootUser.id,
          }),
        );
        expect(await readMark()).toBeNull();
      } finally {
        await kB.close();
        await kA.close();
      }
      const kC = await Kernel.open(url);
      await kC.close();
      await checkAll("after two-kernel reopen");
    });
  });

  test("#309 H14 Commit 2 (PG): ordering, empty-key chars, 63x U+1D160 mark, v1 marks -> page 1, stale row, deleted/renamed cursor, and EXPLAIN", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url);
      await loadSnapshot(asModel(k), await readSnapshot(seedFile));
      const rootUser = (await k.byUrn("user/root"))!.id;
      const folder = await k.create({ parent_id: (await k.byUrn("userdir/root"))!.id, doc: { name: "PgOrderBox", type: "atom.folder" } }, rootUser);

      const emptyChars: string[] = [];
      for (let cp = 0x20; cp <= 0xffff; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const c = String.fromCodePoint(cp);
        if (sortKey(c) === "") emptyChars.push(c);
      }
      const tricky = [
        "Work",
        "drafts",
        "file 10",
        "file 2",
        "file 02",
        "café",
        "cafe",
        "I",
        "İ",
        "i",
        "ı",
        "\uffff",
        "\u{10000}",
        "\u{1D160}".repeat(63),
        ...emptyChars,
      ];
      for (const name of tricky) {
        await k.create({ parent_id: folder.id, doc: { name, type: "atom" } }, rootUser);
      }
      const expected = tricky.toSorted(compareNames);

      const walk = async (
        fn: (page: { limit: number; after?: string }) => Promise<{ atoms: { name: string }[]; next: string | null }>,
        limit: number,
      ): Promise<string[]> => {
        const out: string[] = [];
        let after: string | undefined;
        for (let i = 0; i < tricky.length + 10; i++) {
          const p = await fn(after === undefined ? { limit } : { limit, after });
          out.push(...p.atoms.map(a => a.name));
          if (p.next === null) return out;
          after = p.next;
        }
        throw new Error("pagination did not terminate");
      };

      expect(await walk(p => k.children(folder.id, p), 1)).toEqual(expected);
      expect(await walk(p => k.childrenAs(rootUser, "atom.list", folder.id, p), 1)).toEqual(expected);
      expect(await walk(p => k.childrenAsLight(rootUser, "atom.list", folder.id, p), 1)).toEqual(expected);

      // Legacy v1 marks -> page 1; wrong parent/user/permission -> page.invalid.
      const raw = new SQL(parsePostgresUrl(url));
      try {
        const [keyRow] = await raw<{ value: string }[]>`SELECT value FROM store WHERE name = 'mark_key'`;
        const marks = new Marks(keyRow!.value);
        const midName = expected[Math.floor(expected.length / 2)]!;
        const v1Children = marks.seal(JSON.stringify(["children", folder.id]), midName);
        const v1As = marks.seal(JSON.stringify(["childrenAs", folder.id, rootUser, "atom.list"]), midName);
        const v1Light = marks.seal(JSON.stringify(["childrenAsLight", folder.id, rootUser, "atom.list"]), midName);
        expect((await k.children(folder.id, { limit: 2, after: v1Children })).atoms.map(a => a.name)).toEqual(expected.slice(0, 2));
        expect((await k.childrenAs(rootUser, "atom.list", folder.id, { limit: 2, after: v1As })).atoms.map(a => a.name)).toEqual(expected.slice(0, 2));
        expect((await k.childrenAsLight(rootUser, "atom.list", folder.id, { limit: 2, after: v1Light })).atoms.map(a => a.name)).toEqual(expected.slice(0, 2));
        const v1Wrong = marks.seal(JSON.stringify(["children", "wrong-parent"]), midName);
        expect(await catchCode(() => k.children(folder.id, { limit: 2, after: v1Wrong }))).toBe("page.invalid");

        // EXPLAIN checks: atom_ix_order used with no Sort node for start and after queries.
        await raw.begin(async tx => {
          await tx`SET LOCAL enable_seqscan = off`;
          // Prevent fresh-table stats timing from picking Bitmap Heap Scan + Sort over Index Scan.
          await tx`SET LOCAL enable_bitmapscan = off`;
          const planStart = (
            await tx<{ "QUERY PLAN": string }[]>`
              EXPLAIN (FORMAT TEXT)
              SELECT * FROM atom
              WHERE (coalesce(parent_id, '') COLLATE "C") = ${folder.id}
                AND (sort_key COLLATE "C", name COLLATE "C") > (''::text COLLATE "C", ''::text COLLATE "C")
              ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
              LIMIT 10
            `
          ).map(r => r["QUERY PLAN"]).join("\n");
          expect(planStart).toContain("atom_ix_order");
          expect(planStart).not.toContain("Sort  (");

          const planAfter = (
            await tx<{ "QUERY PLAN": string }[]>`
              EXPLAIN (FORMAT TEXT)
              SELECT * FROM atom
              WHERE (coalesce(parent_id, '') COLLATE "C") = ${folder.id}
                AND (sort_key COLLATE "C", name COLLATE "C") > (
                  coalesce(
                    (SELECT sort_key FROM atom WHERE (coalesce(parent_id, '') COLLATE "C") = ${folder.id} AND (name COLLATE "C") = 'drafts'),
                    ${sortKey("drafts")}
                  ) COLLATE "C",
                  'drafts'::text COLLATE "C"
                )
              ORDER BY sort_key COLLATE "C" ASC, name COLLATE "C" ASC
              LIMIT 10
            `
          ).map(r => r["QUERY PLAN"]).join("\n");
          expect(planAfter).toContain("atom_ix_order");
          expect(planAfter).not.toContain("Sort  (");
        });

        // Stale sort_key row at boundary: every row once and terminates.
        const sFolder = await k.create({ parent_id: (await k.byUrn("userdir/root"))!.id, doc: { name: "PgStale", type: "atom.folder" } }, rootUser);
        const sNames = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
        for (const n of sNames) await k.create({ parent_id: sFolder.id, doc: { name: n, type: "atom" } }, rootUser);
        await raw`UPDATE atom SET sort_key = 'delta_stale' WHERE coalesce(parent_id, '') = ${sFolder.id} AND name = 'beta'`;
        for (const limit of [1, 2]) {
          const seenC = await walk(p => k.children(sFolder.id, p), limit);
          const seenA = await walk(p => k.childrenAs(rootUser, "atom.list", sFolder.id, p), limit);
          const seenL = await walk(p => k.childrenAsLight(rootUser, "atom.list", sFolder.id, p), limit);
          expect(seenC).toHaveLength(sNames.length);
          expect(new Set(seenC)).toEqual(new Set(sNames));
          expect(seenA).toEqual(seenC);
          expect(seenL).toEqual(seenC);
        }

        // Deleted/renamed cursor row continues via computed fallback.
        const cFolder = await k.create({ parent_id: (await k.byUrn("userdir/root"))!.id, doc: { name: "PgMut", type: "atom.folder" } }, rootUser);
        const cAtoms: Record<string, string> = {};
        for (const n of ["file 1", "file 2", "file 3", "file 10", "file 20"]) {
          cAtoms[n] = (await k.create({ parent_id: cFolder.id, doc: { name: n, type: "atom" } }, rootUser)).id;
        }
        const p1Del = await k.children(cFolder.id, { limit: 2 });
        await k.remove(cAtoms["file 2"]!, rootUser);
        const p2Del = await k.children(cFolder.id, { limit: 10, after: p1Del.next! });
        expect(p2Del.atoms.map(a => a.name)).toEqual(["file 3", "file 10", "file 20"]);

        const p1Ren = await k.children(cFolder.id, { limit: 2 });
        await k.update(cAtoms["file 3"]!, { doc: { name: "file 30", type: "atom" } }, rootUser);
        const p2Ren = await k.children(cFolder.id, { limit: 10, after: p1Ren.next! });
        expect(p2Ren.atoms.map(a => a.name)).toEqual(["file 10", "file 20", "file 30"]);

        // H14, FL12: `tree` (scanPlacesAs breadth) matches H14 order, truncates as a prefix, works across multiple places, and uses atom_ix_order.
        const tHome = (await k.byUrn("userdir/root"))!.id;
        const tMixed = ["Work", "drafts", "file 10", "file 2", "file 02", "café", "cafe", "Bravo", "alpha", "I", "ı", "Zulu"];
        const tBox = await k.create({ parent_id: tHome, doc: { name: "PgTreeBox", type: "atom.folder" } }, rootUser);
        const tA = await k.create({ parent_id: tHome, doc: { name: "PgPlaceA", type: "atom.folder" } }, rootUser);
        const tB = await k.create({ parent_id: tHome, doc: { name: "PgPlaceB", type: "atom.folder" } }, rootUser);
        for (const name of tMixed) {
          await k.create({ parent_id: tBox.id, doc: { name, type: "atom" } }, rootUser);
          await k.create({ parent_id: tA.id, doc: { name, type: "atom" } }, rootUser);
          await k.create({ parent_id: tB.id, doc: { name, type: "atom" } }, rootUser);
        }
        const tExpected = (await k.children(tBox.id, { limit: 100 })).atoms.map(a => a.name);
        expect(tExpected).toEqual(tMixed.toSorted(compareNames));

        // placesOfChildren with `{ order: "sort" }` pages in H14 order (limit 1 and limit 2, including "file 2" / "file 02" tie); default order is UTF-8 byte order.
        for (const pLimit of [1, 2]) {
          const sortedPlaces: string[] = [];
          let pAfter: string | undefined;
          for (let i = 0; i < 20; i++) {
            const page = await k.placesOfChildren(tBox.id, pLimit, pAfter, { order: "sort" });
            sortedPlaces.push(...page.map(p => p.name));
            if (page.length < pLimit) break;
            pAfter = page.at(-1)!.name;
          }
          expect(sortedPlaces).toEqual(tExpected);
        }
        const defaultPlaces = await k.placesOfChildren(tBox.id, 100);
        expect(defaultPlaces.map(p => p.name)).toEqual(tMixed.toSorted(compareCodePoints));
        // Missing continuation name uses computed sortKey(after) fallback rather than raw name.
        expect((await k.placesOfChildren(tBox.id, 10, "file 3", { order: "sort" })).map(p => p.name)).toEqual(
          tExpected.filter(n => compareNames(n, "file 3") > 0),
        );

        const tAll = await k.scanPlacesAs(rootUser, tBox.id, { permission: "atom.list", order: "breadth" });
        expect(tAll.truncated).toBe(false);
        expect(tAll.places.map(p => p.name)).toEqual(tExpected);
        for (const p of tAll.places) expect("sort_key" in (p as unknown as Record<string, unknown>)).toBe(false);

        const tCut = await k.scanPlacesAs(rootUser, tBox.id, { permission: "atom.list", order: "breadth", limit: 5 });
        expect(tCut.truncated).toBe(true);
        expect(tCut.places.map(p => p.name)).toEqual(tExpected.slice(0, 5));

        const tMulti = await k.scanPlacesAs(rootUser, [tA.id, tB.id], { permission: "atom.list", order: "breadth" });
        expect(tMulti.truncated).toBe(false);
        expect(tMulti.places.map(p => p.name)).toEqual(["PgPlaceA", "PgPlaceB", ...tExpected, ...tExpected]);

        const tMultiCut = await k.scanPlacesAs(rootUser, [tA.id, tB.id], { permission: "atom.list", order: "breadth", limit: 5 });
        expect(tMultiCut.truncated).toBe(true);
        expect(tMultiCut.places.map(p => p.name)).toEqual(["PgPlaceA", "PgPlaceB", ...tExpected.slice(0, 3)]);

        // Breadth LATERAL inner order cut with small maxVisited (6 over 4 places) is an exact prefix of full H14 traversal.
        const p4Names = ["Work", "drafts", "file 10", "file 2"];
        const p4Ids: Id[] = [];
        for (const pName of p4Names) {
          const p = await k.create({ parent_id: tHome, doc: { name: pName, type: "atom.folder" } }, rootUser);
          p4Ids.push(p.id);
          for (const cName of ["Zebra", "alpha", "item 10", "item 2"]) {
            await k.create({ parent_id: p.id, doc: { name: cName, type: "atom" } }, rootUser);
          }
        }
        const p4Full = await k.scanPlacesAs(rootUser, p4Ids, { permission: "atom.list", order: "breadth" });
        const p4Cut = await k.scanPlacesAs(rootUser, p4Ids, { permission: "atom.list", order: "breadth", maxVisited: 6 });
        expect(p4Cut.truncated).toBe(true);
        // maxVisited counts visible rows only and keeps every row already read (no rollback).
        expect(p4Cut.places.map(p => p.id)).toEqual(p4Full.places.slice(0, 6).map(p => p.id));
        expect(p4Cut.places.length).toBe(6);

        // Stale sort_key across >100 mostly hidden children preserves in-page cursorKey (both childrenAs and childrenAsLight).
        const limUser = await k.create({ parent_id: (await k.byUrn("users"))!.id, doc: { name: "pg-limited", type: "atom.user" } }, rootUser);
        const pgPerms = (await k.byUrn("permissions"))!;
        const pgPList = (await k.child(pgPerms.id, "atom.list")) ?? (await k.create({ parent_id: pgPerms.id, doc: { name: "atom.list", type: "atom.permission", system: true } }, rootUser));
        const pgRoles = (await k.byUrn("roles"))!;
        const pgListRole = await k.create({ parent_id: pgRoles.id, doc: { name: "pg-stale-cursor-lister", type: "atom.role", system: true } }, rootUser);
        await k.create({ parent_id: pgListRole.id, doc: { name: pgPList.id, type: "atom.role.permission", system: true } }, rootUser);
        const rbac = (await k.byUrn("rbac"))!;
        const spBox = await k.create({ parent_id: tHome, doc: { name: "PgStalePageBox", type: "atom.folder" } }, rootUser);
        let boundaryId = "";
        for (let i = 0; i < 120; i++) {
          const name = i === 0 ? "a-000" : i === 99 ? "z-boundary" : i === 115 ? "a-115" : `a-${String(i).padStart(3, "0")}`;
          const made = await k.create({ parent_id: spBox.id, doc: { name, type: "atom" } }, rootUser);
          if (i === 99) boundaryId = made.id;
          if (i === 0 || i === 115) {
            const list = await k.create({ parent_id: rbac.id, doc: { name: made.id, type: "atom.rbac" } }, rootUser);
            await k.create({ parent_id: list.id, doc: { name: limUser.id, type: "atom.rbac.user", role_id: pgListRole.id } }, rootUser);
          }
        }
        await raw`UPDATE atom SET sort_key = ${`${sortKey("a-098")}_stale`} WHERE id = ${boundaryId}`;
        const pgAs = await k.childrenAs(limUser.id, "atom.list", spBox.id, { limit: 10 });
        const pgLight = await k.childrenAsLight(limUser.id, "atom.list", spBox.id, { limit: 10 });
        expect(pgAs.atoms.map(a => a.name)).toEqual(["a-000", "a-115"]);
        expect(pgLight.atoms.map(a => a.name)).toEqual(["a-000", "a-115"]);

        await raw.begin(async tx => {
          await tx`SET LOCAL enable_seqscan = off`;
          const planBreadth = (
            await tx<{ "QUERY PLAN": string }[]>`
              EXPLAIN (FORMAT TEXT)
              SELECT c.id, c.parent_id, c.path, c.name, c.type, c.system
              FROM (
                SELECT pid COLLATE "C" AS pid, ord
                FROM unnest(${tx.array([tA.id, tB.id], "TEXT")}::text[]) WITH ORDINALITY AS u(pid, ord)
                ORDER BY ord ASC
                OFFSET 0
              ) p
              JOIN LATERAL (
                SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.sort_key
                FROM atom a
                WHERE (coalesce(a.parent_id, '') COLLATE "C") = p.pid
                  AND (a.sort_key COLLATE "C", a.name COLLATE "C") > (''::text COLLATE "C", ''::text COLLATE "C")
                ORDER BY a.sort_key COLLATE "C" ASC, a.name COLLATE "C" ASC
                LIMIT 20
              ) c ON true
              ORDER BY p.ord ASC, c.sort_key COLLATE "C" ASC, c.name COLLATE "C" ASC
              LIMIT 20
            `
          ).map(r => r["QUERY PLAN"]).join("\n");
          expect(planBreadth).toContain("atom_ix_order");
        });
      } finally {
        await raw.close();
        await k.close();
      }
    });
  });

  test("FL12: scanPlacesAs two-bound walks, random-tree parity, search bounds, and keyset search EXPLAIN plans", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { durability: "normal" });
      let closedK = false;
      const raw = new SQL(parsePostgresUrl(url));
      try {
        await loadSnapshot(asModel(k), await readSnapshot(seedFile));
        const rootUser = (await k.byUrn("user/root"))!.id;
        const usersDir = (await k.byUrn("users"))!.id;
        const permsDir = (await k.byUrn("permissions"))!.id;
        const rolesDir = (await k.byUrn("roles"))!.id;
        const rbacDir = (await k.byUrn("rbac"))!.id;
        const pGet = (await k.child(permsDir, "atom.get"))!;
        const pList = (await k.child(permsDir, "atom.list"))!;
        const readerRole = await k.create({ parent_id: rolesDir, doc: { name: "pg-p2-reader", type: "atom.role", system: true } }, rootUser);
        await k.create({ parent_id: readerRole.id, doc: { name: pGet.id, type: "atom.role.permission", system: true } }, rootUser);
        await k.create({ parent_id: readerRole.id, doc: { name: pList.id, type: "atom.role.permission", system: true } }, rootUser);
        const alice = (await k.create({ parent_id: usersDir, doc: { name: "pg-p2-alice", type: "atom.user" } }, rootUser)).id;

        const allowOnly = async (atomId: Id, userId: Id) => {
          const list = await k.create({ parent_id: rbacDir, doc: { name: atomId, type: "atom.rbac" } }, rootUser);
          await k.create({ parent_id: list.id, doc: { name: userId, type: "atom.rbac.user", role_id: readerRole.id } }, rootUser);
        };

        // 1) Breadth parent rollback: unfinished parent drops partial children regardless of hidden siblings.
        const bRoot = await k.create({ parent_id: null, doc: { name: "PgBreadthRoll", type: "atom.folder" } }, rootUser);
        await allowOnly(bRoot.id, alice);
        const bClean = await k.create({ parent_id: bRoot.id, doc: { name: "a-clean", type: "atom.folder" } }, rootUser);
        const bCrowded = await k.create({ parent_id: bRoot.id, doc: { name: "b-crowded", type: "atom.folder" } }, rootUser);
        await k.create({ parent_id: bClean.id, doc: { name: "ok-1", type: "atom" } }, rootUser);
        await k.create({ parent_id: bCrowded.id, doc: { name: "01-vis", type: "atom" } }, rootUser);
        for (let i = 0; i < 4; i++) {
          const hid = await k.create({ parent_id: bCrowded.id, doc: { name: `02-hid-${i}`, type: "atom" } }, rootUser);
          await k.create({ parent_id: rbacDir, doc: { name: hid.id, type: "atom.rbac" } }, rootUser);
        }
        const bCut = await k.scanPlacesAs(alice, bRoot.id, { permission: "atom.get", order: "breadth", maxHidden: 3 });
        expect(bCut.truncated).toBe(true);
        expect(bCut.places.map(p => p.name)).toEqual(["a-clean", "b-crowded", "ok-1"]);

        // 2) Path parent rollback: unfinished parent drops partial children on tight maxHidden.
        const pRoot = await k.create({ parent_id: null, doc: { name: "PgPathRoll", type: "atom.folder" } }, rootUser);
        await allowOnly(pRoot.id, alice);
        const pGood = await k.create({ parent_id: pRoot.id, doc: { name: "a-good", type: "atom.folder" } }, rootUser);
        await k.create({ parent_id: pGood.id, doc: { name: "g1", type: "atom" } }, rootUser);
        await k.create({ parent_id: pGood.id, doc: { name: "g2", type: "atom" } }, rootUser);
        const pCrowded = await k.create({ parent_id: pRoot.id, doc: { name: "b-crowded", type: "atom.folder" } }, rootUser);
        await k.create({ parent_id: pCrowded.id, doc: { name: "c-vis", type: "atom" } }, rootUser);
        for (let i = 0; i < 6; i++) {
          const h = await k.create({ parent_id: pCrowded.id, doc: { name: `c-more-${i}`, type: "atom" } }, rootUser);
          await k.create({ parent_id: rbacDir, doc: { name: h.id, type: "atom.rbac" } }, rootUser);
        }
        const pCut = await k.scanPlacesAs(alice, pRoot.id, { permission: "atom.get", order: "path", maxHidden: 3 });
        expect(pCut.truncated).toBe(true);
        expect(pCut.places.map(p => p.name)).not.toContain("c-vis");

        // 2b) FL12: 1,500 visible (limit 100 & 1,000), 150 visible among 1,000 hidden, >2,000 hidden with kept hasChildren,
        // and path rollback keeping finished subfolders when nearest shown ancestor is top.
        const flat1500 = await k.create({ parent_id: null, doc: { name: "PgFlat1500", type: "atom.folder" } }, rootUser);
        await allowOnly(flat1500.id, alice);
        for (let s = 0; s < 1500; s += 500) {
          await k.transaction(async tx => {
            for (let i = s; i < s + 500; i++) {
              await tx.create({ parent_id: flat1500.id, doc: { name: `pf-${String(i).padStart(4, "0")}`, type: "atom" } }, rootUser);
            }
          });
        }
        const pgB100 = await k.scanPlacesAs(alice, flat1500.id, { permission: "atom.list", order: "breadth", limit: 100, maxVisited: 1000 });
        expect([pgB100.places.length, pgB100.truncated]).toEqual([100, true]);
        const pgB1000 = await k.scanPlacesAs(alice, flat1500.id, { permission: "atom.list", order: "breadth", limit: 1000, maxVisited: 1000 });
        expect([pgB1000.places.length, pgB1000.truncated]).toEqual([1000, true]);
        const pgP1000 = await k.scanPlacesAs(alice, flat1500.id, { permission: "atom.list", order: "path", limit: 1000, maxVisited: 1000 });
        expect([pgP1000.places.length, pgP1000.truncated]).toEqual([1000, true]);

        const mix150 = await k.create({ parent_id: null, doc: { name: "PgMix150", type: "atom.folder" } }, rootUser);
        await allowOnly(mix150.id, alice);
        for (let s = 0; s < 1000; s += 500) {
          await k.transaction(async tx => {
            for (let i = s; i < s + 500; i++) {
              const h = await tx.create({ parent_id: mix150.id, doc: { name: `0-h-${String(i).padStart(4, "0")}`, type: "atom" } }, rootUser);
              await tx.create({ parent_id: rbacDir, doc: { name: h.id, type: "atom.rbac" } }, rootUser);
            }
          });
        }
        await k.transaction(async tx => {
          for (let i = 0; i < 150; i++) {
            await tx.create({ parent_id: mix150.id, doc: { name: `1-v-${String(i).padStart(3, "0")}`, type: "atom" } }, rootUser);
          }
        });
        const pgMixB = await k.scanPlacesAs(alice, mix150.id, { permission: "atom.list", order: "breadth", limit: 1000, maxVisited: 1000, probeChildren: true });
        expect([pgMixB.places.length, pgMixB.truncated]).toEqual([150, false]);

        const overOuter = await k.create({ parent_id: null, doc: { name: "PgOver2k", type: "atom.folder" } }, rootUser);
        await allowOnly(overOuter.id, alice);
        const overSub = await k.create({ parent_id: overOuter.id, doc: { name: "over-sub", type: "atom.folder" } }, rootUser);
        await k.create({ parent_id: overSub.id, doc: { name: "0-shown", type: "atom" } }, rootUser);
        for (let s = 0; s < 2005; s += 500) {
          const end = Math.min(2005, s + 500);
          await k.transaction(async tx => {
            for (let i = s; i < end; i++) {
              const h = await tx.create({ parent_id: overSub.id, doc: { name: `1-h-${String(i).padStart(4, "0")}`, type: "atom" } }, rootUser);
              await tx.create({ parent_id: rbacDir, doc: { name: h.id, type: "atom.rbac" } }, rootUser);
            }
          });
        }
        const pgOverB = await k.scanPlacesAs(alice, overOuter.id, { permission: "atom.list", order: "breadth", limit: 1000, maxVisited: 1000, probeChildren: true });
        expect(pgOverB.truncated).toBe(true);
        expect(pgOverB.places.map(p => p.id)).toEqual([overSub.id]);
        expect(pgOverB.hasChildren.has(overSub.id)).toBe(true);

        const topMix = await k.create({ parent_id: null, doc: { name: "PgTopMix", type: "atom.folder" } }, rootUser);
        await allowOnly(topMix.id, alice);
        const madeKids: Awaited<ReturnType<typeof k.create>>[] = [];
        await k.transaction(async tx => {
          for (let i = 0; i < 15; i++) {
            madeKids.push(await tx.create({ parent_id: topMix.id, doc: { name: `pkid-${i}`, type: "atom.folder" } }, rootUser));
          }
        });
        madeKids.sort((a, b) => (a.id < b.id ? -1 : 1));
        const doneSub = madeKids[0]!;
        const doneLeaf = await k.create({ parent_id: doneSub.id, doc: { name: "done-leaf", type: "atom" } }, rootUser);
        const directFile = madeKids[1]!;
        await k.transaction(async tx => {
          for (let i = 2; i < madeKids.length; i++) {
            await tx.create({ parent_id: rbacDir, doc: { name: madeKids[i]!.id, type: "atom.rbac" } }, rootUser);
          }
        });
        const pgTopCut = await k.scanPlacesAs(alice, topMix.id, { permission: "atom.list", order: "path", maxHidden: 10 });
        expect(pgTopCut.truncated).toBe(true);
        const pgKept = new Set(pgTopCut.places.map(p => p.id));
        expect(pgKept.has(doneLeaf.id)).toBe(true);
        expect(pgKept.has(doneSub.id)).toBe(true);
        expect(pgKept.has(directFile.id)).toBe(false);

        const nestedTop = await k.create({ parent_id: null, doc: { name: "PgNestedHidden", type: "atom.folder" } }, rootUser);
        await allowOnly(nestedTop.id, alice);
        const visSub = await k.create({ parent_id: nestedTop.id, doc: { name: "vis-sub", type: "atom.folder" } }, rootUser);
        const visKids: Awaited<ReturnType<typeof k.create>>[] = [];
        await k.transaction(async tx => {
          for (let i = 0; i < 14; i++) {
            visKids.push(await tx.create({ parent_id: visSub.id, doc: { name: `pvk-${i}`, type: "atom.folder" } }, rootUser));
          }
        });
        visKids.sort((a, b) => (a.id < b.id ? -1 : 1));
        const visFirstLeaf = visKids[0]!;
        await k.transaction(async tx => {
          for (let i = 1; i < visKids.length; i++) {
            await tx.create({ parent_id: rbacDir, doc: { name: visKids[i]!.id, type: "atom.rbac" } }, rootUser);
          }
        });
        const pgNestedCut = await k.scanPlacesAs(alice, nestedTop.id, { permission: "atom.list", order: "path", maxHidden: 10 });
        expect(pgNestedCut.truncated).toBe(true);
        expect(pgNestedCut.places.map(p => p.id)).toEqual([visSub.id]);
        expect(pgNestedCut.places.some(p => p.id === visFirstLeaf.id)).toBe(false);

        // 2c) FL12: deterministic small random-tree parity comparing SQLite and PostgreSQL with identical IDs/paths across both orders.
        const parityDir = mkdtempSync(join(tmpdir(), "pg-parity-"));
        const paritySqlite = join(parityDir, "parity.db");
        const parityNdjson = join(parityDir, "parity.ndjson");
        const parityUrlFile = join(parityDir, "pg.url");
        const parityProfileEnv: ProfileEnv = { env: { HOME: parityDir }, platform: process.platform, channel: "stable" };
        const parityDb = await createTempDatabase(PG_URL);
        let sqRead: Awaited<ReturnType<typeof Kernel.open>> | null = null;
        let pgRead: Awaited<ReturnType<typeof Kernel.open>> | null = null;
        try {
          writeFileSync(parityUrlFile, `${parityDb.url}\n`, { mode: 0o600 });
          chmodSync(parityUrlFile, 0o600);
          const sq = await Kernel.open(paritySqlite);
          let sqAlice: Id;
          let sqTopId: Id;
          try {
            await loadSnapshot(asModel(sq), await readSnapshot(seedFile));
            const sqRoot = (await sq.byUrn("user/root"))!.id;
            const sqRbac = (await sq.byUrn("rbac"))!.id;
            const sqRole = (await sq.byUrn("role/owner"))!.id;
            sqAlice = (await sq.create({ parent_id: (await sq.byUrn("users"))!.id, doc: { name: "parity-alice", type: "atom.user" } }, sqRoot)).id;
            const sqTop = await sq.create({ parent_id: null, doc: { name: "ParityTop", type: "atom.folder" } }, sqRoot);
            sqTopId = sqTop.id;
            const sqList = await sq.create({ parent_id: sqRbac, doc: { name: sqTop.id, type: "atom.rbac" } }, sqRoot);
            await sq.create({ parent_id: sqList.id, doc: { name: sqAlice, type: "atom.rbac.user", role_id: sqRole } }, sqRoot);
            let seed = 42;
            const nextRand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
            const sqFolders: Id[] = [sqTop.id];
            for (let i = 0; i < 45; i++) {
              const pIdx = Math.floor(nextRand() * sqFolders.length);
              const isDir = nextRand() < 0.35;
              const isHidden = nextRand() < 0.45;
              const nm = `${isDir ? "d" : "f"}-${String(i).padStart(2, "0")}`;
              const doc = { name: nm, type: isDir ? "atom.folder" : "atom" };
              const sMade = await sq.create({ parent_id: sqFolders[pIdx]!, doc }, sqRoot);
              if (isHidden) {
                await sq.create({ parent_id: sqRbac, doc: { name: sMade.id, type: "atom.rbac" } }, sqRoot);
              }
              if (isDir) sqFolders.push(sMade.id);
            }
          } finally {
            await sq.close();
          }

          await exportStore({ store: paritySqlite, out: parityNdjson, env: {}, profileEnv: parityProfileEnv });
          await importStore({ inPath: parityNdjson, env: { AVIOOS_STORE_FILE: parityUrlFile }, profileEnv: parityProfileEnv });

          sqRead = await Kernel.open(paritySqlite);
          pgRead = await Kernel.open(parityDb.url);
          for (const order of ["breadth", "path"] as const) {
            for (const mv of [3, 6, 12, 30]) {
              for (const mh of [2, 5, 12]) {
                const sr = await sqRead.scanPlacesAs(sqAlice, sqTopId, { permission: "atom.get", order, maxVisited: mv, maxHidden: mh, probeChildren: order === "breadth" });
                const pr = await pgRead.scanPlacesAs(sqAlice, sqTopId, { permission: "atom.get", order, maxVisited: mv, maxHidden: mh, probeChildren: order === "breadth" });
                expect([order, mv, mh, pr.truncated, pr.places.map(p => p.id), pr.places.map(p => p.name)]).toEqual([order, mv, mh, sr.truncated, sr.places.map(p => p.id), sr.places.map(p => p.name)]);
              }
            }
          }
        } finally {
          if (pgRead) await pgRead.close();
          if (sqRead) await sqRead.close();
          await parityDb.drop();
          rmSync(parityDir, { recursive: true, force: true });
        }

        // 3) Search bounds follow SR11.
        const hidBox = await k.create({ parent_id: null, doc: { name: "PgHidBox", type: "atom.folder" } }, rootUser);
        const visBox = await k.create({ parent_id: null, doc: { name: "PgVisBox", type: "atom.folder" } }, rootUser);
        await allowOnly(hidBox.id, rootUser);
        await allowOnly(visBox.id, alice);
        // Add 1,001 visible filler text atoms so search takes the keyset index path and atom_text has selective terms.
        for (let batch = 0; batch < 11; batch++) {
          await k.transaction(async tx => {
            const count = batch === 10 ? 5 : 100;
            for (let i = 0; i < count; i++) {
              await tx.create({ parent_id: visBox.id, doc: { name: `fill-${batch}-${i}`, type: "atom.file.text", text: "ordinary filler document" } });
            }
          }, rootUser);
        }
        for (let i = 0; i < 3; i++) {
          await k.create({ parent_id: visBox.id, doc: { name: `rare-${i}`, type: "atom.file.text", text: "rareprobe selective body" } }, rootUser);
        }
        for (let batch = 0; batch < 11; batch++) {
          await k.transaction(async tx => {
            const count = batch === 10 ? 5 : 100;
            for (let i = 0; i < count; i++) {
              await tx.create({ parent_id: hidBox.id, doc: { name: `visprobe-${batch}-${i}`, type: "atom.file.text", text: "visprobe needle" } });
            }
          }, rootUser);
        }
        const visMatch = await k.create({ parent_id: visBox.id, doc: { name: "visprobe-found", type: "atom.file.text", text: "visprobe needle" } }, rootUser);
        const visRes = await k.findAs(alice, "atom.get", "visprobe", 20);
        expect(visRes.atoms.map(a => a.id)).toEqual([visMatch.id]);
        // Alice's places hold at most PLACES_MOST atoms, so hidden rows outside them do not stop her search.
        expect(visRes.more).toBe(false);
        const visTextRes = await k.findAs(alice, "atom.get", "visprobe", 20, undefined, undefined, "text");
        expect(visTextRes.atoms.map(a => a.id)).toEqual([visMatch.id]);
        expect(visTextRes.more).toBe(false);

        const capBox = await k.create({ parent_id: null, doc: { name: "PgCapBox", type: "atom.folder" } }, rootUser);
        await allowOnly(capBox.id, rootUser);
        for (let batch = 0; batch < 3; batch++) {
          await k.transaction(async tx => {
            const count = batch === 2 ? 5 : 1000;
            for (let i = 0; i < count; i++) {
              await tx.create({ parent_id: capBox.id, doc: { name: `capprobe-${batch}-${i}`, type: "atom.file.text", text: "captext" } });
            }
          }, rootUser);
        }
        const capVisName = await k.create({ parent_id: visBox.id, doc: { name: "capprobe-!", type: "atom" } }, rootUser);
        const capVisText = await k.create({ parent_id: visBox.id, doc: { name: "cap-unrelated-note", type: "atom.file.text", text: "captext" } }, rootUser);
        const capRes = await k.findAs(alice, "atom.get", "capprobe", 20, undefined, undefined, "names");
        expect(capRes.atoms.map(a => a.id)).toEqual([capVisName.id]);
        expect(capRes.more).toBe(false);
        const capTextRes = await k.findAs(alice, "atom.get", "captext", 20, undefined, undefined, "text");
        expect(capTextRes.atoms.map(a => a.id)).toEqual([capVisText.id]);
        expect(capTextRes.more).toBe(false);

        // 3b) Adaptive path-walk batch step reads far fewer rows across closed folders, and maxVisited stops without limit.
        const closedRoot = await k.create({ parent_id: null, doc: { name: "PgClosedWalk", type: "atom.folder" } }, rootUser);
        await allowOnly(closedRoot.id, alice);
        for (let f = 0; f < 25; f++) {
          await k.transaction(async tx => {
            for (let j = 0; j < 10; j++) {
              const sub = await tx.create({ parent_id: closedRoot.id, doc: { name: `c-${String(f * 10 + j).padStart(3, "0")}`, type: "atom.folder" } });
              await tx.create({ parent_id: rbacDir, doc: { name: sub.id, type: "atom.rbac", system: true } });
              for (let c = 0; c < 100; c++) {
                await tx.create({ parent_id: sub.id, doc: { name: `k-${c}`, type: "atom" } });
              }
            }
          }, rootUser);
        }
        const visOnlyMax = await k.scanPlacesAs(alice, visBox.id, { permission: "atom.get", order: "path", maxVisited: 1000 });
        expect(visOnlyMax.places.length).toBe(1000);
        expect(visOnlyMax.truncated).toBe(true);
        // Close k and reset stats so atom_ix_path idx_tup_read reflects ONLY this adaptive path walk.
        await k.close();
        closedK = true;
        await raw`VACUUM ANALYZE atom, name_key, name_text, name_del, atom_text`;
        await raw`SELECT pg_stat_reset()`;
        for (let i = 0; i < 50; i++) {
          const r = await raw`SELECT COALESCE(idx_tup_read, 0) AS n FROM pg_stat_user_indexes WHERE indexrelname = 'atom_ix_path'`;
          if (Number(r[0]?.n ?? 0) === 0) break;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const kWalk = await Kernel.open(url, { durability: "normal" });
        let closedRes;
        try {
          closedRes = await kWalk.scanPlacesAs(alice, closedRoot.id, { permission: "atom.get", order: "path", maxHidden: 2000 });
        } finally {
          await kWalk.close();
        }
        expect(closedRes.places.length).toBe(0);
        let idxTupRead = 0;
        for (let i = 0; i < 50; i++) {
          const r = await raw`SELECT COALESCE(idx_tup_read, 0) AS n FROM pg_stat_user_indexes WHERE indexrelname = 'atom_ix_path'`;
          idxTupRead = Number(r[0]?.n ?? 0);
          if (idxTupRead > 0) break;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(idxTupRead).toBeGreaterThan(200);
        expect(idxTupRead).toBeLessThan(4000);

        // 4) EXPLAIN (FORMAT JSON) for all 6 PG keyset search statements: index-backed, zero Seq Scan.
        await raw`VACUUM ANALYZE atom, name_key, name_text, name_del, atom_text`;
        const collectNodeTypes = (plan: Record<string, unknown>, out: string[] = []): string[] => {
          if (typeof plan["Node Type"] === "string") out.push(plan["Node Type"]);
          if (Array.isArray(plan.Plans)) {
            for (const child of plan.Plans) collectNodeTypes(child as Record<string, unknown>, out);
          }
          return out;
        };
        const checkPlan = async (label: string, rows: Array<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>) => {
          const nodes = collectNodeTypes(rows[0]!["QUERY PLAN"][0]!.Plan);
          expect(nodes.some(t => t.includes("Index")), `${label}: ${nodes.join(", ")}`).toBe(true);
          expect(nodes, `${label}: ${nodes.join(", ")}`).not.toContain("Seq Scan");
        };
        await checkPlan(
          "name_key equal",
          await raw`
            EXPLAIN (FORMAT JSON)
            SELECT id FROM name_key
            WHERE word = 2 AND key = 'visprobe' AND id > ''
            ORDER BY id ASC LIMIT 257
          `,
        );
        await checkPlan(
          "name_key begins",
          await raw`
            EXPLAIN (FORMAT JSON)
            SELECT key, id FROM name_key
            WHERE word = 2 AND (key, id) > ('visprobe', '') AND key < ${"visprobe\u{10FFFF}"}
            ORDER BY key ASC, id ASC LIMIT 257
          `,
        );
        await checkPlan(
          "name_key word",
          await raw`
            EXPLAIN (FORMAT JSON)
            SELECT key, id FROM name_key
            WHERE word = 3 AND (key, id) > ('visprobe', '') AND key < ${"visprobe\u{10FFFF}"}
            ORDER BY key ASC, id ASC LIMIT 257
          `,
        );
        await checkPlan(
          "name_text holds",
          await raw`
            EXPLAIN (FORMAT JSON)
            SELECT id FROM name_text
            WHERE plain_trgm @> ${raw.array(["isp", "spr", "pro", "rob", "obe"], "TEXT")} AND strpos(plain, 'isprobe') > 0 AND id > ''
            ORDER BY id ASC LIMIT 257
          `,
        );
        await checkPlan(
          "atom_text text",
          await raw`
            EXPLAIN (FORMAT JSON)
            SELECT id, seq::text AS seq FROM atom_text
            WHERE tsv @@ 'rareprobe'::tsquery AND seq < 999999999::bigint
            ORDER BY atom_text.seq DESC LIMIT 257
          `,
        );
        const textPlanText = (
          await raw<{ "QUERY PLAN": string }[]>`
            EXPLAIN (FORMAT TEXT)
            SELECT id, seq::text AS seq FROM atom_text
            WHERE tsv @@ 'rareprobe'::tsquery AND seq < 999999999::bigint
            ORDER BY atom_text.seq DESC LIMIT 257
          `
        ).map(r => r["QUERY PLAN"]).join("\n");
        expect(textPlanText).not.toContain("(seq)::text");
        await checkPlan(
          "name_del near",
          await raw`
            EXPLAIN (FORMAT JSON)
            SELECT id FROM name_del
            WHERE del = 'isprobe' AND id > ''
            ORDER BY id ASC LIMIT 257
          `,
        );
      } finally {
        await raw.close();
        if (!closedK) await k.close();
      }
    });
  }, 60_000);
});

describe("search counts only asker's places (PostgreSQL)", () => {
  const pgTest = PG_URL !== "" ? test : test.skip;
  registerSearchPlacesTests({
    name: "postgres",
    testFn: (title, fn, timeout) => pgTest(title, fn, timeout),
    open: async openOpts => {
      const db = await createTempDatabase(PG_URL);
      const kernel = await Kernel.open(db.url, { durability: "normal", ...openOpts });
      return {
        kernel,
        async close() {
          try {
            await kernel.close();
          } finally {
            await db.drop();
          }
        },
      };
    },
  });

  pgTest("CL4 EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON): 500 tops after ANALYZE never Seq Scan any search table", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { durability: "normal" });
      const raw = new SQL(parsePostgresUrl(url));
      let closedK = false;
      try {
        const seed = await readSnapshot(seedFile);
        await loadSnapshot(asModel(k), seed);
        // Realistic ~2% selectivity: 5,800 filler atoms + 200 `plword` atoms + 500 top folders (10 children each).
        const other = await k.create({ parent_id: null, doc: { name: "OtherPlan", type: "atom.folder" } });
        await k.transaction(async tx => {
          for (let i = 0; i < 5800; i++) {
            await tx.create({ parent_id: other.id, doc: { name: `filler item ${i}`, type: "atom.file.text", text: `filler body ${i}` } });
          }
          for (let i = 0; i < 200; i++) {
            await tx.create({ parent_id: other.id, doc: { name: `plword item ${i}`, type: "atom.file.text", text: `plword body ${i}` } });
          }
        });
        const roots: string[] = [];
        for (let b = 0; b < 5; b++) {
          await k.transaction(async tx => {
            for (let r = 0; r < 100; r++) {
              const folder = await tx.create({ parent_id: null, doc: { name: `ptop-${b * 100 + r}`, type: "atom.folder" } });
              roots.push(folder.path[0]!);
              for (let c = 0; c < 10; c++) {
                await tx.create({ parent_id: folder.id, doc: { name: `pchild-${c}`, type: "atom.file.text", text: `child text ${c}` } });
              }
            }
          });
        }
        await k.close();
        closedK = true;
        await raw`VACUUM ANALYZE atom, name_key, name_text, name_del, atom_text`;

        const loArr = roots.flatMap(r => [r, `${r}/`]);
        const hiArr = roots.flatMap(r => [`${r}\u0001`, `${r}0`]);
        const allFive = ["atom", "name_key", "name_text", "name_del", "atom_text"] as const;
        const walkPlan = (
          node: Record<string, unknown>,
          forbiddenTables: readonly string[],
          out: { seqTables: string[]; maxAtomLoops: number },
        ) => {
          if (
            node["Node Type"] === "Seq Scan" &&
            typeof node["Relation Name"] === "string" &&
            forbiddenTables.includes(node["Relation Name"])
          ) {
            out.seqTables.push(node["Relation Name"]);
          }
          if (node["Relation Name"] === "atom" && typeof node["Actual Loops"] === "number") {
            out.maxAtomLoops = Math.max(out.maxAtomLoops, node["Actual Loops"] as number);
          }
          if (Array.isArray(node.Plans)) {
            for (const child of node.Plans) walkPlan(child as Record<string, unknown>, forbiddenTables, out);
          }
        };
        const assertNoSeq = (label: string, jsonRows: unknown[], maxLoops: number) => {
          const plan = ((jsonRows[0] as Record<string, unknown>)["QUERY PLAN"] as Array<Record<string, unknown>>)[0]!.Plan as Record<string, unknown>;
          const info = { seqTables: [] as string[], maxAtomLoops: 0 };
          walkPlan(plan, allFive, info);
          expect([label, info.seqTables]).toEqual([label, []]);
          expect([label, info.maxAtomLoops <= maxLoops]).toEqual([label, true]);
        };

        await raw`SELECT set_config('jit', 'off', false)`;
        const sizeQ = pgSearchSql.countPlaces(loArr, hiArr, 20_001);
        assertNoSeq("size 500 tops", await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sizeQ.sql}`, sizeQ.params), 1000);

        const baseFilter = {
          everywhere: false,
          rootNames: roots,
          ownExact: "",
          loBound: "",
          hiBound: "",
          outLo: "",
          outHi: "",
          closedPermRanges: [] as [string, string][],
        };
        for (const budget of [100, MATCHES_MOST, ROOTS_MATCHES_MOST]) {
          const qNameKey = pgSearchSql.tierPage(
            pgSearchSql.nameKey(3, "plword", false, "plword", "", "plword\u{10FFFF}"),
            baseFilter,
            budget,
            FIND_READS + 1,
          );
          assertNoSeq(`name_key 500 tops (budget ${budget})`, await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qNameKey.sql}`, qNameKey.params), budget);

          const qText = pgSearchSql.tierPage(pgSearchSql.text("'plword'", null), baseFilter, budget, FIND_READS + 1);
          assertNoSeq(`atom_text 500 tops (budget ${budget})`, await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qText.sql}`, qText.params), budget);

          const qHolds = pgSearchSql.tierPage(pgSearchSql.holds(false, ["plw", "lwo", "wor", "ord"], "plword", ""), baseFilter, budget, FIND_READS + 1);
          assertNoSeq(`name_text holds 500 tops (budget ${budget})`, await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qHolds.sql}`, qHolds.params), budget);

          const qNear = pgSearchSql.tierPage(pgSearchSql.near("lword", ""), baseFilter, budget, FIND_READS + 1);
          assertNoSeq(`name_del 500 tops (budget ${budget})`, await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qNear.sql}`, qNear.params), budget);
        }

        // SR14 multi-place span filter on the PG index road: must never Seq Scan any search/atom table (10 and 500 spans).
        for (const spanCount of [10, 500]) {
          const spanFilter = {
            ...baseFilter,
            spanLo: loArr.slice(0, spanCount),
            spanHi: hiArr.slice(0, spanCount),
          };
          const qSpanNameKey = pgSearchSql.tierPage(
            pgSearchSql.nameKey(3, "plword", false, "plword", "", "plword\u{10FFFF}"),
            spanFilter,
            100,
            FIND_READS + 1,
          );
          assertNoSeq(`spans name_key ${spanCount} tops (budget 100)`, await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qSpanNameKey.sql}`, qSpanNameKey.params), 100);
          const qSpanText = pgSearchSql.tierPage(pgSearchSql.text("'plword'", null), spanFilter, 100, FIND_READS + 1);
          assertNoSeq(`spans atom_text ${spanCount} tops (budget 100)`, await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qSpanText.sql}`, qSpanText.params), 100);
          const qSpanHolds = pgSearchSql.tierPage(pgSearchSql.holds(false, ["plw", "lwo", "wor", "ord"], "plword", ""), spanFilter, 100, FIND_READS + 1);
          assertNoSeq(`spans name_text holds ${spanCount} tops (budget 100)`, await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qSpanHolds.sql}`, qSpanHolds.params), 100);
          const qSpanNear = pgSearchSql.tierPage(pgSearchSql.near("lword", ""), spanFilter, 100, FIND_READS + 1);
          assertNoSeq(`spans name_del ${spanCount} tops (budget 100)`, await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qSpanNear.sql}`, qSpanNear.params), 100);
        }

        // Common word (`filler`, present on 5,800 atoms) must still never Seq Scan `atom`.
        const qCommon = pgSearchSql.tierPage(pgSearchSql.text("'filler'", null), baseFilter, 100, FIND_READS + 1);
        assertNoSeq("common word atom_text 500 tops (budget 100)", await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qCommon.sql}`, qCommon.params), 100);

        // Pin `runPgPlacesRoad`'s `id = ANY(ids) AND tsv @@ q` plan: must not be led by the word index (`atom_text_ix_tsv`).
        const scoreSampleIds = (await raw<{ id: string }[]>`SELECT id FROM atom_text LIMIT 5`).map(r => r.id);
        const pScoreText = await raw.unsafe(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM atom_text WHERE id = ANY($1::text[]) AND tsv @@ $2::tsquery ORDER BY seq DESC LIMIT $3`,
          [scoreSampleIds, "'filler'", scoreSampleIds.length],
        );
        const scorePlanJson = JSON.stringify(pScoreText);
        expect(scorePlanJson).not.toContain("atom_text_ix_tsv");
        assertNoSeq("runPgPlacesRoad text lookup (common word)", pScoreText, scoreSampleIds.length);

        const nearPieces = nearPiecesOf("plword");
        const placesQ50 = buildPgPlacesQuerySql({
          loArr: loArr.slice(0, 100),
          hiArr: hiArr.slice(0, 100),
          outLo: "",
          outHi: "",
          includeNames: true,
          accented: false,
          qComp: "plword",
          nearPieces,
          includeText: true,
          tsQuery: "'plword':*",
        });
        assertNoSeq("places lead 50 tops", await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${placesQ50.sql}`, placesQ50.params), 1000);

        const placesQ = buildPgPlacesQuerySql({
          loArr,
          hiArr,
          outLo: "",
          outHi: "",
          includeNames: true,
          accented: false,
          qComp: "plword",
          nearPieces,
          includeText: true,
          tsQuery: "'plword':*",
        });
        assertNoSeq("places lead 500 tops", await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${placesQ.sql}`, placesQ.params), 1000);

        // SR17: English word-form query keeps atom_text_ix_tsv on index road (matching `runPgIndexRoad`'s local
        // `enable_seqscan = off` and `& !(exact)` exclusion) and atom_text_pkey on places road natively.
        const formPlan = englishFormQueryPlan("deploying", ["deploying"])!;
        const tsFormsQuery = pgTsFormsQueryOf(formPlan);
        const tsFormsOnlyQuery = pgTsFormsOnlyQueryOf(formPlan, "'deploying':*");
        const qForms = pgSearchSql.tierPage(pgSearchSql.text(tsFormsOnlyQuery, null), baseFilter, 100, FIND_READS + 1);
        const formsPlanRaw = await raw.begin(async tx => {
          await tx`SELECT set_config('enable_seqscan', 'off', true)`;
          return await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qForms.sql}`, qForms.params);
        });
        expect(JSON.stringify(formsPlanRaw)).toContain("atom_text_ix_tsv");
        assertNoSeq("SR17 forms-only atom_text 500 tops (budget 100)", formsPlanRaw, 100);

        const placesQForms = buildPgPlacesQuerySql({
          loArr,
          hiArr,
          outLo: "",
          outHi: "",
          includeNames: true,
          accented: false,
          qComp: "deploying",
          nearPieces: nearPiecesOf("deploying"),
          includeText: true,
          tsQuery: "'deploying':*",
          tsFormsQuery,
        });
        expect(placesQForms.sql).toContain("t.tsv @@ $");
        expect(placesQForms.params).toContain(tsFormsQuery);
        assertNoSeq("SR17 places lead 500 tops with tsFormsQuery", await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${placesQForms.sql}`, placesQForms.params), 1000);

        // SR6: partial fallback places query keeps MATERIALIZED places + LATERAL lookups (zero Seq Scan, zero atom_text_ix_tsv).
        for (const [label, includeNames, includeText] of [
          ["all", true, true],
          ["names", true, false],
          ["text", false, true],
        ] as const) {
          const allWords = ["plword", "filler", "absentword", "deploying", "gamma", "delta", "epsilon", "theta"];
          const allTs = ["'plword'", "'filler'", "'absentword':*", pgTsSlotQueryOf("deploying", false, formPlan.slots[0]), "'gamma'", "'delta'", "'epsilon'", "'theta'"];
          const ppQ = buildPgPartialPlacesQuerySql({
            loArr,
            hiArr,
            outLo: "",
            outHi: "",
            includeNames,
            words: includeNames ? allWords : [],
            includeText,
            tsQueries: includeText ? allTs : [],
          });
          const ppPlan = await raw.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${ppQ.sql}`, ppQ.params);
          expect(JSON.stringify(ppPlan)).not.toContain("atom_text_ix_tsv");
          assertNoSeq(`SR6 partial places (${label}) 500 tops`, ppPlan, 1000);
        }

        // SR17: verify `enable_seqscan` save/restore preserves prior value on success and savepoint rollback
        // restores it automatically on failure without masking the original error with 25P02.
        await raw.begin(async tx => {
          await tx`SELECT set_config('enable_seqscan', 'off', true)`;
          const prev = (await tx<{ prev: string }[]>`SELECT current_setting('enable_seqscan') AS prev`)[0]!.prev;
          expect(prev).toBe("off");
          await tx`SELECT set_config('enable_seqscan', 'off', true)`;
          await tx`SELECT set_config('enable_seqscan', ${prev}, true)`;
          expect((await tx<{ cur: string }[]>`SELECT current_setting('enable_seqscan') AS cur`)[0]!.cur).toBe("off");

          await tx`SELECT set_config('enable_seqscan', 'on', true)`;
          let errCode = "";
          try {
            await tx.savepoint(async sp => {
              await sp`SELECT set_config('enable_seqscan', 'off', true)`;
              await sp.unsafe("SELECT 1 / 0");
            });
          } catch (err) {
            errCode = (err as { errno?: string; code?: string }).errno ?? (err as { code?: string }).code ?? String(err);
          }
          expect(errCode).toBe("22012");
          expect(errCode).not.toBe("25P02");
          expect((await tx<{ cur: string }[]>`SELECT current_setting('enable_seqscan') AS cur`)[0]!.cur).toBe("on");
        });
      } finally {
        await raw.close();
        if (!closedK) await k.close();
      }
    });
  }, 120_000);

  pgTest("CL4 index road skips closed folder subtree after page 1", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { durability: "normal" });
      try {
        const seed = await readSnapshot(seedFile);
        await loadSnapshot(asModel(k), seed);
        const users = (await k.byUrn("users"))!;
        const roles = (await k.byUrn("roles"))!;
        const rbac = (await k.byUrn("rbac"))!;
        const permGet = (await k.byUrn("permission/atom.get"))!;
        const alice = await k.create({ parent_id: users.id, doc: { name: "alice@skip.test", type: "atom.user" } });
        const role = await k.create({ parent_id: roles.id, doc: { name: "skip-reader", type: "atom.role" } });
        await k.create({ parent_id: role.id, doc: { name: permGet.id, type: "atom.role.permission" } });
        const shared = await k.create({ parent_id: null, doc: { name: "SharedSkip", type: "atom.folder" } });
        const list = await k.create({ parent_id: rbac.id, doc: { name: shared.id, type: "atom.rbac" } });
        await k.create({ parent_id: list.id, doc: { name: alice.id, type: "atom.rbac.user", role_id: role.id } });
        const closed = await k.create({ parent_id: shared.id, doc: { name: "ClosedSkip", type: "atom.folder" } });
        await k.create({ parent_id: rbac.id, doc: { name: closed.id, type: "atom.rbac" } });

        for (let b = 0; b < 4; b++) {
          await k.transaction(async tx => {
            for (let i = 0; i < 1000; i++) {
              await tx.create({ parent_id: closed.id, doc: { name: `skp-${String(b * 1000 + i).padStart(5, "0")}`, type: "atom" } });
            }
          });
        }
        // Add 1,005 visible non-matching atoms so Fast Path A truncates (> FIND_READS) and the index road runs.
        await k.transaction(async tx => {
          for (let i = 0; i < 1005; i++) {
            await tx.create({ parent_id: shared.id, doc: { name: `pad-${String(i).padStart(4, "0")}`, type: "atom" } });
          }
        });
        const hit = await k.create({ parent_id: shared.id, doc: { name: "skp-99999", type: "atom" } });
        const { result, work } = await withSearchWorkCounter(() =>
          withSearchBounds({ placesMost: 0, matchesMost: 50_000 }, () =>
            k.findAs(alice.id, "atom.get", "skp", 20, undefined, shared.id, "names", { under: shared.id }),
          ),
        );
        expect(result.atoms.map(a => a.id)).toEqual([hit.id]);
        expect(result.more).toBe(false);
        // Always runs page 1 on empty equal/word tiers (8 + 2 = 10 statements, 9,006 rowsRead).
        expect(work.statements).toBe(10);
        expect(work.rowsRead).toBe(9_006);
      } finally {
        await k.close();
      }
    });
  }, 120_000);

  pgTest("CL4 closed leaf atoms do not fill the closed-folder skip list", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { durability: "normal" });
      try {
        const seed = await readSnapshot(seedFile);
        await loadSnapshot(asModel(k), seed);
        const users = (await k.byUrn("users"))!;
        const roles = (await k.byUrn("roles"))!;
        const rbac = (await k.byUrn("rbac"))!;
        const permGet = (await k.byUrn("permission/atom.get"))!;
        const alice = await k.create({ parent_id: users.id, doc: { name: "alice@leaf.test", type: "atom.user" } });
        const role = await k.create({ parent_id: roles.id, doc: { name: "leaf-reader", type: "atom.role" } });
        await k.create({ parent_id: role.id, doc: { name: permGet.id, type: "atom.role.permission" } });
        const shared = await k.create({ parent_id: null, doc: { name: "SharedLeaf", type: "atom.folder" } });
        const list = await k.create({ parent_id: rbac.id, doc: { name: shared.id, type: "atom.rbac" } });
        await k.create({ parent_id: list.id, doc: { name: alice.id, type: "atom.rbac.user", role_id: role.id } });
        const closed = await k.create({ parent_id: shared.id, doc: { name: "ClosedAfterLeaves", type: "atom.folder" } });
        await k.create({ parent_id: rbac.id, doc: { name: closed.id, type: "atom.rbac" } });

        // Put CLOSED_FOLDER_SKIP_MOST + 6 closed leaf atoms sorted BEFORE the closed folder's matches.
        await k.transaction(async tx => {
          for (let i = 0; i < CLOSED_FOLDER_SKIP_MOST + 6; i++) {
            const leaf = await tx.create({ parent_id: shared.id, doc: { name: `lfq-0-${String(i).padStart(3, "0")}`, type: "atom" } });
            await tx.create({ parent_id: rbac.id, doc: { name: leaf.id, type: "atom.rbac" } });
          }
          for (let i = 0; i < 1005; i++) {
            await tx.create({ parent_id: shared.id, doc: { name: `lpad-${String(i).padStart(4, "0")}`, type: "atom" } });
          }
        });
        for (let b = 0; b < 4; b++) {
          await k.transaction(async tx => {
            for (let i = 0; i < 1000; i++) {
              await tx.create({ parent_id: closed.id, doc: { name: `lfq-1-${String(b * 1000 + i).padStart(5, "0")}`, type: "atom" } });
            }
          });
        }
        const hit = await k.create({ parent_id: shared.id, doc: { name: "lfq-9-hit", type: "atom" } });
        const { result, work } = await withSearchWorkCounter(() =>
          withSearchBounds({ placesMost: 0, matchesMost: 50_000 }, () =>
            k.findAs(alice.id, "atom.get", "lfq", 20, undefined, shared.id, "names", { under: shared.id }),
          ),
        );
        expect(result.atoms.map(a => a.id)).toEqual([hit.id]);
        expect(result.more).toBe(false);
        expect(work.statements).toBe(10);
      } finally {
        await k.close();
      }
    });
  }, 120_000);

  pgTest("SR14 multi-place findAs (PostgreSQL): disjoint, overlap dedup, exact, under/outside, outside invariance, and index road", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { durability: "normal" });
      try {
        const seed = await readSnapshot(seedFile);
        await loadSnapshot(asModel(k), seed);
        const users = (await k.byUrn("users"))!.id;
        const roles = (await k.byUrn("roles"))!.id;
        const rbac = (await k.byUrn("rbac"))!.id;
        const permGet = (await k.byUrn("permission/atom.get"))!.id;
        const alice = (await k.create({ parent_id: users, doc: { name: "alice@sr14pg.test", type: "atom.user" } })).id;
        const reader = (await k.create({ parent_id: roles, doc: { name: "sr14pg-reader", type: "atom.role" } })).id;
        await k.create({ parent_id: reader, doc: { name: permGet, type: "atom.role.permission" } });
        const grantOn = async (atomId: string) => {
          const list = (await k.create({ parent_id: rbac, doc: { name: atomId, type: "atom.rbac" } })).id;
          await k.create({ parent_id: list, doc: { name: alice, type: "atom.rbac.user", role_id: reader } });
        };

        const placeA = (await k.create({ parent_id: null, doc: { name: "SR14PgA", type: "atom.folder" } })).id;
        const placeASub = (await k.create({ parent_id: placeA, doc: { name: "SR14PgASub", type: "atom.folder" } })).id;
        const hitA = (await k.create({ parent_id: placeASub, doc: { name: "sr14pgneedle A", type: "atom" } })).id;
        const closedSub = (await k.create({ parent_id: placeA, doc: { name: "SR14PgClosedSub", type: "atom.folder" } })).id;
        await k.create({ parent_id: rbac, doc: { name: closedSub, type: "atom.rbac" } });
        const hiddenInA = (await k.create({ parent_id: closedSub, doc: { name: "sr14pgneedle Hidden", type: "atom" } })).id;

        const closedParent = (await k.create({ parent_id: null, doc: { name: "SR14PgClosedParent", type: "atom.folder" } })).id;
        await k.create({ parent_id: rbac, doc: { name: closedParent, type: "atom.rbac" } });
        const placeB = (await k.create({ parent_id: closedParent, doc: { name: "sr14pgneedle PlaceB", type: "atom.folder" } })).id;
        const hitB = (await k.create({ parent_id: placeB, doc: { name: "sr14pgneedle B", type: "atom" } })).id;
        const outside = (await k.create({ parent_id: null, doc: { name: "SR14PgOutside", type: "atom.folder" } })).id;

        await grantOn(placeA);
        await grantOn(placeB);
        await grantOn(outside);

        const res = await withSearchBounds({ placesMost: 20 }, () =>
          k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { places: [placeA, placeASub, placeB] }),
        );
        expect(res.atoms.map(a => a.id).sort()).toEqual([hitA, hitB, placeB].sort());
        expect(res.atoms.map(a => a.id)).not.toContain(hiddenInA);

        const exactRes = await k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { places: [placeA, placeB], exact: true });
        expect(exactRes.atoms.map(a => a.id)).toEqual([placeB]);
        const exactOverlap = await k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { places: [placeB, hitB], exact: true });
        expect(exactOverlap.atoms.map(a => a.id).sort()).toEqual([hitB, placeB].sort());
        expect(await k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { under: placeB, places: [placeB], exact: true })).toEqual({ atoms: [], more: false });
        await expect(k.findAs(alice, "atom.get", "", 20, undefined, undefined, "all", { places: [] })).rejects.toThrow(/1 to 100/);
        expect(await k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { places: [] })).toEqual({ atoms: [], more: false });

        const underA = await k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { under: placeA, places: [placeA, placeB] });
        expect(underA.atoms.map(a => a.id)).toEqual([hitA]);
        const outA = await k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { outside: placeA, places: [placeA, placeB] });
        expect(outA.atoms.map(a => a.id).sort()).toEqual([hitB, placeB].sort());
        expect(await k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { under: outside, places: [placeA, placeB] })).toEqual({ atoms: [], more: false });

        // Outside invariance within placesMost (20).
        const { result: before, work: wBefore } = await withSearchWorkCounter(() =>
          withSearchBounds({ placesMost: 20 }, () =>
            k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
          ),
        );
        await k.transaction(async tx => {
          for (let i = 0; i < 40; i++) {
            await tx.create({ parent_id: outside, doc: { name: `sr14pgneedle out-${i}`, type: "atom" } });
          }
        });
        const { result: after, work: wAfter } = await withSearchWorkCounter(() =>
          withSearchBounds({ placesMost: 20 }, () =>
            k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
          ),
        );
        expect(after.atoms.map(a => a.id)).toEqual(before.atoms.map(a => a.id));
        expect(after.more).toBe(before.more);
        expect(wAfter.rowsRead).toBe(wBefore.rowsRead);

        // Shared SR11 placesMost bound across all places together (placesMost 20 leaves the direct road vs placesMost 60 direct road).
        const { result: directShared, work: wDirectShared } = await withSearchWorkCounter(() =>
          withSearchBounds({ placesMost: 60 }, () =>
            k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
          ),
        );
        const { result: idxRes, work: wIdxShared } = await withSearchWorkCounter(() =>
          withSearchBounds({ placesMost: 0 }, () =>
            k.findAs(alice, "atom.get", "sr14pgneedle", 20, undefined, undefined, "all", { places: [placeA, placeB] }),
          ),
        );
        expect(directShared.atoms.map(a => a.id).sort()).toEqual([hitA, hitB, placeB].sort());
        expect(idxRes.atoms.map(a => a.id).sort()).toEqual([hitA, hitB, placeB].sort());
        expect(wIdxShared.statements).not.toBe(wDirectShared.statements);
        expect(wIdxShared.rowsRead).toBeLessThan(wDirectShared.rowsRead);
      } finally {
        await k.close();
      }
    });
  }, 120_000);

  pgTest("SR15 strict filters (PostgreSQL): exact type, ID_NAMED_TYPES, ms boundary, invalid updatedSince, no limit crowding, and { under, places }", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { durability: "normal" });
      try {
        const seed = await readSnapshot(seedFile);
        await loadSnapshot(asModel(k), seed);
        const users = (await k.byUrn("users"))!.id;
        const roles = (await k.byUrn("roles"))!.id;
        const rbac = (await k.byUrn("rbac"))!.id;
        const permGet = (await k.byUrn("permission/atom.get"))!.id;
        const types = (await k.byUrn("types"))!.id;
        const alice = (await k.create({ parent_id: users, doc: { name: "alice@sr15pg.test", type: "atom.user" } })).id;
        const reader = (await k.create({ parent_id: roles, doc: { name: "sr15pg-reader", type: "atom.role" } })).id;
        await k.create({ parent_id: reader, doc: { name: permGet, type: "atom.role.permission" } });
        await k.create({ parent_id: types, doc: { name: "sr15pg.base", type: "atom.type" } });
        await k.create({ parent_id: types, doc: { name: "sr15pg.sub", type: "atom.type", extends: "sr15pg.base" } });

        const top = (await k.create({ parent_id: null, doc: { name: "SR15PgTop", type: "atom.folder" } })).id;
        const sub = (await k.create({ parent_id: top, doc: { name: "SR15PgSub", type: "atom.folder" } })).id;
        const list = (await k.create({ parent_id: rbac, doc: { name: top, type: "atom.rbac" } })).id;
        await k.create({ parent_id: list, doc: { name: alice, type: "atom.rbac.user", role_id: reader } });

        const tBefore = "2026-06-01T12:00:00.499Z";
        const tExact = "2026-06-01T12:00:00.500Z";
        const tAfter = "2026-06-01T12:00:00.501Z";
        const keepExact = (await k.create({ parent_id: sub, doc: { name: "sr15pgfilter z-exact", type: "sr15pg.base" } })).id;
        const keepAfter = (await k.create({ parent_id: sub, doc: { name: "sr15pgfilter z-after", type: "sr15pg.base" } })).id;
        const oldBase = (await k.create({ parent_id: sub, doc: { name: "sr15pgfilter old", type: "sr15pg.base" } })).id;
        const subType = (await k.create({ parent_id: sub, doc: { name: "sr15pgfilter sub", type: "sr15pg.sub" } })).id;
        const crowded: string[] = [];
        await k.transaction(async tx => {
          for (let i = 0; i < 8; i++) {
            crowded.push((await tx.create({ parent_id: sub, doc: { name: `sr15pgfilter ${i}`, type: "atom" } })).id);
          }
        });

        const raw = new SQL(parsePostgresUrl(url));
        try {
          await raw`UPDATE atom SET updated_at = ${tBefore} WHERE id = ${oldBase}`;
          await raw`UPDATE atom SET updated_at = ${tExact} WHERE id = ${keepExact}`;
          await raw`UPDATE atom SET updated_at = ${tAfter} WHERE id = ${keepAfter}`;
          await raw`UPDATE atom SET updated_at = ${tAfter} WHERE id = ${subType}`;
          for (const id of crowded) await raw`UPDATE atom SET updated_at = ${tAfter} WHERE id = ${id}`;
        } finally {
          await raw.close();
        }

        await expect(k.findAs(alice, "atom.get", "sr15pgfilter", 10, undefined, undefined, "all", undefined, { type: "" })).rejects.toThrow(/type/);
        await expect(k.findAs(alice, "atom.get", "sr15pgfilter", 10, undefined, undefined, "all", undefined, { type: "bad\ntype" })).rejects.toThrow(/type/);
        await expect(k.findAs(alice, "atom.get", "sr15pgfilter", 10, undefined, undefined, "all", undefined, { updatedSince: "2026-02-30T00:00:00Z" })).rejects.toThrow(/updated_since/);
        expect(await k.findAs(alice, "atom.get", "sr15pgfilter", 10, undefined, undefined, "all", undefined, { type: "atom.rbac" })).toEqual({ atoms: [], more: false });
        expect(await k.findAs(alice, "atom.get", "sr15pgfilter", 10, undefined, undefined, "all", { under: top, places: [top], exact: true }, { type: "sr15pg.base" })).toEqual({ atoms: [], more: false });

        for (const [label, placesMost, place] of [
          ["direct", 200, { under: top, places: [top] }],
          ["fast-path-a", 1, { under: top }],
        ] as const) {
          const res = await withSearchBounds({ placesMost }, () =>
            k.findAs(alice, "atom.get", "sr15pgfilter", 2, undefined, undefined, "all", place, {
              type: "sr15pg.base",
              updatedSince: tExact,
            }),
          );
          expect(res.atoms.map(a => a.id).sort(), label).toEqual([keepExact, keepAfter].sort());
          expect(res.more, label).toBe(false);
        }
        const afterOnly = await k.findAs(alice, "atom.get", "sr15pgfilter", 10, undefined, undefined, "all", { under: top }, {
          type: "sr15pg.base",
          updatedSince: tAfter,
        });
        expect(afterOnly.atoms.map(a => a.id)).toEqual([keepAfter]);

        // Real index-road test (> 1,000 visible matching atoms so Fast Path A truncates and `tierPage` paginates past PAGE_OF).
        await k.transaction(async tx => {
          for (let i = 0; i < 1005; i++) {
            await tx.create({ parent_id: sub, doc: { name: `sr15pgfilter ${String(i).padStart(4, "0")}`, type: "atom" } });
          }
        });
        const idxRes = await withSearchBounds({ placesMost: 0 }, () =>
          k.findAs(alice, "atom.get", "sr15pgfilter", 2, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15pg.base",
            updatedSince: tExact,
          }),
        );
        expect(idxRes.atoms.map(a => a.id).sort()).toEqual([keepExact, keepAfter].sort());
        expect(idxRes.more).toBe(false);

        // SR12 Option A + adaptive slice border (64, 128, 256, 512): 2,005 closed atoms of type "atom"
        // hit LIST_LOOK_AT_MOST exactly at the 2,000th closed row without counting prepared-but-unreached rows.
        const closedHost = (await k.create({ parent_id: null, doc: { name: "SR15PgClosedHost", type: "atom.folder" } })).id;
        const closedHostList = (await k.create({ parent_id: rbac, doc: { name: closedHost, type: "atom.rbac" } })).id;
        await k.create({ parent_id: closedHostList, doc: { name: alice, type: "atom.rbac.user", role_id: reader } });
        const midVis = await k.transaction(async tx => {
          for (let i = 0; i < 1999; i++) {
            const c = (await tx.create({ parent_id: closedHost, doc: { name: `sr15pgclosed ${String(i).padStart(4, "0")}`, type: "atom" } })).id;
            await tx.create({ parent_id: rbac, doc: { name: c, type: "atom.rbac" } });
          }
          const vis = (await tx.create({ parent_id: closedHost, doc: { name: "sr15pgclosed 1998z", type: "sr15pg.base" } })).id;
          for (let i = 1999; i < 2005; i++) {
            const c = (await tx.create({ parent_id: closedHost, doc: { name: `sr15pgclosed ${String(i).padStart(4, "0")}`, type: "atom" } })).id;
            await tx.create({ parent_id: rbac, doc: { name: c, type: "atom.rbac" } });
          }
          await tx.create({ parent_id: closedHost, doc: { name: "sr15pgclosed z-visible", type: "sr15pg.base" } });
          return vis;
        });
        const optARes = await withSearchBounds({ placesMost: 0 }, () =>
          k.findAs(alice, "atom.get", "sr15pgclosed", 10, undefined, undefined, "all", { under: closedHost, places: [closedHost] }, {
            type: "sr15pg.base",
          }),
        );
        expect(optARes.atoms.map(a => a.id)).toEqual([midVis]);
        expect(optARes.more).toBe(true);

        // SR11, SR15: `filteredOutMost` caps visible rows failing the filter on both direct and index roads:
        // early match met before the bound is returned with `more: true`; cap above all failing rows returns all matches with `more: false`.
        const keepEarly = (await k.create({ parent_id: sub, doc: { name: "sr15pgfilter", type: "sr15pg.base" } })).id;
        // Failing rows matching "sr15pgfilter" under `top`: 1005 + 8 ("atom") + 1 ("sr15pg.sub") + 1 (oldBase) = 1015.
        const foDirect = await withSearchBounds({ placesMost: 2000, filteredOutMost: 5 }, () =>
          k.findAs(alice, "atom.get", "sr15pgfilter", 5, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15pg.base",
            updatedSince: tExact,
          }),
        );
        expect(foDirect.more).toBe(true);
        expect(foDirect.atoms.map(a => a.id)).toEqual([keepEarly]);
        const foDirectAll = await withSearchBounds({ placesMost: 2000, filteredOutMost: 1016 }, () =>
          k.findAs(alice, "atom.get", "sr15pgfilter", 5, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15pg.base",
            updatedSince: tExact,
          }),
        );
        expect(foDirectAll.more).toBe(false);
        expect(foDirectAll.atoms.map(a => a.id).sort()).toEqual([keepEarly, keepExact, keepAfter].sort());
        const foIndex = await withSearchBounds({ placesMost: 0, filteredOutMost: 5 }, () =>
          k.findAs(alice, "atom.get", "sr15pgfilter", 5, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15pg.base",
            updatedSince: tExact,
          }),
        );
        expect(foIndex.more).toBe(true);
        expect(foIndex.atoms.map(a => a.id)).toEqual([keepEarly]);
        const foIndexAll = await withSearchBounds({ placesMost: 0, filteredOutMost: 1016 }, () =>
          k.findAs(alice, "atom.get", "sr15pgfilter", 5, undefined, undefined, "all", { under: top, places: [top] }, {
            type: "sr15pg.base",
            updatedSince: tExact,
          }),
        );
        expect(foIndexAll.more).toBe(false);
        expect(foIndexAll.atoms.map(a => a.id).sort()).toEqual([keepEarly, keepExact, keepAfter].sort());
      } finally {
        await k.close();
      }
    });
  }, 120_000);

  pgTest("SR16: 5-band order, own-dir weak band vs elsewhere heading phrase, doc/byte caps, shared first_in budget, and hidden invariance (PostgreSQL)", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { durability: "normal", unindexed: ["sessions", "kept-out"] });
      try {
        await loadSnapshot(asModel(k), await readSnapshot(seedFile));
        const urn = async (name: string) => (await k.byUrn(name))!.id;
        const alice = (await k.create({ parent_id: await urn("users"), doc: { name: "alice-pg16@example.com", type: "atom.user" } })).id;
        const bob = (await k.create({ parent_id: await urn("users"), doc: { name: "bob-pg16@example.com", type: "atom.user" } })).id;
        const ownDir = (await k.create({ parent_id: await urn("userdirs"), doc: { name: alice, type: "atom.user.directory" } })).id;
        const shared = (await k.create({ parent_id: null, doc: { name: "sr16pg-shared", type: "atom.folder" } })).id;
        const hiddenDir = (await k.create({ parent_id: null, doc: { name: "sr16pg-hidden", type: "atom.folder" } })).id;
        const role = (await k.create({ parent_id: await urn("roles"), doc: { name: "sr16pg-reader", type: "atom.role" } })).id;
        await k.create({ parent_id: role, doc: { name: await urn("permission/atom.get"), type: "atom.role.permission" } });
        await k.create({ parent_id: role, doc: { name: await urn("permission/atom.list"), type: "atom.role.permission" } });
        for (const target of [ownDir, shared]) {
          const list = (await k.create({ parent_id: await urn("rbac"), doc: { name: target, type: "atom.rbac" } })).id;
          await k.create({ parent_id: list, doc: { name: alice, type: "atom.rbac.user", role_id: role } });
        }
        const hiddenList = (await k.create({ parent_id: await urn("rbac"), doc: { name: hiddenDir, type: "atom.rbac" } })).id;
        await k.create({ parent_id: hiddenList, doc: { name: bob, type: "atom.rbac.user", role_id: role } });

        const md = (parent: string, name: string, text: string) =>
          k.create({
            parent_id: parent,
            doc: {
              name,
              type: "atom.file.markdown",
              content_type: "text/markdown",
              encoding: "utf-8",
              size: Buffer.byteLength(text, "utf8"),
              sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
              text,
            },
          });
        const tick = async () => { await Bun.sleep(2); };
        const far = "pad ".repeat(14);

        const b0 = (await md(shared, "b0.md", "## Velvet Sonar\n\nBody.")).id;
        await tick();
        const b1 = (await md(shared, "b1.md", "## Sonar Notes for Velvet\n\nBody.")).id;
        await tick();
        const b2 = (await md(shared, "b2.md", "Paragraph mentioning velvet sonar inline.")).id;
        await tick();
        const b3 = (await md(shared, "b3.md", "velvet one two three sonar.")).id;
        await tick();
        const b4 = (await md(shared, "b4.md", `velvet ${far} sonar.`)).id;

        const bandsRes = await k.findAs(alice, "atom.get", "velvet sonar", 10, undefined, ownDir, "text");
        expect(bandsRes.atoms.map(a => a.id)).toEqual([b0, b1, b2, b3, b4]);

        const ownWeak = (await md(ownDir, "own-weak.md", `velvet ${far} sonar.`)).id;
        const ownRes = await k.findAs(alice, "atom.get", "velvet sonar", 10, undefined, ownDir, "text");
        expect(ownRes.atoms.map(a => a.id)).toEqual([ownWeak, b0, b1, b2, b3, b4]);

        // rankDocsMost: 2 cap on direct and index roads (mirroring SQLite).
        const cap1 = (await md(shared, "c1.md", "## Copper Gyro\n\nBody.")).id;
        await tick();
        const cap2 = (await md(shared, "c2.md", `copper ${far} gyro.`)).id;
        await tick();
        const cap3 = (await md(shared, "c3.md", "## Copper Gyro\n\nNewer heading.")).id;
        await tick();
        const cap4 = (await md(shared, "c4.md", `copper ${far} gyro newer.`)).id;
        const capped = await withSearchBounds({ rankDocsMost: 2 }, () =>
          k.findAs(alice, "atom.get", "copper gyro", 10, undefined, ownDir, "text"),
        );
        expect(capped.atoms.map(a => a.id)).toEqual([cap3, cap4, cap2, cap1]);
        expect(capped.more).toBe(false);

        // Byte cap stops at first oversized candidate (same rule as SQLite).
        const sOld = (await md(shared, "s-old.md", "## Amber Plume\n\nSmall heading.")).id;
        await tick();
        const sMid = (await md(shared, "s-mid.md", `amber ${far} plume ${"x".repeat(4000)}`)).id;
        await tick();
        const sNew = (await md(shared, "s-new.md", `amber ${far} plume.`)).id;
        const smallBytes = Buffer.byteLength(JSON.stringify((await k.get(sNew))!.doc), "utf8");
        const byteCapped = await withSearchBounds({ rankBytesMost: smallBytes + 10 }, () =>
          k.findAs(alice, "atom.get", "amber plume", 10, undefined, ownDir, "text"),
        );
        expect(byteCapped.atoms.map(a => a.id)).toEqual([sNew, sMid, sOld]);

        // Shared rankBudget across first_in (`under` + `outside`).
        const sub = (await k.create({ parent_id: shared, doc: { name: "sr16pg-sub", type: "atom.folder" } })).id;
        await md(sub, "in-1.md", "## Mica Valve\n\nInside.");
        await tick();
        const outOld = (await md(shared, "out-old.md", "## Mica Valve\n\nOutside old heading.")).id;
        await tick();
        const outNew = (await md(shared, "out-new.md", `mica ${far} valve.`)).id;
        const budget = { docsLeft: 1, bytesLeft: 1024 * 1024 };
        const insideRes = await k.findAs(alice, "atom.get", "mica valve", 10, undefined, ownDir, "text", { under: sub }, { rankBudget: budget });
        expect(insideRes.atoms).toHaveLength(1);
        expect(budget.docsLeft).toBe(0);
        const outsideRes = await k.findAs(alice, "atom.get", "mica valve", 10, undefined, ownDir, "text", { outside: sub }, { rankBudget: budget });
        expect(outsideRes.atoms.map(a => a.id)).toEqual([outNew, outOld]);

        // Hidden-atom invariance within PLACES_MOST.
        const before = await k.findAs(alice, "atom.get", "velvet sonar", 3, undefined, ownDir, "text");
        const hid = (await md(hiddenDir, "hid-velvet.md", "# Velvet Sonar\n\nHidden heading.")).id;
        const withHid = await k.findAs(alice, "atom.get", "velvet sonar", 3, undefined, ownDir, "text");
        await k.remove(hid);
        const after = await k.findAs(alice, "atom.get", "velvet sonar", 3, undefined, ownDir, "text");
        expect(withHid.atoms.map(a => a.id)).toEqual(before.atoms.map(a => a.id));
        expect(withHid.more).toBe(before.more);
        expect(after.atoms.map(a => a.id)).toEqual(before.atoms.map(a => a.id));
        expect(after.more).toBe(before.more);
      } finally {
        await k.close();
      }
    });
  }, 120_000);

  pgTest("rebuildSearchIndexesPg: batched cursor rebuild matches per-atom writes row for row across hard names, texts, drafts, bin, and secret folders", async () => {
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { unindexed: ["sessions", "vault", "runs", "agents", "held"] });
      try {
        await loadSnapshot(asModel(k), await readSnapshot(seedFile));
        await k.sweep();
        const rootUser = (await k.byUrn("user/root"))!;
        const vault = (await k.byUrn("vault"))!;
        const folder = await k.create({ parent_id: null, doc: { name: "rb-parity", type: "atom.folder" } });
        const rbacDir = (await k.byUrn("rbac"))!;
        const rbList = await k.create({ parent_id: rbacDir.id, doc: { name: folder.id, type: "atom.rbac" } });
        const ownerRole = (await k.byUrn("role/owner"))!;
        await k.create({ parent_id: rbList.id, doc: { name: rootUser.id, type: "atom.rbac.user", role_id: ownerRole.id } });

        const mkMd = (parentId: string, name: string, text: string) =>
          k.create({
            parent_id: parentId,
            doc: {
              name,
              type: "atom.file.markdown",
              content_type: "text/markdown",
              encoding: "utf-8",
              size: Buffer.byteLength(text, "utf8"),
              sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
              text,
            },
          });

        // Hard names & texts: $, quotes, backslashes, braces, BiDi, combining marks, Turkish i, emoji, CJK, separators, long name, ~64 KiB body, >2046B token.
        const longName = `${"öğrenci-".repeat(20)}end.md`; // 240+ UTF-8 bytes
        const bigToken = "z".repeat(2100);
        const bigBody = `Price $100 $$ $HOME $foo$bar 'single' "double" \\slash \`tick\` {braces}\n\u202eRTL cafe\u0301 İı öğrenci 🎉 東京\n${bigToken}\n${"alpha beta gamma ".repeat(3500)}`;

        const a1 = await mkMd(folder.id, "price-$100-$HOME-$$-foo$bar.md", "Dollar $1 $$ $HOME 'a' \"b\" \\c {d}");
        await Bun.sleep(2);
        const a2 = await mkMd(folder.id, "cafe\u0301-İı-öğrenci-🎉-東京.md", "Combining cafe\u0301 and emoji 🎉 and 東京");
        await Bun.sleep(2);
        const a3 = await mkMd(folder.id, "a---b.md", "Triple separator note");
        await Bun.sleep(2);
        await mkMd(folder.id, ".env", "ENV_SECRET_KEY_LIKE=sample");
        await Bun.sleep(2);
        await mkMd(folder.id, "open--questions.md", "Double hyphen 'quoted' \\path");
        await Bun.sleep(2);
        await mkMd(folder.id, longName, bigBody);
        await Bun.sleep(2);
        await k.create({ parent_id: folder.id, doc: { name: "plain-\u202e-edge-'\"\\{}", type: "atom" } });
        // Update a1 to verify updated_at ASC / seq ordering survives rebuild.
        await Bun.sleep(2);
        await k.update(a1.id, {
          doc: {
            ...a1.doc,
            text: "Updated $100 $$ $HOME 'a' \"b\" \\c {d}",
          },
        });

        // Draft (stored in `draft`, never indexed).
        await k.putDraft({
          userId: rootUser.id,
          atomId: a2.id,
          app: "@avioos/editor",
          revision: 1,
          base: null,
          text: "DRAFT_CANARY_REBUILD_9911",
          at: Date.now(),
        });

        // Binned atom (removed from `atom`, stored in `bin_atom`, never indexed).
        const binned = await mkMd(folder.id, "binned-item.md", "BIN_CANARY_REBUILD_9922");
        const binStats = await k.subtreeBinStats(binned.id, 5000, 32 * 1024 * 1024);
        await k.moveToBin({
          atomId: binned.id,
          binId: "rb-bin-1",
          ownerId: rootUser.id,
          by: rootUser.id,
          byVia: null,
          byAllowedBy: null,
          fromParent: folder.id,
          name: binned.name,
          rootId: binned.id,
          rootType: binned.type,
          at: Date.now(),
          atoms: binStats!.atoms,
          bytes: binStats!.bytes,
          grants: [],
          shareCount: 0,
        });

        // Secret folder atom (excluded via `unindexed`).
        await k.create({
          parent_id: vault.id,
          doc: { name: "SECRET_CANARY_REBUILD_9933", type: "vault.secret" },
        });
        await k.close();

        const raw = new SQL(parsePostgresUrl(url));
        const dumpTables = async () => {
          const nameKey = await raw<{ word: number; key: string; id: string }[]>`
            SELECT word, key, id FROM name_key ORDER BY word ASC, key COLLATE "C" ASC, id COLLATE "C" ASC
          `;
          const nameDel = await raw<{ del: string; id: string }[]>`
            SELECT del, id FROM name_del ORDER BY del COLLATE "C" ASC, id COLLATE "C" ASC
          `;
          const nameText = await raw<{ id: string; name: string; plain: string; name_trgm: string[]; plain_trgm: string[] }[]>`
            SELECT id, name, plain, name_trgm, plain_trgm FROM name_text ORDER BY id COLLATE "C" ASC
          `;
          const atomText = await raw<{ id: string; tsv: string }[]>`
            SELECT id, tsv::text AS tsv FROM atom_text ORDER BY id COLLATE "C" ASC
          `;
          const atomTextOrder = await raw<{ id: string }[]>`
            SELECT id FROM atom_text ORDER BY seq ASC
          `;
          const typeSearch = await raw<{ type: string; fingerprint: string }[]>`
            SELECT type, fingerprint FROM type_search ORDER BY type COLLATE "C" ASC
          `;
          return { nameKey, nameDel, nameText, atomText, atomTextOrder, typeSearch };
        };

        const before = await dumpTables();
        // Force a FOLDING rebuild on reopen.
        const [ni] = await raw<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
        const parsedNi = JSON.parse(ni!.value) as { folders: string[]; fold: string };
        parsedNi.fold = "stale-folding-rebuild-test";
        await raw`UPDATE store SET value = ${JSON.stringify(parsedNi)} WHERE name = 'name_index'`;

        const k2 = await Kernel.open(url, { unindexed: ["sessions", "vault", "runs", "agents", "held"] });
        const after = await dumpTables();
        const [textSeqRow] = await raw<{ value: string }[]>`SELECT value FROM store WHERE name = 'text_seq'`;
        await raw.close();

        try {
          expect(after.typeSearch).toEqual(before.typeSearch);
          expect(after.typeSearch.map(r => r.type)).toEqual([
            "atom.file",
            "atom.file.json",
            "atom.file.markdown",
            "atom.file.text",
            "atom.file.yaml",
          ]);
          expect(after.nameKey).toEqual(before.nameKey);
          expect(after.nameDel).toEqual(before.nameDel);
          expect(after.nameText).toEqual(before.nameText);
          expect(after.atomText).toEqual(before.atomText);
          expect(after.atomTextOrder).toEqual(before.atomTextOrder);
          expect(Number(textSeqRow!.value)).toBe(after.atomText.length);

          // Spot-check search returns expected items and zero draft/bin/secret canaries.
          expect((await k2.findAs(rootUser.id, "atom.get", "open questions", 10, undefined, undefined, "names")).atoms.length).toBe(1);
          expect((await k2.findAs(rootUser.id, "atom.get", "a---b", 10, undefined, undefined, "names")).atoms.map(a => a.id)).toEqual([a3.id]);
          expect((await k2.findAs(rootUser.id, "atom.get", "DRAFT_CANARY_REBUILD_9911", 10)).atoms).toEqual([]);
          expect((await k2.findAs(rootUser.id, "atom.get", "BIN_CANARY_REBUILD_9922", 10)).atoms).toEqual([]);
          expect((await k2.findAs(rootUser.id, "atom.get", "SECRET_CANARY_REBUILD_9933", 10)).atoms).toEqual([]);
        } finally {
          await k2.close();
        }
      } finally {
        await k.close().catch(() => {});
      }
    });
  }, 120_000);

  pgTest("ST19, SR10: missing or different store.sorting marks name_index in the same tx so rebuild survives a crash and preserves folders (PostgreSQL)", async () => {
    await withFreshDb(async url => {
      const unindexed = ["sessions", "vault", "runs", "agents", "held"];
      const expectedFolders = [...unindexed].sort();
      const k = await Kernel.open(url, { unindexed });
      try {
        await loadSnapshot(asModel(k), await readSnapshot(seedFile));
        const rootUser = (await k.byUrn("user/root"))!;
        const note = await k.create({ parent_id: null, doc: { name: "late-note.md", type: "atom.file.markdown", text: "rolling deploy check" } });
        const lists = (await k.byUrn("rbac"))!;
        const list = await k.create({ parent_id: lists.id, doc: { name: note.id, type: "atom.rbac" } });
        const role = (await k.byUrn("role/owner"))!;
        await k.create({ parent_id: list.id, doc: { name: rootUser.id, type: "atom.rbac.user", role_id: role.id } });
        await k.close();

        // Case 1: missing `sorting` + rebuild fails once -> `name_index.fold` is blanked in `#settleSortingPg`'s tx
        // while keeping `folders` intact, so the next start still rebuilds without passing `unindexed`.
        const raw = new SQL(parsePostgresUrl(url));
        await raw`DELETE FROM store WHERE name = 'sorting'`;
        await raw`DELETE FROM name_key WHERE id = ${note.id}`;
        await raw`INSERT INTO name_key (word, key, id) VALUES (0, 'staleoldkey', ${note.id})`;
        await raw.unsafe(`
          CREATE OR REPLACE FUNCTION fail_name_rebuild_fn() RETURNS trigger AS $$
          BEGIN
            RAISE EXCEPTION 'simulated rebuild fail';
          END;
          $$ LANGUAGE plpgsql;
          CREATE TRIGGER fail_name_rebuild BEFORE DELETE ON name_key
          FOR EACH STATEMENT EXECUTE FUNCTION fail_name_rebuild_fn();
        `);
        await raw.close();

        let failed = false;
        try {
          const bad = await Kernel.open(url);
          await bad.close();
        } catch {
          failed = true;
        }
        expect(failed).toBe(true);

        const rawMid = new SQL(parsePostgresUrl(url));
        await rawMid.unsafe(`DROP TRIGGER fail_name_rebuild ON name_key; DROP FUNCTION fail_name_rebuild_fn();`);
        const [midSorting] = await rawMid<{ value: string }[]>`SELECT value FROM store WHERE name = 'sorting'`;
        const [midNiRow] = await rawMid<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
        await rawMid.close();
        expect(midSorting?.value).toBe(SORTING);
        expect(JSON.parse(midNiRow!.value)).toEqual({ folders: expectedFolders, fold: "" });

        const k2 = await Kernel.open(url);
        const raw2 = new SQL(parsePostgresUrl(url));
        const staleRows = await raw2<{ key: string }[]>`SELECT key FROM name_key WHERE id = ${note.id} AND key = 'staleoldkey'`;
        const [ni2Row] = await raw2<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
        await raw2.close();
        try {
          expect(staleRows.length).toBe(0);
          expect(JSON.parse(ni2Row!.value)).toEqual({ folders: expectedFolders, fold: FOLDING });
          const found = await k2.findAs(rootUser.id, "atom.get", "late note", 10, undefined, undefined, "names");
          expect(found.atoms.map(a => a.id)).toEqual([note.id]);
        } finally {
          await k2.close();
        }

        // Case 2: `sorting` holds a different value (not missing) -> still rebuilds names.
        const raw3 = new SQL(parsePostgresUrl(url));
        await raw3`UPDATE store SET value = 'other-sorting-value' WHERE name = 'sorting'`;
        await raw3`DELETE FROM name_key WHERE id = ${note.id}`;
        await raw3`INSERT INTO name_key (word, key, id) VALUES (0, 'staleoldkey2', ${note.id})`;
        await raw3.close();

        const k3 = await Kernel.open(url);
        const raw3r = new SQL(parsePostgresUrl(url));
        const [s3] = await raw3r<{ value: string }[]>`SELECT value FROM store WHERE name = 'sorting'`;
        const stale2 = await raw3r<{ key: string }[]>`SELECT key FROM name_key WHERE id = ${note.id} AND key = 'staleoldkey2'`;
        await raw3r.close();
        try {
          expect(s3?.value).toBe(SORTING);
          expect(stale2.length).toBe(0);
          const found3 = await k3.findAs(rootUser.id, "atom.get", "late note", 10, undefined, undefined, "names");
          expect(found3.atoms.map(a => a.id)).toEqual([note.id]);
        } finally {
          await k3.close();
        }
      } finally {
        await k.close().catch(() => {});
      }
    });
  }, 120_000);

  pgTest("GR1–GR3 Format 17 (PG): upgrade 16->17 column parity, constraints, text_by/text_via lifecycle, link_wake delete, bin_link, and ST8", async () => {
    // 1. Format 16 -> 17 upgrade on a real downgraded store + exact column parity vs a fresh Format 17 store.
    await withFreshDb(async freshUrl => {
      await withFreshDb(async upUrl => {
        const freshK = await Kernel.open(freshUrl, { unindexed: ["sessions", "vault", "agents", "held"] });
        await freshK.close();

        const upInit = await Kernel.open(upUrl, { unindexed: ["sessions", "vault", "agents", "held"] });
        const preFolder = await upInit.create({ parent_id: null, doc: { name: "Pre", type: "atom.folder" } }, "alice");
        const preNote = await upInit.create({ parent_id: preFolder.id, doc: { name: "OldNote", type: "atom", text: "before" } }, "alice");
        await upInit.moveToBin({
          atomId: preNote.id,
          binId: "pg-pre-bin",
          ownerId: "alice",
          by: "alice",
          byVia: null,
          byAllowedBy: null,
          fromParent: preFolder.id,
          name: "OldNote",
          rootId: preNote.id,
          rootType: "atom",
          at: Date.now(),
          atoms: 1,
          bytes: 64,
          grants: [],
          shareCount: 0,
          asked: "alice",
        });
        await upInit.close();

        const down = new SQL(parsePostgresUrl(upUrl));
        try {
          await down`UPDATE store SET value = '16' WHERE name = 'format'`;
          await down.unsafe("DROP INDEX IF EXISTS link_wake_ix_atom");
          await down.unsafe("DROP TABLE IF EXISTS atom_tag, atom_vec, vec_state, vec_queue, atom_edge, atom_link_pending, link_wake, bin_link");
          await down.unsafe("ALTER TABLE atom DROP COLUMN text_by, DROP COLUMN text_via");
          await down.unsafe("ALTER TABLE bin_atom DROP COLUMN text_by, DROP COLUMN text_via");
        } finally {
          await down.close();
        }

        const upgraded = await Kernel.open(upUrl, { upgradeCopy: 16, unindexed: ["sessions", "vault", "agents", "held"] });
        await upgraded.close();

        const readSchema = async (dbUrl: string) => {
          const s = new SQL(parsePostgresUrl(dbUrl));
          try {
            const cols = await s<{
              table_name: string;
              column_name: string;
              data_type: string;
              is_nullable: string;
              column_default: string | null;
              collation_name: string | null;
            }[]>`
              SELECT table_name, column_name, data_type, is_nullable, column_default, collation_name
              FROM information_schema.columns
              WHERE table_schema = 'public'
              ORDER BY table_name, column_name
            `;
            return [...cols];
          } finally {
            await s.close();
          }
        };
        const freshCols = await readSchema(freshUrl);
        const upCols = await readSchema(upUrl);
        expect(upCols).toEqual(freshCols);

        const readIndexesAndChecks = async (dbUrl: string) => {
          const s = new SQL(parsePostgresUrl(dbUrl));
          try {
            const indexes = await s<{ tablename: string; indexname: string; indexdef: string }[]>`
              SELECT tablename, indexname, indexdef
              FROM pg_indexes
              WHERE schemaname = 'public'
              ORDER BY tablename, indexname
            `;
            const checks = await s<{ table_name: string; conname: string; def: string }[]>`
              SELECT c.relname AS table_name, con.conname, pg_get_constraintdef(con.oid) AS def
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND con.contype = 'c'
              ORDER BY c.relname, con.conname
            `;
            return { indexes: [...indexes], checks: [...checks] };
          } finally {
            await s.close();
          }
        };
        expect(await readIndexesAndChecks(upUrl)).toEqual(await readIndexesAndChecks(freshUrl));

        const checkUp = new SQL(parsePostgresUrl(upUrl));
        try {
          const [fmt] = await checkUp<{ value: string }[]>`SELECT value FROM store WHERE name = 'format'`;
          expect(fmt?.value).toBe(String(FORMAT));
          const idxs = (
            await checkUp<{ indexname: string }[]>`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
          ).map(r => r.indexname);
          expect(idxs).toContain("atom_edge_ix_to");
          expect(idxs).toContain("atom_edge_ix_link_one");
          expect(idxs).toContain("atom_link_pending_ix_key");
          expect(idxs).toContain("link_wake_ix_atom");
          const [nonNullAtom] = await checkUp<{ n: string }[]>`SELECT count(*)::text AS n FROM atom WHERE text_by IS NOT NULL OR text_via IS NOT NULL`;
          const [nonNullBin] = await checkUp<{ n: string }[]>`SELECT count(*)::text AS n FROM bin_atom WHERE text_by IS NOT NULL OR text_via IS NOT NULL`;
          expect([Number(nonNullAtom!.n), Number(nonNullBin!.n)]).toEqual([0, 0]);
        } finally {
          await checkUp.close();
        }
      });
    });

    // 2. Lifecycle, constraints, delete cleanup, Bin carry-over, and ST8 export/import on PG.
    await withFreshDb(async url => {
      const k = await Kernel.open(url, { unindexed: ["sessions", "vault", "agents", "held"] });
      const raw = new SQL(parsePostgresUrl(url));
      try {
        const folder = await k.create({ parent_id: null, doc: { name: "Notes", type: "atom.folder" } }, "alice");
        const note = await k.create({ parent_id: folder.id, doc: { name: "Plan", type: "atom", text: "v1" } }, "alice");
        const agentNote = await k.create({ parent_id: folder.id, doc: { name: "AgentPlan", type: "atom", text: "a1" } }, { agent: "agent-1", for: "alice" });
        const sysNote = await k.create({ parent_id: folder.id, doc: { name: "Sys", type: "atom", text: "s1" } });
        expect("text_by" in (note as unknown as Record<string, unknown>)).toBe(false);
        expect("text_via" in (note as unknown as Record<string, unknown>)).toBe(false);
        expect("text_by" in ((await k.get(note.id))! as unknown as Record<string, unknown>)).toBe(false);
        expect("text_via" in ((await k.get(agentNote.id))! as unknown as Record<string, unknown>)).toBe(false);

        const getTextAuthors = async (id: string) => {
          const [row] = await raw<{ text_by: string | null; text_via: string | null }[]>`SELECT text_by, text_via FROM atom WHERE id = ${id}`;
          return row ? { text_by: row.text_by ?? null, text_via: row.text_via ?? null } : null;
        };

        expect(await getTextAuthors(folder.id)).toEqual({ text_by: null, text_via: null });
        expect(await getTextAuthors(note.id)).toEqual({ text_by: "alice", text_via: null });
        expect(await getTextAuthors(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
        expect(await getTextAuthors(sysNote.id)).toEqual({ text_by: "", text_via: null });

        await k.update(agentNote.id, { doc: { name: "AgentPlan 2", type: "atom", text: "a1" }, expecting: 1 }, "bob");
        expect(await getTextAuthors(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
        await k.move(agentNote.id, null, "charlie");
        expect(await getTextAuthors(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
        await k.update(note.id, { doc: { name: "Plan 2", type: "atom", text: "v1" }, expecting: 1 }, "bob");
        expect(await getTextAuthors(note.id)).toEqual({ text_by: "alice", text_via: null });
        await k.update(note.id, { doc: { name: "Plan 2", type: "atom", text: "v2" }, expecting: 2 }, "bob");
        expect(await getTextAuthors(note.id)).toEqual({ text_by: "bob", text_via: null });
        await k.update(note.id, { doc: { name: "Plan 2", type: "atom", text: "v3" }, expecting: 3 });
        expect(await getTextAuthors(note.id)).toEqual({ text_by: "", text_via: null });
        await k.update(note.id, { doc: { name: "Plan 2", type: "atom" }, expecting: 4 }, "alice");
        expect(await getTextAuthors(note.id)).toEqual({ text_by: null, text_via: null });
        await k.update(note.id, { doc: { name: "Plan 2", type: "atom", text: "v4" }, expecting: 5 }, "alice");
        expect(await getTextAuthors(note.id)).toEqual({ text_by: "alice", text_via: null });

        // Constraints: self-link, weight = 0, two `'link'` targets for one `(from_id, anchor_key)`.
        const expectReject = async (work: () => Promise<unknown>) => {
          let failed = false;
          try {
            await work();
          } catch {
            failed = true;
          }
          expect(failed).toBe(true);
        };
        await expectReject(() => raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'link', 'self', ${note.id}, 1.0)`);
        await expectReject(() => raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'link', 'zero', ${folder.id}, 0)`);
        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'link', 'dup', ${folder.id}, 1.0)`;
        await expectReject(() => raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'link', 'dup', ${agentNote.id}, 1.0)`);
        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'ref', '', ${folder.id}, 1.0)`;
        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'ref', '', ${agentNote.id}, 1.0)`;
        await raw`DELETE FROM atom_edge WHERE from_id = ${note.id}`;

        const wakeTarget = await k.create({ parent_id: folder.id, doc: { name: "Wake", type: "atom", text: "hi" } }, "alice");
        await raw`INSERT INTO link_wake (key, atom_id, by, after_from_id) VALUES ('k1', ${wakeTarget.id}, 'alice', '')`;
        await raw`INSERT INTO link_wake (key, atom_id, by, after_from_id) VALUES ('k2', ${note.id}, 'alice', '')`;
        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${wakeTarget.id}, 'link', 'plan', ${note.id}, 1.0)`;
        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'link', 'wake', ${wakeTarget.id}, 1.0)`;
        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'ref', '', ${wakeTarget.id}, 1.0)`;
        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id, weight) VALUES (${note.id}, 'trigger', '', ${wakeTarget.id}, 1.0)`;
        await raw`INSERT INTO atom_link_pending (from_id, key) VALUES (${wakeTarget.id}, 'missing')`;
        await k.remove(wakeTarget.id, "alice");
        const [w1] = await raw<{ n: string }[]>`SELECT count(*)::text AS n FROM link_wake WHERE atom_id = ${wakeTarget.id}`;
        const [w2] = await raw<{ n: string }[]>`SELECT count(*)::text AS n FROM link_wake WHERE atom_id = ${note.id}`;
        const [e1] = await raw<{ n: string }[]>`SELECT count(*)::text AS n FROM atom_edge WHERE from_id = ${wakeTarget.id} OR to_id = ${wakeTarget.id}`;
        const [p1] = await raw<{ n: string }[]>`SELECT count(*)::text AS n FROM atom_link_pending WHERE from_id = ${wakeTarget.id}`;
        const demoted = [...(await raw<{ from_id: string; key: string }[]>`SELECT from_id, key FROM atom_link_pending WHERE from_id = ${note.id} ORDER BY key`)];
        expect([Number(w1!.n), Number(w2!.n), Number(e1!.n), Number(p1!.n)]).toEqual([0, 1, 0, 0]);
        expect(demoted).toEqual([{ from_id: note.id, key: "wake" }]);

        const binNote = await k.create({ parent_id: folder.id, doc: { name: "Binned", type: "atom", text: "keep" } }, { agent: "agent-bin", for: "alice" });
        const binNote2 = await k.create({ parent_id: folder.id, doc: { name: "Binned2", type: "atom", text: "keep2" } }, "alice");
        const binNote3 = await k.create({ parent_id: folder.id, doc: { name: "Binned3", type: "atom", text: "keep3" } }, "alice");
        const now = Date.now();
        const mkMove = (binId: string, atomId: string, name: string, at: number) => ({
          atomId,
          binId,
          ownerId: "alice",
          by: "alice",
          byVia: null,
          byAllowedBy: null,
          fromParent: folder.id,
          name,
          rootId: atomId,
          rootType: "atom",
          at,
          atoms: 1,
          bytes: 64,
          grants: [],
          shareCount: 0,
          asked: "alice",
        });
        const { binId: b1 } = await k.moveToBin(mkMove("pg-bin-1", binNote.id, "Binned", now));
        const { binId: b2 } = await k.moveToBin(mkMove("pg-bin-2", binNote2.id, "Binned2", now - 10 * 86_400_000));
        const { binId: b3 } = await k.moveToBin(mkMove("pg-bin-3", binNote3.id, "Binned3", now));
        expect((await k.binAtoms(b1))[0]?.text_by).toBe("alice");
        expect((await k.binAtoms(b1))[0]?.text_via).toBe("agent-bin");

        await raw`INSERT INTO bin_link (bin_id, from_id, key, to_id) VALUES (${b1}, ${binNote.id}, 'plan', 'dead-id')`;
        await raw`INSERT INTO bin_link (bin_id, from_id, key, to_id) VALUES (${b2}, ${binNote2.id}, 'plan', 'dead-id-2')`;
        await raw`INSERT INTO bin_link (bin_id, from_id, key, to_id) VALUES (${b3}, ${binNote3.id}, 'plan', 'dead-id-3')`;

        await k.purgeExpiredBinStep(now + 21 * 86_400_000);
        const countBinLinks = async (bid: string) => Number((await raw<{ n: string }[]>`SELECT count(*)::text AS n FROM bin_link WHERE bin_id = ${bid}`)[0]!.n);
        expect(await countBinLinks(b2)).toBe(0);
        expect(await countBinLinks(b1)).toBe(1);

        const b1Row = (await k.binAtoms(b1))[0]!;
        await k.insertBulkSubtree({
          atoms: [{
            id: b1Row.id,
            parent_id: folder.id,
            path: `${folder.path}/${b1Row.id}`,
            name: b1Row.name,
            type: b1Row.type,
            system: b1Row.system,
            doc: JSON.parse(b1Row.doc),
            docText: b1Row.doc,
            config: b1Row.config === null ? null : JSON.parse(b1Row.config),
            configText: b1Row.config,
            urn: b1Row.urn,
            revision: b1Row.revision,
            created_at: b1Row.created_at,
            updated_at: b1Row.updated_at,
            created_by: b1Row.created_by,
            updated_by: b1Row.updated_by,
            created_via: b1Row.created_via,
            updated_via: b1Row.updated_via,
            text_by: b1Row.text_by,
            text_via: b1Row.text_via,
          }],
          grants: [],
          rootId: b1Row.id,
          by: "alice",
          deleteBinId: b1,
        });
        expect(await getTextAuthors(binNote.id)).toEqual({ text_by: "alice", text_via: "agent-bin" });
        expect(await countBinLinks(b1)).toBe(0);

        await k.emptyBinStep("alice", now);
        expect(await countBinLinks(b3)).toBe(0);

        // ST8 exportSnapshot / importSnapshot round-trip on PG (text_by user, "", null + text_via).
        const exportedRows: Parameters<Kernel["importSnapshot"]>[0]["rows"] extends AsyncIterable<infer R> | Iterable<infer R> ? R[] : never = [];
        await k.exportSnapshot(
          () => {},
          r => { exportedRows.push(r); },
        );

        await withFreshDb(async dstUrl => {
          const dst = await Kernel.open(dstUrl, { unindexed: ["sessions", "vault", "agents", "held"] });
          const dstRaw = new SQL(parsePostgresUrl(dstUrl));
          try {
            await dst.importSnapshot({
              rows: exportedRows,
              seed_revision: null,
              unindexed: ["sessions", "vault", "agents", "held"],
            });
            const readPair = async (id: string) => {
              const [r] = await dstRaw<{ text_by: string | null; text_via: string | null }[]>`SELECT text_by, text_via FROM atom WHERE id = ${id}`;
              return { text_by: r?.text_by ?? null, text_via: r?.text_via ?? null };
            };
            expect(await readPair(note.id)).toEqual({ text_by: "alice", text_via: null });
            expect(await readPair(agentNote.id)).toEqual({ text_by: "alice", text_via: "agent-1" });
            expect(await readPair(sysNote.id)).toEqual({ text_by: "", text_via: null });
            expect(await readPair(folder.id)).toEqual({ text_by: null, text_via: null });
          } finally {
            await dstRaw.close();
            await dst.close();
          }
        });
      } finally {
        await raw.close();
        await k.close().catch(() => {});
      }
    });
  }, 120_000);

  pgTest("GR1 (ST8): SQLite <-> PostgreSQL link lines round-trip (>500 paging), duplicate parity, EXPLAIN PK index, COLLATE UNNEST helpers, and refusals", async () => {
    await withFreshDb(async pgUrl => {
      const dir = mkdtempSync(join(tmpdir(), "atom-pg-st8-links-"));
      try {
        const sqliteSrc = join(dir, "src.sqlite");
        const sqliteDst = join(dir, "dst.sqlite");
        const ndjson1 = join(dir, "s2p.ndjson");
        const ndjson2 = join(dir, "p2s.ndjson");
        const urlFile = join(dir, "pg.url");
        writeFileSync(urlFile, pgUrl, { mode: 0o600 });
        const profileEnv: ProfileEnv = {
          env: { HOME: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_DATA_HOME: join(dir, "data") },
          platform: process.platform,
          channel: "stable",
        };

        const src = await Kernel.open(sqliteSrc, { unindexed: SECRET_FOLDERS });
        await loadSnapshot(asModel(src), await readSnapshot(seedFile));
        const rootDir = (await src.byUrn("userdirs"))!;
        const rbacDir = (await src.byUrn("rbac"))!;
        const vaultDir = (await src.byUrn("vault"))!;
        const aliceDir = await src.create({ parent_id: rootDir.id, doc: { name: "alice", type: "atom.folder" } }, "alice");
        const targets: { id: string; name: string }[] = [];
        for (let i = 0; i < 500; i++) {
          const name = `t${i}`;
          const t = await src.create({ parent_id: aliceDir.id, doc: { name, type: "atom", text: "" } }, "alice");
          targets.push({ id: t.id, name });
        }
        const noteA = await src.create(
          { parent_id: aliceDir.id, doc: { name: "NoteA", type: "atom", text: targets.map(t => `[[${t.name}]]`).join(" ") } },
          "alice",
        );
        const noteB = await src.create(
          { parent_id: aliceDir.id, doc: { name: "NoteB", type: "atom", text: targets.slice(0, 30).map(t => `[[${t.name}]]`).join(" ") } },
          "alice",
        );
        await src.transaction(async tx => {
          await tx.applyEdgeDiff({
            fromId: noteA.id,
            insertEdges: targets.map(t => ({ kind: "link" as const, anchor_key: t.name, to_id: t.id })),
          });
          await tx.applyEdgeDiff({
            fromId: noteB.id,
            insertEdges: targets.slice(0, 30).map(t => ({ kind: "link" as const, anchor_key: t.name, to_id: t.id })),
          });
        });
        await src.close();

        // SQLite -> NDJSON -> PG
        const exp1 = await exportStore({ store: sqliteSrc, out: ndjson1, env: {}, profileEnv });
        expect(exp1.links).toBe(530);
        const impPg = await importStore({ storeFile: urlFile, inPath: ndjson1, env: {}, profileEnv });
        expect(impPg.links).toBe(530);

        // Verify PG EXPLAIN uses atom_edge_pkey for keyset link export pagination and COLLATE "C" UNNEST helpers run cleanly.
        const raw = new SQL(parsePostgresUrl(pgUrl));
        const pgk = await Kernel.open(pgUrl, { unindexed: SECRET_FOLDERS });
        try {
          const [expPlan] = await raw<{ "QUERY PLAN": unknown }[]>`
            EXPLAIN (FORMAT JSON)
            SELECT from_id, anchor_key, to_id
            FROM atom_edge
            WHERE kind = 'link'
              AND (from_id, anchor_key) >= (''::text COLLATE "C", ''::text COLLATE "C")
              AND (from_id, kind, anchor_key, to_id) > (''::text COLLATE "C", 'link'::text COLLATE "C", ''::text COLLATE "C", ''::text COLLATE "C")
            ORDER BY from_id ASC, kind ASC, anchor_key ASC, to_id ASC
            LIMIT 500
          `;
          const planText = JSON.stringify(expPlan!["QUERY PLAN"]);
          expect(planText).toMatch(/atom_edge_ix_link_one|atom_edge_pkey/);
          expect(planText).toContain("anchor_key");
          expect(planText).not.toContain("Seq Scan");

          // Smoke-check all Format 18 COLLATE "C" UNNEST helpers against PG.
          expect(await pgk.pendingLinksExist([{ from_id: noteA.id, key: "t0" }])).toBeInstanceOf(Set);
          expect((await pgk.childrenByExactNames([{ parent_id: aliceDir.id, name: "t0" }])).length).toBe(1);
          expect((await pgk.childrenByFoldedKeys([aliceDir.id], ["t0"], 10)).rows.length).toBe(1);
          expect((await pgk.atomsByFoldedKeys(["t0"], 10, 20)).rows.length).toBe(1);
          expect((await pgk.childrenPlacesBounded([aliceDir.id], 5, 10)).overflowedParents.has(aliceDir.id)).toBe(true);
        } finally {
          await pgk.close();
          await raw.close();
        }

        // PG -> NDJSON -> SQLite
        const exp2 = await exportStore({ storeFile: urlFile, out: ndjson2, env: {}, profileEnv });
        expect(exp2.links).toBe(530);
        const impSq = await importStore({ store: sqliteDst, inPath: ndjson2, env: {}, profileEnv });
        expect(impSq.links).toBe(530);
        const dst = await Kernel.open(sqliteDst, { unindexed: SECRET_FOLDERS });
        try {
          expect((await dst.edgesFrom([noteA.id], "link")).length).toBe(500);
          expect((await dst.edgesFrom([noteB.id], "link")).length).toBe(30);
        } finally {
          await dst.close();
        }

        // Duplicate (from, key) parity & rbac/vault/NUL refusal on PG import.
        await withFreshDb(async pgDupUrl => {
          const dupFile = join(dir, "dup.url");
          writeFileSync(dupFile, pgDupUrl, { mode: 0o600 });
          const rawLines = readFileSync(ndjson1, "utf8").trimEnd().split("\n");
          const hdr = JSON.parse(rawLines[0]!) as Record<string, unknown>;
          const firstLinkIdx = rawLines.findIndex(l => (JSON.parse(l) as { kind: string }).kind === "link");
          const atomLines = rawLines.slice(1, firstLinkIdx);
          const sign = (headerLine: string, links: string[]): string => {
            const body = [headerLine, ...atomLines, ...links].map(l => `${l}\n`).join("");
            const h = new Bun.CryptoHasher("sha256");
            h.update(body);
            return `${body}${JSON.stringify({ kind: "trailer", count: atomLines.length, link_count: links.length, sha256: h.digest("hex") })}\n`;
          };

          const dupNdjson = join(dir, "dup.ndjson");
          writeFileSync(
            dupNdjson,
            sign(rawLines[0]!, [
              JSON.stringify({ kind: "link", from: noteB.id, key: "t0", to: targets[0]!.id }),
              JSON.stringify({ kind: "link", from: noteB.id, key: "t0", to: targets[1]!.id }),
            ]),
            "utf8",
          );
          const dupImp = await importStore({ storeFile: dupFile, inPath: dupNdjson, env: {}, profileEnv });
          expect(dupImp.links).toBe(1);
          const kDup = await Kernel.open(pgDupUrl, { unindexed: SECRET_FOLDERS });
          try {
            expect((await kDup.edgesFrom([noteB.id], "link")).map(e => [e.anchor_key, e.to_id])).toEqual([["t0", targets[0]!.id]]);
          } finally {
            await kDup.close();
          }

          const badHdr = JSON.stringify({ ...hdr, unindexed: [] });
          for (const badLink of [
            { kind: "link", from: noteB.id, key: "t0", to: rbacDir.id },
            { kind: "link", from: noteB.id, key: "t0", to: vaultDir.id },
            { kind: "link", from: noteB.id, key: "t0\u0000x", to: targets[0]!.id },
          ]) {
            const badPath = join(dir, "bad-pg.ndjson");
            writeFileSync(badPath, sign(badHdr, [JSON.stringify(badLink)]), "utf8");
            const err = await importStore({ storeFile: dupFile, inPath: badPath, env: {}, profileEnv }).then(() => null, e => e);
            expect(err).not.toBeNull();
          }
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }, 120_000);

  pgTest("SM6–SM12 Format 19 PG parity: schema, unique (atom_id, kind, input_hash), 1-line edit diff, gen bump, move zero-write, delete/kept-out row_number vec_seq, prune, claim, and ST8", async () => {
    const hash32 = (seed: string) => new Uint8Array(new Bun.CryptoHasher("sha256").update(seed).digest());
    const vecBytes = (dim: number, seed: number) => {
      const vals = new Int8Array(dim);
      let s = seed >>> 0;
      for (let i = 0; i < dim; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        vals[i] = ((s >>> 24) % 255) - 127;
      }
      return packQuantizedVec({ values: vals, scale: 0.01 });
    };
    const model = (modelId = "pg-test-embed"): VecModelState => ({
      model_id: modelId,
      dim: 8,
      quant: "int8",
      prefix_id: "none",
      digest: "sha256:pg",
      probe_vec: [1, 0, 0, 0, 0, 0, 0, 0],
      sure_high: 0.65,
      sure_mid: 0.45,
      calibrated: true,
    });
    const row = (chunkNo: number, seed: string, kind: "passage" | "question" = "passage"): VecRowInput => ({
      chunkNo,
      kind,
      pathKey: "text",
      startU16: chunkNo * 10,
      endU16: chunkNo * 10 + 9,
      headingU16: -1,
      vec: vecBytes(8, chunkNo + seed.length * 100),
      contentHash: hash32(`body:${seed}`),
      inputHash: hash32(`input:${seed}`),
    });

    await withFreshDb(async url => {
      const k = await Kernel.open(url, { unindexed: ["sessions", "vault", "agents", "held"] });
      const raw = new SQL(parsePostgresUrl(url));
      try {
        const types = await k.create({ parent_id: null, urn: "types", doc: { name: "Types", type: "atom.folder", system: true } });
        await k.create({ parent_id: types.id, doc: { name: "note", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] } });

        const f1 = await k.create({ parent_id: null, doc: { name: "F1", type: "atom.folder" } });
        const f2 = await k.create({ parent_id: null, doc: { name: "F2", type: "atom.folder" } });
        const keep = await k.create({ parent_id: null, doc: { name: "Keep", type: "note", text: "alive" } });

        // Model off: zero vec_queue rows.
        await k.create({ parent_id: f1.id, doc: { name: "Off", type: "note", text: "off" } });
        expect((await k.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 })).length).toBe(0);

        // Turn model on.
        const { gen: g1 } = await k.vecSetModel(model());
        const n1 = await k.create({ parent_id: f1.id, doc: { name: "N1", type: "note", text: "one" } });
        const n2 = await k.create({ parent_id: f1.id, doc: { name: "N2", type: "note", text: "two" } });
        const sharedInput = hash32("pg-shared-input");

        const putToken = async (atomId: string, token: string) => {
          await raw`
            INSERT INTO vec_queue (atom_id, updated_at, token, attempts, retry_at)
            VALUES (${atomId}, ${Date.now()}, ${token}, 1, ${Date.now() + 60_000})
            ON CONFLICT (atom_id) DO UPDATE SET token = EXCLUDED.token, retry_at = EXCLUDED.retry_at
          `;
          return token;
        };

        // Same input_hash allowed across passage vs question; rejected within same kind.
        expect(
          await k.vecWriteAtom({
            atomId: n1.id,
            gen: g1,
            token: await putToken(n1.id, "pg-t1"),
            rows: [
              { ...row(0, "p0", "passage"), inputHash: sharedInput },
              { ...row(1, "q1", "question"), inputHash: sharedInput },
            ],
          }),
        ).toEqual({ ok: true, seq: 1, written: 2, deleted: 0, rows: 2 });

        // Item #9: wrong vec byte length rejected with dim_mismatch.
        expect(
          await k.vecWriteAtom({
            atomId: n1.id,
            gen: g1,
            token: await putToken(n1.id, "pg-dim"),
            rows: [{ ...row(0, "bad"), vec: vecBytes(4, 1) }],
          }),
        ).toEqual({ ok: false, reason: "dim_mismatch" });
        await raw`DELETE FROM vec_queue WHERE atom_id = ${n1.id} AND token = 'pg-dim'`;

        // Item #4 & #5: 90-passage single multi-row INSERT; shifted offsets write only the 1 edited row.
        const rows90 = Array.from({ length: 90 }, (_, i) => row(i, `pg-${i}`));
        expect(await k.vecWriteAtom({ atomId: n2.id, gen: g1, token: await putToken(n2.id, "pg-t2"), rows: rows90 })).toEqual({ ok: true, seq: 2, written: 90, deleted: 0, rows: 90 });
        const edited90 = rows90.map((r, i) =>
          i === 0 ? row(0, "pg-0-edit") : { ...r, startU16: r.startU16 + 19, endU16: r.endU16 + 19, headingU16: 3 },
        );
        expect(await k.vecWriteAtom({ atomId: n2.id, gen: g1, token: await putToken(n2.id, "pg-t3"), rows: edited90 })).toEqual({ ok: true, seq: 3, written: 1, deleted: 1, rows: 90 });

        // Same-tx delete-before-insert on cutter shift & gen bump.
        const shifted = [{ ...edited90[1]!, chunkNo: 0 }, { ...edited90[0]!, chunkNo: 1 }, ...edited90.slice(2)];
        expect(await k.vecWriteAtom({ atomId: n2.id, gen: g1, token: await putToken(n2.id, "pg-t4"), rows: shifted })).toEqual({ ok: true, seq: 4, written: 2, deleted: 2, rows: 90 });

        // Move leaves vec_queue empty; rename enqueues.
        await k.vecWriteAtom({ atomId: keep.id, gen: g1, token: await putToken(keep.id, "pg-tk"), rows: [row(0, "keep")] });
        expect((await k.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 })).length).toBe(0);
        await k.move(keep.id, f2.id);
        expect((await k.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 })).length).toBe(0);
        await k.update(keep.id, { doc: { name: "KeepRenamed", type: "note", text: "alive" } });
        const afterRename = await k.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 });
        expect(afterRename.map(q => q.atomId)).toEqual([keep.id]);

        // Items #1-#3: queue-filling backfill leaves fresh save alone and deletes vec_fill_after when done.
        expect((await k.vecMeta()).fillAfter).toBe("");
        const bf = await k.vecAdvanceBackfill(500);
        expect(bf.done).toBe(true);
        expect((await k.vecMeta()).fillAfter).toBeNull();

        // Item #7: EXPLAIN confirms `gen < current` uses `atom_vec_ix_gen`.
        await raw`SET enable_seqscan = off`;
        const explainRows = await raw<{ "QUERY PLAN": string }[]>`
          EXPLAIN SELECT atom_id, chunk_no FROM atom_vec WHERE gen < ${g1 + 1} ORDER BY gen ASC, atom_id ASC, chunk_no ASC LIMIT 100
        `;
        await raw`SET enable_seqscan = on`;
        expect(explainRows.map(r => r["QUERY PLAN"]).join(" ")).toContain("atom_vec_ix_gen");

        // Item #8: lean vecReadSlice returns only { atomId, chunkNo, kind, vec }.
        const s1 = await k.vecReadSlice(g1, null, 2);
        expect(Object.keys(s1.rows[0]!).sort()).toEqual(["atomId", "chunkNo", "kind", "vec"]);

        // Subtree delete removes atom_vec + vec_queue and bumps vec_state (rows=0) in one CTE.
        const seqBefore = (await k.vecMeta()).seq;
        await k.remove(f1.id);
        const deltas = await k.vecReadStateSince(seqBefore, 20);
        expect(deltas.length).toBe(2);
        expect(deltas.every(d => d.rows === 0 && d.seq > seqBefore)).toBe(true);
        expect((await k.vecReadSlice(g1, null)).rows.map(r => r.atomId)).toEqual([keep.id]);

        // Prune ONLY rows = 0 entries, and clamp maxSeq to live vec_seq (Item #5).
        const prune = await k.vecPruneFloor(seqBefore + 2, 100);
        expect(prune).toEqual({ pruned: 2, floor: seqBefore + 2 });
        const liveSeq = (await k.vecMeta()).seq;
        expect(await k.vecPruneFloor(liveSeq + 999_999, 100)).toEqual({ pruned: 0, floor: liveSeq });
        expect((await k.vecReadStateSince(0, 20)).map(s => s.atomId)).toEqual([keep.id]);

        // Item #1: type without search -> note -> model on -> backfill done -> add search -> sweep queues note.
        const typesRow = (await k.byUrn("types"))!;
        const memoDef = await k.create({
          parent_id: typesRow.id,
          doc: { name: "pgmemo", type: "atom.type", paths: [{ name: "text", type: "string", search: false }] },
        });
        const memo = await k.create({ parent_id: null, doc: { name: "PGM1", type: "pgmemo", text: "later" } });
        await k.vecSetModel(model("pg-sweep-model"));
        expect((await k.vecAdvanceBackfill(500)).done).toBe(true);
        // Drain any pending sweep/backfill entries for old notes so only memoDef's sweep enqueue shows up.
        await k.sweep();
        await raw`DELETE FROM vec_queue`;
        await k.update(memoDef.id, { doc: { name: "pgmemo", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] } });
        await k.sweep();
        const sweptQ = await k.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0 });
        expect(sweptQ.map(q => q.atomId)).toEqual([memo.id]);

        // Unique index on (atom_id, kind, input_hash) enforced without gen column.
        const [idxRow] = await raw<{ indexdef: string }[]>`
          SELECT indexdef FROM pg_indexes WHERE tablename = 'atom_vec' AND indexname = 'atom_vec_ix_input'
        `;
        expect(idxRow?.indexdef.toLowerCase()).toContain("unique");
        expect(idxRow?.indexdef.toLowerCase()).toContain("(atom_id, kind, input_hash)");

        // Turn off keeps vec_gen monotonic and drains old rows.
        const { gen: gOff } = await k.vecSetModel(null);
        expect(gOff).toBeGreaterThan(g1);
        expect(await k.vecDrainOldGen(gOff, 100)).toEqual({ deleted: 1, more: false });

        // Same-tx create + remove, non-searchable custom type skipped on create, and corrupt vec_model fails closed without 22P02.
        await k.vecSetModel(model("pg-guard-model"));
        await k.vecAdvanceBackfill(500);
        await raw`DELETE FROM vec_queue`;
        const plainType = await k.create({
          parent_id: typesRow.id,
          doc: { name: "pgnosearch", type: "atom.type", paths: [{ name: "note", type: "string", search: false }] },
        });
        const nonSearchable = await k.create({ parent_id: null, doc: { name: "NoSearch", type: "pgnosearch", note: "skip me" } });
        expect(plainType.id.length).toBeGreaterThan(0);
        let goneId = "";
        await k.transaction(async tx => {
          const ephem = await tx.create({ parent_id: null, doc: { name: "Ephem", type: "pgmemo", text: "bye" } });
          goneId = ephem.id;
          await tx.remove(ephem.id);
        });
        const leakedRows = await raw<{ atom_id: string }[]>`
          SELECT atom_id FROM vec_queue WHERE atom_id IN (${nonSearchable.id}, ${goneId})
        `;
        expect([...leakedRows]).toEqual([]);

        // Corrupt non-JSON store['vec_model'] must NOT throw 22P02 or block writes.
        await raw`UPDATE store SET value = '{corrupt' WHERE name = 'vec_model'`;
        const survived = await k.create({ parent_id: null, doc: { name: "AfterCorrupt", type: "pgmemo", text: "still writes" } });
        expect(survived.id.length).toBeGreaterThan(0);
      } finally {
        await raw.close();
        await k.close().catch(() => {});
      }
    });
  }, 120_000);

  pgTest("Format 19 e5 PG parity: onVecQueued, two-kernel off between claim and read sends nothing, vecNextWakeAt, vecQueueCounts, slow poll", async () => {
    await withFreshDb(async url => {
      const kA = await Kernel.open(url);
      const kB = await Kernel.open(url);
      const raw = new SQL(url);
      let embedCalls = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          embedCalls++;
          return new Response(JSON.stringify({ model: "pg-test", embeddings: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      try {
        expect(kA.storeKind).toBe("postgres");
        expect(kB.storeKind).toBe("postgres");

        let types = await kA.byUrn("types");
        if (!types) types = await kA.create({ parent_id: null, urn: "types", doc: { name: "Types", type: "atom.folder", system: true } });
        await kA.create({
          parent_id: types.id,
          doc: { name: "pgnote5", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] },
        });

        // onVecQueued must NOT fire while meaning is off.
        let queuedCount = 0;
        const unsub = kA.onVecQueued(() => queuedCount++);
        const n1 = await kA.create({ parent_id: null, doc: { name: "PG-E5-1", type: "pgnote5", text: "Hello cross replica." } });
        expect(queuedCount).toBe(0);

        const dim = 8;
        const model: VecModelState = {
          model_id: "pg-test",
          dim,
          quant: "int8",
          prefix_id: "none",
          digest: "sha256:pg",
          probe_vec: Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0)),
          sure_high: 0.65,
          sure_mid: 0.45,
          door_mid: null,
          door_spread: null,
          calibrated: true,
        };
        await kA.vecSetModel(model);
        expect(queuedCount).toBe(1);
        expect((await kA.vecAdvanceBackfill(500)).done).toBe(true);
        // Backdate n1 so kB can claim it immediately.
        const past = Date.now() - 10_000;
        await raw`UPDATE vec_queue SET updated_at = ${past}, retry_at = 0 WHERE atom_id = ${n1.id}`;

        // PG vecNextWakeAt & vecQueueCounts parity (pending vs 24 h parked).
        const nowMs = Date.now();
        expect(await kA.vecNextWakeAt(nowMs, 0)).toBe(past);
        expect(await kA.vecQueueCounts(nowMs)).toEqual({ pending: 1, parked: 0, unindexed: 1 });
        await raw`INSERT INTO vec_queue (atom_id, updated_at, token, attempts, retry_at) VALUES ('parked-pg', ${past}, 'tok-park', 3, ${nowMs + VEC_PARK_MS})`;
        expect(await kA.vecQueueCounts(nowMs)).toEqual({ pending: 1, parked: 1, unindexed: 1 });
        await raw`DELETE FROM vec_queue WHERE atom_id = 'parked-pg'`;

        // Slow poll timer is armed on PG while model is known set and queue is empty.
        const n2 = await kA.create({ parent_id: null, doc: { name: "PG-E5-2", type: "pgnote5", text: "Second note." } });
        await raw`DELETE FROM vec_queue WHERE atom_id = ${n2.id}`;

        // Two kernels on one PG: kA turns meaning OFF between kB's claim and vecReadEligible!
        // kB's fake embedder MUST receive 0 calls, RAM stays empty, and slow-poll timer is cleared.
        const origClaim = kB.vecClaimQueue.bind(kB);
        let switchedOff = false;
        (kB as unknown as { vecClaimQueue: typeof origClaim }).vecClaimQueue = async opts => {
          const items = await origClaim(opts);
          if (!switchedOff && items.length > 0) {
            switchedOff = true;
            await kA.vecSetModel(null);
          }
          return items;
        };

        const fillerB = new VecFiller({
          kernel: kB,
          endpoint: { protocol: "ollama", url: `http://127.0.0.1:${server.port}`, model: "pg-test", expectedDim: dim },
          quietMs: 0,
          noteRestMs: 0,
          backfillRestMs: 0,
          pgSlowPollMs: 60_000,
          probeOnStart: false,
        });
        fillerB.start();
        await fillerB.idle();

        expect(switchedOff).toBe(true);
        expect(embedCalls).toBe(0);
        expect(fillerB.state).toBe("off");
        expect(fillerB.hasTimer).toBe(false);
        expect(fillerB.sync.index).toBeNull();
        await fillerB.close();

        // Confirm PG slow-poll timer IS armed when idle with a model set (PG-only exception).
        await kA.vecSetModel(model);
        expect((await kA.vecAdvanceBackfill(500)).done).toBe(true);
        await raw`DELETE FROM vec_queue`;
        const fillerA = new VecFiller({
          kernel: kA,
          endpoint: { protocol: "ollama", url: `http://127.0.0.1:${server.port}`, model: "pg-test", expectedDim: dim },
          quietMs: 0,
          noteRestMs: 0,
          backfillRestMs: 0,
          pgSlowPollMs: 60_000,
          probeOnStart: false,
        });
        fillerA.start();
        await fillerA.idle();
        expect(fillerA.state).toBe("on");
        expect(fillerA.hasTimer).toBe(true);
        await fillerA.close();
        unsub();
      } finally {
        server.stop(true);
        await raw.close();
        await kB.close().catch(() => {});
        await kA.close().catch(() => {});
      }
    });
  }, 120_000);

  pgTest("Settings › Search by meaning multi-replica PG parity: gen-pinned endpoint reload and expectedGen CAS guard", async () => {
    await withFreshDb(async url => {
      const kA = await Kernel.open(url, { unindexed: SECRET_FOLDERS });
      const kB = await Kernel.open(url, { unindexed: SECRET_FOLDERS });
      const dim = 4;
      let calls1 = 0;
      let calls2 = 0;
      const makeSrv = (onCall: () => void) =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            if (req.url.endsWith("/api/show")) return Response.json({ capabilities: ["embedding"] });
            if (req.url.endsWith("/api/tags")) return Response.json({ models: [{ name: "shared-model", capabilities: ["embedding"] }] });
            if (req.url.endsWith("/api/embed")) {
              onCall();
              const body = (await req.json()) as { input: string | string[] };
              const items = Array.isArray(body.input) ? body.input : [body.input];
              return Response.json({ embeddings: items.map(() => [1, 0, 0, 0]) });
            }
            return new Response(null, { status: 404 });
          },
        });
      const srv1 = makeSrv(() => calls1++);
      const srv2 = makeSrv(() => calls2++);
      const key = Buffer.alloc(32, 0x42);
      const { createMeaningController } = await import("../server/vec/meaning");
      const { openVecRuntime } = await import("../server/vec/runtime");
      const { fingerprintOf } = await import("../server/key");
      const fp = fingerprintOf(key);
      const noopLog = { info: () => {}, error: () => {} };
      const tmpDir = mkdtempSync(join(tmpdir(), "pg-meaning-rep-"));

      let mcB: ReturnType<typeof createMeaningController> | null = null;
      const rtB = openVecRuntime({
        kernel: kB,
        log: noopLog,
        dataDirPath: tmpDir,
        endpoint: () => mcB?.resolveEndpoint() ?? null,
        ensureEndpointForGen: gen => mcB?.ensureEndpointForGen(gen) ?? Promise.resolve(null),
        filler: { probeOnStart: false, quietMs: 0 },
      });
      mcB = createMeaningController({ kernel: kB, key, startSetting: null, vec: rtB, log: noopLog });

      try {
        await mcB.start();
        rtB.start();
        expect(mcB.resolveEndpoint()).toBeNull();

        const model = {
          model_id: "shared-model",
          dim,
          quant: "int8" as const,
          prefix_id: "none",
          digest: null,
          probe_vec: [1, 0, 0, 0],
          sure_high: 0.7,
          sure_mid: 0.4,
          door_mid: null,
          door_spread: null,
          calibrated: true,
        };
        const ep = (port: number) =>
          JSON.stringify({
            kind: "typed",
            protocol: "ollama",
            url: `http://127.0.0.1:${port}`,
            model: "shared-model",
            leaves_machine: false,
            is_local_other: false,
            outside_notice_epoch: 0,
            vault_secret_name: null,
            api_key_origin: null,
            key_fingerprint: fp,
            updated_by: "admin",
            updated_at: new Date().toISOString(),
          });

        // 1. Replica A turns ON endpoint 1 (off -> on). Replica B answers via endpoint 1 without GET /system/meaning!
        const c1 = await kA.vecSetModel(model, { endpoint: ep(srv1.port!) });
        const q1 = await rtB.embedQuestion({ question: "hello", ownerId: "u1", lane: "person" });
        expect(q1.ok).toBe(true);
        expect(calls1).toBeGreaterThan(0);
        expect(calls2).toBe(0);

        // 2. Replica A switches SAME model name to endpoint 2. Replica B immediately reloads and sends ZERO calls to srv1!
        const before1 = calls1;
        await kA.vecSetModel(model, { endpoint: ep(srv2.port!) });
        const q2 = await rtB.embedQuestion({ question: "world", ownerId: "u1", lane: "person" });
        expect(q2.ok).toBe(true);
        expect(calls1).toBe(before1);
        expect(calls2).toBeGreaterThan(0);

        // 3. Replica A turns OFF; late expectedGen commit using c1.gen MUST fail with meaning.busy!
        await kA.vecSetModel(null, { endpoint: null });
        await expect(
          kA.vecSetModel(model, { endpoint: ep(srv1.port!), expectedGen: c1.gen }),
        ).rejects.toMatchObject({ name: "AtomError", code: "meaning.busy" });
        expect((await kA.vecMeta()).model).toBeNull();

        // 4. SM13 PG parity: a running store upgrades its door calibration once (no vec_gen bump) and runs recheck: backfill.
        await rtB.stop();
        const typesFolder = await kA.create({ parent_id: null, urn: "types", doc: { name: "types", type: "atom.folder" } });
        await kA.create({
          parent_id: typesFolder.id,
          urn: "type/atom.file.markdown",
          doc: { name: "atom.file.markdown", type: "atom.type", paths: [{ name: "text", type: "string", search: true }] },
        });
        const beta14Model: VecModelState = {
          model_id: "shared-model",
          dim,
          quant: "int8",
          prefix_id: "none",
          digest: null,
          probe_vec: [1, 0, 0, 0],
          sure_high: 0.7,
          sure_mid: 0.4,
          calibrated: true,
        };
        const cDoor = await kA.vecSetModel(beta14Model, { endpoint: ep(srv1.port!) });
        while (!(await kA.vecAdvanceBackfill(500)).done) {}
        const n1 = await kA.create({ parent_id: null, doc: { name: "PgDoor1", type: "atom.file.markdown", text: "# H\nhello pg door" } });
        const n2 = await kA.create({ parent_id: null, doc: { name: "PgDoor2", type: "atom.file.markdown", text: "# H\nhello pg door two" } });
        const vecBytes = packQuantizedVec({ values: new Int8Array(dim).fill(10), scale: 0.01 });
        const hashBytes = new Uint8Array(new Bun.CryptoHasher("sha256").update("pg").digest());
        const dClaims = await kA.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0, limit: 10 });
        expect(dClaims.length).toBeGreaterThanOrEqual(2);
        for (const c of dClaims) {
          const wr = await kA.vecWriteAtom({
            atomId: c.atomId,
            gen: cDoor.gen,
            token: c.token,
            rows: [{ chunkNo: 0, kind: "passage", pathKey: "text", startU16: 0, endU16: 4, headingU16: -1, vec: vecBytes, contentHash: hashBytes, inputHash: hashBytes }],
          });
          expect(wr.ok).toBe(true);
        }
        expect(await kA.vecPatchDoorCalibration(cDoor.gen + 1, 0.7, 0.05)).toBe(false);
        expect(await kA.vecPatchDoorCalibration(cDoor.gen, 0.71, 0.04)).toBe(true);
        const patchedMeta = await kA.vecMeta();
        expect(patchedMeta.gen).toBe(cDoor.gen);
        expect(patchedMeta.model?.door_mid).toBe(0.71);
        expect(patchedMeta.model?.door_spread).toBe(0.04);
        expect(patchedMeta.fillAfter).toBe("recheck:");
        // Single-winner CAS refuses second patch.
        expect(await kA.vecPatchDoorCalibration(cDoor.gen, 0.8, 0.06)).toBe(false);
        // Multi-page recheck: re-enqueues already-indexed atoms and deletes vec_fill_after when done.
        let sawRecheck = false;
        let reEnqueued = 0;
        while (true) {
          const bf = await kA.vecAdvanceBackfill(1);
          reEnqueued += bf.enqueued;
          if (!bf.done && bf.cursor?.startsWith("recheck:")) sawRecheck = true;
          if (bf.done) break;
        }
        expect(sawRecheck).toBe(true);
        expect(reEnqueued).toBeGreaterThanOrEqual(2);
        expect((await kA.vecMeta()).fillAfter).toBeNull();
        expect(n1.id.length + n2.id.length).toBeGreaterThan(0);

        // SM15: uncalibrated model accepts null/null + recheck:, refuses non-null door values.
        const cUncal = await kA.vecSetModel({
          model_id: "uncal-pg-door-test",
          dim: 4,
          quant: "int8",
          prefix_id: "none",
          digest: "d-uncal",
          probe_vec: [1, 0, 0, 0],
          sure_high: null,
          sure_mid: null,
          calibrated: false,
        });
        expect(await kA.vecPatchDoorCalibration(cUncal.gen, 0.7, 0.05)).toBe(false);
        expect(await kA.vecPatchDoorCalibration(cUncal.gen, null, null)).toBe(true);
        expect((await kA.vecMeta()).model?.door_mid).toBeNull();
        expect((await kA.vecMeta()).fillAfter).toBe("recheck:");
      } finally {
        mcB.stop();
        await rtB.stop();
        srv1.stop(true);
        srv2.stop(true);
        rmSync(tmpDir, { recursive: true, force: true });
        await kB.close().catch(() => {});
        await kA.close().catch(() => {});
      }
    });
  }, 120_000);

  pgTest("GR8–GR10 Format 20 PostgreSQL schema, backfillTagsPg, unique quote/supersedes indexes, and EXPLAIN plans", async () => {
    await withFreshDb(async pgUrl => {
      const k = await Kernel.open(pgUrl, { unindexed: SECRET_FOLDERS });
      const raw = new SQL(parsePostgresUrl(pgUrl));
      try {
        await loadSnapshot(asModel(k), await readSnapshot(seedFile));
        const rootUser = (await k.byUrn("user/root"))!.id;
        const notes = await k.create({ parent_id: null, doc: { name: "PgNotes", type: "atom.folder" } }, rootUser);
        const sessions = (await k.byUrn("sessions"))!;
        const n1 = await k.create(
          { parent_id: notes.id, doc: { name: "one.md", type: "atom.file.markdown", text: "a", fields: { tags: ["#Heating", "home/boiler"] } } },
          rootUser,
        );
        const n2 = await k.create(
          { parent_id: notes.id, doc: { name: "two.md", type: "atom.file.markdown", text: "b", fields: { tags: ["heating", "İstanbul"] } } },
          rootUser,
        );
        const sec = await k.create(
          { parent_id: sessions.id, doc: { name: "sec.md", type: "atom.file.markdown", text: "s", fields: { tags: ["hidden-tag"] } } },
          rootUser,
        );
        const bigPlain = await k.create(
          { parent_id: notes.id, doc: { name: "big.json", type: "atom.file.json", text: "x".repeat(200_000), fields: { tags: ["skip-me"] } } },
          rootUser,
        );

        expect(await k.tagsOfAtom(n1.id)).toEqual([
          { tag_key: "heating", display: "Heating", source: "frontmatter" },
          { tag_key: "home/boiler", display: "home/boiler", source: "frontmatter" },
        ]);
        expect(await k.tagsOfAtom(sec.id)).toEqual([]);
        expect(await k.tagsOfAtom(bigPlain.id)).toEqual([]);

        // Verify backfillTagsPg repopulates cleanly when atom_tag is emptied and skips secret + non-markdown atoms.
        await raw`DELETE FROM atom_tag`;
        await raw.begin(async pgTx => {
          await backfillTagsPg(pgTx, 50);
        });
        expect(await k.tagsOfAtom(n1.id)).toEqual([
          { tag_key: "heating", display: "Heating", source: "frontmatter" },
          { tag_key: "home/boiler", display: "home/boiler", source: "frontmatter" },
        ]);
        expect(await k.tagsOfAtom(n2.id)).toEqual([
          { tag_key: "heating", display: "heating", source: "frontmatter" },
          { tag_key: "istanbul", display: "İstanbul", source: "frontmatter" },
        ]);
        expect(await k.tagsOfAtom(sec.id)).toEqual([]);
        expect(await k.tagsOfAtom(bigPlain.id)).toEqual([]);

        // Verify quote & supersedes partial unique indexes reject duplicates.
        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id) VALUES (${n1.id}, 'quote', 'q1', ${n2.id})`;
        let quoteRejected = false;
        try {
          await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id) VALUES (${n1.id}, 'quote', 'q1', ${sec.id})`;
        } catch {
          quoteRejected = true;
        }
        expect(quoteRejected).toBe(true);

        await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id) VALUES (${n1.id}, 'supersedes', 's1', ${n2.id})`;
        let supersedesRejected = false;
        try {
          await raw`INSERT INTO atom_edge (from_id, kind, anchor_key, to_id) VALUES (${n1.id}, 'supersedes', 's1', ${sec.id})`;
        } catch {
          supersedesRejected = true;
        }
        expect(supersedesRejected).toBe(true);

        // Populate enough rows + ANALYZE and confirm EXPLAIN uses atom_tag indexes with zero Seq Scan.
        const extraIds: string[] = [];
        for (let i = 0; i < 3000; i++) extraIds.push(`pgt${String(i).padStart(9, "0")}`);
        await raw`
          INSERT INTO atom_tag (atom_id, tag_key, display, source)
          SELECT id, 'tag-' || id, 'Tag-' || id, 'frontmatter'
          FROM UNNEST(${raw.array(extraIds, "TEXT")}::text[]) AS id
        `;
        await raw`ANALYZE atom_tag`;

        const checkNoSeq = async (label: string, query: Promise<{ "QUERY PLAN": unknown }[]>) => {
          const [res] = await query;
          const text = JSON.stringify(res!["QUERY PLAN"]);
          expect(text, label).not.toContain("Seq Scan");
        };

        await checkNoSeq(
          "tagsOfAtom",
          raw`EXPLAIN (FORMAT JSON) SELECT tag_key, display, source FROM atom_tag WHERE atom_id = ${n1.id} ORDER BY tag_key COLLATE "C" ASC, source COLLATE "C" ASC`,
        );
        await checkNoSeq(
          "tagsOfAtoms",
          raw`EXPLAIN (FORMAT JSON) SELECT atom_id, tag_key, display, source FROM atom_tag WHERE atom_id = ANY(${raw.array([n1.id, n2.id], "TEXT")}) ORDER BY atom_id COLLATE "C" ASC, tag_key COLLATE "C" ASC, source COLLATE "C" ASC`,
        );
        await checkNoSeq(
          "tagAtomIdsPage",
          raw`EXPLAIN (FORMAT JSON) SELECT atom_id, display, source FROM atom_tag WHERE tag_key = 'heating' AND atom_id COLLATE "C" > '' ORDER BY atom_id COLLATE "C" ASC, source COLLATE "C" ASC LIMIT 100`,
        );
        await checkNoSeq(
          "tagKeyPage",
          raw`EXPLAIN (FORMAT JSON) SELECT tag_key, atom_id, display, source FROM atom_tag ORDER BY tag_key COLLATE "C" ASC, atom_id COLLATE "C" ASC, source COLLATE "C" ASC LIMIT 100`,
        );
        await checkNoSeq(
          "tagKeyPage prefix",
          raw`EXPLAIN (FORMAT JSON) SELECT tag_key, atom_id, display, source FROM atom_tag WHERE tag_key COLLATE "C" >= 'tag-pgt0001' AND tag_key COLLATE "C" < 'tag-pgt0001\u{10FFFF}' ORDER BY tag_key COLLATE "C" ASC, atom_id COLLATE "C" ASC, source COLLATE "C" ASC LIMIT 100`,
        );
        await checkNoSeq(
          "atomIdsByTypesPage",
          raw`EXPLAIN (FORMAT JSON) SELECT id FROM atom WHERE type = 'atom.file.markdown' AND id COLLATE "C" > '' ORDER BY id COLLATE "C" ASC LIMIT 100`,
        );
        await checkNoSeq(
          "backfillTagsPg",
          raw`EXPLAIN (FORMAT JSON) SELECT id, path, updated_at, octet_length(doc)::int AS doc_bytes FROM atom WHERE type = 'atom.file.markdown' AND (updated_at COLLATE "C", id COLLATE "C") > (''::text COLLATE "C", ''::text COLLATE "C") AND strpos(doc, '"tags"') > 0 ORDER BY updated_at COLLATE "C" ASC, id COLLATE "C" ASC LIMIT 200`,
        );

        // Verify keyset pagination helpers return expected rows.
        expect((await k.tagAtomIdsPage("heating", "", 10)).length).toBe(2);
        expect((await k.tagKeyPage({ prefix: "heat", afterKey: "", afterAtomId: "", limit: 10 })).length).toBe(2);
        expect((await k.markdownTypeNames()).includes("atom.file.markdown")).toBe(true);
        expect((await k.atomIdsByTypesPage(["atom.file.markdown"], "", 10)).length).toBeGreaterThanOrEqual(2);
      } finally {
        await raw.close().catch(() => {});
        await k.close().catch(() => {});
      }
    });
  }, 60_000);
});
