// G4 to G7: publishing is one request, and whole. It makes the scope and the entry when they
// are not there, and the version, in one transaction; a version is published once, and the
// same publish sent again is answered with the version that is there.

import { AtomError, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { askedBy, type Asker } from "../asker";
import { ATOM_BODY_LIMIT, bodyOf, changing, mayDo, need } from "../changes";
import { answer, type Handler, type Params } from "../serve";
import { typesOnPublish } from "../types/check";
import { appSaid } from "../apps/said";
import { syncAtomEdgesOnSave } from "../links/sync";
import { changedBy, DIGEST, intoOf, namedBy, objectOr, onlyKeys, signedIn, versionBy, type Archives, type Into, type Registry } from "./asked";
import { hold, sent, type Held } from "./files/waiting";
import { refuseBuiltinScope } from "./kept";
import { isBuiltinScope } from "./names";
import { heldBy, isKind, placeOf, VERSIONS_AT_MOST } from "./places";
import { alikeTaken, newScope } from "./scope";
import { publishedDoc, RESERVED, shownWhole } from "./shown";

/** G4: the files a version may name. */
const FILES = ["build"] as const;

/** G4: runtimes a published version may declare (omitted means "bun"). */
const SUPPORTED_RUNTIMES = new Set(["bun", "rust"]);
const RUNTIME_HINT = "Only bun and rust runtimes are supported. Rebuild on Bun and publish again.";

interface Publish {
  scope: string;
  name: string;
  version: string;
  kind: string | null;
  doc: JsonObject;
  files: Record<string, string>;
}

/** G1, G3, G4, G7: what a publish says (`input.invalid`), then runtime (`registry.runtime_unsupported`). */
function readPublish(params: Params, body: JsonObject): Publish {
  onlyKeys(body, ["kind", "doc", "files"]);
  if (body.kind !== undefined && (typeof body.kind !== "string" || body.kind === "")) throw new AtomError("input.invalid", "kind: the name of a kind");
  const doc = body.doc === undefined ? {} : objectOr(body.doc, "doc");
  for (const key of RESERVED) if (Object.hasOwn(doc, key)) throw new AtomError("input.invalid", `doc: ${key} is Atom's to set`);
  const files = body.files === undefined ? {} : objectOr(body.files, "files");
  onlyKeys(files, FILES);
  for (const digest of Object.values(files)) if (typeof digest !== "string" || !DIGEST.test(digest)) throw new AtomError("input.invalid", "files: sha256-<64 hex, lower case>");
  if (Object.hasOwn(doc, "runtime") && doc.runtime !== undefined) {
    if (typeof doc.runtime !== "string" || !SUPPORTED_RUNTIMES.has(doc.runtime)) {
      throw new AtomError("registry.runtime_unsupported", RUNTIME_HINT);
    }
  }
  return { ...namedBy(params), version: versionBy(params), kind: (body.kind as string | undefined) ?? null, doc, files: files as Record<string, string> };
}

/** G6: the same publish: the same kind or none, a `doc` equal as JSON values, the same files. */
function samePublish(entry: Atom, version: Atom, said: Publish): boolean {
  if (said.kind !== null && said.kind !== entry.type) return false;
  if (!Bun.deepEquals(publishedDoc(version), said.doc, true)) return false;
  const held = (version.doc.files ?? {}) as Record<string, { digest?: string }>;
  const names = Object.keys(said.files);
  return names.length === Object.keys(held).length && names.every(name => held[name]?.digest === said.files[name]);
}

/** G5: the kind a version is published as: the entry's, or the one said for a new entry; a kind that is one (G2). */
async function kindOf(kernel: KernelReader, entry: Atom | null, said: Publish): Promise<string> {
  if (said.kind !== null && !(await isKind(kernel, said.kind))) throw new AtomError("registry.kind_unknown");
  if (entry === null) {
    if (said.kind === null) throw new AtomError("input.invalid", "kind: the first version of a name says its kind");
    return said.kind;
  }
  if (said.kind !== null && said.kind !== entry.type) throw new AtomError("registry.kind_mismatch");
  // G23: a kind whose type stopped being one has nothing new published of it.
  if (!(await isKind(kernel, entry.type))) throw new AtomError("registry.kind_unknown");
  return entry.type;
}

/** G7: what is asked of a publish, in its order; then the atoms are made. */
async function published(kernel: KernelWriter, archives: Archives, asker: Asker, said: Publish, onCreated?: (entry: Id, version: string) => void): Promise<Response> {
  const place = await placeOf(kernel, said.scope, said.name);
  // W3, W4, G8: who may publish is who may get, and create in, the atom the first new one is
  // made in: `registry` for a new scope, the scope for a new entry, the entry for a new
  // version. What is there and may not be got is asked as what is not there.
  const at: Into = await intoOf(kernel, asker, place);
  await need(kernel, asker, at.into);
  signedIn(asker);
  await mayDo(kernel, asker, "atom.create", at.into);
  // G6: the same publish again: who may publish into an entry may get its versions (G9).
  const version = at.entry === null ? null : await kernel.child(at.entry.id, said.version);
  if (version !== null && samePublish(at.entry!, version, said)) return answer(await shownWhole(kernel, asker, at.scope!, at.entry!, version));
  const kind = await kindOf(kernel, at.entry, said);
  // G17: a digest names an archive the same user sent for this name within the hour, and no other.
  const files: Record<string, Held> = {};
  for (const [name, digest] of Object.entries(said.files)) {
    const held = await sent(kernel, asker.user, `${said.scope}/${said.name}`, digest, archives.now());
    if (held === null) throw new AtomError("files.unknown");
    files[name] = held;
  }
  const doc: JsonObject = { ...said.doc, name: said.version, type: `${kind}.version`, files: files as unknown as JsonObject };
  // G2, R13: what the kind's type says of the doc, and what a doc of an atom may be.
  await typesOnPublish(kernel, doc);
  // SH5: what it says it would be as an app, its shape alone.
  appSaid(doc);
  // What is there, last: a scope or an entry that may not be got, a look-alike scope, the version, a full entry.
  if (at.taken || (place.scope === null && (await alikeTaken(kernel, said.scope)))) throw new AtomError("atom.name_taken");
  if (version !== null) throw new AtomError("version.exists");
  if (at.entry !== null && (await heldBy(kernel, at.entry.id)).versions.length >= VERSIONS_AT_MOST) throw new AtomError("atom.too_many");

  const scope = at.scope ?? (await newScope(kernel, asker, place.registry, said.scope));
  const entry = at.entry ?? (await kernel.create({ parent_id: scope.id, doc: { name: said.name, type: kind } }, askedBy(asker)));
  const made = await kernel.create({ parent_id: entry.id, doc }, askedBy(asker));
  // T8: sync the newly published atoms directly instead of resetting the global sweep cursor.
  if (at.entry === null) await syncAtomEdgesOnSave(kernel, asker, entry, { prevDoc: null, prevType: null });
  await syncAtomEdgesOnSave(kernel, asker, made, { prevDoc: null, prevType: null });
  // G21: the version names its archives from now on.
  for (const held of Object.values(files)) await hold(kernel, held.digest);
  onCreated?.(entry.id, made.name);
  return answer(await shownWhole(kernel, asker, scope, entry, made), 201);
}

/** `PUT /api/v1/registry/@scope/name/<version>` with `{ kind?, doc?, files? }`. */
export function publish(at: Registry): Handler {
  return async (req, params) => {
    const asker = await changedBy(at, req);
    const { scope } = namedBy(params);
    versionBy(params);
    if (isBuiltinScope(scope)) {
      signedIn(asker);
      refuseBuiltinScope(scope);
    }
    const said = readPublish(params, await bodyOf(req, ATOM_BODY_LIMIT, "atom.too_large"));
    let logLine: string | null = null;
    const res = await changing(at.kernel, asker, tx =>
      published(tx, at.archives, asker, said, (entry, version) => {
        logLine = `registry: published ${entry}@${version}`;
      }),
    );
    if (res.status < 400 && logLine !== null) at.log?.info(logLine);
    return res;
  };
}
