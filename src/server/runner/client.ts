// CL10, CL11, CL12, CL15: Atom-server remote `Flows` client for `avioos runner`.
// Maintains a mutually-authenticated WebSocket channel to `AVIOOS_FLOW_RUNNER`, pushes single-file
// flow bundles on cache miss (SHA-256 verified, <= 16 MiB), mints and enforces Atom-server-only
// `legToken`s for Vault secret callbacks (`VT6`, `VT7`, `VT8`), validates every outcome against
// `F12` (`answerOf`), pushes `{ kind: "evict" }` on `F4`/`VT6` changes, and forwards sanitized
// `AC5` lifecycle snapshots for `CL10` `process_state` reporting under `runner:<runnerId>`.

import { randomBytes } from "node:crypto";
import { AtomError, type Id } from "../../../contract/model";
import { sanitizeProcessSnapshot, sanitizeRunnerEnded } from "../activity/process-state";
import {
  answerOf,
  BY_CHANGE_AT_ONCE,
  IDLE_MS,
  keyOf,
  outcomeTexts,
  RUNS_AT_ONCE,
  type Asked,
  type Call,
  type Flows,
  type Outcome,
  type PoolEndedProcessSnapshot,
  type PoolLifecycleEvent,
  type PoolSnapshot,
  type Taken,
} from "../flows/pool";
import type { Unpacked } from "../gateway/unpacked";
import type { Log } from "../serve";
import type { LegSecretResult, ReadRecordTask } from "../vault/bindings";
import { findLeakedSecret, leakForms, type GivenSecret } from "../vault/leak";
import { DECLARED_NAME, READS_AT_MOST } from "../vault/places";
import {
  deriveLegTokenKey,
  encodeBundleFrame,
  FILE_HASH_RE,
  MAX_BUNDLE_BYTES,
  MAX_CONTROL_BYTES,
  mintLegToken,
  parseLegTokenId,
  RUNNER_ID_RE,
  RUNNER_PROTOCOL_VERSION,
  sha256Hex,
  signClientAuth,
  verifyLegToken,
  verifyServerAuth,
  type AtomToRunnerMessage,
  type LegBinding,
  type RunnerProcessMeta,
  type RunnerToAtomMessage,
} from "./protocol";

const CONNECT_TIMEOUT_MS = 5_000;
const BUNDLE_ACK_TIMEOUT_MS = 15_000;
const MAX_KNOWN_BUNDLES = 512;
const MAX_META_ENTRIES = 256;
const MAX_LOCAL_TRACKED = 256;
const MAX_ALLOWED_BY_CACHE = 512;

const LIFECYCLE_EVENTS = new Set<PoolLifecycleEvent>(["started", "ready", "ending", "exited", "held", "cooldown_ended"]);

export interface RemoteFlowsOptions {
  /** Normalized `ws://` or `wss://` runner endpoint URL. */
  url: string;
  /** Shared 32-byte `AVIOOS_RUNNER_SECRET` (strictly distinct from `AVIOOS_KEY`). */
  secret: Buffer;
  /** Installation key (`AVIOOS_KEY`) used to derive the Atom-server-only `legToken` signing key. */
  atomKey: Buffer;
  most: number;
  seconds: number;
  unpacked: Unpacked;
  still(entry: Id, version: string, digest: string, file: string): boolean | Promise<boolean>;
  now(): number;
  log?: Log;
  hasSecrets?: (entry: Id, version: string) => boolean | Promise<boolean>;
  secretRead?: (entry: Id, version: string, name: string, runId: string, leg: number) => LegSecretResult | null | Promise<LegSecretResult | null>;
  recordRead?: (task: ReadRecordTask) => void | Promise<void>;
  /** PT1, PT7: server-side lookup for `(entry, version)`'s `runs`-mark admin id (runner has no store per CL11). */
  allowedBy?: (entry: Id, version: string) => Id | null | Promise<Id | null>;
  /** Test overrides. */
  connectTimeoutMs?: number;
  bundleAckTimeoutMs?: number;
}

interface ChannelState {
  ws: WebSocket;
  runnerId: string;
  closed: boolean;
  knownBundles: Set<string>;
  pendingBundles: Map<string, { promise: Promise<boolean>; resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }>;
}

