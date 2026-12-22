// F1, F4: which version an address that runs a flow runs now. Read from the store at every
// request: who last wrote the address has to be an administrator still and able to get the
// entry, the version has to be one an administrator let run (F2), and a version that is
// taken back stops what it runs.

import { authorOf } from "../agents/seen";
import type { Atom, Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { heldBy, marked, REGISTRY, type Held } from "../registry/places";
import { satisfies } from "../registry/ranges";
import { runsOf, type Runs } from "../registry/runs";
import { memberOfAdministrators } from "../store/users";
import type { Flow } from "./serves";

const USER = "atom.user";

/** What says a flow of a version: an address that runs one (F1), and a trigger (TR2). */
export type Says = Pick<Flow, "scope" | "name" | "version" | "range" | "flow">;

/** Why an address that runs a flow runs nothing now (F13). */
export type Nothing = "writer" | "version" | "flow";

/** What an address runs now: the archive, its file, and the flow of it; and the entry whose version says so. */
export interface Ran {
  digest: string;
  version: string;
  file: string;
  flow: string;
  entry: Id;
  /** PT1: administrator user id who last wrote this version's `runs` mark. */
  allowedBy: Id;
}

/** F1, F4: a user that is there, is on, and is a member of the administrators. */
async function administers(kernel: KernelReader, id: Id | null): Promise<Atom | null> {
  const user = id === null ? null : await kernel.get(id);
  return user !== null && user.type === USER && user.doc.off !== true && (await memberOfAdministrators(kernel, user.id)) ? user : null;
}

/** F4: what was let run of a version, when who said it last is an administrator still. */
async function letRun(kernel: KernelReader, entry: Id, version: string): Promise<{ runs: Runs; allowedBy: Id } | null> {
  const said = await runsOf(kernel, entry, version);
  const admin = said !== null ? await administers(kernel, authorOf(said.mark)) : null;
  return said !== null && admin !== null ? { runs: said.runs, allowedBy: admin.id } : null;
}

/** PT1: administrator user id who last wrote `(entry, version)`'s `runs` mark, if still an administrator. */
export async function allowedByOf(kernel: KernelReader, entry: Id, version: string): Promise<Id | null> {
  return (await letRun(kernel, entry, version))?.allowedBy ?? null;
}

/**
 * F1: the user the atom says wrote it last, as that user is now: an administrator who may
 * get the entry. F4: a version may run when it has `runs`, said last by an administrator,
 * and is not withdrawn; a range gives the highest such version that satisfies it, and a
 * version said by its number is that version. Where the version so found is taken back,
 * nothing is run: the range does not go on to the one before it. `held` keeps what an entry
 * holds for those that ask in one state of the store (a look of the triggers, TR12).
 */
export async function ranBy(kernel: KernelReader, atom: Atom, serves: Says, held?: Map<Id, Held>): Promise<Ran | { nothing: Nothing }> {
  // AG12: an address an agent wrote last gives no authority.
  const writer = await administers(kernel, authorOf(atom));
  const registry = await kernel.byUrn(REGISTRY);
  const scope = registry === null ? null : await kernel.child(registry.id, serves.scope);
  const entry = scope === null ? null : await kernel.child(scope.id, serves.name);
  if (writer === null || entry === null || !(await kernel.can(writer.id, "atom.get", entry.id))) return { nothing: "writer" };
  let found: { name: string; runs: Runs; allowedBy: Id; yanked: boolean } | null = null;
  if (serves.range === null) {
    const allowed = (await marked(kernel, entry.id, "withdrawn", serves.version)) ? null : await letRun(kernel, entry.id, serves.version);
    if (allowed !== null) found = { name: serves.version, runs: allowed.runs, allowedBy: allowed.allowedBy, yanked: await marked(kernel, entry.id, "yanked", serves.version) };
  } else {
    const range = serves.range;
    // By the names of the entry's children alone (H20); a mark is read only of a version that satisfies and has one.
    // TR12: read once for all that ask in one state of the store, where the one who asks keeps it.
    const has = held?.get(entry.id) ?? (await heldBy(kernel, entry.id));
    held?.set(entry.id, has);
    for (const { name, version } of has.versions) {
      // What is let run is few among the versions: asked first, before the range is read against each.
      if (!has.runs.has(name) || has.withdrawn.has(name) || !satisfies(version, range)) continue;
      const allowed = await letRun(kernel, entry.id, name);
      if (allowed === null) continue;
      found = { name, runs: allowed.runs, allowedBy: allowed.allowedBy, yanked: has.yanked.has(name) };
      break;
    }
  }
  if (found === null || found.yanked) return { nothing: "version" };
  if (!found.runs.flows.includes(serves.flow)) return { nothing: "flow" };
  const digest = await archiveOf(kernel, entry.id, found.name);
  if (digest === null) return { nothing: "version" };
  return { digest, version: found.name, file: found.runs.file, flow: serves.flow, entry: entry.id, allowedBy: found.allowedBy };
}

/**
 * RN10: what a run that waits runs now: the version by its number, for the user who answered
 * for what began the run. As F4 asks a version said by its number: let run by an
 * administrator, neither withdrawn nor taken back, and saying the flow.
 */
export async function ranAs(kernel: KernelReader, by: Id | null, entry: Id, version: string, flow: string): Promise<Ran | { nothing: Nothing }> {
  const writer = await administers(kernel, by);
  const at = await kernel.get(entry);
  if (writer === null || at === null || !(await kernel.can(writer.id, "atom.get", at.id))) return { nothing: "writer" };
  const allowed = (await marked(kernel, at.id, "withdrawn", version)) ? null : await letRun(kernel, at.id, version);
  if (allowed === null || (await marked(kernel, at.id, "yanked", version))) return { nothing: "version" };
  if (!allowed.runs.flows.includes(flow)) return { nothing: "flow" };
  const digest = await archiveOf(kernel, at.id, version);
  if (digest === null) return { nothing: "version" };
  return { digest, version, file: allowed.runs.file, flow, entry: at.id, allowedBy: allowed.allowedBy };
}

/** The archive of a version, when it has one. */
async function archiveOf(kernel: KernelReader, entry: Id, version: string): Promise<string | null> {
  const atom = await kernel.child(entry, version);
  const digest = atom === null ? undefined : ((atom.doc.files ?? {}) as Record<string, { digest?: unknown }>).build?.digest;
  return typeof digest === "string" ? digest : null;
}

/**
 * F6: whether a version still may run and still says this archive and this file: its `runs`
 * not taken back or said of another file, the one who said it an administrator still, the
 * version neither taken back nor withdrawn, its archive the same.
 */
export async function stillRuns(kernel: KernelReader, entry: Id, version: string, digest: string, file: string): Promise<boolean> {
  if ((await marked(kernel, entry, "withdrawn", version)) || (await marked(kernel, entry, "yanked", version))) return false;
  return (await letRun(kernel, entry, version))?.runs.file === file && (await archiveOf(kernel, entry, version)) === digest;
}
