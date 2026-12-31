// MK3 to MK7, MK10, MK11 (the-shell-changes-atoms.md): atom mutation requests, name checks,
// and failure copy, loaded lazily after the first drawing of Atoms so the route stays within SH4's
// 96 KiB incremental JS budget.

import { inferFileType } from "../shared/file-type";
import { asShown } from "./announce";
import { api, type Answer } from "./api";
import type { Action, ActionPress, Done, Failure, MoveToBinResult } from "./changing";
import { trimmed } from "./changing-names";
import { nameOf } from "./names";
import type { AtomSeen } from "./state";
import { VIEW_GONE, said } from "./words";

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
      return answer.status >= 500 || error === "session.ended"
        ? { text: said(error), retry: true }
        : { text: said(error) };
  }
}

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

/** MK5: another's new name, said; the next press sends with what was got. */
const renamedMeanwhile = (theirs: AtomSeen): Failure => ({ text: `Someone renamed this “${asShown(nameOf(theirs))}” while you were here.` });

/**
 * MK5: `atom` renamed `name`: its doc as read, with the new name, saying the revision read. Where
 * it changed since, it is got again: where its name is still `shown`, sent again once with what
 * was got, unseen; else what another named it is said, and `atom` is what was got, for the next press.
 */
export async function rename(atom: AtomSeen, shown: string, name: string, press?: ActionPress): Promise<Done | { failed: Failure; atom: AtomSeen }> {
  const stopped = (): { failed: Failure } => ({ failed: { text: "" } });
  let read = atom;
  if (read.doc === undefined || read.revision === undefined) {
    if (press !== undefined && !press.still()) return stopped();
    const now = await got(atom.id);
    if (press !== undefined && !press.still()) return stopped();
    if (!now.ok || now.data === null) return { failed: failureOf("rename", now, shown) };
    // A row's atom comes without its doc: what is read only now can have another's name already.
    if (nameOf(now.data) !== shown) return { failed: renamedMeanwhile(now.data), atom: now.data };
    read = now.data;
  }
  const send = (doc: Record<string, unknown>, revision: number) => api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(atom.id)}`, { method: "PATCH", body: { doc: { ...doc, name: trimmed(name) } }, expecting: revision });
  if (press !== undefined && !press.still()) return stopped();
  let answer = await send(read.doc!, read.revision!);
  if (press !== undefined && !press.still()) return stopped();
  if (answer.status === 412) {
    const now = await got(atom.id);
    if (press !== undefined && !press.still()) return stopped();
    if (!now.ok || now.data === null) return { failed: failureOf("rename", now, shown) };
    if (now.data.doc?.name === shown) {
      answer = await send(now.data.doc!, now.data.revision!);
      if (press !== undefined && !press.still()) return stopped();
    }
    if (answer.status === 412) {
      const latest = now.data.doc?.name === shown ? await got(atom.id) : now;
      if (press !== undefined && !press.still()) return stopped();
      const theirs = latest.ok && latest.data !== null ? latest.data : now.data;
      return { failed: renamedMeanwhile(theirs), atom: theirs };
    }
  }
  return answer.ok && answer.data !== null ? { atom: answer.data } : { failed: failureOf("rename", answer, trimmed(name)) };
}

/** MK6: `atom` moved into `folder`. */
export async function moveInto(atom: AtomSeen, folder: AtomSeen, press?: ActionPress): Promise<Done> {
  if (press !== undefined && !press.still()) return { failed: { text: "" } };
  const answer = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(atom.id)}/move`, { method: "POST", body: { parent_id: folder.id } });
  if (press !== undefined && !press.still()) return { failed: { text: "" } };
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
