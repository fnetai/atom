// FL3 (the-files.md): one narrow, session-only endpoint listing the three user-facing protected
// folders (`system/vault`, `system/agents`, `system/held`) without loosening W14 on any general
// atom route. Returns only `{ id, name, type, created_at, updated_at, locked: true }` inside
// `{ locked: true, app, items, next }` with opaque sealed cursors bound to `(user, folder)` and
// a dedicated 1,000-atom scan cap (SC11). Every missing, non-protected, non-app secret folder, or
// unauthorized session answers `404 atom.not_found` alike (zero existence oracle, W3).

import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel, KernelReader } from "../kernel/kernel";
import { isActiveAdministrator } from "./activity/access";
import { HELD_CALL, HELD_FOLDER, parseHeldDoc, type HeldAction } from "./agents/held";
import { AGENT, AGENT_FOLDER, ownerFolderOf } from "./agents/kept";
import type { Asker } from "./asker";
import type { AskerOf } from "./atoms";
import { seal, unseal } from "./secrets";
import { answer, failure, type Handler, type Routes } from "./serve";
import { USER } from "./store/folders";
import { VAULT_SECRET } from "./vault/places";

export const PROTECTED_DEFAULT_LIMIT = 50;
export const PROTECTED_MAX_LIMIT = 100;
/** FL3, SC11: hard ceiling on total kernel atom inspections per request. */
export const PROTECTED_SCAN_CAP = 1_000;
/** FL3, SC11: ceiling on sequential `tx.children` batches per request so `?limit=1` cannot amplify DB round-trips. */
export const PROTECTED_MAX_BATCHES = 64;

export type ProtectedApp = "vault" | "agents" | "waiting";

export interface ProtectedItem {
  id: Id;
  name: string;
  type: string;
  created_at: string;
  updated_at: string;
  locked: true;
}

export interface ProtectedChildrenPage {
  locked: true;
  app: ProtectedApp;
  items: ProtectedItem[];
  next: string | null;
}

export interface ProtectedRoutesAt {
  kernel: Kernel;
  key: Uint8Array;
  askerOf: AskerOf;
  now?: () => number;
  /** For tests only: override the 1,000-atom scan cap to verify bounded resumption without seeding 1,000+ rows. */
  scanCap?: number;
}

type ProtectedKind = "vault" | "agents" | "held";

type CursorPayload =
  | { k: "v"; c: string }
  | { k: "a"; c: string }
  | { k: "aa"; f: string | null; fn: string | null; c: string | null }
  | { k: "h"; c: string };

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_CURSOR_LEN = 2048;

const cursorBound = (user: Id, folderId: Id): string => `atom:protected:v1\0${user}\0${folderId}`;

function sealProtectedCursor(key: Uint8Array, user: Id, folderId: Id, payload: CursorPayload): string {
  return seal(key, cursorBound(user, folderId), Buffer.from(JSON.stringify(payload), "utf8"));
}

function unsealProtectedCursor(key: Uint8Array, user: Id, folderId: Id, raw: string): CursorPayload {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LEN || !BASE64URL.test(raw)) {
    throw new AtomError("page.invalid", "after: invalid cursor");
  }
  const plain = unseal(key, cursorBound(user, folderId), raw);
  if (plain === null) throw new AtomError("page.invalid", "after: invalid cursor");
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new AtomError("page.invalid", "after: invalid cursor");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AtomError("page.invalid", "after: invalid cursor");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.k === "v" || obj.k === "a" || obj.k === "h") {
    if (typeof obj.c !== "string" || obj.c.length === 0) throw new AtomError("page.invalid", "after: invalid cursor");
    return { k: obj.k, c: obj.c };
  }
  if (obj.k === "aa") {
    const f = obj.f;
    const fn = obj.fn;
    const c = obj.c;
    const okOptStr = (v: unknown): v is string | null => v === null || (typeof v === "string" && v.length > 0);
    if (!okOptStr(f) || !okOptStr(fn) || !okOptStr(c)) throw new AtomError("page.invalid", "after: invalid cursor");
    return { k: "aa", f, fn, c };
  }
  throw new AtomError("page.invalid", "after: invalid cursor");
}

