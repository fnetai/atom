// AG9, AG10, AG11, DI14: held calls kept in `held/<owner>/<id>` (`atom.held_call`), their
// limits and rates (32 waiting per agent, 100 per owner, 10/min per agent, 512 KiB args,
// 200 ended kept 30 days oldest-first), stop-time cancellation, and the DI14 zero-timer-at-idle
// sweeper that ends expired waiting calls and 5-minute lost allowing calls by nobody (C3).

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader, KernelWriter } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { isPlainText } from "../runs/ask-schema";
import type { Log } from "../serve";
import { DAY, iso } from "../store/folders";
import { AGENT_PERMISSIONS, agentOf } from "./kept";

export const HELD_CALL = "atom.held_call";
export const HELD_FOLDER = "held.owner";

/** AG9, AG17: limits and durations for held calls. */
export const HELD_ARGS_BYTES_MAX = 512 * 1024;
export const HELD_REASON_MAX = 200;
export const HELD_WAITING_PER_AGENT = 32;
export const HELD_WAITING_PER_OWNER = 100;
export const HELD_NEW_PER_MINUTE = 10;
export const HELD_RATE_WINDOW_MS = 60_000;
export const HELD_ENDED_KEPT_PER_AGENT = 200;
export const HELD_ENDED_KEEP_MS = 30 * DAY;
export const HELD_DEFAULT_UNTIL_MS = 24 * 60 * 60_000;
export const HELD_MIN_UNTIL_MS = 5 * 60_000;
export const HELD_MAX_UNTIL_MS = 7 * DAY;
export const HELD_ALLOWING_LOST_MS = 5 * 60_000;
/** Hard-crash (`SIGKILL`) recovery bound for `started` flow calls (well past 240s + 15s max flow time). */
export const HELD_STARTED_LOST_MS = 10 * 60_000;
export const HELD_DELETE_BATCH_MAX = 10;
export const HELD_SUBTREE_COUNT_CAP = 10_000;
export const HELD_LOOK_MS = 60_000;

/** AG9: Unicode tag characters U+E0000..U+E007F are forbidden in an agent's reason. */
const TAG_CHARS = /[\u{E0000}-\u{E007F}]/u;

export type HeldDoor = "api" | "mcp" | "gateway" | "run";
export type HeldAction = "create" | "update" | "move" | "delete" | "run" | "message";
export type HeldState = "waiting" | "allowing" | "started" | "ended";
export type HeldOutcome = "done" | "not_allowed" | "stale" | "failed" | "expired" | "lost";

export interface HeldScopeSnapshot {
  token: Id;
  permissions: string[];
  atoms: Id[] | null;
}

export interface HeldCallDoc {
  agent: Id;
  owner: Id;
  door: HeldDoor;
  action: HeldAction;
  /** Base64-encoded UTF-8 JSON arguments (<= 512 KiB raw -> <= ~683 KiB base64, zero JSON-escape amplification, stripped on end). */
  args_b64?: string;
  snapshot: JsonObject;
  scope: HeldScopeSnapshot;
  reason?: string;
  held_at: string;
  until: string;
  state: HeldState;
  allowing_at?: string;
  allowing_by?: Id;
  started_at?: string;
  ended_at?: string;
  outcome?: HeldOutcome;
  failure?: string;
  result?: JsonObject;
}

export interface FoundHeldCall {
  atom: Atom;
  owner: Id;
  agent: Atom;
  doc: HeldCallDoc;
}

/** AG9: the `202` waiting response returned to the agent when a call is held. */
export interface HeldCallNotice {
  status: "waiting";
  held_call: {
    id: Id;
    until: string;
  };
}

/** AG9: optional `reason` and `until` passed by an agent when making a call. */
export interface HeldMeta {
  reason?: string;
  untilMs: number;
}

/** Decode base64-encoded call arguments stored on a non-ended held call. */
export function decodeHeldArgs(doc: HeldCallDoc): JsonObject {
  if (typeof doc.args_b64 !== "string") throw new AtomError("input.invalid", "missing held call arguments");
  const raw = Buffer.from(doc.args_b64, "base64").toString("utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AtomError("input.invalid", "invalid held call arguments");
  }
  return parsed as JsonObject;
}

