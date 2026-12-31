// DI5, DI6, DI7, DI10, DI13, DI15: macOS `avioos.app` bundle packaging, strict in-process ZIP
// extraction, `/usr/bin/codesign -R`, atomic JXA `renamex_np` update & idempotent clone-and-swap
// rollback, `409 update.reinstall`, `uninstall` symlink hygiene, Homebrew `opt/avioos` parity,
// `AssociatedBundleIdentifiers` + `lsregister`, and Finder/Spotlight LaunchServices UX.

import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  assembleMacBundle,
  bundleVersionsFor,
  compileNotifyHelperCached,
  renderInfoPlist,
  renderNotifyInfoPlist,
  unregisterTestBundlesUnder,
  zipMacBundle,
} from "../../scripts/release/build-macos-bundle";
import { buildReleaseMetadata } from "../../scripts/release/build-release";
import { FORMAT } from "../kernel/store";
import {
  designatedRequirementFor,
  MACOS_CODESIGN,
  MACOS_CP,
  MACOS_LAUNCHCTL,
  MACOS_LSREGISTER,
  MACOS_NOTIFY_BUNDLE_ID,
  MACOS_OPEN,
  MACOS_OSASCRIPT,
  notifyExecPathOf,
  notifyHelperPathOf,
  registerBundleWithLaunchServices,
  resolveMacBundle,
  resolveSafeNotifyExec,
  resolveStableLaunchdExecPath,
  unregisterBundleWithLaunchServices,
  verifyMacBundleSignature,
  withUpdateLock,
  withUpdateLockSync,
} from "./bundle";
import { CLI_WORDS } from "./words";
import { dispatch, type DispatchContext } from "./dispatch";
import { CliError, EXIT_FAIL, EXIT_OK, EXIT_USAGE, type CliCode } from "./errors";
import { generateTestKeyPair, type TrustRoots } from "./keys";
import { dataDir, launchAgentsDir, launchdPlistPath, profileDir } from "./paths";
import { expectedAssetForTarget, isBundleTarget, RELEASE_TARGETS } from "./release";
import { defaultCommandRunner, type CommandRunner } from "./service";
import { buildTestMacBundleZip, buildTestZip } from "./testing-zip";
import { extractMacBundleZip, parseAndVerifyMacBundleZip } from "./zip";

const tmpRoot = realpathSync(mkdtempSync("/tmp/av-di15-"));
// #188/#221: never build on-disk test `.app` bundles with production `com.avioos.avioos*` IDs.
const TEST_BUNDLE_ID = `com.avioos.test.bundle.${randomBytes(4).toString("hex")}`;
const TEST_NOTIFY_BUNDLE_ID = `${TEST_BUNDLE_ID}.notify`;
afterAll(() => {
  unregisterTestBundlesUnder(tmpRoot);
  rmSync(tmpRoot, { recursive: true, force: true });
});

function rewriteTestCodesignReq(args: string[]): string[] {
  return args.map(a =>
    a
      .replaceAll('=identifier "com.avioos.avioos.notify"', `=identifier "${TEST_NOTIFY_BUNDLE_ID}"`)
      .replaceAll('=identifier "com.avioos.avioos"', `=identifier "${TEST_BUNDLE_ID}"`),
  );
}

function expectCliCode(fn: () => unknown, code: CliCode): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe(code);
    return;
  }
  throw new Error(`Expected CliError(${code})`);
}

function compiledNotifyBinForTests(): string {
  return compileNotifyHelperCached();
}

function adHocSignInsideOut(appPath: string): void {
  const helperApp = notifyHelperPathOf(appPath);
  if (existsSync(helperApp)) {
    const hcs = Bun.spawnSync([MACOS_CODESIGN, "--force", "--sign", "-", helperApp], { stdout: "pipe", stderr: "pipe" });
    if (hcs.exitCode !== 0) throw new Error(`ad-hoc sign helper failed: ${hcs.stderr.toString()}`);
  }
  const cs = Bun.spawnSync([MACOS_CODESIGN, "--force", "--sign", "-", appPath], { stdout: "pipe", stderr: "pipe" });
  if (cs.exitCode !== 0) throw new Error(`ad-hoc sign failed: ${cs.stderr.toString()}`);
}

function makeSignedBundleRelease(
  dir: string,
  version: string,
  payloadTag: string,
  rk: { privateHex: string },
  fk: { privateHex: string },
  feedBase: string,
  channel: "stable" | "beta" | "dev" = "dev",
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const target of RELEASE_TARGETS) {
    const raw = new TextEncoder().encode(`#!/bin/sh\necho '${payloadTag}-${version}-${target}'\n`);
    const asset = expectedAssetForTarget(target);
    if (isBundleTarget(target)) {
      if (process.platform === "darwin") {
        const binTmp = join(dir, `.bin-${target}`);
        const appTmp = join(dir, `.app-${target}`, "avioos.app");
        writeFileSync(binTmp, raw, { mode: 0o755 });
        assembleMacBundle({
          binaryPath: binTmp,
          outAppPath: appTmp,
          version,
          notifyBinaryPath: compiledNotifyBinForTests(),
          bundleId: TEST_BUNDLE_ID,
          notifyBundleId: TEST_NOTIFY_BUNDLE_ID,
        });
        adHocSignInsideOut(appTmp);
        zipMacBundle(appTmp, join(dir, asset));
        unregisterTestBundlesUnder(join(dir, `.app-${target}`));
        rmSync(binTmp, { force: true });
        rmSync(join(dir, `.app-${target}`), { recursive: true, force: true });
      } else {
        writeFileSync(join(dir, asset), buildTestMacBundleZip(raw, version));
      }
    } else {
      writeFileSync(join(dir, asset), Bun.gzipSync(raw));
    }
  }
  const built = buildReleaseMetadata({
    dir,
    version,
    channel,
    baseUrl: `${feedBase}/v${version}`,
    changes: `Release ${version}`,
    releasePrivateKey: rk.privateHex,
    freshnessPrivateKey: fk.privateHex,
  });
  writeFileSync(join(dir, "release.json"), built.releaseBytes);
  writeFileSync(join(dir, "release.json.sig"), built.releaseSig);
  writeFileSync(join(dir, "fresh.json"), built.freshBytes);
  writeFileSync(join(dir, "fresh.json.sig"), built.freshSig);
  return built;
}

