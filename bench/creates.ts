// Measures what one create costs inside a large transaction, on a store in a file without the
// seed: 150,000 atoms in transactions of 10,000, durability normal. Used to tell whether a format
// of the store changes what a write costs (how-is-the-kernel-made.md, "How fast").
//
//   bun bench/creates.ts

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel } from "../src/kernel/kernel";

const folder = mkdtempSync(join(tmpdir(), "atom-creates-"));
const kernel = await Kernel.open(join(folder, "atom.sqlite"), { durability: "normal" });
try {
  const top = await kernel.create({ parent_id: null, doc: { name: "bench", type: "atom.folder" } });
  const started = Bun.nanoseconds();
  for (let t = 0; t < 15; t++) {
    await kernel.transaction(async tx => {
      const mid = await tx.create({ parent_id: top.id, doc: { name: `m-${t}`, type: "atom.folder" } });
      for (let l = 0; l < 10_000; l++) await tx.create({ parent_id: mid.id, doc: { name: `leaf-${l}`, type: "atom", text: "what an atom holds", n: l } });
    });
  }
  const ms = (Bun.nanoseconds() - started) / 1e6;
  console.log(`150,000 creates in ${(ms / 1000).toFixed(2)} s, ${((ms * 1000) / 150_000).toFixed(1)} µs each    Bun ${Bun.version}, ${process.platform} ${process.arch}`);
} finally {
  await kernel.close();
  rmSync(folder, { recursive: true, force: true });
}
