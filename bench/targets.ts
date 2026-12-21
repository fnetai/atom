// Measures the kernel against the targets of .justai/expert/how-is-atom-built.md, on a
// store in a file with about a million atoms.
//
//   bun bench/targets.ts               100 folders x 100 folders x 100 atoms, durability full
//   bun bench/targets.ts 20            20 x 100 x 100, for a quick look
//   bun bench/targets.ts 100 normal    the same million, with the store opened to be faster

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSnapshot, readSnapshot } from "../contract/snapshot";
import { asModel, Kernel } from "../src/kernel/kernel";

const TOP = Math.max(3, Number(Bun.argv[2] ?? 100)); // the move and the remove need three
const MID = 100;
const LEAVES = 100;

const folder = mkdtempSync(join(tmpdir(), "atom-bench-"));
const file = join(folder, "atom.sqlite");
// The durability the store is opened with: `bun bench/targets.ts 100 normal` for the faster one.
const durability = Bun.argv[3] === "normal" ? "normal" : "full";
const kernel = await Kernel.open(file, { durability });

const elapsed = (from: number) => (Bun.nanoseconds() - from) / 1e6;
const micro = (ms: number) => `${(ms * 1000).toFixed(1)} µs`;

function spread(times: number[]): string {
  const sorted = times.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
  const mean = sorted.reduce((sum, t) => sum + t, 0) / sorted.length;
  return `mean ${micro(mean)}, p99 ${micro(at(0.99))}, worst ${micro(sorted[sorted.length - 1]!)}`;
}

try {
  await loadSnapshot(asModel(kernel), await readSnapshot(Bun.fileURLToPath(new URL("../seed/system.yaml", import.meta.url))));

  // The tree: a root, TOP folders, MID folders in each, LEAVES atoms in each of those.
  let started = Bun.nanoseconds();
  const root = await kernel.create({ parent_id: null, doc: { name: "bench", type: "atom.folder" } });
  const tops: string[] = [];
  const mids: string[] = [];
  const leaves: string[] = [];
  for (let t = 0; t < TOP; t++) {
    await kernel.transaction(async tx => {
      const top = await tx.create({ parent_id: root.id, doc: { name: `top-${t}`, type: "atom.folder" } });
      tops.push(top.id);
      for (let m = 0; m < MID; m++) {
        const mid = await tx.create({ parent_id: top.id, doc: { name: `mid-${m}`, type: "atom.folder" } });
        mids.push(mid.id);
        for (let l = 0; l < LEAVES; l++) {
          const leaf = await tx.create({ parent_id: mid.id, doc: { name: `leaf-${l}`, type: "atom", text: "what an atom holds", n: l } });
          if (l === 0) leaves.push(leaf.id);
        }
      }
    });
  }
  const atoms = 1 + TOP + TOP * MID + TOP * MID * LEAVES;
  const built = elapsed(started);
  console.log(`${atoms.toLocaleString("en")} atoms created in ${(built / 1000).toFixed(1)} s (${Math.round(atoms / (built / 1000)).toLocaleString("en")} a second)`);

  // Who may see it: a user, a member of a group that holds a role on the root.
  const at = async (urn: string) => (await kernel.byUrn(urn))!.id;
  const user = await kernel.create({ parent_id: await at("users"), doc: { name: "reader@example.com", type: "atom.user" } });
  const group = await kernel.create({ parent_id: await at("groups"), doc: { name: "readers", type: "atom.group" } });
  const members = await kernel.create({ parent_id: group.id, doc: { name: "members", type: "atom.group.member.folder" } });
  await kernel.create({ parent_id: members.id, doc: { name: user.id, type: "atom.group.member" } });
  const role =
    (await kernel.byUrn("role/reader")) ??
    (await (async () => {
      const created = await kernel.create({ parent_id: await at("roles"), doc: { name: "reader", type: "atom.role" } });
      for (const permission of ["atom.get", "atom.list"]) {
        await kernel.create({ parent_id: created.id, doc: { name: await at(`permission/${permission}`), type: "atom.role.permission" } });
      }
      return created;
    })());
  const list = await kernel.create({ parent_id: await at("rbac"), doc: { name: root.id, type: "atom.rbac" } });
  await kernel.create({ parent_id: list.id, doc: { name: group.id, type: "atom.rbac.group", role_id: role.id } });

  const pick = <T>(from: T[]) => from[Math.floor(Math.random() * from.length)]!;
  const timed = async (times: number, work: () => Promise<unknown>): Promise<number[]> => {
    const result: number[] = [];
    for (let i = 0; i < times; i++) {
      const from = Bun.nanoseconds();
      await work();
      result.push(elapsed(from));
    }
    return result;
  };

  console.log("");
  console.log(`read an atom by id                          target < 1 ms     ${spread(await timed(100_000, () => kernel.get(pick(leaves))))}`);
  console.log(`may the user read it (4 levels down)        -                 ${spread(await timed(100_000, () => kernel.can(user.id, "atom.get", pick(leaves))))}`);
  console.log(`list 100 children                           -                 ${spread(await timed(5_000, () => kernel.children(pick(mids))))}`);
  console.log(`list 100 children with the permission check target < 5 ms     ${spread(await timed(5_000, () => kernel.childrenAs(user.id, "atom.list", pick(mids))))}`);
  console.log(`create an atom                              -                 ${spread(await timed(10_000, () => kernel.create({ parent_id: pick(mids), doc: { name: Bun.randomUUIDv7(), type: "atom" } })))}`);

  started = Bun.nanoseconds();
  let moved = 0;
  for (let after: string | undefined; ; ) {
    const page = await kernel.subtree(tops[0]!, { after, limit: 1000 });
    moved += page.atoms.length;
    if (page.next === null) break;
    after = page.next;
  }
  const counted = elapsed(started);
  started = Bun.nanoseconds();
  await kernel.move(tops[0]!, tops[1]!);
  console.log(`move a subtree of ${moved.toLocaleString("en")} atoms              target < 100 ms   ${elapsed(started).toFixed(1)} ms   (reading that subtree, 1,000 at a time: ${counted.toFixed(1)} ms)`);

  started = Bun.nanoseconds();
  const removed = await kernel.remove(tops[2]!);
  console.log(`remove a subtree of ${removed.toLocaleString("en")} atoms            -                 ${elapsed(started).toFixed(1)} ms`);

  await kernel.close();
  console.log("");
  console.log(`the store: ${(statSync(file).size / 1024 / 1024).toFixed(0)} MB    memory of the process: ${(process.memoryUsage.rss() / 1024 / 1024).toFixed(0)} MB    Bun ${Bun.version}, ${process.platform} ${process.arch}, durability ${durability}`);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
