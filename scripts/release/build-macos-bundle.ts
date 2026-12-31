#!/usr/bin/env bun
// DI6, DI15: assembles a minimal macOS `avioos.app` bundle from a compiled Mach-O binary,
// renders and validates `Contents/Info.plist`, copies `avioos.icns` (and `Assets.car` if present),
// strips extended attributes (`xattr -cr`), and optionally packages a clean `.zip` via
// `ditto -c -k --keepParent --norsrc --noextattr` (asserting zero `__MACOSX/` or `._*` entries).

import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseVersion } from "../../src/cli/release";
import { MIN_MACOS_VERSION } from "../../src/server/system";

const ROOT = resolve(import.meta.dir, "..", "..");
const DEFAULT_PLIST_TEMPLATE = join(ROOT, "packaging", "macos", "Info.plist.in");
const DEFAULT_NOTIFY_PLIST_TEMPLATE = join(ROOT, "packaging", "macos", "notify", "Info.plist.in");
const DEFAULT_NOTIFY_SOURCE = join(ROOT, "packaging", "macos", "notify", "main.swift");
const DEFAULT_ICNS = join(ROOT, "packaging", "macos", "avioos.icns");
const DEFAULT_ASSETS_CAR = join(ROOT, "packaging", "macos", "Assets.car");

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * DI15: derives `CFBundleShortVersionString` (`MAJOR.MINOR.PATCH`) and strictly numeric,
 * monotonic `CFBundleVersion` (`MAJOR.MINOR.PATCH` for stable, `MAJOR.MINOR.PATCH.N` for beta/dev).
 */
export function bundleVersionsFor(version: string): { shortVersion: string; bundleVersion: string } {
  const parsed = parseVersion(version);
  if (parsed === null) {
    throw new Error(`Invalid avioos version for macOS Info.plist: ${version}`);
  }
  const shortVersion = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  const bundleVersion = parsed.preKind === "stable" ? shortVersion : `${shortVersion}.${parsed.preNum}`;
  return { shortVersion, bundleVersion };
}

const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{1,127}$/;
const MACOS_LSREGISTER_BIN =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

function validateBundleId(id: string): string {
  if (!BUNDLE_ID_RE.test(id)) {
    throw new Error(`Invalid macOS CFBundleIdentifier: ${id}`);
  }
  return id;
}

/** DI15: renders `Contents/Info.plist` from `packaging/macos/Info.plist.in`. */
export function renderInfoPlist(
  version: string,
  options: { hasAssetsCar?: boolean; templatePath?: string; bundleId?: string } = {},
): string {
  const { shortVersion, bundleVersion } = bundleVersionsFor(version);
  const template = readFileSync(options.templatePath ?? DEFAULT_PLIST_TEMPLATE, "utf8");
  const iconNameEntry = options.hasAssetsCar
    ? "  <key>CFBundleIconName</key>\n  <string>avioos</string>\n"
    : "";
  let rendered = template
    .replace("__SHORT_VERSION__", xmlEscape(shortVersion))
    .replace("__BUNDLE_VERSION__", xmlEscape(bundleVersion))
    .replace("__ICON_NAME_ENTRY__", iconNameEntry)
    .replace("__MIN_MACOS_VERSION__", xmlEscape(MIN_MACOS_VERSION));
  if (options.bundleId !== undefined) {
    const id = validateBundleId(options.bundleId);
    rendered = rendered.replace(
      /(<key>CFBundleIdentifier<\/key>\s*<string>)[^<]+(<\/string>)/,
      `$1${xmlEscape(id)}$2`,
    );
  }
  return rendered;
}

/** AG15, DI15: renders `Contents/Helpers/avioos-notify.app/Contents/Info.plist`. */
export function renderNotifyInfoPlist(
  version: string,
  options: { hasAssetsCar?: boolean; templatePath?: string; bundleId?: string } = {},
): string {
  return renderInfoPlist(version, {
    hasAssetsCar: options.hasAssetsCar,
    templatePath: options.templatePath ?? DEFAULT_NOTIFY_PLIST_TEMPLATE,
    bundleId: options.bundleId,
  });
}

/**
 * #188: best-effort LaunchServices cleanup for test-created `.app` bundles under `rootDir`.
 * Walks deepest-first so nested helpers (`avioos-notify.app`) unregister before their outer app.
 */
export function unregisterTestBundlesUnder(rootDir: string): void {
  if (process.platform !== "darwin" || !existsSync(MACOS_LSREGISTER_BIN)) return;
  try {
    const st = lstatSync(rootDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
  } catch {
    return;
  }
  const bundles: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      walk(full);
      if (entry.name.endsWith(".app") || existsSync(join(full, "Contents", "Info.plist"))) {
        bundles.push(full);
      }
    }
  };
  walk(rootDir);
  if (basename(rootDir).endsWith(".app") || existsSync(join(rootDir, "Contents", "Info.plist"))) {
    bundles.push(rootDir);
  }
  for (const app of bundles) {
    try {
      Bun.spawnSync([MACOS_LSREGISTER_BIN, "-u", app], { stdout: "ignore", stderr: "ignore" });
    } catch {
      // Best-effort cleanup.
    }
  }
}

