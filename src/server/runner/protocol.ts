// CL11, CL12, CL15: wire protocol, mutual challenge-response authentication, Atom-server-only
// `legToken` signing, and binary SHA-256-verified bundle framing for Atom <-> `avioos runner`.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AtomError, type Id } from "../../../contract/model";
import type { ProcessFirstAsker } from "../../process/records";
import type { Call, PoolEndedProcessSnapshot, PoolLifecycleEvent, PoolSnapshot } from "../flows/pool";

export const RUNNER_PROTOCOL_VERSION = "1";
/** CL12, F3: single-file flow bundle size ceiling (16 MiB). */
export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
/** CL12: control and outcome JSON frame size ceiling (2 MiB). */
export const MAX_CONTROL_BYTES = 2 * 1024 * 1024;
/** CL15: WebSocket ping heartbeat interval (<= 20 s). */
export const RUNNER_HEARTBEAT_MS = 20_000;
/** CL12: bounded timestamp window for mutual challenge-response upgrade auth (60 s). */
export const AUTH_WINDOW_MS = 60_000;
/** Binary bundle frame header: 1-byte version magic + 32-byte raw SHA-256 digest. */
export const BUNDLE_FRAME_MAGIC = 0x01;
export const BUNDLE_HEADER_BYTES = 1 + 32;

export const RUNNER_SECRET_HEX_RE = /^[0-9a-f]{64}$/i;
export const FILE_HASH_RE = /^[0-9a-f]{64}$/;
export const NONCE_HEX_RE = /^[0-9a-f]{64}$/;
export const RUNNER_ID_RE = /^[A-Za-z0-9._-]{1,56}$/;

const RUNNER_URL_SCHEME_RE = /^(?:https?|wss?):\/\//i;

export function parseRunnerSecretHex(raw: string, label: string): Buffer {
  const trimmed = raw.trim();
  if (!RUNNER_SECRET_HEX_RE.test(trimmed)) {
    throw new AtomError("settings.invalid", `${label} must be 64 hex characters (32 bytes)`);
  }
  return Buffer.from(trimmed, "hex");
}

/**
 * CL11, CL16: validates `AVIOOS_FLOW_RUNNER` (`http://`, `https://`, `ws://`, or `wss://`),
 * refusing embedded credentials, `@` in authority, `\`, query, fragment, and control chars.
 * Normalizes the WebSocket endpoint URL (`ws://` or `wss://`, appending `/runner` when path is empty/root).
 */
