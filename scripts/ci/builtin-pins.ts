#!/usr/bin/env bun
// FL13, FL14: CI append-only guard for `src/server/fixtures/builtin-apps.json`.
// Refuses any pull request that deletes or alters an existing `name@version` pin already on `main`
// (allowing a one-time migration from legacy string archive digests to `{ archive, manifest }` only
// when `archive` stays identical).

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BuiltinPinEntry } from "../../src/server/apps/builtin-pack";

const DEFAULT_ROOT = resolve(import.meta.dir, "../..");
const PINS_REL = "src/server/fixtures/builtin-apps.json";

export type PinTable = Record<string, BuiltinPinEntry | string>;

export interface PinCheckResult {
  ok: boolean;
  errors: string[];
}

const SHA256_RE = /^sha256-[0-9a-f]{64}$/;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isValidEntry(val: unknown): val is BuiltinPinEntry {
  return (
    isPlainObject(val) &&
    typeof val.archive === "string" &&
    SHA256_RE.test(val.archive) &&
    typeof val.manifest === "string" &&
    SHA256_RE.test(val.manifest) &&
    Object.keys(val).length === 2
  );
}

/** Evaluates append-only immutability of `head` relative to `base` (already on `main`). */
export function evaluateBuiltinPinsDiff(base: PinTable | null, head: PinTable): PinCheckResult {
  const errors: string[] = [];

  if (!isPlainObject(head)) {
    return { ok: false, errors: [`FL14: ${PINS_REL} must be a JSON object.`] };
  }
  if (base !== null && !isPlainObject(base)) {
    return { ok: false, errors: [`FL14: base ${PINS_REL} must be a JSON object.`] };
  }

  for (const [key, val] of Object.entries(head)) {
    if (!isValidEntry(val)) {
      errors.push(`FL14: pin '${key}' in ${PINS_REL} must be { archive: "sha256-...", manifest: "sha256-..." }.`);
    }
  }

  if (base !== null) {
    for (const [key, baseVal] of Object.entries(base)) {
      const headVal = Object.hasOwn(head, key) ? head[key] : undefined;
      if (headVal === undefined) {
        errors.push(
          `FL14: pin '${key}' from main was removed from ${PINS_REL}; built-in app pins are append-only (keep old versions and raise version in apps/<name>/app.json).`,
        );
        continue;
      }
      if (!isValidEntry(headVal)) continue;
      if (typeof baseVal === "string") {
        if (headVal.archive !== baseVal) {
          errors.push(
            `FL14: pin '${key}' archive digest changed from main (${baseVal} -> ${headVal.archive}); raise version in apps/<name>/app.json and add a new key instead.`,
          );
        }
      } else if (isValidEntry(baseVal)) {
        if (headVal.archive !== baseVal.archive || headVal.manifest !== baseVal.manifest) {
          errors.push(
            `FL14: pin '${key}' already on main was modified in ${PINS_REL}; raise version in apps/<name>/app.json and append a new key instead.`,
          );
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Reads `relPath` from `ref`, failing closed if `ref` is invalid or cannot be resolved to a git commit.
 * Returns `null` ONLY when `ref` is a valid commit and `relPath` genuinely does not exist in its tree.
 */
function readBaseGitFile(ref: string, relPath: string, cwd: string): string | null {
  if (!ref || ref.startsWith("-")) {
    throw new Error(`FL14: invalid --base-ref '${ref}': must be a non-empty git revision not starting with '-'.`);
  }
  const verify = Bun.spawnSync(["git", "rev-parse", "--verify", `${ref}^{commit}`], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (verify.exitCode !== 0) {
    const detail = verify.stderr.toString("utf8").trim();
    throw new Error(`FL14: cannot resolve --base-ref '${ref}' as a git commit${detail ? `: ${detail}` : ""}`);
  }
  const ls = Bun.spawnSync(["git", "ls-tree", ref, "--", relPath], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (ls.exitCode !== 0) {
    const detail = ls.stderr.toString("utf8").trim();
    throw new Error(`FL14: git ls-tree failed for '${ref}' -- '${relPath}'${detail ? `: ${detail}` : ""}`);
  }
  if (ls.stdout.toString("utf8").trim() === "") return null;
  const show = Bun.spawnSync(["git", "show", `${ref}:${relPath}`], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (show.exitCode !== 0) {
    const detail = show.stderr.toString("utf8").trim();
    throw new Error(`FL14: git show failed for '${ref}:${relPath}'${detail ? `: ${detail}` : ""}`);
  }
  return show.stdout.toString("utf8");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const repoRoot = flag("--repo-root") ?? DEFAULT_ROOT;
  const baseRef = flag("--base-ref") ?? "HEAD^1";
  const headPath = join(repoRoot, PINS_REL);
  if (!existsSync(headPath)) {
    console.error(`FL14: missing ${PINS_REL}`);
    process.exit(1);
  }
  let head: PinTable;
  let base: PinTable | null;
  try {
    head = JSON.parse(readFileSync(headPath, "utf8")) as PinTable;
    const baseRaw = readBaseGitFile(baseRef, PINS_REL, repoRoot);
    base = baseRaw === null ? null : (JSON.parse(baseRaw) as PinTable);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const result = evaluateBuiltinPinsDiff(base, head);
  if (!result.ok) {
    for (const err of result.errors) console.error(err);
    process.exit(1);
  }
  console.log(`[builtin-pins] OK (${Object.keys(head).length} pinned version(s), append-only against ${baseRef})`);
}
