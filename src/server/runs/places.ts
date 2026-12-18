// RN3: where the runs that wait are kept. `runs` is Atom's own, one of the secret folders;
// in it lies one folder for each address or trigger that began a run that is kept, named by
// that atom's id; and in that the run, named by its own id and found by its urn.

import type { Atom, Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";

export const RUNS = "runs";
export const SOURCE = "run.source";
export const RUN = "run";
/** AS3: private ask-role mappings under `runs` (one `run.entry` folder per registry entry, one `run.roles` atom per version). */
export const RUN_ENTRY = "run.entry";
export const RUN_ROLES = "run.roles";
/** VT5: private secret bindings under `runs` (one `run.secrets` folder named `secrets:<version>` per version under `run.entry`, containing `run.secret` atoms). */
export const RUN_SECRETS = "run.secrets";
export const RUN_SECRET = "run.secret";
/** RN1: an id of a run, and a key of a leg: 22 characters of `A-Z a-z 0-9 _ -`. */
export const ID = /^[A-Za-z0-9_-]{22}$/;

/** The folder of the runs, where the seed has made it (RN19). */
export async function runsOf(kernel: KernelReader): Promise<Atom | null> {
  const folder = await kernel.byUrn(RUNS);
  return folder !== null && folder.type === RUNS ? folder : null;
}

/** The folder of what began runs, by that atom's id. */
export async function sourceOf(kernel: KernelReader, runs: Id, began: Id): Promise<Atom | null> {
  const folder = await kernel.child(runs, began);
  return folder !== null && folder.type === SOURCE ? folder : null;
}

/** RN3: an atom is a run only where it is of the type `run` and lies in a folder of what began it, under `runs`. */
export async function runOf(kernel: KernelReader, id: string): Promise<{ run: Atom; source: Atom } | null> {
  if (!ID.test(id)) return null;
  const run = await kernel.byUrn(`run/${id}`);
  const source = run === null || run.type !== RUN || run.parent_id === null ? null : await kernel.get(run.parent_id);
  const runs = source === null || source.type !== SOURCE || source.parent_id === null ? null : await runsOf(kernel);
  return run !== null && source !== null && runs !== null && source.parent_id === runs.id ? { run, source } : null;
}

/** RN1: 22 characters made by chance: 128 bits from the system's generator. */
export function chance(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
}

/** RN7: a key is kept as its SHA-256 digest, as a token is (A31). */
export function digestOf(key: string): string {
  return new Bun.CryptoHasher("sha256").update(key).digest("hex");
}
