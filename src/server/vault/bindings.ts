// VT5, VT6, VT7: secret bindings under `runs` (secret folder, W14).
// Layout: `<runs>/<entry.id>/secrets:<version>/<declaredName>`
// - `<entry.id>` is a `run.entry` folder shared with AS3's `run.roles` (`<version>`).
// - `secrets:<version>` is a `run.secrets` folder (prefixed to avoid H2 collision with `run.roles`).
// - `<declaredName>` is a `run.secret` atom referencing a `vault.secret` by its atom `id`,
//   optional pinned `version`, and last-read record (`read_at`, `read_by`).

import { authorOf } from "../agents/seen";
import { AtomError, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { askedBy, type Asker } from "../asker";
import { marked } from "../registry/places";
import { runsOf as runsMarkOf } from "../registry/runs";
import { RUN_ENTRY, RUN_SECRET, RUN_SECRETS, runsOf } from "../runs/places";
import { memberOfAdministrators } from "../store/users";
import {
  BINDINGS_AT_MOST,
  DECLARED_NAME,
  isReservedSecretName,
  READ_RECORD_MS,
  requireVault,
  SECRET_NAME,
  SECRETS_PREFIX,
  secretsFolderName,
  VAULT_SECRET,
  VAULT_VERSION,
  vaultOf,
} from "./places";
import { VaultRefusal } from "./refusal";
import { unsealVault } from "./seal";

const PAGE = 1000;
const USER_TYPE = "atom.user";

export interface ParsedSecretBinding {
  secret: string;
  version?: number;
}

export interface ResolvedSecretBinding {
  secretId: Id;
  version?: number;
}

export interface BindingReadBy {
  id: string;
  leg: number;
}

export interface BindingInfo {
  entry: string;
  entry_id: Id;
  version: string;
  name: string;
  bound_version: number | null;
  read_at: string | null;
  read_by: BindingReadBy | null;
}

export interface ReadRecordTask {
  bindingId: Id;
  runId: string;
  leg: number;
  now: number;
}

export interface LegSecretResult {
  secretName: string;
  value: string;
  record: ReadRecordTask | null;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * VT5 step 1 (pre-proof, in `saidBy`): validates `secrets` syntax and count (0..64) without
 * touching the store. Returns `undefined` when omitted (leaving existing bindings unchanged).
 */
export function parseSecretsInput(raw: unknown): Record<string, ParsedSecretBinding> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new AtomError("input.invalid", `secrets: an object of 0 to ${BINDINGS_AT_MOST} bindings`);
  }
  const entries = Object.entries(raw);
  if (entries.length > BINDINGS_AT_MOST) {
    throw new AtomError("input.invalid", `secrets: at most ${BINDINGS_AT_MOST} bindings`);
  }
  const out: Record<string, ParsedSecretBinding> = Object.create(null);
  for (const [declaredName, value] of entries) {
    if (!DECLARED_NAME.test(declaredName)) {
      throw new AtomError("input.invalid", "secrets: invalid declared secret name");
    }
    if (typeof value === "string") {
      if (!SECRET_NAME.test(value) || isReservedSecretName(value)) {
        throw new AtomError("input.invalid", "secrets: invalid secret name");
      }
      out[declaredName] = { secret: value };
    } else if (isPlainObject(value)) {
      const keys = Object.keys(value);
      if (keys.length !== 2 || !Object.hasOwn(value, "secret") || !Object.hasOwn(value, "version")) {
        throw new AtomError("input.invalid", "secrets: object binding must be { secret, version }");
      }
      const { secret, version } = value;
      if (typeof secret !== "string" || !SECRET_NAME.test(secret) || isReservedSecretName(secret)) {
        throw new AtomError("input.invalid", "secrets: invalid secret name");
      }
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        throw new AtomError("input.invalid", "secrets: version must be a positive integer");
      }
      out[declaredName] = { secret, version };
    } else {
      throw new AtomError("input.invalid", "secrets: each binding must be a secret name or { secret, version }");
    }
  }
  return out;
}

/**
 * VT5 step 2 (post-proof reading + write transaction): verifies `vault` and `runs` exist (VT13),
 * every declared name appears in `version.doc.secrets`, and every named secret (and pinned version)
 * exists under `vault`. Never reveals vault contents before proof.
 */