interface ActiveRemoteRun {
  readonly reqId: string;
  readonly legId: string;
  readonly legToken: string;
  readonly binding: LegBinding;
  readonly isolated: boolean;
  readonly channel: ChannelState;
  readonly fileHash: string;
  readonly bundleBytes: Uint8Array;
  readonly runMessage: Extract<AtomToRunnerMessage, { kind: "run" }>;
  retriedBundle: boolean;
  settled: boolean;
  reads: number;
  given: GivenSecret[];
  settle: (outcome: Outcome) => void;
  clearTimer: () => void;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Re-validates a runner outcome message strictly against F12 (`answerOf`) plus runner control outcomes. */
function validateRemoteOutcome(raw: unknown): Outcome | null {
  if (!isObj(raw) || typeof raw.kind !== "string" || Object.hasOwn(raw, "id")) return null;
  const keys = Object.keys(raw);
  if (
    keys.length === 1 &&
    (raw.kind === "busy" || raw.kind === "unloadable" || raw.kind === "timeout" || raw.kind === "failed")
  ) {
    return { kind: raw.kind };
  }
  const checked = answerOf({ ...raw, id: 1 });
  return checked === null ? null : checked.outcome;
}

/** Validates runner process metadata used strictly for Atom-driven `F4`/`VT6` `{ kind: "evict" }` checks. */
function sanitizeProcessMeta(raw: unknown): RunnerProcessMeta[] {
  if (!Array.isArray(raw)) return [];
  const out: RunnerProcessMeta[] = [];
  for (const item of raw.slice(0, MAX_META_ENTRIES)) {
    if (!isObj(item)) continue;
    if (
      typeof item.key !== "string" ||
      typeof item.digest !== "string" ||
      typeof item.file !== "string" ||
      typeof item.isolated !== "boolean" ||
      !Array.isArray(item.sources)
    ) {
      continue;
    }
    const sources: Array<{ entry: Id; version: string }> = [];
    for (const src of item.sources.slice(0, 64)) {
      if (isObj(src) && typeof src.entry === "string" && typeof src.version === "string") {
        sources.push({ entry: src.entry, version: src.version });
      }
    }
    out.push({ key: item.key, digest: item.digest, file: item.file, isolated: item.isolated, sources });
  }
  return out;
}

/**
 * CL11, CL12: creates a `Flows` implementation backed by an isolated `avioos runner` over a
 * mutually-authenticated WebSocket channel. Holds zero sockets and zero timers at idle (`DI14`).
 */
export function openRemoteFlows(at: RemoteFlowsOptions): Flows {
  // CL12: Atom-server-only `legToken` key — strictly derived from `AVIOOS_KEY`, NEVER `AVIOOS_RUNNER_SECRET`.
  const legTokenKey = deriveLegTokenKey(at.atomKey);
  const connectTimeoutMs = at.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const bundleAckTimeoutMs = at.bundleAckTimeoutMs ?? BUNDLE_ACK_TIMEOUT_MS;

  const lifecycleListeners = new Set<(event: PoolLifecycleEvent) => void>();
  const activeByReqId = new Map<string, ActiveRemoteRun>();
  const activeByLegId = new Map<string, ActiveRemoteRun>();

  const defaultLimits = (): PoolSnapshot["limits"] => ({
    processes: at.most,
    runsPerProcess: RUNS_AT_ONCE,
    changeRunsPerProcess: BY_CHANGE_AT_ONCE,
    idleSeconds: IDLE_MS / 1000,
    runSeconds: at.seconds,
  });

  let stopped = false;
  let channel: ChannelState | null = null;
  let connecting: Promise<ChannelState> | null = null;
  let cancelConnecting: (() => void) | null = null;
  let remoteLimits: PoolSnapshot["limits"] = defaultLimits();
  let remoteSnapshot: PoolSnapshot = { limits: remoteLimits, processes: [], held: [] };
  let remoteEnded: PoolEndedProcessSnapshot[] = [];
  let remoteProcessMeta: RunnerProcessMeta[] = [];
  /** PT7: bounded server-side authority overlays (never trusted from runner). */
  const allowedByCache = new Map<string, Id>();
  const endingIds = new Set<string>();
  const endedByById = new Map<string, Id>();

  function rememberAllowedBy(entry: Id, version: string, who: Id): void {
    const k = `${entry}\0${version}`;
    allowedByCache.delete(k);
    allowedByCache.set(k, who);
    while (allowedByCache.size > MAX_ALLOWED_BY_CACHE) {
      const oldest = allowedByCache.keys().next().value;
      if (oldest === undefined) break;
      allowedByCache.delete(oldest);
    }
  }

  function rememberEndingId(id: string): void {
    endingIds.delete(id);
    endingIds.add(id);
    while (endingIds.size > MAX_LOCAL_TRACKED) {
      const oldest = endingIds.values().next().value;
      if (oldest === undefined) break;
      endingIds.delete(oldest);
    }
  }

  function rememberEndedBy(id: string, byUserId: Id): void {
    endedByById.delete(id);
    endedByById.set(id, byUserId);
    while (endedByById.size > MAX_LOCAL_TRACKED) {
      const oldest = endedByById.keys().next().value;
      if (oldest === undefined) break;
      endedByById.delete(oldest);
    }
  }

  function emitLifecycle(event: PoolLifecycleEvent): void {
    for (const listener of [...lifecycleListeners]) {
      try {
        listener(event);
      } catch {
        // Listener failures never disturb remote flow pool state.
      }
    }
  }

  function sendJson(ch: ChannelState, msg: AtomToRunnerMessage): boolean {
    if (ch.closed) return false;
    try {
      ch.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  function settleActive(run: ActiveRemoteRun, outcome: Outcome): void {
    if (run.settled) return;
    run.settled = true;
    run.clearTimer();
    run.given.length = 0;
    activeByReqId.delete(run.reqId);
    activeByLegId.delete(run.legId);
    run.settle(outcome);
  }

  function onChannelClosed(ch: ChannelState): void {
    if (ch.closed) return;
    ch.closed = true;
    if (channel === ch) channel = null;

    // Resolve any pending bundle pushes as failed.
    for (const [hash, pending] of [...ch.pendingBundles]) {
      clearTimeout(pending.timer);
      ch.pendingBundles.delete(hash);
      pending.resolve(false);
    }

    // CL12, F11: runner disconnect mid-run settles in-flight runs as `502 flow.failed` and invalidates all legTokens.
    for (const run of [...activeByReqId.values()]) {
      if (run.channel === ch) {
        settleActive(run, { kind: "failed" });
      }
    }

    const hadActivity = remoteSnapshot.processes.length > 0 || remoteSnapshot.held.length > 0;
    remoteSnapshot = { limits: remoteLimits, processes: [], held: [] };
    remoteProcessMeta = [];
    endingIds.clear();
    if (hadActivity) {
      emitLifecycle("exited");
    }
  }

  async function resolveSecretCallback(
    ch: ChannelState,
    msg: Extract<RunnerToAtomMessage, { kind: "secret" }>,
  ): Promise<void> {
    const legId = parseLegTokenId(msg.legToken);
    const run = legId !== null ? activeByLegId.get(legId) : undefined;
    const valid =
      run !== undefined &&
      !run.settled &&
      run.channel === ch &&
      run.reqId === msg.reqId &&
      run.isolated &&
      typeof msg.name === "string" &&
      DECLARED_NAME.test(msg.name) &&
      verifyLegToken(legTokenKey, msg.legToken, run.binding);

    if (!valid || run === undefined) {
      at.log?.error("rejected flow runner secret callback with invalid or expired legToken");
      sendJson(ch, { kind: "secret_reply", callbackId: msg.callbackId, failed: true });
      const byReq = activeByReqId.get(msg.reqId);
      if (byReq !== undefined && byReq.channel === ch && !byReq.settled) {
        settleActive(byReq, { kind: "failed" });
        sendJson(ch, { kind: "stop", reqId: msg.reqId, force: true });
      }
      if (run !== undefined && run.channel === ch && !run.settled && run !== byReq) {
        settleActive(run, { kind: "failed" });
        sendJson(ch, { kind: "stop", reqId: run.reqId, force: true });
      }
      return;
    }

    run.reads++;
    if (run.reads > READS_AT_MOST) {
      // VT6: 65th secret read fails the leg immediately and invalidates its legToken.
      settleActive(run, { kind: "failed" });
      sendJson(ch, { kind: "secret_reply", callbackId: msg.callbackId, failed: true });
      sendJson(ch, { kind: "stop", reqId: run.reqId, force: true });
      return;
    }

    let found: LegSecretResult | null = null;
    try {
      found =
        (await at.secretRead?.(run.binding.entry, run.binding.version, msg.name, run.binding.runId, run.binding.leg)) ??
        null;
    } catch {
      found = null;
    }

    if (run.settled || ch.closed || activeByLegId.get(run.legId) !== run) return;
    if (found === null) {
      sendJson(ch, { kind: "secret_reply", callbackId: msg.callbackId });
      return;
    }

    // VT8: record leak-guard forms for the life of this leg.
    const forms = leakForms(found.value);
    if (forms.length > 0 && !run.given.some(g => g.name === found.secretName && g.forms[0] === forms[0])) {
      run.given.push({ name: found.secretName, forms });
    }
    sendJson(ch, { kind: "secret_reply", callbackId: msg.callbackId, value: found.value });

    // VT7: best-effort last-read recording without delaying or failing the secret read.
    if (found.record !== null) {
      try {
        await at.recordRead?.(found.record);
      } catch {
        // Drop on failure without disturbing the read.
      }
    }
  }

  function pushBundle(ch: ChannelState, fileHash: string, bytes: Uint8Array): Promise<boolean> {
    if (ch.closed) return Promise.resolve(false);
    if (ch.knownBundles.has(fileHash)) return Promise.resolve(true);
    const existing = ch.pendingBundles.get(fileHash);
    if (existing !== undefined) return existing.promise;

    let resolveFn: (ok: boolean) => void = () => {};
    const promise = new Promise<boolean>(resolve => {
      resolveFn = resolve;
    });
    const timer = setTimeout(() => {
      const pending = ch.pendingBundles.get(fileHash);
      if (pending !== undefined) {
        ch.pendingBundles.delete(fileHash);
        pending.resolve(false);
      }
    }, bundleAckTimeoutMs);
    timer.unref();
    ch.pendingBundles.set(fileHash, { promise, resolve: resolveFn, timer });

    try {
      const frame = encodeBundleFrame(fileHash, bytes);
      ch.ws.send(frame);
    } catch {
      clearTimeout(timer);
      ch.pendingBundles.delete(fileHash);
      resolveFn(false);
    }
    return promise;
  }

  function markBundleKnown(ch: ChannelState, fileHash: string): void {
    ch.knownBundles.delete(fileHash);
    ch.knownBundles.add(fileHash);
    while (ch.knownBundles.size > MAX_KNOWN_BUNDLES) {
      const oldest = ch.knownBundles.values().next().value;
      if (oldest === undefined) break;
      ch.knownBundles.delete(oldest);
    }
  }

  function handleRunnerMessage(ch: ChannelState, raw: string): void {
    if (ch.closed) return;
    if (Buffer.byteLength(raw, "utf8") > MAX_CONTROL_BYTES) {
      try {
        ch.ws.close(1009, "control frame too large");
      } catch {
        // Ignore.
      }
      onChannelClosed(ch);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObj(parsed) || typeof parsed.kind !== "string") return;
    const msg = parsed as RunnerToAtomMessage;

    switch (msg.kind) {
      case "bundle_ok": {
        if (typeof msg.fileHash !== "string" || !FILE_HASH_RE.test(msg.fileHash)) return;
        markBundleKnown(ch, msg.fileHash);
        const pending = ch.pendingBundles.get(msg.fileHash);
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          ch.pendingBundles.delete(msg.fileHash);
          pending.resolve(true);
        }
        return;
      }
      case "bundle_err": {
        if (typeof msg.fileHash !== "string") return;
        ch.knownBundles.delete(msg.fileHash);
        const pending = ch.pendingBundles.get(msg.fileHash);
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          ch.pendingBundles.delete(msg.fileHash);
          pending.resolve(false);
        }
        return;
      }
      case "need_bundle": {
        if (typeof msg.reqId !== "string" || typeof msg.fileHash !== "string") return;
        const run = activeByReqId.get(msg.reqId);
        if (run === undefined || run.settled || run.channel !== ch) return;
        if (run.retriedBundle || run.fileHash !== msg.fileHash) {
          settleActive(run, { kind: "failed" });
          return;
        }
        run.retriedBundle = true;
        ch.knownBundles.delete(run.fileHash);
        void pushBundle(ch, run.fileHash, run.bundleBytes).then(ok => {
          if (run.settled || ch.closed) return;
          if (!ok || !sendJson(ch, run.runMessage)) {
            settleActive(run, { kind: "failed" });
          }
        });
        return;
      }
      case "secret": {
        if (
          typeof msg.callbackId !== "string" ||
          typeof msg.reqId !== "string" ||
          typeof msg.legToken !== "string" ||
          typeof msg.name !== "string"
        ) {
          return;
        }
        void resolveSecretCallback(ch, msg);
        return;
      }
      case "result": {
        if (typeof msg.reqId !== "string") return;
        const run = activeByReqId.get(msg.reqId);
        if (run === undefined || run.settled || run.channel !== ch) return;
        const validated = validateRemoteOutcome(msg.outcome);
        if (validated === null) {
          at.log?.error("flow runner sent an invalid outcome frame; failing run and resetting channel");
          settleActive(run, { kind: "failed" });
          try {
            ch.ws.close(1008, "invalid outcome");
          } catch {
            // Ignore.
          }
          onChannelClosed(ch);
          return;
        }
        // VT8: Atom server checks leak guard on every returned text before answering the caller.
        if (run.given.length > 0) {
          const leaked = findLeakedSecret(run.given, outcomeTexts(validated));
          if (leaked !== null) {
            at.log?.error(`a flow leg failed because its output held vault secret ${JSON.stringify(leaked)}`);
            settleActive(run, { kind: "failed" });
            return;
          }
        }
        settleActive(run, validated);
        return;
      }
      case "snapshot": {
        const hasEvent = msg.event !== undefined;
        if (hasEvent && (typeof msg.event !== "string" || !LIFECYCLE_EVENTS.has(msg.event))) return;
        const clean = sanitizeProcessSnapshot(msg.snapshot);
        if (clean === null) {
          at.log?.error("flow runner sent an invalid or oversized process snapshot; ignored");
          return;
        }
        remoteLimits = clean.limits;
        remoteSnapshot = clean;
        const liveIds = new Set(clean.processes.map(p => p.id));
        for (const id of [...endingIds]) {
          if (!liveIds.has(id)) endingIds.delete(id);
        }
        if (msg.processMeta !== undefined) {
          remoteProcessMeta = sanitizeProcessMeta(msg.processMeta);
        }
        // CL12, PT7: separate bounded `ended[]` field validated independently of CL10's 64 KiB live snapshot cap.
        if (msg.ended !== undefined) {
          remoteEnded = sanitizeRunnerEnded(msg.ended);
        }
        if (hasEvent) emitLifecycle(msg.event as PoolLifecycleEvent);
        return;
      }
      default:
        return;
    }
  }

  function openChannel(): Promise<ChannelState> {
    if (stopped) return Promise.reject(new AtomError("server.failed", "flow runner client is stopped"));
    if (channel !== null && !channel.closed) return Promise.resolve(channel);
    if (connecting !== null) return connecting;

    const attempt = new Promise<ChannelState>((resolve, reject) => {
      const ts = at.now();
      const clientNonce = randomBytes(32).toString("hex");
      const clientProof = signClientAuth(at.secret, ts, clientNonce);

      let ws: WebSocket;
      try {
        // Bun's WebSocket constructor accepts `{ headers }` for upgrade request headers.
        ws = new WebSocket(at.url, {
          headers: {
            "X-Runner-Version": RUNNER_PROTOCOL_VERSION,
            "X-Runner-Timestamp": String(ts),
            "X-Runner-Nonce": clientNonce,
            "X-Runner-Proof": clientProof,
          },
        } as unknown as string[]);
      } catch (error) {
        reject(new AtomError("server.failed", "flow runner is unreachable", error));
        return;
      }

      let authed: ChannelState | null = null;
      let done = false;

      const failHandshake = (message: string) => {
        if (done) return;
        done = true;
        if (cancelConnecting === abortHandshake) cancelConnecting = null;
        clearTimeout(timer);
        try {
          ws.close(1008, "handshake failed");
        } catch {
          // Ignore.
        }
        reject(new AtomError("server.failed", message));
      };

      const abortHandshake = () => {
        failHandshake("flow runner client is stopped");
      };
      cancelConnecting = abortHandshake;

      const timer = setTimeout(() => {
        failHandshake("flow runner is unreachable");
      }, connectTimeoutMs);
      timer.unref();

      ws.addEventListener("message", event => {
        const data = event.data;
        if (typeof data !== "string") {
          if (!done) {
            failHandshake("flow runner sent unexpected binary handshake frame");
          } else if (authed !== null) {
            try {
              ws.close(1008, "unexpected binary frame");
            } catch {
              // Ignore.
            }
            onChannelClosed(authed);
          }
          return;
        }
        if (authed !== null) {
          handleRunnerMessage(authed, data);
          return;
        }
        // CL12: bound pre-handshake JSON frame size before parsing.
        if (Buffer.byteLength(data, "utf8") > MAX_CONTROL_BYTES) {
          failHandshake("flow runner handshake frame too large");
          return;
        }
        // First message MUST be mutual-auth `{ kind: "hello" }`.
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          failHandshake("flow runner sent malformed handshake");
          return;
        }
        if (
          !isObj(parsed) ||
          parsed.kind !== "hello" ||
          typeof parsed.runnerId !== "string" ||
          !RUNNER_ID_RE.test(parsed.runnerId) ||
          typeof parsed.serverNonce !== "string" ||
          typeof parsed.serverProof !== "string" ||
          !verifyServerAuth(at.secret, ts, clientNonce, parsed.serverNonce, parsed.runnerId, parsed.serverProof)
        ) {
          failHandshake("flow runner failed mutual authentication");
          return;
        }
        if (stopped) {
          failHandshake("flow runner client is stopped");
          return;
        }
        clearTimeout(timer);
        done = true;
        if (cancelConnecting === abortHandshake) cancelConnecting = null;
        if (isObj(parsed.limits)) {
          const clean = sanitizeProcessSnapshot({ limits: parsed.limits, processes: [], held: [] });
          if (clean !== null) {
            remoteLimits = clean.limits;
            if (remoteSnapshot.processes.length === 0 && remoteSnapshot.held.length === 0) {
              remoteSnapshot = { limits: remoteLimits, processes: [], held: [] };
            }
          }
        }
        const ch: ChannelState = {
          ws,
          runnerId: parsed.runnerId,
          closed: false,
          knownBundles: new Set(),
          pendingBundles: new Map(),
        };
        authed = ch;
        channel = ch;
        sendJson(ch, { kind: "ack" });
        resolve(ch);
      });

      ws.addEventListener("error", () => {
        if (!done) failHandshake("flow runner is unreachable");
      });

      ws.addEventListener("close", () => {
        if (!done) {
          failHandshake("flow runner is unreachable");
        } else if (authed !== null) {
          onChannelClosed(authed);
        }
      });
    });

    connecting = attempt;
    const clearConnecting = () => {
      if (connecting === attempt) connecting = null;
    };
    void attempt.then(clearConnecting, clearConnecting);
    return attempt;
  }

