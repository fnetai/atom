// A second Atom on the same store, as a process of its own: the tests of the store start
// it to have something happen at the same moment. It prints one line of JSON.
//
// What goes on for a while begins at the time in ATOM_CONTEND_AT (milliseconds since 1970),
// when that is set, so that several of these begin together however long each took to
// start; each says when it began and when it ended, and the test checks that they met.
// One that goes on for a while does at least ATOM_CONTEND_TURNS of what it does, when that is
// set, and says when it had them (`turned`) with a file in ATOM_CONTEND_MET; it goes on past
// its time until the ATOM_CONTEND_OF that began together have all had theirs, up to ten
// seconds more.
// One that writes again and again rests for ATOM_CONTEND_REST milliseconds after each
// write, when that is set: the store does not hand itself on in turns, and an Atom that
// never rests can keep the others out for as long as it goes on.
//
//   bun contend.ts <store> names <parent> <count> <up|down>  make n-0 .. n-<count-1> under the parent, from one end or the other
//   bun contend.ts <store> shuttle <atom> <a> <b> <ms>       move the atom between two parents for a while
//   bun contend.ts <store> fill <parent> <ms> [flag]         make atoms under the parent, some of them deep, for a while or
//                                                            until the store is newer than this Atom; touch the flag after the first
//   bun contend.ts <store> hold <flag> <release>             hold the store in a transaction; touch the flag when it is held,
//                                                            and let go when the release file is there
//   bun contend.ts <store> make <name> <flag>                touch the flag, then make one root atom, waiting for whoever holds the store
//   bun contend.ts <store> swap <grant> <roleA> <roleB> <held> <ms>
//                                                            keep the permission away from the user, two writes at a time
//   bun contend.ts <store> ask <user> <permission> <atom> <parent> <ms>
//                                                            ask whether the user may, as often as the time allows
//   bun contend.ts <store> census <top> <count> <ms>         read the subtree whole, as often as the time allows, and
//                                                            count how often it was not the <count> atoms it is
//   bun contend.ts <store> watch <atom> <flag>               read the atom until the store is newer than this Atom; count
//                                                            how often what it read was already of the newer format
//   bun contend.ts <store> scribble <parent> <ms>            write for a while, alone and in transactions, parts of which are
//                                                            undone; say how many of its changes held
//   bun contend.ts <store> follow <after> <ms>               read the record from a number on, as often as the time allows; count
//                                                            what it was given that was not the change after the one before
//   bun contend.ts <store> open                              open the store and close it
//   bun contend.ts <store> upgrade                           open the store with a plan one format ahead, whose step can be counted
//
// And two that are not Atoms of this format, but stand for one of a later format:
//
//   bun contend.ts <store> newer <format> <flag>             make a store of that format in write-ahead mode, leave its last
//                                                            writes in the log, touch the flag, and stay until killed
//   bun contend.ts <store> newer-held <format> <flag> <release>
//                                                            make a store of that format that keeps no log, and hold it for
//                                                            itself alone until the release file is there
//
// And one that is no Atom at all:
//
//   bun contend.ts <store> watch-copy <watching> <seen> <stop>
//                                                            look, again and again, for the folder in which a copy of the
//                                                            store is being written; write every mode it is seen with into
//                                                            <seen>, and go on until the stop file is there

import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AtomError } from "../../../contract/model";
import { Kernel, type WriteTx } from "../kernel";
import { PLAN, type Plan } from "../store";

/** One format ahead. Its step adds 100 to every revision, so that running it twice shows. */
export const AHEAD: Plan = {
  format: PLAN.format + 1,
  steps: { ...PLAN.steps, [PLAN.format + 1]: ["update atom set revision = revision + 100"] },
};

/** The longest anything here waits for a file that a test was to write. */
const PATIENCE = 20_000;

const [file, mode, ...rest] = Bun.argv.slice(2);

function awaited(path: string): void {
  for (const end = Date.now() + PATIENCE; !existsSync(path); Bun.sleepSync(2)) {
    if (Date.now() > end) throw new Error(`contend: nobody wrote ${path}`);
  }
}

/** What is not an Atom of this format. Answers false for the modes that are. */
function later(): boolean {
  if (mode === "newer") {
    const [format, flag] = rest;
    const db = new Database(file!);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA wal_autocheckpoint = 0");
    db.run("create table atom (id text primary key)");
    db.run("insert into atom values ('written-last')");
    db.run(`PRAGMA user_version = ${Number(format)}`);
    writeFileSync(flag!, "written");
    // Never closed: the test kills this process, as a loss of power would.
    for (;;) Bun.sleepSync(1000);
  }
  if (mode === "newer-held") {
    const [format, flag, release] = rest;
    const db = new Database(file!);
    db.run("create table atom (id text primary key)");
    db.run(`PRAGMA user_version = ${Number(format)}`);
    db.run("begin exclusive");
    writeFileSync(flag!, "held");
    awaited(release!);
    db.run("commit");
    db.close(true);
    console.log(JSON.stringify({ held: true }));
    return true;
  }
  if (mode === "watch-copy") {
    const [watching, seen, stop] = rest;
    const folder = dirname(file!);
    writeFileSync(watching!, "watching");
    let looks = 0;
    const modes = new Set<string>();
    for (const end = Date.now() + PATIENCE; !existsSync(stop!) && Date.now() < end; looks++) {
      for (const name of readdirSync(folder)) {
        if (!name.startsWith(`${basename(file!)}.format-`) || !name.endsWith(".part")) continue;
        try {
          const mode = (statSync(join(folder, name)).mode & 0o777).toString(8);
          if (modes.has(mode)) continue;
          // every mode it is ever seen with, not only the last
          modes.add(mode);
          writeFileSync(seen!, [...modes].sort().join(","));
        } catch {
          // gone again between the two looks
        }
      }
    }
    console.log(JSON.stringify({ looks }));
    return true;
  }
  return false;
}

