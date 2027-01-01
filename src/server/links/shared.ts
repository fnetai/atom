// GR1–GR3 (Format 18): shared constants, eligibility checks, candidate indexing, and match selection
// for write-time link/ref/trigger sync, waking, and background sweeps.

import { AtomError, type Atom, type Id, type JsonObject } from "../../../contract/model";
import { EDGE_CAP_PER_KIND, type LinkCandidate } from "../../kernel/edges";
import { fold, normalizeNameSep } from "../../kernel/fold";
import type { KernelReader, Place } from "../../kernel/kernel";
import { LINK_KEY_MAX_BYTES } from "../../kernel/links";
import { SEPARATOR } from "../../kernel/rules";
import { namedBy, stoppedAt } from "../agents/kept";
import { recordAsker, within, type Asker } from "../asker";
import { out } from "../atoms";
import { refuseUpdate } from "../mcp/bans";

/** GR2: visible matches inspected per target before treating a name as ambiguous. */
export const LINK_VISIBLE_MAX = 64;
/** GR2: closed matches inspected per target before stopping (`SR11`/`SR12`). */
export const LINK_CLOSED_MAX = 2_000;
/** GR2: shared candidate-look budget across global Round 2 and path steps in one save. */
export const LINK_LOOKS_MAX = 2_000;
/** GR2: rows fetched per normalized key in local folded-name lookup before falling back to reading the folder itself. */
export const FOLDER_FOLDED_LIMIT = 65;
/** GR2: maximum children read per folder when a local folded key hit `FOLDER_FOLDED_LIMIT`. */
export const FOLDER_SCAN_PER_PARENT = 2_000;
/** GR2: total children read across all parents in one bounded folder scan (`resolve-names` / `resolve-paths`). */
export const FOLDER_SCAN_TOTAL = 4_000;
/** GR2: rows fetched per normalized key in Round 1 global lookup so common names cannot starve rare ones. */
export const GLOBAL_ROUND1_PER_KEY = 8;
/** GR2: maximum distinct external targets whose rights Copy checks in one operation (remainder waits as pending). */
export const COPY_LINK_CHECK_MAX = 2_000;
export { EDGE_CAP_PER_KIND };

export const GRANT_TYPES = new Set(["atom.rbac", "atom.rbac.user", "atom.rbac.group"]);
const USER_TYPE = "atom.user";
const AGENT_TYPE = "atom.agent";
const AGENT_FOLDER_TYPE = "agent.owner";
const utf8 = new TextEncoder();

const TRANSIENT_CONN_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "08P01",
]);

/** GR2–GR3 (d4): true when an error indicates a dropped/unreachable DB connection (never skip a note on it). */
export function isTransientConnectionError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof e.code === "string" && TRANSIENT_CONN_CODES.has(e.code)) return true;
  if (error instanceof AtomError && error.code === "store.busy") return true;
  if (typeof e.message === "string") {
    const m = e.message.toLowerCase();
    if (
      m.includes("connection closed") ||
      m.includes("connection terminated") ||
      m.includes("connection refused") ||
      m.includes("connection reset") ||
      m.includes("econnreset") ||
      m.includes("econnrefused") ||
      m.includes("broken pipe")
    ) {
      return true;
    }
  }
  if (e.cause !== undefined && e.cause !== error) return isTransientConnectionError(e.cause);
  return false;
}

export interface LiveAuthorSet {
  /** Users that exist as live `atom.user` rows under `users` (even if `doc.off === true`). */
  existingUsers: Set<Id>;
  /** Users that exist under `users` AND are not disabled (`doc.off !== true`). */
  liveUsers: Set<Id>;
  /** Cached live `Asker` objects keyed by `${textBy}\0${textVia ?? ""}`. */
  askerByAuthor: Map<string, Asker>;
  userCtx: EligibilityCtx;
  agentCtx: EligibilityCtx;
}