export async function resolveSecretsInput(
  kernel: KernelReader,
  versionAtom: Atom,
  input: Record<string, ParsedSecretBinding> | undefined,
): Promise<Record<string, ResolvedSecretBinding> | undefined> {
  if (input === undefined) return undefined;
  const vault = await requireVault(kernel);
  if ((await runsOf(kernel)) === null) {
    throw new AtomError("store.failed", "the store has no runs");
  }
  const declared = new Set<string>(
    Array.isArray(versionAtom.doc.secrets)
      ? versionAtom.doc.secrets.filter((item): item is string => typeof item === "string")
      : [],
  );
  const resolved: Record<string, ResolvedSecretBinding> = Object.create(null);
  for (const [declaredName, spec] of Object.entries(input)) {
    if (!declared.has(declaredName)) {
      throw new VaultRefusal("input.invalid", { name: declaredName });
    }
    const secretAtom = await kernel.child(vault.id, spec.secret);
    if (secretAtom === null || secretAtom.type !== VAULT_SECRET) {
      throw new VaultRefusal("input.invalid", { name: spec.secret });
    }
    if (spec.version !== undefined) {
      const verAtom = await kernel.child(secretAtom.id, String(spec.version));
      if (verAtom === null || verAtom.type !== VAULT_VERSION) {
        throw new VaultRefusal("input.invalid", { name: spec.secret });
      }
    }
    resolved[declaredName] = {
      secretId: secretAtom.id,
      ...(spec.version !== undefined ? { version: spec.version } : {}),
    };
  }
  return resolved;
}

/** VT5: removes a version's `run.secrets` folder and prunes an empty `run.entry` folder. */
export async function clearVersionSecrets(kernel: KernelWriter, entryId: Id, version: string): Promise<boolean> {
  const runs = await runsOf(kernel);
  if (runs === null) return false;
  const entryFolder = await kernel.child(runs.id, entryId);
  if (entryFolder === null || entryFolder.type !== RUN_ENTRY) return false;
  const secretsFolder = await kernel.child(entryFolder.id, secretsFolderName(version));
  if (secretsFolder === null || secretsFolder.type !== RUN_SECRETS) return false;
  await kernel.remove(secretsFolder.id);
  if ((await kernel.namesOfChildren(entryFolder.id, 1)).length === 0) {
    await kernel.remove(entryFolder.id);
  }
  return true;
}

/**
 * VT5: writes, replaces, or clears a version's private `run.secrets` bindings inside the caller's
 * transaction. When `resolved === undefined`, leaves existing bindings untouched and returns `false`.
 * Returns `true` if any binding changed.
 */
export async function writeVersionSecrets(
  kernel: KernelWriter,
  asker: Asker,
  entryId: Id,
  version: string,
  resolved: Record<string, ResolvedSecretBinding> | null | undefined,
): Promise<boolean> {
  if (resolved === undefined) return false;
  if (resolved === null || Object.keys(resolved).length === 0) {
    return await clearVersionSecrets(kernel, entryId, version);
  }
  const runs = await runsOf(kernel);
  if (runs === null) throw new AtomError("store.failed", "the store has no runs");
  let entryFolder = await kernel.child(runs.id, entryId);
  if (entryFolder === null) {
    entryFolder = await kernel.create({ parent_id: runs.id, doc: { name: entryId, type: RUN_ENTRY } }, askedBy(asker));
  }
  const folderName = secretsFolderName(version);
  let secretsFolder = await kernel.child(entryFolder.id, folderName);
  let changed = false;
  if (secretsFolder === null) {
    secretsFolder = await kernel.create({ parent_id: entryFolder.id, doc: { name: folderName, type: RUN_SECRETS } }, askedBy(asker));
    changed = true;
  }

  const existing = new Map<string, Atom>();
  for (let after: string | undefined; ; ) {
    const page = await kernel.children(secretsFolder.id, { limit: PAGE, ...(after === undefined ? {} : { after }) });
    for (const atom of page.atoms) {
      if (atom.type === RUN_SECRET) existing.set(atom.name, atom);
    }
    if (page.next === null) break;
    after = page.next;
  }

  for (const [name, atom] of existing) {
    if (!Object.hasOwn(resolved, name)) {
      await kernel.remove(atom.id);
      changed = true;
    }
  }

  for (const [name, target] of Object.entries(resolved)) {
    const prev = existing.get(name);
    const prevVersion = typeof prev?.doc.version === "number" ? prev.doc.version : undefined;
    if (prev !== undefined && prev.doc.secret === target.secretId && prevVersion === target.version) {
      continue;
    }
    const doc: JsonObject = {
      name,
      type: RUN_SECRET,
      secret: target.secretId,
      ...(target.version !== undefined ? { version: target.version } : {}),
    };
    if (prev === undefined) {
      await kernel.create({ parent_id: secretsFolder.id, doc }, askedBy(asker));
    } else {
      await kernel.update(prev.id, { doc }, askedBy(asker));
    }
    changed = true;
  }
  return changed;
}

