// C8 of the-record-of-changes.md: an administrator reads the record of changes over HTTP.
// `GET /api/v1/changes?after=<number>&limit=<number>` answers `{ changes, read, last, missed }`.

import { AtomError, type Change, type Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { SECRET_FOLDERS, type AskerOf } from "../atoms";
import { answer, type Handler } from "../serve";
import { isAdministrator } from "../store/users";

/** The permission a token names to read the record. */
export const READ = "changes.read";

/**
 * C8: a member of the administrators and nobody else, whatever is granted; with a token, one
 * that names `changes.read` and names no atoms: the record is of the whole store (A33).
 */
function administrator(kernel: Kernel, asker: Asker): void {
  const whole = asker.scope === undefined || (asker.scope.permissions.includes(READ) && asker.scope.atoms === null);
  if (asker.how === "guest" || !isAdministrator(kernel, asker.user) || !whole) throw new AtomError("permission.denied", READ);
}

/** C8: a number of the query, written in digits and nothing else, the first where it is said twice; nothing where it is not said. */
function numberOf(query: URLSearchParams, name: string): number | undefined {
  const said = query.get(name);
  if (said === null) return undefined;
  // What the digits say is asked by the kernel (C7): sixteen of them hold every number it takes.
  if (!/^\d{1,16}$/.test(said)) throw new AtomError("input.invalid", `${name}: a whole number, in digits`);
  return Number(said);
}

/**
 * C8, W14: what no request about atoms reaches, no request about changes tells of: a change
 * of an atom that lies, or lay, at or below one of the secret folders.
 */
function hidden(kernel: Kernel): (change: Change) => boolean {
  const folders = SECRET_FOLDERS.map(urn => kernel.byUrn(urn)?.id).filter((id): id is Id => id !== undefined);
  return change => folders.some(folder => change.path.includes(folder) || change.from?.path.includes(folder) === true);
}

/** `GET /api/v1/changes`. */
export function read(kernel: Kernel, askerOf: AskerOf): Handler {
  return req => {
    const asker = askerOf(req);
    // One state of the store for who asks, the changes and the folders they are left out by.
    return kernel.reading(() => {
      // Who asks comes first: a wrong query is told to nobody else.
      administrator(kernel, asker);
      const query = new URL(req.url).searchParams;
      const after = numberOf(query, "after") ?? 0;
      const { changes, last, missed } = kernel.changes(after, numberOf(query, "limit"));
      const out = hidden(kernel);
      // `limit` counts what was read, what is left out among it: `read` is where to go on, and `last` where some were missed.
      const went = missed ? last : (changes.at(-1)?.number ?? after);
      return answer({ changes: changes.filter(change => !out(change)), read: went, last, missed });
    });
  };
}
