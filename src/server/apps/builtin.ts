// FL13, FL14, SH6, SH7, SH16, SH21, CL8: compiled-in data-only manifest of built-in `@avioos`
// apps, anti-forgery verification helpers, and idempotent bidirectional startup sync.

import type { Atom, JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader, KernelWriter } from "../../kernel/kernel";
import type { Files } from "../registry/files/folder";
import { hold } from "../registry/files/waiting";
import { BUILTIN_SCOPE, BUILTIN_SCOPE_URN } from "../registry/names";
import { MARK, markName, marked, registryOf, SCOPE } from "../registry/places";
import type { Log } from "../serve";
import { buildBuiltinManifest, type BuiltinAppSpec } from "./builtin-macro" with { type: "macro" };
import { forgetApp, migrateChoices } from "./consent";
import { appSaid, ASKS, type Ask } from "./said";

export type { BuiltinAppSpec };

/** FL14: entry-level mark name persisted when an active administrator disables a built-in app (`{ app: false }`). */
export const BUILTIN_DISABLED_MARK = "builtin:disabled";
/** FL14, SH6: entry-level mark name persisted when an active administrator narrows a built-in app's grants. */
export const BUILTIN_GRANTS_MARK = "builtin:grants";
/** FL14 (#297): entry-level mark persisted once retired built-in restrictions/choices have been inherited by `@avioos/editor`. */
export const BUILTIN_MIGRATED_MARK = "builtin:migrated";
/** FL13, FL14 (#297): retired built-in apps consolidated into `@avioos/editor`. */
export const RETIRED_BUILTIN_NAMES = ["text", "json", "yaml", "markdown"] as const;

const KIND = "fnet.flow";
const VERSION_TYPE = "fnet.flow.version";
const ARCHIVE_TYPE = "registry.archive";
const PAGE = 1000;

/**
 * FL13, SH21: strictly data-only compiled manifest of built-in `@avioos/*` apps carried inside
 * the single `avioos` binary (evaluated at compile time by the Bun macro; zero code evaluated
 * to read it at runtime).
 */
export const BUILTIN_APPS: readonly BuiltinAppSpec[] = Object.freeze(
  buildBuiltinManifest().map(spec =>
    Object.freeze({
      ...spec,
      opens: Object.freeze([...spec.opens]),
      asks: Object.freeze([...spec.asks]),
      defaults: Object.freeze([...spec.defaults]),
    }),
  ),
);

/** For tests: per-kernel override of the running binary's compiled manifest (simulates upgrades & `avioos rollback`). */
const manifestOverrides = new WeakMap<Kernel, readonly BuiltinAppSpec[]>();

export function registerBuiltinManifest(kernel: Kernel, manifest: readonly BuiltinAppSpec[] | undefined): void {
  if (manifest === undefined) manifestOverrides.delete(kernel);
  else manifestOverrides.set(kernel, manifest);
}

export function manifestFor(kernel: Kernel): readonly BuiltinAppSpec[] {
  return manifestOverrides.get(kernel) ?? BUILTIN_APPS;
}

/** Decodes a manifest entry's embedded `.tgz` bytes. */
export function builtinArchiveBytes(spec: BuiltinAppSpec): Uint8Array {
  return new Uint8Array(Buffer.from(spec.archiveBase64, "base64"));
}

/** FL10, FL14: true only when `scope` is the genuine seed-created `@avioos` scope. */
export function isSeedBuiltinScope(scope: Atom | null): scope is Atom {
  return (
    scope !== null &&
    scope.type === SCOPE &&
    scope.urn === BUILTIN_SCOPE_URN &&
    scope.created_by === null &&
    scope.name === BUILTIN_SCOPE
  );
}

/** FL14: matches `(entryName, versionName, archiveDigest)` against the running binary's compiled-in manifest. */
export function findBuiltinManifest(
  entryName: string,
  versionName: string,
  digest: string | null,
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): BuiltinAppSpec | null {
  if (digest === null) return null;
  return manifest.find(spec => spec.name === entryName && spec.version === versionName && spec.digest === digest) ?? null;
}

