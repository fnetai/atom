// MK1 to MK11 (the-shell-changes-atoms.md): what the shell changes, whether it may, how it asks
// the API, and what it says of what came of it. The sheets that ask are views/changes.tsx; this
// module holds what they share, and no view.

import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import { inferFileType } from "../shared/file-type";
import { announce, announced, asShown, binToast, movedBanner, onSignOutClean, plainShown, sheetOpen } from "./announce";
import { api, type Answer } from "./api";
export { announce, announced, asShown, binToast, movedBanner, plainShown, sheetOpen };
import { DIRECTORY, SEED_ROOTS, isFolder, readable } from "./kinds";
import { onLiveNotice } from "./live";
import { nameOf } from "./names";
import { me, type AtomSeen } from "./state";
import { VIEW_GONE, said } from "./words";

// MK1: what the shell offers to change.

/**
 * Whether the shell offers to rename, move or delete the atom at the end of `path` (its way from
 * Atoms' first level, or from one's own directory): below one's own directory; else not at or
 * below the seed's roots; never a directory, nor an atom listed and not got (W7).
 */
export function changeable(path: readonly AtomSeen[]): boolean {
  const atom = path.at(-1);
  if (atom === undefined || !readable(atom) || atom.type === DIRECTORY) return false;
  const own = me.value?.directory ?? null;
  if (own !== null && path.some(each => each.id === own)) return atom.id !== own;
  return !seedRoot(path[0]!);
}

/** Whether a folder is made in the folder at the end of `path` (MK1, MK3): one's own directory, and any folder the shell changes. */
export function makeableIn(path: readonly AtomSeen[]): boolean {
  const folder = path.at(-1);
  if (folder === undefined || !readable(folder) || !isFolder(folder)) return false;
  const own = me.value?.directory ?? null;
  if (own !== null && path.some(each => each.id === own)) return true;
  return folder.type !== DIRECTORY && !seedRoot(path[0]!);
}

/** One of the roots the seed makes: their urns are UX9's five. */
const seedRoot = (root: AtomSeen): boolean => root.urn !== undefined && root.urn !== null && SEED_ROOTS.includes(root.urn);

// MK2: what is drawn is what is held.

const asked = new Map<string, Promise<boolean>>();
const knownHeld = new Map<string, boolean>();
// What was held may not be held after a change of anyone's: asked again then.
onLiveNotice(() => {
  asked.clear();
  knownHeld.clear();
});

/** Whether the one who signed in holds `permission` on the atom (`can`); false where it cannot be told. */
export function can(id: string, permission: string): Promise<boolean> {
  const key = `${id} ${permission}`;
  let held = asked.get(key);
  if (held === undefined) {
    held = api<{ held: boolean }>(`/api/v1/atoms/${encodeURIComponent(id)}/can/${encodeURIComponent(permission)}`).then(answer => {
      const yes = answer.ok && answer.data?.held === true;
      if (yes) knownHeld.set(key, true);
      else knownHeld.delete(key);
      return yes;
    });
    asked.set(key, held);
    void held.then(yes => yes || asked.delete(key));
  }
  return held;
}

function cachedHeld(id: string | undefined, permissions: readonly string[]): Record<string, boolean> {
  if (id === undefined || permissions.length === 0) return {};
  const out: Record<string, boolean> = {};
  for (const permission of permissions) {
    if (knownHeld.get(`${id} ${permission}`) === true) out[permission] = true;
  }
  return out;
}

/** The permissions held on an atom, as they come: one not yet known is not held (MK2). */
export function useHeld(id: string | undefined, permissions: readonly string[]): Record<string, boolean> {
  const [held, setHeld] = useState<{ of: string | undefined; held: Record<string, boolean> }>(() => ({
    of: id,
    held: cachedHeld(id, permissions),
  }));
  const key = permissions.join(" ");
  useEffect(() => {
    setHeld({ of: id, held: cachedHeld(id, permissions) });
    if (id === undefined || permissions.length === 0) return;
    let gone = false;
    void Promise.all(permissions.map(permission => can(id, permission))).then(answers => {
      if (!gone) setHeld({ of: id, held: Object.fromEntries(permissions.map((permission, i) => [permission, answers[i]!])) });
    });
    return () => {
      gone = true;
    };
  }, [id, key]);
  // Never another atom's answers, not even for the one drawing before its own are asked.
  return held.of === id ? held.held : cachedHeld(id, permissions);
}

