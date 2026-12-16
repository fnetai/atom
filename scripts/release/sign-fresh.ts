#!/usr/bin/env bun
// DI6: re-signs `fresh.json` + `fresh.json.sig` for an existing `release.json` using ONLY the
// freshness signing key (`AVIOOS_FRESHNESS_SIGNING_KEY`). Never touches or accepts the release key.

import { readFileSync, writeFileSync } from "node:fs";
import {
  MAX_FRESH_WINDOW_MS,
  sha256Hex,
  signBytes,
  type FreshnessManifest,
} from "../../src/cli/release";
import type { ReleaseChannel } from "../../src/cli/version";

export function createSignedFreshness(
  releaseBytes: Uint8Array,
  channel: ReleaseChannel,
  freshnessPrivateKey: string,
  now: Date = new Date(),
  windowMs: number = MAX_FRESH_WINDOW_MS,
): { freshBytes: Uint8Array; freshSig: string; fresh: FreshnessManifest } {
  if (windowMs <= 0 || windowMs > MAX_FRESH_WINDOW_MS) {
    throw new Error(`Freshness window must be between 1ms and ${MAX_FRESH_WINDOW_MS}ms (7 days)`);
  }
  const fresh: FreshnessManifest = {
    release_sha256: sha256Hex(releaseBytes),
    channel,
    expires: new Date(now.getTime() + windowMs).toISOString(),
  };
  const freshBytes = new TextEncoder().encode(`${JSON.stringify(fresh, null, 2)}\n`);
  const freshSig = `${signBytes(freshBytes, freshnessPrivateKey)}\n`;
  return { freshBytes, freshSig, fresh };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const releaseFile = getFlag("--release");
  const channel = getFlag("--channel") as ReleaseChannel | undefined;
  const outFresh = getFlag("--out-fresh") ?? "fresh.json";
  const outSig = getFlag("--out-sig") ?? "fresh.json.sig";

  if (!releaseFile || !channel || (channel !== "stable" && channel !== "beta" && channel !== "dev")) {
    console.error("Usage: bun scripts/release/sign-fresh.ts --release <release.json> --channel <stable|beta|dev> [--out-fresh fresh.json] [--out-sig fresh.json.sig]");
    process.exit(2);
  }
  const freshEnvName = channel === "dev" ? "AVIOOS_DEV_FRESHNESS_SIGNING_KEY" : "AVIOOS_FRESHNESS_SIGNING_KEY";
  const freshnessPrivateKey = process.env[freshEnvName];
  if (!freshnessPrivateKey) {
    console.error(`Missing required signing secret in environment: ${freshEnvName}`);
    process.exit(1);
  }

  const releaseBytes = new Uint8Array(readFileSync(releaseFile));
  const { freshBytes, freshSig, fresh } = createSignedFreshness(releaseBytes, channel, freshnessPrivateKey);
  writeFileSync(outFresh, freshBytes);
  writeFileSync(outSig, freshSig, "utf8");
  console.log(`Signed fresh.json for ${channel} (expires ${fresh.expires})`);
}
