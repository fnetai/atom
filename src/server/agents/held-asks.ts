// AG14: waiting held calls formatted for `GET /api/v1/me/asks` and `GET /api/v1/me/asks/:id`.
// Strictly W3-filtered (naming an atom only when the owner may read it, counting only readable
// descendants on delete, omitting pre-update `before` values when the target atom is unreadable),
// bounded in field/value size, and keeping `reason` strictly apart from Atom's own words.

import type { Atom, Id, Json, JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable, SECRET_FOLDERS } from "../atoms";
import { decodeHeldArgs, forEachHeldCall, HELD_ARGS_BYTES_MAX, HELD_REASON_MAX, HELD_SUBTREE_COUNT_CAP, heldCallOf, type HeldAction, type HeldCallDoc, parseHeldDoc } from "./held";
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

function valueKind(value: unknown): "null" | "number" | "boolean" | "object" | undefined {
  if (typeof value === "string") return undefined;
  if (value === null) return "null";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "object";
}

function previewValue(value: unknown, full = false): string {
  if (value === null) return "null";
  if (typeof value === "string") return full ? value : truncateCodePoints(value, PREVIEW_VALUE_CHARS);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    const encoded = JSON.stringify(value);
    return full ? encoded : truncateCodePoints(encoded, PREVIEW_VALUE_CHARS);
  } catch {
    return "";
  }
}