/** Archive build digest on a version atom, if present. */
export function versionArchiveDigest(version: Atom): string | null {
  const digest = ((version.doc.files ?? {}) as Record<string, { digest?: unknown }>).build?.digest;
  return typeof digest === "string" ? digest : null;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function isUniqueSubset(values: readonly string[], allowed: readonly string[], minLen: number): boolean {
  return values.length >= minLen && new Set(values).size === values.length && values.every(v => allowed.includes(v));
}

/** FL14, FL18: verifies a built-in version atom's `files.build.digest` AND `doc.app` match the compiled manifest. */
export function versionMatchesBuiltinManifest(version: Atom, spec: BuiltinAppSpec): boolean {
  if (versionArchiveDigest(version) !== spec.digest) return false;
  try {
    const said = appSaid(version.doc);
    if (said === null) return false;
    return (
      said.entry === spec.entry &&
      (said.icon ?? "") === (spec.icon ?? "") &&
      sameStringList(said.opens, spec.opens) &&
      sameStringList(said.asks, spec.asks)
    );
  } catch {
    return false;
  }
}

/**
 * FL14, FL18: verifies a built-in `app:*` mark's `opens`, `grants`, and `defaults` stay strictly
 * within the compiled manifest (and any entry-level administrator grant narrowing), preventing
 * ST8 snapshot tampering/privilege widening.
 */
export function markMatchesBuiltinManifest(
  mark: { opens: readonly string[]; grants: readonly string[]; defaults: readonly string[]; builtin?: boolean },
  spec: BuiltinAppSpec,
  narrowedGrants: readonly Ask[] | null = null,
): boolean {
  return (
    mark.builtin === true &&
    isUniqueSubset(mark.opens, spec.opens, 1) &&
    isUniqueSubset(mark.grants, spec.asks, 0) &&
    mark.grants.every(g => (ASKS as readonly string[]).includes(g)) &&
    (narrowedGrants === null || mark.grants.every(g => narrowedGrants.includes(g as Ask))) &&
    isUniqueSubset(mark.defaults, mark.opens, 0)
  );
}

/** FL14: true when an active administrator persisted an entry-level disable mark on `entryId`. */
export async function isBuiltinDisabled(kernel: KernelReader, entryId: string): Promise<boolean> {
  const mark = await kernel.child(entryId, BUILTIN_DISABLED_MARK);
  return mark !== null && mark.type === MARK && mark.doc.disabled === true;
}

/**
 * FL14, SH6: reads an entry-level administrator grant narrowing (`builtin:grants`), or `null` when
 * nobody narrowed this built-in app. Fails closed (`[]`) if a malformed `builtin:grants` atom is present.
 */
export async function readBuiltinNarrowedGrants(kernel: KernelReader, entryId: string): Promise<Ask[] | null> {
  const mark = await kernel.child(entryId, BUILTIN_GRANTS_MARK);
  if (mark === null) return null;
  if (mark.type !== MARK || !Array.isArray(mark.doc.grants)) return [];
  const valid: Ask[] = [];
  for (const item of mark.doc.grants) {
    if (typeof item !== "string" || !(ASKS as readonly string[]).includes(item)) return [];
    if (!valid.includes(item as Ask)) valid.push(item as Ask);
  }
  return valid;
}

/**
 * FL14, SH6: effective grants for a built-in app version: the manifest's `asks` when nobody narrowed
 * the app, or the manifest's `asks` intersected with what the administrator left (so a new
 * permission added by a later manifest stays out until an administrator explicitly allows it).
 */
export function effectiveBuiltinGrants(spec: BuiltinAppSpec, narrowed: readonly Ask[] | null): Ask[] {
  if (narrowed === null) return [...spec.asks];
  return spec.asks.filter(g => narrowed.includes(g));
}

/**
 * FL14, SH7: checks whether `group/authenticated` holds both `atom.get` and `atom.list` on `registry/avioos`,
 * matching kernel P1/P4/P8/P12 resolution (nearest `atom.rbac` grant list, `atom.group` under `groups` with
 * `members` folder, `atom.permission` under `permissions`, and `atom.role` under `roles`).
 */
async function authenticatedCanReadScope(tx: KernelReader, scope: Atom): Promise<boolean> {
  const rbac = await tx.byUrn("rbac");
  const roles = await tx.byUrn("roles");
  const groups = await tx.byUrn("groups");
  const permissions = await tx.byUrn("permissions");
  const authGroup = await tx.byUrn("group/authenticated");
  const authMembers = await tx.byUrn("group/authenticated/members");
  if (rbac === null || roles === null || groups === null || permissions === null || authGroup === null || authMembers === null) {
    return false;
  }
  if (authGroup.type !== "atom.group" || authGroup.parent_id !== groups.id) return false;
  if (authMembers.parent_id !== authGroup.id || authMembers.name !== "members" || authMembers.type !== "atom.group.member.folder") {
    return false;
  }
  const permGet = await tx.child(permissions.id, "atom.get");
  const permList = await tx.child(permissions.id, "atom.list");
  if (permGet === null || permGet.type !== "atom.permission" || permList === null || permList.type !== "atom.permission") {
    return false;
  }
  const governedId = await tx.governing(scope.id);
  if (governedId === null) return false;
  const list = await tx.child(rbac.id, governedId);
  if (list === null || list.type !== "atom.rbac") return false;
  const grant = await tx.child(list.id, authGroup.id);
  if (grant === null || grant.type !== "atom.rbac.group" || typeof grant.doc.role_id !== "string") return false;
  const role = await tx.get(grant.doc.role_id);
  if (role === null || role.type !== "atom.role" || role.parent_id !== roles.id) return false;
  const hasGet = (await tx.child(role.id, permGet.id))?.type === "atom.role.permission";
  const hasList = (await tx.child(role.id, permList.id))?.type === "atom.role.permission";
  return hasGet && hasList;
}

async function* namesUnder(kernel: KernelReader, parent: string, after?: string): AsyncGenerator<string> {
  for (let from = after; ; ) {
    const names = await kernel.namesOfChildren(parent, PAGE, from);
    yield* names;
    if (names.length < PAGE) return;
    from = names.at(-1);
  }
}

/**
 * CL8: ensures every embedded built-in archive exists in `AVIOOS_FILES` BEFORE taking any
 * database upgrade/write lock so multi-replica PostgreSQL + S3 startups are race-free.
 */
async function ensureBuiltinArchivesUploaded(files: Files, manifest: readonly BuiltinAppSpec[]): Promise<void> {
  for (const spec of manifest) {
    if (await files.has(spec.digest)) continue;
    const incoming = files.begin();
    try {
      incoming.write(builtinArchiveBytes(spec));
      incoming.finish();
      await files.keep(incoming, spec.digest);
    } finally {
      incoming.drop();
    }
  }
}

async function ensureArchiveRef(tx: KernelWriter, archivesFolderId: string, spec: BuiltinAppSpec, newVersion: boolean): Promise<void> {
  const existing = await tx.child(archivesFolderId, spec.digest);
  if (existing === null) {
    await tx.create({
      parent_id: archivesFolderId,
      doc: {
        name: spec.digest,
        type: ARCHIVE_TYPE,
        size: spec.size,
        count: spec.count,
        waiting: 0,
        held: 1,
      },
    });
  } else if (newVersion) {
    await hold(tx, spec.digest);
  }
}

export interface BuiltinSyncResult {
  synced: number;
  retired: number;
  purged: number;
  skippedSquatted: boolean;
}

/**
 * FL10, FL14, ST11, CL8: idempotent, bidirectional startup sync of embedded `@avioos/*` apps.
 * 1. Uploads immutable content-addressed archives to `AVIOOS_FILES` outside DB locks (`CL8`).
 * 2. Under `kernel.withUpgradeLock` -> single `WriteTx`:
 *    - Purges any forged, user-authored, disabled, or non-manifest `builtin: true` marks anywhere
 *      in `registry` via `SH16` `forgetApp` (retiring both older and newer versions on upgrade
 *      AND `avioos rollback`, never withdrawing version atoms under `G15`).
 *    - Fails closed with a metadata-only warning if `registry/avioos` is missing or squatted by a user.
 *    - Ensures each manifest app entry, version (`doc.app` at its current `SH5` location), archive
 *      refcount, and manifest-verified `builtin: true` mark (`by: null`) exist unless disabled by
 *      an administrator (`builtin:disabled`).
 */
export async function syncBuiltinApps(
  kernel: Kernel,
  files: Files,
  log: Log,
  manifest: readonly BuiltinAppSpec[] = manifestFor(kernel),
): Promise<BuiltinSyncResult> {
  // Step 1 (CL8): upload immutable archives BEFORE acquiring `UPGRADE_LOCK_KEY` / `STORE_WRITE_LOCK`.
  await ensureBuiltinArchivesUploaded(files, manifest);

  let warnSquatted = false;
  let warnDigestMismatchCount = 0;
  let warnNoAuthRead = false;
  let warnEditorDisabledVersion: string | null = null;

  // Step 2 (ST11, CL5, FL14): reconcile store state atomically under `kernel.withUpgradeLock`.
  const result = await kernel.withUpgradeLock(async () => {
    return await kernel.transaction(async tx => {
      const registry = await tx.byUrn("registry");
      if (registry === null) {
        return { synced: 0, retired: 0, purged: 0, skippedSquatted: true };
      }

      // Pass 0 (FL14, #297): before Pass 1 retires `@avioos/{text,json,yaml,markdown}`, inherit any
      // earlier administrator disable or grant narrowing onto `@avioos/editor` (never widening an
      // earlier restriction) and migrate users' `app.choice` records when `@avioos/editor` is active.
      let wroteAtoms = false;
      const preScope = await tx.byUrn(BUILTIN_SCOPE_URN);
      const editorSpec = manifest.find(s => s.name === "editor");
      if (editorSpec !== undefined && isSeedBuiltinScope(preScope) && preScope.parent_id === registry.id) {
        const oldEntries: Atom[] = [];
        for (const oldName of RETIRED_BUILTIN_NAMES) {
          const oldEntry = await tx.child(preScope.id, oldName);
          if (oldEntry !== null && oldEntry.type === KIND) oldEntries.push(oldEntry);
        }
        if (oldEntries.length > 0) {
          let editorEntry = await tx.child(preScope.id, editorSpec.name);
          if (editorEntry === null) {
            editorEntry = await tx.create({ parent_id: preScope.id, doc: { name: editorSpec.name, type: KIND } });
            wroteAtoms = true;
          }
          if (editorEntry.type === KIND && (await tx.child(editorEntry.id, BUILTIN_MIGRATED_MARK)) === null) {
            let anyDisabled = false;
            let allowed: Ask[] = [...editorSpec.asks];
            const existingEditorNarrowed = await readBuiltinNarrowedGrants(tx, editorEntry.id);
            if (existingEditorNarrowed !== null) {
              allowed = allowed.filter(g => existingEditorNarrowed.includes(g));
            }
            const retiredChoiceIds = new Set<string>();
            for (const oldEntry of oldEntries) {
              retiredChoiceIds.add(oldEntry.id);
              if (await isBuiltinDisabled(tx, oldEntry.id)) anyDisabled = true;
              const oldNarrowed = await readBuiltinNarrowedGrants(tx, oldEntry.id);
              if (oldNarrowed !== null) {
                allowed = allowed.filter(g => oldNarrowed.includes(g));
              }
              for await (const markAtomName of namesUnder(tx, oldEntry.id, "app:")) {
                if (!markAtomName.startsWith("app:")) break;
                const oldMark = await tx.child(oldEntry.id, markAtomName);
                if (oldMark === null) continue;
                retiredChoiceIds.add(oldMark.id);
                if (
                  oldNarrowed === null &&
                  oldMark.doc.builtin === true &&
                  oldMark.created_by === null &&
                  oldMark.updated_by === null &&
                  Array.isArray(oldMark.doc.grants)
                ) {
                  const markGrants = oldMark.doc.grants.filter(
                    (g): g is Ask => typeof g === "string" && (ASKS as readonly string[]).includes(g),
                  );
                  allowed = allowed.filter(g => markGrants.includes(g));
                }
              }
            }

            if (anyDisabled) {
              const existingDisabled = await tx.child(editorEntry.id, BUILTIN_DISABLED_MARK);
              const disabledDoc = { name: BUILTIN_DISABLED_MARK, type: MARK, disabled: true };
              if (existingDisabled === null) {
                await tx.create({ parent_id: editorEntry.id, doc: disabledDoc });
                wroteAtoms = true;
              } else if (existingDisabled.type !== MARK) {
                await tx.remove(existingDisabled.id);
                await tx.create({ parent_id: editorEntry.id, doc: disabledDoc });
                wroteAtoms = true;
              } else if (existingDisabled.doc.disabled !== true) {
                await tx.update(existingDisabled.id, { doc: disabledDoc });
                wroteAtoms = true;
              }
              warnEditorDisabledVersion = editorSpec.version;
            }

            if (editorSpec.asks.some(g => !allowed.includes(g))) {
              const existingGrants = await tx.child(editorEntry.id, BUILTIN_GRANTS_MARK);
              const grantsDoc = { name: BUILTIN_GRANTS_MARK, type: MARK, grants: allowed };
              if (existingGrants === null) {
                await tx.create({ parent_id: editorEntry.id, doc: grantsDoc });
                wroteAtoms = true;
              } else if (existingGrants.type !== MARK) {
                await tx.remove(existingGrants.id);
                await tx.create({ parent_id: editorEntry.id, doc: grantsDoc });
                wroteAtoms = true;
              } else {
                await tx.update(existingGrants.id, { doc: grantsDoc });
                wroteAtoms = true;
              }
            }

            const editorDisabledNow = anyDisabled || (await isBuiltinDisabled(tx, editorEntry.id));
            if (!editorDisabledNow) {
              await migrateChoices(tx, retiredChoiceIds, editorEntry.id, editorSpec.opens);
            }

            await tx.create({
              parent_id: editorEntry.id,
              doc: { name: BUILTIN_MIGRATED_MARK, type: MARK, from: [...RETIRED_BUILTIN_NAMES] },
            });
            wroteAtoms = true;
          }
        }
      }

      let retired = 0;
      let purged = 0;

      // Pass 1: purge any forged, tampered, non-builtin (under `registry/avioos`), disabled, or superseded/newer marks.
      for await (const scopeName of namesUnder(tx, registry.id)) {
        const scope = await tx.child(registry.id, scopeName);
        if (scope === null) continue;
        const genuineScope = isSeedBuiltinScope(scope) && scope.parent_id === registry.id;
        for await (const entryName of namesUnder(tx, scope.id)) {
          const entry = await tx.child(scope.id, entryName);
          if (entry === null) continue;
          const entryDisabled = genuineScope ? await isBuiltinDisabled(tx, entry.id) : false;
          const entryNarrowed = genuineScope ? await readBuiltinNarrowedGrants(tx, entry.id) : null;
          const toRetire: { id: string; forged: boolean }[] = [];
          for await (const name of namesUnder(tx, entry.id, "app:")) {
            if (!name.startsWith("app:")) break;
            const mark = await tx.child(entry.id, name);
            if (mark === null) continue;
            // Outside `registry/avioos`, only inspect marks claiming `builtin: true`.
            // Inside genuine `registry/avioos`, inspect EVERY `app:*` mark so ST8 snapshots cannot
            // smuggle non-builtin admin-authored marks to bypass manifest verification or `builtin:disabled`.
            if (!genuineScope && mark.doc.builtin !== true) continue;
            const versionName = name.slice("app:".length);
            const version = await tx.child(entry.id, versionName);
            const isSystemAuthored = mark.created_by === null && mark.updated_by === null;
            const standing =
              version !== null &&
              !(await marked(tx, entry.id, "yanked", versionName)) &&
              !(await marked(tx, entry.id, "withdrawn", versionName));
            const spec =
              genuineScope && isSystemAuthored && standing && !entryDisabled && mark.doc.builtin === true
                ? findBuiltinManifest(entry.name, versionName, versionArchiveDigest(version), manifest)
                : null;
            const opens = mark.doc.opens;
            const grants = mark.doc.grants;
            const defaults = mark.doc.defaults;
            const validMark =
              spec !== null &&
              version !== null &&
              versionMatchesBuiltinManifest(version, spec) &&
              Array.isArray(opens) &&
              opens.every(v => typeof v === "string") &&
              Array.isArray(grants) &&
              grants.every(v => typeof v === "string") &&
              Array.isArray(defaults) &&
              defaults.every(v => typeof v === "string") &&
              markMatchesBuiltinManifest({ opens, grants, defaults, builtin: mark.doc.builtin === true }, spec, entryNarrowed);
            if (!validMark) {
              const forged =
                !genuineScope ||
                !isSystemAuthored ||
                mark.doc.builtin !== true ||
                (spec !== null && !validMark);
              toRetire.push({ id: mark.id, forged });
            }
          }
          const willSyncEntry = genuineScope && !entryDisabled && manifest.some(s => s.name === entry.name);
          for (const item of toRetire) {
            await forgetApp(tx, item.id, manifest, { keepEntryChoices: willSyncEntry && !item.forged });
            await tx.remove(item.id);
            if (item.forged) purged++;
            else retired++;
          }
        }
      }

      // Pass 2: verify `registry/avioos` is the genuine seed-owned scope (`FL10` fail-closed squatting guard).
      const scope = await tx.byUrn(BUILTIN_SCOPE_URN);
      if (!isSeedBuiltinScope(scope) || scope.parent_id !== registry.id) {
        warnSquatted = true;
        return { synced: 0, retired, purged, skippedSquatted: true };
      }

      const archivesFolder = await tx.byUrn("archives");
      if (archivesFolder === null) {
        return { synced: 0, retired, purged, skippedSquatted: true };
      }

      // Pass 3: ensure each embedded built-in app entry, version, archive ref, and `builtin: true` mark exist.
      let synced = 0;
      for (const spec of manifest) {
        let entry = await tx.child(scope.id, spec.name);
        if (entry === null) {
          entry = await tx.create({ parent_id: scope.id, doc: { name: spec.name, type: KIND } });
          wroteAtoms = true;
        } else if (entry.type !== KIND) {
          warnDigestMismatchCount++;
          continue;
        }

        let version = await tx.child(entry.id, spec.version);
        if (version === null) {
          await ensureArchiveRef(tx, archivesFolder.id, spec, true);
          const appDoc: JsonObject = {
            entry: spec.entry,
            opens: [...spec.opens],
            asks: [...spec.asks],
            ...(spec.icon ? { icon: spec.icon } : {}),
          };
          const versionDoc: JsonObject = {
            name: spec.version,
            type: VERSION_TYPE,
            // Keep `app` readable at its current SH5 doc location.
            app: appDoc,
            files: {
              build: {
                digest: spec.digest,
                size: spec.size,
                count: spec.count,
              },
            },
          };
          version = await tx.create({ parent_id: entry.id, doc: versionDoc });
          wroteAtoms = true;
        } else {
          // G15, FL14, FL18: versions are immutable; never overwrite or trust a tampered digest or `doc.app`.
          if (!versionMatchesBuiltinManifest(version, spec)) {
            warnDigestMismatchCount++;
            continue;
          }
          await ensureArchiveRef(tx, archivesFolder.id, spec, false);
        }

        // FL14: honor entry-level admin `{ app: false }` across restarts, upgrades, and rollbacks.
        if (await isBuiltinDisabled(tx, entry.id)) continue;
        if ((await marked(tx, entry.id, "yanked", spec.version)) || (await marked(tx, entry.id, "withdrawn", spec.version))) continue;

        const markAtomName = markName("app", spec.version);
        const existingMark = await tx.child(entry.id, markAtomName);
        if (existingMark === null) {
          const narrowed = await readBuiltinNarrowedGrants(tx, entry.id);
          await tx.create({
            parent_id: entry.id,
            doc: {
              name: markAtomName,
              type: MARK,
              opens: [...spec.opens],
              grants: effectiveBuiltinGrants(spec, narrowed),
              defaults: [...spec.defaults],
              builtin: true,
            },
          });
          synced++;
          wroteAtoms = true;
        }
      }

      // FL14, SH7: warn (metadata-only) if signed-in people have no grant to read built-in apps.
      if (manifest.length > 0 && !(await authenticatedCanReadScope(tx, scope))) {
        warnNoAuthRead = true;
      }

      if (wroteAtoms) await tx.markLinkSweepNeeded();
      return { synced, retired, purged, skippedSquatted: false };
    });
  });

  // Metadata-only operational logs (W5, DI5, FL10): never log user-chosen names or IDs.
  if (warnSquatted) {
    log.error("builtin apps: skipped sync because registry/avioos is missing or not owned by Atom");
  }
  if (warnDigestMismatchCount > 0) {
    log.error(`builtin apps: skipped ${warnDigestMismatchCount} built-in app(s) with mismatched store record`);
  }
  if (warnNoAuthRead) {
    log.error(
      "builtin apps: warning — group/authenticated lacks atom.get and atom.list on registry/avioos; signed-in users will not see built-in apps until an administrator grants a read role in rbac/registry/avioos",
    );
  }
  if (warnEditorDisabledVersion !== null) {
    log.info(
      `builtin apps: @avioos/editor started disabled because a retired built-in app was disabled; an administrator can switch it on with PUT /api/v1/registry/@avioos/editor/${warnEditorDisabledVersion}/app`,
    );
  }
  if (result.synced > 0 || result.retired > 0 || result.purged > 0) {
    log.info(`builtin apps: ${result.synced} synced, ${result.retired} retired, ${result.purged} purged`);
  }

  return result;
}
