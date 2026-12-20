// The contract, asked of the kernel. Each chapter gets a store of its own.
// RT1, RT2, ST7: `ATOM_TEST_TIER=fast` asks only a new store; `ATOM_TEST_FORMATS=<n>` overrides the
// tier to ask only those format fixtures (refusing any format with no fixture); full/default asks all.

import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { contract } from "../../contract";
import { asModel, Kernel } from "./kernel";

const FIXTURES_DIR = Bun.fileURLToPath(new URL("./fixtures", import.meta.url));

function availableFormats(): number[] {
  const out: number[] = [];
  for (const name of readdirSync(FIXTURES_DIR)) {
    const match = /^format-(\d+)\.sqlite$/.exec(name);
    if (match) out.push(Number(match[1]));
  }
  return out.sort((a, b) => a - b);
}

export function selectKernelRuns(
  env: Record<string, string | undefined>,
  available: readonly number[],
): { fresh: boolean; formats: number[] } {
  const rawFormats = env.ATOM_TEST_FORMATS?.trim();
  if (rawFormats !== undefined && rawFormats !== "") {
    const known = new Set(available);
    const chosen: number[] = [];
    for (const part of rawFormats.split(",")) {
      const token = part.trim();
      if (!/^\d+$/.test(token)) {
        throw new Error(`RT2: ATOM_TEST_FORMATS contains invalid format '${part}'`);
      }
      const num = Number(token);
      if (!known.has(num)) {
        throw new Error(`RT2: ATOM_TEST_FORMATS requested format ${num}, which has no fixture in src/kernel/fixtures`);
      }
      if (!chosen.includes(num)) chosen.push(num);
    }
    return { fresh: false, formats: chosen };
  }

  const tier = env.ATOM_TEST_TIER?.trim() ?? "";
  if (tier === "fast") return { fresh: true, formats: [] };
  if (tier === "" || tier === "full") return { fresh: true, formats: [...available] };
  throw new Error(`RT1: invalid ATOM_TEST_TIER '${tier}' (expected 'fast' or 'full')`);
}

const ALL_FORMATS = availableFormats();
const selected = selectKernelRuns(process.env, ALL_FORMATS);

if (selected.fresh) {
  // on a new store, in memory
  contract({ name: "kernel", oracle: false, ephemeral: true, open: async () => asModel(await Kernel.open()) });

  describe("RT1, RT2: kernel test tier selection", () => {
    test("full/default asks fresh store and every format fixture", () => {
      expect(selectKernelRuns({}, [1, 2, 3])).toEqual({ fresh: true, formats: [1, 2, 3] });
      expect(selectKernelRuns({ ATOM_TEST_TIER: "full" }, [1, 2, 3])).toEqual({ fresh: true, formats: [1, 2, 3] });
    });

    test("fast tier asks only the fresh store", () => {
      expect(selectKernelRuns({ ATOM_TEST_TIER: "fast" }, [1, 2, 3])).toEqual({ fresh: true, formats: [] });
    });

    test("ATOM_TEST_FORMATS overrides tier and asks only those format fixtures", () => {
      expect(selectKernelRuns({ ATOM_TEST_TIER: "fast", ATOM_TEST_FORMATS: "2" }, [1, 2, 3])).toEqual({ fresh: false, formats: [2] });
      expect(selectKernelRuns({ ATOM_TEST_FORMATS: "1, 3, 1" }, [1, 2, 3])).toEqual({ fresh: false, formats: [1, 3] });
    });

    test("ATOM_TEST_FORMATS refuses unknown formats and invalid values", () => {
      expect(() => selectKernelRuns({ ATOM_TEST_FORMATS: "99" }, [1, 2, 3])).toThrow(/no fixture/);
      expect(() => selectKernelRuns({ ATOM_TEST_FORMATS: "abc" }, [1, 2, 3])).toThrow(/invalid format/);
      expect(() => selectKernelRuns({ ATOM_TEST_TIER: "other" }, [1, 2, 3])).toThrow(/invalid ATOM_TEST_TIER/);
    });
  });
}

// ST7: on a store of every selected format that was on main, brought to the format of today
if (selected.formats.length > 0) {
  const folder = mkdtempSync(join(tmpdir(), "atom-formats-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  let copies = 0;

  for (const format of selected.formats) {
    const fixture = Bun.fileURLToPath(new URL(`./fixtures/format-${format}.sqlite`, import.meta.url));
    contract({
      name: `kernel, on a store of format ${format}`,
      oracle: false,
      ephemeral: true,
      open: async () => {
        const file = join(folder, `format-${format}-${++copies}.sqlite`);
        copyFileSync(fixture, file);
        return asModel(await Kernel.open(file, { durability: "normal" }));
      },
    });
  }
}
