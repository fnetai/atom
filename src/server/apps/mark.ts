// SH6: an administrator lets a version open atoms, with proof:
// `PUT /api/v1/registry/@scope/name/<version>/app` with `{ app: true, opens, grants, defaults? }`,
// or `{ app: false }` to take it back, asked as F2 asks `runs`. The archive is read first, as F3
// reads it: the entry has to be a file of it, the icon a picture of it of at most 256 KiB.

import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { isActiveAdministrator } from "../activity/access";
import { askedBy, within, type Asker } from "../asker";
import { bodyOf, changing, OTHER_BODY_LIMIT } from "../changes";
import type { Letting } from "../flows/let";
import { changedBy, namedBy, onlyKeys, versionBy } from "../registry/asked";
import { isBuiltinScope } from "../registry/names";
import { MARK, markName, marked } from "../registry/places";
import { shownWhole } from "../registry/shown";
import { named } from "../registry/taken";
import { answer, failure, waitSeconds, type Handler, type Params } from "../serve";
import { typeNamed } from "../types/read";
import {
  BUILTIN_DISABLED_MARK,
  BUILTIN_GRANTS_MARK,
  findBuiltinManifest,
  isSeedBuiltinScope,
  manifestFor,
  versionArchiveDigest,
  versionMatchesBuiltinManifest,
  type BuiltinAppSpec,
} from "./builtin";
import { forgetApp } from "./consent";
import { allApps, readMark, type AppMark } from "./marks";
import { AppRefusal } from "./refusal";
import { appSaid, ICON_BYTES, PACKAGE, type Ask, type AppSaid } from "./said";
import { stillStands } from "../store/standing";

/** SH19: what a token names to let an app open atoms. */
export const GRANT = "app.grant";
/** A27: the fields a proof comes in. */
const PROOF = ["current", "code", "proof"] as const;

/** What the body says: what the app is let, or that it is let nothing. Its shape alone; what it names is asked against the version. */
function saidBy(body: JsonObject, allowProofOnFalse: boolean): { opens: unknown; grants: unknown; defaults: unknown } | null {
  // FL14: `builtin` is strictly Atom's to set from its compiled manifest; never accepted in SH6 request bodies.
  if (Object.hasOwn(body, "builtin")) throw new AppRefusal("builtin");
  if (body.app === false) {
    onlyKeys(body, allowProofOnFalse ? ["app", ...PROOF] : ["app"]);
    return null;
  }
  onlyKeys(body, ["app", "opens", "grants", "defaults", ...PROOF]);
  if (body.app !== true) throw new AtomError("input.invalid", "app: true or false");
  return { opens: body.opens, grants: body.grants, defaults: body.defaults ?? [] };
}

const isSubset = (value: unknown, of: readonly string[], least: number): value is string[] =>
  Array.isArray(value) && value.length >= least && value.every(item => typeof item === "string" && of.includes(item)) && new Set(value).size === value.length;

/** SH6: what is let, each among what the version says, and each type one there is (T1). */
async function letOf(kernel: KernelReader, said: AppSaid, body: { opens: unknown; grants: unknown; defaults: unknown }): Promise<AppMark> {
  if (!isSubset(body.opens, said.opens, 1)) throw new AppRefusal("opens");
  for (const type of body.opens) if ((await typeNamed(kernel, type)) === null) throw new AppRefusal("opens");
  if (!isSubset(body.grants, said.asks, 0)) throw new AppRefusal("grants");
  if (!isSubset(body.defaults, body.opens, 0)) throw new AppRefusal("defaults");
  return { opens: body.opens, grants: body.grants as Ask[], defaults: body.defaults };
}

/** SH6, FL14: an active member of the administrators and nobody else; with a token, one that names `app.grant` and reaches the version. */
async function administrator(kernel: KernelReader, asker: Asker, version: Atom): Promise<void> {
  const may =
    asker.how !== "guest" &&
    (await isActiveAdministrator(kernel, asker)) &&
    (asker.scope === undefined || (await within(kernel, asker.scope, GRANT, version)));
  if (!may) throw new AtomError("permission.denied", GRANT);
}

async function asked(kernel: KernelReader, asker: Asker, params: Params): Promise<{ scope: Atom; entry: Atom; version: Atom }> {
  const found = await named(kernel, asker, params);
  await administrator(kernel, asker, found.version);
  return found;
}

