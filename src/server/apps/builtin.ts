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
import { forgetApp } from "./consent";
import { appSaid, ASKS } from "./said";

export type { BuiltinAppSpec };

/** FL14: entry-level mark name persisted when an active administrator disables a built-in app (`{ app: false }`). */
export const BUILTIN_DISABLED_MARK = "builtin:disabled";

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
 * within the compiled manifest (preventing ST8 snapshot tampering/privilege widening).
 */
export function markMatchesBuiltinManifest(
  mark: { opens: readonly string[]; grants: readonly string[]; defaults: readonly string[]; builtin?: boolean },
  spec: BuiltinAppSpec,
): boolean {
  return (
    mark.builtin === true &&
    isUniqueSubset(mark.opens, spec.opens, 1) &&
    isUniqueSubset(mark.grants, spec.asks, 0) &&
    mark.grants.every(g => (ASKS as readonly string[]).includes(g)) &&
    isUniqueSubset(mark.defaults, mark.opens, 0)
  );
}

/** FL14: true when an active administrator persisted an entry-level disable mark on `entryId`. */
export async function isBuiltinDisabled(kernel: KernelReader, entryId: string): Promise<boolean> {
  const mark = await kernel.child(entryId, BUILTIN_DISABLED_MARK);
  return mark !== null && mark.type === MARK && mark.doc.disabled === true;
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

  // Step 2 (ST11, CL5, FL14): reconcile store state atomically under `kernel.withUpgradeLock`.
  const result = await kernel.withUpgradeLock(async () => {
    return await kernel.transaction(async tx => {
      const registry = await tx.byUrn("registry");
      if (registry === null) {
        return { synced: 0, retired: 0, purged: 0, skippedSquatted: true };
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
              markMatchesBuiltinManifest({ opens, grants, defaults, builtin: mark.doc.builtin === true }, spec);
            if (!validMark) {
              const forged =
                !genuineScope ||
                !isSystemAuthored ||
                mark.doc.builtin !== true ||
                (spec !== null && !validMark);
              toRetire.push({ id: mark.id, forged });
            }
          }
          for (const item of toRetire) {
            await forgetApp(tx, item.id);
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
          await tx.create({
            parent_id: entry.id,
            doc: {
              name: markAtomName,
              type: MARK,
              opens: [...spec.opens],
              grants: [...spec.asks],
              defaults: [...spec.defaults],
              builtin: true,
            },
          });
          synced++;
        }
      }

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
  if (result.synced > 0 || result.retired > 0 || result.purged > 0) {
    log.info(`builtin apps: ${result.synced} synced, ${result.retired} retired, ${result.purged} purged`);
  }

  return result;
}
