// AG13: `GET /api/v1/activity/agents` and `GET /api/v1/activity/agents/:id` — session-only
// operational view of agents' 30-day changes, held calls, and approximate daily read counts.
// Shown to anyone who has an agent (their own agents) and to active administrators (every agent).
// Strictly W3-filtered per viewer; admins viewing another's agent NEVER receive held-call
// arguments, params, fields, or reasons, and raw `was_doc`/`was_config`/`was_urn` are NEVER
// returned over HTTP.

import { AtomError, NAME_LIMIT, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type {
  AgentTrailEntry,
  AgentTrailLimits,
  AgentTrailUsage,
  Kernel,
  KernelReader,
} from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable, SECRET_FOLDERS, type AskerOf } from "../atoms";
import { lastUsed } from "../agents/agents";
import { forEachHeldCall, type HeldCallDoc } from "../agents/held";
import { formatHeldAskItem } from "../agents/held-asks";
import { agentOf, agentsOf, stoppedAt } from "../agents/kept";
import { canPutBackTrailEntry } from "../agents/put-back";
import { readsSinceDay, type AgentReads } from "../agents/reads";
import { compareNamesWithId } from "../../shared/sort-key";
import { iso } from "../store/folders";
import { answer, type Handler } from "../serve";
import { createBudgetedAccess, isActiveAdministrator, type BudgetedAccess } from "./access";

export const AGENT_CHANGES_PAGE_DEFAULT = 50;
export const AGENT_CHANGES_PAGE_LIMIT = 100;
export const AGENT_HELD_PAGE_DEFAULT = 100;
export const AGENT_HELD_PAGE_LIMIT = 100;
const LOOKUPS_AT_MOST = 1_000;
const PREVIEW_KEYS_MAX = 32;
const PREVIEW_VALUE_CHARS = 256;

export interface AgentsActivityDeps {
  kernel: Kernel;
  askerOf: AskerOf;
  now(): number;
  agentReads?: AgentReads;
  agentTrailLimits?: AgentTrailLimits;
}

function requireSession(asker: Asker): void {
  if (asker.how !== "session") throw new AtomError("session.unknown");
}

function parseLimit(raw: string | null, fallback: number, max: number, label: string): number {
  if (raw === null) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new AtomError("page.invalid", `${label}: 1 to ${max}`);
  const n = Number(raw);
  if (n < 1 || n > max) throw new AtomError("page.invalid", `${label}: 1 to ${max}`);
  return n;
}

function parseSeqCursor(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  if (!/^[1-9][0-9]{0,15}$/.test(raw)) throw new AtomError("page.invalid", "changes_after: invalid cursor");
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new AtomError("page.invalid", "changes_after: invalid cursor");
  return n;
}

function truncateCodePoints(text: string, max: number): string {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (count >= max) return `${text.slice(0, i)}…`;
    count++;
    i += step;
  }
  return text;
}

function previewValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return truncateCodePoints(value, PREVIEW_VALUE_CHARS);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return truncateCodePoints(JSON.stringify(value), PREVIEW_VALUE_CHARS);
  } catch {
    return "";
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * AG13, W3: bounded diff preview of what `put-back` will change on `live`, computed strictly
 * for the owner when the owner currently holds `atom.get` on `live` and `can_put_back` is true.
 * Never returns raw `was_doc`/`was_config`/`was_urn`.
 */
function putBackDiffPreview(
  entry: AgentTrailEntry,
  live: Atom,
): { fields: JsonObject[]; more: boolean } {
  if (entry.wasDoc === null) return { fields: [], more: false };
  let wasDoc: JsonObject;
  let wasConfig: JsonObject | null;
  try {
    wasDoc = JSON.parse(entry.wasDoc) as JsonObject;
    wasConfig = entry.wasConfig === null ? null : (JSON.parse(entry.wasConfig) as JsonObject);
  } catch {
    return { fields: [], more: false };
  }

  const fields: JsonObject[] = [];
  let more = false;
  const push = (item: JsonObject): boolean => {
    if (fields.length >= PREVIEW_KEYS_MAX) {
      more = true;
      return false;
    }
    fields.push(item);
    return true;
  };

  const keys = [...new Set([...Object.keys(wasDoc), ...Object.keys(live.doc)])].sort();
  for (const key of keys) {
    const hasWas = Object.hasOwn(wasDoc, key);
    const hasNow = Object.hasOwn(live.doc, key);
    if (hasWas && hasNow && sameJson(wasDoc[key], live.doc[key])) continue;
    const item: JsonObject = {
      key: truncateCodePoints(key, 64),
      changed: !hasWas ? "added" : !hasNow ? "removed" : "changed",
    };
    if (hasWas) item.before = previewValue(wasDoc[key]);
    if (hasNow) item.after = previewValue(live.doc[key]);
    if (!push(item)) break;
  }

  if (!more && !sameJson(wasConfig, live.config)) {
    push({
      key: "config",
      changed: wasConfig === null ? "added" : live.config === null ? "removed" : "changed",
      ...(wasConfig !== null ? { before: previewValue(wasConfig) } : {}),
      ...(live.config !== null ? { after: previewValue(live.config) } : {}),
    });
  }

  if (!more && entry.wasUrn !== live.urn) {
    push({
      key: "urn",
      changed: entry.wasUrn === null ? "added" : live.urn === null ? "removed" : "changed",
      ...(entry.wasUrn !== null ? { before: previewValue(entry.wasUrn) } : {}),
      ...(live.urn !== null ? { after: previewValue(live.urn) } : {}),
    });
  }

  return { fields, more };
}

async function readableAtomSummary(
  tx: KernelReader,
  asker: Asker,
  access: BudgetedAccess,
  atomId: unknown,
): Promise<{ atom: Atom; summary: JsonObject } | null> {
  if (typeof atomId !== "string" || atomId.length === 0) return null;
  const live = await readable(tx, asker, await tx.get(atomId));
  if (live === null) return null;
  const place = await access.getPlace(live.id);
  const openable = place !== null && (await access.isOpenable(place, false)) === true;
  return {
    atom: live,
    summary: { id: live.id, name: live.name, type: live.type, openable },
  };
}

function effectiveHeldState(doc: HeldCallDoc, now: number, agentActive = true): { state: HeldCallDoc["state"]; outcome?: HeldCallDoc["outcome"] } {
  if (doc.state === "waiting") {
    const untilMs = Date.parse(doc.until);
    if (!Number.isNaN(untilMs) && untilMs <= now) {
      return { state: "ended", outcome: "expired" };
    }
    if (!agentActive) {
      return { state: "ended", outcome: "not_allowed" };
    }
  }
  return { state: doc.state, ...(doc.outcome !== undefined ? { outcome: doc.outcome } : {}) };
}

async function countWaitingByAgent(tx: KernelReader, ownerId: Id, activeAgentIds: ReadonlySet<Id>, now: number): Promise<Map<Id, number>> {
  const counts = new Map<Id, number>();
  if (activeAgentIds.size === 0) return counts;
  await forEachHeldCall(tx, ownerId, (_atom, doc) => {
    if (doc.state !== "waiting" || !activeAgentIds.has(doc.agent)) return;
    const untilMs = Date.parse(doc.until);
    if (Number.isNaN(untilMs) || untilMs <= now) return;
    counts.set(doc.agent, (counts.get(doc.agent) ?? 0) + 1);
  });
  return counts;
}

function formatTrailUsage(usage: AgentTrailUsage): JsonObject {
  return {
    count: usage.count,
    count_limit: usage.countLimit,
    bytes: usage.bytes,
    bytes_limit: usage.bytesLimit,
    full: usage.full,
  };
}

/** AG13: `GET /api/v1/activity/agents`. */
export function listActivityAgents(at: AgentsActivityDeps): Handler {
  return async req => {
    const asker = await at.askerOf(req);
    requireSession(asker);

    const body = await at.kernel.reading(async tx => {
      const now = at.now();
      const sinceDay = readsSinceDay(now);
      const admin = await isActiveAdministrator(tx, asker);

      const entries: Array<{ agent: Atom; ownerId: Id; ownerName: string | null; isOwner: boolean }> = [];
      if (admin) {
        const folder = await tx.byUrn("agents");
        let after: string | undefined;
        do {
          const page = folder === null ? { atoms: [], next: null } : await tx.children(folder.id, { limit: 1000, after });
          for (const ownerFolder of page.atoms) {
            const ownerAtom = await tx.get(ownerFolder.name);
            const ownerName = ownerAtom?.name ?? null;
            for (const agent of await agentsOf(tx, ownerFolder.name)) {
              entries.push({ agent, ownerId: ownerFolder.name, ownerName, isOwner: ownerFolder.name === asker.user });
            }
          }
          after = page.next ?? undefined;
        } while (after !== undefined);
      } else {
        const ownAgents = await agentsOf(tx, asker.user);
        if (ownAgents.length === 0) {
          throw new AtomError("permission.denied", "atom.get");
        }
        const ownerAtom = await tx.get(asker.user);
        const ownerName = ownerAtom?.name ?? null;
        for (const agent of ownAgents) {
          entries.push({ agent, ownerId: asker.user, ownerName, isOwner: true });
        }
      }

      const ownerFilter = admin ? null : asker.user;
      const trailCounts = await tx.agentTrailCountsByAgent(ownerFilter, now);
      const storedReads = await tx.agentReadTotalsByAgent(ownerFilter, sinceDay);
      const pendingReads = at.agentReads?.pendingTotals(ownerFilter, sinceDay) ?? new Map<Id, number>();

      // Group active agents by owner to count waiting held calls in one scan per owner.
      const activeByOwner = new Map<Id, Set<Id>>();
      for (const e of entries) {
        if (stoppedAt(e.agent, now) === null) {
          let set = activeByOwner.get(e.ownerId);
          if (set === undefined) {
            set = new Set();
            activeByOwner.set(e.ownerId, set);
          }
          set.add(e.agent.id);
        }
      }
      const waitingByAgent = new Map<Id, number>();
      for (const [ownerId, activeIds] of activeByOwner) {
        const counts = await countWaitingByAgent(tx, ownerId, activeIds, now);
        for (const [agentId, n] of counts) waitingByAgent.set(agentId, n);
      }

      const agentsOut: JsonObject[] = [];
      for (const { agent, ownerId, ownerName, isOwner } of entries) {
        const stopped = stoppedAt(agent, now);
        const reads30d = (storedReads.get(agent.id) ?? 0) + (pendingReads.get(agent.id) ?? 0);
        agentsOut.push({
          id: agent.id,
          name: typeof agent.doc.label === "string" ? agent.doc.label : agent.id,
          ...(isOwner ? { description: typeof agent.doc.description === "string" ? agent.doc.description : null } : {}),
          owner: { id: ownerId, name: ownerName },
          is_owner: isOwner,
          stopped: stopped === null ? null : iso(stopped),
          until: typeof agent.doc.until === "string" ? agent.doc.until : null,
          used: await lastUsed(tx, ownerId, agent.id),
          changes_30d: trailCounts.get(agent.id)?.count ?? 0,
          waiting_count: waitingByAgent.get(agent.id) ?? 0,
          reads_30d: reads30d,
        });
      }

      // Sort active agents with most recent activity first, then by name (H14 + id tie-break).
      agentsOut.sort((a, b) => {
        const au = typeof a.used === "string" ? a.used : "";
        const bu = typeof b.used === "string" ? b.used : "";
        if (au !== bu) return au < bu ? 1 : -1;
        return compareNamesWithId({ name: String(a.name), id: String(a.id) }, { name: String(b.name), id: String(b.id) });
      });

      const ownUsage = await tx.agentTrailUsage(asker.user, now, at.agentTrailLimits);
      return {
        agents: agentsOut,
        reads_approximate: true,
        trail_usage: formatTrailUsage(ownUsage),
        can_see_processes: admin,
      };
    });

    return answer(body);
  };
}

/** AG13: `GET /api/v1/activity/agents/:id`. */
export function getActivityAgent(at: AgentsActivityDeps): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    requireSession(asker);

    // Validate query parameters before touching the store (zero W3 oracle).
    const query = new URL(req.url).searchParams;
    const changesLimit = parseLimit(query.get("changes_limit"), AGENT_CHANGES_PAGE_DEFAULT, AGENT_CHANGES_PAGE_LIMIT, "changes_limit");
    const changesAfter = parseSeqCursor(query.get("changes_after"));
    const heldLimit = parseLimit(query.get("held_limit"), AGENT_HELD_PAGE_DEFAULT, AGENT_HELD_PAGE_LIMIT, "held_limit");

    const id = params.id!;
    if (id === "" || !id.isWellFormed() || Buffer.byteLength(id, "utf8") > NAME_LIMIT) {
      throw new AtomError("atom.not_found");
    }

    const body = await at.kernel.reading(async tx => {
      const now = at.now();
      const sinceDay = readsSinceDay(now);
      const found = await agentOf(tx, id);
      const admin = await isActiveAdministrator(tx, asker);
      const isOwner = found !== null && found.owner.id === asker.user;
      if (found === null || (!isOwner && !admin)) {
        throw new AtomError("atom.not_found");
      }

      const { agent, owner } = found;
      const access = await createBudgetedAccess(tx, asker, LOOKUPS_AT_MOST);
      const agentName = typeof agent.doc.label === "string" ? agent.doc.label : agent.id;

      // 1. Paginated 30-day changes (newest first), W3-filtered per viewer.
      const trailPage = await tx.listAgentTrail(agent.id, now, { limit: changesLimit, ...(changesAfter !== undefined ? { afterSeq: changesAfter } : {}) });
      const changesOut: JsonObject[] = [];
      for (const entry of trailPage.entries) {
        const resolved = await readableAtomSummary(tx, asker, access, entry.atomId);
        const canPutBack = isOwner && resolved !== null && (await canPutBackTrailEntry(tx, entry, resolved.atom));

        const item: JsonObject = {
          id: String(entry.seq),
          kind: entry.kind,
          at: entry.at,
          allowed_by_owner: entry.allowedBy !== null,
          atom: resolved === null ? null : resolved.summary,
          can_put_back: canPutBack,
        };

        if (entry.kind === "moved" && entry.fromParent !== null) {
          const fromResolved = await readableAtomSummary(tx, asker, access, entry.fromParent);
          if (fromResolved !== null) item.from_parent = fromResolved.summary;
        }
        if (entry.kind === "removed" && isOwner && entry.atoms !== null) {
          item.count = entry.atoms;
        }
        // AG13, W3: bounded diff preview strictly for the owner when the live atom is readable and restorable.
        if (canPutBack && resolved !== null) {
          const { fields, more } = putBackDiffPreview(entry, resolved.atom);
          if (fields.length > 0) item.fields = fields;
          if (more) item.fields_more = true;
        }
        changesOut.push(item);
      }

      // 2. Held calls for this agent (newest first), strictly redacted for non-owner admins.
      const heldRaw: Array<{ atom: Atom; doc: HeldCallDoc; heldAtMs: number }> = [];
      await forEachHeldCall(tx, owner.id, (atom, doc) => {
        if (doc.agent !== agent.id) return;
        const heldAtMs = Date.parse(doc.held_at);
        heldRaw.push({ atom, doc, heldAtMs: Number.isNaN(heldAtMs) ? 0 : heldAtMs });
      });
      heldRaw.sort((a, b) => {
        if (a.heldAtMs !== b.heldAtMs) return b.heldAtMs - a.heldAtMs;
        return a.atom.id < b.atom.id ? 1 : a.atom.id > b.atom.id ? -1 : 0;
      });

      const agentActive = stoppedAt(agent, now) === null;
      let waitingCount = 0;
      for (const { doc } of heldRaw) {
        if (agentActive && effectiveHeldState(doc, now).state === "waiting") waitingCount++;
      }

      const secretIds: Id[] = [];
      if (isOwner && heldRaw.length > 0) {
        for (const urn of SECRET_FOLDERS) {
          const place = await tx.placeByUrn(urn);
          if (place !== null) secretIds.push(place.id);
        }
      }
      const deleteBudget = { pagesLeft: 60, perItemPages: 2 };
      const heldOut: JsonObject[] = [];
      for (const { atom, doc } of heldRaw.slice(0, heldLimit)) {
        const eff = effectiveHeldState(doc, now, agentActive);
        if (isOwner) {
          const formatted = await formatHeldAskItem(tx, asker, atom, doc, agentName, deleteBudget, secretIds);
          const item: JsonObject = {
            id: atom.id,
            action: doc.action,
            state: eff.state,
            ...(eff.outcome !== undefined ? { outcome: eff.outcome } : {}),
            ...(eff.state === "ended" && doc.failure !== undefined ? { failure: doc.failure } : {}),
            held_at: doc.held_at,
            ...(eff.state === "waiting" ? { until: doc.until, needs_proof: doc.action === "delete" } : {}),
            ...(doc.ended_at !== undefined ? { ended_at: doc.ended_at } : {}),
            ...(formatted.reason !== undefined ? { reason: formatted.reason } : {}),
            ...(formatted.touch !== undefined ? { touch: formatted.touch } : {}),
          };
          heldOut.push(item);
        } else {
          // AG13: admin viewing another's agent gets strictly action, W3-checked atom summary, state/outcome, and timestamps.
          // ZERO args, ZERO params, ZERO fields, ZERO touch, ZERO reason, ZERO failure details.
          const snap = doc.snapshot;
          let targetId: unknown = null;
          if (doc.action === "create") targetId = snap.parent_id;
          else if (doc.action === "update" || doc.action === "move" || doc.action === "delete") targetId = snap.atom_id;
          else if (doc.action === "run") targetId = snap.address_id ?? snap.entry_id;
          const resolved = await readableAtomSummary(tx, asker, access, targetId);
          heldOut.push({
            id: atom.id,
            action: doc.action,
            state: eff.state,
            ...(eff.outcome !== undefined ? { outcome: eff.outcome } : {}),
            held_at: doc.held_at,
            ...(doc.ended_at !== undefined ? { ended_at: doc.ended_at } : {}),
            atom: resolved === null ? null : resolved.summary,
          });
        }
      }

      // 3. Approximate daily read counts over the last 30 days (persisted + live unflushed delta on this Atom).
      const storedDays = await tx.listAgentReads(agent.id, sinceDay);
      const mergedDays = new Map<string, number>();
      for (const row of storedDays) mergedDays.set(row.day, row.count);
      const pendingDays = at.agentReads?.pendingFor(agent.id, sinceDay);
      if (pendingDays !== undefined) {
        for (const [day, count] of pendingDays) {
          mergedDays.set(day, (mergedDays.get(day) ?? 0) + count);
        }
      }
      const reads = [...mergedDays.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([day, count]) => ({ day, count }));
      const readsTotal = reads.reduce((sum, r) => sum + r.count, 0);

      const trailCounts = await tx.agentTrailCountsByAgent(owner.id, now);
      const stopped = stoppedAt(agent, now);

      return {
        agent: {
          id: agent.id,
          name: agentName,
          ...(isOwner ? { description: typeof agent.doc.description === "string" ? agent.doc.description : null } : {}),
          owner: { id: owner.id, name: owner.name },
          is_owner: isOwner,
          stopped: stopped === null ? null : iso(stopped),
          until: typeof agent.doc.until === "string" ? agent.doc.until : null,
          used: await lastUsed(tx, owner.id, agent.id),
          changes_30d: trailCounts.get(agent.id)?.count ?? 0,
          waiting_count: waitingCount,
          reads_30d: readsTotal,
        },
        changes: changesOut,
        changes_next: trailPage.nextSeq === null ? null : String(trailPage.nextSeq),
        held_calls: heldOut,
        reads,
        reads_approximate: true,
        trail_usage: isOwner ? formatTrailUsage(await tx.agentTrailUsage(owner.id, now, at.agentTrailLimits)) : null,
      };
    });

    return answer(body);
  };
}
