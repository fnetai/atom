#!/usr/bin/env bun
// #188: Maintainer cleanup utility for stale macOS LaunchServices registrations of
// `com.avioos.avioos` and `com.avioos.avioos.notify` (left behind by older test runs).
// Dry-run by default; pass `--apply` to unregister stale paths, garbage-collect LaunchServices,
// and re-register the installed `avioos.app` and nested `Contents/Helpers/avioos-notify.app`.
//
// Usage:
//   bun scripts/macos/clean-launchservices.ts [--keep ~/Applications/avioos.app] [--apply | --check | --expect-none]

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const TARGET_IDS = new Set(["com.avioos.avioos", "com.avioos.avioos.notify"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function parseLaunchServicesBundlePaths(dumpText: string): Array<{ bundleId: string; path: string }> {
  const found: Array<{ bundleId: string; path: string }> = [];
  const seen = new Set<string>();
  const blocks = dumpText.split(/\n-{4,}\n/);
  for (const block of blocks) {
    if (!/^bundle id:/m.test(block)) continue;
    const idMatch = /^identifier:\s*([^\s(]+)/m.exec(block);
    if (!idMatch || !TARGET_IDS.has(idMatch[1]!)) continue;
    const pathMatch = /^path:\s*(.+?)(?:\s+\(0x[0-9a-f]+\))?\s*$/m.exec(block);
    if (!pathMatch) continue;
    const path = pathMatch[1]!.trim();
    if (!path.startsWith("/") || CONTROL_CHAR_RE.test(path)) continue;
    const key = `${idMatch[1]!}::${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ bundleId: idMatch[1]!, path });
  }
  return found;
}

function normalizePath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isRealDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

export interface LaunchServicesEntry {
  bundleId: string;
  path: string;
}

export interface StaleLaunchServicesReport {
  keepApp: string;
  entries: LaunchServicesEntry[];
  stale: LaunchServicesEntry[];
}

export function checkLaunchServices(options: { keepApp?: string; dumpText?: string; expectNone?: boolean } = {}): StaleLaunchServicesReport {
  const keepApp = options.keepApp ?? join(homedir(), "Applications", "avioos.app");
  const keepAbs = resolve(keepApp);
  if (!options.expectNone && basename(keepAbs) !== "avioos.app") {
    throw new Error(`--keep must point to an avioos.app bundle (got: ${keepApp})`);
  }
  const keepNorm = normalizePath(keepAbs);
  const keepHelperNorm = normalizePath(join(keepNorm, "Contents", "Helpers", "avioos-notify.app"));

  let dumpText = options.dumpText;
  if (dumpText === undefined) {
    if (process.platform !== "darwin") {
      throw new Error("This cleanup script is for macOS only.");
    }
    if (!existsSync(LSREGISTER)) {
      throw new Error(`lsregister not found at ${LSREGISTER}`);
    }
    const dump = Bun.spawnSync([LSREGISTER, "-dump"], {
      stdout: "pipe",
      stderr: "pipe",
      maxBuffer: 128 * 1024 * 1024,
    });
    if (dump.exitCode !== 0) {
      throw new Error(`lsregister -dump failed (exit ${dump.exitCode}): ${dump.stderr.toString()}`);
    }
    dumpText = dump.stdout.toString();
  }

  const entries = parseLaunchServicesBundlePaths(dumpText);
  const stale = options.expectNone
    ? [...entries]
    : entries.filter(e => {
        const norm = normalizePath(e.path);
        return norm !== keepNorm && norm !== keepHelperNorm;
      });
  return { keepApp: keepAbs, entries, stale };
}

function main(): void {
  const args = process.argv.slice(2);
  let apply = false;
  let checkOnly = false;
  let expectNone = false;
  let keepApp = join(homedir(), "Applications", "avioos.app");
  let keepExplicit = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "--expect-none") {
      expectNone = true;
    } else if (arg === "--keep") {
      const val = args[++i];
      if (!val || val.startsWith("-") || CONTROL_CHAR_RE.test(val)) {
        console.error("Invalid or missing path after --keep");
        process.exit(2);
      }
      keepApp = val;
      keepExplicit = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log("Usage: bun scripts/macos/clean-launchservices.ts [--keep ~/Applications/avioos.app] [--apply | --check | --expect-none]");
      process.exit(0);
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    }
  }
  const modeCount = Number(apply) + Number(checkOnly) + Number(expectNone);
  if (modeCount > 1) {
    console.error("Cannot combine --apply, --check, and --expect-none.");
    process.exit(2);
  }
  if (expectNone && keepExplicit) {
    console.error("Cannot combine --expect-none with --keep.");
    process.exit(2);
  }
  if (process.platform !== "darwin") {
    console.error("This cleanup script is for macOS only.");
    process.exit(1);
  }
  if (!existsSync(LSREGISTER)) {
    console.error(`lsregister not found at ${LSREGISTER}`);
    process.exit(1);
  }

  let report: StaleLaunchServicesReport;
  try {
    report = checkLaunchServices({ keepApp, expectNone });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    process.exit(msg.startsWith("--keep ") ? 2 : 1);
  }
  const { keepApp: keepAbs, entries, stale } = report;
  const keepHelperAbs = join(keepAbs, "Contents", "Helpers", "avioos-notify.app");

  if (expectNone) {
    console.log(`Found ${entries.length} LaunchServices registration(s) for com.avioos.avioos* (expected 0).`);
    for (const entry of entries) {
      console.log(`  leftover [${entry.bundleId}]: ${entry.path}`);
    }
    if (entries.length > 0) {
      process.exit(1);
    }
    return;
  }

  console.log(`Found ${entries.length} LaunchServices registration(s) for com.avioos.avioos*; ${stale.length} stale.`);
  for (const s of stale) {
    console.log(`  stale [${s.bundleId}]: ${s.path}`);
  }

  if (!apply) {
    if (stale.length > 0) {
      console.log("\nDry run only. Re-run with --apply to unregister stale paths, run -gc, and re-register the installed app.");
      if (checkOnly) {
        process.exit(1);
      }
    }
    return;
  }

  for (const s of stale) {
    Bun.spawnSync([LSREGISTER, "-u", s.path], { stdout: "ignore", stderr: "ignore" });
  }
  Bun.spawnSync([LSREGISTER, "-gc"], { stdout: "ignore", stderr: "ignore" });
  if (isRealDir(keepAbs)) {
    Bun.spawnSync([LSREGISTER, "-f", keepAbs], { stdout: "ignore", stderr: "ignore" });
    if (isRealDir(keepHelperAbs)) {
      Bun.spawnSync([LSREGISTER, "-f", keepHelperAbs], { stdout: "ignore", stderr: "ignore" });
    }
    console.log(`Re-registered ${keepAbs} and its notification helper.`);
  } else {
    console.log(`Note: kept app path ${keepAbs} is missing or not a real directory; skipped -f re-registration.`);
  }
}

if (import.meta.main) {
  main();
}