/** F2: a withdrawn version is let nothing. */
async function standing(kernel: KernelReader, entry: Atom, version: Atom): Promise<void> {
  if (await marked(kernel, entry.id, "withdrawn", version.name)) throw new AtomError("files.withdrawn");
}

/** SH5: what the version says it would be; a version that says nothing is no app to let. */
function saidOf(version: Atom): AppSaid {
  const said = appSaid(version.doc);
  if (said === null) throw new AppRefusal("app");
  return said;
}

/** The archive of a version, when it has one. */
function archiveOf(version: Atom): string | null {
  const digest = ((version.doc.files ?? {}) as Record<string, { digest?: unknown }>).build?.digest;
  return typeof digest === "string" ? digest : null;
}

/** SH6, F3: the entry is a file of the archive, the icon a picture of it of at most 256 KiB. */
async function looked(at: Letting, scope: string, digest: string | null, said: AppSaid): Promise<Response | null> {
  if (digest === null) throw new AppRefusal("app.entry");
  try {
    const opened = await at.unpacked.of(digest, scope);
    if (!opened.files.has(PACKAGE + said.entry)) throw new AppRefusal("app.entry");
    if (said.icon !== undefined) {
      const place = opened.files.get(PACKAGE + said.icon);
      if (place === undefined || place.size > ICON_BYTES) throw new AppRefusal("app.icon");
    }
    return null;
  } catch (error) {
    if (error instanceof AtomError && error.code === "files.busy") {
      const wait = waitSeconds(error.about);
      return failure("files.busy", { "Retry-After": String(wait) }, { wait });
    }
    if (error instanceof AtomError && error.code === "files.no_space") return failure("files.no_space");
    throw error;
  }
}

/** Retire every `app:*` mark under an entry via `SH16` `forgetApp`. */
async function retireEntryAppMarks(
  kernel: KernelWriter,
  entryId: string,
  manifest: readonly BuiltinAppSpec[],
  by?: ReturnType<typeof askedBy>,
): Promise<void> {
  const marks: Atom[] = [];
  for (let from: string | undefined = "app:"; ; ) {
    const names = await kernel.namesOfChildren(entryId, 1000, from);
    for (const name of names) {
      if (!name.startsWith("app:")) {
        from = undefined;
        break;
      }
      const found = await kernel.child(entryId, name);
      if (found !== null) marks.push(found);
    }
    if (from === undefined || names.length < 1000) break;
    from = names.at(-1);
  }
  for (const m of marks) {
    await forgetApp(kernel, m.id, manifest);
    await kernel.remove(m.id, by);
  }
}

/** FL14: disable a built-in app at the entry level so it stays disabled across restarts, upgrades, and rollbacks. */
async function disableBuiltin(kernel: KernelWriter, asker: Asker, entry: Atom, manifest: readonly BuiltinAppSpec[]): Promise<void> {
  await retireEntryAppMarks(kernel, entry.id, manifest, askedBy(asker));
  const there = await kernel.child(entry.id, BUILTIN_DISABLED_MARK);
  const doc = { name: BUILTIN_DISABLED_MARK, type: MARK, disabled: true };
  if (there === null) await kernel.create({ parent_id: entry.id, doc }, askedBy(asker));
  else await kernel.update(there.id, { doc }, askedBy(asker));
}

