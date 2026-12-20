// AG15: safe `0600` owner-only local profile metadata (`<profileDir>/notifications.json`)
// storing the profile's owner user ID (set on initial setup) and the in-app notification switch.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { Id } from "../../../contract/model";

const METADATA_FILE = "notifications.json";
const MAX_METADATA_BYTES = 4096;
const OWNER_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export interface NotificationProfileState {
  /** Owner user atom ID (the person who completed initial setup on this Mac), or null if unrecorded. */
  owner: Id | null;
  /** User-controlled switch in `You › Notifications` ("Notify me on this Mac"). */
  enabled: boolean;
  /** True when the on-disk metadata file or directory is corrupt, symlinked, or has unsafe permissions. */
  unsafe?: boolean;
}

function isSafeOwnedDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.getuid && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function notificationStatePath(profileDir: string): string {
  return join(resolve(profileDir), METADATA_FILE);
}

/**
 * AG15: reads `<profileDir>/notifications.json` without following symlinks.
 * - Missing file -> `{ owner: null, enabled: true }` (no notifications fire while `owner === null`).
 * - Unsafe permissions, symlink, or corrupt JSON -> fail closed (`{ owner: null, enabled: false }`).
 */
export function readNotificationProfileState(profileDir: string): NotificationProfileState {
  const dir = resolve(profileDir);
  if (!isSafeOwnedDir(dir)) return { owner: null, enabled: false, unsafe: true };

  const path = notificationStatePath(dir);
  let lstat;
  try {
    lstat = lstatSync(path);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return { owner: null, enabled: true };
    }
    return { owner: null, enabled: false, unsafe: true };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) return { owner: null, enabled: false, unsafe: true };
  if (process.getuid && lstat.uid !== process.getuid()) return { owner: null, enabled: false, unsafe: true };
  if ((lstat.mode & 0o022) !== 0) return { owner: null, enabled: false, unsafe: true };
  if (lstat.size <= 0 || lstat.size > MAX_METADATA_BYTES) return { owner: null, enabled: false, unsafe: true };

  let fd: number | null = null;
  let text: string;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(path, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) return { owner: null, enabled: false, unsafe: true };
    if (process.getuid && fst.uid !== process.getuid()) return { owner: null, enabled: false, unsafe: true };
    if ((fst.mode & 0o022) !== 0) return { owner: null, enabled: false, unsafe: true };
    if (fst.size <= 0 || fst.size > MAX_METADATA_BYTES) return { owner: null, enabled: false, unsafe: true };

    const buf = Buffer.allocUnsafe(MAX_METADATA_BYTES + 1);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_METADATA_BYTES) return { owner: null, enabled: false, unsafe: true };
    }
    text = buf.subarray(0, total).toString("utf8");
  } catch {
    return { owner: null, enabled: false, unsafe: true };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { owner: null, enabled: false, unsafe: true };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { owner: null, enabled: false, unsafe: true };
  }
  const obj = parsed as Record<string, unknown>;
  const rawOwner = obj.owner;
  let owner: Id | null = null;
  if (rawOwner === null || rawOwner === undefined) {
    owner = null;
  } else if (typeof rawOwner === "string" && OWNER_ID_RE.test(rawOwner)) {
    owner = rawOwner;
  } else {
    return { owner: null, enabled: false, unsafe: true };
  }
  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    return { owner: null, enabled: false, unsafe: true };
  }
  const enabled = obj.enabled === undefined ? true : obj.enabled;
  return { owner, enabled };
}

/**
 * AG15: atomically persists `<profileDir>/notifications.json` (`0600`, `fsync`, never follows symlinks).
 * Returns `true` if written, `false` if the directory or target is unsafe.
 */
export function writeNotificationProfileState(profileDir: string, state: NotificationProfileState): boolean {
  const dir = resolve(profileDir);
  if (!isSafeOwnedDir(dir)) return false;

  const target = notificationStatePath(dir);
  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) return false;
    if (process.getuid && existing.uid !== process.getuid()) return false;
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") return false;
  }

  if (state.owner !== null && !OWNER_ID_RE.test(state.owner)) return false;

  const payload = `${JSON.stringify({ owner: state.owner, enabled: Boolean(state.enabled) }, null, 2)}\n`;
  const tmp = join(dir, `.${METADATA_FILE}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeSync(fd, payload, null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
    return true;
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup error.
    }
    return false;
  }
}
