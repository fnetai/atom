// Shared helper for tests that build Atom as a single compiled binary (`bun run build`),
// reading flags from `package.json` so test builds never drift from the shipped command.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/** Builds Atom's compiled binary into `outfile` using the exact flags in `package.json`'s `build` script. */
export function buildProgram(outfile: string, opts: { metafile?: string } = {}): void {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: { build: string } };
  const script = pkg.scripts.build.split(" ");
  if (script[0] !== "bun" || script.at(-2) !== "--outfile" || script.at(-1) !== "avioos") {
    throw new Error(`Unexpected package.json build script: ${pkg.scripts.build}`);
  }
  const args = [...script.slice(1, -1), outfile];
  if (opts.metafile !== undefined) args.push(`--metafile=${opts.metafile}`);
  const built = Bun.spawnSync([process.execPath, ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (built.exitCode !== 0) {
    throw new Error(`The build failed: ${built.stderr.toString()}`);
  }
}