async function atom(): Promise<void> {
  const met = Bun.env.ATOM_CONTEND_MET;
  const of = Number(Bun.env.ATOM_CONTEND_OF ?? 0);
  /** Waits for the moment the test named, and says when this began. */
  const begin = (): number => {
    const at = Number(Bun.env.ATOM_CONTEND_AT ?? 0);
    while (Date.now() < at) Bun.sleepSync(1);
    return Date.now();
  };
  /** For `open` and `upgrade`, meet by files instead of the clock so every opener starts together. */
  const meetAtFile = (): number => {
    if (met && of > 0) {
      writeFileSync(join(met, String(process.pid)), "ready");
      for (const end = Date.now() + PATIENCE; readdirSync(met).length < of; Bun.sleepSync(1)) {
        if (Date.now() > end) throw new Error(`contend: waited in vain for ${of} openers in ${met}`);
      }
      return Date.now();
    }
    return begin();
  };
  // For the two that only open the store, opening is what happens at the same moment.
  const opening = mode === "open" || mode === "upgrade" ? meetAtFile() : 0;
  const kernel = await Kernel.open(file!, { durability: "normal", plan: mode === "upgrade" ? AHEAD : undefined });
  const until = (ms: string) => Date.now() + Number(ms);
  // A machine that stalls one of these for the whole of its time (a busy runner, a slow disk at
  // its first write) would leave it without its turns. Each says, in ATOM_CONTEND_MET, when it
  // has had ATOM_CONTEND_TURNS of them, and all go on past their time until all ATOM_CONTEND_OF
  // have, for at most ten seconds more: the turns of one are had while the others still have
  // theirs, and a test fails for what happened, not for a pause.
  const turns = Number(Bun.env.ATOM_CONTEND_TURNS ?? 0);
  let turned: number | null = null;
  let timed = false;
  const going = (end: number, done: number): boolean => {
    timed = true;
    if (turns > 0 && done >= turns && turned === null) {
      turned = Date.now();
      if (met) writeFileSync(join(met, String(process.pid)), "");
    }
    if (Date.now() < end) return true;
    if (turns === 0 || Date.now() >= end + 10_000) return false;
    return met ? readdirSync(met).length < of : done < turns;
  };
  const pause = (): void => {
    const ms = Number(Bun.env.ATOM_CONTEND_REST ?? 0);
    if (ms > 0) Bun.sleepSync(ms);
  };
  const tolerated = async (work: () => Promise<unknown>, ...codes: string[]): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (error) {
      if (error instanceof AtomError && codes.includes(error.code)) return false;
      throw error;
    }
  };

  let result: Record<string, unknown>;
  switch (mode) {
    case "names": {
      const [parent, count, order] = rest;
      const made: number[] = [];
      const began = begin();
      for (let n = 0; n < Number(count); n++) {
        const i = order === "down" ? Number(count) - 1 - n : n;
        if (await tolerated(() => kernel.create({ parent_id: parent!, doc: { name: `n-${i}`, type: "atom" } }), "atom.name_taken")) made.push(i);
      }
      result = { made, began, ended: Date.now() };
      break;
    }
    case "shuttle": {
      const [id, a, b, ms] = rest;
      let moves = 0;
      const began = begin();
      for (const end = until(ms!); going(end, moves); moves++) {
        await kernel.move(id!, moves % 2 === 0 ? b! : a!);
        pause();
      }
      result = { moves, began, ended: Date.now() };
      break;
    }
    case "fill": {
      const [parent, ms, flag] = rest;
      let made = 0;
      let stopped: string | null = null;
      const began = begin();
      try {
        for (const end = until(ms!); going(end, made); ) {
          const top = await kernel.create({ parent_id: parent!, doc: { name: Bun.randomUUIDv7(), type: "atom.folder" } });
          const mid = await kernel.create({ parent_id: top.id, doc: { name: "mid", type: "atom.folder" } });
          await kernel.create({ parent_id: mid.id, doc: { name: "leaf", type: "atom" } });
          made += 3;
          if (flag && made === 3) writeFileSync(flag, "writing");
          pause();
        }
      } catch (error) {
        // ST12: an Atom that writes when the store becomes newer than it is told so, and stops.
        if (!(error instanceof AtomError) || error.code !== "store.too_new") throw error;
        stopped = error.code;
      }
      result = { made, stopped, began, ended: Date.now() };
      break;
    }
    case "census": {
      const [top, count, ms] = rest;
      let read = 0;
      let torn = 0;
      const began = begin();
      for (const end = until(ms!); going(end, read); read++) {
        if ((await kernel.subtree(top!, { limit: 1000 })).atoms.length !== Number(count)) torn++;
      }
      result = { read, torn, began, ended: Date.now() };
      break;
    }
    case "watch": {
      const [id, flag] = rest;
      let read = 0;
      let ahead = 0;
      let stopped: string | null = null;
      try {
        for (const end = Date.now() + PATIENCE; Date.now() < end; read++) {
          // The step of the plan that is a format ahead adds 100 to every revision.
          if ((await kernel.get(id!))!.revision > 100) ahead++;
          if (read === 0) writeFileSync(flag!, "reading");
        }
      } catch (error) {
        if (!(error instanceof AtomError) || error.code !== "store.too_new") throw error;
        stopped = error.code;
      }
      result = { read, ahead, stopped };
      break;
    }
    case "hold": {
      const [flag, release] = rest;
      await kernel.transaction(async tx => {
        await tx.create({ parent_id: null, doc: { name: Bun.randomUUIDv7(), type: "atom" } });
        writeFileSync(flag!, "held");
        awaited(release!);
      });
      result = { held: true };
      break;
    }
    case "make": {
      const [name, flag] = rest;
      const began = Date.now();
      writeFileSync(flag!, "about to write");
      await kernel.create({ parent_id: null, doc: { name: name!, type: "atom" } });
      result = { began, ended: Date.now() };
      break;
    }
    case "swap": {
      // The user's grant names role A or role B. The permission is held by the role the
      // grant does not name. Each transaction moves both, so in every state of the store
      // the user's role is without the permission.
      const [grant, roleA, roleB, held, ms] = rest;
      let swaps = 0;
      const began = begin();
      for (const end = until(ms!); going(end, swaps); swaps++) {
        await kernel.transaction(async tx => {
          const toB = swaps % 2 === 0;
          const doc = (await tx.get(grant!))!.doc;
          await tx.update(grant!, { doc: { ...doc, role_id: toB ? roleB! : roleA! } });
          await tx.move(held!, toB ? roleA! : roleB!);
        });
        pause();
      }
      result = { swaps, began, ended: Date.now() };
      break;
    }
    case "ask": {
      const [user, permission, id, parent, ms] = rest;
      let asked = 0;
      let yes = 0;
      let listed = 0;
      const began = begin();
      for (const end = until(ms!); going(end, asked); asked++) {
        if (await kernel.can(user!, permission!, id!)) yes++;
        if ((await kernel.childrenAs(user!, permission!, parent!)).atoms.length > 0) listed++;
      }
      result = { asked, yes, listed, began, ended: Date.now() };
      break;
    }
    case "scribble": {
      const [parent, ms] = rest;
      class Undone extends Error {}
      const undone = async (w: WriteTx, work: (tx: WriteTx) => Promise<unknown>): Promise<void> => {
        try {
          await w.transaction(async tx => {
            await work(tx);
            throw new Undone();
          });
        } catch (error) {
          if (!(error instanceof Undone)) throw error;
        }
      };
      const one = (w: WriteTx) => w.create({ parent_id: parent!, doc: { name: Bun.randomUUIDv7(), type: "atom" } });
      let held = 0;
      const began = begin();
      for (const end = until(ms!); going(end, held); ) {
        // One that holds; one in a transaction that is undone; and two in a transaction a part of which is undone.
        await one(kernel);
        await undone(kernel, tx => one(tx));
        await kernel.transaction(async tx => {
          const made = await one(tx);
          await undone(tx, inner => inner.update(made.id, { config: { undone: true } }));
          await tx.update(made.id, { config: { held: true } });
        });
        held += 3;
        pause();
      }
      result = { held, began, ended: Date.now() };
      break;
    }
    case "follow": {
      const [from, ms] = rest;
      let after = Number(from);
      let read = 0;
      let astray = 0;
      const began = begin();
      for (const end = until(ms!); going(end, read); ) {
        const page = await kernel.changes(after, 1000);
        // C5, C7: each is the one after the one before; nothing is missed; and the newest is of the same state of the
        // store as the changes: where fewer than were asked for are given, the last of them is the newest, and none is past it.
        const given = page.changes.at(-1)?.number ?? after;
        if (page.missed || given > page.last || (page.changes.length < 1000 && given !== page.last)) astray++;
        for (const change of page.changes) {
          if (change.number !== after + 1) astray++;
          after = change.number;
          read++;
        }
      }
      result = { read, astray, after, began, ended: Date.now() };
      break;
    }
    case "open":
    case "upgrade":
      result = { opened: true, copy: kernel.copy, began: opening, ended: Date.now() };
      break;
    default:
      throw new Error(`contend: no such mode: ${mode}`);
  }

  await kernel.close();
  console.log(JSON.stringify(turns > 0 && timed ? { ...result, turned } : result));
}

if (!later()) await atom();