/** FL14: re-enable a built-in app matching the running binary's manifest, clearing entry-level `builtin:disabled`. */
async function enableBuiltin(
  kernel: KernelWriter,
  asker: Asker,
  entry: Atom,
  version: Atom,
  let_: AppMark,
  manifest: readonly BuiltinAppSpec[],
): Promise<void> {
  const spec = findBuiltinManifest(entry.name, version.name, versionArchiveDigest(version), manifest);
  if (spec === null || !versionMatchesBuiltinManifest(version, spec)) {
    throw new AppRefusal("app");
  }
  const disabled = await kernel.child(entry.id, BUILTIN_DISABLED_MARK);
  if (disabled !== null) await kernel.remove(disabled.id, askedBy(asker));
  // FL14, SH6: persist entry-level grant narrowing (`builtin:grants`) when the admin leaves out any
  // permission declared in the manifest's `asks`, or clear it when the admin explicitly allows them all.
  const isNarrowed = spec.asks.some(g => !let_.grants.includes(g));
  const grantsMark = await kernel.child(entry.id, BUILTIN_GRANTS_MARK);
  if (isNarrowed) {
    const grantsDoc = { name: BUILTIN_GRANTS_MARK, type: MARK, grants: [...let_.grants] };
    if (grantsMark === null) {
      await kernel.create({ parent_id: entry.id, doc: grantsDoc }, askedBy(asker));
    } else if (grantsMark.type !== MARK) {
      await kernel.remove(grantsMark.id, askedBy(asker));
      await kernel.create({ parent_id: entry.id, doc: grantsDoc }, askedBy(asker));
    } else if (JSON.stringify(grantsMark.doc.grants) !== JSON.stringify(let_.grants) || grantsMark.updated_by !== asker.user) {
      await kernel.update(grantsMark.id, { doc: grantsDoc }, askedBy(asker));
    }
  } else if (grantsMark !== null) {
    await kernel.remove(grantsMark.id, askedBy(asker));
  }
  const name = markName("app", version.name);
  // Retire any other `app:*` mark under this entry.
  for (let from: string | undefined = "app:"; ; ) {
    const names = await kernel.namesOfChildren(entry.id, 1000, from);
    for (const otherName of names) {
      if (!otherName.startsWith("app:")) {
        from = undefined;
        break;
      }
      if (otherName === name) continue;
      const other = await kernel.child(entry.id, otherName);
      if (other !== null) {
        await forgetApp(kernel, other.id, manifest, { keepEntryChoices: true });
        await kernel.remove(other.id, askedBy(asker));
      }
    }
    if (from === undefined || names.length < 1000) break;
    from = names.at(-1);
  }
  const there = await kernel.child(entry.id, name);
  const doc = { name, type: MARK, opens: [...let_.opens], grants: [...let_.grants], defaults: [...let_.defaults], builtin: true };
  if (there !== null && (there.created_by !== null || there.updated_by !== null)) {
    await forgetApp(kernel, there.id, manifest, { keepEntryChoices: true });
    await kernel.remove(there.id, askedBy(asker));
    await kernel.create({ parent_id: entry.id, doc });
  } else if (there === null) {
    await kernel.create({ parent_id: entry.id, doc });
  } else {
    const before = readMark(there);
    const same =
      before !== null &&
      before.builtin === true &&
      JSON.stringify({ opens: before.opens, grants: before.grants, defaults: before.defaults }) === JSON.stringify(let_);
    if (!same) {
      // SH16: if an administrator narrowed or changed grants on an active built-in mark,
      // retire existing consents/tokens cleanly by recreating the mark atom under a fresh ID.
      const grantsNarrowed = before === null || before.grants.some(g => !let_.grants.includes(g));
      if (grantsNarrowed) {
        await forgetApp(kernel, there.id, manifest, { keepEntryChoices: true });
        await kernel.remove(there.id, askedBy(asker));
        await kernel.create({ parent_id: entry.id, doc });
      } else {
        await kernel.update(there.id, { doc });
      }
    }
  }
}

/** The mark as the request leaves it; and of the other apps, no default for a type this one now is the default for. */
async function mark(
  kernel: KernelWriter,
  asker: Asker,
  entry: Atom,
  version: Atom,
  let_: AppMark | null,
  manifest: readonly BuiltinAppSpec[],
): Promise<void> {
  const name = markName("app", version.name);
  const there = await kernel.child(entry.id, name);
  if (let_ === null) {
    if (there === null) return;
    // SH16: every user's choices of it and consents to it go, so that a mark said again is asked for again.
    await forgetApp(kernel, there.id, manifest);
    await kernel.remove(there.id, askedBy(asker));
    return;
  }
  const doc = { name, type: MARK, opens: [...let_.opens], grants: [...let_.grants], defaults: [...let_.defaults] };
  if (there === null) await kernel.create({ parent_id: entry.id, doc }, askedBy(asker));
  else {
    const before = readMark(there);
    const same = before !== null && JSON.stringify(before) === JSON.stringify(let_);
    if (!same || there.updated_by !== asker.user) await kernel.update(there.id, { doc }, askedBy(asker));
  }
  if (let_.defaults.length === 0) return;
  for (const other of await allApps(kernel, manifest)) {
    if (other.mark.name === name && other.entry.id === entry.id) continue;
    // FL14: never mutate a system-marked built-in app; SH12 already ranks administrator defaults ahead of built-in defaults.
    if (other.let.builtin === true) continue;
    const kept = other.let.defaults.filter(type => !let_.defaults.includes(type));
    if (kept.length !== other.let.defaults.length) await kernel.update(other.mark.id, { doc: { ...other.mark.doc, defaults: kept } }, askedBy(asker));
  }
}