  async function take(asked: Asked, byChange: boolean): Promise<Taken | Outcome> {
    if (stopped) return { kind: "failed" };
    // F4, F6: verify the version may still run before contacting the runner.
    if (!(await asked.still())) return { kind: "gone" };

    // VT6: determine isolation on the Atom server (runner never queries PostgreSQL).
    const isolated = (await at.hasSecrets?.(asked.entry, asked.version)) ?? false;
    const key = keyOf(asked, isolated);
    // PT1, PT7: track server-authoritative `allowedBy` locally (never sent to or trusted from runner).
    if (asked.allowedBy !== undefined) {
      rememberAllowedBy(asked.entry, asked.version, asked.allowedBy);
    } else if (at.allowedBy !== undefined && !allowedByCache.has(`${asked.entry}\0${asked.version}`)) {
      try {
        const who = await at.allowedBy(asked.entry, asked.version);
        if (who !== null) rememberAllowedBy(asked.entry, asked.version, who);
      } catch {
        // Best-effort metadata lookup.
      }
    }

    // Ensure authenticated channel to the runner BEFORE taking a waiting-run claim; if unreachable -> 500 server.failed (CL12).
    const ch = await openChannel();

    // Unpack single-file flow bytes on Atom (GW12) and hash them for SHA-256-verified push on miss.
    let bundleBytes: Uint8Array;
    try {
      const opened = await at.unpacked.of(asked.digest, asked.scope);
      const place = opened.files.get(asked.file);
      if (place === undefined) throw new AtomError("address.unknown");
      const part = opened.part(place);
      bundleBytes = part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer());
    } catch (error) {
      if (error instanceof AtomError && error.code === "files.busy") return { kind: "files.busy", retry: error.about ?? "1" };
      if (error instanceof AtomError && error.code === "files.no_space") return { kind: "files.no_space" };
      throw error;
    }
    if (bundleBytes.byteLength > MAX_BUNDLE_BYTES) return { kind: "unloadable" };
    const fileHash = sha256Hex(bundleBytes);

