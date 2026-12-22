// DI6, DI7, DI9, DI11, DI12, DI14 (.justai/expert/contract/the-distribution.md):
// Release manifest signing & verification, freshness attestations, offline key rotation,
// channel isolation (dev vs stable/beta), SHA-256 & unpacked size verification, bounded HTTPS fetches,
// `install.sh` (including cut-short safety & checksum verification), Homebrew formula, Dockerfile,
// and GitHub Actions workflow secret boundaries.
// All cryptographic tests strictly use ephemeral Ed25519 keys generated in memory / temp dirs.

import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assembleMacBundle, compileNotifyHelperCached, unregisterTestBundlesUnder, zipMacBundle } from "../../scripts/release/build-macos-bundle";
import { buildReleaseMetadata } from "../../scripts/release/build-release";
import { makeReleaseKeys } from "../../scripts/release/make-keys";
import { renderHomebrewFormula } from "../../scripts/release/render-homebrew";
import { createSignedFreshness } from "../../scripts/release/sign-fresh";
import { dispatch, type DispatchContext } from "./dispatch";
import { CliError, EXIT_FAIL, EXIT_OK, EXIT_USAGE, type CliCode } from "./errors";
import { APPLE_TEAM_ID_RE, BUILTIN_APPLE_TEAM_ID, generateTestKeyPair, parseEd25519PrivateKey, type TrustRoots } from "./keys";
import {
  compareVersions,
  expectedAssetForTarget,
  fetchBoundedHttps,
  isBundleTarget,
  MAX_FRESH_WINDOW_MS,
  RELEASE_TARGETS,
  sha256Hex,
  signBytes,
  signKeyRotation,
  verifyAndExtractBundleZip,
  verifyAndUnpackArtifact,
  verifyFreshness,
  verifyRelease,
  type ReleaseTarget,
} from "./release";
import { buildTestMacBundleZip } from "./testing-zip";

const repoRoot = realpathSync(join(dirname(import.meta.path), "../.."));
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "av-rel-")));
// #188: never register production `com.avioos.avioos*` bundle IDs from tests.
const TEST_BUNDLE_ID = `com.avioos.test.${randomBytes(4).toString("hex")}`;
const TEST_NOTIFY_BUNDLE_ID = `${TEST_BUNDLE_ID}.notify`;
afterAll(() => {
  unregisterTestBundlesUnder(tmpRoot);
  rmSync(tmpRoot, { recursive: true, force: true });
});

function releaseNotifyBin(): string {
  return compileNotifyHelperCached();
}

function makeArtifactDir(label: string, payloadSeed = "avioos-binary-bytes"): {
  dir: string;
  rawByTarget: Record<ReleaseTarget, Uint8Array>;
  gzByTarget: Record<ReleaseTarget, Uint8Array>;
} {
  const dir = join(tmpRoot, label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rawByTarget = {} as Record<ReleaseTarget, Uint8Array>;
  const gzByTarget = {} as Record<ReleaseTarget, Uint8Array>;
  for (const target of RELEASE_TARGETS) {
    const raw = new TextEncoder().encode(`#!/bin/sh\necho "${payloadSeed}-${target}"\n`);
    const asset = expectedAssetForTarget(target);
    let archive: Uint8Array;
    if (isBundleTarget(target)) {
      if (process.platform === "darwin") {
        // On macOS, assemble and inside-out ad-hoc sign a real `avioos.app` bundle (with nested helper)
        // so `install.sh` + `/usr/bin/codesign` runs end-to-end!
        const binTmp = join(dir, `.raw-${target}`);
        const appTmp = join(dir, `.app-${target}`, "avioos.app");
        const zipOut = join(dir, asset);
        writeFileSync(binTmp, raw, { mode: 0o755 });
        assembleMacBundle({
          binaryPath: binTmp,
          outAppPath: appTmp,
          version: "1.0.0",
          notifyBinaryPath: releaseNotifyBin(),
          bundleId: TEST_BUNDLE_ID,
          notifyBundleId: TEST_NOTIFY_BUNDLE_ID,
        });
        const helperTmp = join(appTmp, "Contents", "Helpers", "avioos-notify.app");
        const hcs = Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", helperTmp], { stdout: "pipe", stderr: "pipe" });
        if (hcs.exitCode !== 0) throw new Error(`ad-hoc helper codesign failed: ${hcs.stderr.toString()}`);
        const cs = Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", appTmp], { stdout: "pipe", stderr: "pipe" });
        if (cs.exitCode !== 0) throw new Error(`ad-hoc codesign failed: ${cs.stderr.toString()}`);
        zipMacBundle(appTmp, zipOut);
        archive = new Uint8Array(readFileSync(zipOut));
        unregisterTestBundlesUnder(join(dir, `.app-${target}`));
        rmSync(binTmp, { force: true });
        rmSync(join(dir, `.app-${target}`), { recursive: true, force: true });
      } else {
        archive = buildTestMacBundleZip(raw, "1.0.0");
        writeFileSync(join(dir, asset), archive);
      }
    } else {
      archive = Bun.gzipSync(raw);
      writeFileSync(join(dir, asset), archive);
    }
    rawByTarget[target] = raw;
    gzByTarget[target] = archive;
  }
  return { dir, rawByTarget, gzByTarget };
}

function expectCliError(fn: () => unknown, code: CliCode): CliError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe(code);
    return err as CliError;
  }
  throw new Error(`Expected CliError(${code}) to be thrown`);
}