export function parseFlowRunnerUrl(raw: string): string {
  if (
    typeof raw !== "string" ||
    !RUNNER_URL_SCHEME_RE.test(raw) ||
    /[\r\n\u0000\\]/.test(raw) ||
    raw.includes("?") ||
    raw.includes("#")
  ) {
    throw new AtomError("settings.invalid", "flow_runner (AVIOOS_FLOW_RUNNER) must be a clean http(s):// or ws(s):// URL");
  }
  const afterScheme = raw.slice(raw.indexOf("://") + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  const authority = authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
  if (authority.includes("@")) {
    throw new AtomError("settings.invalid", "flow_runner (AVIOOS_FLOW_RUNNER) must not contain embedded credentials");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AtomError("settings.invalid", "flow_runner (AVIOOS_FLOW_RUNNER) is not a valid URL");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.hostname === "") {
    throw new AtomError("settings.invalid", "flow_runner (AVIOOS_FLOW_RUNNER) must not contain credentials, query, or fragment");
  }
  const wsProto = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const path = cleanPath === "" ? "/runner" : cleanPath;
  return `${wsProto}//${url.host}${path}`;
}

function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** CL12: client proof sent on WebSocket upgrade headers before any frame is read. */
export function signClientAuth(secret: Uint8Array, ts: number, clientNonce: string): string {
  return createHmac("sha256", secret)
    .update(`atom:runner:client:v1\0${ts}\0${clientNonce}`)
    .digest("hex");
}

export function verifyClientAuth(
  secret: Uint8Array,
  ts: number,
  clientNonce: string,
  proof: string,
  nowMs: number,
  windowMs = AUTH_WINDOW_MS,
): boolean {
  if (!Number.isSafeInteger(ts) || Math.abs(nowMs - ts) > windowMs) return false;
  if (!NONCE_HEX_RE.test(clientNonce) || !NONCE_HEX_RE.test(proof)) return false;
  const expected = signClientAuth(secret, ts, clientNonce);
  return sameHex(expected, proof);
}

/** CL12: server proof sent in `{ kind: "hello" }` proving the runner holds `AVIOOS_RUNNER_SECRET` (mutual auth). */
export function signServerAuth(
  secret: Uint8Array,
  ts: number,
  clientNonce: string,
  serverNonce: string,
  runnerId: string,
): string {
  return createHmac("sha256", secret)
    .update(`atom:runner:server:v1\0${ts}\0${clientNonce}\0${serverNonce}\0${runnerId}`)
    .digest("hex");
}

export function verifyServerAuth(
  secret: Uint8Array,
  ts: number,
  clientNonce: string,
  serverNonce: string,
  runnerId: string,
  proof: string,
): boolean {
  if (!NONCE_HEX_RE.test(clientNonce) || !NONCE_HEX_RE.test(serverNonce) || !NONCE_HEX_RE.test(proof)) return false;
  if (!RUNNER_ID_RE.test(runnerId)) return false;
  const expected = signServerAuth(secret, ts, clientNonce, serverNonce, runnerId);
  return sameHex(expected, proof);
}

export interface LegBinding {
  runId: string;
  leg: number;
  entry: Id;
  version: string;
}

/** CL12: derives an Atom-server-only key from `AVIOOS_KEY` (or per-pod CSPRNG key) — NEVER `AVIOOS_RUNNER_SECRET`. */
export function deriveLegTokenKey(atomKey: Uint8Array): Buffer {
  return createHmac("sha256", atomKey).update("atom:runner:leg-token\n").digest();
}

const LEG_ID_RE = /^[0-9a-f]{32}$/;
const LEG_TOKEN_RE = /^v1\.([0-9a-f]{32})\.([0-9a-f]{64})$/;

/** CL12: mints an opaque per-leg `legToken` bound strictly to `(legId, runId, leg, entry, version)`. */
export function mintLegToken(legTokenKey: Uint8Array, binding: LegBinding): { legId: string; legToken: string } {
  const legId = randomBytes(16).toString("hex");
  const sig = createHmac("sha256", legTokenKey)
    .update(`v1.${legId}\0${binding.runId}\0${binding.leg}\0${binding.entry}\0${binding.version}`)
    .digest("hex");
  return { legId, legToken: `v1.${legId}.${sig}` };
}

export function parseLegTokenId(legToken: unknown): string | null {
  if (typeof legToken !== "string") return null;
  const m = LEG_TOKEN_RE.exec(legToken);
  return m === null ? null : m[1]!;
}

/** CL12: constant-time verification of a `legToken` against the Atom-server-only key and exact leg binding. */
export function verifyLegToken(legTokenKey: Uint8Array, legToken: string, binding: LegBinding): boolean {
  const m = LEG_TOKEN_RE.exec(legToken);
  if (m === null) return false;
  const legId = m[1]!;
  const sig = m[2]!;
  if (!LEG_ID_RE.test(legId)) return false;
  const expected = createHmac("sha256", legTokenKey)
    .update(`v1.${legId}\0${binding.runId}\0${binding.leg}\0${binding.entry}\0${binding.version}`)
    .digest("hex");
  return sameHex(expected, sig);
}

/** Computes SHA-256 hex digest of raw flow bundle bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** CL12: encodes a binary bundle push frame (`[0x01, 32-byte raw SHA-256, ...flowBytes]`). */
export function encodeBundleFrame(fileHash: string, bytes: Uint8Array): Uint8Array {
  if (!FILE_HASH_RE.test(fileHash)) throw new Error("invalid fileHash");
  if (bytes.byteLength > MAX_BUNDLE_BYTES) throw new Error("bundle exceeds MAX_BUNDLE_BYTES");
  const frame = new Uint8Array(BUNDLE_HEADER_BYTES + bytes.byteLength);
  frame[0] = BUNDLE_FRAME_MAGIC;
  Buffer.from(fileHash, "hex").copy(frame, 1);
  frame.set(bytes, BUNDLE_HEADER_BYTES);
  return frame;
}

/** CL12: decodes and verifies `SHA-256(bytes) === fileHash` on an incoming binary bundle frame. */
export function decodeBundleFrame(raw: Uint8Array): { fileHash: string; bytes: Uint8Array } | null {
  if (raw.byteLength < BUNDLE_HEADER_BYTES || raw.byteLength > BUNDLE_HEADER_BYTES + MAX_BUNDLE_BYTES) {
    return null;
  }
  if (raw[0] !== BUNDLE_FRAME_MAGIC) return null;
  const fileHash = Buffer.from(raw.subarray(1, BUNDLE_HEADER_BYTES)).toString("hex");
  const bytes = raw.subarray(BUNDLE_HEADER_BYTES);
  const actual = sha256Hex(bytes);
  if (!sameHex(actual, fileHash)) return null;
  return { fileHash, bytes };
}

/** Control messages sent from Atom server -> `avioos runner`. */
export type AtomToRunnerMessage =
  | { kind: "ack" }
  | {
      kind: "run";
      reqId: string;
      key: string;
      digest: string;
      fileHash: string;
      file: string;
      isolated: boolean;
      entry: Id;
      version: string;
      byChange: boolean;
      first?: ProcessFirstAsker;
      call: Call;
      legToken: string;
    }
  | { kind: "stop"; reqId: string; force?: boolean }
  | { kind: "evict"; keys: string[] }
  | { kind: "end_process"; id: string }
  | { kind: "secret_reply"; callbackId: string; value?: string; failed?: boolean };

export interface RunnerProcessMeta {
  key: string;
  digest: string;
  file: string;
  isolated: boolean;
  sources: Array<{ entry: Id; version: string }>;
}

/** Control messages sent from `avioos runner` -> Atom server. */
export type RunnerToAtomMessage =
  | {
      kind: "hello";
      runnerId: string;
      serverNonce: string;
      serverProof: string;
      limits: PoolSnapshot["limits"];
    }
  | { kind: "need_bundle"; reqId: string; fileHash: string }
  | { kind: "bundle_ok"; fileHash: string }
  | { kind: "bundle_err"; fileHash: string; reason: string }
  | { kind: "secret"; callbackId: string; reqId: string; legToken: string; name: string }
  | { kind: "result"; reqId: string; outcome: Record<string, unknown> }
  | {
      kind: "snapshot";
      /** Omitted on metadata-only refreshes (active counts, descendants, memory) so AC6 watch nudges stay lifecycle-only. */
      event?: PoolLifecycleEvent;
      snapshot: PoolSnapshot;
      processMeta?: RunnerProcessMeta[];
      /** PT7, CL12: separate bounded ended summaries (`<= 100`/frame), validated independently of CL10's 64 KiB live snapshot cap; carried on lifecycle frames and after `ack` only (omitted on metadata-only frames). */
      ended?: PoolEndedProcessSnapshot[];
    };