function parseLimit(raw: string | null): number {
  if (raw === null) return PROTECTED_DEFAULT_LIMIT;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new AtomError("page.invalid", `limit: 1 to ${PROTECTED_MAX_LIMIT}`);
  const n = Number(raw);
  if (n < 1 || n > PROTECTED_MAX_LIMIT) throw new AtomError("page.invalid", `limit: 1 to ${PROTECTED_MAX_LIMIT}`);
  return n;
}

const HELD_ACTION_LABELS: Record<HeldAction, string> = {
  create: "Create atom",
  update: "Edit atom",
  move: "Move atom",
  delete: "Delete atom",
  run: "Run flow",
  message: "Send flow message",
};

/** FL3, AG14: safe server-generated action summary — never `doc.reason`, never `doc.args_b64`, never owner IDs. */
function heldSummaryName(atom: Atom): string {
  const action = atom.doc.action;
  if (typeof action === "string" && Object.hasOwn(HELD_ACTION_LABELS, action)) {
    return HELD_ACTION_LABELS[action as HeldAction];
  }
  return atom.id;
}

/** FL3: active pending held call (`state === "waiting"`, matching `owner`, and `until > now`, excluding expired holds per AG14). */
function isActiveHeld(atom: Atom, ownerId: Id, nowMs: number): boolean {
  if (atom.type !== HELD_CALL || atom.name !== atom.id) return false;
  const doc = parseHeldDoc(atom);
  if (doc === null || doc.owner !== ownerId || doc.state !== "waiting") return false;
  const untilMs = Date.parse(doc.until);
  return !Number.isNaN(untilMs) && untilMs > nowMs;
}

function toItem(atom: Atom, name: string): ProtectedItem {
  return {
    id: atom.id,
    name,
    type: atom.type,
    created_at: atom.created_at,
    updated_at: atom.updated_at,
    locked: true,
  };
}

function agentDisplayName(atom: Atom): string {
  const label = atom.doc.label;
  return typeof label === "string" && label.trim() !== "" ? label : atom.id;
}

/**
 * Scans a single parent folder using kernel `children()` pagination up to `limit` accepted items,
 * `budget` total inspected kernel atoms, or `maxBatches` sequential DB queries. Returns the
 * accepted items, the exact next kernel cursor (or null if exhausted), atoms inspected, and batches used.
 */
async function scanSingleFolder(
  tx: KernelReader,
  parentId: Id,
  startCursor: string | undefined,
  limit: number,
  budget: number,
  maxBatches: number,
  accept: (atom: Atom) => ProtectedItem | null,
): Promise<{ items: ProtectedItem[]; nextCursor: string | null; scanned: number; batches: number }> {
  const items: ProtectedItem[] = [];
  let scanned = 0;
  let batches = 0;
  let cursor = startCursor;
  while (items.length < limit && scanned < budget && batches < maxBatches) {
    const batch = Math.min(limit - items.length, budget - scanned);
    const page = await tx.children(parentId, { limit: batch, after: cursor });
    batches += 1;
    scanned += page.atoms.length;
    for (const atom of page.atoms) {
      const accepted = accept(atom);
      if (accepted !== null) items.push(accepted);
    }
    cursor = page.next ?? undefined;
    if (cursor === undefined) {
      return { items, nextCursor: null, scanned, batches };
    }
  }
  return { items, nextCursor: cursor ?? null, scanned, batches };
}

/** Resolves `:id` strictly to one of the three seeded app-backed protected folders (`vault`, `agents`, `held`). */
async function resolveProtectedFolder(tx: KernelReader, id: Id): Promise<{ folder: Atom; kind: ProtectedKind } | null> {
  const atom = await tx.get(id);
  if (atom === null) return null;
  if (atom.urn !== "vault" && atom.urn !== "agents" && atom.urn !== "held") return null;
  const seeded = await tx.byUrn(atom.urn);
  if (seeded === null || seeded.id !== atom.id) return null;
  return { folder: atom, kind: atom.urn };
}