/** VT6: whether `(entryId, version)` currently has at least one secret binding. */
export async function hasVersionSecrets(kernel: KernelReader, entryId: Id, version: string): Promise<boolean> {
  const runs = await runsOf(kernel);
  if (runs === null) return false;
  const entryFolder = await kernel.child(runs.id, entryId);
  if (entryFolder === null || entryFolder.type !== RUN_ENTRY) return false;
  const secretsFolder = await kernel.child(entryFolder.id, secretsFolderName(version));
  if (secretsFolder === null || secretsFolder.type !== RUN_SECRETS) return false;
  return (await kernel.placesOfChildren(secretsFolder.id, 1)).some(place => place.type === RUN_SECRET);
}

/**
 * VT5, G12: formats a version's bound secrets for registry responses (`runs.secrets`) when the
 * caller is an administrator's session or an unbound admin token naming `vault.read`.
 * Returns `null` when the version has no bindings.
 */
export async function shownRunSecrets(kernel: KernelReader, entryId: Id, version: string): Promise<JsonObject | null> {
  const vault = await vaultOf(kernel);
  const runs = await runsOf(kernel);
  if (vault === null || runs === null) return null;
  const entryFolder = await kernel.child(runs.id, entryId);
  if (entryFolder === null || entryFolder.type !== RUN_ENTRY) return null;
  const secretsFolder = await kernel.child(entryFolder.id, secretsFolderName(version));
  if (secretsFolder === null || secretsFolder.type !== RUN_SECRETS) return null;

  const entries: Array<[string, JsonObject | string]> = [];
  for (let after: string | undefined; ; ) {
    const page = await kernel.children(secretsFolder.id, { limit: PAGE, ...(after === undefined ? {} : { after }) });
    for (const atom of page.atoms) {
      if (atom.type !== RUN_SECRET || typeof atom.doc.secret !== "string") continue;
      const secretAtom = await kernel.get(atom.doc.secret);
      if (secretAtom === null || secretAtom.type !== VAULT_SECRET || secretAtom.parent_id !== vault.id) continue;
      const pinned = typeof atom.doc.version === "number" && Number.isSafeInteger(atom.doc.version) ? atom.doc.version : undefined;
      entries.push([atom.name, pinned !== undefined ? { secret: secretAtom.name, version: pinned } : secretAtom.name]);
    }
    if (page.next === null) break;
    after = page.next;
  }
  return entries.length === 0 ? null : Object.fromEntries(entries);
}

async function entryLabel(kernel: KernelReader, entryPlace: { name: string; parent_id: Id | null }, scopeCache: Map<Id, string | null>): Promise<string> {
  if (entryPlace.parent_id === null) return entryPlace.name;
  let scopeName = scopeCache.get(entryPlace.parent_id);
  if (scopeName === undefined) {
    scopeName = (await kernel.place(entryPlace.parent_id))?.name ?? null;
    scopeCache.set(entryPlace.parent_id, scopeName);
  }
  return scopeName !== null ? `${scopeName}/${entryPlace.name}` : entryPlace.name;
}

function readByOf(raw: unknown): BindingReadBy | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "string" || typeof raw.leg !== "number" || !Number.isSafeInteger(raw.leg)) return null;
  return { id: raw.id, leg: raw.leg };
}

/**
 * VT2, VT3, VT5: collects live `run.secret` bindings across all existing registry entries,
 * grouped by `vault.secret` atom ID. Skips orphaned `run.entry` folders whose entry was removed.
 * Uses doc-free `placesOfChildren` + `"secrets:"` prefix-seeking to avoid reading unrelated docs.
 */
