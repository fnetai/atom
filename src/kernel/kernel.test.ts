// The contract, asked of the kernel. Each chapter gets a store of its own.

import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "bun:test";
import { contract } from "../../contract";
import { asModel, Kernel } from "./kernel";

// on a new store, in memory
contract({ name: "kernel", oracle: false, open: async () => asModel(Kernel.open()) });

// ST7: on a store of every format that was on main, brought to the format of today
const folder = mkdtempSync(join(tmpdir(), "atom-formats-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
let copies = 0;

for (const format of [1, 2, 3, 4, 5, 6, 7]) {
  const fixture = Bun.fileURLToPath(new URL(`./fixtures/format-${format}.sqlite`, import.meta.url));
  contract({
    name: `kernel, on a store of format ${format}`,
    oracle: false,
    open: async () => {
      const file = join(folder, `format-${format}-${++copies}.sqlite`);
      copyFileSync(fixture, file);
      return asModel(Kernel.open(file, { durability: "normal" }));
    },
  });
}
