// Every failure has a name, those of the store included. A rule that was broken is an
// AtomError already; what the store itself refuses is given a name here.

import { AtomError } from "../../contract/model";

/** The failure by its name: an AtomError as it is, an error of the store named, anything else as it came. */
export function nameOf(error: unknown, where?: string): unknown {
  if (error instanceof AtomError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !code.startsWith("SQLITE_")) return error;
  const message = (error as Error).message;
  const about = where ? `${where}: ${message}` : `${code}: ${message}`;

  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) {
    return new AtomError("store.busy", where ? `${where}: another Atom is writing to this store` : "another Atom is writing to this store", error);
  }
  // The kernel checks these rules itself, inside the transaction that writes. The indexes
  // stand behind the checks: when one of them speaks, the rule still has its name.
  if (code === "SQLITE_CONSTRAINT_UNIQUE" && message.includes("atom_ix_sibling")) return new AtomError("atom.name_taken", undefined, error);
  if (code === "SQLITE_CONSTRAINT_UNIQUE" && message.includes("atom.urn")) return new AtomError("atom.urn_taken", undefined, error);
  return new AtomError("store.failed", about, error);
}

/** Runs `work`; what it throws leaves with a name. */
export function named<T>(work: () => T, where?: string): T {
  try {
    return work();
  } catch (error) {
    throw nameOf(error, where);
  }
}