function listProtectedChildren(at: ProtectedRoutesAt): Handler {
  const now = at.now ?? Date.now;
  // Floor at 3 so Step 1 (owner-folder get + owner-user check + >=1 child inspection) always makes forward progress.
  const scanCap = Math.max(3, at.scanCap ?? PROTECTED_SCAN_CAP);

  return async (req, params) => {
    // W10, A34, SH14, MC8: resolve asker first (invalid/ended bearer -> 401 token.unknown/token.ended),
    // then require an active browser session (guests and valid personal/agent/app tokens -> 401 session.unknown).
    const asker: Asker = await at.askerOf(req);
    if (asker.how !== "session") throw new AtomError("session.unknown");

    const id = params.id ?? "";
    const query = new URL(req.url).searchParams;
    const limitRaw = query.get("limit");
    const afterRaw = query.get("after");

    return await at.kernel.reading(async tx => {
      // W3: resolve folder and check authorization BEFORE parsing query parameters so missing IDs,
      // non-protected atoms, non-app secret folders, and unauthorized sessions all answer 404 alike.
      const resolved = await resolveProtectedFolder(tx, id);
      if (resolved === null) return failure("atom.not_found");

      const { folder, kind } = resolved;
      const admin = await isActiveAdministrator(tx, asker);
      if (kind === "vault" && !admin) return failure("atom.not_found");

      const limit = parseLimit(limitRaw);
      const cursor = afterRaw !== null ? unsealProtectedCursor(at.key, asker.user, folder.id, afterRaw) : null;

      if (kind === "vault") {
        if (cursor !== null && cursor.k !== "v") throw new AtomError("page.invalid", "after: invalid cursor");
        const { items, nextCursor } = await scanSingleFolder(
          tx,
          folder.id,
          cursor?.c,
          limit,
          scanCap,
          PROTECTED_MAX_BATCHES,
          atom => (atom.type === VAULT_SECRET ? toItem(atom, atom.name) : null),
        );
        const body: ProtectedChildrenPage = {
          locked: true,
          app: "vault",
          items,
          next: nextCursor !== null ? sealProtectedCursor(at.key, asker.user, folder.id, { k: "v", c: nextCursor }) : null,
        };
        return answer(body);
      }

      if (kind === "held") {
        if (cursor !== null && cursor.k !== "h") throw new AtomError("page.invalid", "after: invalid cursor");
        const ownerFolder = await tx.child(folder.id, asker.user);
        if (ownerFolder === null || ownerFolder.type !== HELD_FOLDER) {
          const body: ProtectedChildrenPage = { locked: true, app: "waiting", items: [], next: null };
          return answer(body);
        }
        const nowMs = now();
        const { items, nextCursor } = await scanSingleFolder(
          tx,
          ownerFolder.id,
          cursor?.c,
          limit,
          scanCap,
          PROTECTED_MAX_BATCHES,
          atom => (isActiveHeld(atom, asker.user, nowMs) ? toItem(atom, heldSummaryName(atom)) : null),
        );
        const body: ProtectedChildrenPage = {
          locked: true,
          app: "waiting",
          items,
          next: nextCursor !== null ? sealProtectedCursor(at.key, asker.user, folder.id, { k: "h", c: nextCursor }) : null,
        };
        return answer(body);
      }

      // kind === "agents"
      if (!admin) {
        if (cursor !== null && cursor.k !== "a") throw new AtomError("page.invalid", "after: invalid cursor");
        const ownerFolder = await ownerFolderOf(tx, asker.user);
        if (ownerFolder === null) {
          const body: ProtectedChildrenPage = { locked: true, app: "agents", items: [], next: null };
          return answer(body);
        }
        const { items, nextCursor } = await scanSingleFolder(
          tx,
          ownerFolder.id,
          cursor?.c,
          limit,
          scanCap,
          PROTECTED_MAX_BATCHES,
          atom => (atom.type === AGENT && atom.name === atom.id ? toItem(atom, agentDisplayName(atom)) : null),
        );
        const body: ProtectedChildrenPage = {
          locked: true,
          app: "agents",
          items,
          next: nextCursor !== null ? sealProtectedCursor(at.key, asker.user, folder.id, { k: "a", c: nextCursor }) : null,
        };
        return answer(body);
      }

      // Admin listing agents across all valid `agent.owner` folders without exposing owner user IDs in items or cursors.
      if (cursor !== null && cursor.k !== "aa") throw new AtomError("page.invalid", "after: invalid cursor");
      const usersFolder = await tx.byUrn("users");
      const usersId = usersFolder?.id ?? null;

      const items: ProtectedItem[] = [];
      let scanned = 0;
      let batches = 0;
      let curFolderId: Id | null = cursor?.f ?? null;
      let folderNext: string | null = cursor?.fn ?? null;
      let childCursor: string | null = cursor?.c ?? null;
      let started = cursor !== null;

      const ownerExists = async (ownerId: Id): Promise<boolean> => {
        if (usersId === null) return false;
        scanned += 1;
        const owner = await tx.get(ownerId);
        return owner !== null && owner.type === USER && owner.parent_id === usersId;
      };

      // Step 1: resume inside `curFolderId` (from `childCursor` or from its beginning if `childCursor === null`).
      if (curFolderId !== null) {
        const curFolder = await tx.get(curFolderId);
        scanned += 1;
        if (curFolder !== null && curFolder.parent_id === folder.id && curFolder.type === AGENT_FOLDER && (await ownerExists(curFolder.name))) {
          const res = await scanSingleFolder(
            tx,
            curFolder.id,
            childCursor ?? undefined,
            limit - items.length,
            Math.max(0, scanCap - scanned),
            Math.max(0, PROTECTED_MAX_BATCHES - batches),
            atom => (atom.type === AGENT && atom.name === atom.id ? toItem(atom, agentDisplayName(atom)) : null),
          );
          items.push(...res.items);
          scanned += res.scanned;
          batches += res.batches;
          if (res.nextCursor !== null) {
            const next = sealProtectedCursor(at.key, asker.user, folder.id, {
              k: "aa",
              f: curFolder.id,
              fn: folderNext,
              c: res.nextCursor,
            });
            return answer({ locked: true, app: "agents", items, next } satisfies ProtectedChildrenPage);
          }
        }
        curFolderId = null;
        childCursor = null;
      }

      // Step 2: advance across remaining `agent.owner` folders under `agents`.
      while (items.length < limit && scanned < scanCap && batches < PROTECTED_MAX_BATCHES) {
        if (started && folderNext === null) break;
        const folderPage = await tx.children(folder.id, { limit: 1, after: folderNext ?? undefined });
        batches += 1;
        started = true;
        if (folderPage.atoms.length === 0) {
          folderNext = null;
          break;
        }
        const ownerFolder = folderPage.atoms[0]!;
        folderNext = folderPage.next;
        scanned += 1;

        if (ownerFolder.type !== AGENT_FOLDER || !(await ownerExists(ownerFolder.name))) {
          continue;
        }

        // If the scan cap or batch ceiling was reached reading this owner folder, pause cleanly BEFORE scanning
        // its children so the next request resumes at the start of `ownerFolder.id` (`c: null`) without skipping it.
        if (scanned >= scanCap || batches >= PROTECTED_MAX_BATCHES) {
          const next = sealProtectedCursor(at.key, asker.user, folder.id, {
            k: "aa",
            f: ownerFolder.id,
            fn: folderNext,
            c: null,
          });
          return answer({ locked: true, app: "agents", items, next } satisfies ProtectedChildrenPage);
        }

        const res = await scanSingleFolder(
          tx,
          ownerFolder.id,
          undefined,
          limit - items.length,
          Math.max(0, scanCap - scanned),
          Math.max(0, PROTECTED_MAX_BATCHES - batches),
          atom => (atom.type === AGENT && atom.name === atom.id ? toItem(atom, agentDisplayName(atom)) : null),
        );
        items.push(...res.items);
        scanned += res.scanned;
        batches += res.batches;
        if (res.nextCursor !== null) {
          const next = sealProtectedCursor(at.key, asker.user, folder.id, {
            k: "aa",
            f: ownerFolder.id,
            fn: folderNext,
            c: res.nextCursor,
          });
          return answer({ locked: true, app: "agents", items, next } satisfies ProtectedChildrenPage);
        }
      }

      const next =
        started && folderNext !== null
          ? sealProtectedCursor(at.key, asker.user, folder.id, { k: "aa", f: null, fn: folderNext, c: null })
          : null;
      const body: ProtectedChildrenPage = { locked: true, app: "agents", items, next };
      return answer(body);
    });
  };
}

/** FL3: mounts the session-only protected-folder listing endpoint. */
export function protectedRoutes(at: ProtectedRoutesAt): Routes {
  return {
    "/api/v1/protected/:id/children": { GET: listProtectedChildren(at) },
  };
}
