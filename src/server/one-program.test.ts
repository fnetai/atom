// SH21 (the-shell-and-its-apps.md): Atom built as one program (`bun run build`) starts in a
// folder that holds nothing of the repository: the seed and the shell are inside it, and a
// flow's process, which Atom starts as `bun`, is the program itself.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
let folder: string;
let program: string;
let atom: ReturnType<typeof Bun.spawn> | undefined;
let origin: string;
const said: string[] = [];

/** Reads what the program writes until a line says where it listens. */
async function listening(out: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const piece of out) {
    text += decoder.decode(piece, { stream: true });
    said.push(...text.split("\n").slice(0, -1));
    text = text.slice(text.lastIndexOf("\n") + 1);
    const line = said.find(line => line.startsWith("atom: listening on "));
    if (line !== undefined) return line.slice("atom: listening on ".length).split(", ")[0]!;
  }
  throw new Error(`Atom ended before it listened: ${said.join("\n")}`);
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "atom-one-"));
  program = join(folder, "atom");
  const built = Bun.spawnSync([process.execPath, "run", "build", "--outfile", program], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(`The build failed: ${built.stderr.toString()}`);
  // Started from a folder of its own, with nothing of the repository's environment: what it reads is inside it.
  atom = Bun.spawn([program], {
    cwd: folder,
    env: { ATOM_STORE: join(folder, "atom.db"), ATOM_KEY_FILE: join(folder, "atom.key"), ATOM_PORT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    origin = new URL(await listening(atom.stdout as ReadableStream<Uint8Array>)).origin;
  } catch (error) {
    throw new Error(`${(error as Error).message}\n${await new Response(atom.stderr as ReadableStream<Uint8Array>).text()}`);
  }
}, 120_000);

afterAll(async () => {
  atom?.kill("SIGTERM");
  await atom?.exited;
  rmSync(folder, { recursive: true, force: true });
});

describe("SH21 Atom as one program", () => {
  test("SH21 it starts with nothing beside it and loads the seed it holds", async () => {
    expect(said.some(line => /^atom: the seed: \d+ atoms made/.test(line))).toBe(true);
    const health = await fetch(`${origin}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ up: true, store: true });
  });

  test("SH21 it answers the shell and the shell's files it holds", async () => {
    const page = await fetch(`${origin}/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    const files = [...html.matchAll(/\/shell\/[a-z0-9-]+\.[0-9a-f]{16}\.[a-z]+/g)].map(found => found[0]);
    expect(files.length).toBeGreaterThan(0);
    for (const file of new Set(files)) {
      const answer = await fetch(`${origin}${file}`);
      expect(answer.status).toBe(200);
      expect((await answer.bytes()).length).toBeGreaterThan(0);
    }
  });

  test("SH21 started as a flow's process is, it is bun and runs the file it is given", () => {
    const file = join(folder, "said.mjs");
    writeFileSync(file, "console.log(typeof Bun, process.argv.length);");
    const ran = Bun.spawnSync([program, "--no-install", "--no-env-file", file], { cwd: folder, env: { HOME: folder, BUN_BE_BUN: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdout: "pipe", stderr: "pipe" });
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout.toString().trim()).toBe("object 2");
  });
});
