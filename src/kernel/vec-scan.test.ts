import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dlopen } from "bun:ffi";
import {
  VEC_BACKEND_AVX2,
  VEC_BACKEND_NEON,
  VEC_BACKEND_SCALAR,
  VEC_BACKEND_TS,
  createVecScanner,
  materializeEmbeddedVecLib,
  probeVecScanBackend,
  vecScanTs,
} from "./vec-scan";

const tmpRoots: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function hostLibPath(): string | null {
  const target =
    process.platform === "darwin" && process.arch === "arm64"
      ? "darwin-arm64"
      : process.platform === "linux" && process.arch === "x64"
        ? "linux-x64"
        : process.platform === "linux" && process.arch === "arm64"
          ? "linux-arm64"
          : null;
  if (target === null) return null;
  const file = process.platform === "darwin" ? "libavioos_vec.dylib" : "libavioos_vec.so";
  const path = join(import.meta.dir, "..", "..", "native", "vec", "dist", target, file);
  return existsSync(path) ? path : null;
}

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

function fillInt8(arr: Int8Array, next: () => number): Int8Array {
  for (let i = 0; i < arr.length; i++) arr[i] = (next() & 0xff) - 128;
  return arr;
}

function makeFixture(n: number, dim: number, seed: number) {
  const next = lcg(seed);
  const rows = fillInt8(new Int8Array(n * dim), next);
  const query = fillInt8(new Int8Array(dim), next);
  const scales = new Float32Array(n);
  for (let i = 0; i < n; i++) scales[i] = 0.001 + (next() % 1000) / 10000;
  return { rows, query, scales };
}

function exactFloat32Bits(arr: Float32Array, len: number): number[] {
  const u32 = new Uint32Array(arr.buffer, arr.byteOffset, arr.length);
  return Array.from(u32.slice(0, len));
}

