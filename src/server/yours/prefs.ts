// FL2: per-user shell preferences (`GET` / `PUT /api/v1/me/prefs`), stored at fixed child name
// `prefs` of type `user.prefs` under the user's own `sign-in` folder (`W14`, `A35`), session-only.

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { writingAs } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { onlyKeys } from "../registry/asked";
import { answer, type Handler } from "../serve";
import { guarded, type Gate } from "../signin/gate";
import { askerOf as realAskerOf } from "../signin/who";
import { folderOf } from "../store/folders";

export const PREFS = "user.prefs";
const PREFS_NAME = "prefs";

export const ATOMS_VIEWS = ["columns", "list", "tiles", "explorer"] as const;
export type AtomsViewMode = (typeof ATOMS_VIEWS)[number];

export const ATOMS_ORDER_BY = ["name", "changed", "kind"] as const;
export type AtomsOrderBy = (typeof ATOMS_ORDER_BY)[number];

export const ATOMS_ORDER_DIR = ["asc", "desc"] as const;
export type AtomsOrderDir = (typeof ATOMS_ORDER_DIR)[number];

export interface AtomsOrder {
  by: AtomsOrderBy;
  dir: AtomsOrderDir;
}

export interface UserPrefs {
  show_system_atoms: boolean;
  show_properties: boolean;
  atoms_view: AtomsViewMode;
  atoms_order: AtomsOrder;
}

export const DEFAULT_ATOMS_VIEW: AtomsViewMode = "explorer";
export const DEFAULT_ATOMS_ORDER: AtomsOrder = { by: "name", dir: "asc" };
export const DEFAULT_USER_PREFS: UserPrefs = {
  show_system_atoms: false,
  show_properties: true,
  atoms_view: DEFAULT_ATOMS_VIEW,
  atoms_order: { ...DEFAULT_ATOMS_ORDER },
};

const DANGEROUS_PREF_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MEANING_NOTICE_PREF_KEY = "meaning_notice_epoch";

/** SM11: reads the user's last acknowledged outside-service notice epoch from `sign-in/<user>/prefs`. */
export async function readMeaningNoticeEpoch(kernel: KernelReader, user: Id): Promise<number> {
  const folder = await folderOf(kernel, "sign-in", user, false);
  if (folder === null) return 0;
  const atom = await kernel.child(folder.id, PREFS_NAME);
  if (atom === null || atom.type !== PREFS) return 0;
  const val = atom.doc[MEANING_NOTICE_PREF_KEY];
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 0 ? val : 0;
}

/** SM11: stores the user's acknowledged outside-service notice epoch on `sign-in/<user>/prefs`, preserving all other keys. */
export async function writeMeaningNoticeEpoch(kernel: KernelWriter, user: Id, epoch: number): Promise<void> {
  const folder = await folderOf(kernel, "sign-in", user, true);
  const existing = await kernel.child(folder.id, PREFS_NAME);
  if (existing !== null && existing.type !== PREFS) {
    throw new AtomError("store.failed", "unexpected atom at sign-in prefs");
  }
  const doc: JsonObject = {};
  if (existing !== null && existing.doc !== null && typeof existing.doc === "object") {
    for (const key of Object.keys(existing.doc)) {
      const val = existing.doc[key];
      if (!DANGEROUS_PREF_KEYS.has(key) && val !== undefined) doc[key] = val;
    }
  }
  doc.name = PREFS_NAME;
  doc.type = PREFS;
  doc[MEANING_NOTICE_PREF_KEY] = epoch;
  if (existing === null) {
    await kernel.create({ parent_id: folder.id, doc });
  } else {
    await kernel.update(existing.id, { doc });
  }
}

function isAtomsView(value: unknown): value is AtomsViewMode {
  return typeof value === "string" && (ATOMS_VIEWS as readonly string[]).includes(value);
}

function isAtomsOrder(value: unknown): value is AtomsOrder {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !keys.includes("by") || !keys.includes("dir")) return false;
  return (
    typeof obj.by === "string" &&
    (ATOMS_ORDER_BY as readonly string[]).includes(obj.by) &&
    typeof obj.dir === "string" &&
    (ATOMS_ORDER_DIR as readonly string[]).includes(obj.dir)
  );
}

function readPrefsDoc(doc: Record<string, unknown> | undefined): UserPrefs {
  const show_system_atoms = doc?.show_system_atoms === true;
  const show_properties = doc?.show_properties !== false;
  const atoms_view = isAtomsView(doc?.atoms_view) ? doc.atoms_view : DEFAULT_ATOMS_VIEW;
  const atoms_order = isAtomsOrder(doc?.atoms_order) ? { by: doc.atoms_order.by, dir: doc.atoms_order.dir } : { ...DEFAULT_ATOMS_ORDER };
  return { show_system_atoms, show_properties, atoms_view, atoms_order };
}

