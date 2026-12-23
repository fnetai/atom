// FL13, SH21, DI14, #297: build-time Bun macro that compiles built-in `@avioos/editor` into
// code-split ESM bundles (`--splitting`), verifies both the 512 KiB gzipped archive cap AND
// the 64 KiB gzipped read-mode Markdown cap (with zero CodeMirror loaded while reading),
// packs it into a byte-deterministic `.tgz` archive, and embeds a strictly data-only manifest.
//
// `Bun.build()` cannot run directly inside a Bun macro, so this macro invokes
// `Bun.spawnSync([process.execPath, "build", ...])` as specified by FL13.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  builtinPinDigest,
  checkBuiltinPins,
  packDeterministicTgz,
  type BuiltinPinEntry,
  type PackFile,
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
  readonly readBytesGz: number;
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

/** FL13, FL16, DI14 (#297): single built-in `@avioos/editor` archive (`<= 512 KiB` gz; reading load `<= 64 KiB` gz). */
const BUILTIN_APP_DIRS = ["editor"] as const;
export const BUILTIN_ARCHIVE_BUDGET = 512 * 1024;
export const BUILTIN_READ_BUDGET = 64 * 1024;

const STATIC_IMPORT_RE = /(?:import|export)(?:[\s{*][^"'`]*?from\s*|\s*)["']\.\/([^"'`]+\.js)["']/g;
const READ_MD_IMPORT_RE = /import\(\s*["']\.\/(read-markdown-[^"'`]+\.js)["']\s*\)/;
const READ_STRUCTURED_IMPORT_RE = /import\(\s*["']\.\/(read-structured-[^"'`]+\.js)["']\s*\)/;

function walkReadClosure(jsFiles: Map<string, Uint8Array<ArrayBuffer>>, roots: readonly string[]): number {
  const visited = new Set<string>();
  const queue = [...roots];
  let totalGz = 0;
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (visited.has(name)) continue;
    visited.add(name);
    if (name.startsWith("edit-") || name.startsWith("lang-")) {
      throw new Error(`builtin-macro: read-mode chunk graph unexpectedly pulled in editor chunk '${name}'`);
    }
    const bytes = jsFiles.get(name);
    if (!bytes) throw new Error(`builtin-macro: missing imported chunk '${name}'`);
    const src = new TextDecoder().decode(bytes);
    if (src.includes("cm-editor") || src.includes("cm-scroller")) {
      throw new Error(`builtin-macro: read-mode chunk '${name}' must not bundle CodeMirror`);
    }
    totalGz += Bun.gzipSync(bytes, { level: 9 }).byteLength;
    STATIC_IMPORT_RE.lastIndex = 0;
    for (let m = STATIC_IMPORT_RE.exec(src); m !== null; m = STATIC_IMPORT_RE.exec(src)) {
      const dep = m[1]!;
      if (!visited.has(dep)) queue.push(dep);
    }
  }
  return totalGz;
}

/** Computes the exact gzipped bytes loaded when reading Markdown (`index.js` + `read-markdown` static closure). */
function measureReadMarkdownBudget(jsFiles: Map<string, Uint8Array<ArrayBuffer>>, entryName: string): number {
  const entryBytes = jsFiles.get(entryName);
  if (!entryBytes) throw new Error(`builtin-macro: missing entry '${entryName}'`);
  const entrySrc = new TextDecoder().decode(entryBytes);
  const readMdMatch = READ_MD_IMPORT_RE.exec(entrySrc);
  if (readMdMatch === null) {
    throw new Error(`builtin-macro: entry '${entryName}' missing dynamic import for read-markdown chunk`);
  }
  const readStructuredMatch = READ_STRUCTURED_IMPORT_RE.exec(entrySrc);
  if (readStructuredMatch === null) {
    throw new Error(`builtin-macro: entry '${entryName}' missing dynamic import for read-structured chunk`);
  }
  // Verify structured read path also stays free of CodeMirror and within budget.
  const structuredGz = walkReadClosure(jsFiles, [entryName, readStructuredMatch[1]!]);
  if (structuredGz > BUILTIN_READ_BUDGET) {
    throw new Error(
      `builtin-macro: structured read-mode load (${structuredGz} bytes gz) exceeds ${BUILTIN_READ_BUDGET} byte budget`,
    );
  }
  return walkReadClosure(jsFiles, [entryName, readMdMatch[1]!]);
}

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

    const outDir = mkdtempSync(join(tmpdir(), `avioos-builtin-${dirName}-`));
    let files: PackFile[];
    let readBytesGz: number;
    try {
      const built = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "build",
          "--splitting",
          "--target=browser",
          "--format=esm",
          "--minify",
          "--entry-naming=[name].js",
          "--chunk-naming=[name]-[hash].js",
          "--outdir",
          outDir,
          entrySrc,
        ],
        {
          cwd: repoRoot,
          env: { PATH: process.env.PATH ?? "" },
          stdout: "pipe",
          stderr: "pipe",
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      if (built.exitCode !== 0) {
        throw new Error(`builtin-macro: failed to build apps/${dirName}: ${built.stderr.toString()}`);
      }

      const jsNames = readdirSync(outDir)
        .filter(n => n.endsWith(".js"))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const jsMap = new Map<string, Uint8Array<ArrayBuffer>>();
      files = [];
      for (const name of jsNames) {
        const bytes = new Uint8Array(readFileSync(join(outDir, name)));
        jsMap.set(name, bytes);
        files.push({ path: `package/${name}`, content: bytes });
      }
      readBytesGz = measureReadMarkdownBudget(jsMap, meta.entry);
      if (readBytesGz > BUILTIN_READ_BUDGET) {
        throw new Error(
          `builtin-macro: @avioos/${meta.name} read-mode load (${readBytesGz} bytes gz) exceeds ${BUILTIN_READ_BUDGET} byte budget`,
        );
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }

    const iconBytes = new Uint8Array(readFileSync(iconSrc));
    files.push({ path: `package/${meta.icon}`, content: iconBytes });
    const licensesSrc = join(appDir, "THIRD_PARTY_LICENSES.txt");
    if (existsSync(licensesSrc)) {
      files.push({ path: "package/THIRD_PARTY_LICENSES.txt", content: new Uint8Array(readFileSync(licensesSrc)) });
    }
    const packed = packDeterministicTgz(files);

    if (packed.size > BUILTIN_ARCHIVE_BUDGET) {
      throw new Error(
        `builtin-macro: @avioos/${meta.name} archive (${packed.size} bytes) exceeds ${BUILTIN_ARCHIVE_BUDGET} byte DI14 budget`,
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
      readBytesGz,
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