/** Build an ended held-call doc, stripping `args_b64` so ended records stay tiny and never amplify storage/memory. */
export function endedHeldDoc(
  atomDoc: JsonObject,
  outcome: HeldOutcome,
  now: number,
  extra: { failure?: string; result?: JsonObject } = {},
): JsonObject {
  const { args_b64: _dropped, ...rest } = atomDoc;
  return {
    ...rest,
    state: "ended",
    outcome,
    ended_at: iso(now),
    ...(extra.failure !== undefined ? { failure: extra.failure } : {}),
    ...(extra.result !== undefined ? { result: extra.result } : {}),
  };
}

/** AG9: parse and validate optional `reason` and `until` from JSON body and/or HTTP headers. */
export function parseHeldMeta(body: JsonObject | undefined, headers: Headers | undefined, now: number): HeldMeta {
  const rawReason = body?.reason !== undefined ? body.reason : (headers?.get("x-atom-reason") ?? undefined);
  let reason: string | undefined;
  if (rawReason !== undefined && rawReason !== null && rawReason !== "") {
    if (typeof rawReason !== "string" || !isPlainText(rawReason, 1, HELD_REASON_MAX) || TAG_CHARS.test(rawReason)) {
      throw new AtomError("input.invalid", `reason: up to ${HELD_REASON_MAX} characters of plain text`);
    }
    reason = rawReason;
  }

  const rawUntil = body?.until !== undefined ? body.until : (headers?.get("x-atom-until") ?? undefined);
  let untilMs = now + HELD_DEFAULT_UNTIL_MS;
  if (rawUntil !== undefined && rawUntil !== null && rawUntil !== "") {
    const parsed = typeof rawUntil === "string" && /^\d{4}-\d{2}-\d{2}T/.test(rawUntil) ? Date.parse(rawUntil) : Number.NaN;
    if (Number.isNaN(parsed) || parsed < now + HELD_MIN_UNTIL_MS || parsed > now + HELD_MAX_UNTIL_MS) {
      throw new AtomError("input.invalid", "until: between 5 minutes and 7 days from now");
    }
    untilMs = parsed;
  }

  return reason === undefined ? { untilMs } : { reason, untilMs };
}

/** Format a `202` waiting payload for REST/gateway and MCP structured results (AG9). */
export function heldNotice(id: Id, until: string): HeldCallNotice {
  return { status: "waiting", held_call: { id, until } };
}

/** Type guard for a held-call notice returned from shared mutation helpers. */
export function isHeldNotice(value: unknown): value is HeldCallNotice {
  return typeof value === "object" && value !== null && (value as { status?: unknown }).status === "waiting" && typeof (value as { held_call?: { id?: unknown } }).held_call?.id === "string";
}

/** The folder of an owner's held calls (`held/<owner>`), made when first needed. */
export async function heldFolderOf(kernel: KernelReader, owner: Id): Promise<Atom | null>;
export async function heldFolderOf(kernel: KernelWriter, owner: Id, make: true): Promise<Atom>;
export async function heldFolderOf(kernel: KernelReader | KernelWriter, owner: Id, make = false): Promise<Atom | null> {
  const held = await kernel.byUrn("held");
  if (held === null) throw new AtomError("store.failed", "the store has no held");
  const folder = await kernel.child(held.id, owner);
  if (folder !== null) return folder.type === HELD_FOLDER ? folder : null;
  if (!make) return null;
  return (kernel as KernelWriter).create({ parent_id: held.id, doc: { name: owner, type: HELD_FOLDER } });
}