/** Reads a user's persisted preferences from `sign-in/<user>/prefs`, defaulting cleanly when absent or unknown. */
export async function prefsOf(kernel: KernelReader, user: Id): Promise<UserPrefs> {
  const folder = await folderOf(kernel, "sign-in", user, false);
  if (folder === null) return { ...DEFAULT_USER_PREFS, atoms_order: { ...DEFAULT_ATOMS_ORDER } };
  const atom = await kernel.child(folder.id, PREFS_NAME);
  if (atom === null || atom.type !== PREFS) return { ...DEFAULT_USER_PREFS, atoms_order: { ...DEFAULT_ATOMS_ORDER } };
  return readPrefsDoc(atom.doc);
}

/** Writes a user's persisted preferences (partial merge) to `sign-in/<user>/prefs`. */
export async function keepPrefs(kernel: KernelWriter, user: Id, patch: Partial<UserPrefs>): Promise<UserPrefs> {
  const folder = await folderOf(kernel, "sign-in", user, true);
  const existing = await kernel.child(folder.id, PREFS_NAME);
  if (existing !== null && existing.type !== PREFS) {
    throw new AtomError("store.failed", "unexpected atom at sign-in prefs");
  }
  const current = existing !== null ? readPrefsDoc(existing.doc) : { ...DEFAULT_USER_PREFS, atoms_order: { ...DEFAULT_ATOMS_ORDER } };
  const next: UserPrefs = {
    show_system_atoms: patch.show_system_atoms ?? current.show_system_atoms,
    show_properties: patch.show_properties ?? current.show_properties,
    atoms_view: patch.atoms_view ?? current.atoms_view,
    atoms_order: patch.atoms_order ? { by: patch.atoms_order.by, dir: patch.atoms_order.dir } : current.atoms_order,
  };
  // Preserve unknown keys written by newer versions so partial writes never drop them.
  const doc: JsonObject = {};
  if (existing !== null && existing.doc !== null && typeof existing.doc === "object") {
    for (const key of Object.keys(existing.doc)) {
      const val = existing.doc[key];
      if (!DANGEROUS_PREF_KEYS.has(key) && val !== undefined) doc[key] = val;
    }
  }
  doc.name = PREFS_NAME;
  doc.type = PREFS;
  doc.show_system_atoms = next.show_system_atoms;
  doc.show_properties = next.show_properties;
  doc.atoms_view = next.atoms_view;
  doc.atoms_order = { by: next.atoms_order.by, dir: next.atoms_order.dir };
  if (existing === null) {
    await kernel.create({ parent_id: folder.id, doc });
  } else {
    await kernel.update(existing.id, { doc });
  }
  return next;
}

async function prefsSession(gate: Gate, resolve: AskerOf, req: Request, change: boolean) {
  const asker = await resolve(req);
  if (asker.how !== "session") throw new AtomError("session.unknown");
  if (change) guarded(gate, req, asker);
  return asker;
}

/** FL2: `GET /api/v1/me/prefs` — session-only read of the signed-in user's preferences. */
export const getPrefs = (gate: Gate, resolve: AskerOf = req => realAskerOf(gate, req)): Handler => async req => {
  const asker = await prefsSession(gate, resolve, req, false);
  return gate.kernel.reading(async tx => answer(await prefsOf(tx, asker.user)));
};

/** FL2: `PUT /api/v1/me/prefs` — session-only guarded partial write of the signed-in user's preferences. */
export const putPrefs = (gate: Gate, resolve: AskerOf = req => realAskerOf(gate, req)): Handler => async req => {
  const asker = await prefsSession(gate, resolve, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  onlyKeys(body, ["show_system_atoms", "show_properties", "atoms_view", "atoms_order"]);
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new AtomError("input.invalid", "at least one preference is required");
  }
  const patch: Partial<UserPrefs> = {};
  if ("show_system_atoms" in body) {
    if (typeof body.show_system_atoms !== "boolean") {
      throw new AtomError("input.invalid", "show_system_atoms must be a boolean");
    }
    patch.show_system_atoms = body.show_system_atoms;
  }
  if ("show_properties" in body) {
    if (typeof body.show_properties !== "boolean") {
      throw new AtomError("input.invalid", "show_properties must be a boolean");
    }
    patch.show_properties = body.show_properties;
  }
  if ("atoms_view" in body) {
    if (!isAtomsView(body.atoms_view)) {
      throw new AtomError("input.invalid", "atoms_view is invalid");
    }
    patch.atoms_view = body.atoms_view;
  }
  if ("atoms_order" in body) {
    if (!isAtomsOrder(body.atoms_order)) {
      throw new AtomError("input.invalid", "atoms_order is invalid");
    }
    patch.atoms_order = { by: body.atoms_order.by, dir: body.atoms_order.dir };
  }
  const saved = await writingAs(gate.kernel, asker, tx => keepPrefs(tx, asker.user, patch));
  return answer(saved);
};
