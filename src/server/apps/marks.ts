// SH6, SH7: an app is a version that an administrator let open atoms: a mark `app:<version>`
// beside it, saying which types it opens, what it is granted and for which types it is the
// administrator's choice. Read here; said by a request of its own (`mark.ts`).

import type { Atom, Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { marked, markName, registryOf } from "../registry/places";
import { isAdministrator } from "../store/users";
import { appSaid, ASKS, type Ask, type AppSaid } from "./said";

const USER = "atom.user";

/** SH6: what a mark says. */
export interface AppMark {
  opens: string[];
  grants: Ask[];
  defaults: string[];
}

/** An app as it stands: its mark, where it lies, what its version says and what it was let. */
export interface App {
  mark: Atom;
  scope: Atom;
  entry: Atom;
  version: Atom;
  said: AppSaid;
  let: AppMark;
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

/** What a mark's doc says, where it says it as SH6 writes it. */
export function readMark(mark: Atom | null): AppMark | null {
  if (mark === null) return null;
  const { opens, grants, defaults } = mark.doc;
  if (!isStrings(opens) || !isStrings(grants) || !isStrings(defaults) || !grants.every(grant => (ASKS as readonly string[]).includes(grant))) return null;
  return { opens, grants: grants as Ask[], defaults };
}

/** SH6: the one who said the mark is a user that is there, is on, and is a member of the administrators. */
function standsBy(kernel: Kernel, id: Id | null): boolean {
  const user = id === null ? null : kernel.get(id);
  return user !== null && user.type === USER && user.doc.off !== true && isAdministrator(kernel, user.id);
}

/** SH6: the app of a version, where it is one: its mark is as SH6 writes it, said by an administrator, and the version is neither taken back nor withdrawn. */
export function appOf(kernel: Kernel, scope: Atom, entry: Atom, version: Atom): App | null {
  const mark = kernel.child(entry.id, markName("app", version.name));
  const let_ = readMark(mark);
  if (mark === null || let_ === null || !standsBy(kernel, mark.updated_by)) return null;
  if (marked(kernel, entry.id, "yanked", version.name) || marked(kernel, entry.id, "withdrawn", version.name)) return null;
  let said: AppSaid | null;
  try {
    said = appSaid(version.doc);
  } catch {
    said = null;
  }
  return said === null ? null : { mark, scope, entry, version, said, let: let_ };
}

/** The app whose mark has this id, where it is one. */
export function appById(kernel: Kernel, id: Id): App | null {
  const mark = kernel.get(id);
  if (mark === null || !mark.name.startsWith("app:") || mark.parent_id === null) return null;
  const entry = kernel.get(mark.parent_id);
  const scope = entry === null || entry.parent_id === null ? null : kernel.get(entry.parent_id);
  const registry = registryOf(kernel);
  if (entry === null || scope === null || scope.parent_id !== registry.id) return null;
  const version = kernel.child(entry.id, mark.name.slice("app:".length));
  return version === null ? null : appOf(kernel, scope, entry, version);
}

const PAGE = 1000;

/** Every name under an atom, a page at a time, from `after`, while `keep` says so. */
function* namesUnder(kernel: Kernel, parent: Id, after?: string): Generator<string> {
  for (let from = after; ; ) {
    const names = kernel.namesOfChildren(parent, PAGE, from);
    yield* names;
    if (names.length < PAGE) return;
    from = names.at(-1);
  }
}

/**
 * SH7: every app there is. The marks lie beside their versions, so every entry is asked for the names that begin `app:`,
 * from that name on: one search for an entry without one. As many entries as the registry has; a home cloud has few.
 */
export function allApps(kernel: Kernel): App[] {
  const registry = registryOf(kernel);
  const apps: App[] = [];
  for (const scopeName of namesUnder(kernel, registry.id)) {
    const scope = kernel.child(registry.id, scopeName);
    if (scope === null) continue;
    for (const entryName of namesUnder(kernel, scope.id)) {
      const entry = kernel.child(scope.id, entryName);
      if (entry === null) continue;
      for (const name of namesUnder(kernel, entry.id, "app:")) {
        if (!name.startsWith("app:")) break;
        const version = kernel.child(entry.id, name.slice("app:".length));
        const app = version === null ? null : appOf(kernel, scope, entry, version);
        if (app !== null) apps.push(app);
      }
    }
  }
  return apps;
}
