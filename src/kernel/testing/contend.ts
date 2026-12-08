// A second Atom on the same store, as a process of its own: the tests of ST9, ST11 and
// ST1 start it to have something happen at the same moment. It prints one line of JSON.
//
//   bun contend.ts <store> names <parent> <count> <at> <up|down>
//                                                            make n-0 .. n-<count-1> under the parent, from one end or
//                                                            the other, beginning at the time <at>
//   bun contend.ts <store> shuttle <atom> <a> <b> <ms>       move the atom between two parents for a while
//   bun contend.ts <store> fill <parent> <ms>                make atoms under the parent, some of them deep, for a while
//   bun contend.ts <store> hold <ms> <flag>                  hold the store in a transaction; touch the flag when it is held
//   bun contend.ts <store> swap <grant> <roleA> <roleB> <held> <ms>
//                                                            keep the permission away from the user, two writes at a time
//   bun contend.ts <store> ask <user> <permission> <atom> <parent> <ms>
//                                                            ask whether the user may, as often as the time allows
//   bun contend.ts <store> pair <a> <b> <inside> <outside> <ms>
//                                                            move two atoms into a subtree and out of it, both at once
//   bun contend.ts <store> census <top> <a> <b> <ms>         read the subtree whole, as often as the time allows, and
//                                                            count how often it held one of the two and not the other
//   bun contend.ts <store> open                              open the store and close it
//   bun contend.ts <store> upgrade                           open the store with a plan one format ahead, whose step can be counted

import { writeFileSync } from "node:fs";
import { AtomError } from "../../../contract/model";
import { Kernel } from "../kernel";
import { PLAN, type Plan } from "../store";

/** One format ahead. Its step adds 100 to every revision, so that running it twice shows. */
export const AHEAD: Plan = {
  format: PLAN.format + 1,
  steps: { ...PLAN.steps, [PLAN.format + 1]: ["update atom set revision = revision + 100"] },
};

const [file, mode, ...rest] = Bun.argv.slice(2);
const kernel = Kernel.open(file!, { durability: "normal", plan: mode === "upgrade" ? AHEAD : undefined });
const until = (ms: string) => Date.now() + Number(ms);
const tolerated = (work: () => void, ...codes: string[]): boolean => {
  try {
    work();
    return true;
  } catch (error) {
    if (error instanceof AtomError && codes.includes(error.code)) return false;
    throw error;
  }
};

let result: unknown;
switch (mode) {
  case "names": {
    const [parent, count, at, order] = rest;
    const made: number[] = [];
    // Both Atoms begin at one moment, however long each took to start.
    while (Date.now() < Number(at)) Bun.sleepSync(1);
    const began = Date.now();
    for (let n = 0; n < Number(count); n++) {
      const i = order === "down" ? Number(count) - 1 - n : n;
      if (tolerated(() => kernel.create({ parent_id: parent!, doc: { name: `n-${i}`, type: "atom" } }), "atom.name_taken")) made.push(i);
    }
    result = { made, began, ended: Date.now() };
    break;
  }
  case "shuttle": {
    const [atom, a, b, ms] = rest;
    let moves = 0;
    for (const end = until(ms!); Date.now() < end; moves++) kernel.move(atom!, moves % 2 === 0 ? b! : a!);
    result = { moves };
    break;
  }
  case "fill": {
    const [parent, ms] = rest;
    let made = 0;
    let stopped: string | null = null;
    try {
      for (const end = until(ms!); Date.now() < end; ) {
        const top = kernel.create({ parent_id: parent!, doc: { name: Bun.randomUUIDv7(), type: "atom.folder" } });
        const mid = kernel.create({ parent_id: top.id, doc: { name: "mid", type: "atom.folder" } });
        kernel.create({ parent_id: mid.id, doc: { name: "leaf", type: "atom" } });
        made += 3;
      }
    } catch (error) {
      // ST12: an Atom that writes when the store becomes newer than it is told so, and stops.
      if (!(error instanceof AtomError) || error.code !== "store.too_new") throw error;
      stopped = error.code;
    }
    result = { made, stopped };
    break;
  }
  case "pair": {
    const [a, b, inside, outside, ms] = rest;
    let swaps = 0;
    for (const end = until(ms!); Date.now() < end; swaps++) {
      const to = swaps % 2 === 0 ? inside! : outside!;
      kernel.transaction(() => {
        kernel.move(a!, to);
        kernel.move(b!, to);
      });
    }
    result = { swaps };
    break;
  }
  case "census": {
    const [top, a, b, ms] = rest;
    let read = 0;
    let torn = 0;
    for (const end = until(ms!); Date.now() < end; read++) {
      const ids = new Set(kernel.subtree(top!, { limit: 1000 }).atoms.map(atom => atom.id));
      if (ids.has(a!) !== ids.has(b!)) torn++;
    }
    result = { read, torn };
    break;
  }
  case "hold": {
    const [ms, flag] = rest;
    kernel.transaction(() => {
      kernel.create({ parent_id: null, doc: { name: Bun.randomUUIDv7(), type: "atom" } });
      writeFileSync(flag!, "held");
      Bun.sleepSync(Number(ms));
    });
    result = { held: Number(ms) };
    break;
  }
  case "swap": {
    // The user's grant names role A or role B. The permission is held by the role the
    // grant does not name. Each transaction moves both, so in every state of the store
    // the user's role is without the permission.
    const [grant, roleA, roleB, held, ms] = rest;
    let swaps = 0;
    for (const end = until(ms!); Date.now() < end; swaps++) {
      kernel.transaction(() => {
        const toB = swaps % 2 === 0;
        const doc = kernel.get(grant!)!.doc;
        kernel.update(grant!, { doc: { ...doc, role_id: toB ? roleB! : roleA! } });
        kernel.move(held!, toB ? roleA! : roleB!);
      });
    }
    result = { swaps };
    break;
  }
  case "ask": {
    const [user, permission, atom, parent, ms] = rest;
    let asked = 0;
    let yes = 0;
    let listed = 0;
    for (const end = until(ms!); Date.now() < end; asked++) {
      if (kernel.can(user!, permission!, atom!)) yes++;
      if (kernel.childrenAs(user!, permission!, parent!).atoms.length > 0) listed++;
    }
    result = { asked, yes, listed };
    break;
  }
  case "open":
  case "upgrade":
    result = { opened: true, copy: kernel.copy };
    break;
  default:
    throw new Error(`contend: no such mode: ${mode}`);
}

kernel.close();
console.log(JSON.stringify(result));
