// F2: a version runs only when an administrator said so, with proof:
// `PUT /api/v1/registry/@scope/name/<version>/runs` with `{ runs: true, file, flows }`, or
// `{ runs: false }` to take it back. What is said is kept beside the version, as a mark of
// its own (`registry/runs.ts`); what is let run is looked at first (F3, `fit.ts`).

import { AtomError, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { within, type Asker } from "../asker";
import { bodyOf, changing, OTHER_BODY_LIMIT } from "../changes";
import { RUN } from "../gateway/places";
import type { Unpacked } from "../gateway/unpacked";
import { changedBy, namedBy, onlyKeys, versionBy, type Registry } from "../registry/asked";
import { partsOf } from "../registry/files/paths";
import { MARK, markName, marked } from "../registry/places";
import { FLOWS_AT_MOST, isFlowName, runsOf, type Runs } from "../registry/runs";
import { shownWhole } from "../registry/shown";
import { named } from "../registry/taken";
import { answer, failure, type Handler, type Params } from "../serve";
import { isAdministrator } from "../store/users";
import { parseRolesInput, resolveRolesInput, writeRunRoles, type RunRoles } from "../runs/roles";
import {
  clearVersionSecrets,
  parseSecretsInput,
  resolveSecretsInput,
  writeVersionSecrets,
  type ParsedSecretBinding,
  type ResolvedSecretBinding,
} from "../vault/bindings";
import { VAULT_WRITE } from "../vault/places";
import { requireVaultAdmin } from "../vault/routes";
import { fit, Unfit } from "./fit";

/** What the request is answered with, beside the registry's own. */
export interface Letting extends Registry {
  /** A27: the proof of the one who asks, in the same request. */
  proof: (req: Request, user: Id, body: JsonObject) => Promise<void>;
  /** GW12: the archives, unpacked. */
  unpacked: Unpacked;
}

/** A27: the fields a proof comes in. */
const PROOF = ["current", "code", "proof"] as const;

/** What the body says: that it may run, what of it, and optional private ask roles and secret bindings; or that it may not. */
function saidBy(body: JsonObject): { runs: Runs; askRoles: RunRoles; secrets: Record<string, ParsedSecretBinding> | undefined } | null {
  if (body.runs === false) {
    onlyKeys(body, ["runs"]);
    return null;
  }
  onlyKeys(body, ["runs", "file", "flows", "roles", "direct", "secrets", ...PROOF]);
  if (body.runs !== true) throw new AtomError("input.invalid", "runs: true or false");
  const { file, flows, roles, direct, secrets } = body;
  // G18: a path in an archive, without a `/` at its ends.
  if (typeof file !== "string" || partsOf(file, false) === null) throw new AtomError("input.invalid", "file: a path in the archive");
  if (!Array.isArray(flows) || flows.length < 1 || flows.length > FLOWS_AT_MOST || !flows.every(isFlowName) || new Set(flows).size !== flows.length) {
    throw new AtomError("input.invalid", `flows: 1 to ${FLOWS_AT_MOST} names, each once`);
  }
  // AS3 step 1 (pre-proof): validate roles/direct syntax, counts, reserved names, and literal forbidden URNs.
  const askRoles = parseRolesInput(roles, direct);
  // VT5 step 1 (pre-proof): validate secrets syntax and count (0..64) without touching the vault.
  const parsedSecrets = parseSecretsInput(secrets);
  return { runs: { file, flows: flows as string[] }, askRoles, secrets: parsedSecrets };
}

/** F2: a member of the administrators and nobody else, whatever is granted; with a token, one that names `flow.run` and reaches the version. */
function administrator(kernel: Kernel, asker: Asker, version: Atom): void {
  const may = asker.how !== "guest" && isAdministrator(kernel, asker.user) && (asker.scope === undefined || within(kernel, asker.scope, RUN, version));
  if (!may) throw new AtomError("permission.denied", RUN);
}

/** The archive of a version, when it has one. */
function archiveOf(version: Atom): string | null {
  const digest = ((version.doc.files ?? {}) as Record<string, { digest?: unknown }>).build?.digest;
  return typeof digest === "string" ? digest : null;
}

/** The version a request names, for the one who asks: what may be seen (`404`), then who asks (`403`). */
function asked(kernel: Kernel, asker: Asker, params: Params, withSecrets = false): { scope: Atom; entry: Atom; version: Atom } {
  const found = named(kernel, asker, params);
  administrator(kernel, asker, found.version);
  // VT5: saying `secrets` also asks an unbound admin token naming `vault.write` (sessions already pass).
  if (withSecrets) requireVaultAdmin(kernel, asker, VAULT_WRITE);
  return found;
}

/** F2: a withdrawn version is not let run. */
function standing(kernel: Kernel, entry: Atom, version: Atom): void {
  if (marked(kernel, entry.id, "withdrawn", version.name)) throw new AtomError("files.withdrawn");
}

/** F3: the file, read out of the archive as it unpacks (GW12), and looked at. `gone` says what an archive that went meanwhile is answered. */
async function looked(at: Letting, scope: string, digest: string | null, file: string, gone: () => never): Promise<Response | null> {
  try {
    // A version without an archive has no file.
    if (digest === null) throw new Unfit("file");
    await fit(await at.unpacked.of(digest, scope), file);
    return null;
  } catch (error) {
    if (error instanceof Unfit) return failure("flow.unfit", {}, error.said);
    // GW12: no more can be unpacked now, or the disk has not the room: each an answer, and not a fault of Atom's to log.
    if (error instanceof AtomError && error.code === "files.busy") return failure("files.busy", { "Retry-After": error.about ?? "1" });
    if (error instanceof AtomError && error.code === "files.no_space") return failure("files.no_space");
    // The archive went while it was read (GW12).
    if (error instanceof AtomError && error.code === "address.unknown") gone();
    throw error;
  }
}

/** The mark, private `run.roles` atom, and private `run.secrets` bindings as the request leaves them, written in the same transaction (F2, AS3, VT5). */
function mark(
  kernel: Kernel,
  asker: Asker,
  entry: Atom,
  version: Atom,
  said: { runs: Runs; askRoles: RunRoles; secrets: Record<string, ResolvedSecretBinding> | undefined } | null,
): void {
  const name = markName("runs", version.name);
  const there = kernel.child(entry.id, name);
  if (said === null) {
    if (there !== null) kernel.remove(there.id);
    // AS3, VT5: remove private `run.roles` and `run.secrets` in the same transaction as `runs: false` (pruning empty `run.entry`).
    writeRunRoles(kernel, asker, entry.id, version.name, null);
    clearVersionSecrets(kernel, entry.id, version.name);
    return;
  }
  const rolesChanged = writeRunRoles(kernel, asker, entry.id, version.name, said.askRoles);
  const secretsChanged = writeVersionSecrets(kernel, asker, entry.id, version.name, said.secrets);
  const doc = { name, type: MARK, file: said.runs.file, flows: [...said.runs.flows] };
  if (there === null) {
    kernel.create({ parent_id: entry.id, doc }, asker.user);
    return;
  }
  // Said again as it is by who said it last, it changes nothing; said by another, or with changed roles/direct/secrets, the mark is theirs from then on (F4, AS3, VT5).
  const before = runsOf(kernel, entry.id, version.name)?.runs;
  const same = before !== undefined && before.file === said.runs.file && before.flows.length === said.runs.flows.length && before.flows.every((flow, i) => flow === said.runs.flows[i]);
  if (same && !rolesChanged && !secretsChanged && there.updated_by === asker.user) return;
  kernel.update(there.id, { doc }, asker.user);
}

/** `PUT …/<version>/runs`. */
export function letRun(at: Letting): Handler {
  return async (req, params) => {
    const asker = changedBy(at, req);
    namedBy(params);
    versionBy(params);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    const said = saidBy(body);
    if (said !== null) {
      const withSecrets = said.secrets !== undefined;
      // Who asks is asked before the proof: nobody the `403` refuses is counted a try (A27), nor learns of the vault (VT5).
      at.kernel.reading(() => asked(at.kernel, asker, params, withSecrets));
      // A session alone is not enough (A10); a token took that proof to be made.
      if (asker.how === "session") await at.proof(req, asker.user, body);
      const found = at.kernel.reading(() => {
        const { scope, entry, version } = asked(at.kernel, asker, params, withSecrets);
        standing(at.kernel, entry, version);
        // AS3 & VT5 step 4 (post-proof, before expensive F3 archive unpack): resolve targets/secrets & check `runs`/`vault` exist.
        resolveRolesInput(at.kernel, said.askRoles);
        resolveSecretsInput(at.kernel, version, said.secrets);
        return { scope: scope.name, digest: archiveOf(version) };
      });
      const refused = await looked(at, found.scope, found.digest, said.runs.file, () => {
        // G21: an archive goes when its version is withdrawn: asked again, that is the answer (`410`). One that a version still names and is not there is a fault of Atom's own (G20).
        at.kernel.reading(() => {
          const { entry, version } = asked(at.kernel, asker, params, withSecrets);
          standing(at.kernel, entry, version);
        });
        throw new AtomError("server.failed", "an archive that a version names is not there");
      });
      if (refused !== null) return refused;
      return changing(at.kernel, asker, () => {
        // Asked again where it is written: the store was not held while the file was read. The archive is the one that was read: a version never changes (G15).
        const { scope, entry, version } = asked(at.kernel, asker, params, withSecrets);
        standing(at.kernel, entry, version);
        const resolvedRoles = resolveRolesInput(at.kernel, said.askRoles);
        const resolvedSecrets = resolveSecretsInput(at.kernel, version, said.secrets);
        mark(at.kernel, asker, entry, version, { runs: said.runs, askRoles: resolvedRoles, secrets: resolvedSecrets });
        return answer(shownWhole(at.kernel, asker, scope, entry, version));
      });
    }
    return changing(at.kernel, asker, () => {
      const { scope, entry, version } = asked(at.kernel, asker, params);
      mark(at.kernel, asker, entry, version, null);
      return answer(shownWhole(at.kernel, asker, scope, entry, version));
    });
  };
}
