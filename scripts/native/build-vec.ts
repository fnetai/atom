#!/usr/bin/env bun
// Builds the zero-crate #![no_std] Rust vector-scan library for the host or a requested target.
// Uses only the pinned toolchain in `rust-toolchain.toml` (never runs `rustup target add`).

import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MIN_MACOS_VERSION } from "../../src/server/system";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SOURCE = join(REPO_ROOT, "native", "vec", "scan.rs");
const DIST_ROOT = join(REPO_ROOT, "native", "vec", "dist");

export type VecTarget = "darwin-arm64" | "linux-x64" | "linux-arm64";

interface TargetSpec {
  triple: string;
  outFile: string;
  os: "darwin" | "linux";
}

const TARGETS: Record<VecTarget, TargetSpec> = {
  "darwin-arm64": {
    triple: "aarch64-apple-darwin",
    outFile: "libavioos_vec.dylib",
    os: "darwin",
  },
  "linux-x64": {
    triple: "x86_64-unknown-linux-gnu",
    outFile: "libavioos_vec.so",
    os: "linux",
  },
  "linux-arm64": {
    triple: "aarch64-unknown-linux-gnu",
    outFile: "libavioos_vec.so",
    os: "linux",
  },
};

function hostTarget(): VecTarget {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  if (process.platform === "linux" && process.arch === "arm64") return "linux-arm64";
  throw new Error(`Unsupported host platform for native vec build: ${process.platform}-${process.arch}`);
}

function parseTargetArg(argv: readonly string[]): VecTarget {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--target") {
      const val = argv[i + 1];
      if (val && val in TARGETS) return val as VecTarget;
      throw new Error(`Invalid --target value: ${val ?? "(missing)"}. Expected one of: ${Object.keys(TARGETS).join(", ")}`);
    }
    if (a.startsWith("--target=")) {
      const val = a.slice("--target=".length);
      if (val in TARGETS) return val as VecTarget;
      throw new Error(`Invalid --target value: ${val}. Expected one of: ${Object.keys(TARGETS).join(", ")}`);
    }
  }
  return hostTarget();
}