/** Forgets what was asked: after a change the shell made itself. */
export const askAgain = (): void => {
  asked.clear();
  knownHeld.clear();
};

// MK4: a name asked well.

/** A name as it is sent: white space at its ends taken off. */
export const trimmed = (name: string): string => name.trim();

/** What is wrong with a name before it is sent, or null. */
export function nameWrong(name: string): string | null {
  const said = trimmed(name);
  if (said === "") return "A name is needed.";
  if (new TextEncoder().encode(said).length > 255) return "This name is too long.";
  return null;
}

/** MK3: "New folder", or the first of "New folder 2", "New folder 3" and on that no name of `taken` is. */
export function newFolderName(taken: readonly string[]): string {
  const names = new Set(taken);
  if (!names.has("New folder")) return "New folder";
  for (let n = 2; ; n++) if (!names.has(`New folder ${n}`)) return `New folder ${n}`;
}

// MK13: `plainShown` and `asShown` live in `announce.ts` (re-exported above) so Home's entry chunk does not pull atom mutations.

// MK10: a change that fails, in a person's words.

export type Action = "make" | "rename" | "move" | "copy" | "delete";

/** What a sheet says of a failure, and whether the atom it acts on is gone (its only way on is OK). */
export interface Failure {
  text: string;
  gone?: boolean;
  /** Atom could not be reached: the sheet's action becomes Try again (UX5). */
  retry?: boolean;
  /** Pressing again cannot change it: the sheet's action goes, and its way out says OK. */
  final?: boolean;
}

/** The sentence of a failure of `action` on the atom named `name` (in the folder named `folder`, for a make or a move). */
export function failureOf(action: Action, answer: Answer, name: string, folder?: string): Failure {
  const error: string | undefined = answer.data?.error;
  if (answer.status === 0) return { text: said("network.failed"), retry: true };
  switch (error) {
    case "atom.name_taken":
      return { text: `“${asShown(name)}” is already used here. Choose another name.` };
    case "atom.name_required":
      return { text: "A name is needed." };
    case "atom.name_invalid":
      return { text: "This name can't be used." };
    case "atom.not_found":
      // W3: gone or no longer to be seen, said alike; a make's or a move's folder, or the atom itself.
      if (action === "make") return { text: "That folder is no longer available." };
      return action === "move" && folder !== undefined ? { text: "That folder is no longer available." } : { text: VIEW_GONE, gone: true };
    case "atom.parent_not_found":
      // The folder a make or a move goes into is not there (H1, H10).
      return { text: "That folder is no longer available." };
    case "permission.denied": {
      const permission: string | undefined = answer.data?.permission;
      if (action === "move" && permission === "atom.share") return { text: "Moving it there would change who can see it, which you may not do." };
      if (action === "delete" && permission === "atom.delete") return { text: `You can't delete “${asShown(name)}” or something in it. Nothing was deleted.`, final: true };
      return { text: "You can no longer change this.", final: true };
    }
    case "atom.kept":
      return { text: "avioos keeps this as it is.", final: true };
    case "type.refused":
      return { text: action === "rename" ? "Its type doesn't allow this change." : `“${asShown(folder ?? name)}” doesn't take this.` };
    case "atom.cycle":
      return { text: "A folder can't go inside itself." };
    case "atom.too_deep":
      return { text: "That folder is too deep." };
    case "atom.too_many":
      return { text: "This holds too much to delete at once.", final: true };
    default:
      return { text: said(error) };
  }
}

// The requests (W1): each answers the atom it made or changed, or what failed.

export type Done = { atom: AtomSeen } | { failed: Failure };

/** MK3: a folder named `name` in `parent`. */
export async function makeFolder(parent: AtomSeen, name: string): Promise<Done> {
  const answer = await api<AtomSeen>("/api/v1/atoms", { method: "POST", body: { parent_id: parent.id, doc: { name: trimmed(name), type: "atom.folder" } } });
  return answer.ok && answer.data !== null ? { atom: answer.data } : { failed: failureOf("make", answer, trimmed(name), nameOf(parent)) };
}

/** MK3, FL12: a file named `name` in `parent`, its type decided by `inferFileType`. */
export async function makeFile(parent: AtomSeen, name: string): Promise<Done> {
  const clean = trimmed(name);
  const type = inferFileType(clean);
  const answer = await api<AtomSeen>("/api/v1/atoms", {
    method: "POST",
    body: { parent_id: parent.id, doc: { name: clean, type, text: "" } },
  });
  return answer.ok && answer.data !== null ? { atom: answer.data } : { failed: failureOf("make", answer, clean, nameOf(parent)) };
}