/**
 * GR2 (d3b, d4): single author-verification helper shared by wake, sweep, and daily round.
 * Rejects disabled users, missing/deleted/stopped/mismatched agents, and never upgrades an agent to its owner.
 */
export async function loadLiveAuthors(
  tx: KernelReader,
  baseCtx: EligibilityCtx,
  pairs: readonly { textBy: Id; textVia: Id | null }[],
  nowMs: number,
): Promise<LiveAuthorSet> {
  const distinctTextBy = new Set<Id>();
  const distinctTextVia = new Set<Id>();
  for (const p of pairs) {
    distinctTextBy.add(p.textBy);
    if (p.textVia !== null) distinctTextVia.add(p.textVia);
  }
  const existingUsers = new Set<Id>();
  const liveUsers = new Set<Id>();
  if (distinctTextBy.size > 0) {
    const usersRoot = await tx.placeByUrn("users");
    const userAtoms = await tx.getMany([...distinctTextBy]);
    for (const u of userAtoms) {
      if (u.type === USER_TYPE && usersRoot !== null && u.parent_id === usersRoot.id) {
        existingUsers.add(u.id);
        if (u.doc.off !== true) liveUsers.add(u.id);
      }
    }
  }

  const agentById = new Map<Id, Atom>();
  const agentFolderById = new Map<Id, Atom>();
  let agentsRootId: Id | null = null;
  let signInId: Id | null = null;
  if (distinctTextVia.size > 0) {
    const agentsRoot = await tx.placeByUrn("agents");
    const agentAtoms = await tx.getMany([...distinctTextVia]);
    const signInPlace = await tx.placeByUrn("settings/sign-in");
    agentsRootId = agentsRoot?.id ?? null;
    signInId = signInPlace?.id ?? null;
    const folderIds = new Set<Id>();
    for (const ag of agentAtoms) {
      agentById.set(ag.id, ag);
      if (ag.parent_id !== null) folderIds.add(ag.parent_id);
    }
    if (folderIds.size > 0) {
      for (const f of await tx.getMany([...folderIds])) agentFolderById.set(f.id, f);
    }
  }

  const askerByAuthor = new Map<string, Asker>();
  for (const p of pairs) {
    if (!liveUsers.has(p.textBy)) continue;
    const authorKey = `${p.textBy}\0${p.textVia ?? ""}`;
    if (askerByAuthor.has(authorKey)) continue;
    if (p.textVia === null) {
      askerByAuthor.set(authorKey, recordAsker({ user: p.textBy, how: "session" }));
      continue;
    }
    const ag = agentById.get(p.textVia);
    if (ag === undefined || ag.type !== AGENT_TYPE || ag.name !== ag.id || ag.parent_id === null) continue;
    const folder = agentFolderById.get(ag.parent_id);
    if (
      folder === undefined ||
      folder.type !== AGENT_FOLDER_TYPE ||
      agentsRootId === null ||
      folder.parent_id !== agentsRootId ||
      folder.name !== p.textBy
    ) {
      continue;
    }
    if (stoppedAt(ag, nowMs) !== null) continue;
    const named = namedBy(ag);
    askerByAuthor.set(
      authorKey,
      recordAsker({
        user: p.textBy,
        how: "token",
        scope: { token: "", permissions: named.permissions, atoms: named.atoms },
        agent: Object.freeze({ id: p.textVia, owner: p.textBy }),
      }),
    );
  }

  return {
    existingUsers,
    liveUsers,
    askerByAuthor,
    userCtx: baseCtx,
    agentCtx: { ...baseCtx, signInId },
  };
}

export interface EligibilityCtx {
  hidden: Awaited<ReturnType<typeof out>>;
  unindexed: ReadonlySet<Id>;
  signInId: Id | null;
}

export interface LinkBudget {
  looksUsed: number;
}

export interface LinkResolutionResult {
  resolved: Map<string, Id>;
  pending: Set<string>;
}