function previewPairs(obj: unknown, omitKeys?: ReadonlySet<string>, full = false): { items: Array<{ key: string; value: string }>; more: boolean } {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    return { items: [], more: false };
  }
  const keys = Object.keys(obj as Record<string, unknown>).filter(k => omitKeys === undefined || !omitKeys.has(k));
  const items: Array<{ key: string; value: string }> = [];
  for (const key of keys) {
    if (!full && items.length >= PREVIEW_KEYS_MAX) return { items, more: true };
    items.push({ key: full ? key : truncateCodePoints(key, 64), value: previewValue((obj as Record<string, unknown>)[key], full) });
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

async function readableAtom(kernel: KernelReader, asker: Asker, id: unknown): Promise<Atom | null> {
  if (typeof id !== "string" || id.length === 0) return null;
  return await readable(kernel, asker, await kernel.get(id));
}

function atomRef(atom: Atom): { id: Id; name: string; type: string } {
  return { id: atom.id, name: atom.name, type: atom.type };
}

/** W3: walks ancestors up to (not including) `userdirs`, flagging truncation when any ancestor is unreadable. */
async function readablePath(
  kernel: KernelReader,
  asker: Asker,
  startId: Id | null,
): Promise<{ steps: Array<{ id: Id; name: string; type: string }>; truncated: boolean }> {
  const steps: Array<{ id: Id; name: string; type: string }> = [];
  const seen = new Set<Id>();
  let cur = startId;
  let truncated = false;
  for (let hop = 0; hop < 64 && cur !== null; hop++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const raw = await kernel.get(cur);
    if (raw === null || raw.urn === "userdirs") break;
    const atom = await readable(kernel, asker, raw);
    if (atom === null) {
      truncated = true;
      break;
    }
    steps.push(atomRef(atom));
    cur = atom.parent_id;
  }
  steps.reverse();
  return { steps, truncated };
}

async function readableEntryName(kernel: KernelReader, asker: Asker, entryId: unknown): Promise<string | null> {
  if (typeof entryId !== "string" || entryId.length === 0) return null;
  const entryAtom = await readable(kernel, asker, await kernel.get(entryId));
  if (entryAtom === null || entryAtom.parent_id === null) return null;
  const scopeAtom = await readable(kernel, asker, await kernel.get(entryAtom.parent_id));
  return scopeAtom === null ? entryAtom.name : `${scopeAtom.name}/${entryAtom.name}`;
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
  opts?: { full?: boolean },
): Promise<JsonObject> {
  const full = opts?.full === true;
  let args: JsonObject = {};
  let argsUnreadable = false;
  try {
    args = decodeHeldArgs(doc);
  } catch {
    args = {};
    argsUnreadable = true;
  }
  const snap = doc.snapshot;
  const touch: JsonObject = {};
  if (argsUnreadable) touch.args_unreadable = true;
  let parentAtom: Atom | null = null;
  let sourceAtom: Atom | null = null;
  let targetAtom: Atom | null = null;
  let fromAtom: Atom | null = null;
  let toAtom: Atom | null = null;
  let entry: string | null = null;

  const countReadableSubtree = async (rootId: Id, collectItems: boolean) => {
    const items: Array<{ id: Id; name: string; type: string }> = [];
    let descendants = 0;
    let more = false;
    if (deleteBudget.pagesLeft > 0) {
      const closed = cachedSecrets ?? (await secretFolderIds(kernel));
      let after: string | undefined;
      let itemPages = deleteBudget.perItemPages;
      while (itemPages > 0 && deleteBudget.pagesLeft > 0) {
        itemPages--;
        deleteBudget.pagesLeft--;
        const page = await kernel.subtreeAs(asker.user, "atom.get", rootId, { limit: 1000, ...(after ? { after } : {}) }, undefined, closed);
        for (const a of page.atoms) {
          if (a.id === rootId) continue;
          if (descendants >= HELD_SUBTREE_COUNT_CAP) {
            more = true;
            break;
          }
          if (collectItems && items.length < DELETE_ITEMS_SHOWN) items.push(atomRef(a));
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
    } else {
      more = true;
    }
    return { items, descendants, more };
  };

  if (doc.action === "create") {
    const isCopy = typeof args.copy_from === "string" || typeof snap.source_id === "string";
    parentAtom = await readableAtom(kernel, asker, snap.parent_id);
    if (parentAtom !== null) {
      touch.parent = atomRef(parentAtom);
      const anc = await readablePath(kernel, asker, parentAtom.parent_id);
      touch.path = [...anc.steps, atomRef(parentAtom)];
      if (anc.truncated) touch.path_more = true;
    }
    if (isCopy) {
      touch.copy = true;
      if (typeof args.name === "string" && args.name.length > 0) touch.name = full ? args.name : truncateCodePoints(args.name, 255);
      sourceAtom = await readableAtom(kernel, asker, snap.source_id ?? args.copy_from);
      if (sourceAtom !== null) {
        touch.source = atomRef(sourceAtom);
        const srcAnc = await readablePath(kernel, asker, sourceAtom.parent_id);
        if (srcAnc.steps.length > 0) touch.source_path = srcAnc.steps;
        if (srcAnc.truncated) touch.source_path_more = true;
        const { descendants, more } = await countReadableSubtree(sourceAtom.id, false);
        touch.descendants = descendants;
        if (more) touch.descendants_more = true;
      }
    }
    const argDoc = typeof args.doc === "object" && args.doc !== null && !Array.isArray(args.doc) ? (args.doc as JsonObject) : null;
    if (argDoc !== null) {
      if (typeof argDoc.name === "string") touch.name = full ? argDoc.name : truncateCodePoints(argDoc.name, 255);
      if (typeof argDoc.type === "string") touch.type = full ? argDoc.type : truncateCodePoints(argDoc.type, 255);
      const { items, more } = previewPairs(argDoc, new Set(["name", "type"]), full);
      if (items.length > 0) touch.fields = items;
      if (more) touch.fields_more = true;
    }
    if (args.config !== undefined && args.config !== null) touch.has_config = true;
    if (typeof args.urn === "string" && args.urn.length > 0) touch.urn = full ? args.urn : truncateCodePoints(args.urn, 255);
  } else if (doc.action === "update") {
    targetAtom = await readableAtom(kernel, asker, snap.atom_id);
    if (targetAtom !== null) {
      touch.atom = atomRef(targetAtom);
      const path = await readablePath(kernel, asker, targetAtom.parent_id);
      if (path.steps.length > 0) touch.path = path.steps;
      if (path.truncated) touch.path_more = true;
    }
    const fields: Array<JsonObject> = [];
    let more = false;
    const pushField = (entryObj: JsonObject): boolean => {
      if (!full && fields.length >= PREVIEW_KEYS_MAX) {
        more = true;
        return false;
      }
      fields.push(entryObj);
      return true;
    };

    const nextDoc = typeof args.doc === "object" && args.doc !== null && !Array.isArray(args.doc) ? (args.doc as JsonObject) : null;
    if (nextDoc !== null) {
      if (targetAtom !== null) {
        // W3: owner can read targetAtom -> safe to show before -> after diff of changed keys only.
        const beforeDoc = targetAtom.doc;
        const allKeys = [...new Set([...Object.keys(nextDoc), ...Object.keys(beforeDoc)])];
        for (const key of allKeys) {
          const hasBefore = Object.hasOwn(beforeDoc, key);
          const hasAfter = Object.hasOwn(nextDoc, key);
          if (hasBefore && hasAfter && sameJson(beforeDoc[key], nextDoc[key])) continue;
          const entryObj: JsonObject = {
            key: full ? key : truncateCodePoints(key, 64),
            changed: !hasBefore ? "added" : !hasAfter ? "removed" : "changed",
          };
          if (hasBefore) {
            entryObj.before = previewValue(beforeDoc[key], full);
            const bk = valueKind(beforeDoc[key]);
            if (bk !== undefined) entryObj.before_type = bk;
          }
          if (hasAfter) {
            entryObj.after = previewValue(nextDoc[key], full);
            const ak = valueKind(nextDoc[key]);
            if (ak !== undefined) entryObj.after_type = ak;
          }
          if (!pushField(entryObj)) break;
        }
      } else {
        // W3: targetAtom is unreadable -> NEVER expose any `before` value or target name!
        const keys = Object.keys(nextDoc);
        for (const key of keys) {
          const ak = valueKind(nextDoc[key]);
          if (
            !pushField({
              key: full ? key : truncateCodePoints(key, 64),
              changed: "changed",
              after: previewValue(nextDoc[key], full),
              ...(ak !== undefined ? { after_type: ak } : {}),
            })
          )
            break;
        }
      }
    }
    if (args.config !== undefined) {
      if (targetAtom !== null) {
        if (!sameJson(targetAtom.config, args.config)) {
          const bk = valueKind(targetAtom.config);
          const ak = valueKind(args.config);
          pushField({
            key: "config",
            changed: targetAtom.config === null ? "added" : args.config === null ? "removed" : "changed",
            ...(targetAtom.config !== null ? { before: previewValue(targetAtom.config, full), ...(bk !== undefined ? { before_type: bk } : {}) } : {}),
            ...(args.config !== null ? { after: previewValue(args.config, full), ...(ak !== undefined ? { after_type: ak } : {}) } : {}),
          });
        }
      } else {
        const ak = valueKind(args.config);
        pushField({
          key: "config",
          changed: args.config === null ? "removed" : "changed",
          ...(args.config !== null ? { after: previewValue(args.config, full), ...(ak !== undefined ? { after_type: ak } : {}) } : {}),
        });
      }
    }
    if (args.urn !== undefined) {
      if (targetAtom !== null) {
        if (targetAtom.urn !== args.urn) {
          pushField({
            key: "urn",
            changed: targetAtom.urn === null ? "added" : args.urn === null ? "removed" : "changed",
            ...(targetAtom.urn !== null ? { before: previewValue(targetAtom.urn, full) } : {}),
            ...(args.urn !== null ? { after: previewValue(args.urn, full) } : {}),
          });
        }
      } else {
        pushField({
          key: "urn",
          changed: args.urn === null ? "removed" : "changed",
          ...(args.urn !== null ? { after: previewValue(args.urn, full) } : {}),
        });
      }
    }
    if (fields.length > 0) touch.fields = fields;
    if (more) touch.fields_more = true;
  } else if (doc.action === "move") {
    targetAtom = await readableAtom(kernel, asker, snap.atom_id);
    fromAtom = await readableAtom(kernel, asker, snap.from_parent);
    toAtom = await readableAtom(kernel, asker, snap.to_parent);
    const hasMoveCount = snap.descendants !== undefined && snap.newest_change !== undefined;
    if (targetAtom !== null) {
      touch.atom = atomRef(targetAtom);
      const path = await readablePath(kernel, asker, targetAtom.parent_id);
      if (path.steps.length > 0) touch.path = path.steps;
      if (path.truncated) touch.path_more = true;
      if (!hasMoveCount) {
        touch.descendants_uncounted = true;
      } else {
        const { descendants, more } = await countReadableSubtree(targetAtom.id, false);
        touch.descendants = descendants;
        if (more) touch.descendants_more = true;
        if (!more) {
          const liveSummary = await kernel.subtreeSummary(targetAtom.id, HELD_SUBTREE_COUNT_CAP);
          if (liveSummary !== null && (liveSummary.more || liveSummary.count - 1 > descendants)) touch.descendants_hidden = true;
        }
      }
    }
    if (fromAtom !== null) {
      touch.from = atomRef(fromAtom);
      const fromAnc = await readablePath(kernel, asker, fromAtom.parent_id);
      touch.from_path = [...fromAnc.steps, atomRef(fromAtom)];
      if (fromAnc.truncated) touch.from_path_more = true;
    }
    if (toAtom !== null) {
      touch.to = atomRef(toAtom);
      const toAnc = await readablePath(kernel, asker, toAtom.parent_id);
      touch.to_path = [...toAnc.steps, atomRef(toAtom)];
      if (toAnc.truncated) touch.to_path_more = true;
    }
  } else if (doc.action === "delete") {
    targetAtom = await readableAtom(kernel, asker, snap.atom_id);
    if (targetAtom !== null) {
      touch.atom = atomRef(targetAtom);
      const path = await readablePath(kernel, asker, targetAtom.parent_id);
      if (path.steps.length > 0) touch.path = path.steps;
      if (path.truncated) touch.path_more = true;
    }
    // AG14 W3: list up to 5 readable descendants and count ONLY what the owner may read.
    if (targetAtom !== null) {
      const { items, descendants, more } = await countReadableSubtree(targetAtom.id, true);
      touch.items = items;
      touch.descendants = descendants;
      if (more) touch.descendants_more = true;
    } else {
      touch.items = [];
      touch.descendants = 0;
    }
  } else if (doc.action === "run") {
    if (typeof snap.flow === "string") touch.flow = snap.flow;
    if (typeof snap.version === "string") touch.version = snap.version;
    entry = await readableEntryName(kernel, asker, snap.entry_id);
    if (entry !== null) touch.entry = entry;
    if (typeof args.method === "string") touch.request_method = full ? args.method : truncateCodePoints(args.method, 32);
    if (typeof args.host === "string") touch.request_host = full ? args.host : truncateCodePoints(args.host, 255);
    if (typeof args.pathname === "string") touch.request_pathname = full ? args.pathname : truncateCodePoints(args.pathname, 512);
    const q = previewPairs(args.query, undefined, full);
    if (q.items.length > 0) touch.query = q.items;
    if (q.more) touch.query_more = true;
    if (args.params !== undefined && (typeof args.params !== "object" || args.params === null || Array.isArray(args.params))) {
      touch.params_text = previewValue(args.params, full);
    } else {
      const { items, more } = previewPairs(args.params, undefined, full);
      if (items.length > 0) touch.params = items;
      if (more) touch.params_more = true;
    }
  } else if (doc.action === "message") {
    if (typeof snap.run_id === "string") touch.run_id = snap.run_id;
    if (typeof snap.flow === "string") touch.flow = snap.flow;
    if (typeof snap.version === "string") touch.version = snap.version;
    entry = await readableEntryName(kernel, asker, snap.entry_id);
    if (entry !== null) touch.entry = entry;
    if (typeof args.name === "string") touch.name = full ? args.name : truncateCodePoints(args.name, 64);
    // SECURITY: NEVER expose `args.key_digest`!
    if (args.data !== undefined) {
      if (typeof args.data === "object" && args.data !== null && !Array.isArray(args.data)) {
        const { items, more } = previewPairs(args.data, undefined, full);
        if (items.length > 0) touch.data = items;
        if (more) touch.data_more = true;
      } else {
        touch.data_text = previewValue(args.data, full);
      }
    }
  }

  if (full) {
    const sanitizedArgs: JsonObject = { ...args };
    // SECURITY: never expose `key_digest` or unreadable atom/parent/entry IDs in the raw request.
    if (doc.action === "message") delete sanitizedArgs.key_digest;
    if (doc.action === "create" && parentAtom === null) delete sanitizedArgs.parent_id;
    if (doc.action === "create" && sourceAtom === null) delete sanitizedArgs.copy_from;
    if ((doc.action === "update" || doc.action === "delete" || doc.action === "move") && targetAtom === null) {
      delete sanitizedArgs.id;
      delete sanitizedArgs.atom_id;
    }
    if (doc.action === "move" && fromAtom === null) delete sanitizedArgs.from_parent;
    if (doc.action === "move" && toAtom === null) {
      delete sanitizedArgs.parent_id;
      delete sanitizedArgs.to_parent;
    }
    if ((doc.action === "run" || doc.action === "message") && entry === null) delete sanitizedArgs.entry_id;
    touch.request = {
      action: doc.action,
      door: doc.door,
      args: sanitizedArgs,
    };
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
  return await formatHeldAskItem(kernel, asker, found.atom, found.doc, agentName, { pagesLeft: 11, perItemPages: 11 }, undefined, { full: true });
}

export type HeldAskPayload = Json;
