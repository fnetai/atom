// AG14: waiting held calls formatted for `GET /api/v1/me/asks` and `GET /api/v1/me/asks/:id`.
// Strictly W3-filtered (naming an atom only when the owner may read it, counting only readable
// descendants on delete, omitting pre-update `before` values when the target atom is unreadable),
// bounded in field/value size, and keeping `reason` strictly apart from Atom's own words.

import type { Atom, Id, Json, JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable, SECRET_FOLDERS } from "../atoms";
import { decodeHeldArgs, forEachHeldCall, HELD_REASON_MAX, HELD_SUBTREE_COUNT_CAP, heldCallOf, type HeldAction, type HeldCallDoc, parseHeldDoc } from "./held";
import { agentOf, stoppedAt } from "./kept";

/** Bounds for rendered field/param previews so a single item stays compact and calm in Waiting. */
const PREVIEW_KEYS_MAX = 32;
const PREVIEW_VALUE_CHARS = 256;
const DELETE_ITEMS_SHOWN = 5;

/** Lightweight scan header buffered during `/me/asks` pagination (never holds `args_b64`). */
export interface HeldAskHeader {
  id: Id;
  agentId: Id;
  agentName: string;
  action: HeldAction;
  heldAtMs: number;
  untilMs: number;
}

export interface HeldDeleteBudget {
  pagesLeft: number;
  perItemPages: number;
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

function previewPairs(obj: unknown, omitKeys?: ReadonlySet<string>): { items: Array<{ key: string; value: string }>; more: boolean } {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    return { items: [], more: false };
  }
  const keys = Object.keys(obj as Record<string, unknown>)
    .filter(k => omitKeys === undefined || !omitKeys.has(k))
    .sort();
  const items: Array<{ key: string; value: string }> = [];
  for (const key of keys) {
    if (items.length >= PREVIEW_KEYS_MAX) return { items, more: true };
    items.push({ key: truncateCodePoints(key, 64), value: previewValue((obj as Record<string, unknown>)[key]) });
  }
  return { items, more: false };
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

async function readableRef(kernel: KernelReader, asker: Asker, id: unknown): Promise<{ id: Id; name: string; type: string } | null> {
  if (typeof id !== "string" || id.length === 0) return null;
  const atom = await readable(kernel, asker, await kernel.get(id));
  return atom === null ? null : { id: atom.id, name: atom.name, type: atom.type };
}

async function readableEntryName(kernel: KernelReader, asker: Asker, entryId: unknown): Promise<string | null> {
  if (typeof entryId !== "string" || entryId.length === 0) return null;
  const entryAtom = await readable(kernel, asker, await kernel.get(entryId));
  if (entryAtom === null || entryAtom.parent_id === null) return null;
  const scopeAtom = await kernel.get(entryAtom.parent_id);
  return scopeAtom === null ? null : `${scopeAtom.name}/${entryAtom.name}`;
}

async function secretFolderIds(kernel: KernelReader): Promise<Id[]> {
  const ids: Id[] = [];
  for (const urn of SECRET_FOLDERS) {
    const place = await kernel.placeByUrn(urn);
    if (place !== null) ids.push(place.id);
  }
  return ids;
}

/**
 * AG14: checks whether a waiting held call touches `aboutFilter` (already verified `navigableAbout`
 * by the caller, so matching directly cannot leak unreadable atoms).
 */
async function matchesAbout(kernel: KernelReader, asker: Asker, action: HeldAction, snap: JsonObject, aboutFilter: Id): Promise<boolean> {
  if (action === "create") return snap.parent_id === aboutFilter;
  if (action === "update" || action === "delete") return snap.atom_id === aboutFilter;
  if (action === "move") return snap.atom_id === aboutFilter || snap.from_parent === aboutFilter || snap.to_parent === aboutFilter;
  if (action === "run") {
    if (snap.address_id === aboutFilter) return (await readable(kernel, asker, await kernel.get(aboutFilter))) !== null;
    if (snap.entry_id === aboutFilter) return (await readable(kernel, asker, await kernel.get(aboutFilter))) !== null;
    return false;
  }
  if (action === "message") {
    if (snap.entry_id === aboutFilter) return (await readable(kernel, asker, await kernel.get(aboutFilter))) !== null;
    return false;
  }
  return false;
}

/**
 * AG14: streams the owner's `held/<owner>` folder and collects lightweight waiting headers whose
 * `until > now` and whose agent is still active (`stoppedAt(agent, now) === null`). Never buffers
 * `args_b64`.
 */
export async function collectWaitingHeldHeaders(
  kernel: KernelReader,
  asker: Asker,
  now: number,
  aboutFilter: Id | null,
): Promise<HeldAskHeader[]> {
  const agentCache = new Map<Id, { active: boolean; name: string }>();
  const resolveAgent = async (agentId: Id): Promise<{ active: boolean; name: string }> => {
    const cached = agentCache.get(agentId);
    if (cached !== undefined) return cached;
    const found = await agentOf(kernel, agentId);
    const info =
      found !== null && found.owner.id === asker.user && stoppedAt(found.agent, now) === null
        ? { active: true, name: typeof found.agent.doc.label === "string" ? found.agent.doc.label : found.agent.id }
        : { active: false, name: "" };
    agentCache.set(agentId, info);
    return info;
  };

  const headers: HeldAskHeader[] = [];
  await forEachHeldCall(kernel, asker.user, async (atom, doc) => {
    if (doc.state !== "waiting" || doc.owner !== asker.user) return;
    const untilMs = Date.parse(doc.until);
    if (Number.isNaN(untilMs) || untilMs <= now) return;
    const heldAtMs = Date.parse(doc.held_at);
    if (Number.isNaN(heldAtMs)) return;
    const agent = await resolveAgent(doc.agent);
    if (!agent.active) return;
    if (aboutFilter !== null && !(await matchesAbout(kernel, asker, doc.action, doc.snapshot, aboutFilter))) return;
    headers.push({
      id: atom.id,
      agentId: doc.agent,
      agentName: agent.name,
      action: doc.action,
      heldAtMs,
      untilMs,
    });
  });

  headers.sort((a, b) => {
    if (a.untilMs !== b.untilMs) return a.untilMs - b.untilMs;
    if (a.heldAtMs !== b.heldAtMs) return a.heldAtMs - b.heldAtMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return headers;
}

/**
 * AG14: formats one waiting held call for `GET /api/v1/me/asks` and `GET /api/v1/me/asks/:id`.
 * Decodes `args_b64` only here (returned page items only) and applies strict W3 redaction.
 */
export async function formatHeldAskItem(
  kernel: KernelReader,
  asker: Asker,
  atom: Atom,
  doc: HeldCallDoc,
  agentName: string,
  deleteBudget: HeldDeleteBudget,
  cachedSecrets?: Id[],
): Promise<JsonObject> {
  let args: JsonObject = {};
  try {
    args = decodeHeldArgs(doc);
  } catch {
    args = {};
  }
  const snap = doc.snapshot;
  const touch: JsonObject = {};

  if (doc.action === "create") {
    const parent = await readableRef(kernel, asker, snap.parent_id);
    if (parent !== null) touch.parent = parent;
    const argDoc = typeof args.doc === "object" && args.doc !== null && !Array.isArray(args.doc) ? (args.doc as JsonObject) : null;
    if (argDoc !== null) {
      if (typeof argDoc.name === "string") touch.name = truncateCodePoints(argDoc.name, 255);
      if (typeof argDoc.type === "string") touch.type = truncateCodePoints(argDoc.type, 255);
      const { items, more } = previewPairs(argDoc, new Set(["name", "type"]));
      if (items.length > 0) touch.fields = items;
      if (more) touch.fields_more = true;
    }
    if (args.config !== undefined && args.config !== null) touch.has_config = true;
    if (typeof args.urn === "string" && args.urn.length > 0) touch.urn = truncateCodePoints(args.urn, 255);
  } else if (doc.action === "update") {
    const targetAtom = typeof snap.atom_id === "string" ? await readable(kernel, asker, await kernel.get(snap.atom_id)) : null;
    if (targetAtom !== null) {
      touch.atom = { id: targetAtom.id, name: targetAtom.name, type: targetAtom.type };
    }
    const fields: Array<JsonObject> = [];
    let more = false;
    const pushField = (entry: JsonObject): boolean => {
      if (fields.length >= PREVIEW_KEYS_MAX) {
        more = true;
        return false;
      }
      fields.push(entry);
      return true;
    };

    const nextDoc = typeof args.doc === "object" && args.doc !== null && !Array.isArray(args.doc) ? (args.doc as JsonObject) : null;
    if (nextDoc !== null) {
      if (targetAtom !== null) {
        // W3: owner can read targetAtom -> safe to show before -> after diff of changed keys only.
        const beforeDoc = targetAtom.doc;
        const allKeys = [...new Set([...Object.keys(beforeDoc), ...Object.keys(nextDoc)])].sort();
        for (const key of allKeys) {
          const hasBefore = Object.hasOwn(beforeDoc, key);
          const hasAfter = Object.hasOwn(nextDoc, key);
          if (hasBefore && hasAfter && sameJson(beforeDoc[key], nextDoc[key])) continue;
          const entry: JsonObject = {
            key: truncateCodePoints(key, 64),
            changed: !hasBefore ? "added" : !hasAfter ? "removed" : "changed",
          };
          if (hasBefore) entry.before = previewValue(beforeDoc[key]);
          if (hasAfter) entry.after = previewValue(nextDoc[key]);
          if (!pushField(entry)) break;
        }
      } else {
        // W3: targetAtom is unreadable -> NEVER expose any `before` value or target name!
        const keys = Object.keys(nextDoc).sort();
        for (const key of keys) {
          if (!pushField({ key: truncateCodePoints(key, 64), changed: "changed", after: previewValue(nextDoc[key]) })) break;
        }
      }
    }
    if (args.config !== undefined) {
      if (targetAtom !== null) {
        if (!sameJson(targetAtom.config, args.config)) {
          pushField({
            key: "config",
            changed: targetAtom.config === null ? "added" : args.config === null ? "removed" : "changed",
            ...(targetAtom.config !== null ? { before: previewValue(targetAtom.config) } : {}),
            ...(args.config !== null ? { after: previewValue(args.config) } : {}),
          });
        }
      } else {
        pushField({
          key: "config",
          changed: args.config === null ? "removed" : "changed",
          ...(args.config !== null ? { after: previewValue(args.config) } : {}),
        });
      }
    }
    if (args.urn !== undefined) {
      if (targetAtom !== null) {
        if (targetAtom.urn !== args.urn) {
          pushField({
            key: "urn",
            changed: targetAtom.urn === null ? "added" : args.urn === null ? "removed" : "changed",
            ...(targetAtom.urn !== null ? { before: previewValue(targetAtom.urn) } : {}),
            ...(args.urn !== null ? { after: previewValue(args.urn) } : {}),
          });
        }
      } else {
        pushField({
          key: "urn",
          changed: args.urn === null ? "removed" : "changed",
          ...(args.urn !== null ? { after: previewValue(args.urn) } : {}),
        });
      }
    }
    if (fields.length > 0) touch.fields = fields;
    if (more) touch.fields_more = true;
  } else if (doc.action === "move") {
    const target = await readableRef(kernel, asker, snap.atom_id);
    const from = await readableRef(kernel, asker, snap.from_parent);
    const to = await readableRef(kernel, asker, snap.to_parent);
    if (target !== null) touch.atom = target;
    if (from !== null) touch.from = from;
    if (to !== null) touch.to = to;
  } else if (doc.action === "delete") {
    const target = await readableRef(kernel, asker, snap.atom_id);
    if (target !== null) touch.atom = target;
    // AG14 W3: list up to 5 readable descendants and count ONLY what the owner may read.
    const items: Array<{ id: Id; name: string; type: string }> = [];
    let descendants = 0;
    let more = false;
    if (target !== null && deleteBudget.pagesLeft > 0) {
      const closed = cachedSecrets ?? (await secretFolderIds(kernel));
      let after: string | undefined;
      let itemPages = deleteBudget.perItemPages;
      while (itemPages > 0 && deleteBudget.pagesLeft > 0) {
        itemPages--;
        deleteBudget.pagesLeft--;
        const page = await kernel.subtreeAs(asker.user, "atom.get", target.id, { limit: 1000, ...(after ? { after } : {}) }, undefined, closed);
        for (const a of page.atoms) {
          if (a.id === target.id) continue;
          if (descendants >= HELD_SUBTREE_COUNT_CAP) {
            more = true;
            break;
          }
          if (items.length < DELETE_ITEMS_SHOWN) items.push({ id: a.id, name: a.name, type: a.type });
          descendants++;
        }
        if (more) break;
        if (page.next === null) break;
        if (itemPages <= 0 || deleteBudget.pagesLeft <= 0) {
          more = true;
          break;
        }
        after = page.next;
      }
    } else if (target !== null && deleteBudget.pagesLeft <= 0) {
      more = true;
    }
    touch.items = items;
    touch.descendants = descendants;
    if (more) touch.descendants_more = true;
  } else if (doc.action === "run") {
    if (typeof snap.flow === "string") touch.flow = snap.flow;
    if (typeof snap.version === "string") touch.version = snap.version;
    const entry = await readableEntryName(kernel, asker, snap.entry_id);
    if (entry !== null) touch.entry = entry;
    const { items, more } = previewPairs(args.params);
    if (items.length > 0) touch.params = items;
    if (more) touch.params_more = true;
  } else if (doc.action === "message") {
    if (typeof snap.run_id === "string") touch.run_id = snap.run_id;
    if (typeof snap.flow === "string") touch.flow = snap.flow;
    if (typeof snap.version === "string") touch.version = snap.version;
    const entry = await readableEntryName(kernel, asker, snap.entry_id);
    if (entry !== null) touch.entry = entry;
    if (typeof args.name === "string") touch.name = truncateCodePoints(args.name, 64);
    // SECURITY: NEVER expose `args.key_digest`!
    if (args.data !== undefined) {
      if (typeof args.data === "object" && args.data !== null && !Array.isArray(args.data)) {
        const { items, more } = previewPairs(args.data);
        if (items.length > 0) touch.data = items;
        if (more) touch.data_more = true;
      } else {
        touch.data_text = previewValue(args.data);
      }
    }
  }

  return {
    kind: "held_call",
    id: atom.id,
    action: doc.action,
    agent: { id: doc.agent, name: agentName },
    held_at: doc.held_at,
    until: doc.until,
    needs_proof: doc.action === "delete",
    ...(doc.reason !== undefined ? { reason: truncateCodePoints(doc.reason, HELD_REASON_MAX) } : {}),
    touch,
  };
}

/**
 * AG14: single waiting held-call lookup for `GET /api/v1/me/asks/:id`. Returns `null` (404) if
 * missing, foreign, ended, expired, or its agent is stopped/lapsed.
 */
export async function getWaitingHeldAsk(
  kernel: KernelReader,
  asker: Asker,
  id: Id,
  now: number,
): Promise<JsonObject | null> {
  const found = await heldCallOf(kernel, id);
  if (found === null || found.owner !== asker.user || found.doc.state !== "waiting") return null;
  const untilMs = Date.parse(found.doc.until);
  if (Number.isNaN(untilMs) || untilMs <= now) return null;
  if (stoppedAt(found.agent, now) !== null) return null;
  const agentName = typeof found.agent.doc.label === "string" ? found.agent.doc.label : found.agent.id;
  return await formatHeldAskItem(kernel, asker, found.atom, found.doc, agentName, { pagesLeft: 11, perItemPages: 11 });
}

export type HeldAskPayload = Json;