describe("DI15: macOS avioos.app bundle, strict ZIP extractor, codesign -R, atomic swap, and Finder launch", () => {
  test("DI15 Info.plist rendering, strictly numeric CFBundleVersion, and designated codesign -R rules", () => {
    expect(bundleVersionsFor("1.2.3")).toEqual({ shortVersion: "1.2.3", bundleVersion: "1.2.3" });
    expect(bundleVersionsFor("0.2.0-beta.4")).toEqual({ shortVersion: "0.2.0", bundleVersion: "0.2.0.4" });
    expect(bundleVersionsFor("0.2.0-dev.42")).toEqual({ shortVersion: "0.2.0", bundleVersion: "0.2.0.42" });

    const plistNoCar = renderInfoPlist("0.2.0-beta.4", { hasAssetsCar: false });
    expect(plistNoCar).toContain("<key>CFBundleInfoDictionaryVersion</key>");
    expect(plistNoCar).toContain("<string>6.0</string>");
    expect(plistNoCar).toContain("<string>com.avioos.avioos</string>");
    expect(plistNoCar).toContain("<string>0.2.0</string>");
    expect(plistNoCar).toContain("<string>0.2.0.4</string>");
    expect(plistNoCar).toContain("<key>LSUIElement</key>");
    expect(plistNoCar).toMatch(/<key>LSMinimumSystemVersion<\/key>\s*<string>26\.0<\/string>/);
    expect(plistNoCar).not.toContain("CFBundleIconName");

    const plistWithCar = renderInfoPlist("1.0.0", { hasAssetsCar: true });
    expect(plistWithCar).toContain("<key>CFBundleIconName</key>");

    // DI15 (#154): Icon Composer `packaging/macos/avioos.icon` and compiled `packaging/macos/Assets.car`
    // are checked in alongside `packaging/macos/avioos.icns` fallback, and `assembleMacBundle` bundles both.
    const repoRoot = realpathSync(join(import.meta.dir, "..", ".."));
    const iconPkgDir = join(repoRoot, "packaging", "macos", "avioos.icon");
    const iconJson = JSON.parse(readFileSync(join(iconPkgDir, "icon.json"), "utf8")) as {
      groups?: Array<{ layers?: Array<{ "image-name"?: string }> }>;
      "supported-platforms"?: { squares?: string[] | string };
    };
    expect(iconJson["supported-platforms"]?.squares).toEqual(["macOS"]);
    const layerFiles = (iconJson.groups ?? []).flatMap(g => (g.layers ?? []).map(l => l["image-name"]));
    expect(layerFiles.length).toBeGreaterThanOrEqual(5);
    for (const file of layerFiles) {
      expect(typeof file).toBe("string");
      expect(existsSync(join(iconPkgDir, "Assets", file!))).toBe(true);
    }
    const assetsCarPath = join(repoRoot, "packaging", "macos", "Assets.car");
    const carBytes = readFileSync(assetsCarPath);
    expect(carBytes.byteLength).toBeGreaterThan(1024);
    expect(carBytes.subarray(0, 8).toString("ascii")).toBe("BOMStore");

    const dummyBin = join(tmpRoot, "dummy-icon-bin");
    const builtApp = join(tmpRoot, "icon-check", "avioos.app");
    writeFileSync(dummyBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    assembleMacBundle({
      binaryPath: dummyBin,
      outAppPath: builtApp,
      version: "0.1.0-beta.6",
      includeNotifyHelper: false,
      bundleId: "com.avioos.test.icon",
    });
    expect(existsSync(join(builtApp, "Contents", "Resources", "Assets.car"))).toBe(true);
    expect(existsSync(join(builtApp, "Contents", "Resources", "avioos.icns"))).toBe(true);
    const builtPlist = readFileSync(join(builtApp, "Contents", "Info.plist"), "utf8");
    expect(builtPlist).toMatch(/<key>CFBundleIconName<\/key>\s*<string>avioos<\/string>/);
    expect(builtPlist).toMatch(/<key>CFBundleIconFile<\/key>\s*<string>avioos<\/string>/);
    if (process.platform === "darwin") {
      const builtZip = join(tmpRoot, "icon-check", "avioos-darwin-arm64.zip");
      zipMacBundle(builtApp, builtZip);
      const zipBytes = new Uint8Array(readFileSync(builtZip));
      const verifiedZip = parseAndVerifyMacBundleZip(zipBytes);
      const extractStage = join(tmpRoot, "icon-check", "extract");
      mkdirSync(extractStage, { recursive: true, mode: 0o700 });
      const extracted = extractMacBundleZip(zipBytes, extractStage, verifiedZip.unpackedSize);
      expect(existsSync(join(extracted, "Contents", "Resources", "Assets.car"))).toBe(true);
      expect(existsSync(join(extracted, "Contents", "Resources", "avioos.icns"))).toBe(true);
    }

    // Designated requirements: stable/beta fail closed without valid 10-char Team ID; dev allows com.avioos.avioos.
    expectCliCode(() => designatedRequirementFor("stable", ""), "release.unsigned");
    expectCliCode(() => designatedRequirementFor("beta", "bad-team"), "release.unsigned");
    const prodReq = designatedRequirementFor("stable", "AB12CD34EF");
    expect(prodReq).toContain('=anchor apple generic and identifier "com.avioos.avioos"');
    expect(prodReq).toContain('certificate leaf[subject.OU] = "AB12CD34EF"');
    expect(designatedRequirementFor("dev", "")).toBe('=identifier "com.avioos.avioos"');
  });

  test("DI7 DI15 strict in-process ZIP extractor rejects Zip Slip, APFS case collisions, symlinks, suid, LFH mismatch, CRC mismatch, bombs, and > 64 entries", () => {
    const goodZip = buildTestMacBundleZip("#!/bin/sh\necho ok\n", "1.0.0");
    const parsed = parseAndVerifyMacBundleZip(goodZip);
    expect(parsed.unpackedSize).toBeGreaterThan(0);

    const stage = join(tmpRoot, "zip-good-stage");
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    const appDir = extractMacBundleZip(goodZip, stage, parsed.unpackedSize);
    expect(lstatSync(appDir).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(appDir, "Contents/MacOS/avioos")).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(appDir, "Contents/Info.plist")).mode & 0o777).toBe(0o644);

    // Exact unpacked_size mismatch -> release.digest.
    expectCliCode(() => parseAndVerifyMacBundleZip(goodZip, { expectedUnpackedSize: parsed.unpackedSize + 1 }), "release.digest");
    expectCliCode(() => parseAndVerifyMacBundleZip(goodZip, { expectedUnpackedSize: parsed.unpackedSize - 1 }), "release.digest");

    // Zip Slip & non-avioos.app roots (__MACOSX, .., leading /, backslash, control chars).
    for (const badPath of [
      "../evil",
      "avioos.app/../evil",
      "/etc/passwd",
      "avioos.app\\Contents\\Info.plist",
      "avioos.app/Contents/\u0007Info.plist",
      "__MACOSX/avioos.app/._Info.plist",
      "other.app/Contents/Info.plist",
    ]) {
      const z = buildTestZip([
        { name: "avioos.app/Contents/Info.plist", data: "x" },
        { name: "avioos.app/Contents/MacOS/avioos", data: "y", unixMode: 0o100755 },
        { name: badPath, data: "z" },
      ]);
      expectCliCode(() => parseAndVerifyMacBundleZip(z), "release.digest");
    }

    // Exact duplicate AND APFS case-insensitive duplicate rejected!
    const caseCollisionZip = buildTestZip([
      { name: "avioos.app/Contents/Info.plist", data: "good" },
      { name: "avioos.app/Contents/info.plist", data: "evil" },
      { name: "avioos.app/Contents/MacOS/avioos", data: "bin", unixMode: 0o100755 },
    ]);
    expectCliCode(() => parseAndVerifyMacBundleZip(caseCollisionZip), "release.digest");

    // Unix symlink, FIFO, and setuid bit rejected!
    for (const badMode of [0o120777, 0o010644, 0o104755, 0o102755, 0o101755]) {
      const z = buildTestZip([
        { name: "avioos.app/Contents/Info.plist", data: "ok" },
        { name: "avioos.app/Contents/MacOS/avioos", data: "bin", unixMode: 0o100755 },
        { name: "avioos.app/Contents/Resources/extra", data: "x", unixMode: badMode },
      ]);
      expectCliCode(() => parseAndVerifyMacBundleZip(z), "release.digest");
    }

    // Encrypted entry, unsupported compression method, LFH/CD name mismatch, CRC mismatch, > 64 entries, missing binary.
    expectCliCode(
      () =>
        parseAndVerifyMacBundleZip(
          buildTestZip([
            { name: "avioos.app/Contents/Info.plist", data: "ok", flags: 0x0001 },
            { name: "avioos.app/Contents/MacOS/avioos", data: "bin", unixMode: 0o100755 },
          ]),
        ),
      "release.digest",
    );
    expectCliCode(
      () =>
        parseAndVerifyMacBundleZip(
          buildTestZip([
            { name: "avioos.app/Contents/Info.plist", data: "ok", method: 99 },
            { name: "avioos.app/Contents/MacOS/avioos", data: "bin", unixMode: 0o100755 },
          ]),
        ),
      "release.digest",
    );
    expectCliCode(
      () =>
        parseAndVerifyMacBundleZip(
          buildTestZip([
            { name: "avioos.app/Contents/Info.plist", data: "ok", lfhName: "avioos.app/Contents/Other.txt" },
            { name: "avioos.app/Contents/MacOS/avioos", data: "bin", unixMode: 0o100755 },
          ]),
        ),
      "release.digest",
    );
    expectCliCode(
      () =>
        parseAndVerifyMacBundleZip(
          buildTestZip([
            { name: "avioos.app/Contents/Info.plist", data: "ok", crcOverride: 0xdeadbeef },
            { name: "avioos.app/Contents/MacOS/avioos", data: "bin", unixMode: 0o100755 },
          ]),
        ),
      "release.digest",
    );
    const tooManyEntries = [
      { name: "avioos.app/Contents/Info.plist", data: "ok" },
      { name: "avioos.app/Contents/MacOS/avioos", data: "bin", unixMode: 0o100755 },
      ...Array.from({ length: 63 }, (_, i) => ({ name: `avioos.app/Contents/Resources/f${i}.txt`, data: "a" })),
    ];
    expectCliCode(() => parseAndVerifyMacBundleZip(buildTestZip(tooManyEntries)), "release.digest");
    expectCliCode(
      () => parseAndVerifyMacBundleZip(buildTestZip([{ name: "avioos.app/Contents/Info.plist", data: "ok" }])),
      "release.digest",
    );
  });

  test("DI10 DI13 DI15 macOS bundle atomic update (repeat update, hidden .avioos.previous, post-swap rollback, lock), idempotent rollback, update.reinstall, and symlink-safe uninstall", async () => {
    const home = join(tmpRoot, "mac-upd-home");
    const appDir = join(home, "Applications");
    const binDir = join(home, ".local", "bin");
    mkdirSync(appDir, { recursive: true, mode: 0o755 });
    mkdirSync(binDir, { recursive: true, mode: 0o755 });

    // Create initial v1 `avioos.app` (real ad-hoc signed on macOS!) and `~/.local/bin/avioos` symlink.
    const liveApp = join(appDir, "avioos.app");
    const prevApp = join(appDir, ".avioos.previous");
    const v1Raw = join(home, ".v1-raw");
    writeFileSync(v1Raw, "#!/bin/sh\necho v1-bundle\n", { mode: 0o755 });
    assembleMacBundle({
      binaryPath: v1Raw,
      outAppPath: liveApp,
      version: "1.0.0-dev.1",
      ...(process.platform === "darwin" ? { notifyBinaryPath: compiledNotifyBinForTests() } : {}),
      bundleId: TEST_BUNDLE_ID,
      notifyBundleId: TEST_NOTIFY_BUNDLE_ID,
    });
    if (process.platform === "darwin") {
      adHocSignInsideOut(liveApp);
    }
    const cliLink = join(binDir, "avioos");
    symlinkSync(join(liveApp, "Contents/MacOS/avioos"), cliLink);
    expect(resolveMacBundle(cliLink)?.bundlePath).toBe(liveApp);

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    const feedBase = "https://releases.avioos.test";

    const rel2Dir = join(home, "rel-2");
    const rel3Dir = join(home, "rel-3");
    makeSignedBundleRelease(rel2Dir, "1.0.0-dev.2", "v2-bundle", rk, fk, feedBase, "dev");
    makeSignedBundleRelease(rel3Dir, "1.0.0-dev.3", "v3-bundle", rk, fk, feedBase, "dev");
    let activeRelDir = rel2Dir;

    const fetchBytes = async (url: string): Promise<Uint8Array> => {
      if (url.endsWith("/dev/release.json")) return new Uint8Array(readFileSync(join(activeRelDir, "release.json")));
      if (url.endsWith("/dev/release.json.sig")) return new Uint8Array(readFileSync(join(activeRelDir, "release.json.sig")));
      if (url.endsWith("/dev/fresh.json")) return new Uint8Array(readFileSync(join(activeRelDir, "fresh.json")));
      if (url.endsWith("/dev/fresh.json.sig")) return new Uint8Array(readFileSync(join(activeRelDir, "fresh.json.sig")));
      return new Uint8Array(readFileSync(join(activeRelDir, url.split("/").pop()!)));
    };

    const env = { HOME: home, AVIOOS_INSTALL_DIR: binDir, USER: "alice" };
    const calls: Array<{ cmd: string; args: string[] }> = [];
    let failSecondCodesign = false;
    let codesignCount = 0;

    let unloaded = false;
    // How long the Atom told to end is still there, and until when.
    let ending = 0;
    let gone = 0;
    // Hybrid runner: executes real codesign, osascript (JXA renamex_np), and cp on macOS; mocks launchctl/lsregister!
    const runner: CommandRunner = (cmd, args, stdin, extraEnv) => {
      calls.push({ cmd, args });
      if (cmd === MACOS_CODESIGN) {
        codesignCount++;
        if (failSecondCodesign && args.at(-1) === liveApp) {
          return { exitCode: 1, stdout: "", stderr: "simulated post-swap codesign failure" };
        }
        return process.platform === "darwin"
          ? defaultCommandRunner(cmd, rewriteTestCodesignReq(args), stdin, extraEnv)
          : { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === MACOS_OSASCRIPT && args[0] === "-l" && args[1] === "JavaScript") {
        return process.platform === "darwin"
          ? defaultCommandRunner(cmd, args, stdin, extraEnv)
          : { exitCode: 1, stdout: "", stderr: "fallback" };
      }
      if (cmd === MACOS_CP) {
        return process.platform === "darwin"
          ? defaultCommandRunner(cmd, args, stdin, extraEnv)
          : defaultCommandRunner("cp", ["-pR", args[1]!, args[2]!]);
      }
      if (cmd === MACOS_LAUNCHCTL && args[0] === "bootout") {
        unloaded = true;
        gone = Date.now() + ending;
      }
      if (cmd === MACOS_LAUNCHCTL && args[0] === "bootstrap") unloaded = false;
      if (cmd === MACOS_LAUNCHCTL && args[0] === "print") {
        return args[1]?.endsWith(".default") && (!unloaded || Date.now() < gone)
          ? { exitCode: 0, stdout: "state = running\npid = 999\n", stderr: "" }
          : { exitCode: 113, stdout: "", stderr: "not found" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const baseCtx: DispatchContext = {
      env,
      platform: "darwin",
      target: "darwin-arm64",
      osVersion: "26.0",
      execPath: cliLink,
      uid: 501,
      version: { version: "1.0.0-dev.1", channel: "dev", commit: "aaa1111" },
      runner,
      roots,
      fetchBytes,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      probeVersion: bin => (readFileSync(bin, "utf8").includes("v2-bundle") ? "1.0.0-dev.2" : "1.0.0-dev.1"),
      caller: { selfPid: 2_000_000, ancestors: new Set([1]), cgroupText: null },
    };

    // Unbundled macOS binary fails with `update.reinstall` on BOTH update and rollback!
    const unbundledRes = await dispatch(["update", "--json"], { ...baseCtx, execPath: v1Raw });
    expect(unbundledRes.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(unbundledRes.stderr).error).toBe("update.reinstall");
    const unbundledRb = await dispatch(["rollback", "--json"], { ...baseCtx, execPath: v1Raw });
    expect(unbundledRb.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(unbundledRb.stderr).error).toBe("update.reinstall");

    expect((await dispatch(["profile", "create", "default", "--json"], baseCtx)).exitCode).toBe(EXIT_OK);
    expect((await dispatch(["feed", feedBase, "--json"], baseCtx)).exitCode).toBe(EXIT_OK);

    // Plant a legacy pre-bundle launchd plist (no AssociatedBundleIdentifiers) so we verify update refreshes it!
    mkdirSync(launchAgentsDir(env), { recursive: true, mode: 0o755 });
    writeFileSync(
      launchdPlistPath("default", env),
      `<plist><dict><key>ProgramArguments</key><array><string>${cliLink}</string><string>serve</string></array></dict></plist>`,
    );

    // Cross-process lock blocks concurrent update with `store.busy`.
    const lockPath = join(dataDir(env, "darwin"), "update.lock");
    writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 });
    const busyRes = await dispatch(["update", "--json"], baseCtx);
    expect(busyRes.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(busyRes.stderr).error).toBe("store.busy");
    rmSync(lockPath, { force: true });

    // 1. Update v1 -> v2 via symlink `cliLink`: hidden `.avioos.previous` created (no `.app` duplicate!),
    // signature stays valid, legacy plist refreshed with AssociatedBundleIdentifiers, lsregister called!
    // Its Atom takes longer to end than a person would be left waiting without a word; with `--json` nothing is said of it.
    let heard = "";
    ending = 2200;
    const upd1 = await dispatch(["update", "--json"], {
      ...baseCtx,
      writeStderr: text => {
        heard += text;
      },
    });
    ending = 0;
    expect([upd1.exitCode, upd1.stderr, heard]).toEqual([EXIT_OK, "", ""]);
    expect(JSON.parse(upd1.stdout)).toEqual({ updated: true, from: "1.0.0-dev.1", to: "1.0.0-dev.2" });
    expect(existsSync(join(appDir, "avioos.previous.app"))).toBe(false);
    expect(existsSync(prevApp)).toBe(true);
    expect(readFileSync(join(liveApp, "Contents/MacOS/avioos"), "utf8")).toContain("v2-bundle");
    expect(readFileSync(join(prevApp, "Contents/MacOS/avioos"), "utf8")).toContain("v1-bundle");
    expect(readFileSync(launchdPlistPath("default", env), "utf8")).toContain("<key>AssociatedBundleIdentifiers</key>");
    expect(calls.some(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-u" && c.args[1] === prevApp)).toBe(true);
    expect(calls.some(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-f" && c.args[1] === liveApp)).toBe(true);
    if (process.platform === "darwin") {
      // #188: update registers BOTH outer avioos.app AND nested Contents/Helpers/avioos-notify.app!
      expect(calls.some(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-f" && c.args[1] === notifyHelperPathOf(liveApp))).toBe(true);
      // Real macOS codesign still passes on live `avioos.app` after atomic swap!
      const csCheck = Bun.spawnSync([MACOS_CODESIGN, "--verify", "--deep", "--strict", "-R", `=identifier "${TEST_BUNDLE_ID}"`, liveApp]);
      expect(csCheck.exitCode).toBe(0);
      expect(calls.some(c => c.cmd === MACOS_CODESIGN && c.args.includes('=identifier "com.avioos.avioos"'))).toBe(true);
      expect(calls.some(c => c.cmd === MACOS_CODESIGN && c.args.includes(`=identifier "${MACOS_NOTIFY_BUNDLE_ID}"`))).toBe(true);
    }

    // 2. Post-swap codesign failure rolls back immediately and does NOT restart!
    activeRelDir = rel3Dir;
    codesignCount = 0;
    failSecondCodesign = true;
    const beforeCalls = calls.length;
    const failPostSwap = await dispatch(["update", "--json"], {
      ...baseCtx,
      version: { version: "1.0.0-dev.2", channel: "dev", commit: "bbb2222" },
    });
    failSecondCodesign = false;
    expect(failPostSwap.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(failPostSwap.stderr).error).toBe("release.unsigned");
    expect(readFileSync(join(liveApp, "Contents/MacOS/avioos"), "utf8")).toContain("v2-bundle");
    expect(calls.slice(beforeCalls).some(c => c.cmd === MACOS_LAUNCHCTL && c.args[0] === "kickstart")).toBe(false);

    // 3. Repeat update v2 -> v3 replaces existing non-empty `.avioos.previous` cleanly (no ENOTEMPTY!).
    unregisterTestBundlesUnder(prevApp);
    // Without `--json` each step is said before it is done: the app is the old one still when it is about to be put in place.
    const said: string[] = [];
    let appWhenPlacing = "";
    const upd2 = await dispatch(["update"], {
      ...baseCtx,
      version: { version: "1.0.0-dev.2", channel: "dev", commit: "bbb2222" },
      stderrIsTTY: false,
      writeStderr: text => {
        said.push(text.split(/[ .]/)[0]!);
        if (text.startsWith("Putting")) appWhenPlacing = readFileSync(join(liveApp, "Contents/MacOS/avioos"), "utf8");
      },
    });
    expect(upd2.exitCode).toBe(EXIT_OK);
    expect(appWhenPlacing).toContain("v2-bundle");
    expect(said).toEqual(["Looking", "avioos", "Downloading", "Checking", "Putting", "Restarting"]);
    expect(readFileSync(join(liveApp, "Contents/MacOS/avioos"), "utf8")).toContain("v3-bundle");
    expect(readFileSync(join(prevApp, "Contents/MacOS/avioos"), "utf8")).toContain("v2-bundle");

    // 4. Idempotent rollback (`rollback` followed by `rollback --store`) keeps `.avioos.previous` at v2!
    const defDir = profileDir("default", env, "darwin");
    const storePath = join(defDir, "atom.db");
    const db = new Database(storePath);
    db.run(`PRAGMA user_version = ${FORMAT + 1}`);
    db.close();
    const copyDb = new Database(`${storePath}.format-${FORMAT}.copy`);
    copyDb.run(`PRAGMA user_version = ${FORMAT}`);
    copyDb.close();

    const rbCtx: DispatchContext = {
      ...baseCtx,
      version: { version: "1.0.0-dev.3", channel: "dev", commit: "ccc3333" },
      previousMaxFormat: FORMAT,
    };
    const callsBeforeRollback = calls.length;
    const rb1 = await dispatch(["rollback", "--json"], rbCtx);
    expect(rb1.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(rb1.stdout)).toEqual({ from: "1.0.0-dev.3", to: "1.0.0-dev.2", store: "kept", stopped: ["default"] });
    expect(readFileSync(join(liveApp, "Contents/MacOS/avioos"), "utf8")).toContain("v2-bundle");
    expect(readFileSync(join(prevApp, "Contents/MacOS/avioos"), "utf8")).toContain("v2-bundle"); // still v2!
    const rbCalls = calls.slice(callsBeforeRollback);
    expect(rbCalls.some(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-f" && c.args[1] === liveApp)).toBe(true);
    if (process.platform === "darwin") {
      // #188: rollback registers BOTH outer avioos.app AND nested Contents/Helpers/avioos-notify.app!
      expect(rbCalls.some(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-f" && c.args[1] === notifyHelperPathOf(liveApp))).toBe(true);
    }

    const copyMtimeIso = lstatSync(`${storePath}.format-${FORMAT}.copy`).mtime.toISOString();
    const rb2 = await dispatch(["rollback", "--store", "--yes", "--json"], rbCtx);
    expect(rb2.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(rb2.stdout)).toEqual({
      from: "1.0.0-dev.3",
      to: "1.0.0-dev.2",
      store: "put back",
      stores_put_back: [{ profile: "default", copied: copyMtimeIso }],
      stopped: ["default"],
    });
    expect(readFileSync(join(liveApp, "Contents/MacOS/avioos"), "utf8")).toContain("v2-bundle"); // still v2, NOT flipped back to v3!
    const restoredDb = new Database(storePath, { readonly: true });
    expect(restoredDb.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(FORMAT);
    restoredDb.close();

    // 5. Uninstall validates & unlinks CLI symlink BEFORE deleting bundle, removes legacy `avioos.previous`,
    // unregisters `lsregister -u`, removes `.avioos.previous` + `avioos.app`, and calmly keeps profile data!
    const legacyPrev = join(binDir, "avioos.previous");
    writeFileSync(legacyPrev, "old-bare-bin", { mode: 0o755 });
    // #221: unregister test bundles before mocked `uninstall` deletes `liveApp` and `prevApp`.
    unregisterTestBundlesUnder(appDir);
    const un = await dispatch(["uninstall", "--json"], baseCtx);
    expect(un.exitCode).toBe(EXIT_OK);
    const unJson = JSON.parse(un.stdout) as { removed: string[]; kept: string[] };
    expect(unJson.removed).toContain(cliLink);
    expect(unJson.removed).toContain(legacyPrev);
    expect(unJson.removed).toContain(prevApp);
    expect(unJson.removed).toContain(liveApp);
    expect(existsSync(cliLink)).toBe(false);
    expect(existsSync(legacyPrev)).toBe(false);
    expect(existsSync(prevApp)).toBe(false);
    expect(existsSync(liveApp)).toBe(false);
    expect(unJson.kept).toContain(defDir);
    expect(calls.some(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-u" && c.args[1] === liveApp)).toBe(true);
  }, 30_000);

  test("DI5 DI15 Finder/Spotlight LaunchServices gating, zero silent writes, explicit Start consent, and Homebrew opt/avioos path parity", async () => {
    const home = join(tmpRoot, "mac-finder-home");
    const appDir = join(home, "Applications");
    const liveApp = join(appDir, "avioos.app");
    mkdirSync(join(liveApp, "Contents/MacOS"), { recursive: true, mode: 0o755 });
    mkdirSync(join(liveApp, "Contents/Resources"), { recursive: true, mode: 0o755 });
    const binPath = join(liveApp, "Contents/MacOS/avioos");
    const iconPath = join(liveApp, "Contents/Resources/avioos.icns");
    writeFileSync(binPath, "#!/bin/sh\necho hi\n", { mode: 0o755 });
    writeFileSync(iconPath, "icns-bytes");

    const env = {
      HOME: home,
      XPC_SERVICE_NAME: "application.com.avioos.avioos.12345.67890",
      AVIOOS_PROFILE: "work", // Must be ignored in Finder launch!
      USER: "alice",
    };

    const osascriptCalls: Array<{ args: string[]; stdin?: string; extraEnv?: Record<string, string> }> = [];
    const openCalls: string[][] = [];
    let dialogResponse = { exitCode: 1, stdout: "", stderr: "User canceled." };
    let startedCalled = false;
    let launchdRunning = false;
    let startShouldFail = false;
    let openShouldFail = false;

    const runner: CommandRunner = (cmd, args, stdin, extraEnv) => {
      if (cmd === MACOS_OSASCRIPT) {
        osascriptCalls.push({ args, stdin, extraEnv });
        return dialogResponse;
      }
      if (cmd === MACOS_OPEN) {
        openCalls.push([...args]);
        if (openShouldFail) return { exitCode: 1, stdout: "", stderr: "browser failed" };
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === MACOS_LAUNCHCTL && args[0] === "bootstrap") {
        if (startShouldFail) return { exitCode: 1, stdout: "", stderr: "bootstrap failed" };
        startedCalled = true;
        launchdRunning = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === MACOS_LAUNCHCTL && args[0] === "print") {
        return launchdRunning
          ? { exitCode: 0, stdout: "pid = 4242\nstate = running\n", stderr: "" }
          : { exitCode: 113, stdout: "", stderr: "not found" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const baseFinderCtx: DispatchContext = {
      env,
      platform: "darwin",
      execPath: binPath,
      uid: 501,
      stdinIsTTY: false,
      stdoutIsTTY: false,
      runner,
      isPortFree: async () => true,
    };

    // 1. Stopped + Not Now (also with legacy `-psn_0_12345`): exit 0, ZERO disk writes, default NOT created,
    // static AppleScript literal with icon via AVIOOS_ICON_PATH env, no System Events!
    const cancelRes = await dispatch(["-psn_0_12345"], baseFinderCtx);
    expect(cancelRes.exitCode).toBe(EXIT_OK);
    expect(existsSync(profileDir("default", env, "darwin"))).toBe(false);
    expect(startedCalled).toBe(false);
    expect(openCalls.length).toBe(0);
    expect(osascriptCalls.length).toBe(1);
    expect(osascriptCalls[0]!.args).toEqual([]);
    expect(osascriptCalls[0]!.stdin).toContain('with title "avioos"');
    expect(osascriptCalls[0]!.stdin).toContain('system attribute "AVIOOS_ICON_PATH"');
    expect(osascriptCalls[0]!.stdin).toContain("giving up after 60");
    expect(osascriptCalls[0]!.stdin).not.toContain("System Events");
    expect(osascriptCalls[0]!.extraEnv).toEqual({ AVIOOS_ICON_PATH: iconPath });

    // 2. Terminal invocations with `--json` or `-psn_*` on TTY still exit 2 (`input.invalid`)!
    expect((await dispatch(["--json"], baseFinderCtx)).exitCode).toBe(EXIT_USAGE);
    expect((await dispatch(["-psn_0_12345"], { ...baseFinderCtx, stdinIsTTY: true })).exitCode).toBe(EXIT_USAGE);

    // 3. Explicit click on "Start avioos": creates default (ignoring AVIOOS_PROFILE=work!), bootstraps launchd,
    // AND opens the browser to the profile origin!
    dialogResponse = { exitCode: 0, stdout: "button returned:Start avioos, gave up:false\n", stderr: "" };
    const startRes = await dispatch([], baseFinderCtx);
    expect(startRes.exitCode).toBe(EXIT_OK);
    expect(startedCalled).toBe(true);
    expect(existsSync(profileDir("default", env, "darwin"))).toBe(true);
    expect(existsSync(profileDir("work", env, "darwin"))).toBe(false);
    expect(openCalls.length).toBe(1);
    expect(openCalls[0]![0]).toMatch(/^http:\/\/localhost:\d+\/$/);

    // 4. Running `default` opens directly in the browser WITHOUT showing any consent dialog!
    const osascriptCountBeforeRunning = osascriptCalls.length;
    const runningRes = await dispatch([], baseFinderCtx);
    expect(runningRes.exitCode).toBe(EXIT_OK);
    expect(osascriptCalls.length).toBe(osascriptCountBeforeRunning);
    expect(openCalls.length).toBe(2);

    // 5. Running `default` + browser open failure -> shows calm open-failed dialog (not start-failed).
    openShouldFail = true;
    const runOpenFailRes = await dispatch([], baseFinderCtx);
    expect(runOpenFailRes.exitCode).toBe(EXIT_FAIL);
    expect(osascriptCalls.at(-1)?.stdin).toContain(JSON.stringify(CLI_WORDS.finderOpenFailedBody));

    // 6. Stopped + `Start avioos` + start succeeds + browser open fails -> shows open-failed dialog (not start-failed).
    launchdRunning = false;
    const startOpenFailRes = await dispatch([], baseFinderCtx);
    expect(startOpenFailRes.exitCode).toBe(EXIT_FAIL);
    expect(osascriptCalls.at(-1)?.stdin).toContain(JSON.stringify(CLI_WORDS.finderOpenFailedBody));

    // 7. Stopped + `Start avioos` + launchctl bootstrap fails -> shows start-failed dialog.
    launchdRunning = false;
    openShouldFail = false;
    startShouldFail = true;
    const startFailRes = await dispatch([], baseFinderCtx);
    expect(startFailRes.exitCode).toBe(EXIT_FAIL);
    expect(osascriptCalls.at(-1)?.stdin).toContain(JSON.stringify(CLI_WORDS.finderStartFailedBody));

    // 8. Non-Homebrew path stays resolved; Homebrew prefix never trusted from env.HOMEBREW_PREFIX.
    expect(resolveStableLaunchdExecPath(binPath)).toBe(binPath);
  });

  test("DI13, DI15: Homebrew uninstall keeps app bundle in JSON kept without mislabeling it as profile data in plain text", async () => {
    const home = mkdtempSync(join(tmpRoot, "hb-uninstall-"));
    const hbBundle = join(home, "Cellar/avioos/0.2.0/avioos.app");
    const hbBin = join(hbBundle, "Contents/MacOS/avioos");
    mkdirSync(join(hbBundle, "Contents/MacOS"), { recursive: true, mode: 0o755 });
    writeFileSync(hbBin, "#!/bin/sh\necho hb\n", { mode: 0o755 });

    const env = { HOME: home, USER: "alice" };
    const ctx: DispatchContext = {
      env,
      platform: "darwin",
      execPath: hbBin,
      isHomebrew: true,
      uid: 501,
      runner: () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };

    const textRes = await dispatch(["uninstall"], ctx);
    expect(textRes.exitCode).toBe(EXIT_OK);
    expect(textRes.stdout).toContain("brew uninstall avioos");
    expect(textRes.stdout).not.toContain("Profile data and keys were kept:");
    expect(textRes.stdout).not.toContain(hbBundle);

    const jsonRes = await dispatch(["uninstall", "--json"], ctx);
    expect(jsonRes.exitCode).toBe(EXIT_OK);
    const parsed = JSON.parse(jsonRes.stdout) as { removed: string[]; kept: string[] };
    expect(parsed.kept).toContain(hbBundle);
  });

  test("DI10, DI15: update.lock blocks concurrent callers, reaps only aged dead-PID locks, and checks (dev,ino) on release", async () => {
    const home = mkdtempSync(join(tmpRoot, "lock-"));
    const env = { HOME: home };
    const dDir = dataDir(env, "darwin");
    const lockPath = join(dDir, "update.lock");

    // 1. Live lock blocks nested/concurrent caller with `store.busy` and cleans up on release.
    await withUpdateLock(env, "darwin", async () => {
      expect(existsSync(lockPath)).toBe(true);
      expect(() => withUpdateLockSync(env, "darwin", () => "nope")).toThrow(CliError);
      try {
        withUpdateLockSync(env, "darwin", () => "nope");
      } catch (e) {
        expect((e as CliError).code).toBe("store.busy");
      }
    });
    expect(existsSync(lockPath)).toBe(false);

    // 2. Fresh (brand-new) 0-byte or dead-PID lock within grace window is NOT prematurely reaped.
    mkdirSync(dDir, { recursive: true, mode: 0o700 });
    writeFileSync(lockPath, "", { mode: 0o600 });
    expect(() => withUpdateLockSync(env, "darwin", () => "ok")).toThrow(CliError);

    // 3. Aged dead-PID lock (> 2s old) IS reaped safely and replaced.
    writeFileSync(lockPath, "99999999\n", { mode: 0o600 });
    const oldTime = new Date(Date.now() - 5_000);
    utimesSync(lockPath, oldTime, oldTime);
    const ran = withUpdateLockSync(env, "darwin", () => "acquired");
    expect(ran).toBe("acquired");
    expect(existsSync(lockPath)).toBe(false);
  });

  test("AG15, DI15: nested avioos-notify.app bundle, inside-out codesign, stdin validation, LaunchServices helper registration, and uninstall clear-all", async () => {
    const notifyPlist = renderNotifyInfoPlist("0.2.0-beta.4", { hasAssetsCar: true });
    expect(notifyPlist).toContain(`<string>${MACOS_NOTIFY_BUNDLE_ID}</string>`);
    expect(notifyPlist).toContain("<string>avioos-notify</string>");
    expect(notifyPlist).toContain("<key>CFBundleDisplayName</key>");
    expect(notifyPlist).toContain("<string>avioos</string>");
    expect(notifyPlist).toContain("<key>LSUIElement</key>");
    expect(notifyPlist).toContain("<string>0.2.0.4</string>");
    expect(notifyPlist).toContain("<key>CFBundleIconName</key>");

    const work = mkdtempSync(join(tmpRoot, "notify-helper-"));
    const appDir = join(work, "Applications");
    const appPath = join(appDir, "avioos.app");
    const dummyBin = join(work, "avioos-dummy");
    mkdirSync(appDir, { recursive: true, mode: 0o755 });
    writeFileSync(dummyBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });

    if (process.platform === "darwin") {
      // Reuse hash-keyed compiled Swift helper and embed Contents/Helpers/avioos-notify.app.
      assembleMacBundle({
        binaryPath: dummyBin,
        outAppPath: appPath,
        version: "0.2.0-beta.4",
        notifyBinaryPath: compiledNotifyBinForTests(),
        includeNotifyHelper: true,
        bundleId: TEST_BUNDLE_ID,
        notifyBundleId: TEST_NOTIFY_BUNDLE_ID,
      });
    } else {
      const fakeHelperBin = join(work, "fake-notify");
      writeFileSync(fakeHelperBin, "#!/bin/sh\necho '{\"ok\":true}'\n", { mode: 0o755 });
      assembleMacBundle({
        binaryPath: dummyBin,
        outAppPath: appPath,
        version: "0.2.0-beta.4",
        notifyBinaryPath: fakeHelperBin,
        includeNotifyHelper: true,
        bundleId: TEST_BUNDLE_ID,
        notifyBundleId: TEST_NOTIFY_BUNDLE_ID,
      });
    }

    const helperApp = notifyHelperPathOf(appPath);
    const helperExec = notifyExecPathOf(appPath);
    const mainExec = join(appPath, "Contents", "MacOS", "avioos");
    expect(existsSync(helperApp)).toBe(true);
    expect(existsSync(helperExec)).toBe(true);
    expect(existsSync(join(helperApp, "Contents", "Info.plist"))).toBe(true);
    expect(existsSync(join(helperApp, "Contents", "Resources", "avioos.icns"))).toBe(true);
    expect(resolveSafeNotifyExec(mainExec)).toBe(helperExec);

    // Register & unregister both outer avioos.app and nested avioos-notify.app with LaunchServices.
    const lsCalls: Array<{ cmd: string; args: string[]; stdin?: string }> = [];
    const mockRunner: CommandRunner = (cmd, args, stdin) => {
      lsCalls.push({ cmd, args, stdin });
      return { exitCode: 0, stdout: '{"ok":true}\n', stderr: "" };
    };
    registerBundleWithLaunchServices(appPath, mockRunner);
    expect(lsCalls).toEqual([
      { cmd: MACOS_LSREGISTER, args: ["-f", appPath], stdin: undefined },
      { cmd: MACOS_LSREGISTER, args: ["-f", helperApp], stdin: undefined },
    ]);
    lsCalls.length = 0;
    unregisterBundleWithLaunchServices(appPath, mockRunner);
    expect(lsCalls).toEqual([
      { cmd: MACOS_LSREGISTER, args: ["-u", helperApp], stdin: undefined },
      { cmd: MACOS_LSREGISTER, args: ["-u", appPath], stdin: undefined },
    ]);

    if (process.platform === "darwin") {
      // Inside-out codesign (helper first, then outer avioos.app) + strict deep verify!
      const signHelper = Bun.spawnSync([MACOS_CODESIGN, "--force", "--sign", "-", "--options", "runtime", helperApp], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(signHelper.exitCode).toBe(0);
      const signOuter = Bun.spawnSync([MACOS_CODESIGN, "--force", "--sign", "-", "--options", "runtime", appPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(signOuter.exitCode).toBe(0);

      const verifyHelper = Bun.spawnSync(
        [MACOS_CODESIGN, "--verify", "--strict", "-R", `=identifier "${TEST_NOTIFY_BUNDLE_ID}"`, helperApp],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(verifyHelper.exitCode).toBe(0);
      const verifyOuter = Bun.spawnSync(
        [MACOS_CODESIGN, "--verify", "--deep", "--strict", "-R", `=identifier "${TEST_BUNDLE_ID}"`, appPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(verifyOuter.exitCode).toBe(0);

      // verifyMacBundleSignature checks BOTH outer avioos.app AND nested avioos-notify.app!
      const verifiedCalls: Array<{ cmd: string; args: string[] }> = [];
      verifyMacBundleSignature(appPath, "dev", (cmd, args, stdin, extraEnv) => {
        verifiedCalls.push({ cmd, args });
        return defaultCommandRunner(cmd, rewriteTestCodesignReq(args), stdin, extraEnv);
      });
      expect(verifiedCalls.some(c => c.args.includes(appPath) && c.args.includes('=identifier "com.avioos.avioos"'))).toBe(true);
      expect(verifiedCalls.some(c => c.args.includes(helperApp) && c.args.includes(`=identifier "${MACOS_NOTIFY_BUNDLE_ID}"`))).toBe(true);
      expectCliCode(
        () =>
          verifyMacBundleSignature(appPath, "dev", (cmd, args) =>
            args.includes(helperApp)
              ? { exitCode: 1, stdout: "", stderr: "nested helper mismatch" }
              : { exitCode: 0, stdout: "", stderr: "" },
          ),
        "release.unsigned",
      );

      // Zip & strict in-process extract preserves executable bit on nested avioos-notify binary.
      const outZip = join(work, "avioos-darwin-arm64.zip");
      zipMacBundle(appPath, outZip);
      const zipBytes = new Uint8Array(readFileSync(outZip));
      const parsed = parseAndVerifyMacBundleZip(zipBytes);
      expect(parsed.entries.some(e => e.path === "avioos.app/Contents/Helpers/avioos-notify.app/Contents/MacOS/avioos-notify" && e.mode === 0o755)).toBe(true);

      // Real compiled helper binary strictly rejects malformed stdin payloads (no free text, no extra fields, no bad profile/count).
      // #188: execute the helper inside a test-only bundle ID so tests never invoke `com.avioos.avioos.notify` from temp paths.
      const stdinTestApp = join(work, "stdin-check", "avioos.app");
      assembleMacBundle({
        binaryPath: dummyBin,
        outAppPath: stdinTestApp,
        version: "0.2.0-beta.4",
        notifyBinaryPath: compiledNotifyBinForTests(),
        includeNotifyHelper: true,
        bundleId: "com.avioos.test.stdin",
        notifyBundleId: "com.avioos.test.stdin.notify",
      });
      const stdinHelperExec = notifyExecPathOf(stdinTestApp);
      const badPayloads = [
        "not json",
        JSON.stringify({ op: "unknown" }),
        JSON.stringify({ op: "status", extra: 1 }),
        JSON.stringify({ op: "notify", count: 1, profile: "default", title: "spoof" }),
        JSON.stringify({ op: "notify", count: 1, profile: "default", body: "spoof" }),
        JSON.stringify({ op: "notify", count: 1, profile: "default", url: "https://evil.example" }),
        JSON.stringify({ op: "notify", count: 1, profile: "../escape" }),
        JSON.stringify({ op: "notify", count: 1, profile: "UPPER" }),
        JSON.stringify({ op: "notify", count: 0, profile: "default" }),
        JSON.stringify({ op: "notify", count: -5, profile: "default" }),
        JSON.stringify({ op: "notify", count: 1.5, profile: "default" }),
        JSON.stringify({ op: "notify", count: true, profile: "default" }),
        JSON.stringify({ op: "notify", count: 1, profile: "default", silent: "yes" }),
        JSON.stringify({ op: "notify", count: 1, profile: "default", silent: 1 }),
        JSON.stringify({ op: "notify", count: 1, profile: "default", silent: 0 }),
      ];
      for (const bad of badPayloads) {
        const res = Bun.spawnSync([stdinHelperExec, "--stdin"], {
          stdin: new Response(bad),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect([bad, res.exitCode]).toEqual([bad, 1]);
        const out = JSON.parse(res.stdout.toString().trim()) as { ok?: unknown };
        expect(out.ok).toBe(false);
      }
    }

    // Unsafe group-writable helper directory is rejected by BOTH resolveSafeNotifyExec and verifyMacBundleSignature (fail closed)!
    chmodSync(helperApp, 0o775);
    expect(resolveSafeNotifyExec(mainExec)).toBeNull();
    expectCliCode(
      () => verifyMacBundleSignature(appPath, "dev", () => ({ exitCode: 0, stdout: "", stderr: "" })),
      "release.unsigned",
    );
    chmodSync(helperApp, 0o755);
    expect(resolveSafeNotifyExec(mainExec)).toBe(helperExec);

    // designatedRequirementFor rejects unsupported bundleId values at runtime (prevents requirement injection).
    expectCliCode(
      () => designatedRequirementFor("stable", "MWDNLBPYH3", 'com.evil" or always' as unknown as typeof MACOS_NOTIFY_BUNDLE_ID),
      "release.unsigned",
    );

    // Symlinked or regular-file nested helper fails closed in verifyMacBundleSignature!
    const badBundle = join(work, "bad-symlink.app");
    mkdirSync(join(badBundle, "Contents", "Helpers"), { recursive: true, mode: 0o755 });
    writeFileSync(join(badBundle, "Contents", "Helpers", "avioos-notify.app"), "not-a-dir", { mode: 0o644 });
    expectCliCode(
      () => verifyMacBundleSignature(badBundle, "dev", () => ({ exitCode: 0, stdout: "", stderr: "" })),
      "release.unsigned",
    );
    rmSync(join(badBundle, "Contents", "Helpers", "avioos-notify.app"));
    symlinkSync(helperApp, join(badBundle, "Contents", "Helpers", "avioos-notify.app"));
    expectCliCode(
      () => verifyMacBundleSignature(badBundle, "dev", () => ({ exitCode: 0, stdout: "", stderr: "" })),
      "release.unsigned",
    );
    // Genuine ENOENT (pre-Part-4b bundle without Contents/Helpers) still passes outer verification cleanly.
    rmSync(join(badBundle, "Contents", "Helpers"), { recursive: true, force: true });
    verifyMacBundleSignature(badBundle, "dev", () => ({ exitCode: 0, stdout: "", stderr: "" }));

    // #188: ensure any implicit LaunchServices entry for temp bundle is unregistered before mocked uninstall deletes it.
    unregisterTestBundlesUnder(work);

    // #226, DI13, DI15: Homebrew macOS uninstall clears notifications and unregisters LaunchServices
    // (both helper and outer app) while leaving the Homebrew-managed bundle intact on disk.
    const hbCalls: Array<{ cmd: string; args: string[]; stdin?: string }> = [];
    const hbRes = await dispatch(["uninstall", "--json"], {
      env: { HOME: work, USER: "alice" },
      platform: "darwin",
      execPath: mainExec,
      isHomebrew: true,
      uid: process.getuid ? process.getuid() : 501,
      runner: (cmd, args, stdin) => {
        hbCalls.push({ cmd, args, stdin });
        return { exitCode: 0, stdout: '{"ok":true}\n', stderr: "" };
      },
    });
    expect(hbRes.exitCode).toBe(EXIT_OK);
    const hbJson = JSON.parse(hbRes.stdout) as { removed: string[]; kept: string[] };
    expect(hbJson.kept).toContain(appPath);
    expect(existsSync(appPath)).toBe(true);
    const hbClearIdx = hbCalls.findIndex(c => c.cmd === helperExec && c.args[0] === "--stdin" && c.stdin === '{"op":"clear-all"}');
    const hbUnregHelperIdx = hbCalls.findIndex(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-u" && c.args[1] === helperApp);
    const hbUnregOuterIdx = hbCalls.findIndex(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-u" && c.args[1] === appPath);
    expect(hbClearIdx).toBeGreaterThanOrEqual(0);
    expect(hbUnregHelperIdx).toBeGreaterThan(hbClearIdx);
    expect(hbUnregOuterIdx).toBeGreaterThan(hbUnregHelperIdx);

    // Uninstall calls clear-all on avioos-notify BEFORE unregistering & deleting avioos.app.
    const uninstallCalls: Array<{ cmd: string; args: string[]; stdin?: string }> = [];
    const uninstallCtx: DispatchContext = {
      env: { HOME: work, USER: "alice" },
      platform: "darwin",
      execPath: mainExec,
      isHomebrew: false,
      uid: process.getuid ? process.getuid() : 501,
      runner: (cmd, args, stdin) => {
        uninstallCalls.push({ cmd, args, stdin });
        return { exitCode: 0, stdout: '{"ok":true}\n', stderr: "" };
      },
    };
    const uRes = await dispatch(["uninstall", "--json"], uninstallCtx);
    expect(uRes.exitCode).toBe(EXIT_OK);
    const clearIdx = uninstallCalls.findIndex(c => c.cmd === helperExec && c.args[0] === "--stdin" && c.stdin === '{"op":"clear-all"}');
    const unregHelperIdx = uninstallCalls.findIndex(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-u" && c.args[1] === helperApp);
    const unregOuterIdx = uninstallCalls.findIndex(c => c.cmd === MACOS_LSREGISTER && c.args[0] === "-u" && c.args[1] === appPath);
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    expect(unregHelperIdx).toBeGreaterThan(clearIdx);
    expect(unregOuterIdx).toBeGreaterThan(unregHelperIdx);
    expect(existsSync(appPath)).toBe(false);
  }, 30_000);

  test.skipIf(process.platform !== "darwin")("DI6, DI15: macOS bundle loads Contents/Frameworks/libavioos_vec.dylib when ad-hoc matched and falls back cleanly on Hardened Runtime mismatch", () => {
    const repoRoot = resolve(import.meta.dir, "../..");
    const vecDylibSrc = join(repoRoot, "native", "vec", "dist", "darwin-arm64", "libavioos_vec.dylib");
    if (!existsSync(vecDylibSrc)) {
      console.log("SKIP: native/vec/dist/darwin-arm64/libavioos_vec.dylib not built");
      return;
    }

    const work = mkdtempSync("/tmp/mv-");
    try {
      const appPath = join(work, "avioos.app");
      const rawBin = join(work, "avioos");
      const compile = Bun.spawnSync(
        [
          "bun",
          "build",
          "--compile",
          "--no-compile-autoload-dotenv",
          "--no-compile-autoload-bunfig",
          "--no-compile-autoload-tsconfig",
          "--no-compile-autoload-package-json",
          join(repoRoot, "src/cli/main.ts"),
          "--outfile",
          rawBin,
        ],
        { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
      );
      expect(compile.exitCode, compile.stderr.toString()).toBe(0);

      assembleMacBundle({
        binaryPath: rawBin,
        vecDylibPath: vecDylibSrc,
        outAppPath: appPath,
        version: "0.1.0-dev.1",
        includeNotifyHelper: false,
        bundleId: TEST_BUNDLE_ID,
      });
      const vecDylib = join(appPath, "Contents", "Frameworks", "libavioos_vec.dylib");
      const appExec = join(appPath, "Contents", "MacOS", "avioos");
      expect(existsSync(vecDylib)).toBe(true);

      // 1. Inside-out ad-hoc signing (matches dev-release.yml): status --json exits 3 and reports native.
      const signVec = Bun.spawnSync([MACOS_CODESIGN, "--force", "--sign", "-", "--identifier", "com.avioos.avioos.vec", vecDylib], { stdout: "pipe", stderr: "pipe" });
      expect(signVec.exitCode, signVec.stderr.toString()).toBe(0);
      const signApp = Bun.spawnSync([MACOS_CODESIGN, "--force", "--sign", "-", appPath], { stdout: "pipe", stderr: "pipe" });
      expect(signApp.exitCode, signApp.stderr.toString()).toBe(0);
      const verifyAdhoc = Bun.spawnSync([MACOS_CODESIGN, "--verify", "--deep", "--strict", appPath], { stdout: "pipe", stderr: "pipe" });
      expect(verifyAdhoc.exitCode, verifyAdhoc.stderr.toString()).toBe(0);

      const smokeHome1 = join(work, "h1");
      mkdirSync(smokeHome1, { recursive: true, mode: 0o700 });
      const create1 = Bun.spawnSync([appExec, "profile", "create", "vecsmoke", "--json"], {
        env: { ...process.env, HOME: smokeHome1 },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(create1.exitCode, create1.stderr.toString()).toBe(0);
      const run1 = Bun.spawnSync([appExec, "--profile", "vecsmoke", "status", "--json"], {
        env: { ...process.env, HOME: smokeHome1 },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run1.exitCode, run1.stderr.toString()).toBe(3);
      expect(JSON.parse(run1.stdout.toString()).vector_scan).toBe("native");

      // 2. Hardened Runtime (allow-jit only) outer app with mismatched/ad-hoc dylib:
      //    Library Validation refuses dlopen where SIP is enabled; macOS VMs with SIP disabled do not enforce it.
      const entPath = join(repoRoot, "scripts/release/entitlements.plist");
      const signVecOther = Bun.spawnSync([MACOS_CODESIGN, "--force", "--sign", "-", "--identifier", "com.other.vec", vecDylib], { stdout: "pipe", stderr: "pipe" });
      expect(signVecOther.exitCode, signVecOther.stderr.toString()).toBe(0);
      const signOuterHr = Bun.spawnSync(
        [MACOS_CODESIGN, "--force", "--sign", "-", "--options", "runtime", "--entitlements", entPath, appPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(signOuterHr.exitCode, signOuterHr.stderr.toString()).toBe(0);
      const smokeHome2 = join(work, "h2");
      mkdirSync(smokeHome2, { recursive: true, mode: 0o700 });
      const create2 = Bun.spawnSync([appExec, "profile", "create", "vecsmoke", "--json"], {
        env: { ...process.env, HOME: smokeHome2 },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(create2.exitCode, create2.stderr.toString()).toBe(0);
      const run2 = Bun.spawnSync([appExec, "--profile", "vecsmoke", "status", "--json"], {
        env: { ...process.env, HOME: smokeHome2 },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run2.exitCode, run2.stderr.toString()).toBe(3);
      const csr = Bun.spawnSync(["/usr/bin/csrutil", "status"], { stdout: "pipe", stderr: "pipe" });
      const sipEnabled = csr.exitCode === 0 && /status:\s*enabled\b/i.test(csr.stdout.toString());
      const run2Scan = JSON.parse(run2.stdout.toString()).vector_scan;
      if (sipEnabled) {
        expect(run2Scan).toBe("TypeScript");
      } else {
        expect(["TypeScript", "native"]).toContain(run2Scan);
      }

      // 3. Unloadable library (4 KiB of zeros) proves clean TypeScript fallback on every Mac regardless of SIP.
      writeFileSync(vecDylib, Buffer.alloc(4096));
      const smokeHome3 = join(work, "h3");
      mkdirSync(smokeHome3, { recursive: true, mode: 0o700 });
      const create3 = Bun.spawnSync([appExec, "profile", "create", "vecsmoke", "--json"], {
        env: { ...process.env, HOME: smokeHome3 },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(create3.exitCode, create3.stderr.toString()).toBe(0);
      const run3 = Bun.spawnSync([appExec, "--profile", "vecsmoke", "status", "--json"], {
        env: { ...process.env, HOME: smokeHome3 },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run3.exitCode, run3.stderr.toString()).toBe(3);
      expect(JSON.parse(run3.stdout.toString()).vector_scan).toBe("TypeScript");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);
});
