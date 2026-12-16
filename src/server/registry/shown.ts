// G12: what is answered of a scope, an entry and a version.

import type { Atom, JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { within, type Asker } from "../asker";
import { readable } from "../atoms";
import { RUN } from "../gateway/places";
import { plainRoles, readRunRoles, type RunRoles } from "../runs/roles";
import { isActiveAdministrator } from "../activity/access";
import { isAdministrator } from "../store/users";
import { shownRunSecrets } from "../vault/bindings";
import { VAULT_READ } from "../vault/places";
import { marked } from "./places";
import { runsOf, type Runs } from "./runs";

/** G4: what Atom sets in a version's doc. */
export const SET_BY_ATOM = ["name", "type", "files"] as const;
/** G4: what a `doc` may not hold: what Atom sets, what it answers of a version beside its doc (G12), and the mark of a system atom. */
export const RESERVED = [...SET_BY_ATOM, "yanked", "withdrawn", "runs", "system"] as const;

/** Of a scope that the one who asks may not get, its name and nothing else. */
export function shownScope(kernel: Kernel, asker: Asker, scope: Atom): JsonObject {
  return readable(kernel, asker, scope) !== null ? { id: scope.id, name: scope.name } : { name: scope.name };
}

export function shownEntry(entry: Atom): JsonObject {
  return { id: entry.id, name: entry.name, kind: entry.type };
}

/** A version's `doc` as it was published: without what Atom set. */
export function publishedDoc(version: Atom): JsonObject {
  // Made of its entries, not set key by key: a key named `__proto__` is a key as any other.
  return Object.fromEntries(Object.entries(version.doc).filter(([key]) => !(SET_BY_ATOM as readonly string[]).includes(key)));
}

/** AS3, A33, SH18: whether the caller passes F2's authorization check to see private `runs.roles` / `runs.direct`. */
export function canSeeRunRoles(kernel: Kernel, asker: Asker, version: Atom): boolean {
  return asker.how !== "guest" && isAdministrator(kernel, asker.user) && (asker.scope === undefined || within(kernel, asker.scope, RUN, version));
}

/** VT5, G12: whether the caller may see private `runs.secrets` (admin session, or unbound admin token naming `vault.read`). */
export function canSeeRunSecrets(kernel: Kernel, asker: Asker): boolean {
  const whole =
    asker.how === "session" ||
    (asker.how === "token" && asker.scope !== undefined && asker.scope.atoms === null && asker.scope.permissions.includes(VAULT_READ));
  return whole && isActiveAdministrator(kernel, asker.user);
}

export function shownVersion(
  version: Atom,
  marks: { yanked: boolean; withdrawn: boolean; runs: Runs | null; runRoles?: RunRoles | null; runSecrets?: JsonObject | null },
): JsonObject {
  const runRoles = marks.runRoles ?? null;
  const runSecrets = marks.runSecrets ?? null;
  return {
    id: version.id,
    version: version.name,
    doc: publishedDoc(version),
    files: (version.doc.files ?? {}) as JsonObject,
    yanked: marks.yanked,
    withdrawn: marks.withdrawn,
    // F2, AS3, VT5: what an administrator let run of it; private `roles`/`direct` and `secrets` are included only when authorized.
    runs:
      marks.runs === null
        ? false
        : {
            file: marks.runs.file,
            flows: [...marks.runs.flows],
            ...(runRoles?.roles !== undefined ? { roles: plainRoles(runRoles.roles) } : {}),
            ...(runRoles?.direct === true ? { direct: true } : {}),
            ...(runSecrets !== null ? { secrets: runSecrets } : {}),
          },
    published_at: version.created_at,
    published_by: version.created_by,
  };
}

/** G4, G6, G14, G15, AS3, VT5: a version with its scope and its entry, and its marks as they are now. */
export function shownWhole(kernel: Kernel, asker: Asker, scope: Atom, entry: Atom, version: Atom): JsonObject {
  const runs = runsOf(kernel, entry.id, version.name)?.runs ?? null;
  const runRoles = runs !== null && canSeeRunRoles(kernel, asker, version) ? readRunRoles(kernel, entry.id, version.name) : null;
  const runSecrets = runs !== null && canSeeRunSecrets(kernel, asker) ? shownRunSecrets(kernel, entry.id, version.name) : null;
  const marks = { yanked: marked(kernel, entry.id, "yanked", version.name), withdrawn: marked(kernel, entry.id, "withdrawn", version.name), runs, runRoles, runSecrets };
  return { scope: shownScope(kernel, asker, scope), entry: shownEntry(entry), version: shownVersion(version, marks) };
}
