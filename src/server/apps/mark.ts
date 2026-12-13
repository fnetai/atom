// SH6: an administrator lets a version open atoms, with proof:
// `PUT /api/v1/registry/@scope/name/<version>/app` with `{ app: true, opens, grants, defaults? }`,
// or `{ app: false }` to take it back, asked as F2 asks `runs`. The archive is read first, as F3
// reads it: the entry has to be a file of it, the icon a picture of it of at most 256 KiB.

import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { within, type Asker } from "../asker";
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
function letOf(kernel: Kernel, said: AppSaid, body: { opens: unknown; grants: unknown; defaults: unknown }): AppMark {
  if (!isSubset(body.opens, said.opens, 1) || !body.opens.every(type => typeNamed(kernel, type) !== null)) throw new AppRefusal("opens");
  if (!isSubset(body.grants, said.asks, 0)) throw new AppRefusal("grants");
  if (!isSubset(body.defaults, body.opens, 0)) throw new AppRefusal("defaults");
  return { opens: body.opens, grants: body.grants as Ask[], defaults: body.defaults };
}

/** SH6: a member of the administrators and nobody else; with a token, one that names `app.grant` and reaches the version. */
function administrator(kernel: Kernel, asker: Asker, version: Atom): void {
  const may = asker.how !== "guest" && isAdministrator(kernel, asker.user) && (asker.scope === undefined || within(kernel, asker.scope, GRANT, version));
  if (!may) throw new AtomError("permission.denied", GRANT);
}

function asked(kernel: Kernel, asker: Asker, params: Params): { scope: Atom; entry: Atom; version: Atom } {
  const found = named(kernel, asker, params);
  administrator(kernel, asker, found.version);
  return found;
}

/** F2: a withdrawn version is let nothing. */
function standing(kernel: Kernel, entry: Atom, version: Atom): void {
  if (marked(kernel, entry.id, "withdrawn", version.name)) throw new AtomError("files.withdrawn");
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
function mark(kernel: Kernel, asker: Asker, entry: Atom, version: Atom, let_: AppMark | null): void {
  const name = markName("app", version.name);
  const there = kernel.child(entry.id, name);
  if (let_ === null) {
    if (there === null) return;
    // SH16: every user's choices of it and consents to it go, so that a mark said again is asked for again.
    forgetApp(kernel, there.id);
    kernel.remove(there.id);
    return;
  }
  const doc = { name, type: MARK, opens: [...let_.opens], grants: [...let_.grants], defaults: [...let_.defaults] };
  if (there === null) kernel.create({ parent_id: entry.id, doc }, asker.user);
  else {
    const before = readMark(there);
    const same = before !== null && JSON.stringify(before) === JSON.stringify(let_);
    if (!same || there.updated_by !== asker.user) kernel.update(there.id, { doc }, asker.user);
  }
  if (let_.defaults.length === 0) return;
  for (const other of allApps(kernel)) {
    if (other.mark.name === name && other.entry.id === entry.id) continue;
    const kept = other.let.defaults.filter(type => !let_.defaults.includes(type));
    if (kept.length !== other.let.defaults.length) kernel.update(other.mark.id, { doc: { ...other.mark.doc, defaults: kept } });
  }
}

/** `PUT …/<version>/app`. */
export function letOpen(at: Letting): Handler {
  return async (req, params) => {
    const asker = changedBy(at, req);
    namedBy(params);
    versionBy(params);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    const said = saidBy(body);
    if (said === null) {
      return changing(at.kernel, asker, () => {
        const { scope, entry, version } = asked(at.kernel, asker, params);
        mark(at.kernel, asker, entry, version, null);
        return answer(shownWhole(at.kernel, asker, scope, entry, version));
      });
    }
    // Who asks is asked before the proof: nobody the `403` refuses is counted a try (A27).
    at.kernel.reading(() => asked(at.kernel, asker, params));
    if (asker.how === "session") await at.proof(req, asker.user, body);
    const found = changing(at.kernel, asker, () => {
      const { scope, entry, version } = asked(at.kernel, asker, params);
      standing(at.kernel, entry, version);
      const app = saidOf(version);
      letOf(at.kernel, app, said);
      return answer({ scope: scope.name, digest: archiveOf(version), app });
    });
    if (found.status !== 200) return found;
    const { scope, digest, app } = (await found.json()) as { scope: string; digest: string | null; app: AppSaid };
    const refused = await looked(at, scope, digest, app).catch(error => (error instanceof AppRefusal ? failure(error.code, {}, error.said) : Promise.reject(error)));
    if (refused !== null) return refused;
    return changing(at.kernel, asker, () => {
      // Asked again where it is written: the store was not held while the archive was read. A version never changes (G15).
      const { scope: atScope, entry, version } = asked(at.kernel, asker, params);
      standing(at.kernel, entry, version);
      mark(at.kernel, asker, entry, version, letOf(at.kernel, saidOf(version), said));
      return answer(shownWhole(at.kernel, asker, atScope, entry, version));
    });
  };
}
