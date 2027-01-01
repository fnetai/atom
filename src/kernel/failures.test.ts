// Every failure has a name, those of the store included.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { isTransientStoreError, nameOf } from "./failures";
import { Kernel } from "./kernel";

/** What the store itself throws for `sql`, on a store the kernel made. */
function thrownBy(run: (db: Database) => void): unknown {
  const db = new Database(":memory:");
  db.run(`create table atom (id text primary key, parent_id text, path text not null, name text not null, urn text) strict`);
  db.run(`create unique index atom_ix_sibling on atom (coalesce(parent_id, ''), name)`);
  db.run(`create unique index atom_ix_urn_one on atom (urn) where urn is not null`);
  db.run(`insert into atom values ('a', null, 'a', 'same', 'the-urn')`);
  try {
    run(db);
  } catch (error) {
    return error;
  } finally {
    db.close(true);
  }
  throw new Error("the store did not refuse it");
}

describe("kernel: failures", () => {
  test("what the indexes behind the rules refuse carries the name of the rule, and what the store said as its cause", () => {
    const sibling = thrownBy(db => db.run(`insert into atom values ('b', null, 'b', 'same', null)`));
    const named = nameOf(sibling) as AtomError;
    expect(named).toBeInstanceOf(AtomError);
    expect(named.code).toBe("atom.name_taken");
    expect(named.cause).toBe(sibling);

    const urn = nameOf(thrownBy(db => db.run(`insert into atom values ('b', null, 'b', 'other', 'the-urn')`))) as AtomError;
    expect(urn.code).toBe("atom.urn_taken");
  });

  test("anything else the store refuses is store.failed, with what it said", () => {
    const syntax = thrownBy(db => db.run("this is not SQL"));
    const named = nameOf(syntax, "a.sqlite") as AtomError;
    expect(named.code).toBe("store.failed");
    expect(named.message).toContain("a.sqlite");
    expect(named.message).toContain("syntax error");
    expect(named.cause).toBe(syntax);

    const id = nameOf(thrownBy(db => db.run(`insert into atom values ('a', null, 'x', 'x', null)`))) as AtomError;
    expect(id.code).toBe("store.failed");
  });

  test("a failure that has a name keeps it, and what is not of the store is not renamed", async () => {
    const already = new AtomError("atom.cycle", "x under x");
    expect(nameOf(already)).toBe(already);
    const bug = new TypeError("a mistake in the code");
    expect(nameOf(bug)).toBe(bug);

    // What a caller throws from its own work inside a transaction is the caller's: it
    // leaves as it came, also when it looks like an error of the system.
    const kernel = await Kernel.open();
    for (const mine of [
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" }),
      Object.assign(new Error("no such file"), { code: "ENOENT", syscall: "open", path: "/somewhere/else" }),
      Object.assign(new Error("mine"), { code: "EMINE" }),
      // an error of a store of the caller's own, which is not this one
      thrownBy(db => db.run("this is not SQL")),
      thrownBy(db => db.run("insert into atom values ('a', 'p', 'x', 'x', null), ('b', 'p', 'x', 'x', null)")),
      "not even an error",
      // and what throws when it is asked what it is
      new Proxy(
        {},
        {
          get() {
            throw new Error("not to be read");
          },
        },
      ),
      Object.defineProperty(new Error("mine"), "code", {
        get() {
          throw new Error("not to be read");
        },
      }),
      Object.defineProperty(Object.assign(new Error("mine"), { code: "SQLITE_ERROR" }), "message", {
        get() {
          throw new Error("not to be read");
        },
      }),
    ]) {
      let caught: unknown;
      try {
        await kernel.transaction(async tx => {
          await tx.create({ parent_id: null, doc: { name: "undone", type: "atom" } });
          throw mine;
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(mine);
    }
    // and outside a transaction too, what does not carry a code of the store is not given a name
    for (const code of ["ECONNREFUSED", "ENOENT", "EMINE", "ERR_INVALID_ARG_TYPE"]) {
      const other = Object.assign(new Error("not of the store"), { code, syscall: "open" });
      expect(nameOf(other)).toBe(other);
    }
    // while what an operation of the kernel fails with, inside the same work, has its name
    await expect(kernel.transaction(async tx => tx.update("nothing-here", { config: null }))).rejects.toThrow("atom.not_found");
    expect(await kernel.child(null, "undone")).toBeNull();
    await kernel.close();
  });

  test("a file that is not a store, and a folder that is not there, are store.failed", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-failures-"));
    const text = join(folder, "not-a-store.sqlite");
    writeFileSync(text, "this is a text file, not a store\n".repeat(200));
    for (const file of [text, join(folder, "no", "such", "folder", "atom.sqlite")]) {
      let caught: unknown;
      try {
        await Kernel.open(file);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AtomError);
      expect((caught as AtomError).code).toBe("store.failed");
      expect((caught as AtomError).cause).toBeDefined();
    }
    rmSync(folder, { recursive: true, force: true });
  });

  test("isTransientStoreError detects PG SQLSTATEs in errno, ERR_POSTGRES_*, SQLITE_FULL/IOERR, causes, and rejects logic errors", () => {
    // True cases (direct and via cause, matching Bun.SQL shapes)
    expect(isTransientStoreError(new AtomError("store.busy"))).toBe(true);
    expect(isTransientStoreError(Object.assign(new Error("restart"), { code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P01" }))).toBe(true);
    expect(isTransientStoreError(Object.assign(new Error("conn lost"), { code: "ERR_POSTGRES_SERVER_ERROR", errno: "08006" }))).toBe(true);
    expect(isTransientStoreError(Object.assign(new Error("too many"), { code: "ERR_POSTGRES_SERVER_ERROR", errno: "53300" }))).toBe(true);
    expect(isTransientStoreError(Object.assign(new Error("closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" }))).toBe(true);
    expect(isTransientStoreError(Object.assign(new Error("timeout"), { code: "ERR_POSTGRES_CONNECTION_TIMEOUT" }))).toBe(true);
    expect(isTransientStoreError(Object.assign(new Error("full"), { code: "SQLITE_FULL" }))).toBe(true);
    expect(isTransientStoreError(Object.assign(new Error("io"), { code: "SQLITE_IOERR_WRITE" }))).toBe(true);
    expect(isTransientStoreError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    // Wrapped inside AtomError("store.failed") cause (as nameOf does!)
    const rawPg = Object.assign(new Error("terminating connection"), { code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P01" });
    expect(isTransientStoreError(nameOf(rawPg))).toBe(true);
    // Cyclic cause chain and hostile getter never throw.
    const cyc: Record<string, unknown> = { message: "nope" };
    cyc.cause = cyc;
    expect(isTransientStoreError(cyc)).toBe(false);
    expect(
      isTransientStoreError(
        new Proxy(
          {},
          {
            get() {
              throw new Error("boom");
            },
          },
        ),
      ),
    ).toBe(false);
    // False cases (data/logic errors)
    expect(isTransientStoreError(Object.assign(new Error("bad syntax"), { code: "ERR_POSTGRES_SERVER_ERROR", errno: "22P02" }))).toBe(false);
    expect(isTransientStoreError(new TypeError("bug in code"))).toBe(false);
    expect(isTransientStoreError(new AtomError("store.failed", "corrupt"))).toBe(false);
  });
});