export async function allBindings(
  kernel: KernelReader,
  options?: { onlySecrets?: ReadonlySet<Id>; stopAfterFirst?: boolean },
): Promise<Map<Id, BindingInfo[]>> {
  const bySecret = new Map<Id, BindingInfo[]>();
  const runs = await runsOf(kernel);
  if (runs === null) return bySecret;
  const onlySecrets = options?.onlySecrets;
  if (onlySecrets !== undefined && onlySecrets.size === 0) return bySecret;
  const stopAfterFirst = options?.stopAfterFirst === true;
  const scopeCache = new Map<Id, string | null>();

  for (let after: string | undefined; ; ) {
    const entryFolders = await kernel.placesOfChildren(runs.id, PAGE, after);
    for (const entryFolder of entryFolders) {
      if (entryFolder.type !== RUN_ENTRY) continue;
      const entryId = entryFolder.name;
      const entryPlace = await kernel.place(entryId);
      if (entryPlace === null) continue;
      let label: string | null = null;

      // Prefix-seek `"secrets:"` children under `run.entry` (`secrets:<version>` > `"secrets:"`).
      for (let fAfter: string = SECRETS_PREFIX; ; ) {
        const folders = await kernel.placesOfChildren(entryFolder.id, PAGE, fAfter);
        let donePrefix = folders.length < PAGE;
        for (const folder of folders) {
          if (!folder.name.startsWith(SECRETS_PREFIX)) {
            donePrefix = true;
            break;
          }
          if (folder.type !== RUN_SECRETS) continue;
          const flowVersion = folder.name.slice(SECRETS_PREFIX.length);
          for (let bAfter: string | undefined; ; ) {
            const bPage = await kernel.children(folder.id, { limit: PAGE, ...(bAfter === undefined ? {} : { after: bAfter }) });
            for (const binding of bPage.atoms) {
              if (binding.type !== RUN_SECRET || typeof binding.doc.secret !== "string") continue;
              const secretId = binding.doc.secret;
              if (onlySecrets !== undefined && !onlySecrets.has(secretId)) continue;
              if (label === null) label = await entryLabel(kernel, entryPlace, scopeCache);
              const boundVersion =
                typeof binding.doc.version === "number" && Number.isSafeInteger(binding.doc.version) && binding.doc.version >= 1
                  ? binding.doc.version
                  : null;
              const readAt = typeof binding.doc.read_at === "string" ? binding.doc.read_at : null;
              const readBy = readByOf(binding.doc.read_by);
              const list = bySecret.get(secretId) ?? [];
              list.push({
                entry: label,
                entry_id: entryId,
                version: flowVersion,
                name: binding.name,
                bound_version: boundVersion,
                read_at: readAt,
                read_by: readBy,
              });
              bySecret.set(secretId, list);
              if (stopAfterFirst) return bySecret;
            }
            if (bPage.next === null) break;
            bAfter = bPage.next;
          }
        }
        if (donePrefix) break;
        fAfter = folders.at(-1)!.name;
      }
    }
    if (entryFolders.length < PAGE) break;
    after = entryFolders.at(-1)!.name;
  }

  return bySecret;
}

/** Lists all `vault.version` atoms of a secret, sorted ascending by version number. */
export async function versionsOfSecret(kernel: KernelReader, secretId: Id): Promise<Array<{ atom: Atom; version: number }>> {
  const list: Array<{ atom: Atom; version: number }> = [];
  for (let after: string | undefined; ; ) {
    const page = await kernel.children(secretId, { limit: PAGE, ...(after === undefined ? {} : { after }) });
    for (const atom of page.atoms) {
      if (atom.type !== VAULT_VERSION) continue;
      const num = typeof atom.doc.version === "number" && Number.isSafeInteger(atom.doc.version) && atom.doc.version >= 1
        ? atom.doc.version
        : (/^[1-9]\d*$/.test(atom.name) ? Number(atom.name) : 0);
      if (num >= 1) list.push({ atom, version: num });
    }
    if (page.next === null) break;
    after = page.next;
  }
  list.sort((a, b) => a.version - b.version);
  return list;
}

