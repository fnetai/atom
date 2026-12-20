#!/usr/bin/env bun
// DI14: measures idle processor time and child process count of an idle `avioos serve` binary.
// Contract bound: from 30 seconds after start, over 60 seconds, uses < 0.1 s CPU time and 0 child processes.
// Usage: bun scripts/check-idle.ts [--bin ./avioos] [--warmup 30] [--window 60] [--max-cpu 0.1]

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parseMacPsTime(raw: string): number {
  // Formats: "M:SS.cc" or "H:MM:SS" or "MM:SS"
  const trimmed = raw.trim();
  const parts = trimmed.split(":").map(Number);
  if (parts.some(n => Number.isNaN(n))) return Number.NaN;
  if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  return Number.NaN;
}

function readCpuSeconds(pid: number): number {
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    const state = fields[0];
    if (state === "Z" || state === "X") return Number.NaN;
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    const clkTck = Number(Bun.spawnSync(["getconf", "CLK_TCK"]).stdout.toString().trim() || "100");
    return (utime + stime) / clkTck;
  }
  const res = Bun.spawnSync(["ps", "-o", "state=,time=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) return Number.NaN;
  const line = res.stdout.toString().trim();
  if (line === "") return Number.NaN;
  const [state, time] = line.split(/\s+/);
  if (!time || state?.startsWith("Z")) return Number.NaN;
  return parseMacPsTime(time);
}

function countChildProcesses(pid: number): number {
  if (process.platform === "linux") {
    let count = 0;
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        const closeParen = stat.lastIndexOf(")");
        const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
        if (Number(fields[1]) === pid) count++;
      } catch {
        // Process exited between readdir and readFile.
      }
    }
    return count;
  }
  const res = Bun.spawnSync(["ps", "-axo", "ppid="], { stdout: "pipe", stderr: "pipe", maxBuffer: 32 * 1024 * 1024 });
  if (res.exitCode !== 0) {
    throw new Error(`failed to inspect child processes via ps (exit ${res.exitCode})`);
  }
  return res.stdout
    .toString()
    .split("\n")
    .filter(line => Number(line.trim()) === pid).length;
}

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1]! : fallback;
};

const bin = flag("--bin", "./avioos");
const warmupSec = Number(flag("--warmup", "30"));
const windowSec = Number(flag("--window", "60"));
const maxCpuSec = Number(flag("--max-cpu", "0.1"));

const dir = mkdtempSync(join(tmpdir(), "avioos-idle-"));
const proc = Bun.spawn([bin, "serve"], {
  env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    AVIOOS_STORE: join(dir, "atom.db"),
    AVIOOS_PORT: "0",
    AVIOOS_UPDATES: "no",
  },
  stdout: "pipe",
  stderr: "pipe",
});

function assertAlive(phase: string): void {
  if (proc.exitCode !== null) {
    throw new Error(`DI14 FAILED: avioos serve exited prematurely during ${phase} (exit ${proc.exitCode})`);
  }
}

async function waitForHealth(): Promise<void> {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let listenUrl: string | null = null;
  const deadline = Date.now() + 10_000;
  let pending: ReturnType<typeof reader.read> | null = null;
  try {
    while (Date.now() < deadline && listenUrl === null) {
      assertAlive("startup");
      if (pending === null) pending = reader.read();
      const chunk = await Promise.race([
        pending,
        Bun.sleep(200).then(() => null),
      ]);
      if (chunk === null) continue;
      pending = null;
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      const m = buf.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+/);
      if (m) listenUrl = m[0];
    }
  } finally {
    if (pending !== null) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (listenUrl === null) {
    assertAlive("startup");
    throw new Error(`DI14 FAILED: avioos serve did not print listen URL within 10s`);
  }
  const res = await fetch(`${listenUrl}/health`);
  if (res.status !== 200) {
    throw new Error(`DI14 FAILED: /health answered ${res.status}`);
  }
}

try {
  await waitForHealth();
  await Bun.sleep(warmupSec * 1000);
  assertAlive("warmup");
  const cpuStart = readCpuSeconds(proc.pid);
  const childrenStart = countChildProcesses(proc.pid);
  await Bun.sleep(windowSec * 1000);
  assertAlive("measurement window");
  const cpuEnd = readCpuSeconds(proc.pid);
  const childrenEnd = countChildProcesses(proc.pid);
  const deltaCpu = Math.max(0, cpuEnd - cpuStart);

  console.log(
    JSON.stringify({
      platform: process.platform,
      warmupSec,
      windowSec,
      cpuSeconds: Math.round(deltaCpu * 1000) / 1000,
      maxCpuSec,
      childrenStart,
      childrenEnd,
    }),
  );

  if (childrenStart > 0 || childrenEnd > 0) {
    console.error(`DI14 FAILED: idle avioos spawned child processes (${childrenStart} -> ${childrenEnd})`);
    process.exit(1);
  }
  if (Number.isNaN(cpuStart) || Number.isNaN(cpuEnd) || Number.isNaN(deltaCpu) || deltaCpu >= maxCpuSec) {
    console.error(`DI14 FAILED: idle CPU time ${deltaCpu.toFixed(3)}s >= bound ${maxCpuSec}s over ${windowSec}s`);
    process.exit(1);
  }
} finally {
  proc.kill("SIGTERM");
  await proc.exited;
  rmSync(dir, { recursive: true, force: true });
}