    let used = false;
    let aborted = false;
    let activeReqId: string | null = null;
    let activeChannel: ChannelState | null = null;

    return {
      back() {
        used = true;
      },
      abort() {
        if (aborted) return;
        aborted = true;
        if (activeReqId !== null) {
          // CL12: invalidate `legToken` immediately on cancel while keeping `activeByReqId` so AC3 cooperative unwind still settles cleanly.
          const cur = activeByReqId.get(activeReqId);
          if (cur !== undefined) activeByLegId.delete(cur.legId);
          if (activeChannel !== null && !activeChannel.closed) {
            // AC3: cooperative `{ kind: "stop" }` to abort `context.signal` without killing shared runner process.
            sendJson(activeChannel, { kind: "stop", reqId: activeReqId });
          }
        }
      },
      async run(call: Call): Promise<Outcome> {
        if (used || aborted || stopped) return { kind: "failed" };
        used = true;

        // Re-check channel (may have reconnected or stayed open since `take`).
        let runCh: ChannelState;
        if (!ch.closed) {
          runCh = ch;
        } else {
          runCh = await openChannel();
        }
        if (aborted || stopped) return { kind: "failed" };

        // Push bundle proactively on cache miss (verified by SHA-256 on runner).
        if (!runCh.knownBundles.has(fileHash)) {
          const pushed = await pushBundle(runCh, fileHash, bundleBytes);
          if (!pushed) {
            // Runner closed mid-push -> F11 failed; if still open -> cache error.
            return { kind: "failed" };
          }
          if (aborted || stopped) return { kind: "failed" };
        }

        // F4: re-check `still()` right before sending the run to the runner.
        if (!(await asked.still())) return { kind: "gone" };
        if (aborted || stopped || runCh.closed) return { kind: "failed" };

        const reqId = randomBytes(16).toString("hex");
        const binding: LegBinding = {
          runId: call.run.id,
          leg: call.run.leg,
          entry: asked.entry,
          version: asked.version,
        };
        // CL12: mint Atom-server-only `legToken` bound strictly to `(legId, runId, leg, entry, version)`.
        const { legId, legToken } = mintLegToken(legTokenKey, binding);
        const runMessage: Extract<AtomToRunnerMessage, { kind: "run" }> = {
          kind: "run",
          reqId,
          key,
          digest: asked.digest,
          fileHash,
          file: asked.file,
          isolated,
          entry: asked.entry,
          version: asked.version,
          byChange,
          ...(asked.first !== undefined ? { first: asked.first } : {}),
          call,
          legToken,
        };

        activeReqId = reqId;
        activeChannel = runCh;

        return await new Promise<Outcome>(resolve => {
          const late = setTimeout(() => {
            const cur = activeByReqId.get(reqId);
            if (cur === undefined || cur.settled) return;
            // F10: server-authoritative timeout; invalidates `legToken` immediately and signals runner to stop with kill fallback.
            settleActive(cur, { kind: "timeout" });
            sendJson(runCh, { kind: "stop", reqId, force: true });
          }, at.seconds * 1000);
          late.unref();

          const record: ActiveRemoteRun = {
            reqId,
            legId,
            legToken,
            binding,
            isolated,
            channel: runCh,
            fileHash,
            bundleBytes,
            runMessage,
            retriedBundle: false,
            settled: false,
            reads: 0,
            given: [],
            settle: outcome => resolve(outcome),
            clearTimer: () => clearTimeout(late),
          };
          activeByReqId.set(reqId, record);
          activeByLegId.set(legId, record);

          if (!sendJson(runCh, runMessage)) {
            settleActive(record, { kind: "failed" });
          }
        });
      },
    };
  }

  return {
    async run(asked, call) {
      const taken = await take(asked, call.trigger !== undefined && "changes" in call.trigger);
      return "kind" in taken ? taken : taken.run(call);
    },
    take: (asked, byChange = false) => take(asked, byChange),
    async held(asked) {
      const t = at.now();
      return remoteSnapshot.held.some(
        h =>
          h.until > t &&
          h.file === asked.file &&
          (asked.entry === undefined ||
            asked.version === undefined ||
            h.sources.some(s => s.entry === asked.entry && s.version === asked.version)),
      );
    },
    async look() {
      if (stopped || channel === null || channel.closed || remoteProcessMeta.length === 0) return;
      // F4, VT6: push `{ kind: "evict", keys }` whenever a running version may no longer run or changed secret bindings.
      const evictKeys: string[] = [];
      for (const meta of [...remoteProcessMeta]) {
        if (meta.sources.length === 0) continue;
        let stillValid = true;
        for (const src of meta.sources) {
          const ok = await at.still(src.entry, src.version, meta.digest, meta.file);
          if (!ok) {
            stillValid = false;
            break;
          }
          if (at.hasSecrets !== undefined) {
            const hasNow = await at.hasSecrets(src.entry, src.version);
            if (hasNow !== meta.isolated) {
              stillValid = false;
              break;
            }
          }
        }
        if (!stillValid) evictKeys.push(meta.key);
      }
      if (evictKeys.length > 0 && channel !== null && !channel.closed) {
        sendJson(channel, { kind: "evict", keys: evictKeys });
      }
    },
    size() {
      return remoteSnapshot.processes.length;
    },
    snapshot() {
      const t = at.now();
      const overlaySources = (sources: Array<{ entry: Id; version: string }>) =>
        sources.map(s => {
          const allowedBy = allowedByCache.get(`${s.entry}\0${s.version}`);
          return allowedBy !== undefined ? { entry: s.entry, version: s.version, allowedBy } : { entry: s.entry, version: s.version };
        });
      return {
        limits: { ...remoteSnapshot.limits },
        processes: remoteSnapshot.processes.map(p => {
          const isEnding = p.state === "ending" || endingIds.has(p.id);
          const { idleEnds, ...rest } = p;
          return {
            ...rest,
            state: isEnding ? "ending" : p.state,
            sources: overlaySources(p.sources),
            first: { ...p.first },
            running: isEnding ? 0 : p.running,
            waiting: isEnding ? 0 : p.waiting,
            byChange: isEnding ? 0 : p.byChange,
            ...(!isEnding && idleEnds !== undefined ? { idleEnds } : {}),
            descendants: { count: p.descendants.count, names: [...p.descendants.names] },
            output: "remote",
          };
        }),
        held: remoteSnapshot.held
          .filter(h => h.until > t)
          .map(h => ({ ...h, sources: h.sources.map(s => ({ ...s })) })),
        ended: remoteEnded.map(e => {
          const localEndedBy = endedByById.get(e.id);
          const why = e.why === "person" ? "person" : localEndedBy !== undefined ? "person" : e.why;
          return {
            ...e,
            sources: overlaySources(e.sources),
            first: { ...e.first },
            why,
            ...(why === "person" && localEndedBy !== undefined ? { endedBy: localEndedBy } : {}),
            descendants: { count: e.descendants.count, names: [...e.descendants.names] },
            output: "remote",
          };
        }),
      };
    },
    endProcess(id, byUserId) {
      if (endingIds.has(id) || remoteEnded.some(e => e.id === id)) return { kind: "already_over" };
      const idx = remoteSnapshot.processes.findIndex(p => p.id === id);
      if (idx === -1) return { kind: "not_found" };
      const proc = remoteSnapshot.processes[idx]!;
      if (proc.state === "ending") return { kind: "already_over" };
      if (channel === null || channel.closed) return { kind: "not_found" };
      const affectedRuns = proc.running + proc.waiting;
      rememberEndingId(id);
      rememberEndedBy(id, byUserId);
      remoteSnapshot = {
        ...remoteSnapshot,
        processes: remoteSnapshot.processes.map((p, i) =>
          i === idx ? { ...p, state: "ending", running: 0, waiting: 0, byChange: 0, idleEnds: undefined } : p,
        ),
      };
      sendJson(channel, { kind: "end_process", id });
      emitLifecycle("ending");
      return { kind: "ending", id, affectedRuns };
    },
    onLifecycle(listener) {
      lifecycleListeners.add(listener);
      return () => {
        lifecycleListeners.delete(listener);
      };
    },
    runnerReplicaId() {
      return channel !== null && !channel.closed ? `runner:${channel.runnerId}` : null;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (cancelConnecting !== null) {
        const cancel = cancelConnecting;
        cancelConnecting = null;
        cancel();
      }
      const ch = channel;
      channel = null;
      if (ch !== null && !ch.closed) {
        for (const run of [...activeByReqId.values()]) {
          if (run.channel === ch) {
            sendJson(ch, { kind: "stop", reqId: run.reqId });
          }
        }
        try {
          ch.ws.close(1001, "going away");
        } catch {
          // Ignore close errors.
        }
        onChannelClosed(ch);
      }
      for (const run of [...activeByReqId.values()]) {
        settleActive(run, { kind: "failed" });
      }
    },
  };
}
