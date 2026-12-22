#!/usr/bin/env bun
// FL13, FL14: records new built-in `@avioos/*` version pins (`{ archive, manifest }`) into
// `src/server/fixtures/builtin-apps.json`. Never overwrites an existing key whose archive or
// manifest digest changed (refusing with an instruction to bump `version` in `apps/<name>/app.json`).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compileBuiltinApps } from "../src/server/apps/builtin-macro";
import type { BuiltinPinEntry } from "../src/server/apps/builtin-pack";

const repoRoot = resolve(import.meta.dir, "..");
const pinsPath = join(repoRoot, "src/server/fixtures/builtin-apps.json");

const parsed: unknown = existsSync(pinsPath) ? JSON.parse(readFileSync(pinsPath, "utf8")) : {};
if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
  console.error(`Refusing to update ${pinsPath}: expected a JSON object.`);
  process.exit(1);
}
const existing = parsed as Record<string, BuiltinPinEntry | string>;

const specs = compileBuiltinApps(repoRoot);
const currentKeys = new Set(specs.map(s => `${s.name}@${s.version}`));
const next: Record<string, BuiltinPinEntry> = {};

// Copy all existing entries first (preserving append-only history).
for (const [key, val] of Object.entries(existing)) {
  if (typeof val === "object" && val !== null && !Array.isArray(val) && typeof val.archive === "string" && typeof val.manifest === "string") {
    next[key] = { archive: val.archive, manifest: val.manifest };
  } else if (typeof val === "string" && currentKeys.has(key)) {
    // Will be migrated in the loop below if archive digest matches.
  } else {
    console.error(`Refusing to drop unmigrated or malformed pin entry '${key}' in ${pinsPath}.`);
    process.exit(1);
  }
}

let added = 0;
let migrated = 0;
for (const spec of specs) {
  const key = `${spec.name}@${spec.version}`;
  const prev = Object.hasOwn(existing, key) ? existing[key] : undefined;
  if (prev === undefined) {
    next[key] = { archive: spec.digest, manifest: spec.manifestDigest };
    added++;
  } else if (typeof prev === "string") {
    if (prev !== spec.digest) {
      console.error(
        `Refusing to overwrite ${key}: archive digest changed (${prev} -> ${spec.digest}). Raise version in apps/${spec.name}/app.json first.`,
      );
      process.exit(1);
    }
    next[key] = { archive: spec.digest, manifest: spec.manifestDigest };
    migrated++;
  } else {
    if (prev.archive !== spec.digest || prev.manifest !== spec.manifestDigest) {
      console.error(
        `Refusing to overwrite ${key}: archive or manifest changed. Raise version in apps/${spec.name}/app.json first.`,
      );
      process.exit(1);
    }
    next[key] = { archive: prev.archive, manifest: prev.manifest };
  }
}

writeFileSync(pinsPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
console.log(`[builtin-pins] updated ${pinsPath} (${added} added, ${migrated} migrated, ${Object.keys(next).length} total)`);
