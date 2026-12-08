// Every failure has a name, those of the store included. A rule that was broken is an
// AtomError already; what the store itself refuses is given a name here.

import { AtomError } from "../../contract/model";

/** The failure by its name: an AtomError as it is, an error of the store named, anything else as it came. */
export function nameOf(error: unknown, where?: string): unknown {
  if (error instanceof AtomError) return error;
  const read = said(error);
  if (read === null) return error;
  const { code, message } = read;
  if (!code.startsWith("SQLITE_")) return error;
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

/**
 * The code and the message of what was thrown, when it has a code. What was thrown can be
 * anything, also something that throws when it is asked what it is: that has neither.
 */
function said(error: unknown): { code: string; message: string } | null {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string") return null;
    const message = (error as { message?: unknown }).message;
    return { code, message: typeof message === "string" ? message : "" };
  } catch {
    return null;
  }
}

/** Runs `work`; what it throws leaves with a name. */
export function named<T>(work: () => T, where?: string): T {
  try {
    return work();
  } catch (error) {
    throw nameOf(error, where);
  }
}

/**
 * What went wrong while a store was being opened, by its name. Only Atom's own work runs
 * there: what the system refused about a file (the store, its folder, its copy) carries
 * the name of a system error, and is a failure of the store. Inside an operation the same
 * is not done, and what a caller throws from its own work in a transaction leaves as it
 * came, whatever it is (`Kernel.transaction`).
 */
export function unopened(error: unknown, file: string): unknown {
  const named = nameOf(error, file);
  if (named instanceof AtomError) return named;
  const read = said(error);
  if (read === null || !/^E[A-Z0-9]+$/.test(read.code)) return error;
  return new AtomError("store.failed", `${file}: ${read.message}`, error);
}