/** AG15, DI15: compiles `packaging/macos/notify/main.swift` via `/usr/bin/swiftc` for macOS arm64. */
export function compileNotifyHelper(
  outBinaryPath: string,
  options: { sourcePath?: string; target?: string } = {},
): void {
  const sourcePath = options.sourcePath ?? DEFAULT_NOTIFY_SOURCE;
  if (!existsSync(sourcePath)) {
    throw new Error(`Notification helper source not found: ${sourcePath}`);
  }
  const target = options.target ?? `arm64-apple-macos${MIN_MACOS_VERSION}`;
  mkdirSync(dirname(resolve(outBinaryPath)), { recursive: true, mode: 0o755 });
  runStrict(
    [
      "/usr/bin/swiftc",
      "-O",
      "-target",
      target,
      "-framework",
      "Cocoa",
      "-framework",
      "UserNotifications",
      sourcePath,
      "-o",
      resolve(outBinaryPath),
    ],
    "swiftc avioos-notify",
  );
  chmodSync(resolve(outBinaryPath), 0o755);
}

/**
 * AG15: compiles `avioos-notify` once per `(target, source SHA-256)` into a deterministic cache
 * path via atomic rename so test files never depend on execution order or recompile redundantly.
 */
export function compileNotifyHelperCached(options: { sourcePath?: string; target?: string; cacheDir?: string } = {}): string {
  const sourcePath = options.sourcePath ?? DEFAULT_NOTIFY_SOURCE;
  if (!existsSync(sourcePath)) {
    throw new Error(`Notification helper source not found: ${sourcePath}`);
  }
  const target = options.target ?? `arm64-apple-macos${MIN_MACOS_VERSION}`;
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(target);
  hasher.update("\0");
  hasher.update(readFileSync(sourcePath));
  const digest = hasher.digest("hex").slice(0, 16);

  const cacheDir = resolve(options.cacheDir ?? join(tmpdir(), `avioos-notify-cache-${process.getuid?.() ?? "user"}`));
  let existingStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingStat = lstatSync(cacheDir);
  } catch {
    existingStat = null;
  }
  if (existingStat !== null && (existingStat.isSymbolicLink() || !existingStat.isDirectory())) {
    throw new Error(`Unsafe notify helper cache directory: ${cacheDir}`);
  }
  if (existingStat === null) {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  }
  const dirStat = lstatSync(cacheDir);
  const expectedUid = process.getuid?.();
  if (
    dirStat.isSymbolicLink() ||
    !dirStat.isDirectory() ||
    (expectedUid !== undefined && dirStat.uid !== expectedUid) ||
    (dirStat.mode & 0o077) !== 0
  ) {
    throw new Error(`Unsafe notify helper cache directory: ${cacheDir}`);
  }

  const cachedPath = join(cacheDir, `avioos-notify-${digest}`);
  if (existsSync(cachedPath)) {
    const st = lstatSync(cachedPath);
    if (!st.isSymbolicLink() && st.isFile() && st.size > 0) {
      return cachedPath;
    }
  }

  const tmpOut = join(cacheDir, `avioos-notify-${digest}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    compileNotifyHelper(tmpOut, { sourcePath, target });
    renameSync(tmpOut, cachedPath);
    return cachedPath;
  } finally {
    rmSync(tmpOut, { force: true });
  }
}

function runStrict(cmd: string[], label: string): string {
  const res = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", maxBuffer: 32 * 1024 * 1024 });
  if (res.exitCode !== 0) {
    const err = res.stderr.toString().trim() || res.stdout.toString().trim() || `exit ${res.exitCode}`;
    throw new Error(`${label} failed: ${err}`);
  }
  return res.stdout.toString();
}

export interface AssembleBundleInput {
  binaryPath: string;
  outAppPath: string;
  version: string;
  icnsPath?: string;
  assetsCarPath?: string;
  templatePath?: string;
  /** AG15: precompiled `avioos-notify` binary (when omitted on macOS, compiled from `main.swift`). */
  notifyBinaryPath?: string;
  notifySourcePath?: string;
  notifyTemplatePath?: string;
  /** AG15: embed `Contents/Helpers/avioos-notify.app` (defaults to true on macOS or when `notifyBinaryPath` is passed). */
  includeNotifyHelper?: boolean;
  /** DI6, DI15: optional path to prebuilt `libavioos_vec.dylib` to copy into `Contents/Frameworks/libavioos_vec.dylib`. */
  vecDylibPath?: string;
  /** Test-only override for outer `CFBundleIdentifier` (defaults to `com.avioos.avioos`). */
  bundleId?: string;
  /** Test-only override for nested helper `CFBundleIdentifier` (defaults to `com.avioos.avioos.notify` or `<bundleId>.notify`). */
  notifyBundleId?: string;
}

/**
 * DI15, AG15: builds `avioos.app/` (`Contents/MacOS/avioos`, `Contents/Info.plist`,
 * `Contents/Resources/avioos.icns`, optional `Assets.car`, and nested
 * `Contents/Helpers/avioos-notify.app`), validates `Info.plist` with `plutil -lint` on macOS,
 * and strips extended attributes (`xattr -cr`).
 */
export function assembleMacBundle(input: AssembleBundleInput): void {
  if (!existsSync(input.binaryPath)) {
    throw new Error(`Binary not found: ${input.binaryPath}`);
  }
  const icnsPath = input.icnsPath ?? DEFAULT_ICNS;
  if (!existsSync(icnsPath)) {
    throw new Error(`macOS icon not found: ${icnsPath}`);
  }
  const assetsCarPath = input.assetsCarPath ?? (existsSync(DEFAULT_ASSETS_CAR) ? DEFAULT_ASSETS_CAR : undefined);
  const hasAssetsCar = assetsCarPath !== undefined && existsSync(assetsCarPath);
  const includeNotify =
    input.includeNotifyHelper ?? (process.platform === "darwin" || input.notifyBinaryPath !== undefined);

  const appPath = resolve(input.outAppPath);
  rmSync(appPath, { recursive: true, force: true });

  const contentsDir = join(appPath, "Contents");
  const macosDir = join(contentsDir, "MacOS");
  const resourcesDir = join(contentsDir, "Resources");

  mkdirSync(macosDir, { recursive: true, mode: 0o755 });
  mkdirSync(resourcesDir, { recursive: true, mode: 0o755 });
  chmodSync(appPath, 0o755);
  chmodSync(contentsDir, 0o755);
  chmodSync(macosDir, 0o755);
  chmodSync(resourcesDir, 0o755);

  const dstBin = join(macosDir, "avioos");
  copyFileSync(input.binaryPath, dstBin);
  chmodSync(dstBin, 0o755);

  if (input.vecDylibPath !== undefined) {
    if (!existsSync(input.vecDylibPath)) {
      throw new Error(`Native vector-scan dylib not found: ${input.vecDylibPath}`);
    }
    const frameworksDir = join(contentsDir, "Frameworks");
    mkdirSync(frameworksDir, { recursive: true, mode: 0o755 });
    chmodSync(frameworksDir, 0o755);
    const dstVec = join(frameworksDir, "libavioos_vec.dylib");
    copyFileSync(input.vecDylibPath, dstVec);
    chmodSync(dstVec, 0o755);
  }

  const plistPath = join(contentsDir, "Info.plist");
  writeFileSync(
    plistPath,
    renderInfoPlist(input.version, { hasAssetsCar, templatePath: input.templatePath, bundleId: input.bundleId }),
    {
      encoding: "utf8",
      mode: 0o644,
    },
  );
  chmodSync(plistPath, 0o644);

  const dstIcns = join(resourcesDir, "avioos.icns");
  copyFileSync(icnsPath, dstIcns);
  chmodSync(dstIcns, 0o644);

  if (hasAssetsCar && assetsCarPath) {
    const dstCar = join(resourcesDir, "Assets.car");
    copyFileSync(assetsCarPath, dstCar);
    chmodSync(dstCar, 0o644);
  }

  let notifyPlistPath: string | null = null;
  if (includeNotify) {
    const helpersDir = join(contentsDir, "Helpers");
    const helperAppDir = join(helpersDir, "avioos-notify.app");
    const helperContentsDir = join(helperAppDir, "Contents");
    const helperMacosDir = join(helperContentsDir, "MacOS");
    const helperResourcesDir = join(helperContentsDir, "Resources");

    mkdirSync(helperMacosDir, { recursive: true, mode: 0o755 });
    mkdirSync(helperResourcesDir, { recursive: true, mode: 0o755 });
    chmodSync(helpersDir, 0o755);
    chmodSync(helperAppDir, 0o755);
    chmodSync(helperContentsDir, 0o755);
    chmodSync(helperMacosDir, 0o755);
    chmodSync(helperResourcesDir, 0o755);

    const dstHelperBin = join(helperMacosDir, "avioos-notify");
    if (input.notifyBinaryPath !== undefined) {
      if (!existsSync(input.notifyBinaryPath)) {
        throw new Error(`Notification helper binary not found: ${input.notifyBinaryPath}`);
      }
      copyFileSync(input.notifyBinaryPath, dstHelperBin);
      chmodSync(dstHelperBin, 0o755);
    } else {
      compileNotifyHelper(dstHelperBin, { sourcePath: input.notifySourcePath });
    }

    notifyPlistPath = join(helperContentsDir, "Info.plist");
    const effectiveNotifyBundleId =
      input.notifyBundleId ?? (input.bundleId !== undefined ? `${input.bundleId}.notify` : undefined);
    writeFileSync(
      notifyPlistPath,
      renderNotifyInfoPlist(input.version, {
        hasAssetsCar,
        templatePath: input.notifyTemplatePath,
        bundleId: effectiveNotifyBundleId,
      }),
      { encoding: "utf8", mode: 0o644 },
    );
    chmodSync(notifyPlistPath, 0o644);

    const dstHelperIcns = join(helperResourcesDir, "avioos.icns");
    copyFileSync(icnsPath, dstHelperIcns);
    chmodSync(dstHelperIcns, 0o644);

    if (hasAssetsCar && assetsCarPath) {
      const dstHelperCar = join(helperResourcesDir, "Assets.car");
      copyFileSync(assetsCarPath, dstHelperCar);
      chmodSync(dstHelperCar, 0o644);
    }
  }

  if (process.platform === "darwin") {
    runStrict(["/usr/bin/plutil", "-lint", plistPath], "plutil -lint");
    if (notifyPlistPath !== null) {
      runStrict(["/usr/bin/plutil", "-lint", notifyPlistPath], "plutil -lint (notify)");
    }
    // DI15: strip any extended attributes / provenance detritus before signing or zipping.
    runStrict(["/usr/bin/xattr", "-cr", appPath], "xattr -cr");
  }
}

/**
 * DI6, DI15: archives `avioos.app` into a clean `.zip` via `ditto -c -k --keepParent --norsrc --noextattr`
 * and asserts via `unzip -Z1` that every entry starts with `avioos.app/` (zero `__MACOSX/` or `._*`).
 */
export function zipMacBundle(appPath: string, outZipPath: string): void {
  const absApp = resolve(appPath);
  const absZip = resolve(outZipPath);
  mkdirSync(dirname(absZip), { recursive: true });
  rmSync(absZip, { force: true });

  runStrict(["/usr/bin/xattr", "-cr", absApp], "xattr -cr");
  runStrict(
    ["/usr/bin/ditto", "-c", "-k", "--keepParent", "--norsrc", "--noextattr", absApp, absZip],
    "ditto zip",
  );
  const entries = runStrict(["/usr/bin/unzip", "-Z1", absZip], "unzip -Z1")
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(`Empty zip archive: ${absZip}`);
  }
  for (const entry of entries) {
    if (!entry.startsWith("avioos.app/") || entry.includes("__MACOSX") || /(^|\/)\._/.test(entry)) {
      throw new Error(`Unexpected entry in macOS bundle zip (${absZip}): ${entry}`);
    }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const mode = getFlag("--zip-only");
  if (mode) {
    const outZip = getFlag("--out-zip");
    if (!outZip) {
      console.error("Usage: bun scripts/release/build-macos-bundle.ts --zip-only <avioos.app> --out-zip <avioos.zip>");
      process.exit(2);
    }
    zipMacBundle(mode, outZip);
    console.log(`Zipped clean macOS bundle to ${outZip}`);
    process.exit(0);
  }

  const binary = getFlag("--binary");
  const version = getFlag("--version");
  const outApp = getFlag("--out-app");
  const outZip = getFlag("--out-zip");
  const icns = getFlag("--icns");
  const assetsCar = getFlag("--assets-car");
  const notifyBinary = getFlag("--notify-binary");
  const vecDylib = getFlag("--vec-dylib");
  const withNotifyHelper = args.includes("--with-notify-helper");
  const noNotifyHelper = args.includes("--no-notify-helper");

  if (!binary || !version || !outApp) {
    console.error(
      "Usage: bun scripts/release/build-macos-bundle.ts --binary <path> --version <ver> --out-app <avioos.app> [--out-zip <avioos.zip>] [--vec-dylib <path>] [--with-notify-helper] [--notify-binary <path>] [--no-notify-helper]",
    );
    process.exit(2);
  }

  assembleMacBundle({
    binaryPath: binary,
    outAppPath: outApp,
    version,
    icnsPath: icns,
    assetsCarPath: assetsCar,
    notifyBinaryPath: notifyBinary,
    vecDylibPath: vecDylib,
    ...(noNotifyHelper ? { includeNotifyHelper: false } : withNotifyHelper ? { includeNotifyHelper: true } : {}),
  });
  if (outZip) {
    zipMacBundle(outApp, outZip);
  }
  console.log(`Assembled macOS bundle ${outApp} (${version})${outZip ? ` -> ${outZip}` : ""}`);
}
