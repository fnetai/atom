// Every failure has a name, those of the store included. A rule that was broken is an
// AtomError already; what the store itself refuses is given a name here.

import { AtomError } from "../../contract/model";

/** The failure by its name: an AtomError as it is, an error of the store named, anything else as it came. */
export function nameOf(error: unknown, where?: string): unknown {
  if (error instanceof AtomError) return error;
  const read = said(error);
  if (read === null) return error;
  const { code, errno, constraint, message } = read;

  // PostgreSQL (`Bun.SQL` `PostgresError` — CL1, CL3): map SQLSTATEs and driver codes without leaking URLs/secrets.
  if (code.startsWith("ERR_POSTGRES_") || (errno !== null && /^[0-9A-Z]{5}$/.test(errno))) {
    if (errno === "55P03" || errno === "57014") {
      return new AtomError("store.busy", where ? `${where}: another Atom is writing to this store` : "another Atom is writing to this store", error);
    }
    if (errno === "23505") {
      if (constraint === "atom_ix_sibling") return new AtomError("atom.name_taken", undefined, error);
      if (constraint === "atom_ix_urn_one") return new AtomError("atom.urn_taken", undefined, error);
    }
    const safeMsg = where ? `${where}: store operation failed` : `store operation failed (${errno ?? code})`;
    return new AtomError("store.failed", safeMsg, error);
  }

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
function said(error: unknown): { code: string; errno: string | null; constraint: string | null; message: string } | null {
  try {
    const rec = error as { code?: unknown; errno?: unknown; constraint?: unknown; message?: unknown } | null;
    const code = rec?.code;
    const errno = typeof rec?.errno === "string" ? rec.errno : null;
    if (typeof code !== "string" && errno === null) return null;
    const constraint = typeof rec?.constraint === "string" ? rec.constraint : null;
    const message = rec?.message;
    return { code: typeof code === "string" ? code : "", errno, constraint, message: typeof message === "string" ? message : "" };
  } catch {
    return null;
  }
}

const TRANSIENT_NET_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "ENOTFOUND"]);

/**
 * CL1, CL3, GR2–GR3: true when an error indicates the store or connection itself is temporarily
 * unavailable (so background workers must wait and retry rather than skip a note or item).
 * Checks `error` and its `.cause` chain safely without letting hostile getters throw.
 */
export function isTransientStoreError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = error;
  while (cur !== null && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof AtomError && cur.code === "store.busy") return true;
    const read = said(cur);
    if (read !== null) {
      const { code, errno, message } = read;
      if (errno !== null && (errno.startsWith("08") || errno.startsWith("57P") || errno.startsWith("53"))) return true;
      if (code.startsWith("ERR_POSTGRES_") && code !== "ERR_POSTGRES_SERVER_ERROR") return true;
      if (code === "SQLITE_FULL" || code.startsWith("SQLITE_IOERR") || code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) {
        return true;
      }
      if (TRANSIENT_NET_CODES.has(code)) return true;
      const lower = message.toLowerCase();
      if (
        lower.includes("connection closed") ||
        lower.includes("connection terminated") ||
        lower.includes("connection refused") ||
        lower.includes("connection reset") ||
        lower.includes("broken pipe")
      ) {
        return true;
      }
    }
    try {
      cur = (cur as { cause?: unknown }).cause;
    } catch {
      break;
    }
  }
  return false;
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
