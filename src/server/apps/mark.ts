// SH6: an administrator lets a version open atoms, with proof:
// `PUT /api/v1/registry/@scope/name/<version>/app` with `{ app: true, opens, grants, defaults? }`,
// or `{ app: false }` to take it back, asked as F2 asks `runs`. The archive is read first, as F3
// reads it: the entry has to be a file of it, the icon a picture of it of at most 256 KiB.

import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { askedBy, within, type Asker } from "../asker";
import { bodyOf, changing, OTHER_BODY_LIMIT } from "../changes";
import type { Letting } from "../flows/let";
import { changedBy, namedBy, onlyKeys, versionBy } from "../registry/asked";
import { MARK, markName, marked } from "../registry/places";
import { shownWhole } from "../registry/shown";
import { named } from "../registry/taken";
import { answer, failure, type Handler, type Params } from "../serve";
import { isAdministrator } from "../store/users";
import { typeNamed } from "../types/read";
import { forgetApp } from "./consent";
import { allApps, readMark, type AppMark } from "./marks";
import { AppRefusal } from "./refusal";
import { appSaid, ICON_BYTES, PACKAGE, type Ask, type AppSaid } from "./said";

/** SH19: what a token names to let an app open atoms. */
export const GRANT = "app.grant";
/** A27: the fields a proof comes in. */
const PROOF = ["current", "code", "proof"] as const;

/** What the body says: what the app is let, or that it is let nothing. Its shape alone; what it names is asked against the version. */
function saidBy(body: JsonObject): { opens: unknown; grants: unknown; defaults: unknown } | null {
  if (body.app === false) {
    onlyKeys(body, ["app"]);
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

/** SH6: a member of the administrators and nobody else; with a token, one that names `app.grant` and reaches the version. */
async function administrator(kernel: KernelReader, asker: Asker, version: Atom): Promise<void> {
  const may =
    asker.how !== "guest" &&
    (await isAdministrator(kernel, asker)) &&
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
    if (error instanceof AtomError && error.code === "files.busy") return failure("files.busy", { "Retry-After": error.about ?? "1" });
    if (error instanceof AtomError && error.code === "files.no_space") return failure("files.no_space");
    throw error;
  }
}

/** The mark as the request leaves it; and of the other apps, no default for a type this one now is the default for. */
async function mark(kernel: KernelWriter, asker: Asker, entry: Atom, version: Atom, let_: AppMark | null): Promise<void> {
  const name = markName("app", version.name);
  const there = await kernel.child(entry.id, name);
  if (let_ === null) {
    if (there === null) return;
    // SH16: every user's choices of it and consents to it go, so that a mark said again is asked for again.
    await forgetApp(kernel, there.id);
    await kernel.remove(there.id);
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
  for (const other of await allApps(kernel)) {
    if (other.mark.name === name && other.entry.id === entry.id) continue;
    const kept = other.let.defaults.filter(type => !let_.defaults.includes(type));
    if (kept.length !== other.let.defaults.length) await kernel.update(other.mark.id, { doc: { ...other.mark.doc, defaults: kept } });
  }
}

/** `PUT …/<version>/app`. */
export function letOpen(at: Letting): Handler {
  return async (req, params) => {
    const asker = await changedBy(at, req);
    namedBy(params);
    versionBy(params);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    const said = saidBy(body);
    if (said === null) {
      return await changing(at.kernel, asker, async tx => {
        const { scope, entry, version } = await asked(tx, asker, params);
        await mark(tx, asker, entry, version, null);
        return answer(await shownWhole(tx, asker, scope, entry, version));
      });
    }
    // Who asks is asked before the proof: nobody the `403` refuses is counted a try (A27).
    await at.kernel.reading(tx => asked(tx, asker, params));
    if (asker.how === "session") await at.proof(req, asker.user, body);
    const found = await changing(at.kernel, asker, async tx => {
      const { scope, entry, version } = await asked(tx, asker, params);
      await standing(tx, entry, version);
      const app = saidOf(version);
      await letOf(tx, app, said);
      return answer({ scope: scope.name, digest: archiveOf(version), app });
    });
    if (found.status !== 200) return found;
    const { scope, digest, app } = (await found.json()) as { scope: string; digest: string | null; app: AppSaid };
    const refused = await looked(at, scope, digest, app).catch(error => (error instanceof AppRefusal ? failure(error.code, {}, error.said) : Promise.reject(error)));
    if (refused !== null) return refused;
    return await changing(at.kernel, asker, async tx => {
      // Asked again where it is written: the store was not held while the archive was read. A version never changes (G15).
      const { scope: atScope, entry, version } = await asked(tx, asker, params);
      await standing(tx, entry, version);
      await mark(tx, asker, entry, version, await letOf(tx, saidOf(version), said));
      return answer(await shownWhole(tx, asker, atScope, entry, version));
    });
  };
}