export async function loadEligibility(tx: KernelReader, asker?: Asker): Promise<EligibilityCtx> {
  const hidden = await out(tx);
  const unindexed = await tx.unindexedIds();
  const signInId = asker?.agent !== undefined ? ((await tx.placeByUrn("settings/sign-in"))?.id ?? null) : null;
  return { hidden, unindexed, signInId };
}

export function asPathArray(path: string | readonly Id[]): readonly Id[] {
  return typeof path === "string" ? path.split(SEPARATOR) : path;
}

export async function isEligiblePlace(
  ctx: EligibilityCtx,
  item: { id: Id; path: readonly Id[]; type: string; name: string },
): Promise<boolean> {
  if (GRANT_TYPES.has(item.type)) return false;
  if (ctx.unindexed.size > 0 && item.path.some(seg => ctx.unindexed.has(seg))) return false;
  if (await ctx.hidden.ofReach({ id: item.id, path: [...item.path], type: item.type, name: item.name })) return false;
  return true;
}

/**
 * GR2 (d3b): single eligibility and access check shared by save and wake.
 * "A wake does what the author's own next save would do, and nothing else."
 */
export async function canWriteLinksForAtom(
  tx: KernelReader,
  asker: Asker,
  atom: Atom,
  ctx?: EligibilityCtx,
  opts?: {
    checkAccess?: boolean;
    precheckedPerms?: ReadonlySet<string>;
    scopeCache?: Map<Id, boolean>;
  },
): Promise<boolean> {
  const elig = ctx ?? (await loadEligibility(tx, asker));
  if (!(await isEligiblePlace(elig, { id: atom.id, path: atom.path, type: atom.type, name: atom.name }))) {
    return false;
  }
  if (elig.signInId !== null && atom.path.includes(elig.signInId)) {
    return false;
  }
  if (!opts?.checkAccess) return true;
  if (asker.agent !== undefined) {
    try {
      await refuseUpdate(tx, atom, undefined);
    } catch (error) {
      if (error instanceof AtomError && error.code === "permission.denied") return false;
      throw error;
    }
  }
  if (opts.precheckedPerms !== undefined) {
    if (!opts.precheckedPerms.has("atom.get") || !opts.precheckedPerms.has("atom.edit")) return false;
  } else {
    const held = await tx.canMany(asker.user, ["atom.get", "atom.edit"], [atom.id]);
    const perms = held.get(atom.id);
    if (!perms?.has("atom.get") || !perms?.has("atom.edit")) return false;
  }
  if (asker.scope !== undefined) {
    const meta = { id: atom.id, parent_id: atom.parent_id, system: atom.system };
    if (!(await within(tx, asker.scope, "atom.get", meta, opts.scopeCache))) return false;
    if (!(await within(tx, asker.scope, "atom.edit", meta, opts.scopeCache))) return false;
  }
  return true;
}

/** Filters candidate places to those eligible and readable (`atom.get`) by `asker` in ONE `canMany` call. */
export async function filterVisibleCandidates(
  tx: KernelReader,
  asker: Asker,
  ctx: EligibilityCtx,
  candidates: readonly Place[],
): Promise<Set<Id>> {
  const visible = new Set<Id>();
  if (candidates.length === 0) return visible;
  const checkIds: Id[] = [];
  const scope = asker.scope;
  const scopeCache = new Map<Id, boolean>();
  const seen = new Set<Id>();
  for (const c of candidates) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    const pathArr = asPathArray(c.path);
    if (ctx.signInId !== null && pathArr.includes(ctx.signInId)) continue;
    if (!(await isEligiblePlace(ctx, { id: c.id, path: pathArr, type: c.type, name: c.name }))) continue;
    if (scope !== undefined) {
      if (!(await within(tx, scope, "atom.get", { id: c.id, parent_id: c.parent_id, system: c.system === 1 }, scopeCache))) {
        continue;
      }
    }
    checkIds.push(c.id);
  }
  if (checkIds.length === 0) return visible;
  const perms = await tx.canMany(asker.user, ["atom.get"], checkIds);
  for (const id of checkIds) {
    if (perms.get(id)?.has("atom.get")) visible.add(id);
  }
  return visible;
}