function runCapture(cmd: string[], opts: { env?: Record<string, string | undefined> } = {}): string {
  const res = Bun.spawnSync(cmd, {
    cwd: REPO_ROOT,
    env: opts.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    const err = res.stderr.toString().trim() || res.stdout.toString().trim() || `exit ${res.exitCode}`;
    throw new Error(`${cmd.join(" ")} failed: ${err}`);
  }
  return res.stdout.toString();
}

function verifyNoForbiddenSymbols(unstrippedPath: string, strippedPath: string, spec: TargetSpec): void {
  const isNativeHost =
    (spec.os === "darwin" && process.platform === "darwin") ||
    (spec.os === "linux" && process.platform === "linux");
  if (!isNativeHost) {
    // Cross-built ELF on macOS: inspect raw bytes for forbidden dynamic-link/panic strings.
    // Full ELF symbol verification runs on Linux CI/Docker.
    const checkStr = runCapture(["strings", unstrippedPath]);
    for (const forbidden of ["panicking", "rust_begin_unwind", "libc.so", "memcpy", "memmove", "memset"]) {
      if (checkStr.includes(forbidden)) {
        throw new Error(`Forbidden string ${JSON.stringify(forbidden)} found in ${unstrippedPath}`);
      }
    }
    return;
  }
  const undef = runCapture(["nm", ...(spec.os === "darwin" ? ["-u"] : ["-D", "--undefined-only"]), strippedPath]).trim();
  if (undef !== "") {
    throw new Error(`Expected zero undefined symbols in ${strippedPath}, got:\n${undef}`);
  }
  // Check the UNSTRIPPED artifact so internal panic/unwind symbols cannot hide behind `-C strip=symbols`.
  const allSyms = runCapture(["nm", unstrippedPath]);
  for (const forbidden of ["panicking", "rust_begin_unwind", "libc", "memcpy", "memmove", "memset"]) {
    if (allSyms.includes(forbidden)) {
      throw new Error(`Forbidden symbol matching ${JSON.stringify(forbidden)} found in ${unstrippedPath}`);
    }
  }
  if (spec.os === "linux") {
    const dynSyms = runCapture(["nm", "-D", strippedPath]);
    for (const forbidden of ["panicking", "rust_begin_unwind", "libc", "memcpy", "memmove", "memset"]) {
      if (dynSyms.includes(forbidden)) {
        throw new Error(`Forbidden dynamic symbol matching ${JSON.stringify(forbidden)} found in ${strippedPath}`);
      }
    }
    const readelfCheck = Bun.spawnSync(["readelf", "-d", strippedPath], { stdout: "pipe", stderr: "pipe" });
    if (readelfCheck.exitCode === 0) {
      const dynText = readelfCheck.stdout.toString();
      if (/NEEDED|TEXTREL|EXECSTACK/.test(dynText)) {
        throw new Error(`Unexpected ELF dynamic entries in ${strippedPath}:\n${dynText}`);
      }
    }
  }
}

function findRustLld(env: Record<string, string | undefined>): string | null {
  const sysroot = runCapture(["rustc", "--print", "sysroot"], { env }).trim();
  const vv = runCapture(["rustc", "-vV"], { env });
  const host = /^host:\s*(\S+)/m.exec(vv)?.[1];
  if (!host) return null;
  const candidate = join(sysroot, "lib", "rustlib", host, "bin", "rust-lld");
  return existsSync(candidate) ? candidate : null;
}

function buildTarget(target: VecTarget): void {
  if (!existsSync(SOURCE)) throw new Error(`Missing source file: ${SOURCE}`);
  const spec = TARGETS[target];
  const outPath = join(DIST_ROOT, target, spec.outFile);
  mkdirSync(dirname(outPath), { recursive: true });

  const env: Record<string, string | undefined> = { ...process.env };
  const baseArgs = [
    "rustc",
    SOURCE,
    "--crate-name",
    "avioos_vec",
    "--crate-type=cdylib",
    "--edition=2021",
    "--target",
    spec.triple,
    "-C",
    "opt-level=3",
    "-C",
    "lto=fat",
    "-C",
    "codegen-units=1",
    "-C",
    "panic=abort",
    "-D",
    "warnings",
  ];

  if (spec.os === "darwin") {
    env.MACOSX_DEPLOYMENT_TARGET = MIN_MACOS_VERSION;
    baseArgs.push("-C", "link-arg=-lSystem", "-C", "link-arg=-Wl,-install_name,@rpath/libavioos_vec.dylib");
  } else {
    const lld = findRustLld(env);
    if (lld !== null) {
      baseArgs.push("-C", `linker=${lld}`);
    }
    baseArgs.push(
      "-C",
      "linker-flavor=ld.lld",
      "-C",
      "link-self-contained=no",
      "-C",
      "default-linker-libraries=no",
      "-C",
      "relocation-model=pic",
      "-C",
      "link-arg=-znoexecstack",
      "-C",
      "link-arg=-zrelro",
      "-C",
      "link-arg=-znow",
    );
  }

  const unstrippedPath = `${outPath}.unstripped`;
  try {
    runCapture([...baseArgs, "-o", unstrippedPath], { env });
    runCapture([...baseArgs, "-C", "strip=symbols", "-o", outPath], { env });
    verifyNoForbiddenSymbols(unstrippedPath, outPath, spec);
  } finally {
    rmSync(unstrippedPath, { force: true });
  }

  const bytes = statSync(outPath).size;
  console.log(`Built ${target}: ${outPath} (${bytes} bytes)`);
}

if (import.meta.main) {
  buildTarget(parseTargetArg(process.argv.slice(2)));
}