describe("DI6 & DI7: release.json + fresh.json signing, verification, rotation, and channel isolation", () => {
  test("DI6 DI7 signed release.json & fresh.json taken; bad/wrong-length sig, malformed key, older version, wrong channel, and bad SHA-256 refused", () => {
    const releaseKey = generateTestKeyPair();
    const freshnessKey = generateTestKeyPair();
    const offlineKey = generateTestKeyPair();
    const roots: TrustRoots = {
      release: releaseKey.publicHex,
      freshness: freshnessKey.publicHex,
      offline: offlineKey.publicHex,
    };

    const { dir, rawByTarget, gzByTarget } = makeArtifactDir("valid-1-0-0");
    const now = new Date("2026-12-16T12:00:00.000Z");
    const built = buildReleaseMetadata({
      dir,
      version: "1.0.0",
      channel: "stable",
      baseUrl: "https://github.com/fnetai/atom/releases/download/v1.0.0",
      changes: "Initial stable release",
      releasePrivateKey: releaseKey.privateHex,
      freshnessPrivateKey: freshnessKey.privateHex,
      now,
    });

    // 1. Valid signed release.json + fresh.json taken.
    const verified = verifyRelease(built.releaseBytes, built.releaseSig, {
      currentVersion: "0.9.0",
      channel: "stable",
      roots,
      freshBytes: built.freshBytes,
      freshSig: built.freshSig,
      now,
    });
    expect(verified.manifest.version).toBe("1.0.0");
    expect(verified.manifest.channel).toBe("stable");
    expect(verified.freshness.fresh).toBe(true);
    expect(verified.freshness.notice).toBeUndefined();

    // 2. Artifact SHA-256 & unpacked_size verification passes for both Linux `.gz` and macOS `.zip`,
    // and tampered bytes fail `release.digest` BEFORE unpacking.
    const linuxEntry = verified.manifest.files["linux-x64"]!;
    const unpacked = verifyAndUnpackArtifact(gzByTarget["linux-x64"], linuxEntry);
    expect(unpacked).toEqual(rawByTarget["linux-x64"]);

    const tamperedGz = new Uint8Array(gzByTarget["linux-x64"]);
    tamperedGz[tamperedGz.length - 1]! ^= 0xff;
    expectCliError(() => verifyAndUnpackArtifact(tamperedGz, linuxEntry), "release.digest");
    expectCliError(() => verifyAndUnpackArtifact(gzByTarget["linux-x64"], { ...linuxEntry, unpacked_size: linuxEntry.unpacked_size + 1 }), "release.digest");

    const macEntry = verified.manifest.files["darwin-arm64"]!;
    expect(macEntry.asset).toBe("avioos-darwin-arm64.zip");
    expect(macEntry.min_os).toBe("26.0");
    expect(linuxEntry.min_os).toBeUndefined();
    const stageZipDir = join(tmpRoot, "stage-mac-zip");
    mkdirSync(stageZipDir, { recursive: true, mode: 0o700 });
    const extractedApp = verifyAndExtractBundleZip(gzByTarget["darwin-arm64"], macEntry, stageZipDir);
    expect(readFileSync(join(extractedApp, "Contents/MacOS/avioos"))).toEqual(Buffer.from(rawByTarget["darwin-arm64"]));
    const tamperedZip = new Uint8Array(gzByTarget["darwin-arm64"]);
    tamperedZip[tamperedZip.length - 1]! ^= 0xff;
    expectCliError(() => verifyAndExtractBundleZip(tamperedZip, macEntry, stageZipDir), "release.digest");
    expectCliError(() => verifyAndExtractBundleZip(gzByTarget["darwin-arm64"], { ...macEntry, unpacked_size: macEntry.unpacked_size + 1 }, stageZipDir), "release.digest");

    // 3. Bad signature refused (`release.unsigned`).
    const badSig = "00".repeat(64);
    expectCliError(
      () => verifyRelease(built.releaseBytes, badSig, { currentVersion: "0.9.0", channel: "stable", roots, now }),
      "release.unsigned",
    );

    // 4. Wrong-length signature refused (`release.unsigned`).
    expectCliError(
      () => verifyRelease(built.releaseBytes, built.releaseSig.trim().slice(0, 60), { currentVersion: "0.9.0", channel: "stable", roots, now }),
      "release.unsigned",
    );

    // 5. Malformed public key refused (`release.unsigned`).
    expectCliError(
      () => verifyRelease(built.releaseBytes, built.releaseSig, {
        currentVersion: "0.9.0",
        channel: "stable",
        roots: { ...roots, release: "not-a-valid-key" },
        now,
      }),
      "release.unsigned",
    );

    // 6. Older or equal version refused (`release.not_newer`); `allowSameVersion` permits equal only; `allowOlderVersion` permits freshness inspection.
    expectCliError(
      () => verifyRelease(built.releaseBytes, built.releaseSig, { currentVersion: "1.0.0", channel: "stable", roots, now }),
      "release.not_newer",
    );
    expectCliError(
      () => verifyRelease(built.releaseBytes, built.releaseSig, { currentVersion: "1.1.0", channel: "stable", roots, now }),
      "release.not_newer",
    );
    expectCliError(
      () =>
        verifyRelease(built.releaseBytes, built.releaseSig, {
          currentVersion: "1.1.0",
          channel: "stable",
          roots,
          allowSameVersion: true,
          now,
        }),
      "release.not_newer",
    );
    const inspectedOlder = verifyRelease(built.releaseBytes, built.releaseSig, {
      currentVersion: "1.1.0",
      channel: "stable",
      roots,
      allowOlderVersion: true,
      now,
    });
    expect(inspectedOlder.manifest.version).toBe("1.0.0");
    expect(inspectedOlder.freshness.notice).toBe("release.expired");

    // 7. Another channel refused (`release.channel`).
    expectCliError(
      () => verifyRelease(built.releaseBytes, built.releaseSig, { currentVersion: "0.9.0", channel: "beta", roots, now }),
      "release.channel",
    );

    // 8. `fresh.json` expired: standalone verifyFreshness fails as not fresh, while verifyRelease STILL takes the newer release and sets notice `release.expired`.
    const pastExpiry = new Date(now.getTime() + MAX_FRESH_WINDOW_MS + 60_000);
    const expiredFresh = verifyFreshness(built.freshBytes, built.freshSig, built.releaseBytes, "stable", freshnessKey.publicHex, pastExpiry);
    expect(expiredFresh.fresh).toBe(false);
    expect(expiredFresh.notice).toBe("release.expired");

    const stillTaken = verifyRelease(built.releaseBytes, built.releaseSig, {
      currentVersion: "0.9.0",
      channel: "stable",
      roots,
      freshBytes: built.freshBytes,
      freshSig: built.freshSig,
      now: pastExpiry,
    });
    expect(stillTaken.manifest.version).toBe("1.0.0");
    expect(stillTaken.freshness.fresh).toBe(false);
    expect(stillTaken.freshness.notice).toBe("release.expired");

    // 9. `fresh.json` signed by the RELEASE key is NOT taken as fresh!
    const forgedFreshSig = signBytes(built.freshBytes, releaseKey.privateHex);
    const wrongKeyFresh = verifyFreshness(built.freshBytes, forgedFreshSig, built.releaseBytes, "stable", freshnessKey.publicHex, now);
    expect(wrongKeyFresh.fresh).toBe(false);
    expect(wrongKeyFresh.notice).toBe("release.expired");

    // 10. `release.json` signed by the FRESHNESS key is refused (`release.unsigned`).
    const releaseSignedByFreshness = signBytes(built.releaseBytes, freshnessKey.privateHex);
    expectCliError(
      () => verifyRelease(built.releaseBytes, releaseSignedByFreshness, {
        currentVersion: "0.9.0",
        channel: "stable",
        roots,
        freshBytes: built.freshBytes,
        freshSig: built.freshSig,
        now,
      }),
      "release.unsigned",
    );

    // 11. `release.json` with a bad release signature whose `fresh.json` verifies and names it is STILL refused (`release.unsigned`).
    expectCliError(
      () => verifyRelease(built.releaseBytes, badSig, {
        currentVersion: "0.9.0",
        channel: "stable",
        roots,
        freshBytes: built.freshBytes,
        freshSig: built.freshSig,
        now,
      }),
      "release.unsigned",
    );

    // 12. `fresh.json` naming a different `release.json` is not fresh.
    const otherBytes = new TextEncoder().encode('{"different":true}\n');
    const mismatchedFresh = verifyFreshness(built.freshBytes, built.freshSig, otherBytes, "stable", freshnessKey.publicHex, now);
    expect(mismatchedFresh.fresh).toBe(false);
    expect(mismatchedFresh.notice).toBe("release.expired");
    expect(mismatchedFresh.message).toBe("cannot tell whether up to date");

    // 13. `fresh.json` with `expires` > 7 days ahead is refused as fresh.
    const farFutureFresh = new TextEncoder().encode(
      JSON.stringify({
        release_sha256: sha256Hex(built.releaseBytes),
        channel: "stable",
        expires: new Date(now.getTime() + MAX_FRESH_WINDOW_MS + 3600_000).toISOString(),
      }),
    );
    const farFutureSig = signBytes(farFutureFresh, freshnessKey.privateHex);
    expect(verifyFreshness(farFutureFresh, farFutureSig, built.releaseBytes, "stable", freshnessKey.publicHex, now).fresh).toBe(false);

    // 14. > 64 KiB `release.json`, > 512B `.sig`, path-traversal `asset`, and non-https file URL refused.
    const oversized = new Uint8Array(64 * 1024 + 10);
    expectCliError(
      () => verifyRelease(oversized, built.releaseSig, { currentVersion: "0.9.0", channel: "stable", roots, now }),
      "release.unsigned",
    );
    expectCliError(
      () => verifyRelease(built.releaseBytes, "a".repeat(600), { currentVersion: "0.9.0", channel: "stable", roots, now }),
      "release.unsigned",
    );
    const badAssetBytes = new TextEncoder().encode(
      JSON.stringify({
        ...built.manifest,
        files: { "darwin-arm64": { ...macEntry, asset: "../evil.zip" } },
      }),
    );
    expectCliError(
      () => verifyRelease(badAssetBytes, signBytes(badAssetBytes, releaseKey.privateHex), { currentVersion: "0.9.0", channel: "stable", roots, now }),
      "release.unsigned",
    );
    const httpUrlBytes = new TextEncoder().encode(
      JSON.stringify({
        ...built.manifest,
        files: { "darwin-arm64": { ...macEntry, url: "http://evil.example/avioos-darwin-arm64.zip" } },
      }),
    );
    expectCliError(
      () => verifyRelease(httpUrlBytes, signBytes(httpUrlBytes, releaseKey.privateHex), { currentVersion: "0.9.0", channel: "stable", roots, now }),
      "remote.insecure",
    );
    const badMinOsBytes = new TextEncoder().encode(
      JSON.stringify({
        ...built.manifest,
        files: { "darwin-arm64": { ...macEntry, min_os: "not-a-version" } },
      }),
    );
    expectCliError(
      () => verifyRelease(badMinOsBytes, signBytes(badMinOsBytes, releaseKey.privateHex), { currentVersion: "0.9.0", channel: "stable", roots, now }),
      "release.unsigned",
    );

    // 15. Decompression bomb blocked at `unpacked_size` via `maxOutputLength` (DI7).
    const bigRaw = new Uint8Array(200_000).fill(0x41);
    const bigGz = Bun.gzipSync(bigRaw);
    expectCliError(
      () =>
        verifyAndUnpackArtifact(bigGz, {
          asset: "avioos-linux-x64.gz",
          url: "https://github.com/fnetai/atom/releases/download/v1.0.0/avioos-linux-x64.gz",
          sha256: sha256Hex(bigGz),
          size: bigGz.byteLength,
          unpacked_size: 1024,
        }),
      "release.digest",
    );
  }, 30_000);

  test("DI7 offline key rotation followed by a program several releases behind; dev & stable keys strictly isolated; `avioos channel dev` refused", async () => {
    const oldReleaseKey = generateTestKeyPair();
    const newReleaseKey = generateTestKeyPair();
    const oldFreshnessKey = generateTestKeyPair();
    const newFreshnessKey = generateTestKeyPair();
    const devKey = generateTestKeyPair();
    const offlineKey = generateTestKeyPair();
    const rogueKey = generateTestKeyPair();

    const oldProgramRoots: TrustRoots = {
      release: oldReleaseKey.publicHex,
      freshness: oldFreshnessKey.publicHex,
      offline: offlineKey.publicHex,
    };
    const devProgramRoots: TrustRoots = {
      release: devKey.publicHex,
      freshness: oldFreshnessKey.publicHex,
      offline: offlineKey.publicHex,
    };

    const now = new Date("2026-12-16T12:00:00.000Z");
    const relRotation = signKeyRotation(
      { generation: 1, issued: now.toISOString(), kind: "release", key: newReleaseKey.publicHex },
      offlineKey.privateHex,
    );
    const freshRotation = signKeyRotation(
      { generation: 1, issued: now.toISOString(), kind: "freshness", key: newFreshnessKey.publicHex },
      offlineKey.privateHex,
    );

    const { dir } = makeArtifactDir("rotated-1-5-0");
    const rotated = buildReleaseMetadata({
      dir,
      version: "1.5.0",
      channel: "stable",
      baseUrl: "https://github.com/fnetai/atom/releases/download/v1.5.0",
      changes: "Release after key rotation",
      releasePrivateKey: newReleaseKey.privateHex,
      freshnessPrivateKey: newFreshnessKey.privateHex,
      rotations: [relRotation, freshRotation],
      now,
    });

    // Program from 1.0.0 (several releases behind, carrying old keys) verifies 1.5.0 via offline-signed rotations!
    const ok = verifyRelease(rotated.releaseBytes, rotated.releaseSig, {
      currentVersion: "1.0.0",
      channel: "stable",
      roots: oldProgramRoots,
      freshBytes: rotated.freshBytes,
      freshSig: rotated.freshSig,
      now,
    });
    expect(ok.manifest.version).toBe("1.5.0");
    expect(ok.effectiveKeys.rotatedRelease).toBe(true);
    expect(ok.effectiveKeys.rotatedFreshness).toBe(true);
    expect(ok.freshness.fresh).toBe(true);

    // Rotation downgrade attack: a newer binary built with gen 2 key MUST reject a gen 1 rotation to compromised gen 1 key!
    const gen2Key = generateTestKeyPair();
    const gen2Roots: TrustRoots = {
      release: gen2Key.publicHex,
      releaseGeneration: 2,
      freshness: newFreshnessKey.publicHex,
      freshnessGeneration: 1,
      offline: offlineKey.publicHex,
    };
    expectCliError(
      () =>
        verifyRelease(rotated.releaseBytes, rotated.releaseSig, {
          currentVersion: "1.0.0",
          channel: "stable",
          roots: gen2Roots,
          now,
        }),
      "release.unsigned",
    );

    // Superseded built-in release key MUST be rejected when a valid higher-generation rotation is present in release.json!
    const supersededSig = signBytes(rotated.releaseBytes, oldReleaseKey.privateHex);
    expectCliError(
      () =>
        verifyRelease(rotated.releaseBytes, supersededSig, {
          currentVersion: "1.0.0",
          channel: "stable",
          roots: oldProgramRoots,
          now,
        }),
      "release.unsigned",
    );

    // Cross-channel rotation (`kind: "dev"` on stable) does NOT authorize a stable release!
    const devRot = signKeyRotation(
      { generation: 5, issued: now.toISOString(), kind: "dev", key: rogueKey.publicHex },
      offlineKey.privateHex,
    );
    const crossChanBuilt = buildReleaseMetadata({
      dir,
      version: "1.7.0",
      channel: "stable",
      baseUrl: "https://github.com/fnetai/atom/releases/download/v1.7.0",
      changes: "Cross-channel rotation attempt",
      releasePrivateKey: rogueKey.privateHex,
      freshnessPrivateKey: oldFreshnessKey.privateHex,
      rotations: [devRot],
      now,
    });
    expectCliError(
      () =>
        verifyRelease(crossChanBuilt.releaseBytes, crossChanBuilt.releaseSig, {
          currentVersion: "1.0.0",
          channel: "stable",
          roots: oldProgramRoots,
          now,
        }),
      "release.unsigned",
    );

    // A rotation signed by a rogue key (NOT the offline key) is refused (`release.unsigned`).
    const fakeRotation = signKeyRotation(
      { generation: 2, issued: now.toISOString(), kind: "release", key: rogueKey.publicHex },
      rogueKey.privateHex,
    );
    const rogueBuilt = buildReleaseMetadata({
      dir,
      version: "1.6.0",
      channel: "stable",
      baseUrl: "https://github.com/fnetai/atom/releases/download/v1.6.0",
      changes: "Forged rotation",
      releasePrivateKey: rogueKey.privateHex,
      freshnessPrivateKey: oldFreshnessKey.privateHex,
      rotations: [fakeRotation],
      now,
    });
    expectCliError(
      () => verifyRelease(rogueBuilt.releaseBytes, rogueBuilt.releaseSig, {
        currentVersion: "1.0.0",
        channel: "stable",
        roots: oldProgramRoots,
        now,
      }),
      "release.unsigned",
    );

    // Channel isolation: dev program refuses stable's key, and stable program refuses dev's key.
    const { dir: devDir } = makeArtifactDir("dev-1-5-0");
    const devBuilt = buildReleaseMetadata({
      dir: devDir,
      version: "1.5.0-dev.42",
      channel: "dev",
      baseUrl: "https://github.com/fnetai/atom/releases/download/dev-42",
      changes: "Dev build 42",
      releasePrivateKey: devKey.privateHex,
      freshnessPrivateKey: oldFreshnessKey.privateHex,
      now,
    });
    // Dev program takes dev build:
    expect(
      verifyRelease(devBuilt.releaseBytes, devBuilt.releaseSig, {
        currentVersion: "1.5.0-dev.10",
        channel: "dev",
        roots: devProgramRoots,
        freshBytes: devBuilt.freshBytes,
        freshSig: devBuilt.freshSig,
        now,
      }).manifest.version,
    ).toBe("1.5.0-dev.42");
    // Stable program refuses dev-signed manifest:
    expectCliError(
      () => verifyRelease(devBuilt.releaseBytes, devBuilt.releaseSig, {
        currentVersion: "1.0.0",
        channel: "stable",
        roots: oldProgramRoots,
        now,
      }),
      "release.unsigned",
    );
    // Dev program refuses stable-signed manifest:
    expectCliError(
      () => verifyRelease(rotated.releaseBytes, rotated.releaseSig, {
        currentVersion: "1.0.0-dev.1",
        channel: "dev",
        roots: devProgramRoots,
        now,
      }),
      "release.unsigned",
    );

    // `avioos channel dev` refused (`release.channel`), while `stable` <-> `beta` succeeds.
    const home = join(tmpRoot, "ch-home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const stableCtx: DispatchContext = {
      env: { HOME: home, XDG_DATA_HOME: join(home, "d"), XDG_CONFIG_HOME: join(home, "c") },
      platform: "linux",
      version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
    };
    const badCh = await dispatch(["channel", "dev", "--json"], stableCtx);
    expect(badCh.exitCode).toBe(EXIT_FAIL);
    expect(badCh.stdout).toBe("");
    expect(JSON.parse(badCh.stderr).error).toBe("release.channel");

    const unknownCh = await dispatch(["channel", "nightly", "--json"], stableCtx);
    expect(unknownCh.exitCode).toBe(EXIT_USAGE);
    expect(unknownCh.stdout).toBe("");
    expect(JSON.parse(unknownCh.stderr).error).toBe("input.invalid");

    const okBeta = await dispatch(["channel", "beta", "--json"], stableCtx);
    expect(okBeta.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(okBeta.stdout)).toEqual({ done: true, channel: "beta" });

    const readBeta = await dispatch(["channel", "--json"], stableCtx);
    expect(readBeta.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(readBeta.stdout)).toEqual({ done: true, channel: "beta" });

    const devCtx: DispatchContext = { ...stableCtx, version: { version: "1.0.0-dev.5", channel: "dev", commit: "abc1234" } };
    const readDev = await dispatch(["channel", "--json"], devCtx);
    expect(readDev.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(readDev.stdout)).toEqual({ done: true, channel: "dev" });
    const devSwitch = await dispatch(["channel", "stable", "--json"], devCtx);
    expect(devSwitch.exitCode).toBe(EXIT_FAIL);
    expect(devSwitch.stdout).toBe("");
    expect(JSON.parse(devSwitch.stderr).error).toBe("release.channel");

    // Semver ordering: dev < beta < stable for same base version.
    expect(compareVersions("1.0.0", "1.0.0-beta.2")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-beta.1", "1.0.0-dev.99")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-dev.2", "0.0.0-dev")).toBeGreaterThan(0);
  }, 30_000);

  test("DI7 DI9 DI14 bounded HTTPS fetch (plain http refused, User-Agent: avioos, byte cap), fresh.json re-signing, and >10% size growth check", async () => {
    // Plain http:// refused immediately.
    await expect(fetchBoundedHttps("http://example.com/release.json", { maxBytes: 1024 })).rejects.toMatchObject({
      code: "remote.insecure",
    });

    // Real HTTPS fixture server: verifies User-Agent: avioos (no version/telemetry) and byte cap.
    const fixturesDir = join(repoRoot, "src/server/fixtures");
    const certPath = join(fixturesDir, "localhost.cert.pem");
    const keyPath = join(fixturesDir, "localhost.key.pem");
    const caPem = readFileSync(certPath, "utf8");
    let seenUa = "";
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
      fetch(req) {
        seenUa = req.headers.get("user-agent") ?? "";
        const u = new URL(req.url);
        if (u.pathname === "/big") return new Response("x".repeat(4096));
        if (u.pathname === "/downgrade") return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/plain" } });
        if (u.pathname === "/badloc") return new Response(null, { status: 302, headers: { Location: "http://[::1" } });
        if (u.pathname === "/loop") return new Response(null, { status: 302, headers: { Location: "/loop" } });
        if (u.pathname === "/stall") {
          return new Response(
            new ReadableStream({
              start(ctrl) {
                ctrl.enqueue(new TextEncoder().encode("part"));
                // Never close or send next chunk -> triggers stallTimeoutMs.
              },
            }),
          );
        }
        return new Response('{"ok":true}');
      },
    });
    try {
      const came: number[] = [];
      const bytes = await fetchBoundedHttps(`https://127.0.0.1:${srv.port}/ok`, { maxBytes: 1024, ca: caPem, onBytes: received => came.push(received) });
      expect(came.at(-1)).toBe(bytes.byteLength);
      expect(new TextDecoder().decode(bytes)).toBe('{"ok":true}');
      expect(seenUa).toBe("avioos");

      await expect(fetchBoundedHttps(`https://127.0.0.1:${srv.port}/big`, { maxBytes: 1024, ca: caPem })).rejects.toMatchObject({
        code: "release.digest",
      });
      await expect(fetchBoundedHttps(`https://127.0.0.1:${srv.port}/downgrade`, { maxBytes: 1024, ca: caPem })).rejects.toMatchObject({
        code: "remote.insecure",
      });
      await expect(fetchBoundedHttps(`https://127.0.0.1:${srv.port}/badloc`, { maxBytes: 1024, ca: caPem })).rejects.toMatchObject({
        code: "remote.insecure",
      });
      await expect(fetchBoundedHttps(`https://127.0.0.1:${srv.port}/loop`, { maxBytes: 1024, ca: caPem })).rejects.toMatchObject({
        code: "server.failed",
      });
      await expect(
        fetchBoundedHttps(`https://127.0.0.1:${srv.port}/stall`, { maxBytes: 1024, stallTimeoutMs: 60, ca: caPem }),
      ).rejects.toMatchObject({ code: "server.failed" });
    } finally {
      srv.stop(true);
    }

    // `sign-fresh.ts` re-signs fresh.json using ONLY freshness key and rejects > 7d windows.
    const fk = generateTestKeyPair();
    const rk = generateTestKeyPair();
    const { dir: d1 } = makeArtifactDir("size-v1", "small");
    const v1 = buildReleaseMetadata({
      dir: d1,
      version: "1.0.0",
      channel: "stable",
      baseUrl: "https://github.com/fnetai/atom/releases/download/v1.0.0",
      changes: "Initial",
      releasePrivateKey: rk.privateHex,
      freshnessPrivateKey: fk.privateHex,
    });
    const reSigned = createSignedFreshness(v1.releaseBytes, "stable", fk.privateHex);
    expect(verifyFreshness(reSigned.freshBytes, reSigned.freshSig, v1.releaseBytes, "stable", fk.publicHex).fresh).toBe(true);
    expect(() => createSignedFreshness(v1.releaseBytes, "stable", fk.privateHex, new Date(), MAX_FRESH_WINDOW_MS + 1000)).toThrow();

    // DI14: > 10% unpacked size growth without explaining size in changes throws; with explanation passes.
    const { dir: d2 } = makeArtifactDir("size-v2", "much-larger-payload-".repeat(20));
    expect(() =>
      buildReleaseMetadata({
        dir: d2,
        version: "1.1.0",
        channel: "stable",
        baseUrl: "https://github.com/fnetai/atom/releases/download/v1.1.0",
        changes: "Minor fixes",
        releasePrivateKey: rk.privateHex,
        freshnessPrivateKey: fk.privateHex,
        previousManifest: v1.manifest,
      }),
    ).toThrow(/DI14 size growth/);

    const v2Ok = buildReleaseMetadata({
      dir: d2,
      version: "1.1.0",
      channel: "stable",
      baseUrl: "https://github.com/fnetai/atom/releases/download/v1.1.0",
      changes: "Minor fixes; binary size grew due to updated runtime",
      releasePrivateKey: rk.privateHex,
      freshnessPrivateKey: fk.privateHex,
      previousManifest: v1.manifest,
    });
    expect(v2Ok.sizeAlerts.length).toBeGreaterThan(0);
  }, 30_000);
});