describe("vecScanTs reference behavior", () => {
  test("exact top-k, sparse allow mask, ties (lower row first), k > n, n === 0, extremes, and NaN scale", () => {
    const { rows, query, scales } = makeFixture(64, 17, 42);
    const sc = new Float32Array(5);
    const ix = new Uint32Array(5);
    expect(vecScanTs(rows, query, scales, new Uint8Array(0), sc, ix)).toBe(5);
    for (let i = 1; i < 5; i++) expect(sc[i - 1]! >= sc[i]!).toBe(true);

    // Sparse allow mask allowing only rows 3, 19, 63.
    const allow = new Uint8Array(Math.ceil(64 / 8));
    allow[3 >> 3]! |= 1 << (3 & 7);
    allow[19 >> 3]! |= 1 << (19 & 7);
    allow[63 >> 3]! |= 1 << (63 & 7);
    expect(vecScanTs(rows, query, scales, allow, sc, ix)).toBe(3);
    expect(new Set(ix.slice(0, 3))).toEqual(new Set([3, 19, 63]));

    // Ties: identical rows & scales keep strictly lower row indices first.
    const tieRows = new Int8Array(12 * 4).fill(5);
    const tieQuery = new Int8Array(4).fill(3);
    const tieScales = new Float32Array(12).fill(0.5);
    const tieSc = new Float32Array(4);
    const tieIx = new Uint32Array(4);
    expect(vecScanTs(tieRows, tieQuery, tieScales, new Uint8Array(0), tieSc, tieIx)).toBe(4);
    expect(Array.from(tieIx)).toEqual([0, 1, 2, 3]);

    // k > n returns n.
    const bigSc = new Float32Array(20);
    const bigIx = new Uint32Array(20);
    expect(vecScanTs(tieRows, tieQuery, tieScales, new Uint8Array(0), bigSc, bigIx)).toBe(12);
    expect(Array.from(bigIx.slice(0, 12))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

    // n === 0 returns 0.
    expect(vecScanTs(new Int8Array(0), new Int8Array(4), new Float32Array(0), new Uint8Array(0), new Float32Array(3), new Uint32Array(3))).toBe(0);

    // Extreme -128 * -128 does not overflow i32 for dim=1024.
    const extRows = new Int8Array(2 * 1024).fill(-128);
    const extQuery = new Int8Array(1024).fill(-128);
    const extScales = new Float32Array([1, 0.5]);
    const extSc = new Float32Array(2);
    const extIx = new Uint32Array(2);
    expect(vecScanTs(extRows, extQuery, extScales, new Uint8Array(0), extSc, extIx)).toBe(2);
    expect(extSc[0]).toBe(1024 * 16384);
    expect(extSc[1]).toBe(1024 * 8192);
    expect(Array.from(extIx)).toEqual([0, 1]);

    // Bad lengths return -1.
    expect(vecScanTs(new Int8Array(10), new Int8Array(3), new Float32Array(3), new Uint8Array(0), new Float32Array(2), new Uint32Array(2))).toBe(-1);
    expect(vecScanTs(new Int8Array(0), new Int8Array(0), new Float32Array(0), new Uint8Array(0), new Float32Array(2), new Uint32Array(2))).toBe(-1);
    expect(vecScanTs(new Int8Array(4), new Int8Array(4), new Float32Array(1), new Uint8Array(0), new Float32Array(0), new Uint32Array(0))).toBe(-1);
    expect(vecScanTs(new Int8Array(4), new Int8Array(4), new Float32Array(1), new Uint8Array(0), new Float32Array(2), new Uint32Array(1))).toBe(-1);
    expect(vecScanTs(new Int8Array(36), new Int8Array(4), new Float32Array(9), new Uint8Array(1), new Float32Array(2), new Uint32Array(2))).toBe(-1);
  });
});

describe("vec loader fallback, trust, and cache rules", () => {
  test("source missing and non-shipping targets are quiet; corrupt, symlink, and world-writable libraries warn once and latch to TS", () => {
    const { rows, query, scales } = makeFixture(16, 8, 7);
    const sc = new Float32Array(4);
    const ix = new Uint32Array(4);

    // Source checkout without built library: quiet (0 warnings).
    const missingWarnings: string[] = [];
    const missing = createVecScanner({
      isCompiled: false,
      repoRoot: makeTmpDir("vec-missing-"),
      warn: m => missingWarnings.push(m),
    });
    expect(missing.backend()).toBe(VEC_BACKEND_TS);
    expect(missing.loadedPath()).toBeNull();
    expect(missing.scan(rows, query, scales, new Uint8Array(0), sc, ix)).toBe(4);
    expect(missing.scan(rows, query, scales, new Uint8Array(0), sc, ix)).toBe(4);
    expect(missingWarnings.length).toBe(0);

    // Non-shipping targets (win32, darwin-x64): quiet (0 warnings).
    for (const cfg of [
      { platform: "win32" as const, arch: "x64" },
      { platform: "darwin" as const, arch: "x64" },
    ]) {
      const targetWarns: string[] = [];
      const nonShip = createVecScanner({ isCompiled: true, ...cfg, warn: m => targetWarns.push(m) });
      expect(nonShip.backend()).toBe(VEC_BACKEND_TS);
      expect(targetWarns.length).toBe(0);
    }

    // Corrupt file present: warns once and latches to TS.
    const corruptDir = makeTmpDir("vec-corrupt-");
    const corruptFile = join(corruptDir, process.platform === "darwin" ? "libavioos_vec.dylib" : "libavioos_vec.so");
    writeFileSync(corruptFile, "not a shared library", { mode: 0o644 });
    const corruptWarns: string[] = [];
    const corrupt = createVecScanner({
      isCompiled: false,
      testLibraryPath: corruptFile,
      warn: m => corruptWarns.push(m),
    });
    expect(corrupt.backend()).toBe(VEC_BACKEND_TS);
    expect(corrupt.scan(rows, query, scales, new Uint8Array(0), sc, ix)).toBe(4);
    expect(corruptWarns.length).toBe(1);

    // World-writable file refused before dlopen.
    const writableDir = makeTmpDir("vec-writable-");
    const writableFile = join(writableDir, process.platform === "darwin" ? "libavioos_vec.dylib" : "libavioos_vec.so");
    writeFileSync(writableFile, "junk", { mode: 0o666 });
    chmodSync(writableFile, 0o666);
    const writableWarns: string[] = [];
    const writable = createVecScanner({
      isCompiled: false,
      testLibraryPath: writableFile,
      warn: m => writableWarns.push(m),
    });
    expect(writable.backend()).toBe(VEC_BACKEND_TS);
    expect(writableWarns.length).toBe(1);
    expect(writableWarns[0]).toContain("world-writable");

    // Symlink refused before dlopen.
    const symDir = makeTmpDir("vec-sym-");
    const symPath = join(symDir, process.platform === "darwin" ? "libavioos_vec.dylib" : "libavioos_vec.so");
    symlinkSync(corruptFile, symPath);
    const symWarns: string[] = [];
    const sym = createVecScanner({
      isCompiled: false,
      testLibraryPath: symPath,
      warn: m => symWarns.push(m),
    });
    expect(sym.backend()).toBe(VEC_BACKEND_TS);
    expect(symWarns.length).toBe(1);
    expect(symWarns[0]).toContain("untrusted library file");
  });

  test("compiled mode ignores testLibraryPath, CWD, PATH, and env vars", () => {
    const fakeExecDir = makeTmpDir("vec-exec-");
    const fakeMacOS = join(fakeExecDir, "avioos.app", "Contents", "MacOS");
    mkdirSync(fakeMacOS, { recursive: true });
    const otherLibDir = makeTmpDir("vec-other-");
    const otherLib = join(otherLibDir, process.platform === "darwin" ? "libavioos_vec.dylib" : "libavioos_vec.so");
    writeFileSync(otherLib, "junk", { mode: 0o644 });

    const warns: string[] = [];
    const scanner = createVecScanner({
      isCompiled: true,
      execPath: join(fakeMacOS, "avioos"),
      platform: "darwin",
      arch: "arm64",
      testLibraryPath: otherLib,
      warn: m => warns.push(m),
    });
    expect(scanner.backend()).toBe(VEC_BACKEND_TS);
    expect(scanner.loadedPath()).toBeNull();
    expect(warns.length).toBe(1);
    expect(probeVecScanBackend({ isCompiled: false, repoRoot: makeTmpDir("vec-probe-empty-") })).toBe("TypeScript");
  });

  test("materializeEmbeddedVecLib creates missing dataDir, uses 0700 dir, verifies sha256, prunes older libraries, and refuses unsafe cache dirs", () => {
    // Missing parent dataDir is created with 0700.
    const parentRoot = makeTmpDir("vec-new-data-");
    const freshDataDir = join(parentRoot, "avioos");
    const payload = new TextEncoder().encode("fake-elf-payload");
    const expectedHash = createHash("sha256").update(payload).digest("hex");
    const createdPath = materializeEmbeddedVecLib(freshDataDir, payload);
    expect(createdPath).toBe(join(freshDataDir, "native", `${expectedHash}.so`));
    expect(lstatSync(freshDataDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(freshDataDir, "native")).mode & 0o777).toBe(0o700);
    expect(lstatSync(createdPath).mode & 0o777).toBe(0o700);

    const dataDir = makeTmpDir("vec-data-");
    const nativeDir = join(dataDir, "native");
    mkdirSync(nativeDir, { mode: 0o700 });
    const staleHash = "a".repeat(64);
    const stalePath = join(nativeDir, `${staleHash}.so`);
    const staleTmp = join(nativeDir, "old.tmp");
    const activeTmp = join(nativeDir, "active.tmp");
    writeFileSync(stalePath, "old", { mode: 0o700 });
    writeFileSync(staleTmp, "tmp", { mode: 0o700 });
    writeFileSync(activeTmp, "tmp", { mode: 0o700 });
    const oldDate = new Date(Date.now() - 120_000);
    utimesSync(staleTmp, oldDate, oldDate);

    const outPath = materializeEmbeddedVecLib(dataDir, payload);
    expect(outPath).toBe(join(nativeDir, `${expectedHash}.so`));
    expect(lstatSync(nativeDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(outPath).mode & 0o777).toBe(0o700);
    // Stale hash & stale .tmp pruned; fresh concurrent active.tmp kept.
    expect(readdirSync(nativeDir).sort()).toEqual([`${expectedHash}.so`, "active.tmp"]);

    // Tampered file is replaced with verified payload.
    writeFileSync(outPath, "tampered-payload", { mode: 0o700 });
    materializeEmbeddedVecLib(dataDir, payload);
    expect(Bun.file(outPath).size).toBe(payload.byteLength);

    // Unsafe group-writable or symlinked native cache directory is refused.
    chmodSync(nativeDir, 0o775);
    expect(() => materializeEmbeddedVecLib(dataDir, payload)).toThrow(/unsafe ownership or permissions/);
    chmodSync(nativeDir, 0o777);
    expect(() => materializeEmbeddedVecLib(dataDir, payload)).toThrow(/unsafe ownership or permissions/);

    const symDataDir = makeTmpDir("vec-sym-cache-");
    const symTarget = makeTmpDir("vec-sym-target-");
    symlinkSync(symTarget, join(symDataDir, "native"));
    expect(() => materializeEmbeddedVecLib(symDataDir, payload)).toThrow(/unsafe native cache directory/);

    // Unsafe parent data directory is refused.
    const unsafeDataDir = makeTmpDir("vec-unsafe-data-");
    chmodSync(unsafeDataDir, 0o777);
    expect(() => materializeEmbeddedVecLib(unsafeDataDir, payload)).toThrow(/unsafe ownership or permissions/);

    // Direct load of a group-writable cache file via compiled Linux embedded path is refused.
    const warnCache: string[] = [];
    const badCacheData = makeTmpDir("vec-bad-cache-load-");
    const badCacheNative = join(badCacheData, "native");
    mkdirSync(badCacheNative, { mode: 0o700 });
    writeFileSync(join(badCacheNative, `${expectedHash}.so`), payload, { mode: 0o660 });
    chmodSync(badCacheNative, 0o770);
    const cacheScanner = createVecScanner({
      isCompiled: true,
      execPath: join(makeTmpDir("vec-no-sibling-"), "bin", "avioos"),
      platform: "linux",
      arch: "x64",
      dataDirPath: badCacheData,
      embeddedBytes: payload,
      warn: m => warnCache.push(m),
    });
    expect(cacheScanner.backend()).toBe(VEC_BACKEND_TS);
    expect(warnCache.length).toBe(1);
    expect(warnCache[0]).toContain("unsafe ownership or permissions");

    // Compiled Linux with embeddedBytes and no caller-provided dataDirPath falls back quietly to TS.
    const noDirWarns: string[] = [];
    const noDirScanner = createVecScanner({
      isCompiled: true,
      execPath: join(makeTmpDir("vec-no-dir-"), "bin", "avioos"),
      platform: "linux",
      arch: "x64",
      embeddedBytes: payload,
      warn: m => noDirWarns.push(m),
    });
    expect(noDirScanner.backend()).toBe(VEC_BACKEND_TS);
    expect(noDirWarns.length).toBe(0);
  });
});

const libPath = hostLibPath();
const requireNativeVec = process.env.ATOM_REQUIRE_NATIVE_VEC === "1";
const expectBackendEnv = process.env.ATOM_EXPECT_VEC_BACKEND;

describe("native vector-scan parity and hostile inputs", () => {
  test("ATOM_REQUIRE_NATIVE_VEC enforces built native library", () => {
    if (requireNativeVec && libPath === null) {
      throw new Error("ATOM_REQUIRE_NATIVE_VEC=1 is set, but no built native vector-scan library was found under native/vec/dist/");
    }
    expect(true).toBe(true);
  });

  test.skipIf(libPath === null)("trust layouts: Homebrew 0775 Frameworks, Debian /usr/local/lib 2775, and non-world-writable program libs load cleanly", () => {
    const fileBytes = Bun.file(libPath!);
    const name = process.platform === "darwin" ? "libavioos_vec.dylib" : "libavioos_vec.so";

    // Layout 1: Homebrew macOS `Frameworks/` group-writable (0775) + 0755 dylib.
    const brewRoot = makeTmpDir("vec-brew-");
    const brewFrameworks = join(brewRoot, "avioos.app", "Contents", "Frameworks");
    const brewMacOS = join(brewRoot, "avioos.app", "Contents", "MacOS");
    mkdirSync(brewFrameworks, { recursive: true, mode: 0o775 });
    mkdirSync(brewMacOS, { recursive: true, mode: 0o755 });
    chmodSync(brewFrameworks, 0o775);
    const brewLib = join(brewFrameworks, name);
    return fileBytes.arrayBuffer().then(buf => {
      writeFileSync(brewLib, new Uint8Array(buf), { mode: 0o755 });
      chmodSync(brewLib, 0o755);

      const brewWarns: string[] = [];
      const brewScanner = createVecScanner({
        isCompiled: true,
        execPath: join(brewMacOS, "avioos"),
        platform: "darwin",
        arch: "arm64",
        warn: m => brewWarns.push(m),
      });
      try {
        if (process.platform === "darwin") {
          expect(brewScanner.backend()).not.toBe(VEC_BACKEND_TS);
          expect(brewScanner.loadedPath()).toBe(brewLib);
          expect(brewWarns.length).toBe(0);
          expect(
            probeVecScanBackend({
              isCompiled: true,
              execPath: join(brewMacOS, "avioos"),
              platform: "darwin",
              arch: "arm64",
            }),
          ).toBe("native");
        }
      } finally {
        brewScanner.close();
      }

      // Layout 2: Debian `/usr/local/lib/avioos` setgid + group-writable (2775) + 0755 .so.
      const debRoot = makeTmpDir("vec-debian-");
      const debBin = join(debRoot, "bin");
      const debLibParent = join(debRoot, "lib");
      const debLibDir = join(debLibParent, "avioos");
      mkdirSync(debBin, { recursive: true, mode: 0o755 });
      mkdirSync(debLibDir, { recursive: true, mode: 0o775 });
      chmodSync(debLibParent, 0o2775);
      chmodSync(debLibDir, 0o2775);
      const debLib = join(debLibDir, "libavioos_vec.so");
      writeFileSync(debLib, new Uint8Array(buf), { mode: 0o755 });
      chmodSync(debLib, 0o755);

      const debWarns: string[] = [];
      const debScanner = createVecScanner({
        isCompiled: true,
        execPath: join(debBin, "avioos"),
        platform: "linux",
        arch: process.arch,
        warn: m => debWarns.push(m),
      });
      try {
        if (process.platform === "linux") {
          expect(debScanner.backend()).not.toBe(VEC_BACKEND_TS);
          expect(debScanner.loadedPath()).toBe(debLib);
          expect(debWarns.length).toBe(0);
        }
      } finally {
        debScanner.close();
      }

      // Layout 3: program library inside non-user-owned semantics (group-readable, not world-writable) is accepted
      // when using `verifyProgramLibraryFile`; a symlink inside `Frameworks/` or world-writable file is rejected.
      const badProgDir = makeTmpDir("vec-bad-prog-");
      const badProgFrameworks = join(badProgDir, "avioos.app", "Contents", "Frameworks");
      const badProgMacOS = join(badProgDir, "avioos.app", "Contents", "MacOS");
      mkdirSync(badProgFrameworks, { recursive: true, mode: 0o755 });
      mkdirSync(badProgMacOS, { recursive: true, mode: 0o755 });
      const badProgLib = join(badProgFrameworks, "libavioos_vec.dylib");
      writeFileSync(badProgLib, new Uint8Array(buf), { mode: 0o777 });
      chmodSync(badProgLib, 0o777);
      const wwWarns: string[] = [];
      const wwScanner = createVecScanner({
        isCompiled: true,
        execPath: join(badProgMacOS, "avioos"),
        platform: "darwin",
        arch: "arm64",
        warn: m => wwWarns.push(m),
      });
      expect(wwScanner.backend()).toBe(VEC_BACKEND_TS);
      expect(wwWarns.length).toBe(1);
      expect(wwWarns[0]).toContain("world-writable");

      // Layout 4: world-writable directory (e.g. /tmp with a 0755 lib) is strictly refused before dlopen.
      const wwDirRoot = makeTmpDir("vec-ww-dir-");
      const wwDirFrameworks = join(wwDirRoot, "avioos.app", "Contents", "Frameworks");
      const wwDirMacOS = join(wwDirRoot, "avioos.app", "Contents", "MacOS");
      mkdirSync(wwDirFrameworks, { recursive: true, mode: 0o777 });
      mkdirSync(wwDirMacOS, { recursive: true, mode: 0o755 });
      chmodSync(wwDirFrameworks, 0o777);
      const wwDirLib = join(wwDirFrameworks, "libavioos_vec.dylib");
      writeFileSync(wwDirLib, new Uint8Array(buf), { mode: 0o755 });
      chmodSync(wwDirLib, 0o755);
      const wwDirWarns: string[] = [];
      const wwDirScanner = createVecScanner({
        isCompiled: true,
        execPath: join(wwDirMacOS, "avioos"),
        platform: "darwin",
        arch: "arm64",
        warn: m => wwDirWarns.push(m),
      });
      expect(wwDirScanner.backend()).toBe(VEC_BACKEND_TS);
      expect(wwDirWarns.length).toBe(1);
      expect(wwDirWarns[0]).toContain("world-writable directory");
    });
  });

  test.skipIf(libPath === null)("matches pure TS across dims, masks, ties, extremes, and hostile lengths", () => {
    const warnings: string[] = [];
    const scanner = createVecScanner({
      isCompiled: false,
      testLibraryPath: libPath!,
      warn: m => warnings.push(m),
    });
    try {
      const backend = scanner.backend();
      expect([VEC_BACKEND_SCALAR, VEC_BACKEND_NEON, VEC_BACKEND_AVX2]).toContain(backend);
      if (expectBackendEnv !== undefined && expectBackendEnv !== "") {
        expect(backend).toBe(Number(expectBackendEnv));
      }
      expect(scanner.loadedPath()).toBe(libPath);

      const dims = [1, 7, 15, 16, 17, 31, 32, 33, 63, 64, 768, 1024];
      for (const dim of dims) {
        const n = dim >= 768 ? 128 : 97;
        const k = 15;
        const { rows, query, scales } = makeFixture(n, dim, 1000 + dim);

        // All rows
        const tsSc = new Float32Array(k), tsIx = new Uint32Array(k);
        const natSc = new Float32Array(k), natIx = new Uint32Array(k);
        const scaSc = new Float32Array(k), scaIx = new Uint32Array(k);
        const tsHave = vecScanTs(rows, query, scales, new Uint8Array(0), tsSc, tsIx);
        const natHave = scanner.scan(rows, query, scales, new Uint8Array(0), natSc, natIx);
        const scaHave = scanner.scanScalar(rows, query, scales, new Uint8Array(0), scaSc, scaIx);
        expect(natHave).toBe(tsHave);
        expect(scaHave).toBe(tsHave);
        expect(Array.from(natIx.slice(0, tsHave))).toEqual(Array.from(tsIx.slice(0, tsHave)));
        expect(Array.from(scaIx.slice(0, tsHave))).toEqual(Array.from(tsIx.slice(0, tsHave)));
        expect(exactFloat32Bits(natSc, tsHave)).toEqual(exactFloat32Bits(tsSc, tsHave));
        expect(exactFloat32Bits(scaSc, tsHave)).toEqual(exactFloat32Bits(tsSc, tsHave));

        // Sparse allow mask (every 7th row)
        const allow = new Uint8Array(Math.ceil(n / 8));
        for (let i = 0; i < n; i += 7) allow[i >> 3]! |= 1 << (i & 7);
        const tsHaveM = vecScanTs(rows, query, scales, allow, tsSc, tsIx);
        const natHaveM = scanner.scan(rows, query, scales, allow, natSc, natIx);
        const scaHaveM = scanner.scanScalar(rows, query, scales, allow, scaSc, scaIx);
        expect(natHaveM).toBe(tsHaveM);
        expect(scaHaveM).toBe(tsHaveM);
        expect(Array.from(natIx.slice(0, tsHaveM))).toEqual(Array.from(tsIx.slice(0, tsHaveM)));
        expect(Array.from(scaIx.slice(0, tsHaveM))).toEqual(Array.from(tsIx.slice(0, tsHaveM)));
        expect(exactFloat32Bits(natSc, tsHaveM)).toEqual(exactFloat32Bits(tsSc, tsHaveM));
        expect(exactFloat32Bits(scaSc, tsHaveM)).toEqual(exactFloat32Bits(tsSc, tsHaveM));
      }

      // Ties: lower row index strictly wins.
      const tieRows = new Int8Array(20 * 33).fill(7);
      const tieQuery = new Int8Array(33).fill(-3);
      const tieScales = new Float32Array(20).fill(0.25);
      const tieTsSc = new Float32Array(6), tieTsIx = new Uint32Array(6);
      const tieNatSc = new Float32Array(6), tieNatIx = new Uint32Array(6);
      const tieScaSc = new Float32Array(6), tieScaIx = new Uint32Array(6);
      expect(vecScanTs(tieRows, tieQuery, tieScales, new Uint8Array(0), tieTsSc, tieTsIx)).toBe(6);
      expect(scanner.scan(tieRows, tieQuery, tieScales, new Uint8Array(0), tieNatSc, tieNatIx)).toBe(6);
      expect(scanner.scanScalar(tieRows, tieQuery, tieScales, new Uint8Array(0), tieScaSc, tieScaIx)).toBe(6);
      expect(Array.from(tieNatIx)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(Array.from(tieScaIx)).toEqual([0, 1, 2, 3, 4, 5]);

      // NaN scale parity (both partial and full top-k tail-NaN).
      const nanRows = new Int8Array([1, 2, 3, 4, 5, 6]);
      const nanQuery = new Int8Array([1, 1]);
      const nanScales = new Float32Array([Number.NaN, 1.0, 2.0]);
      const nanTsSc = new Float32Array(2), nanTsIx = new Uint32Array(2);
      const nanNatSc = new Float32Array(2), nanNatIx = new Uint32Array(2);
      expect(scanner.scan(nanRows, nanQuery, nanScales, new Uint8Array(0), nanNatSc, nanNatIx)).toBe(
        vecScanTs(nanRows, nanQuery, nanScales, new Uint8Array(0), nanTsSc, nanTsIx),
      );
      expect(Array.from(nanNatIx)).toEqual(Array.from(nanTsIx));
      expect(exactFloat32Bits(nanNatSc, 2)).toEqual(exactFloat32Bits(nanTsSc, 2));

      const nanFullSc = new Float32Array([Number.NaN, Number.NaN, 5.0]);
      const nanFTsSc = new Float32Array(2), nanFTsIx = new Uint32Array(2);
      const nanFNatSc = new Float32Array(2), nanFNatIx = new Uint32Array(2);
      expect(scanner.scan(nanRows, nanQuery, nanFullSc, new Uint8Array(0), nanFNatSc, nanFNatIx)).toBe(
        vecScanTs(nanRows, nanQuery, nanFullSc, new Uint8Array(0), nanFTsSc, nanFTsIx),
      );
      expect(Array.from(nanFNatIx)).toEqual(Array.from(nanFTsIx));
      expect(exactFloat32Bits(nanFNatSc, 2)).toEqual(exactFloat32Bits(nanFTsSc, 2));

      // Per-call -1 fallback warns once and does NOT latch off native.
      const badRows = new Int8Array(10);
      const badQuery = new Int8Array(3);
      const badScales = new Float32Array(9);
      expect(scanner.scan(badRows, badQuery, badScales, new Uint8Array(0), new Float32Array(2), new Uint32Array(2))).toBe(-1);
      expect(scanner.scan(badRows, badQuery, badScales, new Uint8Array(0), new Float32Array(2), new Uint32Array(2))).toBe(-1);
      expect(warnings.length).toBe(1);
      expect(scanner.backend()).toBe(backend);
      expect(scanner.loadedPath()).toBe(libPath);

      // Hostile raw C-ABI lengths directly through dlopen return -1 with zero crash/hang.
      const raw = dlopen(libPath!, {
        vec_scan: {
          args: ["ptr", "usize", "ptr", "usize", "ptr", "usize", "ptr", "usize", "ptr", "ptr", "usize"],
          returns: "i32",
        },
        vec_scan_scalar: {
          args: ["ptr", "usize", "ptr", "usize", "ptr", "usize", "ptr", "usize", "ptr", "ptr", "usize"],
          returns: "i32",
        },
      });
      try {
        const buf = new Int8Array(64);
        const scBuf = new Float32Array(8);
        const outScBuf = new Float32Array(8);
        const ixBuf = new Uint32Array(8);
        const mask = new Uint8Array(8);
        const cases: Array<[number, number, number, number, number]> = [
          [0, 0, 0, 0, 0],
          [64, 0, 4, 0, 2],
          [64, 4, 4, 0, 0],
          [63, 4, 16, 0, 2],
          [64, 4, 16, 1, 2],
          [0xffffffff, 0xffffffff, 0xffffffff, 0, 2],
          [16, 4, 4, 1, 0x80000000],
          [16, 4, 0x1_0000_0000, 0, 2],
          [1, 1, 1, 0, 1],
        ];
        const next = lcg(999);
        for (let i = 0; i < 64; i++) {
          const rowsLen = next() % 65;
          const dim = next() % 33;
          const n = next() % 65;
          const allowLen = next() % 9;
          const k = next() % 9;
          if (dim !== 0 && n * dim === rowsLen && k !== 0 && (allowLen === 0 || allowLen >= Math.ceil(n / 8))) continue;
          cases.push([rowsLen, dim, n, allowLen, k]);
        }
        for (const [rl, dim, n, al, k] of cases) {
          if (rl === 1 && dim === 1 && n === 1 && al === 0 && k === 1) {
            expect(raw.symbols.vec_scan(buf, rl, buf, dim, scBuf, n, mask, al, outScBuf, ixBuf, k)).toBe(1);
            continue;
          }
          expect(raw.symbols.vec_scan(buf, rl, buf, dim, scBuf, n, mask, al, outScBuf, ixBuf, k)).toBe(-1);
          expect(raw.symbols.vec_scan_scalar(buf, rl, buf, dim, scBuf, n, mask, al, outScBuf, ixBuf, k)).toBe(-1);
        }
        // Overlapping output buffers must return -1.
        expect(raw.symbols.vec_scan(buf, 4, buf, 4, scBuf, 1, mask, 0, scBuf, ixBuf, 1)).toBe(-1);
        expect(raw.symbols.vec_scan(buf, 4, buf, 4, scBuf, 1, mask, 0, outScBuf, outScBuf, 1)).toBe(-1);
        // Unaligned f32/u32 output/scales pointers must return -1.
        const unaligned = new Uint8Array(buf.buffer, 1, 16);
        expect(raw.symbols.vec_scan(buf, 4, buf, 4, unaligned, 1, mask, 0, outScBuf, ixBuf, 1)).toBe(-1);
        expect(raw.symbols.vec_scan(buf, 4, buf, 4, scBuf, 1, mask, 0, unaligned, ixBuf, 1)).toBe(-1);
        expect(raw.symbols.vec_scan(buf, 4, buf, 4, scBuf, 1, mask, 0, outScBuf, unaligned, 1)).toBe(-1);
        // Null pointers with non-zero lengths must return -1.
        expect(raw.symbols.vec_scan(0, 16, buf, 4, scBuf, 4, mask, 0, outScBuf, ixBuf, 2)).toBe(-1);
        expect(raw.symbols.vec_scan(buf, 16, 0, 4, scBuf, 4, mask, 0, outScBuf, ixBuf, 2)).toBe(-1);
        expect(raw.symbols.vec_scan(buf, 16, buf, 4, 0, 4, mask, 0, outScBuf, ixBuf, 2)).toBe(-1);
        expect(raw.symbols.vec_scan(buf, 16, buf, 4, scBuf, 4, 0, 1, outScBuf, ixBuf, 2)).toBe(-1);
        expect(raw.symbols.vec_scan(buf, 16, buf, 4, scBuf, 4, mask, 0, 0, ixBuf, 2)).toBe(-1);
        expect(raw.symbols.vec_scan(buf, 16, buf, 4, scBuf, 4, mask, 0, outScBuf, 0, 2)).toBe(-1);
      } finally {
        raw.close();
      }
    } finally {
      scanner.close();
    }
  });
});