/** Stream `atom.held_call` atoms under `held/<owner>` one page at a time to avoid buffering all full docs in memory. */
export async function forEachHeldCall(
  kernel: KernelReader,
  owner: Id,
  visit: (atom: Atom, doc: HeldCallDoc) => void | Promise<void>,
): Promise<void> {
  const folder = await heldFolderOf(kernel, owner);
  if (folder === null) return;
  let after: string | undefined;
  do {
    const page = await kernel.children(folder.id, { limit: 1000, after });
    for (const atom of page.atoms) {
      if (atom.type !== HELD_CALL || atom.name !== atom.id) continue;
      const doc = parseHeldDoc(atom);
      if (doc === null || doc.owner !== owner) continue;
      await visit(atom, doc);
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
}

const DOORS = new Set<string>(["api", "mcp", "gateway", "run"]);
const HELD_ACTIONS = new Set<string>(["create", "update", "move", "delete", "run", "message"]);
const STATES = new Set<string>(["waiting", "allowing", "started", "ended"]);
const OUTCOMES = new Set<string>(["done", "not_allowed", "stale", "failed", "expired", "lost"]);

/** Parse and validate an `atom.held_call` doc safely; returns null if corrupt. */
export function parseHeldDoc(atom: Atom): HeldCallDoc | null {
  const d = atom.doc;
  if (
    typeof d.agent !== "string" ||
    typeof d.owner !== "string" ||
    typeof d.door !== "string" ||
    !DOORS.has(d.door) ||
    typeof d.action !== "string" ||
    !HELD_ACTIONS.has(d.action) ||
    typeof d.snapshot !== "object" ||
    d.snapshot === null ||
    Array.isArray(d.snapshot) ||
    typeof d.scope !== "object" ||
    d.scope === null ||
    Array.isArray(d.scope) ||
    typeof d.held_at !== "string" ||
    typeof d.until !== "string" ||
    typeof d.state !== "string" ||
    !STATES.has(d.state)
  ) {
    return null;
  }
  if (d.state !== "ended" && typeof d.args_b64 !== "string") return null;
  const rawScope = d.scope as JsonObject;
  if (typeof rawScope.token !== "string" || !Array.isArray(rawScope.permissions)) return null;
  if (rawScope.atoms !== null && !Array.isArray(rawScope.atoms)) return null;
  const scope: HeldScopeSnapshot = {
    token: rawScope.token,
    permissions: rawScope.permissions.map(String),
    atoms: rawScope.atoms === null ? null : rawScope.atoms.map(String),
  };
  const outcome = typeof d.outcome === "string" && OUTCOMES.has(d.outcome) ? (d.outcome as HeldOutcome) : undefined;
  return {
    agent: d.agent,
    owner: d.owner,
    door: d.door as HeldDoor,
    action: d.action as HeldAction,
    ...(typeof d.args_b64 === "string" ? { args_b64: d.args_b64 } : {}),
    snapshot: d.snapshot as JsonObject,
    scope,
    ...(typeof d.reason === "string" ? { reason: d.reason } : {}),
    held_at: d.held_at,
    until: d.until,
    state: d.state as HeldState,
    ...(typeof d.allowing_at === "string" ? { allowing_at: d.allowing_at } : {}),
    ...(typeof d.allowing_by === "string" ? { allowing_by: d.allowing_by } : {}),
    ...(typeof d.started_at === "string" ? { started_at: d.started_at } : {}),
    ...(typeof d.ended_at === "string" ? { ended_at: d.ended_at } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(typeof d.failure === "string" ? { failure: d.failure } : {}),
    ...(typeof d.result === "object" && d.result !== null && !Array.isArray(d.result) ? { result: d.result as JsonObject } : {}),
  };
}

/**
 * AG9: look up a held call strictly by its path (`held/<owner>/<id>`) and verify its agent lies
 * at `agents/<the same owner>/<agent>`. Owner is always taken from the path, never trusted from doc alone.
 */
export async function heldCallOf(kernel: KernelReader, id: Id): Promise<FoundHeldCall | null> {
  const atom = await kernel.get(id);
  if (atom === null || atom.type !== HELD_CALL || atom.name !== atom.id || atom.parent_id === null) return null;
  const folder = await kernel.get(atom.parent_id);
  const held = await kernel.byUrn("held");
  if (folder === null || held === null || folder.type !== HELD_FOLDER || folder.parent_id !== held.id) return null;
  const owner = folder.name;
  const doc = parseHeldDoc(atom);
  if (doc === null || doc.owner !== owner) return null;
  const foundAgent = await agentOf(kernel, doc.agent);
  if (foundAgent === null || foundAgent.owner.id !== owner) return null;
  return { atom, owner, agent: foundAgent.agent, doc };
}

/** AG9: prune ended held calls of one agent: older than 30 days, and at most 200 kept (oldest first). */
export async function pruneEndedOfAgent(tx: KernelWriter, owner: Id, agentId: Id, now: number): Promise<void> {
  const cutoff = now - HELD_ENDED_KEEP_MS;
  const toRemove: Id[] = [];
  const kept: Array<{ id: Id; endedAt: number }> = [];
  await forEachHeldCall(tx, owner, (atom, doc) => {
    if (doc.agent !== agentId || doc.state !== "ended") return;
    const endedAt = doc.ended_at !== undefined ? Date.parse(doc.ended_at) : Date.parse(doc.held_at);
    const ts = Number.isNaN(endedAt) ? 0 : endedAt;
    if (ts <= cutoff) toRemove.push(atom.id);
    else kept.push({ id: atom.id, endedAt: ts });
  });
  for (const id of toRemove) await tx.remove(id);
  if (kept.length > HELD_ENDED_KEPT_PER_AGENT) {
    kept.sort((a, b) => a.endedAt - b.endedAt || a.id.localeCompare(b.id));
    const excess = kept.length - HELD_ENDED_KEPT_PER_AGENT;
    for (let i = 0; i < excess; i++) {
      await tx.remove(kept[i]!.id);
    }
  }
}

export interface KeepHeldInput {
  door: HeldDoor;
  action: HeldAction;
  args: JsonObject;
  snapshot: JsonObject;
  meta: HeldMeta;
}

/**
 * AG9: keep a held call in the SAME transaction that asked it. Checks argument size (<= 512 KiB,
 * else `413 request.too_large`), waiting caps (32/agent, 100/owner, ignoring already-expired,
 * else `409 held_call.full`), and creation rate (10/min per agent across waiting+ended, else
 * `429 held_call.too_fast` with Retry-After). Prunes ended calls for this agent (>30d / >200).
 */
export async function keepHeldCall(tx: KernelWriter, asker: Asker, input: KeepHeldInput, now: number): Promise<HeldCallNotice> {
  if (asker.agent === undefined) {
    throw new AtomError("store.failed", "keepHeldCall requires an agent asker");
  }
  const scope = asker.scope ?? { token: "", permissions: [...AGENT_PERMISSIONS], atoms: null };
  const argsJson = JSON.stringify(input.args);
  if (Buffer.byteLength(argsJson, "utf8") > HELD_ARGS_BYTES_MAX) {
    throw new AtomError("request.too_large", `held call arguments exceed ${HELD_ARGS_BYTES_MAX} bytes`);
  }
  // Base64 encoding prevents JSON double-escaping amplification so a 512 KiB payload (~683 KiB b64)
  // always retains >340 KiB headroom below DOC_LIMIT (1 MiB) for all state transitions.
  const argsB64 = Buffer.from(argsJson, "utf8").toString("base64");

  const owner = asker.agent.owner;
  const agentId = asker.agent.id;
  const folder = await heldFolderOf(tx, owner, true);

  let ownerWaiting = 0;
  let agentWaiting = 0;
  const recentStarts: number[] = [];
  const rateCutoff = now - HELD_RATE_WINDOW_MS;
  const endedCutoff = now - HELD_ENDED_KEEP_MS;
  const endedRemove: Id[] = [];
  const endedKept: Array<{ id: Id; endedAt: number }> = [];

  await forEachHeldCall(tx, owner, (atom, doc) => {
    const until = Date.parse(doc.until);
    if (doc.state === "waiting" && !Number.isNaN(until) && until > now) {
      ownerWaiting++;
      if (doc.agent === agentId) agentWaiting++;
    }
    if (doc.agent === agentId) {
      const heldAt = Date.parse(doc.held_at);
      if (!Number.isNaN(heldAt) && heldAt > rateCutoff) {
        recentStarts.push(heldAt);
      }
      if (doc.state === "ended") {
        const endedAt = doc.ended_at !== undefined ? Date.parse(doc.ended_at) : heldAt;
        const ts = Number.isNaN(endedAt) ? 0 : endedAt;
        if (ts <= endedCutoff) endedRemove.push(atom.id);
        else endedKept.push({ id: atom.id, endedAt: ts });
      }
    }
  });

  if (ownerWaiting >= HELD_WAITING_PER_OWNER || agentWaiting >= HELD_WAITING_PER_AGENT) {
    throw new AtomError("held_call.full");
  }
  if (recentStarts.length >= HELD_NEW_PER_MINUTE) {
    recentStarts.sort((a, b) => a - b);
    const oldest = recentStarts[0]!;
    const wait = Math.max(1, Math.ceil((oldest + HELD_RATE_WINDOW_MS - now) / 1000));
    throw new AtomError("held_call.too_fast", String(wait));
  }

  const untilIso = iso(input.meta.untilMs);
  const docBody: JsonObject = {
    type: HELD_CALL,
    agent: agentId,
    owner,
    door: input.door,
    action: input.action,
    args_b64: argsB64,
    snapshot: input.snapshot,
    scope: {
      token: scope.token,
      permissions: [...scope.permissions],
      atoms: scope.atoms === null ? null : [...scope.atoms],
    },
    ...(input.meta.reason !== undefined ? { reason: input.meta.reason } : {}),
    held_at: iso(now),
    until: untilIso,
    state: "waiting",
  };
  let named: Atom;
  try {
    const made = await tx.create({ parent_id: folder.id, doc: { name: `new-${Bun.randomUUIDv7()}`, ...docBody } });
    named = await tx.update(made.id, { doc: { name: made.id, ...docBody } });
  } catch (error) {
    if (error instanceof AtomError && error.code === "atom.too_large") {
      throw new AtomError("request.too_large", "held call exceeds maximum stored size");
    }
    throw error;
  }

  for (const id of endedRemove) await tx.remove(id);
  if (endedKept.length > HELD_ENDED_KEPT_PER_AGENT) {
    endedKept.sort((a, b) => a.endedAt - b.endedAt || a.id.localeCompare(b.id));
    const excess = endedKept.length - HELD_ENDED_KEPT_PER_AGENT;
    for (let i = 0; i < excess; i++) await tx.remove(endedKept[i]!.id);
  }
  return heldNotice(named.id, untilIso);
}

/**
 * AG11: called in the same transaction that stops an agent. Ends all `waiting` held calls of that
 * agent: already-expired ones as `expired` by nobody (C3), and live ones as `not_allowed` written
 * by who stopped it (`by`; null: nobody when `until` passed). Already-allowing / started / ended calls stand.
 */
export async function endWaitingOnAgentStop(tx: KernelWriter, agentId: Id, ownerId: Id, by: Id | null, now: number): Promise<number> {
  const waiting: Array<{ id: Id; doc: JsonObject; revision: number; expired: boolean }> = [];
  await forEachHeldCall(tx, ownerId, (atom, doc) => {
    if (doc.agent !== agentId || doc.state !== "waiting") return;
    const until = Date.parse(doc.until);
    waiting.push({ id: atom.id, doc: atom.doc, revision: atom.revision, expired: !Number.isNaN(until) && until <= now });
  });
  for (const item of waiting) {
    if (item.expired) {
      await tx.update(item.id, { doc: endedHeldDoc(item.doc, "expired", now), expecting: item.revision });
    } else {
      await tx.update(item.id, { doc: endedHeldDoc(item.doc, "not_allowed", now), expecting: item.revision }, by ?? undefined);
    }
  }
  if (waiting.length > 0) await pruneEndedOfAgent(tx, ownerId, agentId, now);
  return waiting.length;
}

/** AG11: remove all held calls belonging to a removed agent. */
export async function removeHeldCallsOfAgent(tx: KernelWriter, agentId: Id, ownerId: Id): Promise<void> {
  const ids: Id[] = [];
  await forEachHeldCall(tx, ownerId, (atom, doc) => {
    if (doc.agent === agentId) ids.push(atom.id);
  });
  for (const id of ids) await tx.remove(id);
}

/**
 * AG9: if `id` is a `waiting` held call whose `until <= now`, atomically CAS-end it as `expired`
 * by nobody (C3). Safe under concurrency across replicas; returns the latest `FoundHeldCall`.
 */
export async function expireIfPast(kernel: Kernel, id: Id, now: number): Promise<FoundHeldCall | null> {
  const first = await kernel.reading(tx => heldCallOf(tx, id));
  if (first === null) return null;
  const until = Date.parse(first.doc.until);
  if (first.doc.state !== "waiting" || Number.isNaN(until) || until > now) return first;

  try {
    await kernel.transaction(async tx => {
      const live = await heldCallOf(tx, id);
      if (live === null || live.doc.state !== "waiting") return;
      const liveUntil = Date.parse(live.doc.until);
      if (Number.isNaN(liveUntil) || liveUntil > now) return;
      await tx.update(live.atom.id, { doc: endedHeldDoc(live.atom.doc, "expired", now), expecting: live.atom.revision });
      await pruneEndedOfAgent(tx, live.owner, live.doc.agent, now);
    });
  } catch (error) {
    if (!(error instanceof AtomError && error.code === "atom.changed")) throw error;
  }
  return kernel.reading(tx => heldCallOf(tx, id));
}

/** Build the agent-facing JSON view of a held call: state and outcome only, nothing else (AG9). */
export function shownToAgent(found: FoundHeldCall): JsonObject {
  const { atom, doc } = found;
  return {
    id: atom.id,
    state: doc.state,
    outcome: doc.outcome ?? null,
    ...(doc.failure !== undefined ? { failure: doc.failure } : {}),
    until: doc.until,
    ...(doc.ended_at !== undefined ? { ended_at: doc.ended_at } : {}),
  };
}

/** Build the owner-facing JSON view of a held call (for API answers in Part 2a). */
export function shownToOwner(found: FoundHeldCall): JsonObject {
  const { atom, doc } = found;
  return {
    id: atom.id,
    agent: doc.agent,
    door: doc.door,
    action: doc.action,
    state: doc.state,
    outcome: doc.outcome ?? null,
    ...(doc.failure !== undefined ? { failure: doc.failure } : {}),
    ...(doc.result !== undefined ? { result: doc.result } : {}),
    ...(doc.reason !== undefined ? { reason: doc.reason } : {}),
    held_at: doc.held_at,
    until: doc.until,
    ...(doc.ended_at !== undefined ? { ended_at: doc.ended_at } : {}),
  };
}

// ---- DI14 zero-timer-at-idle sweeper for expiry and 5-minute lost allowing calls ----

export interface HeldCallsAt {
  kernel: Kernel;
  log: Log;
  now(): number;
  /** For tests: override the max sleep between active looks (defaults to `HELD_LOOK_MS` = 60_000). */
  lookMs?: number;
  /** For tests only: hook invoked right between Tx 1 (`waiting -> allowing`) and Tx 2 (`allowing -> started`). */
  beforeStartRun?: (heldCallId: Id) => void | Promise<void>;
}

export interface HeldCalls {
  readonly ready: Promise<void>;
  readonly timerCount: number;
  now(): number;
  look(): Promise<{ expired: number; lost: number }>;
  notify(): void;
  stop(): Promise<void>;
  readonly beforeStartRun?: (heldCallId: Id) => void | Promise<void>;
}

/**
 * AG9, AG10, DI14: once-a-minute look of held calls. On SQLite, arms a single timer ONLY while
 * at least one held call is `waiting`, `allowing`, or `started`, and disarms it completely (0
 * timers) at idle. On PostgreSQL, also keeps a quiet 60s liveness sweep so a surviving replica
 * cleans up calls left behind by a crashed peer. Each ending is a CAS transaction by nobody (C3).
 */
export function openHeldCalls(at: HeldCallsAt): HeldCalls {
  const { kernel, log } = at;
  const maxStepMs = at.lookMs ?? HELD_LOOK_MS;
  const active = new Map<Id, number>(); // id -> earliest deadline ms

  let heldRootPath: string | null = null;
  let stopped = false;
  let busy = false;
  let pendingLook = false;
  let selfCommits = 0;
  let lookTimer: ReturnType<typeof setTimeout> | null = null;
  let lookAt = Number.POSITIVE_INFINITY;
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<{ expired: number; lost: number }> | null = null;

  const clearLook = () => {
    if (lookTimer !== null) {
      clearTimeout(lookTimer);
      lookTimer = null;
      lookAt = Number.POSITIVE_INFINITY;
    }
  };

  const clearNudge = () => {
    if (nudgeTimer !== null) {
      clearTimeout(nudgeTimer);
      nudgeTimer = null;
    }
  };

  const scheduleNext = () => {
    if (stopped) {
      clearLook();
      return;
    }
    let delay: number | null = null;
    if (active.size > 0) {
      let earliest = Number.POSITIVE_INFINITY;
      for (const deadline of active.values()) {
        if (deadline < earliest) earliest = deadline;
      }
      delay = Math.max(10, Math.min(maxStepMs, earliest - at.now()));
    } else if (kernel.kind === "postgres") {
      // Multi-replica PG liveness: discover calls left behind by a crashed peer within 60s.
      delay = maxStepMs;
    }
    if (delay === null) {
      clearLook();
      return;
    }
    const target = Date.now() + delay;
    if (lookTimer !== null && lookAt <= target + 5) return;
    clearLook();
    lookAt = target;
    lookTimer = setTimeout(() => {
      lookTimer = null;
      lookAt = Number.POSITIVE_INFINITY;
      void runLook();
    }, delay);
    lookTimer.unref();
  };

  const scan = async (): Promise<{
    toExpire: Array<{ id: Id; owner: Id; agent: Id; revision: number }>;
    toLose: Array<{ id: Id; owner: Id; agent: Id; revision: number; expectedState: "allowing" | "started" }>;
    toPrune: Array<{ owner: Id; agent: Id }>;
  }> => {
    const toExpire: Array<{ id: Id; owner: Id; agent: Id; revision: number }> = [];
    const toLose: Array<{ id: Id; owner: Id; agent: Id; revision: number; expectedState: "allowing" | "started" }> = [];
    const pruneSet = new Map<string, { owner: Id; agent: Id }>();
    const nextActive = new Map<Id, number>();
    const now = at.now();
    const cutoff = now - HELD_ENDED_KEEP_MS;

    await kernel.reading(async tx => {
      const root = await tx.byUrn("held");
      if (root === null) return;
      heldRootPath = root.path.join("/");
      let folderAfter: string | undefined;
      do {
        const folders = await tx.children(root.id, { limit: 1000, after: folderAfter });
        for (const folder of folders.atoms) {
          if (folder.type !== HELD_FOLDER) continue;
          const owner = folder.name;
          const endedCounts = new Map<Id, number>();
          let callAfter: string | undefined;
          do {
            const page = await tx.children(folder.id, { limit: 1000, after: callAfter });
            for (const atom of page.atoms) {
              if (atom.type !== HELD_CALL || atom.name !== atom.id) continue;
              const doc = parseHeldDoc(atom);
              if (doc === null || doc.owner !== owner) continue;
              if (doc.state === "waiting") {
                const until = Date.parse(doc.until);
                if (!Number.isNaN(until) && until <= now) {
                  toExpire.push({ id: atom.id, owner, agent: doc.agent, revision: atom.revision });
                } else if (!Number.isNaN(until)) {
                  nextActive.set(atom.id, until);
                }
              } else if (doc.state === "allowing") {
                const allowingAt = doc.allowing_at !== undefined ? Date.parse(doc.allowing_at) : Date.parse(doc.held_at);
                const lostAt = (Number.isNaN(allowingAt) ? now : allowingAt) + HELD_ALLOWING_LOST_MS;
                if (lostAt <= now) {
                  toLose.push({ id: atom.id, owner, agent: doc.agent, revision: atom.revision, expectedState: "allowing" });
                } else {
                  nextActive.set(atom.id, lostAt);
                }
              } else if (doc.state === "started") {
                const startedAt = doc.started_at !== undefined ? Date.parse(doc.started_at) : Date.parse(doc.held_at);
                const lostAt = (Number.isNaN(startedAt) ? now : startedAt) + HELD_STARTED_LOST_MS;
                if (lostAt <= now) {
                  toLose.push({ id: atom.id, owner, agent: doc.agent, revision: atom.revision, expectedState: "started" });
                } else {
                  nextActive.set(atom.id, lostAt);
                }
              } else if (doc.state === "ended") {
                const endedAt = doc.ended_at !== undefined ? Date.parse(doc.ended_at) : Date.parse(doc.held_at);
                const count = (endedCounts.get(doc.agent) ?? 0) + 1;
                endedCounts.set(doc.agent, count);
                if ((Number.isNaN(endedAt) ? 0 : endedAt) <= cutoff || count > HELD_ENDED_KEPT_PER_AGENT) {
                  pruneSet.set(`${owner}:${doc.agent}`, { owner, agent: doc.agent });
                }
              }
            }
            callAfter = page.next ?? undefined;
          } while (callAfter !== undefined);
        }
        folderAfter = folders.next ?? undefined;
      } while (folderAfter !== undefined);
    });

    active.clear();
    for (const [id, deadline] of nextActive) active.set(id, deadline);
    return { toExpire, toLose, toPrune: [...pruneSet.values()] };
  };

  const runSelfTx = async <T>(work: (tx: KernelWriter) => Promise<T>): Promise<T> => {
    selfCommits++;
    try {
      return await kernel.transaction(work);
    } finally {
      selfCommits--;
    }
  };

  const doLook = async (): Promise<{ expired: number; lost: number }> => {
    if (stopped) return { expired: 0, lost: 0 };
    const { toExpire, toLose, toPrune } = await scan();
    const now = at.now();
    let expired = 0;
    let lost = 0;
    let ranSelfTx = false;
    let transientError = false;
    const prunedAgents = new Set<string>();

    // Each ending is a compare-and-swap in its own transaction, by nobody (C3).
    for (const cand of toExpire) {
      if (stopped) break;
      ranSelfTx = true;
      try {
        const did = await runSelfTx<boolean>(async tx => {
          const live = await tx.get(cand.id);
          if (live === null || live.revision !== cand.revision) return false;
          const doc = parseHeldDoc(live);
          if (doc === null || doc.state !== "waiting") return false;
          const until = Date.parse(doc.until);
          if (Number.isNaN(until) || until > now) return false;
          await tx.update(live.id, { doc: endedHeldDoc(live.doc, "expired", now), expecting: live.revision });
          await pruneEndedOfAgent(tx, cand.owner, cand.agent, now);
          return true;
        });
        if (did) {
          expired++;
          prunedAgents.add(`${cand.owner}:${cand.agent}`);
        }
      } catch (error) {
        if (error instanceof AtomError && (error.code === "atom.changed" || error.code === "atom.not_found")) continue;
        transientError = true;
        active.set(cand.id, now + maxStepMs);
        log.error(`held.look.failed: ${String(error)}`);
      }
    }

    for (const cand of toLose) {
      if (stopped) break;
      ranSelfTx = true;
      try {
        const did = await runSelfTx<boolean>(async tx => {
          const live = await tx.get(cand.id);
          if (live === null || live.revision !== cand.revision) return false;
          const doc = parseHeldDoc(live);
          if (doc === null || doc.state !== cand.expectedState) return false;
          const refIso = cand.expectedState === "allowing" ? doc.allowing_at : doc.started_at;
          const bound = cand.expectedState === "allowing" ? HELD_ALLOWING_LOST_MS : HELD_STARTED_LOST_MS;
          const startedAt = refIso !== undefined ? Date.parse(refIso) : Date.parse(doc.held_at);
          if ((Number.isNaN(startedAt) ? now : startedAt) + bound > now) return false;
          await tx.update(live.id, { doc: endedHeldDoc(live.doc, "lost", now), expecting: live.revision });
          await pruneEndedOfAgent(tx, cand.owner, cand.agent, now);
          return true;
        });
        if (did) {
          lost++;
          prunedAgents.add(`${cand.owner}:${cand.agent}`);
        }
      } catch (error) {
        if (error instanceof AtomError && (error.code === "atom.changed" || error.code === "atom.not_found")) continue;
        transientError = true;
        active.set(cand.id, now + maxStepMs);
        log.error(`held.look.failed: ${String(error)}`);
      }
    }

    for (const { owner, agent } of toPrune) {
      if (stopped || prunedAgents.has(`${owner}:${agent}`)) continue;
      ranSelfTx = true;
      try {
        await runSelfTx(async tx => {
          await pruneEndedOfAgent(tx, owner, agent, now);
        });
      } catch (error) {
        if (error instanceof AtomError && (error.code === "atom.changed" || error.code === "atom.not_found")) continue;
        log.error(`held.prune.failed: ${String(error)}`);
      }
    }

    if (!transientError && ranSelfTx) {
      await scan();
    }
    scheduleNext();
    return { expired, lost };
  };

  const runLook = async (): Promise<{ expired: number; lost: number }> => {
    if (stopped) return { expired: 0, lost: 0 };
    clearNudge();
    if (busy) {
      pendingLook = true;
      const current = inFlight;
      return current !== null ? await current : { expired: 0, lost: 0 };
    }
    busy = true;
    const work = (async () => {
      let totalExpired = 0;
      let totalLost = 0;
      try {
        do {
          pendingLook = false;
          const res = await doLook();
          totalExpired += res.expired;
          totalLost += res.lost;
        } while (pendingLook && !stopped);
        return { expired: totalExpired, lost: totalLost };
      } catch (error) {
        if (!stopped) log.error(`held.look.failed: ${String(error)}`);
        return { expired: totalExpired, lost: totalLost };
      } finally {
        busy = false;
      }
    })();
    inFlight = work;
    try {
      return await work;
    } finally {
      if (inFlight === work) inFlight = null;
    }
  };

  const armNudge = () => {
    if (stopped || nudgeTimer !== null) return;
    nudgeTimer = setTimeout(() => {
      nudgeTimer = null;
      void runLook();
    }, 20);
    nudgeTimer.unref();
  };

  const unsub = kernel.onCommit(paths => {
    if (stopped || selfCommits > 0 || heldRootPath === null) return;
    const prefix = `${heldRootPath}/`;
    for (const p of paths) {
      if (p === heldRootPath || p.startsWith(prefix)) {
        armNudge();
        return;
      }
    }
  });

  const ready = (async () => {
    try {
      await scan();
      scheduleNext();
    } catch (error) {
      if (!stopped) log.error(`held.init.failed: ${String(error)}`);
    }
  })();

  return {
    ready,
    get timerCount() {
      return (lookTimer !== null ? 1 : 0) + (nudgeTimer !== null ? 1 : 0);
    },
    now: () => at.now(),
    look: async () => {
      await ready;
      return await runLook();
    },
    notify: () => {
      armNudge();
    },
    stop: async () => {
      stopped = true;
      unsub();
      clearLook();
      clearNudge();
      await Promise.allSettled([ready, ...(inFlight ? [inFlight] : [])]);
    },
    beforeStartRun: at.beforeStartRun,
  };
}