describe("DI6, DI11, DI12: install.sh, Homebrew formula, Dockerfile, and workflow boundaries", () => {
  test("DI11 install.sh is wrapped in main(), cut-short script runs nothing, refuses world-writable dir, verifies SHA-256, and installs cleanly", async () => {
    const scriptPath = join(repoRoot, "install.sh");
    const scriptText = readFileSync(scriptPath, "utf8");
    expect(scriptText.trimEnd().endsWith('main "$@"')).toBe(true);
    expect(scriptText).toContain("--proto '=https'");
    expect(scriptText).toContain("--tlsv1.2");
    expect(scriptText).toContain("sysctl.proc_translated");
    expect(scriptText).toMatch(/--speed-limit 1 --speed-time 30 -fL "\$PROGRESS" "\$\{BASE_URL\}\/\$\{ASSET\}"/);
    expect(scriptText).toContain("-musl");

    // 1. Cut-short download runs NOTHING (syntax error before closing `}` of `main()`).
    const truncatedPath = join(tmpRoot, "install-truncated.sh");
    writeFileSync(truncatedPath, scriptText.slice(0, Math.floor(scriptText.length * 0.6)));
    const truncDir = join(tmpRoot, "trunc-bin");
    const truncRun = Bun.spawnSync(["sh", truncatedPath], {
      env: { ...process.env, AVIOOS_INSTALL_DIR: truncDir, AVIOOS_DOWNLOAD_BASE: "https://example.invalid" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(truncRun.exitCode).not.toBe(0);
    expect(existsSync(join(truncDir, "avioos"))).toBe(false);

    // 2. Refuses writing into a directory writable by group/others OR a symlink directory.
    const openBin = join(tmpRoot, "open-bin");
    mkdirSync(openBin, { recursive: true, mode: 0o777 });
    chmodSync(openBin, 0o777);
    const openRun = Bun.spawnSync(["sh", scriptPath], {
      env: { ...process.env, AVIOOS_INSTALL_DIR: openBin, AVIOOS_DOWNLOAD_BASE: "https://example.invalid" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(openRun.exitCode).not.toBe(0);
    expect(openRun.stderr.toString()).toContain("writable by others");

    const symTarget = join(tmpRoot, "sym-target");
    mkdirSync(symTarget, { recursive: true, mode: 0o755 });
    const symBin = join(tmpRoot, "sym-bin");
    symlinkSync(symTarget, symBin);
    const symRun = Bun.spawnSync(["sh", scriptPath], {
      env: { ...process.env, AVIOOS_INSTALL_DIR: `${symBin}/`, AVIOOS_DOWNLOAD_BASE: "https://example.invalid" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(symRun.exitCode).not.toBe(0);
    expect(symRun.stderr.toString()).toContain("symlink directory");

    // 3. Refuses unpinned moving release tag (`stable`), tag path-traversal (`v1.0.0/../../evil`), and invalid channel (`dev`) with human error messages.
    const movingRun = Bun.spawnSync(["sh", scriptPath], {
      env: { ...process.env, AVIOOS_VERSION: "stable", AVIOOS_INSTALL_DIR: join(tmpRoot, "mv-bin") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(movingRun.exitCode).not.toBe(0);
    expect(movingRun.stderr.toString()).toContain("is not a pinned release version");

    const traversalRun = Bun.spawnSync(["sh", scriptPath], {
      env: { ...process.env, AVIOOS_VERSION: "v1.0.0/../../evil", AVIOOS_INSTALL_DIR: join(tmpRoot, "tr-bin") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(traversalRun.exitCode).not.toBe(0);
    expect(traversalRun.stderr.toString()).toContain("is not a pinned release version");

    const devChanRun = Bun.spawnSync(["sh", scriptPath], {
      env: { ...process.env, AVIOOS_CHANNEL: "dev", AVIOOS_INSTALL_DIR: join(tmpRoot, "dev-ch-bin") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(devChanRun.exitCode).not.toBe(0);
    expect(devChanRun.stderr.toString()).toContain('unknown channel "dev"');

    // Multiline AVIOOS_VERSION and invalid/credentialed AVIOOS_RELEASE_HOST refused.
    const multilineVerRun = Bun.spawnSync(["sh", scriptPath], {
      env: { ...process.env, AVIOOS_VERSION: "v0.1.0-beta.1\n/../../evil", AVIOOS_INSTALL_DIR: join(tmpRoot, "ml-bin") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(multilineVerRun.exitCode).not.toBe(0);
    expect(multilineVerRun.stderr.toString()).toContain("is not a pinned release version");

    for (const badHost of ["http://127.0.0.1:9999", "https://user@example.com", "https://example.com\nevil"]) {
      const badHostRun = Bun.spawnSync(["sh", scriptPath], {
        env: { ...process.env, AVIOOS_RELEASE_HOST: badHost, AVIOOS_INSTALL_DIR: join(tmpRoot, "bh-bin") },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(badHostRun.exitCode).not.toBe(0);
      expect(badHostRun.stderr.toString()).toContain("release host must be an https:// URL");
    }

    // 3b. A56/DI11: refuses Intel Macs and macOS below 26 BEFORE downloading anything or creating install dir;
    // treats Rosetta (x86_64 + sysctl.proc_translated=1) as Apple silicon (darwin-arm64) while still enforcing macOS 26+.
    const curlSentinel = join(tmpRoot, "curl-called");
    const fakeIntelBin = join(tmpRoot, "fake-intel-bin");
    mkdirSync(fakeIntelBin, { recursive: true, mode: 0o755 });
    writeFileSync(
      join(fakeIntelBin, "uname"),
      '#!/bin/sh\ncase "$1" in\n  -s) printf "Darwin\\n" ;;\n  -m) printf "x86_64\\n" ;;\n  -r) printf "25.0.0\\n" ;;\n  *) printf "Darwin\\n" ;;\nesac\n',
      { mode: 0o755 },
    );
    writeFileSync(join(fakeIntelBin, "curl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${curlSentinel}"\nexit 99\n`, { mode: 0o755 });
    const intelInstallDir = join(tmpRoot, "intel-bin");
    const intelRun = Bun.spawnSync(["sh", scriptPath], {
      env: {
        ...process.env,
        PATH: `${fakeIntelBin}:/usr/bin:/bin:/usr/sbin`,
        AVIOOS_DOWNLOAD_BASE: "https://example.invalid",
        AVIOOS_INSTALL_DIR: intelInstallDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(intelRun.exitCode).not.toBe(0);
    expect(intelRun.stderr.toString()).toContain("avioos runs on Macs with Apple silicon.");
    expect(existsSync(curlSentinel)).toBe(false);
    expect(existsSync(intelInstallDir)).toBe(false);

    const fakeOldMacBin = join(tmpRoot, "fake-old-mac-bin");
    mkdirSync(fakeOldMacBin, { recursive: true, mode: 0o755 });
    writeFileSync(
      join(fakeOldMacBin, "uname"),
      '#!/bin/sh\ncase "$1" in\n  -s) printf "Darwin\\n" ;;\n  -m) printf "arm64\\n" ;;\n  -r) printf "24.6.0\\n" ;;\n  *) printf "Darwin\\n" ;;\nesac\n',
      { mode: 0o755 },
    );
    writeFileSync(join(fakeOldMacBin, "curl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${curlSentinel}"\nexit 99\n`, { mode: 0o755 });
    const oldMacInstallDir = join(tmpRoot, "old-mac-bin");
    const oldMacRun = Bun.spawnSync(["sh", scriptPath], {
      env: {
        ...process.env,
        PATH: `${fakeOldMacBin}:/usr/bin:/bin:/usr/sbin`,
        AVIOOS_DOWNLOAD_BASE: "https://example.invalid",
        AVIOOS_INSTALL_DIR: oldMacInstallDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(oldMacRun.exitCode).not.toBe(0);
    expect(oldMacRun.stderr.toString()).toContain("avioos needs macOS 26 or later.");
    expect(existsSync(curlSentinel)).toBe(false);
    expect(existsSync(oldMacInstallDir)).toBe(false);

    // Behavioral Rosetta check: x86_64 with sysctl.proc_translated=1 is treated as arm64 (requests avioos-darwin-arm64.zip,
    // never refused as Intel; still refuses Darwin 24.6.0 as macOS < 26).
    const fakeSysctl = join(tmpRoot, "fake-sysctl-rosetta");
    writeFileSync(fakeSysctl, '#!/bin/sh\nprintf "1\\n"\n', { mode: 0o755 });
    const rosettaScriptPath = join(tmpRoot, "install-rosetta-test.sh");
    writeFileSync(rosettaScriptPath, scriptText.replace("/usr/sbin/sysctl", fakeSysctl), { mode: 0o755 });

    const fakeRosettaOldBin = join(tmpRoot, "fake-rosetta-old-bin");
    mkdirSync(fakeRosettaOldBin, { recursive: true, mode: 0o755 });
    writeFileSync(
      join(fakeRosettaOldBin, "uname"),
      '#!/bin/sh\ncase "$1" in\n  -s) printf "Darwin\\n" ;;\n  -m) printf "x86_64\\n" ;;\n  -r) printf "24.6.0\\n" ;;\n  *) printf "Darwin\\n" ;;\nesac\n',
      { mode: 0o755 },
    );
    const rosettaOldRun = Bun.spawnSync(["sh", rosettaScriptPath], {
      env: {
        ...process.env,
        PATH: `${fakeRosettaOldBin}:/usr/bin:/bin:/usr/sbin`,
        AVIOOS_DOWNLOAD_BASE: "https://example.invalid",
        AVIOOS_INSTALL_DIR: join(tmpRoot, "rosetta-old-bin"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rosettaOldRun.exitCode).not.toBe(0);
    expect(rosettaOldRun.stderr.toString()).toContain("avioos needs macOS 26 or later.");
    expect(rosettaOldRun.stderr.toString()).not.toContain("Apple silicon");

    const rosettaCurlLog = join(tmpRoot, "rosetta-curl.log");
    const fakeRosettaOkBin = join(tmpRoot, "fake-rosetta-ok-bin");
    mkdirSync(fakeRosettaOkBin, { recursive: true, mode: 0o755 });
    writeFileSync(
      join(fakeRosettaOkBin, "uname"),
      '#!/bin/sh\ncase "$1" in\n  -s) printf "Darwin\\n" ;;\n  -m) printf "x86_64\\n" ;;\n  -r) printf "25.0.0\\n" ;;\n  *) printf "Darwin\\n" ;;\nesac\n',
      { mode: 0o755 },
    );
    writeFileSync(join(fakeRosettaOkBin, "ditto"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(fakeRosettaOkBin, "unzip"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      join(fakeRosettaOkBin, "curl"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${rosettaCurlLog}"\nOUT=""\nPREV=""\nfor a in "$@"; do\n  if [ "$PREV" = "-o" ]; then OUT="$a"; fi\n  PREV="$a"\ndone\nif [ -n "$OUT" ]; then printf '0000000000000000000000000000000000000000000000000000000000000000  avioos-darwin-arm64.zip\\n' > "$OUT"; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    const rosettaOkRun = Bun.spawnSync(["sh", rosettaScriptPath], {
      env: {
        ...process.env,
        PATH: `${fakeRosettaOkBin}:/usr/bin:/bin:/usr/sbin`,
        AVIOOS_DOWNLOAD_BASE: "https://example.invalid",
        AVIOOS_INSTALL_DIR: join(tmpRoot, "rosetta-ok-bin"),
        AVIOOS_APP_DIR: join(tmpRoot, "rosetta-ok-apps"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rosettaOkRun.stderr.toString()).not.toContain("Apple silicon");
    expect(rosettaOkRun.stderr.toString()).not.toContain("macOS 26");
    expect(readFileSync(rosettaCurlLog, "utf8")).toContain("avioos-darwin-arm64.zip");

    // 4. End-to-end install over local HTTPS server (verified with CURL_CA_BUNDLE) + bad-SHA refusal.
    const fixturesDir = join(repoRoot, "src/server/fixtures");
    const certPath = join(fixturesDir, "localhost.cert.pem");
    const keyPath = join(fixturesDir, "localhost.key.pem");
    const { dir: relDir } = makeArtifactDir("inst-v1", "installed-ok");
    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const built = buildReleaseMetadata({
      dir: relDir,
      version: "1.0.0",
      channel: "stable",
      baseUrl: "https://localhost:443/dl",
      changes: "test",
      releasePrivateKey: rk.privateHex,
      freshnessPrivateKey: fk.privateHex,
    });
    writeFileSync(join(relDir, "SHA256SUMS"), built.sha256sums);

    let corruptSums = false;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
      fetch(req) {
        const name = new URL(req.url).pathname.replace(/^\/+/, "");
        if (name === "SHA256SUMS" && corruptSums) {
          return new Response(`${"0".repeat(64)}  avioos-darwin-arm64.zip\n${"0".repeat(64)}  avioos-linux-x64.gz\n${"0".repeat(64)}  avioos-linux-arm64.gz\n${"0".repeat(64)}  avioos-linux-x64-musl.gz\n${"0".repeat(64)}  avioos-linux-arm64-musl.gz\n`);
        }
        const f = join(relDir, name);
        if (!existsSync(f)) return new Response("not found", { status: 404 });
        return new Response(Bun.file(f));
      },
    });
    try {
      const runAsync = async (cmd: string[], env: Record<string, string | undefined>) => {
        const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr };
      };
      const installBin = join(tmpRoot, "clean-bin");
      const installAppDir = join(tmpRoot, "clean-apps");
      const lsregisterLog = join(tmpRoot, "lsregister.log");
      const fakeLsregister = join(tmpRoot, "fake-lsregister");
      writeFileSync(fakeLsregister, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${lsregisterLog}"\nexit 0\n`, { mode: 0o755 });
      // On macOS, install.sh fails closed when APPLE_TEAM_ID is empty (DI15) or AVIOOS_LSREGISTER is invalid (#188).
      let runScriptPath = scriptPath;
      if (process.platform === "darwin") {
        const badLsr = await runAsync(["sh", scriptPath], {
          ...process.env,
          AVIOOS_LSREGISTER: "relative/lsregister",
          AVIOOS_INSTALL_DIR: join(tmpRoot, "bad-lsr-bin"),
          AVIOOS_APP_DIR: join(tmpRoot, "bad-lsr-apps"),
          AVIOOS_DOWNLOAD_BASE: `https://127.0.0.1:${srv.port}`,
          CURL_CA_BUNDLE: certPath,
          PATH: "/usr/bin:/bin:/usr/sbin",
        });
        expect(badLsr.exitCode).not.toBe(0);
        expect(badLsr.stderr).toContain("AVIOOS_LSREGISTER must be an absolute path");

        const unpinnedPath = join(tmpRoot, "install-unpinned.sh");
        writeFileSync(unpinnedPath, scriptText.replace(`APPLE_TEAM_ID="${BUILTIN_APPLE_TEAM_ID}"`, 'APPLE_TEAM_ID=""'), { mode: 0o755 });
        const failUnpinned = await runAsync(["sh", unpinnedPath], {
          ...process.env,
          AVIOOS_LSREGISTER: fakeLsregister,
          AVIOOS_INSTALL_DIR: installBin,
          AVIOOS_APP_DIR: installAppDir,
          AVIOOS_DOWNLOAD_BASE: `https://127.0.0.1:${srv.port}`,
          CURL_CA_BUNDLE: certPath,
          PATH: "/usr/bin:/bin:/usr/sbin",
        });
        expect(failUnpinned.exitCode).not.toBe(0);
        expect(failUnpinned.stderr).toContain("Team ID is not configured");
        expect(existsSync(join(installAppDir, "avioos.app"))).toBe(false);

        // Test copy exercising real `/usr/bin/codesign -R` on BOTH outer avioos.app and nested avioos-notify.app!
        runScriptPath = join(tmpRoot, "install-mac-test.sh");
        const patched = scriptText
          .replace(`APPLE_TEAM_ID="${BUILTIN_APPLE_TEAM_ID}"`, 'APPLE_TEAM_ID="TESTTEAM01"')
          .replace(
            `CODESIGN_REQ='=anchor apple generic and identifier "com.avioos.avioos" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "'"$APPLE_TEAM_ID"'"'`,
            `CODESIGN_REQ='=identifier "${TEST_BUNDLE_ID}"'`,
          )
          .replace(
            `HELPER_CODESIGN_REQ='=anchor apple generic and identifier "com.avioos.avioos.notify" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "'"$APPLE_TEAM_ID"'"'`,
            `HELPER_CODESIGN_REQ='=identifier "${TEST_NOTIFY_BUNDLE_ID}"'`,
          );
        writeFileSync(runScriptPath, patched, { mode: 0o755 });
      }
      const okRun = await runAsync(["sh", runScriptPath], {
        ...process.env,
        HOME: join(tmpRoot, "clean-home"),
        AVIOOS_LSREGISTER: fakeLsregister,
        AVIOOS_INSTALL_DIR: installBin,
        AVIOOS_APP_DIR: installAppDir,
        AVIOOS_DOWNLOAD_BASE: `https://127.0.0.1:${srv.port}`,
        CURL_CA_BUNDLE: certPath,
        PATH: "/usr/bin:/bin:/usr/sbin",
      });
      expect(okRun.exitCode).toBe(0);
      expect(existsSync(join(installBin, "avioos"))).toBe(true);
      expect(okRun.stdout).toContain("avioos start");
      // DI11 (#277): it says each step; into a pipe nothing is drawn, and a download with no byte for 30 seconds is given up.
      expect(okRun.stdout.split("\n").slice(0, 3).map(line => line.split(" ")[0])).toEqual(["Downloading", "Checking", "Putting"]);
      expect(okRun.stderr).not.toContain("#");
      expect(okRun.stdout).toContain("export PATH=");
      if (process.platform === "darwin") {
        expect(existsSync(join(installAppDir, "avioos.app/Contents/MacOS/avioos"))).toBe(true);
        expect(okRun.stdout).toContain("~/.zshrc");
        // #188: install.sh registers BOTH avioos.app and nested Contents/Helpers/avioos-notify.app!
        const lsrLines = readFileSync(lsregisterLog, "utf8").trim().split("\n");
        expect(lsrLines).toContain(`-f ${join(installAppDir, "avioos.app")}`);
        expect(lsrLines).toContain(`-f ${join(installAppDir, "avioos.app", "Contents", "Helpers", "avioos-notify.app")}`);
        // Re-install over existing avioos.app must NOT nest avioos.app/avioos.app!
        // #221: unregister existing bundle before install.sh atomically replaces and deletes it.
        unregisterTestBundlesUnder(installAppDir);
        const reinstallRun = await runAsync(["sh", runScriptPath], {
          ...process.env,
          HOME: join(tmpRoot, "clean-home"),
          AVIOOS_LSREGISTER: fakeLsregister,
          AVIOOS_INSTALL_DIR: installBin,
          AVIOOS_APP_DIR: installAppDir,
          AVIOOS_DOWNLOAD_BASE: `https://127.0.0.1:${srv.port}`,
          CURL_CA_BUNDLE: certPath,
          PATH: "/usr/bin:/bin:/usr/sbin",
        });
        expect(reinstallRun.exitCode).toBe(0);
        expect(existsSync(join(installAppDir, "avioos.app/avioos.app"))).toBe(false);
      }
      const execOut = Bun.spawnSync([join(installBin, "avioos")], { stdout: "pipe", stderr: "pipe" });
      expect(execOut.stdout.toString()).toContain("installed-ok");

      // Bad checksum refused without overwriting installed binary.
      corruptSums = true;
      const badBin = join(tmpRoot, "bad-sha-bin");
      const badRun = await runAsync(["sh", runScriptPath], {
        ...process.env,
        AVIOOS_LSREGISTER: fakeLsregister,
        AVIOOS_INSTALL_DIR: badBin,
        AVIOOS_APP_DIR: join(tmpRoot, "bad-sha-apps"),
        AVIOOS_DOWNLOAD_BASE: `https://127.0.0.1:${srv.port}`,
        CURL_CA_BUNDLE: certPath,
      });
      expect(badRun.exitCode).not.toBe(0);
      expect(badRun.stderr).toContain("SHA-256 mismatch");
      expect(existsSync(join(badBin, "avioos"))).toBe(false);
    } finally {
      unregisterTestBundlesUnder(join(tmpRoot, "clean-apps"));
      srv.stop(true);
    }

    // 5. DI11 (#137): beta fallback when /releases/latest redirects to /releases (no stable yet) + security guards.
    const { dir: betaDir } = makeArtifactDir("inst-beta-1", "installed-beta-1");
    const betaBuilt = buildReleaseMetadata({
      dir: betaDir,
      version: "0.1.0-beta.1",
      channel: "beta",
      baseUrl: "https://localhost:443/dl",
      changes: "First beta",
      releasePrivateKey: rk.privateHex,
      freshnessPrivateKey: fk.privateHex,
    });
    writeFileSync(join(betaDir, "SHA256SUMS"), betaBuilt.sha256sums);

    let betaMode: "ok" | "none" | "dev-in-beta" | "multiline" | "oversized" | "oversized-chunked" = "ok";
    const seenPaths: string[] = [];
    const hostSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
      fetch(req) {
        const u = new URL(req.url);
        seenPaths.push(u.pathname);
        if (u.pathname === "/fnetai/atom/releases/latest") {
          return new Response(null, { status: 302, headers: { location: `${u.origin}/fnetai/atom/releases` } });
        }
        if (u.pathname === "/fnetai/atom/releases") {
          return new Response("releases list", { status: 200 });
        }
        if (u.pathname === "/fnetai/atom/releases/download/stable/release.json") {
          return new Response("not found", { status: 404 });
        }
        if (u.pathname === "/fnetai/atom/releases/download/beta/release.json") {
          if (betaMode === "none") return new Response("not found", { status: 404 });
          if (betaMode === "dev-in-beta") {
            return new Response(JSON.stringify({ version: "0.1.0-dev.1", channel: "beta" }), { status: 200 });
          }
          if (betaMode === "multiline") {
            return new Response('{"version": "0.1.0-beta.1\n/../../dev", "channel": "beta"}', { status: 200 });
          }
          if (betaMode === "oversized") {
            return new Response(`${" ".repeat(70_000)}${new TextDecoder().decode(betaBuilt.releaseBytes)}`, { status: 200 });
          }
          if (betaMode === "oversized-chunked") {
            const payload = new TextEncoder().encode(`${" ".repeat(70_000)}${new TextDecoder().decode(betaBuilt.releaseBytes)}`);
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(payload.subarray(0, 35_000));
                controller.enqueue(payload.subarray(35_000));
                controller.close();
              },
            });
            return new Response(stream, { status: 200 });
          }
          return new Response(betaBuilt.releaseBytes, { status: 200 });
        }
        if (u.pathname.startsWith("/fnetai/atom/releases/download/v0.1.0-beta.1/")) {
          const assetName = u.pathname.slice("/fnetai/atom/releases/download/v0.1.0-beta.1/".length);
          const f = join(betaDir, assetName);
          if (!existsSync(f)) return new Response("not found", { status: 404 });
          return new Response(Bun.file(f));
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const runAsync = async (cmd: string[], env: Record<string, string | undefined>) => {
        const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr };
      };
      const releaseHost = `https://127.0.0.1:${hostSrv.port}`;
      const betaScriptPath = process.platform === "darwin" ? join(tmpRoot, "install-mac-test.sh") : scriptPath;
      const betaLsregister = join(tmpRoot, "fake-lsregister");

      // Auto-fallback to beta when /releases/latest redirects to /releases and stable is absent.
      const betaBin = join(tmpRoot, "beta-fallback-bin");
      const betaRun = await runAsync(["sh", betaScriptPath], {
        ...process.env,
        HOME: join(tmpRoot, "beta-home"),
        AVIOOS_LSREGISTER: betaLsregister,
        AVIOOS_INSTALL_DIR: betaBin,
        AVIOOS_APP_DIR: join(tmpRoot, "beta-apps"),
        AVIOOS_RELEASE_HOST: releaseHost,
        CURL_CA_BUNDLE: certPath,
        PATH: "/usr/bin:/bin:/usr/sbin",
      });
      expect(betaRun.exitCode).toBe(0);
      expect(betaRun.stdout).toContain("No stable release yet — installing latest beta (v0.1.0-beta.1).");
      expect(existsSync(join(betaBin, "avioos"))).toBe(true);
      // Verify it downloaded SHA256SUMS + binary from pinned tag v0.1.0-beta.1, NEVER from /download/beta or /download/dev!
      expect(seenPaths.some(p => p === "/fnetai/atom/releases/download/v0.1.0-beta.1/SHA256SUMS")).toBe(true);
      expect(seenPaths.some(p => p.startsWith("/fnetai/atom/releases/download/dev/"))).toBe(false);
      expect(seenPaths.some(p => p === "/fnetai/atom/releases/download/beta/SHA256SUMS")).toBe(false);

      // Explicit AVIOOS_CHANNEL=beta works directly.
      const explicitBetaBin = join(tmpRoot, "explicit-beta-bin");
      const explicitBetaRun = await runAsync(["sh", betaScriptPath], {
        ...process.env,
        HOME: join(tmpRoot, "explicit-beta-home"),
        AVIOOS_LSREGISTER: betaLsregister,
        AVIOOS_CHANNEL: "beta",
        AVIOOS_INSTALL_DIR: explicitBetaBin,
        AVIOOS_APP_DIR: join(tmpRoot, "explicit-beta-apps"),
        AVIOOS_RELEASE_HOST: releaseHost,
        CURL_CA_BUNDLE: certPath,
        PATH: "/usr/bin:/bin:/usr/sbin",
      });
      expect(explicitBetaRun.exitCode).toBe(0);
      expect(existsSync(join(explicitBetaBin, "avioos"))).toBe(true);

      // Rejects -dev version, multiline version, oversized release.json (> 64 KiB, fixed & chunked), and prints human message when none found.
      for (const mode of ["dev-in-beta", "multiline", "oversized", "oversized-chunked", "none"] as const) {
        betaMode = mode;
        const failBin = join(tmpRoot, `beta-fail-${mode}`);
        const failRun = await runAsync(["sh", scriptPath], {
          ...process.env,
          AVIOOS_LSREGISTER: betaLsregister,
          AVIOOS_INSTALL_DIR: failBin,
          AVIOOS_RELEASE_HOST: releaseHost,
          CURL_CA_BUNDLE: certPath,
          PATH: "/usr/bin:/bin:/usr/sbin",
        });
        expect(failRun.exitCode).not.toBe(0);
        expect(failRun.stderr).toContain("could not find a published avioos release");
        expect(failRun.stderr).toContain("AVIOOS_VERSION=");
        expect(existsSync(join(failBin, "avioos"))).toBe(false);
      }
    } finally {
      unregisterTestBundlesUnder(join(tmpRoot, "beta-apps"));
      unregisterTestBundlesUnder(join(tmpRoot, "explicit-beta-apps"));
      hostSrv.stop(true);
    }
  }, 30_000);

  test("DI6 DI11 DI12 Homebrew formula, Dockerfile, entitlements, and workflow secret boundaries match contract", () => {
    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const { dir } = makeArtifactDir("brew-v1");
    const built = buildReleaseMetadata({
      dir,
      version: "1.2.3",
      channel: "stable",
      baseUrl: "https://github.com/fnetai/atom/releases/download/v1.2.3",
      changes: "test",
      releasePrivateKey: rk.privateHex,
      freshnessPrivateKey: fk.privateHex,
    });
    const formula = renderHomebrewFormula(built.manifest);
    expect(formula).toContain('version "1.2.3"');
    expect(formula).toContain(built.manifest.files["darwin-arm64"]!.sha256);
    expect(formula).toContain(built.manifest.files["linux-x64"]!.sha256);
    expect(formula).toContain('bin.install_symlink prefix/"avioos.app/Contents/MacOS/avioos" => "avioos"');
    expect(formula).toContain('bin.install binary => "avioos"');
    expect(formula).toContain("def post_install");
    expect(formula).toContain("lsregister");
    expect(formula).toContain('quiet_system lsregister, "-f", "#{opt_prefix}/avioos.app"');
    expect(formula).toContain("avioos.app/Contents/Helpers/avioos-notify.app");
    expect(formula).toContain("avioos start");
    expect(formula).not.toContain("service do"); // DI11: never starts a service automatically.
    const templateFormula = readFileSync(join(repoRoot, "packaging/homebrew/avioos.rb"), "utf8");
    for (const rb of [formula, templateFormula]) {
      const macMatch = rb.match(/on_macos do([\s\S]*?)^\s{2}end/m);
      expect(macMatch).not.toBeNull();
      const macBlock = macMatch![1]!;
      const outsideMac = rb.replace(macMatch![0], "");
      expect(macBlock).toContain("depends_on macos: :tahoe");
      expect(macBlock).toContain("depends_on arch: :arm64");
      expect(macBlock).toContain("avioos-darwin-arm64.zip");
      expect(macBlock).not.toContain("on_intel");
      expect(outsideMac).not.toContain("depends_on macos:");
      expect(outsideMac).not.toContain("depends_on arch:");
      expect(rb).not.toContain("darwin-x64");
      const linuxMatch = rb.match(/on_linux do([\s\S]*?)^\s{2}end/m);
      expect(linuxMatch).not.toBeNull();
      expect(linuxMatch![1]).toContain("on_arm do");
      expect(linuxMatch![1]).toContain("on_intel do");
    }
    // Reject Ruby string injection in manifest URLs.
    expect(() =>
      renderHomebrewFormula({
        ...built.manifest,
        files: {
          ...built.manifest.files,
          "darwin-arm64": { ...built.manifest.files["darwin-arm64"]!, url: 'https://example.com/#{system("id")}' },
        },
      }),
    ).toThrow();

    // DI6 entitlements: ONLY com.apple.security.cs.allow-jit.
    const entitlements = readFileSync(join(repoRoot, "scripts/release/entitlements.plist"), "utf8");
    expect(entitlements).toContain("com.apple.security.cs.allow-jit");
    expect(entitlements.match(/<key>/g)?.length).toBe(1);

    // DI15: the Apple Team ID is pinned, and install.sh and the program pin the same one, so a beta or
    // stable release can be installed and can update itself on macOS.
    expect(BUILTIN_APPLE_TEAM_ID).toMatch(APPLE_TEAM_ID_RE);
    const installTeam = readFileSync(join(repoRoot, "install.sh"), "utf8").match(/^\s*APPLE_TEAM_ID="([^"]*)"$/m)?.[1];
    expect(installTeam).toBe(BUILTIN_APPLE_TEAM_ID);

    // DI12 Dockerfile: distroless nonroot, uid 65532, SH4 splitting flags, AVIOOS_UPDATES=no, AVIOOS_KEY_IN_ENVIRONMENT=no, no listen/plain_http/origin defaults.
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("FROM --platform=$BUILDPLATFORM");
    expect(dockerfile).toContain("--splitting --minify-whitespace --minify-syntax --public-path /");
    expect(dockerfile).toContain("gcr.io/distroless/base-debian12:nonroot");
    // Base images pinned by digest, so a re-run of the release's container job rebuilds the same image.
    for (const from of dockerfile.split("\n").filter(l => l.startsWith("FROM "))) {
      expect(from).toMatch(/@(sha256:[0-9a-f]{64}|\$\{BUN_IMAGE_DIGEST\})(\s|$)/);
    }
    expect(dockerfile).toMatch(/^ARG BUN_IMAGE_DIGEST=sha256:[0-9a-f]{64}$/m);
    const bunPin = dockerfile.match(/^ARG BUN_VERSION=(\S+)$/m)?.[1];
    expect(bunPin).toBe(readFileSync(join(repoRoot, ".bun-version"), "utf8").trim());
    expect(dockerfile).toContain("USER nonroot:nonroot");
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/avioos"]');
    expect(dockerfile).toContain('CMD ["serve"]');
    expect(dockerfile).toContain("AVIOOS_UPDATES=no");
    expect(dockerfile).toContain("AVIOOS_KEY_IN_ENVIRONMENT=no");
    expect(dockerfile).not.toContain("AVIOOS_LISTEN=");
    expect(dockerfile).not.toContain("AVIOOS_PLAIN_HTTP=");
    expect(dockerfile).not.toContain("AVIOOS_ORIGIN=");

    // DI6 workflow syntax and secret boundaries:
    for (const wfFile of ["test.yml", "dev-release.yml", "refresh-freshness.yml", "release.yml"]) {
      const parsed = Bun.YAML.parse(readFileSync(join(repoRoot, ".github/workflows", wfFile), "utf8"));
      expect(parsed).toBeTruthy();
    }
    const stripYamlComments = (s: string) => s.split("\n").filter(line => !/^\s*#/.test(line)).join("\n");

    const testWf = stripYamlComments(readFileSync(join(repoRoot, ".github/workflows/test.yml"), "utf8"));
    expect(testWf).not.toContain("AVIOOS_RELEASE_SIGNING_KEY");
    expect(testWf).not.toContain("AVIOOS_FRESHNESS_SIGNING_KEY");
    expect(testWf).not.toContain("APPLE_");
    const testParsed = Bun.YAML.parse(testWf) as {
      permissions?: Record<string, string>;
      jobs: Record<string, { permissions?: Record<string, string>; secrets?: unknown }>;
    };
    expect(testParsed.permissions).toEqual({ contents: "read" });
    for (const jobName of ["plan", "fast", "formats", "full", "ci"]) {
      expect(testParsed.jobs[jobName]?.permissions).toBeUndefined();
      expect(testParsed.jobs[jobName]?.secrets).toBeUndefined();
    }
    expect(testParsed.jobs["dev-release"]?.permissions).toEqual({
      contents: "write",
      "id-token": "write",
      attestations: "write",
    });

    const devWf = stripYamlComments(readFileSync(join(repoRoot, ".github/workflows/dev-release.yml"), "utf8"));
    expect(devWf).toContain("vars.DEV_RELEASE_ENABLED == 'true'");
    expect(devWf).toContain("environment: dev-release");
    expect(devWf).toContain("--splitting --minify-whitespace --minify-syntax --public-path /");
    expect(devWf).toContain("apk add --no-cache libgcc libstdc++");
    expect(devWf).toContain("secrets.AVIOOS_DEV_SIGNING_KEY");
    expect(devWf).toContain("secrets.AVIOOS_DEV_FRESHNESS_SIGNING_KEY");
    expect(devWf).not.toContain("AVIOOS_RELEASE_SIGNING_KEY");
    expect(devWf).not.toContain("AVIOOS_FRESHNESS_SIGNING_KEY");
    expect(devWf).not.toContain("APPLE_DEVELOPER_ID");
    expect(devWf).toContain("actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8");
    expect(devWf).toContain("release-out/avioos-*.gz");
    expect(devWf).toContain("release-out/avioos-*.zip");
    expect(devWf).toContain("build-macos-bundle.ts");
    expect(devWf).toContain("os: ${{ vars.RUNNER_MACOS || 'macos-26' }}");
    expect(devWf).not.toContain("darwin-x64");
    expect(devWf).not.toContain("macos-15-intel");
    expect(devWf).not.toContain("macos-latest");

    const devParsed = Bun.YAML.parse(devWf) as {
      permissions?: Record<string, string>;
      jobs: Record<string, { permissions?: Record<string, string> }>;
    };
    expect(devParsed.permissions).toEqual({ contents: "read" });
    expect(devParsed.jobs.meta?.permissions).toBeUndefined();
    expect(devParsed.jobs.build?.permissions).toBeUndefined();
    expect(devParsed.jobs.publish?.permissions).toEqual({
      contents: "write",
      "id-token": "write",
      attestations: "write",
    });

    const freshWf = stripYamlComments(readFileSync(join(repoRoot, ".github/workflows/refresh-freshness.yml"), "utf8"));
    expect(freshWf).toContain("vars.FRESHNESS_ENABLED == 'true'");
    expect(freshWf).toContain("environment: freshness");
    expect(freshWf).toContain("secrets.AVIOOS_FRESHNESS_SIGNING_KEY");
    expect(freshWf).toContain("secrets.AVIOOS_DEV_FRESHNESS_SIGNING_KEY");
    expect(freshWf).not.toContain("AVIOOS_RELEASE_SIGNING_KEY");
    expect(freshWf).not.toContain("AVIOOS_DEV_SIGNING_KEY");
    expect(freshWf).not.toContain("APPLE_DEVELOPER_ID");
    expect(freshWf).not.toContain("attestations:");
    expect(freshWf).not.toContain("id-token:");

    const relWf = stripYamlComments(readFileSync(join(repoRoot, ".github/workflows/release.yml"), "utf8"));
    expect(relWf).toContain("vars.RELEASE_ENABLED == 'true'");
    expect(relWf).toContain('tags:\n      - "v*"');
    expect(relWf).not.toContain("pull_request");
    expect(relWf).toContain("environment: release");
    expect(relWf).toContain("--splitting --minify-whitespace --minify-syntax --public-path /");
    expect(relWf).toContain("apk add --no-cache libgcc libstdc++");
    expect(relWf).toContain("com\\.avioos\\.avioos");
    expect(relWf).toContain("scripts/release/entitlements.plist");
    expect(relWf).toContain('NOTARY_STATUS}" != "Accepted"');
    expect(relWf).toContain("--latest=false");
    expect(relWf).toContain("cosign sign");
    expect(relWf).toContain("xcrun stapler staple");
    expect(relWf).toContain("xcrun stapler validate");
    expect(relWf).toContain("spctl --assess --type execute");
    expect(relWf).toContain("ditto -c -k --keepParent --norsrc --noextattr");
    expect(relWf).toContain("actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8");
    expect(relWf).toContain("release-out/avioos-*.zip");
    expect(relWf).toContain("release-out/avioos-*.gz");
    expect(relWf).toContain("os: ${{ vars.RUNNER_MACOS || 'macos-26' }}");
    expect(relWf).toContain("runs-on: ${{ vars.RUNNER_MACOS || 'macos-26' }}");
    expect(relWf).not.toContain("darwin-x64");
    expect(relWf).not.toContain("macos-15-intel");
    expect(relWf).not.toContain("macos-latest");

    const relParsed = Bun.YAML.parse(relWf) as {
      permissions?: Record<string, string>;
      jobs: Record<string, { permissions?: Record<string, string> }>;
    };
    expect(relParsed.permissions).toEqual({ contents: "read" });
    expect(relParsed.jobs.meta?.permissions).toEqual({ contents: "read", issues: "read" });
    expect(relParsed.jobs.build?.permissions).toBeUndefined();
    expect(relParsed.jobs["sign-macos"]).toBeUndefined();
    expect(relParsed.jobs.publish).toBeUndefined();
    expect(relParsed.jobs["sign-and-publish"]?.permissions).toEqual({
      contents: "write",
      "id-token": "write",
      attestations: "write",
    });
    expect(relParsed.jobs.container?.permissions).toEqual({
      contents: "read",
      packages: "write",
      "id-token": "write",
    });
  }, 30_000);

  test("DI6 make-keys.ts writes 5 Ed25519 keys (0700 dir, 0600 files), refuses non-empty/symlink dir, and never prints private keys", async () => {
    const scratch = join(tmpRoot, "make-keys-scratch");
    const outDir = join(scratch, "keys");
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    try {
      const proc = Bun.spawn(["bun", join(repoRoot, "scripts/release/make-keys.ts"), outDir], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(0);
      expect(stderr).toBe("");

      // Folder is 0700 and every key file is 0600 valid 64-hex Ed25519 private key.
      expect(lstatSync(outDir).mode & 0o777).toBe(0o700);
      const expectedFiles = ["release.key", "freshness.key", "dev.key", "dev-freshness.key", "offline.key"];
      for (const f of expectedFiles) {
        const p = join(outDir, f);
        expect(lstatSync(p).mode & 0o777).toBe(0o600);
        const privHex = readFileSync(p, "utf8").trim();
        expect(privHex).toMatch(/^[0-9a-f]{64}$/);
        // Private key bytes must NEVER appear on stdout!
        expect(stdout).not.toContain(privHex);
        // Must parse cleanly with src/cli/keys.ts.
        expect(() => parseEd25519PrivateKey(privHex, f)).not.toThrow();
      }
      // Public keys are printed in src/cli/keys.ts constant format.
      expect(stdout).toContain("BUILTIN_RELEASE_PUBLIC_KEY");
      expect(stdout).toContain("BUILTIN_FRESHNESS_PUBLIC_KEY");
      expect(stdout).toContain("BUILTIN_OFFLINE_PUBLIC_KEY");
      expect(stdout).toContain("BUILTIN_DEV_RELEASE_PUBLIC_KEY");
      expect(stdout).toContain("BUILTIN_DEV_FRESHNESS_PUBLIC_KEY");

      // Refuses non-empty folder.
      expect(() => makeReleaseKeys(outDir)).toThrow(/not empty/i);

      // Refuses symlink target.
      const symTarget = join(scratch, "empty-real");
      mkdirSync(symTarget, { mode: 0o700 });
      const symLink = join(scratch, "sym-keys");
      symlinkSync(symTarget, symLink);
      expect(() => makeReleaseKeys(symLink)).toThrow(/not a real directory/i);

      // Generated keys actually sign and verify with buildReleaseMetadata + verifyRelease.
      const relPriv = readFileSync(join(outDir, "release.key"), "utf8").trim();
      const freshPriv = readFileSync(join(outDir, "freshness.key"), "utf8").trim();
      const relPubMatch = stdout.match(/BUILTIN_RELEASE_PUBLIC_KEY = "([0-9a-f]{64})"/);
      const freshPubMatch = stdout.match(/BUILTIN_FRESHNESS_PUBLIC_KEY = "([0-9a-f]{64})"/);
      const offPubMatch = stdout.match(/BUILTIN_OFFLINE_PUBLIC_KEY = "([0-9a-f]{64})"/);
      expect(relPubMatch).not.toBeNull();
      expect(freshPubMatch).not.toBeNull();
      expect(offPubMatch).not.toBeNull();
      const { dir } = makeArtifactDir("make-keys-verify");
      const built = buildReleaseMetadata({
        dir,
        version: "1.0.0",
        channel: "stable",
        baseUrl: "https://github.com/fnetai/atom/releases/download/v1.0.0",
        changes: "First release",
        releasePrivateKey: relPriv,
        freshnessPrivateKey: freshPriv,
      });
      const verified = verifyRelease(built.releaseBytes, built.releaseSig, {
        currentVersion: "0.9.0",
        channel: "stable",
        roots: { release: relPubMatch![1]!, freshness: freshPubMatch![1]!, offline: offPubMatch![1]! },
        freshBytes: built.freshBytes,
        freshSig: built.freshSig,
      });
      expect(verified.manifest.version).toBe("1.0.0");
      expect(verified.freshness.fresh).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
