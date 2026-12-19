// CL9: sealed multi-replica ephemeral state over PostgreSQL's non-atom `ephemeral` table.
// Uses AES-256-GCM with fresh 96-bit CSPRNG IVs, a domain-separated key derived from `AVIOOS_KEY`,
// and AAD binding `(kind, key_digest, expires_at)` plus an inner `expires_at` check so database-only
// tampering cannot swap rows or extend expiry. Zero background timers at idle (`DI14`).

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { EphemeralBackend, EphemeralRow } from "../kernel/operational";

const EPHEMERAL_KEY_LABEL = "atom ephemeral\n";
const AAD_PREFIX = "atom:ephemeral:v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SWEEP_INTERVAL_MS = 60_000;

export type EphemeralKind =
  | "passkey_challenge"
  | "step"
  | "oidc_flow"
  | "proof"
  | "setup"
  | "recovery_session"
  | "approval"
  | "mcp_session";

function deriveEphemeralKey(key: Uint8Array): Buffer {
  return createHmac("sha256", key).update(EPHEMERAL_KEY_LABEL).digest();
}

function aadOf(kind: string, keyDigest: string, expiresAt: number): Buffer {
  return Buffer.from(`${AAD_PREFIX}\0${kind}\0${keyDigest}\0${expiresAt}`, "utf8");
}

/** CL9: seals `{ expires_at, data }` under AES-256-GCM with fresh 96-bit IV and `(kind, keyDigest, expiresAt)` AAD. */
export function sealEphemeral(key: Uint8Array, kind: string, keyDigest: string, expiresAt: number, data: unknown): Uint8Array {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", deriveEphemeralKey(key), iv);
  cipher.setAAD(aadOf(kind, keyDigest, expiresAt));
  const plain = Buffer.from(JSON.stringify({ expires_at: expiresAt, data }), "utf8");
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, encrypted, cipher.getAuthTag()]);
}

/** CL9: unseals and verifies AAD + inner `expires_at === row.expiresAt > nowMs`; returns `null` on tamper, mismatch, or expiry. */
export function unsealEphemeral<T>(
  key: Uint8Array,
  kind: string,
  keyDigest: string,
  row: EphemeralRow,
  nowMs: number,
): { data: T; expiresAt: number } | null {
  if (!Number.isSafeInteger(row.expiresAt) || row.expiresAt <= nowMs) return null;
  const raw = row.payload;
  if (raw.byteLength < IV_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", deriveEphemeralKey(key), raw.subarray(0, IV_BYTES));
    decipher.setAAD(aadOf(kind, keyDigest, row.expiresAt));
    decipher.setAuthTag(raw.subarray(raw.byteLength - TAG_BYTES));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES, raw.byteLength - TAG_BYTES)),
      decipher.final(),
    ]);
    const parsed = JSON.parse(plain.toString("utf8")) as { expires_at?: unknown; data?: unknown };
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.expires_at !== "number" ||
      parsed.expires_at !== row.expiresAt ||
      parsed.expires_at <= nowMs
    ) {
      return null;
    }
    return { data: parsed.data as T, expiresAt: row.expiresAt };
  } catch {
    return null;
  }
}

export interface EphemeralStore {
  put<T>(kind: EphemeralKind, keyDigest: string, data: T, expiresAt: number, cap: number, nowMs?: number): Promise<void>;
  putIfAbsent<T>(kind: EphemeralKind, keyDigest: string, data: T, expiresAt: number, nowMs?: number): Promise<{ inserted: boolean; data: T; expiresAt: number } | null>;
  consume<T>(kind: EphemeralKind, keyDigest: string, nowMs?: number): Promise<{ data: T; expiresAt: number } | null>;
  get<T>(kind: EphemeralKind, keyDigest: string, nowMs?: number): Promise<{ data: T; expiresAt: number } | null>;
  update<T>(kind: EphemeralKind, keyDigest: string, data: T, expiresAt: number, nowMs?: number): Promise<boolean>;
  mutate<T, R>(
    kind: EphemeralKind,
    keyDigest: string,
    nowMs: number,
    work: (
      current: { data: T; expiresAt: number } | null,
    ) =>
      | { action: "keep"; result: R }
      | { action: "delete"; result: R }
      | { action: "set"; data: T; expiresAt: number; result: R },
  ): Promise<R>;
  delete(kind: EphemeralKind, keyDigest: string): Promise<void>;
  deleteAll(): Promise<void>;
  countActive(kind: EphemeralKind, nowMs?: number): Promise<number>;
  sweepExpired(nowMs?: number): Promise<number>;
}