async function versionMayRun(kernel: KernelReader, entryId: Id, version: string): Promise<boolean> {
  if ((await marked(kernel, entryId, "withdrawn", version)) || (await marked(kernel, entryId, "yanked", version))) return false;
  const mark = (await runsMarkOf(kernel, entryId, version))?.mark;
  // AG12: a mark an agent wrote last gives no authority.
  const author = mark === undefined ? null : authorOf(mark);
  if (author === null) return false;
  const user = await kernel.get(author);
  return user !== null && user.type === USER_TYPE && user.doc.off !== true && (await memberOfAdministrators(kernel, user.id));
}

/**
 * VT5, VT6, VT7: resolves and unseals a secret for one flow leg's `context.secret(name)` call.
 * Returns `null` when unbound, when F4 no longer lets the version run, or when the version
 * cannot be opened (A45). Never logs or stores plaintext.
 */
export async function readSecretForLeg(
  kernel: KernelReader,
  key: Uint8Array,
  entryId: Id,
  version: string,
  declaredName: string,
  runId: string,
  leg: number,
  now: number,
): Promise<LegSecretResult | null> {
  if (!DECLARED_NAME.test(declaredName)) return null;
  return await kernel.reading(async tx => {
    const vault = await vaultOf(tx);
    const runs = await runsOf(tx);
    if (vault === null || runs === null) return null;
    if (!(await versionMayRun(tx, entryId, version))) return null;
    const entryFolder = await tx.child(runs.id, entryId);
    if (entryFolder === null || entryFolder.type !== RUN_ENTRY) return null;
    const secretsFolder = await tx.child(entryFolder.id, secretsFolderName(version));
    if (secretsFolder === null || secretsFolder.type !== RUN_SECRETS) return null;
    const binding = await tx.child(secretsFolder.id, declaredName);
    if (binding === null || binding.type !== RUN_SECRET || typeof binding.doc.secret !== "string") return null;

    const secretAtom = await tx.get(binding.doc.secret);
    if (secretAtom === null || secretAtom.type !== VAULT_SECRET || secretAtom.parent_id !== vault.id) return null;

    const pinned =
      typeof binding.doc.version === "number" && Number.isSafeInteger(binding.doc.version) && binding.doc.version >= 1
        ? binding.doc.version
        : null;

    let targetAtom: Atom | null = null;
    let targetVersion = 0;
    if (pinned !== null) {
      const candidate = await tx.child(secretAtom.id, String(pinned));
      if (candidate !== null && candidate.type === VAULT_VERSION) {
        targetAtom = candidate;
        targetVersion = pinned;
      }
    } else {
      const versions = await versionsOfSecret(tx, secretAtom.id);
      const latest = versions.at(-1);
      if (latest !== undefined) {
        targetAtom = latest.atom;
        targetVersion = latest.version;
      }
    }
    if (targetAtom === null || typeof targetAtom.doc.sealed !== "string") return null;

    const value = unsealVault(key, secretAtom.id, targetVersion, targetAtom.doc.sealed);
    if (value === null) return null;

    const prevReadAt = typeof binding.doc.read_at === "string" ? Date.parse(binding.doc.read_at) : NaN;
    const needsRecord = Number.isNaN(prevReadAt) || now - prevReadAt >= READ_RECORD_MS;
    return {
      secretName: secretAtom.name,
      value,
      record: needsRecord ? { bindingId: binding.id, runId, leg, now } : null,
    };
  });
}

/**
 * VT7: records the last read on a `run.secret` binding at most once a minute by the stored time,
 * written by nobody (C3), using a non-blocking transaction that drops on `store.busy` or any error.
 */
export async function recordSecretRead(kernel: KernelWriter, task: ReadRecordTask): Promise<void> {
  try {
    await kernel.tryTransaction(async tx => {
      const binding = await tx.get(task.bindingId);
      if (binding === null || binding.type !== RUN_SECRET) return;
      const prevReadAt = typeof binding.doc.read_at === "string" ? Date.parse(binding.doc.read_at) : NaN;
      if (!Number.isNaN(prevReadAt) && task.now - prevReadAt < READ_RECORD_MS) return;
      await tx.update(binding.id, {
        doc: {
          ...binding.doc,
          read_at: new Date(task.now).toISOString(),
          read_by: { id: task.runId, leg: task.leg },
        },
        expecting: binding.revision,
      });
    });
  } catch {
    // VT7: drop on `store.busy`, `atom.changed`, or any failure — never fail or delay the read.
  }
}