export function withMdExtension(foldedKey: string): string | null {
  if (foldedKey.endsWith(".md")) return null;
  const ext = `${foldedKey}.md`;
  return utf8.encode(ext).length <= LINK_KEY_MAX_BYTES ? ext : null;
}

export function exactMdName(rawName: string): string | null {
  if (rawName.toLowerCase().endsWith(".md")) return null;
  const ext = `${rawName}.md`;
  return utf8.encode(ext).length <= LINK_KEY_MAX_BYTES ? ext : null;
}

export function stripMdExt(name: string): string {
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

export function indexByKey(rows: readonly LinkCandidate[]): Map<string, LinkCandidate[]> {
  const map = new Map<string, LinkCandidate[]>();
  for (const row of rows) {
    let list = map.get(row.key);
    if (list === undefined) {
      list = [];
      map.set(row.key, list);
    }
    list.push(row);
  }
  return map;
}

export function indexPlacesByParentAndName(rows: readonly Place[]): Map<string, Place> {
  const map = new Map<string, Place>();
  for (const r of rows) map.set(`${r.parent_id ?? ""}\0${r.name}`, r);
  return map;
}

export function isKeyTruncated(
  rawCountByNormKey: ReadonlyMap<string, number>,
  limit: number,
  base: string,
  ext: string | null,
): boolean {
  if ((rawCountByNormKey.get(normalizeNameSep(base)) ?? 0) >= limit) return true;
  if (ext !== null && (rawCountByNormKey.get(normalizeNameSep(ext)) ?? 0) >= limit) return true;
  return false;
}

/**
 * Picks the winning visible candidate among `matches` for `(rawTarget, foldedKey)`:
 * exact raw name first, then folded exact name, then exact `.md`, then folded `.md`.
 */
export function pickMatch(
  rawTarget: string,
  foldedKey: string,
  matches: readonly LinkCandidate[],
  visibleIds: ReadonlySet<Id>,
): { status: "one"; id: Id } | { status: "none" } | { status: "ambiguous" } {
  const vis: LinkCandidate[] = [];
  const seen = new Set<Id>();
  for (const m of matches) {
    if (!visibleIds.has(m.id) || seen.has(m.id)) continue;
    seen.add(m.id);
    vis.push(m);
  }
  if (vis.length === 0) return { status: "none" };
  if (vis.length === 1) return { status: "one", id: vis[0]!.id };

  const exactRaw = vis.filter(m => m.name === rawTarget);
  if (exactRaw.length === 1) return { status: "one", id: exactRaw[0]!.id };
  if (exactRaw.length > 1) return { status: "ambiguous" };

  const exactFold = vis.filter(m => fold(m.name) === foldedKey);
  if (exactFold.length === 1) return { status: "one", id: exactFold[0]!.id };
  if (exactFold.length > 1) return { status: "ambiguous" };

  const exactRawMd = vis.filter(m => stripMdExt(m.name) === rawTarget);
  if (exactRawMd.length === 1) return { status: "one", id: exactRawMd[0]!.id };
  if (exactRawMd.length > 1) return { status: "ambiguous" };

  const exactFoldMd = vis.filter(m => fold(stripMdExt(m.name)) === foldedKey);
  if (exactFoldMd.length === 1) return { status: "one", id: exactFoldMd[0]!.id };
  return { status: "ambiguous" };
}

export function docNonTextChanged(a: JsonObject, b: JsonObject): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return true;
  for (const k of keysA) {
    if (k === "text") continue;
    if (!(k in b)) return true;
    const va = a[k];
    const vb = b[k];
    if (va === vb) continue;
    if (va === null || vb === null || typeof va !== "object" || typeof vb !== "object") return true;
    if (JSON.stringify(va) !== JSON.stringify(vb)) return true;
  }
  return false;
}