/** Creates a typed sealed ephemeral store around a PostgreSQL `EphemeralBackend`. */
export function openEphemeralStore(backend: EphemeralBackend, key: Uint8Array, clock: () => number = () => Date.now()): EphemeralStore {
  const derivedKey = deriveEphemeralKey(key);
  let lastSweepAt = 0;

  const seal = (kind: string, keyDigest: string, expiresAt: number, data: unknown): Uint8Array => {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", derivedKey, iv);
    cipher.setAAD(aadOf(kind, keyDigest, expiresAt));
    const plain = Buffer.from(JSON.stringify({ expires_at: expiresAt, data }), "utf8");
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, encrypted, cipher.getAuthTag()]);
  };

  const unseal = <T>(kind: string, keyDigest: string, row: EphemeralRow, nowMs: number): { data: T; expiresAt: number } | null => {
    if (!Number.isSafeInteger(row.expiresAt) || row.expiresAt <= nowMs) return null;
    const raw = row.payload;
    if (raw.byteLength < IV_BYTES + TAG_BYTES) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", derivedKey, raw.subarray(0, IV_BYTES));
      decipher.setAAD(aadOf(kind, keyDigest, row.expiresAt));
      decipher.setAuthTag(raw.subarray(raw.byteLength - TAG_BYTES));
      const plain = Buffer.concat([
        decipher.update(raw.subarray(IV_BYTES, raw.byteLength - TAG_BYTES)),
        decipher.final(),
      ]);
      const parsed = JSON.parse(plain.toString("utf8")) as { expires_at?: unknown; data?: unknown };
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof parsed.expires_at !== "number" ||
        parsed.expires_at !== row.expiresAt ||
        parsed.expires_at <= nowMs
      ) {
        return null;
      }
      return { data: parsed.data as T, expiresAt: row.expiresAt };
    } catch {
      return null;
    }
  };

  const maybeSweep = (nowMs: number): void => {
    if (nowMs - lastSweepAt < SWEEP_INTERVAL_MS) return;
    lastSweepAt = nowMs;
    void backend.sweepExpired(nowMs).catch(() => {});
  };

  return {
    async put<T>(kind: EphemeralKind, keyDigest: string, data: T, expiresAt: number, cap: number, nowMs = clock()): Promise<void> {
      const payload = seal(kind, keyDigest, expiresAt, data);
      await backend.put(kind, keyDigest, payload, expiresAt, cap, nowMs);
      maybeSweep(nowMs);
    },

    async putIfAbsent<T>(kind: EphemeralKind, keyDigest: string, data: T, expiresAt: number, nowMs = clock()): Promise<{ inserted: boolean; data: T; expiresAt: number } | null> {
      const payload = seal(kind, keyDigest, expiresAt, data);
      const res = await backend.putIfAbsent(kind, keyDigest, payload, expiresAt, nowMs);
      maybeSweep(nowMs);
      const opened = unseal<T>(kind, keyDigest, res.row, nowMs);
      if (opened === null) return null;
      return { inserted: res.inserted, data: opened.data, expiresAt: opened.expiresAt };
    },

    async consume<T>(kind: EphemeralKind, keyDigest: string, nowMs = clock()): Promise<{ data: T; expiresAt: number } | null> {
      const row = await backend.consume(kind, keyDigest, nowMs);
      if (row === null) return null;
      return unseal<T>(kind, keyDigest, row, nowMs);
    },

    async get<T>(kind: EphemeralKind, keyDigest: string, nowMs = clock()): Promise<{ data: T; expiresAt: number } | null> {
      const row = await backend.get(kind, keyDigest, nowMs);
      if (row === null) return null;
      return unseal<T>(kind, keyDigest, row, nowMs);
    },

    async update<T>(kind: EphemeralKind, keyDigest: string, data: T, expiresAt: number, nowMs = clock()): Promise<boolean> {
      const payload = seal(kind, keyDigest, expiresAt, data);
      return backend.update(kind, keyDigest, payload, expiresAt, nowMs);
    },

    async mutate<T, R>(
      kind: EphemeralKind,
      keyDigest: string,
      nowMs: number,
      work: (
        current: { data: T; expiresAt: number } | null,
      ) =>
        | { action: "keep"; result: R }
        | { action: "delete"; result: R }
        | { action: "set"; data: T; expiresAt: number; result: R },
    ): Promise<R> {
      return backend.mutate<R>(kind, keyDigest, nowMs, row => {
        const opened = row === null ? null : unseal<T>(kind, keyDigest, row, nowMs);
        const decision = work(opened);
        if (decision.action === "keep") return { action: "keep", result: decision.result };
        if (decision.action === "delete") return { action: "delete", result: decision.result };
        const payload = seal(kind, keyDigest, decision.expiresAt, decision.data);
        return { action: "set", payload, expiresAt: decision.expiresAt, result: decision.result };
      });
    },

    async delete(kind: EphemeralKind, keyDigest: string): Promise<void> {
      await backend.delete(kind, keyDigest);
    },

    async deleteAll(): Promise<void> {
      await backend.deleteAll();
    },

    async countActive(kind: EphemeralKind, nowMs = clock()): Promise<number> {
      return backend.countActive(kind, nowMs);
    },

    async sweepExpired(nowMs = clock()): Promise<number> {
      lastSweepAt = nowMs;
      return backend.sweepExpired(nowMs);
    },
  };
}