/** MK11: duplicates `atom` into `parentId` via `POST /api/v1/atoms/:id/copy`. */
export async function duplicateAtom(atom: AtomSeen, parentId: string): Promise<Done> {
  const answer = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(atom.id)}/copy`, {
    method: "POST",
    body: { parent_id: parentId },
  });
  return answer.ok && answer.data !== null ? { atom: answer.data } : { failed: failureOf("copy", answer, nameOf(atom)) };
}

/** The atom as the API has it now, with its revision. */
async function got(id: string): Promise<Answer<AtomSeen>> {
  return api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(id)}`);
}

/**
 * MK5: `atom` renamed `name`: its doc as read, with the new name, saying the revision read. Where
 * it changed since, it is got again: where its name is still `shown`, sent again once with what
 * was got, unseen; else what another named it is said, and `atom` is what was got, for the next press.
 */
export async function rename(atom: AtomSeen, shown: string, name: string): Promise<Done | { failed: Failure; atom: AtomSeen }> {
  let read = atom;
  if (read.doc === undefined || read.revision === undefined) {
    const now = await got(atom.id);
    if (!now.ok || now.data === null) return { failed: failureOf("rename", now, shown) };
    read = now.data;
  }
  const send = (doc: Record<string, unknown>, revision: number) => api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(atom.id)}`, { method: "PATCH", body: { doc: { ...doc, name: trimmed(name) } }, expecting: revision });
  let answer = await send(read.doc!, read.revision!);
  if (answer.status === 412) {
    const now = await got(atom.id);
    if (!now.ok || now.data === null) return { failed: failureOf("rename", now, shown) };
    if (now.data.doc?.name === shown) answer = await send(now.data.doc!, now.data.revision!);
    if (answer.status === 412) {
      const latest = now.data.doc?.name === shown ? await got(atom.id) : now;
      const theirs = latest.ok && latest.data !== null ? latest.data : now.data;
      return { failed: { text: `Someone renamed this “${asShown(nameOf(theirs))}” while you were here.` }, atom: theirs };
    }
  }
  return answer.ok && answer.data !== null ? { atom: answer.data } : { failed: failureOf("rename", answer, trimmed(name)) };
}

/** MK6: `atom` moved into `folder`. */
export async function moveInto(atom: AtomSeen, folder: AtomSeen): Promise<Done> {
  const answer = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(atom.id)}/move`, { method: "POST", body: { parent_id: folder.id } });
  if (answer.ok && answer.data !== null) return { atom: answer.data };
  // W3 says a gone atom and a gone folder alike: which it was is asked of the atom.
  if ((answer.data as { error?: string } | null)?.error === "atom.not_found" && !(await got(atom.id)).ok) return { failed: failureOf("rename", answer, nameOf(atom)) };
  return { failed: failureOf("move", answer, nameOf(atom), nameOf(folder)) };
}

/** MK7: `atom` deleted permanently, with all below it (used when Bin is refused or inside Bin). */
export async function remove(atom: AtomSeen): Promise<{ removed: true } | { failed: Failure }> {
  const answer = await api(`/api/v1/atoms/${encodeURIComponent(atom.id)}`, { method: "DELETE" });
  return answer.ok ? { removed: true } : { failed: failureOf("delete", answer, nameOf(atom)) };
}

export type MoveToBinResult =
  | { removed: number; bin: string }
  | { fallbackPermanent: true; reason: "bin.not_allowed" | "bin.full" | "bin.too_large"; text: string }
  | { failed: Failure };

/**
 * MK7, MK11: always sends `DELETE /api/v1/atoms/:id?bin=required` first.
 * When refused with `bin.not_allowed`, `bin.full`, or `bin.too_large`, callers fall back to
 * permanent delete confirmation instead of silently deleting for good.
 */
