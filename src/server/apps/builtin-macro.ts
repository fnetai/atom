// FL13, SH21, DI14: build-time Bun macro that compiles built-in `@avioos/*` apps into
// self-contained ESM bundles, packs each into a byte-deterministic `.tgz` archive, checks
// DI14 size budgets, and returns a strictly data-only manifest embedded inside `avioos`.
//
// `Bun.build()` cannot run directly inside a Bun macro, so this macro invokes
// `Bun.spawnSync([process.execPath, "build", ...])` as specified by FL13.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  builtinPinDigest,
  checkBuiltinPins,
  packDeterministicTgz,
  type BuiltinPinEntry,
} from "./builtin-pack";
import { appSaid, type Ask } from "./said";

export interface BuiltinAppSpec {
  readonly name: string;
  readonly version: string;
  readonly entry: string;
  readonly icon: string;
  readonly opens: readonly string[];
  readonly asks: readonly Ask[];
  readonly defaults: readonly string[];
  readonly digest: string;
  readonly manifestDigest: string;
  readonly size: number;
  readonly count: number;
  readonly archiveBase64: string;
}

interface RawAppManifest {
  name: string;
  version: string;
  entry: string;
  icon: string;
  opens: string[];
  asks: Ask[];
  defaults: string[];
}

/** FL13, FL16, DI14: gzipped archive budgets per built-in app (`<= 64 KiB` for Text/JSON/YAML, `<= 512 KiB` for Markdown). */
const BUILTIN_APP_DIRS = ["text", "json", "yaml", "markdown"] as const;
const ARCHIVE_BUDGET: Record<(typeof BUILTIN_APP_DIRS)[number], number> = {
  text: 64 * 1024,
  json: 64 * 1024,
  yaml: 64 * 1024,
  markdown: 512 * 1024,
};

/** Compiles and packs all built-in `@avioos/*` apps without comparing against the committed pin fixture. */
export function compileBuiltinApps(repoRoot: string = resolve(import.meta.dir, "..", "..", "..")): BuiltinAppSpec[] {
  const specs: BuiltinAppSpec[] = [];

  for (const dirName of BUILTIN_APP_DIRS) {
    const appDir = join(repoRoot, "apps", dirName);
    const meta = JSON.parse(readFileSync(join(appDir, "app.json"), "utf8")) as RawAppManifest;
    if (meta.name !== dirName) {
      throw new Error(`builtin-macro: apps/${dirName}/app.json name '${meta.name}' must match folder '${dirName}'`);
    }
    appSaid({ app: { entry: meta.entry, opens: meta.opens, asks: meta.asks, icon: meta.icon } });
    const entrySrc = join(appDir, "index.ts");
    const iconSrc = join(appDir, "icon.svg");

    const built = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "build",
        "--target=browser",
        "--format=esm",
        "--minify",
        entrySrc,
      ],
      {
        cwd: repoRoot,
        env: { PATH: process.env.PATH ?? "" },
        stdout: "pipe",
        stderr: "pipe",
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    if (built.exitCode !== 0) {
      throw new Error(`builtin-macro: failed to build apps/${dirName}: ${built.stderr.toString()}`);
    }

    const bundleBytes = new Uint8Array(built.stdout);
    const iconBytes = new Uint8Array(readFileSync(iconSrc));
    const files = [
      { path: `package/${meta.entry}`, content: bundleBytes },
      { path: `package/${meta.icon}`, content: iconBytes },
    ];
    const licensesSrc = join(appDir, "THIRD_PARTY_LICENSES.txt");
    if (existsSync(licensesSrc)) {
      files.push({ path: "package/THIRD_PARTY_LICENSES.txt", content: new Uint8Array(readFileSync(licensesSrc)) });
    }
    const packed = packDeterministicTgz(files);

    const budget = ARCHIVE_BUDGET[dirName];
    if (packed.size > budget) {
      throw new Error(
        `builtin-macro: @avioos/${meta.name} archive (${packed.size} bytes) exceeds ${budget} byte DI14 budget`,
      );
    }

    const base = {
      name: meta.name,
      version: meta.version,
      entry: meta.entry,
      icon: meta.icon,
      opens: [...meta.opens],
      asks: [...meta.asks],
      defaults: [...meta.defaults],
      digest: packed.digest,
    };

    specs.push({
      ...base,
      manifestDigest: builtinPinDigest(base),
      size: packed.size,
      count: packed.count,
      archiveBase64: Buffer.from(packed.bytes).toString("base64"),
    });
  }

  return specs;
}

/**
 * FL13, FL14, SH21: build-time macro entry point invoked during `bun build --compile` (and source runs).
 * Verifies every compiled built-in app's archive and manifest digest against
 * `src/server/fixtures/builtin-apps.json` so every build host (release, dev-release, Dockerfile)
 * catches unbumped changes or cross-OS drift at compile time.
 */
export function buildBuiltinManifest(): readonly BuiltinAppSpec[] {
  const repoRoot = resolve(import.meta.dir, "..", "..", "..");
  const specs = compileBuiltinApps(repoRoot);
  const pinsPath = join(repoRoot, "src/server/fixtures/builtin-apps.json");
  const pins = JSON.parse(readFileSync(pinsPath, "utf8")) as Record<string, BuiltinPinEntry | string>;
  checkBuiltinPins(specs, pins);
  return specs;
}
