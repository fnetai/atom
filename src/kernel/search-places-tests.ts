// Shared search-places test suite run on both SQLite (`src/kernel/find.test.ts`) and PostgreSQL
// (`src/kernel/postgres.test.ts`). Tests the place-bounded search invariants (SR11, SR12, SR13, CL4).

import { expect } from "bun:test";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import type { Atom, SearchIn } from "../../contract/model";
import {
  asModel,
  LIST_LOOK_AT_MOST,
  type FindPlace,
  type Kernel,
} from "./kernel";
import {
  drawSearchBudget,
  FIND_READS,
  MATCHES_MOST,
  nearPiecesOf,
  nearWordIn,
  PLACES_MOST,
  ROOTS_MATCHES_MOST,
  withSearchBounds,
  withSearchWorkCounter,
} from "./search-rank";
import { strip } from "./fold";

const seedFile = Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url));

async function seedKernel(k: Kernel): Promise<void> {
  const seed = await readSnapshot(seedFile);
  await loadSnapshot(asModel(k), seed);
}

async function grantViewer(k: Kernel, atom: Atom, user: Atom): Promise<void> {
  const roles = (await k.byUrn("roles"))!;
  let role = await k.child(roles.id, "search-places-reader");
  if (!role) {
    role = await k.create({ parent_id: roles.id, doc: { name: "search-places-reader", type: "atom.role" } });
    await k.create({ parent_id: role.id, doc: { name: (await k.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
  }
  const rbac = (await k.byUrn("rbac"))!;
  const list = (await k.child(rbac.id, atom.id)) ?? (await k.create({ parent_id: rbac.id, doc: { name: atom.id, type: "atom.rbac" } }));
  await k.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: role.id } });
}

async function makeClosed(k: Kernel, atom: Atom): Promise<void> {
  const rbac = (await k.byUrn("rbac"))!;
  await k.create({ parent_id: rbac.id, doc: { name: atom.id, type: "atom.rbac" } });
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Registers the shared search-places tests against any kernel factory (`open` returns a fresh
 * unseeded kernel; `close` closes and removes its storage).
 */
export function registerSearchPlacesTests(opts: {
  name: string;
  testFn: (title: string, fn: () => Promise<void>, timeout?: number) => void;
  open: (openOpts?: { unindexed?: string[] }) => Promise<{ kernel: Kernel; close: () => Promise<void> }>;
}): void {
  const { name, testFn, open } = opts;

  testFn(`${name}: SR11 constants hold their documented values`, async () => {
    expect(PLACES_MOST).toBe(20_000);
    expect(MATCHES_MOST).toBe(50_000);
    expect(ROOTS_MATCHES_MOST).toBe(10_000);
    expect(FIND_READS).toBe(1_000);
    expect(LIST_LOOK_AT_MOST).toBe(2_000);
  });

  testFn(`${name}: a search's answer and work depend only on what lies in the asker's places`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@places.test", type: "atom.user" } });
      const aliceDir = await kernel.create({ parent_id: null, doc: { name: "AlicePlaces", type: "atom.folder" } });
      await grantViewer(kernel, aliceDir, alice);
      const otherDir = await kernel.create({ parent_id: null, doc: { name: "OtherPlaces", type: "atom.folder" } });
      await makeClosed(kernel, otherDir);

      // Over FIND_READS (1,000) atoms in Alice's folder so the places road runs directly.
      const rbac = (await kernel.byUrn("rbac"))!;
      await kernel.transaction(async tx => {
        for (let i = 0; i < 1005; i++) {
          await tx.create({ parent_id: aliceDir.id, doc: { name: `vis-${i}`, type: "atom.folder" } });
        }
        await tx.create({ parent_id: aliceDir.id, doc: { name: "plc own item", type: "atom.file.text", text: "plc unique" } });
        for (let i = 0; i < 1999; i++) {
          const h = await tx.create({ parent_id: aliceDir.id, doc: { name: `plc-pad-${i}`, type: "atom.file.text", text: "plc pad" } });
          await tx.create({ parent_id: rbac.id, doc: { name: h.id, type: "atom.rbac" } });
        }
      });

      const queries: Array<[string, SearchIn, FindPlace | undefined, number]> = [
        ["plc", "names", undefined, 20],
        ["plc", "text", undefined, 20],
        ["plc", "all", undefined, 20],
        ["plc", "all", { under: aliceDir.id }, 20],
        ["plc", "names", undefined, 1],
        ["plc", "all", undefined, 50],
      ];
      const snapshot = async () => {
        const answers: unknown[] = [];
        const works: Array<{ statements: number; rowsRead: number }> = [];
        for (const [q, within, place, limit] of queries) {
          const { result, work } = await withSearchWorkCounter(() =>
            kernel.findAs(alice.id, "atom.get", q, limit, undefined, aliceDir.id, within, place),
          );
          answers.push({ ids: result.atoms.map(a => a.id), more: result.more });
          works.push(work);
        }
        return { answers, works };
      };

      const before = await snapshot();

      // Another user writes 1 row outside Alice's places.
      await kernel.create({ parent_id: otherDir.id, doc: { name: "plc other 0", type: "atom.file.text", text: "plc other entry" } });
      const after1 = await snapshot();
      expect(after1.answers).toEqual(before.answers);
      expect(after1.works).toEqual(before.works);

      // Another user writes 6,000 more rows outside Alice's places.
      for (let batch = 0; batch < 6; batch++) {
        await kernel.transaction(async tx => {
          for (let i = 0; i < 1000; i++) {
            await tx.create({
              parent_id: otherDir.id,
              doc: { name: `plc other ${batch * 1000 + i + 1}`, type: "atom.file.text", text: "plc other bulk" },
            });
          }
        });
      }
      const after6k = await snapshot();
      expect(after6k.answers).toEqual(before.answers);
      expect(after6k.works).toEqual(before.works);
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: own hit stays found inside places road alongside other rows`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@many.test", type: "atom.user" } });
      const aliceDir = await kernel.create({ parent_id: null, doc: { name: "AliceMany", type: "atom.folder" } });
      await grantViewer(kernel, aliceDir, alice);
      const otherDir = await kernel.create({ parent_id: null, doc: { name: "OtherMany", type: "atom.folder" } });
      await makeClosed(kernel, otherDir);

      const own = await kernel.create({
        parent_id: aliceDir.id,
        doc: { name: "matchword-own", type: "atom.file.text", text: "matchword body" },
      });
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 5; i++) {
          await tx.create({ parent_id: aliceDir.id, doc: { name: `pad-${i}`, type: "atom" } });
        }
        for (let i = 0; i < 200; i++) {
          await tx.create({
            parent_id: otherDir.id,
            doc: { name: `matchword-${i}`, type: "atom.file.text", text: "matchword other body" },
          });
        }
      });

      await withSearchBounds({ placesMost: 2_000, matchesMost: 50 }, async () => {
        for (const within of ["names", "text", "all"] as const) {
          const res = await kernel.findAs(alice.id, "atom.get", "matchword", 20, undefined, aliceDir.id, within);
          expect(res.atoms.map(a => a.id)).toEqual([own.id]);
          expect(res.more).toBe(false);
        }
      });
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: index road and places road agree on seeded random store including a secret folder below a readable root`, async () => {
    const { kernel, close } = await open({ unindexed: ["secret-sub"] });
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@rand.test", type: "atom.user" } });
      const ownDir = await kernel.create({ parent_id: null, doc: { name: "AliceRand", type: "atom.folder" } });
      await grantViewer(kernel, ownDir, alice);
      const shared = await kernel.create({ parent_id: null, doc: { name: "SharedRand", type: "atom.folder" } });
      await grantViewer(kernel, shared, alice);
      const subOpen = await kernel.create({ parent_id: shared.id, doc: { name: "OpenSub", type: "atom.folder" } });
      const subClosed = await kernel.create({ parent_id: shared.id, doc: { name: "ClosedSub", type: "atom.folder" } });
      await makeClosed(kernel, subClosed);
      const secretSub = await kernel.create({ parent_id: shared.id, urn: "secret-sub", doc: { name: "alpha secret-sub", type: "atom.folder" } });
      await kernel.create({ parent_id: secretSub.id, doc: { name: "alpha bravo secret-child", type: "atom.file.text", text: "alpha bravo secret body" } });
      const otherDir = await kernel.create({ parent_id: null, doc: { name: "OtherRand", type: "atom.folder" } });
      await makeClosed(kernel, otherDir);

      const rng = mulberry32(0x5ea2c4);
      const words = ["alpha", "bravo", "charlie", "delta", "café", "notes"];
      const hiddenIds = new Set<string>([subClosed.id, secretSub.id, otherDir.id]);
      const parents = [ownDir, shared, subOpen, subClosed, otherDir];

      const seenExact = new Set<string>();
      await kernel.transaction(async tx => {
        // Exceed FIND_READS (1,000) so both the places road and index road run directly.
        for (let i = 0; i < FIND_READS + 5; i++) {
          await tx.create({ parent_id: shared.id, doc: { name: `zpad-${i}`, type: "atom" } });
        }
        for (let i = 0; i < 120; i++) {
          const parent = parents[Math.floor(rng() * parents.length)]!;
          const w1 = words[Math.floor(rng() * words.length)]!;
          const w2 = words[Math.floor(rng() * words.length)]!;
          const exactKey = `${parent.id}:${w1}`;
          const useExact = rng() < 0.2 && !seenExact.has(exactKey);
          if (useExact) seenExact.add(exactKey);
          const item = await tx.create({
            parent_id: parent.id,
            doc: {
              name: useExact ? w1 : `${w1} ${w2} ${i}`,
              type: "atom.file.text",
              text: `${w1} ${w2} doc ${i}`,
            },
          });
          if (parent.id === subClosed.id || parent.id === otherDir.id) hiddenIds.add(item.id);
          else if (rng() < 0.15) {
            hiddenIds.add(item.id);
            const rbac = (await tx.byUrn("rbac"))!;
            await tx.create({ parent_id: rbac.id, doc: { name: item.id, type: "atom.rbac" } });
          }
        }
      });

      const queries = ["alpha", "bravo", "charl", "cafe", "café", "alpha bravo", "notex"];
      const withins: SearchIn[] = ["names", "text", "all"];
      const places: (FindPlace | undefined)[] = [undefined, { under: shared.id }, { outside: subOpen.id }];
      const limits = [1, 5, 50];

      for (const q of queries) {
        for (const within of withins) {
          for (const place of places) {
            for (const limit of limits) {
              const rPlaces = await withSearchBounds({ placesMost: 20_000 }, () =>
                kernel.findAs(alice.id, "atom.get", q, limit, undefined, ownDir.id, within, place),
              );
              const rIndex = await withSearchBounds({ placesMost: 0 }, () =>
                kernel.findAs(alice.id, "atom.get", q, limit, undefined, ownDir.id, within, place),
              );
              const shape = (r: typeof rPlaces) => ({
                ids: r.atoms.map(a => a.id),
                found: r.atoms.map(a => a.found),
                matched: r.atoms.map(a => a.matched),
                more: r.more,
              });
              expect(shape(rIndex)).toEqual(shape(rPlaces));
              for (const id of rPlaces.atoms.map(a => a.id)) expect(hiddenIds.has(id)).toBe(false);
            }
          }
        }
      }
      // Explicitly verify the secret folder itself and its child never appear even under `shared`.
      const secCheck = await kernel.findAs(alice.id, "atom.get", "alpha", 50, undefined, ownDir.id, "all", { under: shared.id });
      for (const a of secCheck.atoms) {
        expect(a.name).not.toContain("secret-sub");
        expect(a.name).not.toContain("secret-child");
      }
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: exact PLACES_MOST boundary switches from exact places road to bounded index road`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@bound.test", type: "atom.user" } });
      const aliceDir = await kernel.create({ parent_id: null, doc: { name: "AliceBound", type: "atom.folder" } });
      await grantViewer(kernel, aliceDir, alice);
      const otherDir = await kernel.create({ parent_id: null, doc: { name: "OtherBound", type: "atom.folder" } });
      await makeClosed(kernel, otherDir);

      // > FIND_READS (1,000) so Fast Path A is skipped and the exact `placesMost` boundary is tested.
      let ownHit!: Atom;
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 18; i++) await tx.create({ parent_id: aliceDir.id, doc: { name: `pad-${i}`, type: "atom" } });
        ownHit = await tx.create({ parent_id: aliceDir.id, doc: { name: "bnd-target", type: "atom" } });
        for (let i = 0; i < 60; i++) await tx.create({ parent_id: otherDir.id, doc: { name: `bnd-${i}`, type: "atom" } });
      });

      await withSearchBounds({ placesMost: FIND_READS + 20, matchesMost: 10 }, async () => {
        await kernel.create({ parent_id: aliceDir.id, doc: { name: "pad-1018", type: "atom" } });
        const exactAt = await kernel.findAs(alice.id, "atom.get", "bnd", 20, undefined, aliceDir.id, "names", { under: aliceDir.id });
        expect([exactAt.atoms.map(a => a.id), exactAt.more]).toEqual([[ownHit.id], false]);

        await kernel.create({ parent_id: aliceDir.id, doc: { name: "pad-1019", type: "atom" } });
        const pastByOne = await kernel.findAs(alice.id, "atom.get", "bnd", 20, undefined, aliceDir.id, "names", { under: aliceDir.id });
        // Past placesMost (1,021 > 1,020): index road only, bounded by matchesMost=10 over 61 matches -> more: true.
        expect(pastByOne.more).toBe(true);
      });
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: one closed folder with 3,000 matching descendants costs one closed answer`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@closed.test", type: "atom.user" } });
      const aliceDir = await kernel.create({ parent_id: null, doc: { name: "AliceClosed", type: "atom.folder" } });
      await grantViewer(kernel, aliceDir, alice);
      const closedSub = await kernel.create({ parent_id: aliceDir.id, doc: { name: "Closed3k", type: "atom.folder" } });
      await makeClosed(kernel, closedSub);

      const sibHit = await kernel.create({ parent_id: aliceDir.id, doc: { name: "cl3k-visible", type: "atom" } });
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 5; i++) {
          await tx.create({ parent_id: aliceDir.id, doc: { name: `pad-${i}`, type: "atom" } });
        }
      });
      for (let b = 0; b < 3; b++) {
        await kernel.transaction(async tx => {
          for (let i = 0; i < 1000; i++) {
            await tx.create({ parent_id: closedSub.id, doc: { name: `cl3k-h-${b * 1000 + i}`, type: "atom" } });
          }
        });
      }

      // Index road walking 3,000 hidden descendants inside one closed folder.
      await withSearchBounds({ placesMost: 2_000, matchesMost: 30_000 }, async () => {
        const res = await kernel.findAs(alice.id, "atom.get", "cl3k", 20, undefined, aliceDir.id, "names", { under: aliceDir.id });
        expect(res.atoms.map(a => a.id)).toEqual([sibHit.id]);
        expect(res.more).toBe(false);
      });

      // Places road directly.
      await withSearchBounds({ placesMost: 5_000 }, async () => {
        const res = await kernel.findAs(alice.id, "atom.get", "cl3k", 20, undefined, aliceDir.id, "names", { under: aliceDir.id });
        expect(res.atoms.map(a => a.id)).toEqual([sibHit.id]);
        expect(res.more).toBe(false);
      });
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: more than 1,000 visible matches in few places returns best first`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@rank.test", type: "atom.user" } });
      const aliceDir = await kernel.create({ parent_id: null, doc: { name: "AliceRank", type: "atom.folder" } });
      await grantViewer(kernel, aliceDir, alice);

      let shortHit!: Atom;
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 50; i++) {
          await tx.create({ parent_id: aliceDir.id, doc: { name: `rankword-a-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
        // Same `begins` tier, shorter name (ranks first), sorted after all 1,050 `rankword-a-*` rows.
        shortHit = await tx.create({ parent_id: aliceDir.id, doc: { name: "rankword-z", type: "atom" } });
      });

      const res = await kernel.findAs(alice.id, "atom.get", "rankword", 5, undefined, aliceDir.id, "names", { under: aliceDir.id });
      expect(res.atoms[0]?.id).toBe(shortHit.id);
      expect(res.atoms[0]?.found).toBe("name");
      expect(res.more).toBe(true);
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: own hit in a home below a closed root stays found at 1,999 / 2,000 / 2,001 closed roots`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@roots.test", type: "atom.user" } });
      const closedParent = await kernel.create({ parent_id: null, doc: { name: "HomesBox", type: "atom.folder" } });
      await makeClosed(kernel, closedParent);
      const ownDir = await kernel.create({ parent_id: closedParent.id, doc: { name: "AliceHome", type: "atom.folder" } });
      await grantViewer(kernel, ownDir, alice);
      const ownHit = await kernel.create({ parent_id: ownDir.id, doc: { name: "roothit-own", type: "atom" } });

      // Count how many existing roots exist so we hit exact closed-root totals of 1,999 / 2,000 / 2,001.
      const existingRoots = (await kernel.children(null, { limit: 100 })).atoms.length;
      let createdRoots = 0;
      const growToClosedRoots = async (target: number) => {
        const need = target - (existingRoots + createdRoots);
        for (let b = 0; b < need; b += 500) {
          const chunk = Math.min(500, need - b);
          await kernel.transaction(async tx => {
            for (let i = 0; i < chunk; i++) {
              await tx.create({ parent_id: null, doc: { name: `croot-${String(createdRoots + i).padStart(4, "0")}`, type: "atom.folder" } });
            }
          });
          createdRoots += chunk;
        }
      };

      for (const total of [1999, 2000, 2001]) {
        await growToClosedRoots(total);
        const res = await kernel.findAs(alice.id, "atom.get", "roothit", 20, undefined, ownDir.id, "names");
        expect([total, res.atoms.map(a => a.id), res.more]).toEqual([total, [ownHit.id], false]);
      }

      // Past 2,000 roots, verify `rootsMatchesMost` stops the scan with `[]`, `more: true`.
      for (let b = 0; b < 3; b++) {
        await kernel.transaction(async tx => {
          for (let i = 0; i < 400; i++) {
            await tx.create({ parent_id: closedParent.id, doc: { name: `rmbound-${String(b * 400 + i).padStart(4, "0")}`, type: "atom" } });
          }
        });
      }
      await withSearchBounds({ rootsMatchesMost: 1_000 }, async () => {
        const capped = await kernel.findAs(alice.id, "atom.get", "rmbound", 20, undefined, ownDir.id, "names");
        expect(capped.atoms).toEqual([]);
        expect(capped.more).toBe(true);
      });
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: index road stops at 2,000 closed permission answers and keeps earlier hits with more: true`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const rbac = (await kernel.byUrn("rbac"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@cap2k.test", type: "atom.user" } });
      const shared = await kernel.create({ parent_id: null, doc: { name: "SharedCap2k", type: "atom.folder" } });
      await grantViewer(kernel, shared, alice);
      const capDir = await kernel.create({ parent_id: shared.id, doc: { name: "capdir", type: "atom.folder" } });

      for (let start = 0; start < 2_005; start += 500) {
        const end = Math.min(2_005, start + 500);
        await kernel.transaction(async tx => {
          for (let i = start; i < end; i++) {
            const x = await tx.create({
              parent_id: capDir.id,
              doc: { name: `capprobe ${String(i).padStart(5, "0")}`, type: "atom.file.text", text: "captext" },
            });
            await tx.create({ parent_id: rbac.id, doc: { name: x.id, type: "atom.rbac", system: true } });
          }
        });
      }
      const capVisName = await kernel.create({ parent_id: capDir.id, doc: { name: "capprobe !", type: "atom" } });
      const capVisText = await kernel.create({ parent_id: capDir.id, doc: { name: "unrelated-note", type: "atom.file.text", text: "captext" } });

      await withSearchBounds({ placesMost: 0 }, async () => {
        const rNames = await kernel.findAs(alice.id, "atom.get", "capprobe", 20, undefined, shared.id, "names");
        expect(rNames.more).toBe(true);
        expect(rNames.atoms.map(a => a.id)).toEqual([capVisName.id]);

        const rText = await kernel.findAs(alice.id, "atom.get", "captext", 20, undefined, shared.id, "text");
        expect(rText.more).toBe(true);
        expect(rText.atoms.map(a => a.id)).toEqual([capVisText.id]);
      });
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: SR13 text lookup reads the asker's rows even with no match (0 vs 1 hidden row)`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@s1.test", type: "atom.user" } });
      const aliceDir = await kernel.create({ parent_id: null, doc: { name: "AliceS1", type: "atom.folder" } });
      await grantViewer(kernel, aliceDir, alice);
      const otherDir = await kernel.create({ parent_id: null, doc: { name: "OtherS1", type: "atom.folder" } });
      await makeClosed(kernel, otherDir);

      // >= 120 text atoms in Alice's places, none holding `s1absentword`.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 120; i++) {
          await tx.create({ parent_id: aliceDir.id, doc: { name: `note-${i}`, type: "atom.file.text", text: `ordinary filler ${i}` } });
        }
      });

      const run = () =>
        withSearchWorkCounter(() =>
          kernel.findAs(alice.id, "atom.get", "s1absentword", 20, undefined, aliceDir.id, "text"),
        );
      const w0 = await run();
      expect(w0.result.atoms).toEqual([]);
      expect(w0.result.more).toBe(false);
      // On SQLite, `countPlaces` (121) + `scanPlaces` (121) + `atomTextRowsByIds` (120) = 362 rows read
      // even when no row matches; `rowsRead >= 360` is the line that holds the rule.
      if (kernel.kind === "sqlite") expect(w0.work.rowsRead).toBeGreaterThanOrEqual(360);

      // Add 1 hidden row holding `s1absentword` outside Alice's places.
      await kernel.create({ parent_id: otherDir.id, doc: { name: "secret-note", type: "atom.file.text", text: "s1absentword" } });
      const w1 = await run();
      expect(w1.result.atoms).toEqual([]);
      expect(w1.result.more).toBe(false);
      expect(w1.work).toEqual(w0.work);
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR11 SR13 home below closed folder below open root stays found across all roads (with and without first_in)`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@k23.test", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "TeamK23", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      const homes = await kernel.create({ parent_id: team.id, doc: { name: "HomesK23", type: "atom.folder" } });
      await makeClosed(kernel, homes);
      const aliceHome = await kernel.create({ parent_id: homes.id, doc: { name: "alice-home", type: "atom.folder" } });
      await grantViewer(kernel, aliceHome, alice);
      const bobHome = await kernel.create({ parent_id: homes.id, doc: { name: "bob-home", type: "atom.folder" } });
      await makeClosed(kernel, bobHome);

      const ownHit = await kernel.create({ parent_id: aliceHome.id, doc: { name: "report zz mine", type: "atom" } });
      // Fill Bob's closed home with 600 matches so Fast Path A runs first when placesMost=500.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 600; i++) {
          await tx.create({ parent_id: bobHome.id, doc: { name: `report aa ${String(i).padStart(4, "0")}`, type: "atom" } });
        }
      });

      // 1) Places road & 2) Fast Path A (size=604 > placesMost=500, visible <= FIND_READS).
      for (const placesMost of [20_000, 500]) {
        for (const place of [undefined, { under: team.id }] as const) {
          const res = await withSearchBounds({ placesMost }, () =>
            kernel.findAs(alice.id, "atom.get", "report", 20, undefined, aliceHome.id, "names", place),
          );
          expect([placesMost, place, res.atoms.map(a => a.id), res.more]).toEqual([placesMost, place, [ownHit.id], false]);
        }
      }

      // Grow Bob's home to 2,000 matches + add 1,005 visible pad atoms in Team so Fast Path A truncates
      // and the index road spans > 1 full page (1,001 rows) of closed Bob matches before Alice's hit.
      for (let b = 0; b < 2; b++) {
        await kernel.transaction(async tx => {
          for (let i = 0; i < 700; i++) {
            await tx.create({ parent_id: bobHome.id, doc: { name: `report ab ${String(b * 700 + i).padStart(4, "0")}`, type: "atom" } });
          }
        });
      }
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 5; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `tpad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
      });

      // 3) Index road (with and without first_in).
      for (const place of [undefined, { under: team.id }] as const) {
        const res = await withSearchBounds({ placesMost: 0, matchesMost: 50_000 }, () =>
          kernel.findAs(alice.id, "atom.get", "report", 20, undefined, aliceHome.id, "names", place),
        );
        expect([place, res.atoms.map(a => a.id), res.more]).toEqual([place, [ownHit.id], false]);
      }

      // 4) Index road with > 2,000 roots (everywhere=true).
      const existingRoots = (await kernel.children(null, { limit: 100 })).atoms.length;
      const needRoots = 2_005 - existingRoots;
      for (let b = 0; b < needRoots; b += 500) {
        const chunk = Math.min(500, needRoots - b);
        await kernel.transaction(async tx => {
          for (let i = 0; i < chunk; i++) {
            await tx.create({ parent_id: null, doc: { name: `k2root-${String(b + i).padStart(4, "0")}`, type: "atom.folder" } });
          }
        });
      }
      // Default `rootsMatchesMost` (10,000) is exceeded by 2,000 Bob matches across begins + holds + 7 near deletion keys,
      // so it still finds `ownHit` with `more: true`; with a higher budget, `more` is `false`.
      const resRootsCapped = await withSearchBounds({ placesMost: 0, rootsMatchesMost: 10_000 }, () =>
        kernel.findAs(alice.id, "atom.get", "report", 20, undefined, aliceHome.id, "names"),
      );
      expect([resRootsCapped.atoms.map(a => a.id), resRootsCapped.more]).toEqual([[ownHit.id], true]);
      const resRoots = await withSearchBounds({ placesMost: 0, rootsMatchesMost: 50_000 }, () =>
        kernel.findAs(alice.id, "atom.get", "report", 20, undefined, aliceHome.id, "names"),
      );
      expect([resRoots.atoms.map(a => a.id), resRoots.more]).toEqual([[ownHit.id], false]);
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: SR2 nearPiecesOf catches every one-edit neighbor (random parity check)`, async () => {
    const rng = mulberry32(0x53f1e9);
    const alpha = "abcdefghijéüışçğö";
    const pick = () => alpha[Math.floor(rng() * alpha.length)]!;
    const randomWord = (len: number) => Array.from({ length: len }, pick).join("");
    const mutateOne = (w: string): string => {
      const chars = [...w];
      const op = Math.floor(rng() * 4);
      if (op === 0 && chars.length > 4) {
        chars.splice(Math.floor(rng() * chars.length), 1);
      } else if (op === 1) {
        chars.splice(Math.floor(rng() * (chars.length + 1)), 0, pick());
      } else if (op === 2) {
        chars[Math.floor(rng() * chars.length)] = pick();
      } else if (chars.length >= 2) {
        const i = Math.floor(rng() * (chars.length - 1));
        [chars[i], chars[i + 1]] = [chars[i + 1]!, chars[i]!];
      }
      return chars.join("");
    };

    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@s3.test", type: "atom.user" } });
      const dir = await kernel.create({ parent_id: null, doc: { name: "AliceS3", type: "atom.folder" } });
      await grantViewer(kernel, dir, alice);

      let checked = 0;
      const storeQueries: string[] = [];
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 5; i++) {
          await tx.create({ parent_id: dir.id, doc: { name: `p-${i}`, type: "atom" } });
        }
        for (let i = 0; i < 60; i++) {
          const base = randomWord(4 + (i % 15));
          const neighbor = mutateOne(base);
          await tx.create({ parent_id: dir.id, doc: { name: neighbor, type: "atom" } });
          if (i < 15) storeQueries.push(base);
        }
      });

      for (let i = 0; i < 2000; i++) {
        const q = strip(randomWord(4 + Math.floor(rng() * 21)));
        const cand = strip(mutateOne(q));
        if (!nearWordIn(cand, [...q])) continue;
        checked++;
        const pieces = nearPiecesOf(q);
        expect(pieces).not.toBeNull();
        expect(pieces!.some(p => cand.includes(p))).toBe(true);
      }
      expect(checked).toBeGreaterThan(1500);

      for (const q of storeQueries) {
        const rPlaces = await withSearchBounds({ placesMost: 20_000 }, () =>
          kernel.findAs(alice.id, "atom.get", q, 20, undefined, dir.id, "names"),
        );
        const rIndex = await withSearchBounds({ placesMost: 0 }, () =>
          kernel.findAs(alice.id, "atom.get", q, 20, undefined, dir.id, "names"),
        );
        expect(rPlaces.atoms.map(a => ({ id: a.id, found: a.found, matched: a.matched }))).toEqual(
          rIndex.atoms.map(a => ({ id: a.id, found: a.found, matched: a.matched })),
        );
      }
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: SR11 index road stops at 1,000 visible matches`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@c8.test", type: "atom.user" } });
      const dir = await kernel.create({ parent_id: null, doc: { name: "AliceC8", type: "atom.folder" } });
      await grantViewer(kernel, dir, alice);

      for (let b = 0; b < 5; b++) {
        await kernel.transaction(async tx => {
          for (let i = 0; i < 500; i++) {
            await tx.create({ parent_id: dir.id, doc: { name: `stopword-a-${String(b * 500 + i).padStart(4, "0")}`, type: "atom" } });
          }
        });
      }
      await kernel.create({ parent_id: dir.id, doc: { name: "stopword-z", type: "atom" } });

      const { result, work } = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0, matchesMost: 50_000 }, () =>
          kernel.findAs(alice.id, "atom.get", "stopword", 20, undefined, dir.id, "names"),
        ),
      );
      expect(result.more).toBe(true);
      expect(result.atoms).toHaveLength(20);
      // Expect count (2,502) + 1 page (1,001) = 3,503 rows read, never reading pages 2+.
      expect(work.rowsRead).toBe(3_503);
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: SR11 CL4 index road with placesMost 0 runs equal statements for 0 vs 1 hidden atom (name and text)`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@p0.test", type: "atom.user" } });
      const dir = await kernel.create({ parent_id: null, doc: { name: "AliceP0", type: "atom.folder" } });
      await grantViewer(kernel, dir, alice);
      const other = await kernel.create({ parent_id: null, doc: { name: "OtherP0", type: "atom.folder" } });
      await makeClosed(kernel, other);
      // Add > FIND_READS visible non-matching atoms so Fast Path A truncates and the index road runs.
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 5; i++) {
          await tx.create({ parent_id: dir.id, doc: { name: `p0pad-${i}`, type: "atom.file.text", text: "ordinary words" } });
        }
      });

      for (const within of ["names", "text"] as const) {
        const w0 = await withSearchWorkCounter(() =>
          withSearchBounds({ placesMost: 0, matchesMost: 50_000 }, () =>
            kernel.findAs(alice.id, "atom.get", "absentp0word", 20, undefined, dir.id, within),
          ),
        );
        const hidden = await kernel.create({
          parent_id: other.id,
          doc: {
            name: within === "names" ? "absentp0word" : "hidden-text",
            type: "atom.file.text",
            text: within === "text" ? "absentp0word" : "filler",
          },
        });
        const w1 = await withSearchWorkCounter(() =>
          withSearchBounds({ placesMost: 0, matchesMost: 50_000 }, () =>
            kernel.findAs(alice.id, "atom.get", "absentp0word", 20, undefined, dir.id, within),
          ),
        );
        await kernel.remove(hidden.id);
        expect([within, w0.result.atoms, w1.result.atoms]).toEqual([within, [], []]);
        expect([within, w1.work.statements]).toEqual([within, w0.work.statements]);
      }
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR11 index row budget uses HMAC Laplace near nine tenths for user, in, and ordered SR7 words`, async () => {
    for (const cap of [MATCHES_MOST, ROOTS_MATCHES_MOST]) {
      const min = Math.floor(cap * 0.8);
      const middle = 0.9 * cap;
      const scale = 0.008 * cap;

      const base = drawSearchBudget(cap, null, "alice", "names", ["Alpha", "beta"]);
      expect(base).toBeGreaterThanOrEqual(min);
      expect(base).toBeLessThanOrEqual(cap);
      expect(Number.isFinite(base)).toBe(true);
      // Same user, `in`, and ordered reduced accent-stripped words (cut at eight).
      expect(drawSearchBudget(cap, null, "alice", "names", ["alpha", "BETA"])).toBe(base);
      expect(drawSearchBudget(cap, null, "alice", "names", ["cafe"])).toBe(drawSearchBudget(cap, null, "alice", "names", ["café"]));
      expect(drawSearchBudget(cap, null, "alice", "text", ["zebra"])).toBe(drawSearchBudget(cap, null, "alice", "text", ["the", "zebra"]));
      expect(
        drawSearchBudget(cap, null, "alice", "text", ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8"]),
      ).toBe(
        drawSearchBudget(cap, null, "alice", "text", ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9"]),
      );

      // `in`, word order, and repetition each count.
      expect(
        Array.from({ length: 20 }, (_, i) => drawSearchBudget(cap, null, `u${i}`, "names", ["alpha", "beta"]) !== drawSearchBudget(cap, null, `u${i}`, "text", ["alpha", "beta"])).some(Boolean),
      ).toBe(true);
      expect(
        Array.from({ length: 20 }, (_, i) => drawSearchBudget(cap, null, `u${i}`, "names", ["alpha", "beta"]) !== drawSearchBudget(cap, null, `u${i}`, "names", ["beta", "alpha"])).some(Boolean),
      ).toBe(true);
      expect(
        Array.from({ length: 20 }, (_, i) => drawSearchBudget(cap, null, `u${i}`, "names", ["alpha", "beta"]) !== drawSearchBudget(cap, null, `u${i}`, "names", ["alpha", "alpha", "beta"])).some(Boolean),
      ).toBe(true);

      // Over 2,000 users: all numbers lie in [0.8 * cap, cap] and more than half within 1.5 scales of the middle.
      const samples = Array.from({ length: 2_000 }, (_, i) => drawSearchBudget(cap, null, `user-${i}`, "all", ["needle"]));
      expect(samples.every(v => Number.isFinite(v) && v >= min && v <= cap)).toBe(true);
      const nearMiddle = samples.filter(v => Math.abs(v - middle) <= 1.5 * scale).length;
      expect(nearMiddle).toBeGreaterThan(samples.length / 2);
      expect(new Set(samples).size).toBeGreaterThan(100);
    }

    expect(drawSearchBudget(MATCHES_MOST, 1234, "alice", "all", ["alpha"])).toBe(1234);
  });

  testFn(`${name}: SR11 index row budget applies through findAs below MATCHES_MOST and stays fixed across limit and first_in`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@budget.test", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "TeamBudget", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      const aliceHome = await kernel.create({ parent_id: team.id, doc: { name: "alice-budget-home", type: "atom.folder" } });
      await grantViewer(kernel, aliceHome, alice);
      const bob = await kernel.create({ parent_id: team.id, doc: { name: "BobBudget", type: "atom.folder" } });
      await makeClosed(kernel, bob);

      let word = "";
      for (let i = 0; i < 26; i++) {
        const candidate = `bghjklmnpqrstvw${String.fromCharCode(97 + i)}`;
        if (drawSearchBudget(MATCHES_MOST, null, alice.id, "names", [candidate]) <= MATCHES_MOST - 1_000) {
          word = candidate;
          break;
        }
      }
      expect(word.length).toBe(16);

      // 2,700 matches of a 16-char distinct-letter word yield 1 begins + 1 holds + 17 near = 19 index rows each (51,300 > MATCHES_MOST).
      for (let b = 0; b < 27; b++) {
        await kernel.transaction(async tx => {
          for (let i = 0; i < 100; i++) {
            await tx.create({ parent_id: bob.id, doc: { name: `${word} ${String(b * 100 + i).padStart(4, "0")}`, type: "atom" } });
          }
        });
      }
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 5; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `bpad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
      });

      const run1 = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0, matchesMost: null }, () =>
          kernel.findAs(alice.id, "atom.get", word, 20, undefined, undefined, "names", { under: team.id }),
        ),
      );
      const run2 = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0, matchesMost: null }, () =>
          kernel.findAs(alice.id, "atom.get", word.toUpperCase(), 5, undefined, aliceHome.id, "names", { under: team.id }),
        ),
      );
      const runCap = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0, matchesMost: MATCHES_MOST }, () =>
          kernel.findAs(alice.id, "atom.get", word, 20, undefined, undefined, "names", { under: team.id }),
        ),
      );

      expect(run1.result.more).toBe(true);
      expect(run2.result.more).toBe(true);
      expect(run1.work.rowsRead).toBe(run2.work.rowsRead);
      expect(run1.work.rowsRead).toBeLessThan(runCap.work.rowsRead);
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: SR11 CL4 home inside a closed folder skips the rest of that closed folder beside 5,000 closed matches`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@cut.test", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "TeamCut", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      const homes = await kernel.create({ parent_id: team.id, doc: { name: "HomesCut", type: "atom.folder" } });
      await makeClosed(kernel, homes);
      const aliceHome = await kernel.create({ parent_id: homes.id, doc: { name: "alice-home", type: "atom.folder" } });
      await grantViewer(kernel, aliceHome, alice);
      const bobHome = await kernel.create({ parent_id: homes.id, doc: { name: "bob-home", type: "atom.folder" } });
      await makeClosed(kernel, bobHome);

      // 26-char + 2-char words stay outside SR2 single- and multi-word near so this test pins name_key/holds closed-folder skipping.
      const cutWord = "cutneedle00000000000000000";
      const ownHit = await kernel.create({ parent_id: aliceHome.id, doc: { name: `${cutWord} xx zz mine`, type: "atom" } });
      for (let b = 0; b < 5; b++) {
        await kernel.transaction(async tx => {
          for (let i = 0; i < 1000; i++) {
            await tx.create({ parent_id: bobHome.id, doc: { name: `${cutWord} xx aa ${String(b * 1000 + i).padStart(4, "0")}`, type: "atom" } });
          }
        });
      }
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 5; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `cpad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
      });

      const { result, work } = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0, matchesMost: 100_000 }, () =>
          kernel.findAs(alice.id, "atom.get", `${cutWord} xx`, 20, undefined, aliceHome.id, "names", { under: team.id }),
        ),
      );
      expect(result.atoms.map(a => a.id)).toEqual([ownHit.id]);
      expect(result.more).toBe(false);
      // On PostgreSQL, cutting Alice's home out of the closed `homes` span skips the remaining closed matches.
      // With the 5th `words` name tier, `wWhole` and `wWord` probes add 4 statements (10 -> 14) and 5,002 rowsRead
      // (5,001 counted in `wWhole` + 1 visible row returned; `tierPage` still skips the 5,000 closed rows).
      if (kernel.kind === "postgres") {
        expect(work.statements).toBe(14);
        expect(work.rowsRead).toBe(16_008);
      }
    } finally {
      await close();
    }
  }, 120_000);

  testFn(`${name}: SR2 (E1) multi-word 1-edit name typos agree across direct and index roads`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@e1p.test", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "TeamE1", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      const hidden = await kernel.create({ parent_id: team.id, doc: { name: "HidE1", type: "atom.folder" } });
      await makeClosed(kernel, hidden);

      const hit1 = await kernel.create({ parent_id: team.id, doc: { name: "Harbor Schedule Guide", type: "atom" } });
      const hit2 = await kernel.create({ parent_id: team.id, doc: { name: "Go Compression Spec", type: "atom" } });
      const hit3 = await kernel.create({ parent_id: team.id, doc: { name: "Ops Playbook Guide", type: "atom" } });
      await kernel.create({ parent_id: hidden.id, doc: { name: "Harbor Schedule Secret", type: "atom" } });

      for (const [q, expectedId, pieces] of [
        ["harbor scheudle", hit1.id, ["Harbor", "Schedule"]],
        ["go compresion", hit2.id, ["Go", "Compression"]],
        ["ops playbok guide", hit3.id, ["Ops", "Playbook", "Guide"]],
      ] as const) {
        const direct = await kernel.findAs(alice.id, "atom.get", q, 20);
        const index = await withSearchBounds({ placesMost: 0 }, () => kernel.findAs(alice.id, "atom.get", q, 20));
        expect([q, "direct", direct.atoms.map(a => a.id)]).toEqual([q, "direct", [expectedId]]);
        expect([q, "index", index.atoms.map(a => a.id)]).toEqual([q, "index", [expectedId]]);
        expect(direct.atoms[0]!.found).toBe("near");
        expect(direct.atoms[0]!.matched.map(([s, e]) => direct.atoms[0]!.name.slice(s, e))).toEqual([...pieces]);
        expect(index.atoms[0]!.matched).toEqual(direct.atoms[0]!.matched);
      }

      // 2 edits rejected on both roads.
      const twoEditDirect = await kernel.findAs(alice.id, "atom.get", "harbr scheudle", 20);
      const twoEditIndex = await withSearchBounds({ placesMost: 0 }, () => kernel.findAs(alice.id, "atom.get", "harbr scheudle", 20));
      expect(twoEditDirect.atoms).toEqual([]);
      expect(twoEditIndex.atoms).toEqual([]);

      // SR1: 0-edit out-of-order words match in the fifth name tier (`found: "name"`, never `"near"`).
      const ooDirect = await kernel.findAs(alice.id, "atom.get", "schedule harbor", 20);
      const ooIndex = await withSearchBounds({ placesMost: 0 }, () => kernel.findAs(alice.id, "atom.get", "schedule harbor", 20));
      expect(ooDirect.atoms.map(a => [a.name, a.found])).toEqual([["Harbor Schedule Guide", "name"]]);
      expect(ooIndex.atoms.map(a => [a.name, a.found, a.matched])).toEqual(ooDirect.atoms.map(a => [a.name, a.found, a.matched]));
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR17 (E2) English word forms rank after exact text, block noisy decoys, and keep non-English/code exact across both roads`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@e2p.test", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "TeamE2", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      const hidden = await kernel.create({ parent_id: team.id, doc: { name: "HidE2", type: "atom.folder" } });
      await makeClosed(kernel, hidden);

      const md = (nameStr: string, text: string, parent = team.id) =>
        kernel.create({
          parent_id: parent,
          doc: {
            name: nameStr,
            type: "atom.file.markdown",
            content_type: "text/markdown",
            encoding: "utf-8",
            size: Buffer.byteLength(text, "utf8"),
            sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
            text,
          },
        });

      // Exact hit older & body-only must beat newer heading form hit.
      const pad = "filler ".repeat(15);
      const formScattered = await md("e2-form-scat.md", `Deployed early. ${pad} service notes.`);
      await Bun.sleep(2);
      const formProx = await md("e2-form-prox.md", "Deployed the alpha service quickly.");
      await Bun.sleep(2);
      const formPhrase = await md("e2-form-phrase.md", "Automated deployment service active.");
      await Bun.sleep(2);
      const formHeading = await md("e2-form-head.md", "## Deployment Service\n\nOverview.");
      await Bun.sleep(2);
      const exactBody = await md("e2-exact.md", "Notes about deploying service safely.");
      // Hidden form hit never leaks.
      await md("e2-hidden.md", "## Deployment Service\n\nSecret.", hidden.id);
      // Irregular verb "ran" never matches "running".
      const ranDoc = await md("e2-ran.md", "The job ran yesterday.");
      const runTrue = await md("e2-run-true.md", "Tips to run background jobs.");
      // Noisy decoys: 60 newer "runtime runner runbook" docs must NOT match "running".
      await kernel.transaction(async tx => {
        for (let i = 0; i < 60; i++) {
          const text = `runtime runner runbook decoy ${i}`;
          await tx.create({
            parent_id: team.id,
            doc: {
              name: `e2-decoy-${String(i).padStart(2, "0")}.md`,
              type: "atom.file.markdown",
              content_type: "text/markdown",
              encoding: "utf-8",
              size: Buffer.byteLength(text, "utf8"),
              sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
              text,
            },
          });
        }
      });
      // Non-English ASCII & code identifiers stay exact (query the longer/inflected form so SR7 last-word prefix cannot mask expansion).
      const nonEn = await md("e2-nonen.md", "ogrenci sozlesme strasse securite");
      const codeDoc = await md("e2-code.md", "Use mapTextRange and SEARCH_FOLD_VERSION");

      const checkBoth = async (q: string, expectIds: string[], within: "all" | "names" | "text" = "text") => {
        const direct = await kernel.findAs(alice.id, "atom.get", q, 20, undefined, undefined, within);
        const index = await withSearchBounds({ placesMost: 0 }, () =>
          kernel.findAs(alice.id, "atom.get", q, 20, undefined, undefined, within),
        );
        expect([q, "direct", direct.atoms.map(a => a.id)]).toEqual([q, "direct", expectIds]);
        expect([q, "index", index.atoms.map(a => a.id)]).toEqual([q, "index", expectIds]);
        for (const a of direct.atoms) expect(a.found).toBe("text");
      };

      // Exact and word forms ordered together by SR16 band (exact before form inside the same band):
      // band 0 heading form > band 2 phrase exact > band 2 phrase form > band 3 prox form > band 4 scattered form.
      await checkBoth("deploying service", [formHeading.id, exactBody.id, formPhrase.id, formProx.id, formScattered.id]);
      // Last-word prefix preserved alongside expanded English form.
      await checkBoth("deploying serv", [formHeading.id, exactBody.id, formPhrase.id, formProx.id, formScattered.id]);
      // Noisy "running": returns only true "run" hit, zero "runtime"/"runner"/"runbook" decoys and zero "ran".
      await checkBoth("running", [runTrue.id]);
      expect(ranDoc.id).not.toBe(runTrue.id);
      // Non-English words (ASCII and accented) & code identifiers do not expand via SR17.
      await checkBoth("ogrenciler", []);
      await checkBoth("sozlesmeler", []);
      await checkBoth("strassen", []);
      await checkBoth("sécurités", []);
      await checkBoth("mapTextRanges", []);
      await checkBoth("SEARCH_FOLD_VERSIONS", []);
      expect([nonEn.id, codeDoc.id].every(Boolean)).toBe(true);
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR17 (E2) forms tier uses at most half of remaining rankBudget so first_in outside exact hits stay ranked`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@e2b.test", type: "atom.user" } });
      const inside = await kernel.create({ parent_id: null, doc: { name: "InsideE2B", type: "atom.folder" } });
      await grantViewer(kernel, inside, alice);
      const outside = await kernel.create({ parent_id: null, doc: { name: "OutsideE2B", type: "atom.folder" } });
      await grantViewer(kernel, outside, alice);

      const mkMd = (parent: string, nameStr: string, text: string) => ({
        parent_id: parent,
        doc: {
          name: nameStr,
          type: "atom.file.markdown",
          content_type: "text/markdown",
          encoding: "utf-8",
          size: Buffer.byteLength(text, "utf8"),
          sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
          text,
        },
      });

      await kernel.transaction(async tx => {
        for (let i = 0; i < 120; i++) {
          await tx.create(mkMd(inside.id, `in-${String(i).padStart(3, "0")}.md`, "we deployed the service yesterday"));
        }
      });
      const outHeading = await kernel.create(mkMd(outside.id, "out-heading.md", "# Deploying service\n\nOlder heading."));
      await Bun.sleep(5);
      const pad = "filler ".repeat(20);
      const outScattered = await kernel.create(mkMd(outside.id, "out-scat.md", `deploying ${pad} service`));

      const rankBudget = { docsLeft: 100, bytesLeft: 2 * 1024 * 1024 };
      const part1 = await kernel.findAs(alice.id, "atom.get", "deploying service", 5, undefined, undefined, "all", { under: inside.id }, { rankBudget });
      expect(part1.atoms.length).toBe(5);
      // Forms tier in part 1 may spend at most half (50 of 100 docs), leaving >= 50 docs for part 2 exact hits.
      expect(rankBudget.docsLeft).toBeGreaterThanOrEqual(50);
      const part2 = await kernel.findAs(alice.id, "atom.get", "deploying service", 5, undefined, undefined, "all", { outside: inside.id }, { rankBudget });
      expect(part2.atoms.map(a => a.id)).toEqual([outHeading.id, outScattered.id]);
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR17 (E2) index road excludes exact hits from forms query (no double-charge starving near) while keeping mixed exact+form hits`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice@e2x.test", type: "atom.user" } });
      const openDir = await kernel.create({ parent_id: null, doc: { name: "OpenE2X", type: "atom.folder" } });
      await grantViewer(kernel, openDir, alice);
      const hiddenDir = await kernel.create({ parent_id: null, doc: { name: "HidE2X", type: "atom.folder" } });
      await makeClosed(kernel, hiddenDir);

      const mkMd = (parent: string, nameStr: string, text: string) => ({
        parent_id: parent,
        doc: {
          name: nameStr,
          type: "atom.file.markdown",
          content_type: "text/markdown",
          encoding: "utf-8",
          size: Buffer.byteLength(text, "utf8"),
          sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
          text,
        },
      });

      await kernel.transaction(async tx => {
        for (let i = 0; i < 1100; i++) {
          await tx.create({ parent_id: openDir.id, doc: { name: `pad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
        for (let i = 0; i < 60; i++) {
          await tx.create(mkMd(hiddenDir.id, `hid-${String(i).padStart(2, "0")}.md`, `secret deploying note ${i}`));
        }
      });
      const nearHit = await kernel.create({ parent_id: openDir.id, doc: { name: "Deployng", type: "atom" } });
      // Mixed query doc: one word exact ("deploying"), the other a form ("services").
      const mixedHit = await kernel.create(mkMd(openDir.id, "mix-note.md", "deploying multiple services safely"));

      const res = await withSearchBounds({ matchesMost: 100, placesMost: 0 }, () =>
        kernel.findAs(alice.id, "atom.get", "deploying", 10),
      );
      expect(res.atoms.map(a => [a.id, a.found])).toEqual([
        [mixedHit.id, "text"],
        [nearHit.id, "near"],
      ]);
      expect(res.more).toBe(false);

      const resMix = await withSearchBounds({ placesMost: 0 }, () =>
        kernel.findAs(alice.id, "atom.get", "deploying service", 10, undefined, undefined, "text"),
      );
      expect(resMix.atoms.map(a => a.id)).toContain(mixedHit.id);
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR1, SR6, SR7 parity across places and real index roads`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice-sr167", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "team-sr167", type: "atom.folder" } });
      const inside = await kernel.create({ parent_id: team.id, doc: { name: "inside-sr167", type: "atom.folder" } });
      const hidden = await kernel.create({ parent_id: null, doc: { name: "hidden-sr167", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      await makeClosed(kernel, hidden);

      // Seed > FIND_READS (1,000) visible padding atoms so `placesMost: 0` takes the real index road (never Fast Path A).
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 20; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `zpad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
      });

      const md = (parentId: string, fileName: string, text: string) =>
        kernel.create({
          parent_id: parentId,
          doc: {
            name: fileName,
            type: "atom.file.markdown",
            content_type: "text/markdown",
            encoding: "utf-8",
            size: Buffer.byteLength(text, "utf8"),
            sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
            text,
          },
        });

      const openQ = await md(team.id, "open-questions.md", "# Open\n\nStill undecided.");
      const openQQ = await md(team.id, "open--double.md", "Double separator test.");
      const dotEnv = await md(team.id, ".env", "ENV_FLAG=1");
      const dashOne = await md(team.id, "-dash.md", "Leading single dash.");
      const dashTwo = await md(team.id, "--two.md", "Leading double dash.");
      const dashOnly = await md(team.id, "a---b.md", "Triple dash name.");
      const recChg = await md(team.id, "the-record-of-changes.md", "History of edits.");
      const bud2026 = await md(team.id, "2026 budget.md", "Annual numbers.");
      const budNotes = await md(team.id, "budget notes.md", "We asked acme for the budget.");
      const budAcme = await md(team.id, "budget acme.md", "Supplier agreement.");
      const harborGuide = await md(team.id, "harbor guide.md", "all harbors and triggers");
      const failList = await md(team.id, "failure list.md", "Deployments of failures");
      const fails = await md(team.id, "failures.md", "Error codes list.");
      const trig = await md(team.id, "triggers.md", "List of failures and errors.");
      // Literal phrase older than reduced-only hit.
      const act = await md(team.id, "activity.md", "You can cancel a run at any time.");
      await Bun.sleep(5);
      const act2 = await md(team.id, "run-helper.md", "Cancel the run cleanly.");
      const hiddenExact = await md(hidden.id, "hidden-failurs.md", "failurs exact hidden text");
      expect(hiddenExact.id).toBeTruthy();

      // Exact + word form + near name in one query (outside) and no exact text inside (`first_in` per-part order, SR13).
      const sculptNearIn = await md(inside.id, "sculptng-in.md", "Inside typo file.");
      const sculptFormIn = await md(inside.id, "form-in.md", "We sculpted clay earlier.");
      const sculptNearOut = await md(team.id, "sculptng-out.md", "Outside typo file.");
      const sculptFormOut = await md(team.id, "form-out.md", "We sculpted marble earlier.");
      const sculptExactOut = await md(team.id, "exact-out.md", "Guide to sculpting stone.");

      // Only exact text is in an atom already found by name ("Further" in SR6).
      const carvingTitle = await md(team.id, "carving-title.md", "Notes about carving timber.");
      const carvingNear = await md(team.id, "carvng.md", "Near typo name.");
      const carvingForm = await md(team.id, "wood-notes.md", "We carved cedar panels.");

      // Words past the 8th are ignored (SR7).
      const eightWords = await md(
        team.id,
        "eight-words.md",
        "kestrel lantern mosaic orchard prism quartz summit velvet",
      );
      // Out-of-order short words (`< 3` chars each) stay excluded from SR1's fifth `words` name tier.
      await md(team.id, "x alpha b.md", "Short word probe note.");

      // Confirm `placesMost: 0` actually executes the index road (not Fast Path A).
      const indexCheck = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0 }, () => kernel.findAs(alice.id, "atom.get", "budget acme", 20)),
      );
      expect(indexCheck.work.statements).toBeGreaterThan(4);

      const both = async (q: string, within: "all" | "names" | "text" = "all") => {
        const direct = await kernel.findAs(alice.id, "atom.get", q, 20, undefined, undefined, within);
        const index = await withSearchBounds({ placesMost: 0 }, () =>
          kernel.findAs(alice.id, "atom.get", q, 20, undefined, undefined, within),
        );
        expect([q, "parity", direct.atoms.map(a => [a.id, a.found, a.matched]), direct.more]).toEqual([
          q,
          "parity",
          index.atoms.map(a => [a.id, a.found, a.matched]),
          index.more,
        ]);
        return direct;
      };

      // SR1: separators treated alike, `.env` & `env`, separator-only 1/2/3 chars preserved on both stores & roads.
      const rOpen = await both("open questions", "names");
      expect(rOpen.atoms.map(a => [a.id, a.matched])).toEqual([[openQ.id, [[0, 14]]]]);
      const rOpenPartial = await both("open ques", "names");
      expect(rOpenPartial.atoms.map(a => [a.id, a.matched])).toEqual([[openQ.id, [[0, 9]]]]);
      const rDouble = await both("open double", "names");
      expect(rDouble.atoms.map(a => [a.id, a.matched])).toEqual([[openQQ.id, [[0, 12]]]]);
      expect((await both(".env", "names")).atoms.map(a => a.id)).toEqual([dotEnv.id]);
      expect((await both("env", "names")).atoms.map(a => a.id)).toEqual([dotEnv.id]);
      expect((await both(".", "names")).atoms.map(a => a.id)).toContain(dotEnv.id);
      expect((await both("-", "names")).atoms.map(a => a.id)).toContain(dashOne.id);
      expect((await both("--", "names")).atoms.map(a => a.id)).toContain(dashTwo.id);
      expect((await both("---", "names")).atoms.map(a => a.id)).toEqual([dashOnly.id]);

      // SR1, SR6, SR7: fifth name tier `words` and non-matching name probes keep text/near hits on both roads.
      expect((await both("record changes", "names")).atoms.map(a => [a.id, a.found])).toEqual([[recChg.id, "name"]]);
      expect((await both("budget 2026", "names")).atoms.map(a => [a.id, a.found])).toEqual([[bud2026.id, "name"]]);
      const rTheBudget = (await both("the budget", "names")).atoms.map(a => a.id);
      expect(rTheBudget.slice(0, 2).sort()).toEqual([budAcme.id, bud2026.id].sort());
      expect(rTheBudget.slice(2)).toEqual([budNotes.id]);
      // SR1 direct checks: short-word-only queries skip `words`; repeated words count once.
      expect((await both("b x", "names")).atoms).toEqual([]);
      expect((await both("the budget budget", "names")).atoms.map(a => a.id)).toContain(bud2026.id);
      expect((await both("budget budget", "names")).atoms).toEqual([]);

      const rBudAcme = await both("budget acme", "all");
      expect(rBudAcme.atoms.map(a => [a.id, a.found])).toEqual([
        [budAcme.id, "name"],
        [budNotes.id, "text"],
      ]);
      expect(rBudAcme.more).toBe(false);

      const rHarbor = await both("harbor trigger", "all");
      expect(rHarbor.atoms.map(a => [a.id, a.found])).toEqual([[harborGuide.id, "text"]]);
      expect(rHarbor.more).toBe(false);

      const rDeployFail = await both("deploying failure", "all");
      expect(rDeployFail.atoms.map(a => [a.id, a.found])).toEqual([[failList.id, "text"]]);
      expect(rDeployFail.more).toBe(false);

      const rBudAcmee = await both("budget acmee", "names");
      expect(rBudAcmee.atoms.map(a => [a.id, a.found])).toEqual([[budAcme.id, "near"]]);

      // SR6: hidden exact hit does not count -> near precedes body forms.
      const rFailurs = await both("failurs", "all");
      expect(rFailurs.atoms.map(a => [a.id, a.found])).toEqual([
        [fails.id, "near"],
        [failList.id, "near"],
        [trig.id, "text"],
      ]);

      // SR6: exact text + word form + near name in one query -> exact, form, near.
      const rSculpt = await both("sculpting", "all");
      expect(rSculpt.atoms.map(a => a.found)).toEqual(["text", "text", "text", "near", "near"]);
      expect(rSculpt.atoms[0]!.id).toBe(sculptExactOut.id);
      expect(rSculpt.atoms.slice(1, 3).map(a => a.id).sort()).toEqual([sculptFormIn.id, sculptFormOut.id].sort());
      expect(rSculpt.atoms.slice(3, 5).map(a => a.id).sort()).toEqual([sculptNearIn.id, sculptNearOut.id].sort());

      // SR6 ("Further"): when the only exact text is already found by name, near precedes form.
      const rCarving = await both("carving", "all");
      expect(rCarving.atoms.map(a => [a.id, a.found])).toEqual([
        [carvingTitle.id, "name"],
        [carvingNear.id, "near"],
        [carvingForm.id, "text"],
      ]);

      // SR13: `first_in` decides order separately per part (inside: near -> form; outside: exact -> form -> near).
      const pInDirect = await kernel.findAs(alice.id, "atom.get", "sculpting", 20, undefined, undefined, "all", { under: inside.id });
      const pOutDirect = await kernel.findAs(alice.id, "atom.get", "sculpting", 20, undefined, undefined, "all", { outside: inside.id });
      expect(pInDirect.atoms.map(a => [a.id, a.found])).toEqual([
        [sculptNearIn.id, "near"],
        [sculptFormIn.id, "text"],
      ]);
      expect(pOutDirect.atoms.map(a => [a.id, a.found])).toEqual([
        [sculptExactOut.id, "text"],
        [sculptFormOut.id, "text"],
        [sculptNearOut.id, "near"],
      ]);
      const pInIdx = await withSearchBounds({ placesMost: 0 }, () =>
        kernel.findAs(alice.id, "atom.get", "sculpting", 20, undefined, undefined, "all", { under: inside.id }),
      );
      const pOutIdx = await withSearchBounds({ placesMost: 0 }, () =>
        kernel.findAs(alice.id, "atom.get", "sculpting", 20, undefined, undefined, "all", { outside: inside.id }),
      );
      expect(pInIdx.atoms.map(a => [a.id, a.found])).toEqual(pInDirect.atoms.map(a => [a.id, a.found]));
      expect(pOutIdx.atoms.map(a => [a.id, a.found])).toEqual(pOutDirect.atoms.map(a => [a.id, a.found]));

      // SR7: literal phrase beats newer reduced-only hit (exact order, not sorted).
      const rCancel = await both("cancel a run", "text");
      expect(rCancel.atoms.map(a => a.id)).toEqual([act.id, act2.id]);

      // SR7: atom holding first 8 content words but not the 9th is found on both roads.
      const rEight = await both("kestrel lantern mosaic orchard prism quartz summit velvet zephyr", "text");
      expect(rEight.atoms.map(a => a.id)).toEqual([eightWords.id]);
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR11 half-of-remaining bounds on words and near-before-forms keep later tiers running with more: true`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice-subb", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "team-subb", type: "atom.folder" } });
      const hidden = await kernel.create({ parent_id: null, doc: { name: "hidden-subb", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      await makeClosed(kernel, hidden);

      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 20; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `spad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
        for (let i = 0; i < 300; i++) {
          await tx.create({ parent_id: hidden.id, doc: { name: `invoice-${i}`, type: "atom" } });
          await tx.create({ parent_id: hidden.id, doc: { name: `settlementz-${i}`, type: "atom" } });
        }
      });
      const acmeDoc = await kernel.create({
        parent_id: team.id,
        doc: { name: "acme.md", type: "atom.file.markdown", text: "invoice for acme" },
      });
      const settleDoc = await kernel.create({
        parent_id: team.id,
        doc: { name: "claim.md", type: "atom.file.markdown", text: "we read the settlement report" },
      });

      const rInv = await withSearchBounds({ placesMost: 0, matchesMost: 200 }, () =>
        kernel.findAs(alice.id, "atom.get", "invoice acme", 20),
      );
      expect(rInv.atoms.map(a => a.id)).toContain(acmeDoc.id);
      expect(rInv.more).toBe(true);

      const rSet = await withSearchBounds({ placesMost: 0, matchesMost: 200 }, () =>
        kernel.findAs(alice.id, "atom.get", "settlements", 20),
      );
      expect(rSet.atoms.map(a => a.id)).toContain(settleDoc.id);
      expect(rSet.more).toBe(true);
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR1, SR6, SR7 deterministic 300-query random parity across places and real index roads`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice-rnd", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "team-rnd", type: "atom.folder" } });
      const hidden = await kernel.create({ parent_id: null, doc: { name: "hidden-rnd", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      await makeClosed(kernel, hidden);

      let seed = 0x51a7c3d9;
      const rand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

      const vocab = [
        "alpha", "beta", "budget", "harbor", "trigger", "deploy", "deploying",
        "failure", "cancel", "run", "running", "note", "open", "question",
        "record", "change", "cafe", "café", "Işık", "ogrenci", "2026", "acme",
        "b", "x", "in", "the", "of", "may", "it",
      ];
      const seps = [" ", "-", "_", ".", "--", "---"];
      const hiddenIds = new Set<string>();

      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 20; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `rpad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
        const oddNames = [
          ".env", "-dash.md", "--two.md", "a---b.md", "percent%name.md",
          'quote"name.md', "apos'name.md", "slash\\name.md", "Işık planı.md",
          "café--résumé.md", "b b b.md", "open--questions.md",
        ];
        for (const nm of oddNames) {
          await tx.create({
            parent_id: team.id,
            doc: { name: nm, type: "atom.file.markdown", text: `${pick(vocab)} ${pick(vocab)} ${pick(vocab)}` },
          });
        }
        for (let i = 0; i < 90; i++) {
          const nm = `${pick(vocab)}${pick(seps)}${pick(vocab)}${rand() < 0.4 ? pick(seps) + pick(vocab) : ""}${rand() < 0.3 ? ".md" : ""}`;
          const bodyWords = Array.from({ length: 2 + Math.floor(rand() * 8) }, () => pick(vocab)).join(" ");
          await tx.create({
            parent_id: team.id,
            doc: { name: nm, type: "atom.file.markdown", text: bodyWords },
          });
        }
        for (let i = 0; i < 30; i++) {
          const nm = `${pick(vocab)}${pick(seps)}${pick(vocab)}.md`;
          const bodyWords = Array.from({ length: 3 }, () => pick(vocab)).join(" ");
          const h = await tx.create({
            parent_id: hidden.id,
            doc: { name: nm, type: "atom.file.markdown", text: bodyWords },
          });
          hiddenIds.add(h.id);
        }
      });

      const modes: readonly SearchIn[] = ["all", "names", "text"];
      const typo = (w: string): string => {
        if (w.length < 4) return w;
        const arr = [...w];
        const i = 1 + Math.floor(rand() * (arr.length - 2));
        if (rand() < 0.5) [arr[i], arr[i + 1]] = [arr[i + 1]!, arr[i]!];
        else arr[i] = arr[i] === "z" ? "q" : "z";
        return arr.join("");
      };

      const fixedQueries = [".", "-", "--", "---", ".env", "b b b b b b b b", "may it", "budget acme", "harbor trigger"];
      for (let i = 0; i < 300; i++) {
        let q: string;
        if (i < fixedQueries.length) {
          q = fixedQueries[i]!;
        } else {
          const wc = 1 + Math.floor(rand() * 4);
          const ws = Array.from({ length: wc }, () => {
            const w = pick(vocab);
            return rand() < 0.2 ? typo(w) : w;
          });
          q = ws.join(rand() < 0.25 ? pick(seps) : " ");
        }
        const within = pick(modes);
        const direct = await kernel.findAs(alice.id, "atom.get", q, 20, undefined, undefined, within);
        const index = await withSearchBounds({ placesMost: 0 }, () =>
          kernel.findAs(alice.id, "atom.get", q, 20, undefined, undefined, within),
        );
        if (direct.partial === true) {
          // SR6: partial fallback runs on the places road only; the index road stays empty with `partial` absent.
          expect([q, within, index.atoms, "partial" in index]).toEqual([q, within, [], false]);
        } else {
          expect([q, within, direct.atoms.map(a => [a.id, a.found, a.matched]), direct.more]).toEqual([
            q,
            within,
            index.atoms.map(a => [a.id, a.found, a.matched]),
            index.more,
          ]);
        }
        const ids = direct.atoms.map(a => a.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const id of ids) expect(hiddenIds.has(id)).toBe(false);
      }
    } finally {
      await close();
    }
  }, 180_000);

  testFn(`${name}: SR6, SR16, SR17: extending a type, failurs, name/TF tie-breaks, budget edge cases, and hidden invariance`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice-sr16", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "team-sr16", type: "atom.folder" } });
      const hidden = await kernel.create({ parent_id: team.id, doc: { name: "hidden-sr16", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      await makeClosed(kernel, hidden);

      const md = (parent: string, nameStr: string, text: string) =>
        kernel.create({
          parent_id: parent,
          doc: {
            name: nameStr,
            type: "atom.file.markdown",
            content_type: "text/markdown",
            encoding: "utf-8",
            size: Buffer.byteLength(text, "utf8"),
            sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
            text,
          },
        });

      // Ensure `placesMost: 0` executes the real index road (not Fast Path A) across every check below.
      const skipFolder = await kernel.create({ parent_id: team.id, doc: { name: "skip-forms", type: "atom.folder" } });
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 20; i++) {
          await tx.create({ parent_id: skipFolder.id, doc: { name: `sfpad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
      });

      // 1. "extending a type": 3 exact hits in band 3 (proximity) + exact & newer form both in band 2 (phrase).
      const extExactB3a = await md(team.id, "ext-a.md", "Notes on extending a custom schema type.");
      await Bun.sleep(2);
      const extExactB3b = await md(team.id, "ext-b.md", "Guide for extending one base record type.");
      await Bun.sleep(2);
      const extExactB3c = await md(team.id, "ext-c.md", "Steps for extending the local model type.");
      await Bun.sleep(2);
      const extExactB2 = await md(team.id, "ext-exact2.md", "Docs covering extending type rules.");
      await Bun.sleep(2);
      // Created AFTER extExactB2 so exact-before-form cannot pass by newest-first.
      const extFormB2 = await md(team.id, "ext-form.md", "Docs covering extend type rules.");

      const checkBoth = async (q: string, limit: number, within: SearchIn = "all") => {
        const direct = await kernel.findAs(alice.id, "atom.get", q, limit, undefined, undefined, within);
        const index = await withSearchBounds({ placesMost: 0 }, () =>
          kernel.findAs(alice.id, "atom.get", q, limit, undefined, undefined, within),
        );
        expect([q, "parity", direct.atoms.map(a => [a.id, a.found, a.matched]), direct.more]).toEqual([
          q,
          "parity",
          index.atoms.map(a => [a.id, a.found, a.matched]),
          index.more,
        ]);
        return direct;
      };

      // Even when exact hits alone exceed limit (4 exact > limit 2), better-band form beats weaker-band exact,
      // and older same-band exact beats newer same-band form.
      const rExt = await checkBoth("extending a type", 2, "text");
      expect(rExt.atoms.map(a => a.id)).toEqual([extExactB2.id, extFormB2.id]);
      expect(rExt.more).toBe(true);
      const rExtAll = await checkBoth("extending a type", 10, "text");
      expect(rExtAll.atoms.slice(0, 2).map(a => a.id)).toEqual([extExactB2.id, extFormB2.id]);
      expect(new Set(rExtAll.atoms.slice(2).map(a => a.id))).toEqual(new Set([extExactB3a.id, extExactB3b.id, extExactB3c.id]));

      // 2. Exact-beyond-textCollectCap never re-emitted as a form hit on places road.
      const rExtCap = await withSearchBounds({ rankDocsMost: 1 }, () =>
        kernel.findAs(alice.id, "atom.get", "extending a type", 10, undefined, undefined, "text"),
      );
      const capIds = rExtCap.atoms.map(a => a.id);
      expect(new Set(capIds).size).toBe(capIds.length);
      expect(capIds.length).toBe(5);

      // 3. rankDocsMost: 2 with 2 exact body hits + 1 newer heading form hit -> exact hits come first (form unscored).
      const dBody1 = await md(team.id, "rb-body-1.md", "Deploying budget guide one.");
      await Bun.sleep(2);
      const dBody2 = await md(team.id, "rb-body-2.md", "Deploying budget guide two.");
      await Bun.sleep(2);
      const dHeadForm = await md(team.id, "rb-head-form.md", "## Deployment Budget\n\nNewer heading form.");
      const rDocCap = await withSearchBounds({ rankDocsMost: 2 }, () =>
        kernel.findAs(alice.id, "atom.get", "deploying budget", 10, undefined, undefined, "text"),
      );
      expect(rDocCap.atoms.map(a => a.id)).toEqual([dBody2.id, dBody1.id, dHeadForm.id]);

      // 4. Byte budget stops exact matches: all exact hits (scored then unscored) precede all word forms.
      const byteFolder = await kernel.create({ parent_id: team.id, doc: { name: "byte-cap", type: "atom.folder" } });
      const good0 = await md(byteFolder.id, "good-0.md", "# extending amberquartz\n\nHeading zero.");
      await Bun.sleep(2);
      const good1 = await md(byteFolder.id, "good-1.md", "# extending amberquartz\n\nHeading one.");
      await Bun.sleep(2);
      const good2 = await md(byteFolder.id, "good-2.md", "# extending amberquartz\n\nHeading two.");
      await Bun.sleep(2);
      const bigPad = "filler ".repeat(130_000);
      for (let i = 0; i < 4; i++) {
        await md(byteFolder.id, `form-${i}.md`, `extend ${"gap ".repeat(15)}amberquartz.`);
        await Bun.sleep(2);
      }
      const big0 = await md(byteFolder.id, "big-0.md", `# extending amberquartz\n\n${bigPad}`);
      await Bun.sleep(2);
      const big1 = await md(byteFolder.id, "big-1.md", `# extending amberquartz\n\n${bigPad}`);
      await Bun.sleep(2);
      const big2 = await md(byteFolder.id, "big-2.md", `# extending amberquartz\n\n${bigPad}`);
      const rByteDirect = await kernel.findAs(alice.id, "atom.get", "extending amberquartz", 5, undefined, undefined, "text", { under: byteFolder.id });
      const rByteIdx = await withSearchBounds({ placesMost: 0 }, () =>
        kernel.findAs(alice.id, "atom.get", "extending amberquartz", 5, undefined, undefined, "text"),
      );
      expect(rByteDirect.atoms.map(a => a.id)).toEqual([big2.id, big1.id, big0.id, good2.id, good1.id]);
      expect(rByteDirect.more).toBe(true);
      expect(rByteIdx.atoms.map(a => a.id)).toEqual([big2.id, big1.id, big0.id, good2.id, good1.id]);
      expect(rByteIdx.more).toBe(true);
      expect(good0.id).toBeTruthy();

      // 5. "failurs": hidden exact hit never counts -> near name precedes body forms on both roads.
      const failName = await md(team.id, "failures.md", "Unrelated body.");
      await md(team.id, "notes-trig.md", "This triggers a failure condition.");
      await md(hidden.id, "hidden-failurs.md", "failurs exact hidden text");
      const rFail = await checkBoth("failurs", 10, "all");
      expect(rFail.atoms.map(a => a.found)).toEqual(["near", "text"]);
      expect(rFail.atoms[0]!.id).toBe(failName.id);

      // 6. Tie-break inside same band & kind (winners created FIRST so plain newest-first fails):
      // query words in atom's own name > length-normalised TF > updated_at DESC.
      const padLong = "spacer ".repeat(120);
      const tfNameWin = await md(team.id, "cobalt-notes.md", `cobalt harbor ${padLong} notes.`);
      await Bun.sleep(2);
      const tfShortHigh = await md(team.id, "note-b.md", "cobalt harbor cobalt harbor cobalt harbor notes.");
      await Bun.sleep(2);
      const tfLongLow = await md(team.id, "note-a.md", `cobalt harbor ${padLong} notes.`);

      const rTie = await checkBoth("cobalt harbor", 10, "text");
      expect(rTie.atoms.map(a => a.id)).toEqual([tfNameWin.id, tfShortHigh.id, tfLongLow.id]);

      // 7. Hidden atom invariance: adding high-TF hidden doc leaves order and more unchanged.
      const before = await kernel.findAs(alice.id, "atom.get", "cobalt harbor", 10, undefined, undefined, "text");
      await md(hidden.id, "cobalt-harbor.md", "cobalt harbor ".repeat(20));
      const after = await kernel.findAs(alice.id, "atom.get", "cobalt harbor", 10, undefined, undefined, "text");
      expect(after.atoms.map(a => a.id)).toEqual(before.atoms.map(a => a.id));
      expect(after.more).toBe(before.more);

      // 8. Skip collecting forms when floor(rankBudget.docsLeft / 2) === 0 and scored exact hits already fill limit.
      await md(skipFolder.id, "sf-exact-1.md", "Deploying lantern one.");
      await md(skipFolder.id, "sf-exact-2.md", "Deploying lantern two.");
      await md(skipFolder.id, "sf-exact-3.md", "Deploying lantern three.");
      const workWithoutForms = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0, rankDocsMost: 2 }, () =>
          kernel.findAs(alice.id, "atom.get", "deploying lantern", 1, undefined, undefined, "text", { under: skipFolder.id }),
        ),
      );
      expect(workWithoutForms.work.statements).toBeGreaterThanOrEqual(4);
      await kernel.transaction(async tx => {
        for (let i = 0; i < 40; i++) {
          const text = `Deployment lantern note ${i}.`;
          await tx.create({
            parent_id: skipFolder.id,
            doc: {
              name: `sf-form-${i}.md`,
              type: "atom.file.markdown",
              content_type: "text/markdown",
              encoding: "utf-8",
              size: Buffer.byteLength(text, "utf8"),
              sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
              text,
            },
          });
        }
      });
      const workWithForms = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0, rankDocsMost: 2 }, () =>
          kernel.findAs(alice.id, "atom.get", "deploying lantern", 1, undefined, undefined, "text", { under: skipFolder.id }),
        ),
      );
      expect(workWithForms.work.rowsRead).toBe(workWithoutForms.work.rowsRead);
      expect(workWithForms.work.statements).toBe(workWithoutForms.work.statements);
      expect(workWithForms.result.more).toBe(true);
      // Sanity check: when docs remain in rankBudget, forms ARE collected (higher rowsRead).
      const workWithBudget = await withSearchWorkCounter(() =>
        withSearchBounds({ placesMost: 0, rankDocsMost: 100 }, () =>
          kernel.findAs(alice.id, "atom.get", "deploying lantern", 1, undefined, undefined, "text", { under: skipFolder.id }),
        ),
      );
      expect(workWithBudget.work.rowsRead).toBeGreaterThan(workWithForms.work.rowsRead);
    } finally {
      await close();
    }
  }, 60_000);

  testFn(`${name}: SR6, SR16, SR17, SC7 zero-hit partial fallback invariants across both roads`, async () => {
    const { kernel, close } = await open();
    try {
      await seedKernel(kernel);
      const users = (await kernel.byUrn("users"))!;
      const alice = await kernel.create({ parent_id: users.id, doc: { name: "alice-part", type: "atom.user" } });
      const team = await kernel.create({ parent_id: null, doc: { name: "team-part", type: "atom.folder" } });
      const sub = await kernel.create({ parent_id: team.id, doc: { name: "sub-part", type: "atom.folder" } });
      const hidden = await kernel.create({ parent_id: team.id, doc: { name: "hidden-part", type: "atom.folder" } });
      const hiddenRoot = await kernel.create({ parent_id: null, doc: { name: "hidden-root-part", type: "atom.folder" } });
      await grantViewer(kernel, team, alice);
      await makeClosed(kernel, hidden);
      await makeClosed(kernel, hiddenRoot);

      const md = (parent: string, nameStr: string, text: string) =>
        kernel.create({
          parent_id: parent,
          doc: {
            name: nameStr,
            type: "atom.file.markdown",
            content_type: "text/markdown",
            encoding: "utf-8",
            size: Buffer.byteLength(text, "utf8"),
            sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
            text,
          },
        });

      // Ensure `placesMost: 0` runs the real index road.
      await kernel.transaction(async tx => {
        for (let i = 0; i < FIND_READS + 20; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `ppad-${String(i).padStart(4, "0")}`, type: "atom" } });
        }
      });

      const docFour = await md(sub.id, "backup-runbook.md", "## Offline schedule\n\nTest restore drills weekly.");
      await Bun.sleep(2);
      const docThreeHigh = await md(sub.id, "notes-a.md", "## Offline backup\n\nKeep offline backup schedule ready.");
      await Bun.sleep(2);
      const docThreeLow = await md(sub.id, "notes-b.md", "Keep offline and backup plus restore ready.");
      await Bun.sleep(2);
      const docTwo = await md(sub.id, "notes-two.md", "Only offline backup here.");
      await Bun.sleep(2);
      const docNameOnly = await md(team.id, "offline-backup-schedule.md", "Unrelated body text.");

      const checkDirect = async (q: string, within: SearchIn = "all", under?: string, from?: string) => {
        const scope = under !== undefined ? { under } : undefined;
        return await kernel.findAs(alice.id, "atom.get", q, 10, undefined, from, within, scope);
      };

      const checkIndexEmpty = async (q: string, within: SearchIn = "all") => {
        const index = await withSearchBounds({ placesMost: 0 }, () =>
          kernel.findAs(alice.id, "atom.get", q, 10, undefined, undefined, within),
        );
        expect([q, within, "index-no-partial", index.atoms, "partial" in index]).toEqual([
          q,
          within,
          "index-no-partial",
          [],
          false,
        ]);
        return index;
      };

      // 1. 1- and 2-word queries (and repeated words collapsing to < 3 distinct words) stay empty with `partial` ABSENT.
      const rOne = await checkDirect("missingword", "all");
      expect(rOne.atoms).toEqual([]);
      expect("partial" in rOne).toBe(false);
      const rTwo = await checkDirect("offline missingword", "all");
      expect(rTwo.atoms).toEqual([]);
      expect("partial" in rTwo).toBe(false);
      // Function words dropped before counting N: "the offline of a missingword" -> N = 2 -> empty.
      const rTwoFunc = await checkDirect("the offline of a missingword", "all");
      expect(rTwoFunc.atoms).toEqual([]);
      expect("partial" in rTwoFunc).toBe(false);
      // Distinct words counted: "offline offline missingword" -> N = 2 -> empty.
      const rDup = await checkDirect("offline offline missingword", "all");
      expect(rDup.atoms).toEqual([]);
      expect("partial" in rDup).toBe(false);

      // 2. N = 5 -> need = max(2, ceil(5 / 2)) = 3, name + text counted together, ordered by more matched words then SR16.
      const rFive = await checkDirect("offline backup schedule restore playbook", "all");
      expect(rFive.partial).toBe(true);
      expect(rFive.atoms.map(a => a.id)).toEqual([docFour.id, docThreeHigh.id, docThreeLow.id, docNameOnly.id]);
      expect(rFive.atoms.some(a => a.id === docTwo.id)).toBe(false);
      const nameHit = rFive.atoms.find(a => a.id === docNameOnly.id)!;
      expect(nameHit.found).toBe("name");
      expect(nameHit.matched.map(([s, e]) => nameHit.name.slice(s, e))).toEqual(["offline", "backup", "schedule"]);
      // Index road runs NO partial fallback (`atoms: []`, `partial` absent).
      await checkIndexEmpty("offline backup schedule restore playbook", "all");

      // 3. `in: "names"` (name-only), `in: "text"` (text-only), `{ under }`, and Fast Path A small folder in a large store.
      const rNames = await checkDirect("offline backup schedule restore playbook", "names");
      expect(rNames.partial).toBe(true);
      expect(rNames.atoms.map(a => [a.id, a.found])).toEqual([[docNameOnly.id, "name"]]);
      expect(rNames.atoms[0]!.matched.map(([s, e]) => rNames.atoms[0]!.name.slice(s, e))).toEqual(["offline", "backup", "schedule"]);
      const rText = await checkDirect("offline backup schedule restore playbook", "text");
      expect(rText.partial).toBe(true);
      // All three hold 3 body words: docThreeHigh is band 0 (heading); docFour and docThreeLow are band 3 (docFour shorter -> higher BM25 TF).
      expect(rText.atoms.map(a => a.id)).toEqual([docThreeHigh.id, docFour.id, docThreeLow.id]);
      const rUnder = await checkDirect("offline backup schedule restore playbook", "all", sub.id);
      expect(rUnder.partial).toBe(true);
      expect(rUnder.atoms.map(a => a.id)).toEqual([docFour.id, docThreeHigh.id, docThreeLow.id]);
      const rFastPathA = await withSearchBounds({ placesMost: 0 }, () =>
        kernel.findAs(alice.id, "atom.get", "offline backup schedule restore playbook", 10, undefined, undefined, "all", { under: sub.id }),
      );
      expect(rFastPathA.partial).toBe(true);
      expect(rFastPathA.atoms.map(a => a.id)).toEqual([docFour.id, docThreeHigh.id, docThreeLow.id]);

      // 4. Never runs when ANY visible hit matches (full match omits `partial`).
      const rFull = await checkDirect("offline backup schedule", "all");
      expect("partial" in rFull).toBe(false);
      expect(rFull.atoms.length).toBeGreaterThan(0);

      // 5. Half-typed last word: >= 3 cp prefix matches in full; 1-2 cp whole word only keeps partial fallback.
      const rPrefix = await checkDirect("offline backup sched", "text");
      expect("partial" in rPrefix).toBe(false);
      expect(rPrefix.atoms.length).toBeGreaterThan(0);
      const rShort = await checkDirect("offline backup sc", "text");
      expect(rShort.partial).toBe(true);

      // 6. Hidden atoms change neither rows, nor `partial`, nor `more` (and closed roots change zero statements too).
      const qHidden = "offline backup schedule restore playbook";
      const qHiddenOnly = "nonexistentone nonexistenttwo nonexistentthree";
      const measureDirect = (q: string) =>
        withSearchWorkCounter(() => kernel.findAs(alice.id, "atom.get", q, 10, undefined, undefined, "all"));
      const beforeRoot = await measureDirect(qHidden);
      const beforeZero = await measureDirect(qHiddenOnly);
      await md(hiddenRoot.id, "hidden-root-all-words.md", qHidden);
      await md(hiddenRoot.id, "hidden-root-zero.md", qHiddenOnly);
      const afterRoot = await measureDirect(qHidden);
      const afterZero = await measureDirect(qHiddenOnly);
      // Closed root must not stop partial fallback or change statement counts.
      expect(afterRoot.result.atoms.map(a => a.id)).toEqual(beforeRoot.result.atoms.map(a => a.id));
      expect(afterRoot.result.partial).toBe(beforeRoot.result.partial);
      expect(afterRoot.result.more).toBe(beforeRoot.result.more);
      expect(afterRoot.work.statements).toBe(beforeRoot.work.statements);
      // Closed root must not start partial fallback or change statement counts.
      expect(afterZero.result.atoms).toEqual([]);
      expect("partial" in afterZero.result).toBe(false);
      expect(afterZero.result.more).toBe(beforeZero.result.more);
      expect(afterZero.work.statements).toBe(beforeZero.work.statements);
      // Closed subfolder inside a readable root changes neither rows, nor `partial`, nor `more`.
      await md(hidden.id, "hidden-all-words.md", qHidden);
      const afterSub = await measureDirect(qHidden);
      expect(afterSub.result.atoms.map(a => a.id)).toEqual(beforeRoot.result.atoms.map(a => a.id));
      expect(afterSub.result.partial).toBe(beforeRoot.result.partial);
      expect(afterSub.result.more).toBe(beforeRoot.result.more);

      // 7. Respects remaining shared budget (`rankDocsMost: 1` sets `more: true`).
      const rBudget = await withSearchBounds({ rankDocsMost: 1 }, () =>
        kernel.findAs(alice.id, "atom.get", qHidden, 10, undefined, undefined, "text"),
      );
      expect(rBudget.more).toBe(true);

      // 8. Word forms apply in text only (never in names), and own-directory atoms win ties.
      const formBody = await md(team.id, "form-body.md", "We deployed twice and kformsched drills.");
      const formName = await md(team.id, "deployed-kformsched.md", "Unrelated filler text.");
      const rFormPart = await checkDirect("deploying kformsched kformmiss", "all");
      expect(rFormPart.partial).toBe(true);
      expect(rFormPart.atoms.map(a => a.id)).toEqual([formBody.id]);
      expect(rFormPart.atoms.some(a => a.id === formName.id)).toBe(false);

      const aliceDir = await kernel.create({ parent_id: team.id, doc: { name: "alice-own-part", type: "atom.folder" } });
      const ownOld = await md(aliceDir.id, "own-tie.md", "kowntiealpha kowntiebeta kowntiegamma filler.");
      await Bun.sleep(2);
      const otherNew = await md(team.id, "other-tie.md", "kowntiealpha kowntiebeta kowntiegamma filler.");
      const rOwn = await checkDirect("kowntiealpha kowntiebeta kowntiegamma kowntiedelta kowntieeps", "text", undefined, aliceDir.id);
      expect(rOwn.partial).toBe(true);
      expect(rOwn.atoms.map(a => a.id)).toEqual([ownOld.id, otherNew.id]);

      // 9. More than 100 qualifying candidates still read top 100 docs, placing the 4-of-5 target first with `more: true`.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 150; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `k1-${i}.md`, type: "atom.file.text", text: "konealpha konebeta konegamma filler" } });
        }
      });
      const k1Target = await md(team.id, "k1-target.md", "konealpha konebeta konegamma konedelta");
      const rK1 = await checkDirect("konealpha konebeta konegamma konedelta koneeps", "all");
      expect(rK1.partial).toBe(true);
      expect(rK1.more).toBe(true);
      expect(rK1.atoms[0]?.id).toBe(k1Target.id);

      // 10. Pre-sorting chooses more distinct known words before own directory; a word in both name and text counts once.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 100; i++) {
          await tx.create({ parent_id: aliceDir.id, doc: { name: `k2-${i}.md`, type: "atom.file.text", text: "ktwoalpha filler" } });
        }
      });
      const k2Target = await md(team.id, "k2-target.md", "ktwoalpha ktwobeta ktwogamma ktwodelta");
      const rK2 = await checkDirect("ktwoalpha ktwobeta ktwogamma ktwodelta ktwoeps", "all", undefined, aliceDir.id);
      expect(rK2.partial).toBe(true);
      expect(rK2.more).toBe(false);
      expect(rK2.atoms.map(a => a.id)).toEqual([k2Target.id]);
      const k2SameWord = await md(team.id, "ktwosame-a.md", "ktwosamea filler");
      const k2TwoWords = await md(team.id, "k2-two.md", "ktwosamea ktwosameb filler");
      const rK2Distinct = await checkDirect("ktwosamea ktwosameb ktwosamec", "all");
      expect(rK2Distinct.atoms.map(a => a.id)).toEqual([k2TwoWords.id]);
      expect(rK2Distinct.atoms.some(a => a.id === k2SameWord.id)).toBe(false);

      // 11. Candidates holding fewer than `need` words across all unique query words are dropped before reading docs.
      const k3Target = await md(team.id, "k3-target.md", "kthschedule kthab kthcd");
      await Bun.sleep(2);
      await kernel.transaction(async tx => {
        for (let i = 0; i < 120; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `kthab kthcd ${i}`, type: "atom.folder" } });
        }
      });
      const rK3 = await checkDirect("kthab kthcd kthschedule kthplaybook kthcalendar", "all");
      expect(rK3.partial).toBe(true);
      expect(rK3.more).toBe(false);
      expect(rK3.atoms.map(a => a.id)).toEqual([k3Target.id]);

      // 12. 100 notes holding two non-target words do not crowd out the single 3-of-5 target (`more: false`).
      const k1bTarget = await md(team.id, "k1b-target.md", "k1bsched k1bab k1bcd");
      await kernel.transaction(async tx => {
        for (let i = 0; i < 100; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `k1b-${i}.md`, type: "atom.file.text", text: "k1bplay k1bcal" } });
        }
      });
      const rK1b = await checkDirect("k1bab k1bcd k1bsched k1bplay k1bcal", "all");
      expect(rK1b.partial).toBe(true);
      expect(rK1b.more).toBe(false);
      expect(rK1b.atoms.map(a => a.id)).toEqual([k1bTarget.id]);

      // 13. 101 notes holding only 1 word in name and filler text cannot reach `need` -> empty, `more: false`.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 101; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `kledger ${i}`, type: "atom.file.text", text: "lorem" } });
        }
      });
      const rK1c = await checkDirect("kledger kxylo kquux", "all");
      expect(rK1c.atoms).toEqual([]);
      expect(rK1c.more).toBe(false);
      expect("partial" in rK1c).toBe(false);

      // 14. 101 textless folders holding 1 word in name cannot reach `need` -> empty, `more: false`.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 101; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `kfourreport ${i}`, type: "atom.folder" } });
        }
      });
      const rK4 = await checkDirect("kfourreport kfourxylo kfourquux", "all");
      expect(rK4.atoms).toEqual([]);
      expect(rK4.more).toBe(false);
      expect("partial" in rK4).toBe(false);

      // 15. Filtered `auto` mode skips rows already checked by full tiers so `filteredOut` is never double-counted.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 2600; i++) {
          await tx.create({ parent_id: team.id, doc: { name: `kvel kharb kalp ${i}`, type: "atom.folder" } });
        }
      });
      const velNote = await md(team.id, "kvel-note.md", "kvel kharb");
      const rVelAuto = await kernel.findAs(alice.id, "atom.get", "kvel kharb kalp", 10, undefined, undefined, "all", undefined, {
        type: "atom.file.markdown",
      });
      const rVelOnly = await kernel.findAs(alice.id, "atom.get", "kvel kharb kalp", 10, undefined, undefined, "all", undefined, {
        type: "atom.file.markdown",
        partial: "only",
      });
      expect(rVelAuto.partial).toBe(true);
      expect(rVelAuto.more).toBe(false);
      expect(rVelAuto.atoms.map(a => a.id)).toEqual([velNote.id]);
      expect(rVelOnly.partial).toBe(true);
      expect(rVelOnly.more).toBe(false);
      expect(rVelOnly.atoms.map(a => a.id)).toEqual([velNote.id]);
    } finally {
      await close();
    }
  }, 60_000);
}