export async function moveToBin(atom: AtomSeen): Promise<MoveToBinResult> {
  const answer = await api<{ removed?: number; bin?: string; error?: string }>(
    `/api/v1/atoms/${encodeURIComponent(atom.id)}?bin=required`,
    { method: "DELETE" },
  );
  if (answer.ok && answer.data !== null && typeof answer.data.bin === "string") {
    return { removed: answer.data.removed ?? 1, bin: answer.data.bin };
  }
  const err = answer.data?.error;
  if (err === "bin.not_allowed" || err === "bin.full" || err === "bin.too_large") {
    return { fallbackPermanent: true, reason: err, text: said(err) };
  }
  return { failed: failureOf("delete", answer, nameOf(atom)) };
}

/** MK7, MK11: undoes a recent Move to Bin entry (`POST /api/v1/bin/:id/undo`), preserving shares. */
export async function undoBin(binId: string): Promise<{ atom: AtomSeen; atoms: number } | { failed: Failure }> {
  const answer = await api<{ atom?: AtomSeen; atoms?: number; error?: string }>(
    `/api/v1/bin/${encodeURIComponent(binId)}/undo`,
    { method: "POST" },
  );
  if (answer.ok && answer.data !== null && answer.data.atom !== undefined) {
    return { atom: answer.data.atom, atoms: answer.data.atoms ?? 1 };
  }
  return { failed: failureOf("delete", answer, "") };
}

// MK9: a change the shell made, told to its views at once.

export type Change =
  | { kind: "made"; atom: AtomSeen; parent: string }
  | { kind: "renamed"; atom: AtomSeen }
  | { kind: "moved"; atom: AtomSeen; from: string; to: string }
  | { kind: "deleted"; id: string; from: string };

const told = new Set<(change: Change) => void>();

/** Listens for the changes the shell makes itself. */
export function onChange(listener: (change: Change) => void): () => void {
  told.add(listener);
  return () => told.delete(listener);
}

/** Tells every view of a change the shell made, from the API's answer. */
export function tell(change: Change): void {
  askAgain();
  // MK6: a move's Banner goes with the next change.
  movedBanner.value = null;
  for (const listener of [...told]) listener(change);
}

/** The atoms of a list with a change of the shell's made in them, in the API's order (H14: by the name's code points). */
export function changedList(parent: string, atoms: readonly AtomSeen[], change: Change): AtomSeen[] | null {
  const without = (id: string) => atoms.filter(each => each.id !== id);
  switch (change.kind) {
    case "made":
      return change.parent === parent ? inOrder([...without(change.atom.id), change.atom]) : null;
    case "renamed":
      return atoms.some(each => each.id === change.atom.id) ? inOrder(atoms.map(each => (each.id === change.atom.id ? change.atom : each))) : null;
    case "moved":
      if (change.from === parent) return without(change.atom.id);
      return change.to === parent ? inOrder([...without(change.atom.id), change.atom]) : null;
    case "deleted":
      return change.from === parent ? without(change.id) : null;
  }
}

/** By the name's code points, as the store orders names (H14): `New folder 10` before `New folder 2`. */
function inOrder(atoms: AtomSeen[]): AtomSeen[] {
  const points = (text: string) => [...text].map(char => char.codePointAt(0)!);
  return atoms.sort((a, b) => {
    const [x, y] = [points(a.name), points(b.name)];
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return x.length - y.length;
  });
}

// MK9: what is said to a reader of the screen, and where the focus goes.

/** Puts the focus on a row by its atom's id, once it is drawn; else on what `fallback` names. */
export function focusRow(id: string | null, fallback = ".main .top-bar-title, .main .home-title"): void {
  let tries = 0;
  const look = () => {
    if (id === null) {
      document.querySelector<HTMLElement>(fallback)?.focus({ preventScroll: true });
      return;
    }
    const row = document.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(id)}"]`);
    if (row !== null) return row.focus({ preventScroll: false });
    if (++tries < 20) return void setTimeout(look, 25);
    document.querySelector<HTMLElement>(fallback)?.focus({ preventScroll: true });
  };
  setTimeout(look);
}

/** What each list the shell shows holds, as last drawn: for the row that takes a deleted one's place (MK9). */
export const listedOf = new Map<string, AtomSeen[]>();

/** MK3: a folder made in a stack's list, marked until the next press. */
export const marked = signal<string | null>(null);

/** Forgets all of the changes asked and made for who was signed in: nothing of one user is drawn for the next (SC3). */
export function forgetChanges(): void {
  asked.clear();
  knownHeld.clear();
  listedOf.clear();
  movedBanner.value = null;
  announced.value = null;
  sheetOpen.value = null;
  marked.value = null;
}

onSignOutClean(forgetChanges);