/** `PUT …/<version>/app`. */
export function letOpen(at: Letting): Handler {
  return async (req, params) => {
    const asker = await changedBy(at, req);
    const { scope: rawScope } = namedBy(params);
    versionBy(params);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    let said: { opens: unknown; grants: unknown; defaults: unknown } | null;
    try {
      said = saidBy(body, isBuiltinScope(rawScope));
    } catch (error) {
      if (error instanceof AppRefusal) return failure(error.code, {}, error.said);
      throw error;
    }
    const manifest = manifestFor(at.kernel);
    if (said === null) {
      if (isBuiltinScope(rawScope)) {
        // FL14: disabling a built-in app requires an active administrator with A27 proof (checked after 403).
        await at.kernel.reading(tx => asked(tx, asker, params));
        if (asker.how === "session") await at.proof(req, asker.user, body);
        return await changing(at.kernel, asker, async tx => {
          const { scope, entry, version } = await asked(tx, asker, params);
          if (isSeedBuiltinScope(scope)) await disableBuiltin(tx, asker, entry, manifest);
          else await mark(tx, asker, entry, version, null, manifest);
          return answer(await shownWhole(tx, asker, scope, entry, version));
        });
      }
      return await changing(at.kernel, asker, async tx => {
        const { scope, entry, version } = await asked(tx, asker, params);
        await mark(tx, asker, entry, version, null, manifest);
        return answer(await shownWhole(tx, asker, scope, entry, version));
      });
    }
    // Who asks is asked before the proof: nobody the `403` refuses is counted a try (A27).
    await at.kernel.reading(tx => asked(tx, asker, params));
    if (asker.how === "session") await at.proof(req, asker.user, body);
    const found = await changing(at.kernel, asker, async tx => {
      const { scope, entry, version } = await asked(tx, asker, params);
      await standing(tx, entry, version);
      const isSeed = isSeedBuiltinScope(scope);
      if (isSeed) {
        const spec = findBuiltinManifest(entry.name, version.name, versionArchiveDigest(version), manifest);
        if (spec === null || !versionMatchesBuiltinManifest(version, spec)) throw new AppRefusal("app");
      }
      const app = saidOf(version);
      await letOf(tx, app, said);
      return answer({ scope: scope.name, digest: archiveOf(version), app, isSeed });
    });
    if (found.status !== 200) return found;
    const { scope, digest, app, isSeed } = (await found.json()) as { scope: string; digest: string | null; app: AppSaid; isSeed: boolean };
    const refused = await looked(at, scope, digest, app).catch(error => (error instanceof AppRefusal ? failure(error.code, {}, error.said) : Promise.reject(error)));
    if (refused !== null) return refused;
    if (isSeed) {
      // FL14: re-enabling a genuine built-in app removes `builtin:disabled` (audited to the admin) while restoring
      // the system-authored (`created_by: null, updated_by: null`) `builtin: true` mark in one transaction.
      try {
        return await at.kernel.transaction(async tx => {
          await stillStands(tx, asker);
          const { scope: atScope, entry, version } = await asked(tx, asker, params);
          await standing(tx, entry, version);
          const nextLet = await letOf(tx, saidOf(version), said);
          if (!isSeedBuiltinScope(atScope)) throw new AppRefusal("app");
          await enableBuiltin(tx, asker, entry, version, nextLet, manifest);
          return answer(await shownWhole(tx, asker, atScope, entry, version));
        });
      } catch (error) {
        if (error instanceof AppRefusal) return failure(error.code, {}, error.said);
        if (error instanceof AtomError && error.code === "permission.denied") return failure("permission.denied", {}, { permission: error.about! });
        if (error instanceof AtomError && error.code === "files.withdrawn") return failure(error.code);
        if (error instanceof AtomError && error.code === "atom.not_found") return failure(error.code);
        throw error;
      }
    }
    return await changing(at.kernel, asker, async tx => {
      // Asked again where it is written: the store was not held while the archive was read. A version never changes (G15).
      const { scope: atScope, entry, version } = await asked(tx, asker, params);
      await standing(tx, entry, version);
      const nextLet = await letOf(tx, saidOf(version), said);
      await mark(tx, asker, entry, version, nextLet, manifest);
      return answer(await shownWhole(tx, asker, atScope, entry, version));
    });
  };
}
