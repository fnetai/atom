// SH6, SH7: an app is a version that an administrator let open atoms: a mark `app:<version>`
// beside it, saying which types it opens, what it is granted and for which types it is the
// administrator's choice. Read here; said by a request of its own (`mark.ts`).

import { authorOf } from "../agents/seen";
import type { Atom, Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { marked, markName, registryOf } from "../registry/places";
import { order as orderVersion, readVersion } from "../registry/versions";
import { memberOfAdministrators } from "../store/users";
import {
  BUILTIN_APPS,
  findBuiltinManifest,
  isBuiltinDisabled,
  isSeedBuiltinScope,
  markMatchesBuiltinManifest,
  readBuiltinNarrowedGrants,
  versionArchiveDigest,
  versionMatchesBuiltinManifest,
  type BuiltinAppSpec,
} from "./builtin";
import { appSaid, ASKS, type Ask, type AppSaid } from "./said";

const USER = "atom.user";

/** SH6, FL14: what a mark says. */
export interface AppMark {
  opens: string[];
  grants: Ask[];
  defaults: string[];
  /** FL14: true only for system-marked built-in `@avioos` apps verified against the running binary's manifest. */
  builtin?: boolean;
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

/** What a mark's doc says, where it says it as SH6 / FL14 writes it. */
export function readMark(mark: Atom | null): AppMark | null {
  if (mark === null) return null;
  const { opens, grants, defaults, builtin } = mark.doc;
  if (!isStrings(opens) || !isStrings(grants) || !isStrings(defaults) || !grants.every(grant => (ASKS as readonly string[]).includes(grant))) return null;
  if (builtin !== undefined && typeof builtin !== "boolean") return null;
  return { opens, grants: grants as Ask[], defaults, ...(builtin === true ? { builtin: true } : {}) };
}

/** SH6: the one who said the mark is a user that is there, is on, and is a member of the administrators. */
async function standsBy(kernel: KernelReader, id: Id | null): Promise<boolean> {
  const user = id === null ? null : await kernel.get(id);
  return user !== null && user.type === USER && user.doc.off !== true && (await memberOfAdministrators(kernel, user.id));
}

/**
 * SH6, FL14: the app of a version, where it is one:
 * - For marks under `registry/avioos` or carrying `builtin: true`, ALL six anti-forgery conditions must hold:
 *   (1) `scope` is the genuine seed `registry/avioos` scope (`created_by === null && name === "@avioos"`),
 *   (2) `mark.doc.builtin === true`,
 *   (3) written by Atom itself (`mark.created_by === null && mark.updated_by === null`),
 *   (4) the entry has no `builtin:disabled` mark,
 *   (5) the version's `(entry.name, version.name, archive.digest, doc.app)` match the running binary's compiled-in manifest, and
 *   (6) the mark's `(opens, grants, defaults)` stay within what that manifest declares (and any entry-level `builtin:grants` narrowing).
 * - Otherwise, the mark must be said by an active administrator (`standsBy`).
 * In both cases the version must be neither yanked nor withdrawn.
 */
export async function appOf(
  kernel: KernelReader,
  scope: Atom,
  entry: Atom,
  version: Atom,
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<App | null> {
  const mark = await kernel.child(entry.id, markName("app", version.name));
  const let_ = readMark(mark);
  if (mark === null || let_ === null) return null;
  if (let_.builtin === true || isSeedBuiltinScope(scope)) {
    if (
      let_.builtin !== true ||
      !isSeedBuiltinScope(scope) ||
      mark.created_by !== null ||
      mark.updated_by !== null ||
      (await isBuiltinDisabled(kernel, entry.id))
    ) {
      return null;
    }
    const spec = findBuiltinManifest(entry.name, version.name, versionArchiveDigest(version), manifest);
    const narrowed = await readBuiltinNarrowedGrants(kernel, entry.id);
    if (spec === null || !versionMatchesBuiltinManifest(version, spec) || !markMatchesBuiltinManifest(let_, spec, narrowed)) {
      return null;
    }
  } else if (!(await standsBy(kernel, authorOf(mark)))) {
    return null;
  }
  if ((await marked(kernel, entry.id, "yanked", version.name)) || (await marked(kernel, entry.id, "withdrawn", version.name))) return null;
  let said: AppSaid | null;
  try {
    said = appSaid(version.doc);
  } catch {
    said = null;
  }
  return said === null ? null : { mark, scope, entry, version, said, let: let_ };
}

/**
 * #297 (SH10, SH13, FL14): returns true ONLY when `app` is a verified shipped built-in `@avioos` app
 * (mark `builtin: true`, genuine seed `registry/avioos` scope, written by Atom itself, not disabled,
 * and archive SHA-256 digest + `doc.app` + mark all match the running binary's compiled-in manifest).
 * An app from outside with the same name ALWAYS returns `false`.
 */
export async function isShippedBuiltin(
  kernel: KernelReader,
  app: App,
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<boolean> {
  if (
    app.let.builtin !== true ||
    !isSeedBuiltinScope(app.scope) ||
    app.mark.created_by !== null ||
    app.mark.updated_by !== null ||
    (await isBuiltinDisabled(kernel, app.entry.id))
  ) {
    return false;
  }
  const spec = findBuiltinManifest(app.entry.name, app.version.name, versionArchiveDigest(app.version), manifest);
  if (spec === null) return false;
  const narrowed = await readBuiltinNarrowedGrants(kernel, app.entry.id);
  return versionMatchesBuiltinManifest(app.version, spec) && markMatchesBuiltinManifest(app.let, spec, narrowed);
}

/** #297 (SH12): compares two version strings newest-first using Atom's strict G3 semver ordering (`registry/versions.ts`). */
export function compareVersionsDesc(a: string, b: string): number {
  const va = readVersion(a);
  const vb = readVersion(b);
  if (va !== null && vb !== null) {
    const diff = orderVersion(vb, va);
    if (diff !== 0) return diff;
  } else if (va !== null || vb !== null) {
    return va !== null ? -1 : 1;
  }
  return b.localeCompare(a);
}

/** The app whose mark has this id, where it is one. */
export async function appById(kernel: KernelReader, id: Id, manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS): Promise<App | null> {
  const mark = await kernel.get(id);
  if (mark === null || !mark.name.startsWith("app:") || mark.parent_id === null) return null;
  const entry = await kernel.get(mark.parent_id);
  const scope = entry === null || entry.parent_id === null ? null : await kernel.get(entry.parent_id);
  const registry = await registryOf(kernel);
  if (entry === null || scope === null || scope.parent_id !== registry.id) return null;
  const version = await kernel.child(entry.id, mark.name.slice("app:".length));
  return version === null ? null : await appOf(kernel, scope, entry, version, manifest);
}

/** #297 (SH12, SH15): all active allowed versions of a registry entry, newest version first. */
export async function appsOfEntry(
  kernel: KernelReader,
  entryId: Id,
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<App[]> {
  const entry = await kernel.get(entryId);
  if (entry === null || entry.parent_id === null) return [];
  const scope = await kernel.get(entry.parent_id);
  const registry = await registryOf(kernel);
  if (scope === null || scope.parent_id !== registry.id) return [];
  const apps: App[] = [];
  for await (const name of namesUnder(kernel, entry.id, "app:")) {
    if (!name.startsWith("app:")) break;
    const version = await kernel.child(entry.id, name.slice("app:".length));
    const app = version === null ? null : await appOf(kernel, scope, entry, version, manifest);
    if (app !== null) apps.push(app);
  }
  apps.sort(
    (a, b) =>
      compareVersionsDesc(a.version.name, b.version.name) ||
      b.mark.created_at.localeCompare(a.mark.created_at) ||
      Buffer.compare(Buffer.from(a.mark.id), Buffer.from(b.mark.id)),
  );
  return apps;
}

/** SH15: every `app:*` mark atom under a registry entry, including marks that do not stand right now. */
export async function entryAppMarks(
  kernel: KernelReader,
  entryId: Id,
): Promise<{ entry: Atom; scope: Atom; marks: Atom[] } | null> {
  const entry = await kernel.get(entryId);
  if (entry === null || entry.parent_id === null) return null;
  const scope = await kernel.get(entry.parent_id);
  const registry = await registryOf(kernel);
  if (scope === null || scope.parent_id !== registry.id) return null;
  const marks: Atom[] = [];
  for await (const name of namesUnder(kernel, entry.id, "app:")) {
    if (!name.startsWith("app:")) break;
    const mark = await kernel.child(entry.id, name);
    if (mark !== null) marks.push(mark);
  }
  return { entry, scope, marks };
}

/** #297 (SH15): resolves either an active app mark ID or a registry entry ID to its active app (newest version if by entry ID). */
export async function appByMarkOrEntry(
  kernel: KernelReader,
  id: Id,
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<App | null> {
  const byMark = await appById(kernel, id, manifest);
  if (byMark !== null) return byMark;
  const byEntry = await appsOfEntry(kernel, id, manifest);
  return byEntry[0] ?? null;
}

const PAGE = 1000;

/** Every name under an atom, a page at a time, from `after`, while `keep` says so. */
async function* namesUnder(kernel: KernelReader, parent: Id, after?: string): AsyncGenerator<string> {
  for (let from = after; ; ) {
    const names = await kernel.namesOfChildren(parent, PAGE, from);
    yield* names;
    if (names.length < PAGE) return;
    from = names.at(-1);
  }
}

/**
 * SH7: every app there is. The marks lie beside their versions, so every entry is asked for the names that begin `app:`,
 * from that name on: one search for an entry without one. As many entries as the registry has; a home cloud has few.
 */
export async function allApps(kernel: KernelReader, manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS): Promise<App[]> {
  const registry = await registryOf(kernel);
  const apps: App[] = [];
  for await (const scopeName of namesUnder(kernel, registry.id)) {
    const scope = await kernel.child(registry.id, scopeName);
    if (scope === null) continue;
    for await (const entryName of namesUnder(kernel, scope.id)) {
      const entry = await kernel.child(scope.id, entryName);
      if (entry === null) continue;
      for await (const name of namesUnder(kernel, entry.id, "app:")) {
        if (!name.startsWith("app:")) break;
        const version = await kernel.child(entry.id, name.slice("app:".length));
        const app = version === null ? null : await appOf(kernel, scope, entry, version, manifest);
        if (app !== null) apps.push(app);
      }
    }
  }
  return apps;
}
