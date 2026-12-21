// DI5: daily rotated log files in a profile's `logs/` folder (owner-only 0700 dir, 0600 files,
// one file a day `YYYY-MM-DD.log`, seven kept). Never relies on the system journal.

import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Log } from "./serve";

/** DI5: how many daily log files are kept in `logs/`. */
export const LOG_DAYS_KEPT = 7;

const DAILY_LOG_RE = /^\d{4}-\d{2}-\d{2}\.log$/;

export interface LogEntry {
  at: string | null;
  level: "info" | "error";
  message: string;
}

export interface DailyLoggerOptions {
  /** Clock override for deterministic tests. */
  now?: () => Date;
  /** Also echo lines to stdout/stderr (default true). */
  echo?: boolean;
  /** Prefix used when echoing to stdout/stderr (default `"avioos"`). */
  prefix?: string;
}

function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Ensures `dir` exists with 0700 permissions owned by the current user (never following a symlink). */
function ensureLogDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("log directory is not a directory");
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/** Prunes daily `YYYY-MM-DD.log` files in `dir`, keeping strictly the `keep` newest days. */
export function pruneDailyLogs(dir: string, keep = LOG_DAYS_KEPT): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const daily = names.filter(name => DAILY_LOG_RE.test(name)).sort().reverse();
  const removed: string[] = [];
  for (const name of daily.slice(keep)) {
    const full = join(dir, name);
    try {
      const st = lstatSync(full);
      if (st.isFile() && !st.isSymbolicLink()) {
        rmSync(full, { force: true });
        removed.push(name);
      }
    } catch {
      // Ignore already-removed files.
    }
  }
  return removed;
}

function singleLine(text: string): string {
  // Replace ASCII/Unicode line separators with spaces and strip C0/C1 control characters (including ANSI ESC).
  return text.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/**
 * DI5: creates a `Log` that writes one file per UTC day (`YYYY-MM-DD.log`, mode 0600) inside
 * `dir` (mode 0700), keeping at most 7 daily files.
 */
export function dailyLogger(dir: string, options: DailyLoggerOptions = {}): Log {
  const now = options.now ?? (() => new Date());
  const echo = options.echo ?? true;
  const prefix = options.prefix ?? "avioos";
  ensureLogDir(dir);
  let lastDay = "";

  const write = (level: "info" | "error", text: string): void => {
    const at = now();
    const day = dayOf(at);
    const file = join(dir, `${day}.log`);
    const line = `${at.toISOString()} ${level} ${singleLine(text)}\n`;
    try {
      ensureLogDir(dir);
      const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
      const fd = openSync(file, flags, 0o600);
      try {
        const st = fstatSync(fd);
        if (st.isFile() && (st.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
        writeSync(fd, line, null, "utf8");
      } finally {
        closeSync(fd);
      }
      if (day !== lastDay) {
        lastDay = day;
        pruneDailyLogs(dir, LOG_DAYS_KEPT);
      }
    } catch {
      // Never crash the server because a log file could not be appended.
    }
  };

  return {
    info(line: string): void {
      const clean = singleLine(line);
      // Never persist interactive setup codes into the 7-day rotated log file.
      if (!line.startsWith("the setup code: ")) write("info", clean);
      if (echo) {
        try {
          console.log(`${prefix}: ${clean}`);
        } catch {
          // Never crash the server on a closed stdout pipe (e.g. EPIPE).
        }
      }
    },
    error(line: string, error?: unknown): void {
      const detail = error instanceof Error ? ` ${JSON.stringify(error.stack ?? error.message)}` : "";
      const full = singleLine(`${line}${detail}`);
      write("error", full);
      if (echo) {
        try {
          console.error(`${prefix}: ${full}`);
        } catch {
          // Never crash the server on a closed stderr pipe (e.g. EPIPE).
        }
      }
    },
  };
}

/** Parses one line of a daily log file into a structured entry for `avioos logs --json`. */
export function parseLogLine(raw: string): LogEntry {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (info|error) (.*)$/.exec(raw);
  if (match === null) return { at: null, level: "info", message: raw };
  return { at: match[1]!, level: match[2] as "info" | "error", message: match[3]! };
}

/** DI5, DI1: reads daily log files in chronological order, returning up to the last `limit` entries. */
export function readDailyLogs(dir: string, limit = 200): LogEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files = names.filter(name => DAILY_LOG_RE.test(name)).sort().reverse();
  const collected: LogEntry[] = [];
  for (const name of files) {
    const full = join(dir, name);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const lines = readFileSync(full, "utf8").split("\n").filter(l => l !== "");
      for (let i = lines.length - 1; i >= 0; i--) {
        collected.push(parseLogLine(lines[i]!));
        if (limit > 0 && collected.length >= limit) break;
      }
      if (limit > 0 && collected.length >= limit) break;
    } catch {
      continue;
    }
  }
  return collected.reverse();
}
