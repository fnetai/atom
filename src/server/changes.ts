// The requests about atoms that change something (the-api.md): create, update, move,
// remove. Each asks, in the transaction that changes, whether the one who asks may (W2), on
// every atom it names; answers what they may not see as not there (W3); refuses by name what
// they may see and not do (W4); and keeps what Atom keeps whoever asks (W16 to W18, W21,
// A3, A49).

import { AtomError, type Atom, type AtomChange, type Id, type JsonObject, type NewAtom } from "../../contract/model";
import { BIN_MAX_ATOMS, BIN_MAX_BYTES, type BinLimits } from "../kernel/format14";
import { LOOK_AT_MOST, type AgentTrailLimits, type Kernel, type KernelReader, type KernelWriter, type WriteTx } from "../kernel/kernel";
import { manifestFor } from "./apps/builtin";
import type { OpenedTracker } from "./apps/opened";
import { appCanonicalName } from "./drafts";
import { askedBy, may, within, writingAs, type Asker } from "./asker";
import { enqueueWakesForAtomNames, syncAtomEdgesOnSave } from "./links/sync";
import { administratorsGroup, endAllOf, forgetUser, isAdministrator, KEPT_OF_ADMINISTRATORS } from "./store/users";
import { out, readable, shownTo, type AskerOf } from "./atoms";
import { checkListedReadableForBin, hasDisallowedBulkType, isEligibleForBinOrCopy, isReservedUrn, tryMoveAtomToBin, type ListedPrecheck } from "./bin";
import { copyAtom, openCopyGuard, withCopyGuard, type CopyGuard } from "./copy";
import { answer, failure, STATUS, type Log, type Params, type Routes } from "./serve";
import { typesOnCreate, typesOnMove, typesOnRemove, typesOnUpdate } from "./types/check";
import { TypeRefusal } from "./types/refusal";
import { keptType } from "./types/written";
import { keptGrant, keptInRegistry, keptList } from "./registry/kept";
import { AddressRefusal } from "./gateway/refusal";
import { addressAsLeft, type Gateway } from "./gateway/written";
import { AppRefusal } from "./apps/refusal";
import { TriggerRefusal } from "./triggers/refusal";
import { triggerAsLeft } from "./triggers/written";
import { VaultRefusal } from "./vault/refusal";
import { clearDerivedFieldsOnRetypeOut, fileKindOf, prepareFileDoc, validateFileConfigOnly } from "./files/prepare";
import { FileRefusal } from "./files/refusal";
import { readConfig, readDoc } from "../kernel/rules";
import { assertNoProtectedDescendants, refuseCreate, refuseMove, refuseRemove, refuseUpdate } from "./mcp/bans";
import { type HeldCallNotice, type HeldDoor, type HeldMeta, HELD_SUBTREE_COUNT_CAP, isHeldNotice, keepHeldCall, parseHeldMeta } from "./agents/held";
import { matchesHold } from "./agents/holds";
import type { AgentReads } from "./agents/reads";
import { recordAgentWrite, type TrailContext } from "./agents/trail";

/** W9: a body about an atom, and any other. */
export const ATOM_BODY_LIMIT = 2.5 * 1024 * 1024;
export const OTHER_BODY_LIMIT = 64 * 1024;

/** A remove with this many atoms with a grant list of their own below it, or more, is refused (the-api.md). */
export const REMOVE_AT_MOST = LOOK_AT_MOST;

const GRANT_LIST = "atom.rbac";
const GRANT_TO_USER = "atom.rbac.user";
const GRANT_TO_GROUP = "atom.rbac.group";
const USER = "atom.user";
const DIRECTORY = "atom.user.directory";
const MEMBER = "atom.group.member";

/** W17: the folders of the seed, and what the administrators rest on, by their urns. */
export const KEPT = [
  "system", "users", "groups", "roles", "permissions", "rbac", "types", "services", "apps", "userdirs", "settings",
  // A34, A44: which ways are on, and the numbers of sessions: changed in place, never moved or removed.
  "settings/sign-in",
  "sign-in", "sessions", "tokens", "idps", "uploads", "archives",
  ...KEPT_OF_ADMINISTRATORS, "role/owner",
  // A1 to A3 rest on these: who the guest is, who root is, and the groups of who is signed in.
  "user/guest", "user/root",
  "group/authenticated", "group/authenticated/members", "group/unauthenticated", "group/unauthenticated/members",
  // G22, FL10, FL14 keeps the registry's root and the built-in `@avioos` scope; listed here, their grant lists stay too.
  "registry", "registry/avioos",
  // GW16: and the gateway's, with its list.
  "gateway",
  // TR1, TR14: the root of the triggers, with its list, and what Atom keeps of their firings.
  "triggers", "firings",
  // RN3, RN19: where Atom keeps the runs that wait.
  "runs",
  // VT1, VT13: the vault of secrets.
  "vault",
  // OW9: recovery marks under system/recoveries.
  "recoveries",
  // AG1, AG9: the agents and their held calls.
  "agents", "held",
] as const;

const SIGN_IN_SETTINGS = "settings/sign-in";

/** W18: the urns that name what Atom finds by them. */
export const ATOMS_URNS = ["type/", "role/", "group/", "user/", "permission/", "rbac/", "service/", "app/", "userdir/", "settings/", "session/", "token/", "passkey/", "idp/", "registry/", "run/", "frame/"] as const;

/** W11: what a change asked with a session carries against forgery; nothing to check by default. */
export type Guard = (req: Request, asker: Asker) => void;

export interface HoldContext {
  door: HeldDoor;
  meta: HeldMeta;
  now: number;
}

export function changeRoutes(
  kernel: KernelWriter,
  askerOf: AskerOf,
  gateway: Gateway,
  guard: Guard = () => {},
  now: () => number = () => Date.now(),
  agentTrailLimits?: AgentTrailLimits,
  agentReads?: AgentReads,
  log?: Log,
  copyGuard: CopyGuard = openCopyGuard(),
  binLimits?: BinLimits,
  opened?: OpenedTracker,
): Routes {
  const asking = async (req: Request): Promise<Asker> => {
    const asker = await askerOf(req);
    guard(req, asker);
    return asker;
  };
  const holdOf = (asker: Asker, body: JsonObject | undefined, req: Request): HoldContext | undefined => {
    if (asker.agent === undefined || asker.agent.allowed_by !== undefined) return undefined;
    const at = now();
    return { door: "api", meta: parseHeldMeta(body, req.headers, at), now: at };
  };
  const trailOf = (held?: HoldContext): TrailContext => ({ now: held?.now ?? now(), limits: agentTrailLimits });
  // W10: who asks is found first, whatever is asked; then what the request is.
  return {
    "/api/v1/atoms": {
      POST: async req => {
        const asker = await asking(req);
        const body = await bodyOf(req, ATOM_BODY_LIMIT, "atom.too_large");
        const held = holdOf(asker, body, req);
        let createdTrigger: Id | null = null;
        const res = await changing(kernel, asker, async tx => {
          const out = await createAtom(tx, asker, gateway, body, held, trailOf(held));
          if (isHeldNotice(out)) return answer(out, 202);
          if (out.type === "trigger") createdTrigger = out.id;
          return shownTo(tx, asker, out, 201);
        });
        if (res.status < 400 && createdTrigger !== null) log?.info(`trigger created: id=${createdTrigger}`);
        return res;
      },
    },
    "/api/v1/atoms/:id": {
      PATCH: async (req, { id }) => {
        const asker = await asking(req);
        const body = await bodyOf(req, ATOM_BODY_LIMIT, "atom.too_large");
        const held = holdOf(asker, body, req);
        let updatedTrigger: Id | null = null;
        const isAppEditOnAtom =
          asker.how === "token" &&
          asker.agent === undefined &&
          asker.scope?.app?.mode === "edit" &&
          asker.scope.app.place === id;
        let reconcileDraft: {
          app: string;
          savedText: string;
          prevBase: string | null;
          newRevision: number;
          newBase: string | null;
        } | null = null;
        const res = await changing(kernel, asker, async tx => {
          const prev = isAppEditOnAtom && body.doc !== undefined ? await tx.get(id!) : null;
          const prevText = prev?.doc.text;
          const prevBase = typeof prev?.doc.sha256 === "string" && prev.doc.sha256.length > 0 ? prev.doc.sha256 : null;
          const out = await updateAtom(tx, asker, gateway, id!, body, expected(req), held, trailOf(held));
          if (isHeldNotice(out)) return answer(out, 202);
          if (out.type === "trigger") updatedTrigger = out.id;
          if (isAppEditOnAtom && body.doc !== undefined && typeof out.doc.text === "string" && out.doc.text !== prevText) {
            const app = await appCanonicalName(tx, asker.scope!.app!.id, manifestFor(kernel as Kernel));
            if (app !== null) {
              const newBase = typeof out.doc.sha256 === "string" && out.doc.sha256.length > 0 ? out.doc.sha256 : null;
              reconcileDraft = {
                app,
                savedText: out.doc.text,
                prevBase,
                newRevision: out.revision,
                newBase,
              };
            }
          }
          return shownTo(tx, asker, out);
        });
        const pendingReconcile = reconcileDraft as {
          app: string;
          savedText: string;
          prevBase: string | null;
          newRevision: number;
          newBase: string | null;
        } | null;
        if (
          res.status < 400 &&
          pendingReconcile !== null &&
          "reconcileDraftAfterSave" in kernel &&
          typeof kernel.reconcileDraftAfterSave === "function"
        ) {
          try {
            await (kernel as Kernel).reconcileDraftAfterSave(
              asker.user,
              id!,
              pendingReconcile.app,
              pendingReconcile.savedText,
              pendingReconcile.prevBase,
              pendingReconcile.newRevision,
              pendingReconcile.newBase,
            );
          } catch (err) {
            log?.error(
              `draft cleanup failed after save: atom=${id} app=${pendingReconcile.app} err=${JSON.stringify(err instanceof Error ? err.message : String(err))}`,
            );
          }
          // SH22: saving an edited draft keeps the atom in Carry on as opened even after the draft row is cleared.
          if (asker.agent === undefined) opened?.record(asker.user, id!, "edit");
        }
        if (res.status < 400 && updatedTrigger !== null) log?.info(`trigger updated: id=${updatedTrigger}`);
        return res;
      },
      DELETE: async (req, { id }) => {
        const asker = await asking(req);
        const binParam = new URL(req.url).searchParams.get("bin");
        if (binParam !== null && binParam !== "required") throw new AtomError("input.invalid", "bin");
        const binMode = binParam === "required" ? "required" : "auto";
        const held = holdOf(asker, undefined, req);
        let removedUser: Id | null = null;
        let removedTrigger: Id | null = null;
        const res = await changing(kernel, asker, async tx => {
          const out = await remove(tx, asker, id!, held, trailOf(held), { binMode, binLimits });
          if (out.removedUser !== null) removedUser = out.removedUser;
          if (out.removedType === "trigger" && out.removedId !== null) removedTrigger = out.removedId;
          return out.response;
        });
        if (res.status < 400 && res.status !== 202) opened?.dropAtom(id!);
        if (removedUser !== null) {
          agentReads?.dropOwner(removedUser);
          opened?.dropUser(removedUser);
        }
        if (res.status < 400 && removedTrigger !== null) log?.info(`trigger removed: id=${removedTrigger}`);
        return res;
      },
    },
    "/api/v1/atoms/:id/move": {
      POST: async (req, { id }) => {
        const asker = await asking(req);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const held = holdOf(asker, body, req);
        return await changing(kernel, asker, tx => move(tx, asker, gateway, id!, body, held, trailOf(held)));
      },
    },
    "/api/v1/atoms/:id/copy": {
      POST: async (req, { id }) => {
        const asker = await asking(req);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const held = holdOf(asker, body, req);
        return await withCopyGuard(copyGuard, asker.user, () =>
          changing(kernel, asker, async tx => {
            const out = await copyAtom(tx, asker, gateway, id!, body, held, trailOf(held));
            if (isHeldNotice(out)) return answer(out, 202);
            return shownTo(tx, asker, out, 201);
          }),
        );
      },
    },
  };
}

/**
 * One request, one transaction: what is asked and what is changed hold together. A refusal
 * leaves nothing changed. W4: `permission.denied` says the permission; W5: no other failure
 * says more than its name. A failure of Atom's own goes on to be logged.
 */
export async function changing(kernel: KernelWriter, asker: Asker, work: (tx: WriteTx) => Response | Promise<Response>): Promise<Response> {
  try {
    // C3: what the request writes is by the one who asks.
    return await writingAs(kernel, asker, work);
  } catch (error) {
    // A8: the server clears the cookie of a session that ended.
    if (error instanceof AtomError && error.code === "session.ended") throw error;
    if (!(error instanceof AtomError) || (STATUS[error.code] ?? 500) >= 500) throw error;
    if (STATUS[error.code] === 429) {
      const parsed = error.about !== undefined ? Number(error.about) : Number.NaN;
      const wait = Number.isInteger(parsed) && parsed > 0 ? parsed : 60;
      return answer({ error: error.code, wait }, 429, { "Retry-After": String(wait) });
    }
    if (error.code === "permission.denied") return failure("permission.denied", {}, { permission: error.about! });
    // T13: a type's refusal says the rule, and the field or the type that refused.
    if (error instanceof TypeRefusal) return failure(error.code, {}, error.said);
    // GW6: and the gateway's, the field of a host or an address that is wrong.
    if (error instanceof AddressRefusal) return failure(error.code, {}, error.said);
    // TR2, TR3: and a trigger's.
    if (error instanceof TriggerRefusal) return failure(error.code, {}, error.said);
    // SH5, SH6: and an app's.
    if (error instanceof AppRefusal) return failure(error.code, {}, error.said);
    // VT3, VT5: and the vault's (safe identifier fields only, never a value).
    if (error instanceof VaultRefusal) return failure(error.code, {}, error.said);
    // FL8: and file schema validation (safe offending path and rule alone, never a value).
    if (error instanceof FileRefusal) return failure(error.code, {}, error.said);
    return failure(error.code);
  }
}

// ---- What each request asks ----

/** W2, W3, T8, C3, AG7–AG9, AG13: shared domain helper for REST `POST /api/v1/atoms` and MCP `atom_create` (MC5). */
export async function createAtom(kernel: KernelWriter, asker: Asker, gateway: Gateway, body: JsonObject, held?: HoldContext, trail?: TrailContext): Promise<Atom | HeldCallNotice> {
  const parent_id = body.parent_id === undefined ? null : body.parent_id;
  if (parent_id !== null && typeof parent_id !== "string") throw new AtomError("input.invalid", "parent_id");
  const doc = objectOf(body.doc, "doc");
  const urn = body.urn === undefined ? null : body.urn;
  checkUrn(urn);

  const lists = await kernel.byUrn("rbac");
  const into = parent_id === null ? null : await kernel.get(parent_id);
  const grants = into !== null && (await listOf(kernel, into)) === into;

  // W3: what is named has to be seen; then what Atom keeps; then the permissions (W2).
  let at: Atom | null;
  const asks: [string, Atom][] = [];
  if (into !== null && lists !== null && into.id === lists.id) {
    // W16: a grant list is made for the atom it is named for, by who may share that atom:
    // `rbac` itself is nobody's to read, and holds grant lists and nothing else.
    at = into;
    const governed = await need(kernel, asker, await kernel.get(String(doc.name)));
    if (doc.type !== GRANT_LIST) throw new AtomError("grant.fixed", "under rbac, grant lists only");
    // G9: a version of the registry is got with its entry: it has no grant list of its own.
    await keptList(kernel, governed);
    asks.push(["atom.share", governed]);
  } else if (grants) {
    // W16: a grant is made on the atom of its list, and gives no more than its maker holds there.
    at = await reach(kernel, asker, into!);
    const governed = await need(kernel, asker, await kernel.get(into!.name));
    asks.push(["atom.share", governed], ...(await rolesOf(kernel, doc.role_id)).map(permission => [permission, governed] as [string, Atom]));
  } else if (parent_id === null) {
    at = null;
    asks.push(["system.create", (await kernel.byUrn("system"))!]);
  } else {
    at = await need(kernel, asker, into);
    asks.push(["atom.create", at]);
  }
  // A new atom marked as a system atom asks for system.create on its parent too.
  if (doc.system === true) asks.push(["system.create", at ?? (await kernel.byUrn("system"))!]);
  // AG3: an agent is refused what MCP refuses (MC8), on this door too, once what it names was seen (W3).
  if (asker.agent !== undefined) await refuseCreate(kernel, into, doc);
  if (at !== null) await keepsMembers(kernel, at, doc);
  // G22: what is at or below `registry` is made by the registry's own requests.
  await keptInRegistry(kernel, into);
  // OW9: recovery marks under `recoveries` are written by recovery alone, never by atom requests.
  await keptRecovery(kernel, into, doc.type);
  // A48: a user is made in `users`, and nowhere else.
  if (doc.type === USER && (at === null || at.id !== (await kernel.byUrn("users"))?.id)) throw new AtomError("atom.kept", "a user is made in users");
  // A49: a grant in the list of a user's directory put away is the administrators' to make.
  if (grants && into !== null) await keptPutAwayList(kernel, asker, into);
  // A48, A49: a user's directory is made with the user, by Atom, and by no request, anywhere.
  if (doc.type === DIRECTORY) throw new AtomError("atom.kept", "a user's directory is made with the user");
  for (const [permission, on] of asks) await mayDo(kernel, asker, permission, on);
  // #297 (SH10): an exact single-atom token can never create children below its atom.
  if (asker.scope?.exact === true) throw new AtomError("permission.denied", "atom.create");
  // T12, FL6–FL8: file normalization/validation runs after W3/W4 and before types/kernel commit.
  readConfig(body.config);
  const effectiveConfig = configOf(body.config);
  const fileKind = typeof doc.type === "string" ? await fileKindOf(kernel, doc.type) : null;
  const writeDoc = fileKind !== null ? prepareFileDoc(fileKind, doc, effectiveConfig) : doc;
  readDoc(writeDoc);
  await typesOnCreate(kernel, into, writeDoc, effectiveConfig);
  // GW6: a host or an address is asked what the gateway asks of it, with the types.
  await addressAsLeft(kernel, asker, gateway, String(writeDoc.type), writeDoc);
  // TR4: and a trigger what TR2 to TR4 ask of it.
  await triggerAsLeft(kernel, asker, String(writeDoc.type), writeDoc);

  // AG7, AG8, AG9: what an agent's hold rules match is kept in this transaction and answered `202` waiting; AG3 refused roots already.
  if (asker.agent !== undefined && asker.agent.allowed_by === undefined && into !== null) {
    if ((await matchesHold(kernel, asker, { action: "create", parent: into })) !== null) {
      const ctx = held ?? { door: "api", meta: parseHeldMeta(body, undefined, Date.now()), now: Date.now() };
      const args: JsonObject = {
        parent_id,
        doc: writeDoc,
        ...(body.config !== undefined ? { config: body.config as JsonObject | null } : {}),
        ...(body.urn !== undefined ? { urn: urn as string | null } : {}),
      };
      return await keepHeldCall(
        kernel,
        asker,
        {
          door: ctx.door,
          action: "create",
          args,
          snapshot: { parent_id: into.id, parent_revision: into.revision, parent_path: into.path.join("/") },
          meta: ctx.meta,
        },
        ctx.now,
      );
    }
  }
  const made = await kernel.create({ parent_id, doc: writeDoc, config: body.config as NewAtom["config"], urn: urn as string | null }, askedBy(asker));
  await recordAgentWrite(
    kernel,
    asker,
    {
      kind: "created",
      atomId: made.id,
      revision: made.revision,
      name: made.name,
      type: made.type,
      parentId: made.parent_id,
      atomPath: made.path,
      parentPath: into?.path ?? null,
    },
    trail,
  );

  if (made.type === GRANT_LIST && lists !== null && made.parent_id === lists.id) await administratorsIn(kernel, made, asker);
  if (made.type === USER && made.parent_id === (await kernel.byUrn("users"))?.id) await welcome(kernel, made, asker);
  // GR1–GR3 (Format 18): extract and store `'link'`, `'ref'`, and `'trigger'` edges in the same write tx.
  await syncAtomEdgesOnSave(kernel, asker, made, { prevDoc: null, prevType: null });
  // GR2 (d3b): enqueue background wake key for newly created atom (no inline resolution).
  await enqueueWakesForAtomNames(kernel, made);
  return made;
}

/** W2, W3, W8, T8, C3, AG7–AG9, AG13: shared domain helper for REST `PATCH /api/v1/atoms/:id` and MCP `atom_update` (MC5). */
export async function updateAtom(kernel: KernelWriter, asker: Asker, gateway: Gateway, id: Id, body: JsonObject, expecting: number | undefined, held?: HoldContext, trail?: TrailContext): Promise<Atom | HeldCallNotice> {
  // W2: what the request is, first.
  const change: AtomChange = {};
  if (body.doc !== undefined) change.doc = objectOf(body.doc, "doc");
  if (body.config !== undefined) change.config = body.config as AtomChange["config"];
  if (body.urn !== undefined) {
    checkUrn(body.urn);
    change.urn = body.urn as string | null;
  }
  if (expecting !== undefined) change.expecting = expecting;
  const atom = await reach(kernel, asker, await kernel.get(id));
  // AG3: an agent is refused what MCP refuses (MC8), on this door too.
  if (asker.agent !== undefined) await refuseUpdate(kernel, atom, change.doc);

  const doc = change.doc;
  const renamed = doc !== undefined && doc.name !== atom.doc.name;
  const retyped = doc !== undefined && doc.type !== atom.doc.type;
  const remarked = doc !== undefined && (doc.system === true) !== atom.system;
  const reurned = change.urn !== undefined && (change.urn ?? null) !== (atom.urn ?? null);

  // A34: a user's name and whether it is off, and the settings of sign-in, change how someone signs in.
  if ((atom.type === USER && doc !== undefined && (renamed || (doc.off === true) !== (atom.doc.off === true))) || atom.urn === SIGN_IN_SETTINGS) bySession(asker);
  // W17, A44: the settings of sign-in are changed by their own request, with proof and its checks, not as an atom.
  if (atom.urn === SIGN_IN_SETTINGS) throw new AtomError("atom.kept", "settings/sign-in: changed by PUT /api/v1/sign-in/settings");
  // G22: what was published is changed by the registry's own requests. G9: a scope's maker keeps its grant.
  await keptInRegistry(kernel, atom);
  // OW9: recovery marks under `recoveries` are never changed by atom requests.
  await keptRecovery(kernel, atom, doc?.type);
  const list = await listOf(kernel, atom);
  await keptGrant(kernel, asker, atom, list, false);
  await fixedGrant(kernel, atom);
  await keptOwnGrant(kernel, asker, atom);
  // A49: a user's directory keeps its type, for everyone: it is put away by a rename or a move, so that its list stays known as a directory's.
  if (retyped && (atom.type === DIRECTORY || doc!.type === DIRECTORY)) throw new AtomError("atom.kept", "a user's directory keeps its type, and nothing takes it");
  if (renamed || retyped) await namedForItsUser(kernel, String(doc!.type), atom.parent_id, String(doc!.name), atom.id);
  if (renamed || retyped || remarked || reurned) {
    await kept(kernel, asker, atom);
    await keptMember(kernel, atom);
  }
  // T11: Atom's own types keep their name and type; `atom` and `atom.type` are not changed.
  keptType(atom, { renamed, retyped, changed: doc !== undefined || change.config !== undefined });
  // A48: nothing becomes a user, or stops being one, by a change of its type.
  if (retyped && (atom.type === USER || doc!.type === USER)) throw new AtomError("atom.kept", "a user is made in users");
  // W18: a urn that is Atom's is not taken off or changed either: so the directory of user/root keeps its own (A49).
  if (reurned && atom.urn !== null && reserved(atom.urn)) throw new AtomError("atom.kept", atom.urn);

  if (list !== null) {
    // W16: a grant list and its grants are changed by who may share the atom of the list; a
    // grant gives no more than the one who changes it holds there.
    const governed = await need(kernel, asker, await kernel.get(list.name));
    await mayDo(kernel, asker, "atom.share", governed);
    if (list !== atom && doc !== undefined && (renamed || doc.role_id !== atom.doc.role_id)) {
      for (const permission of await rolesOf(kernel, doc.role_id)) await mayDo(kernel, asker, permission, governed);
    }
  } else {
    await mayDo(kernel, asker, "atom.edit", atom);
  }
  // A5: a user's name, and whether it is off, only with system.edit on users.
  if (atom.type === USER && doc !== undefined && (renamed || (doc.off === true) !== (atom.doc.off === true))) {
    await mayDo(kernel, asker, "system.edit", (await kernel.byUrn("users"))!);
  }
  if (remarked) await mayDo(kernel, asker, "system.create", atom.parent_id === null ? (await kernel.byUrn("system"))! : (await kernel.get(atom.parent_id))!);
  // T8, T12, FL6–FL8: file normalization/validation runs after W3/W4 and before types/kernel commit.
  if (doc !== undefined || change.config !== undefined) {
    if (change.config !== undefined) readConfig(change.config);
    const effectiveConfig = change.config !== undefined ? configOf(change.config) : atom.config;
    const oldFileKind = await fileKindOf(kernel, atom.type);
    if (doc !== undefined) {
      const newFileKind = typeof doc.type === "string" ? await fileKindOf(kernel, doc.type) : null;
      if (newFileKind !== null) {
        change.doc = prepareFileDoc(newFileKind, doc, effectiveConfig);
      } else if (oldFileKind !== null) {
        change.doc = clearDerivedFieldsOnRetypeOut(doc, oldFileKind);
      }
      readDoc(change.doc!);
    } else if (oldFileKind !== null) {
      validateFileConfigOnly(oldFileKind, atom.doc, effectiveConfig);
    }
    await typesOnUpdate(kernel, atom, change.doc ?? atom.doc, effectiveConfig, change.config !== undefined);
  }
  // GW6, GW9: whoever changes a host or an address, in any part, answers for the whole of it from then on.
  await addressAsLeft(kernel, asker, gateway, String((change.doc ?? atom.doc).type), change.doc ?? atom.doc);
  await triggerAsLeft(kernel, asker, String((change.doc ?? atom.doc).type), change.doc ?? atom.doc);

  // AG7, AG8, AG9: what an agent's hold rules match is kept in this transaction and answered `202` waiting.
  if (asker.agent !== undefined && asker.agent.allowed_by === undefined) {
    if (expecting !== undefined && expecting !== atom.revision) throw new AtomError("atom.changed");
    if ((await matchesHold(kernel, asker, { action: "update", atom })) !== null) {
      const ctx = held ?? { door: "api", meta: parseHeldMeta(body, undefined, Date.now()), now: Date.now() };
      const args: JsonObject = {
        id,
        ...(body.doc !== undefined ? { doc: change.doc! } : {}),
        ...(body.config !== undefined ? { config: body.config as JsonObject | null } : {}),
        ...(body.urn !== undefined ? { urn: body.urn as string | null } : {}),
        ...(expecting !== undefined ? { expecting } : {}),
      };
      return await keepHeldCall(
        kernel,
        asker,
        { door: ctx.door, action: "update", args, snapshot: { atom_id: atom.id, revision: atom.revision, path: atom.path.join("/") }, meta: ctx.meta },
        ctx.now,
      );
    }
  }
  const wasDoc = atom.doc;
  const wasConfig = atom.config;
  const wasUrn = atom.urn;
  const prevUnindexed = change.urn !== undefined ? await kernel.unindexedIds() : null;
  const changed = await kernel.update(id, change, askedBy(asker));
  const nextUnindexed = prevUnindexed !== null ? await kernel.unindexedIds() : null;
  const leftKeptOut =
    prevUnindexed !== null &&
    nextUnindexed !== null &&
    atom.path.some(seg => prevUnindexed.has(seg)) &&
    !changed.path.some(seg => nextUnindexed.has(seg));
  // GR1–GR3 (Format 18): sync edges in the same write tx (skips completely when `doc.text` is unchanged).
  await syncAtomEdgesOnSave(kernel, asker, changed, {
    prevDoc: wasDoc,
    prevType: atom.type,
    prevConfig: change.config !== undefined ? wasConfig : undefined,
    forceLinkSync: leftKeptOut,
  });
  // GR2 (d3b): rename wakes both old and new keys; leaving kept-out wakes the atom's name.
  if (renamed || leftKeptOut) {
    await enqueueWakesForAtomNames(kernel, changed, renamed ? { extraNames: [String(wasDoc.name)] } : undefined);
  }
  await recordAgentWrite(
    kernel,
    asker,
    {
      kind: "updated",
      atomId: changed.id,
      revision: changed.revision,
      name: changed.name,
      type: changed.type,
      parentId: changed.parent_id,
      wasDoc,
      wasConfig,
      wasUrn,
      atomPath: changed.path,
    },
    trail,
  );
  // A4: switching a user off ends its sessions at once; switching it back on brings none back.
  if (atom.type === USER && changed.doc.off === true && atom.doc.off !== true) await endAllOf(kernel, atom.id, "switched off", asker.user);
  return changed;
}

async function move(kernel: KernelWriter, asker: Asker, gateway: Gateway, id: Id, body: JsonObject, held?: HoldContext, trail?: TrailContext): Promise<Response> {
  const res = await moveAtom(kernel, asker, gateway, id, body, held, trail);
  return isHeldNotice(res) ? answer(res, 202) : shownTo(kernel, asker, res);
}

/** W2, W3, P21, T8, C3, AG7–AG9, AG13: shared domain helper for REST `POST /api/v1/atoms/:id/move` and MCP `atom_move` (MC5). */
export async function moveAtom(kernel: KernelWriter, asker: Asker, gateway: Gateway, id: Id, body: JsonObject, held?: HoldContext, trail?: TrailContext): Promise<Atom | HeldCallNotice> {
  // W2: what the request is, first.
  const parent_id = body.parent_id === undefined ? null : body.parent_id;
  if (parent_id !== null && typeof parent_id !== "string") throw new AtomError("input.invalid", "parent_id");
  const atom = await reach(kernel, asker, await kernel.get(id));
  const to = await place(kernel, asker, parent_id);
  // AG3: an agent is refused what MCP refuses (MC8), on this door too: a move across grant lists among it.
  if (asker.agent !== undefined) await refuseMove(kernel, atom, to);

  await kept(kernel, asker, atom);
  await keptMember(kernel, atom);
  await keptOwnGrant(kernel, asker, atom);
  await namedForItsUser(kernel, atom.type, parent_id, atom.name, atom.id);
  keptType(atom, { moved: true });
  // G22: nothing is moved from the registry, or to it.
  await keptInRegistry(kernel, atom);
  await keptInRegistry(kernel, to);
  // OW9: nothing is moved from `recoveries`, or to it.
  await keptRecovery(kernel, atom);
  await keptRecovery(kernel, to);
  // A3: nothing comes into `authenticated` by a move either.
  const members = await kernel.byUrn("group/authenticated/members");
  if (to !== null && members !== null && to.id === members.id) throw new AtomError("atom.kept", "a member of authenticated");
  // A48: a user stays in `users`. W16: under `rbac` there are grant lists only, and a list is never moved (P16).
  if (atom.type === USER) throw new AtomError("atom.kept", "a user is made in users");
  if (to !== null && to.id === (await kernel.byUrn("rbac"))?.id) throw new AtomError("grant.fixed", "under rbac, grant lists only");
  await fixedGrant(kernel, atom);
  await mayDo(kernel, asker, "atom.delete", atom);
  await mayDo(kernel, asker, to === null ? "system.create" : "atom.create", to ?? (await kernel.byUrn("system"))!);
  // P21: what governs the atom changes when it has no grant list of its own and its new place is governed otherwise.
  const governs = await kernel.governing(atom.id);
  if (governs !== atom.id && governs !== (to === null ? null : await kernel.governing(to.id))) await mayDo(kernel, asker, "atom.share", atom);
  // T8, T12: a move asks where the atom may lie.
  await typesOnMove(kernel, atom, to);
  // GW6, GW9: a move is asked as a write: the mover is who the atom says wrote it last (R10).
  await addressAsLeft(kernel, asker, gateway, atom.type, atom.doc);
  await triggerAsLeft(kernel, asker, atom.type, atom.doc);
  // AG3, MC8: and nothing is moved with what an agent may never move below it, asked after the permissions.
  if (asker.agent !== undefined) await assertNoProtectedDescendants(kernel, atom);
  // AG7, AG8, AG9: what an agent's hold rules match (either place of the move) is kept in this transaction and answered `202` waiting.
  if (asker.agent !== undefined && asker.agent.allowed_by === undefined && to !== null) {
    if ((await matchesHold(kernel, asker, { action: "move", atom, to })) !== null) {
      const ctx = held ?? { door: "api", meta: parseHeldMeta(body, undefined, Date.now()), now: Date.now() };
      const summary = await kernel.subtreeSummary(atom.id, HELD_SUBTREE_COUNT_CAP);
      return await keepHeldCall(
        kernel,
        asker,
        {
          door: ctx.door,
          action: "move",
          args: { id, parent_id: to.id },
          snapshot: {
            atom_id: atom.id,
            atom_revision: atom.revision,
            from_parent: atom.parent_id,
            from_path: atom.path.join("/"),
            to_parent: to.id,
            to_revision: to.revision,
            to_path: to.path.join("/"),
            descendants: summary?.count ?? 0,
            descendants_more: summary?.more ?? false,
            newest_change: summary?.newestChange ?? 0,
          },
          meta: ctx.meta,
        },
        ctx.now,
      );
    }
  }

  const fromParent = atom.parent_id;
  const moved = await kernel.move(id, parent_id, askedBy(asker));
  // GR2 (d3b): moving an atom changes local folder resolution for its folded name.
  if (moved.parent_id !== fromParent) {
    await enqueueWakesForAtomNames(kernel, moved);
  }
  await recordAgentWrite(
    kernel,
    asker,
    {
      kind: "moved",
      atomId: moved.id,
      revision: moved.revision,
      name: moved.name,
      type: moved.type,
      parentId: moved.parent_id,
      fromParent,
      atomPath: moved.path,
      parentPath: to?.path ?? null,
    },
    trail,
  );
  return moved;
}

export interface RemoveOptions {
  binMode?: "auto" | "required";
  binLimits?: BinLimits;
}

async function remove(
  kernel: KernelWriter,
  asker: Asker,
  id: Id,
  held?: HoldContext,
  trail?: TrailContext,
  options?: RemoveOptions,
): Promise<{ response: Response; removedUser: Id | null; removedId: Id | null; removedType: string | null }> {
  const res = await removeAtom(kernel, asker, id, held, trail, options);
  if (isHeldNotice(res)) return { response: answer(res, 202), removedUser: null, removedId: null, removedType: null };
  return {
    response: answer({ removed: res.removed, bin: res.bin }),
    removedUser: res.removedUser ?? null,
    removedId: res.removed,
    removedType: res.removedType,
  };
}

/** W2, W3, W23, P22, T10, C3, AG7–AG9, AG13, #297: shared domain helper for REST `DELETE /api/v1/atoms/:id` and MCP `atom_delete` (MC5). */
export async function removeAtom(
  kernel: KernelWriter,
  asker: Asker,
  id: Id,
  held?: HoldContext,
  trail?: TrailContext,
  options?: RemoveOptions,
): Promise<{ removed: Id; bin: Id | null; removedUser?: Id; removedType: string } | HeldCallNotice> {
  const atom = await reach(kernel, asker, await kernel.get(id));
  // AG3: an agent is refused what MCP refuses (MC8), on this door too.
  if (asker.agent !== undefined) await refuseRemove(kernel, atom);
  // A34: removing a user ends its sessions and tokens, and removing the settings of sign-in changes them.
  if (atom.type === USER || atom.urn === SIGN_IN_SETTINGS) bySession(asker);
  await kept(kernel, asker, atom);
  await keptMember(kernel, atom);
  await keptOwnGrant(kernel, asker, atom);
  keptType(atom, { removed: true });
  // G22: what was published is not removed. G9: a scope keeps its grant list, and its maker's grant in it.
  await keptInRegistry(kernel, atom);
  // OW9: recovery marks under `recoveries` are never removed by atom requests.
  await keptRecovery(kernel, atom);
  const list = await listOf(kernel, atom);
  await keptGrant(kernel, asker, atom, list, true);
  await fixedGrant(kernel, atom);

  let listedPrecheck: ListedPrecheck | undefined;
  if (list !== null) {
    // W16: a grant list, or a grant, goes with who may share the atom of the list.
    const governed = await kernel.get(list.name);
    if (governed !== null) await mayDo(kernel, asker, "atom.share", await need(kernel, asker, governed));
    else await mayDo(kernel, asker, "atom.delete", atom);
  } else {
    await mayDo(kernel, asker, "atom.delete", atom);
    // P22 & #297: one batched pass over every grant-listed atom in the subtree asking `atom.delete` and `atom.get` together.
    const below = await kernel.listedBelow(atom.id, REMOVE_AT_MOST);
    if (below.length >= REMOVE_AT_MOST) throw new AtomError("atom.too_many");
    const places = below.length > 0 ? await kernel.places(below) : new Map();
    const perms = below.length > 0 ? await kernel.canMany(asker.user, ["atom.delete", "atom.get"], below) : new Map();
    const scopeSeen = new Map<Id, boolean>();
    if (asker.scope !== undefined && asker.scope.atoms !== null) {
      // `atom` itself just passed `mayDo(..., "atom.delete", atom)` so seeding `scopeSeen` avoids re-walking above `atom`.
      scopeSeen.set(atom.id, true);
    }
    for (const listed of below) {
      if (listed === atom.id) continue;
      const target = places.get(listed);
      const held = perms.get(listed)?.has("atom.delete") === true;
      const ok =
        held &&
        (asker.scope === undefined ||
          (await within(
            kernel,
            asker.scope,
            "atom.delete",
            target === undefined ? null : { id: target.id, parent_id: target.parent_id, system: target.system === 1 },
            scopeSeen,
          )));
      if (!ok) {
        const asked = target !== undefined && target.system === 1 ? "system.delete" : "atom.delete";
        throw new AtomError("permission.denied", asked);
      }
    }
    listedPrecheck = { listed: below, places, perms, scopeSeen };
  }

  // T10: a type in use is not removed.
  await typesOnRemove(kernel, atom);
  // A50: a removed user's grant in the list of its directory goes with it; the directory stays.
  if (atom.type === USER) {
    await withoutDirectoryGrant(kernel, atom);
    // A4: its ways to sign in and its sessions go with it.
    await forgetUser(kernel, atom.id);
  }
  // AG3, MC8: and nothing is removed with what an agent may never remove below it, asked after the permissions.
  if (asker.agent !== undefined) await assertNoProtectedDescendants(kernel, atom);
  // #297: for an agent, Bin is ALWAYS required; pre-check eligibility, size, and inner-list readability before holding.
  const binMode: "auto" | "required" = asker.agent !== undefined ? "required" : (options?.binMode ?? "auto");
  if (asker.agent !== undefined && asker.agent.allowed_by === undefined) {
    if (!(await isEligibleForBinOrCopy(kernel, atom))) throw new AtomError("bin.not_allowed");
    const stats = await kernel.subtreeBinStats(atom.id, BIN_MAX_ATOMS, BIN_MAX_BYTES);
    if (stats === null) throw new AtomError("atom.not_found");
    if (stats.exceeded) throw new AtomError("bin.too_large");
    if (
      stats.hasSystem ||
      stats.hasUserDir ||
      (await hasDisallowedBulkType(kernel, stats.types)) ||
      stats.urns.some(u => isReservedUrn(u))
    ) {
      throw new AtomError("bin.not_allowed");
    }
    const listedCheck = await checkListedReadableForBin(kernel, asker, atom.id, listedPrecheck);
    if (!listedCheck.ok) throw new AtomError("bin.not_allowed");
  }
  // AG7, AG8, AG9: what an agent's hold rules match (the whole subtree it takes) is kept in this transaction and answered `202` waiting.
  if (asker.agent !== undefined && asker.agent.allowed_by === undefined) {
    if ((await matchesHold(kernel, asker, { action: "delete", atom })) !== null) {
      const ctx = held ?? { door: "api", meta: parseHeldMeta(undefined, undefined, Date.now()), now: Date.now() };
      const summary = await kernel.subtreeSummary(atom.id, HELD_SUBTREE_COUNT_CAP);
      if (summary === null) throw new AtomError("atom.not_found");
      return await keepHeldCall(
        kernel,
        asker,
        {
          door: ctx.door,
          action: "delete",
          args: { id },
          snapshot: {
            atom_id: atom.id,
            revision: atom.revision,
            path: atom.path.join("/"),
            count: summary.count,
            more: summary.more,
            newest_change: summary.newestChange,
          },
          meta: ctx.meta,
        },
        ctx.now,
      );
    }
  }
  const nowMs = trail?.now ?? held?.now ?? Date.now();
  const binned = await tryMoveAtomToBin(kernel, asker, atom, binMode, nowMs, options?.binLimits, listedPrecheck);
  const removedCount = binned !== null ? binned.removed : await kernel.remove(id, askedBy(asker));
  const binId = binned !== null ? binned.bin : null;
  await recordAgentWrite(
    kernel,
    asker,
    {
      kind: "removed",
      atomId: atom.id,
      revision: atom.revision,
      name: atom.name,
      type: atom.type,
      parentId: atom.parent_id,
      atoms: removedCount,
      atomPath: atom.path,
    },
    trail,
  );
  return atom.type === USER
    ? { removed: id, bin: binId, removedUser: atom.id, removedType: atom.type }
    : { removed: id, bin: binId, removedType: atom.type };
}

// ---- What the requests share ----

/** W3, W14: an atom the user may read, or atom.not_found. */
export async function need(kernel: KernelReader, asker: Asker, atom: Atom | null): Promise<Atom> {
  const found = await readable(kernel, asker, atom);
  if (found === null) throw new AtomError("atom.not_found");
  return found;
}

/**
 * W3, W16: the atom a request names. A grant list, or a grant, is reached through the atom
 * of its list, which the user has to be able to read; anything else has to be readable itself.
 */
async function reach(kernel: KernelReader, asker: Asker, atom: Atom | null): Promise<Atom> {
  const list = atom === null ? null : await listOf(kernel, atom);
  if (atom === null || list === null) return await need(kernel, asker, atom);
  // A list for what is out of reach is out of reach through it (W14).
  await need(kernel, asker, await kernel.get(list.name));
  return atom;
}

/** The parent of a new atom or the place of a move: null for the roots, else an atom the user may read. */
async function place(kernel: KernelReader, asker: Asker, parent_id: Id | null): Promise<Atom | null> {
  return parent_id === null ? null : await need(kernel, asker, await kernel.get(parent_id));
}

/** A34: what changes how someone signs in, or ends sessions or tokens, is not asked with a token. */
function bySession(asker: Asker): void {
  if (asker.scope !== undefined) throw new AtomError("session.unknown");
}

/** W4: the permission, as the kernel asks it (P18: `atom.*` on a system atom is `system.*`), or permission.denied with it. */
export async function mayDo(kernel: KernelReader, asker: Asker, permission: string, atom: Atom): Promise<void> {
  if (await may(kernel, asker, permission, atom.id)) return;
  const asked = atom.system && permission.startsWith("atom.") ? `system.${permission.slice(5)}` : permission;
  throw new AtomError("permission.denied", asked);
}

/** W18: a urn without a slash, or one of the urns of the seed, is Atom's. Asked before whether it is taken. */
function checkUrn(urn: unknown): void {
  if (urn === null) return;
  if (typeof urn !== "string") throw new AtomError("input.invalid", "urn");
  if (reserved(urn)) throw new AtomError("atom.urn_invalid", urn);
}

function reserved(urn: string): boolean {
  return !urn.includes("/") || ATOMS_URNS.some(prefix => urn.startsWith(prefix));
}

/** W17, OW9: `system/recoveries` and every `atom.recovery` mark below it are written by recovery alone. */
async function keptRecovery(kernel: KernelReader, atom: Atom | null, type?: unknown): Promise<void> {
  if (type === "atom.recovery") throw new AtomError("atom.kept", "recoveries");
  if (atom === null) return;
  if (atom.type === "atom.recovery") throw new AtomError("atom.kept", "recoveries");
  const folder = await kernel.byUrn("recoveries");
  if (folder !== null && (atom.id === folder.id || atom.path.includes(folder.id))) {
    throw new AtomError("atom.kept", "recoveries");
  }
}

/** W17, A49: what the seed and the administrators rest on stays where and what it is; a user's directory, for anyone but the administrators. */
async function kept(kernel: KernelReader, asker: Asker, atom: Atom): Promise<void> {
  if (atom.urn !== null && (KEPT as readonly string[]).includes(atom.urn)) throw new AtomError("atom.kept", atom.urn);
  // W17: nor the grant list of one of them, which is what gives the administrators what is below it.
  // A list the administrators made beside it later is theirs to remove.
  const ofList = (await listOf(kernel, atom)) === atom && atom.urn !== null && reserved(atom.urn) ? await kernel.get(atom.name) : null;
  if (ofList !== null && ofList.urn !== null && (KEPT as readonly string[]).includes(ofList.urn)) throw new AtomError("atom.kept", `the grant list of ${ofList.urn}`);
  const lists = await kernel.byUrn("rbac");
  const isDirectory = atom.type === DIRECTORY && atom.parent_id === (await kernel.byUrn("userdirs"))?.id;
  const listOfDirectory = lists !== null && atom.type === GRANT_LIST && atom.parent_id === lists.id && (await kernel.get(atom.name))?.type === DIRECTORY;
  if ((isDirectory || listOfDirectory) && !(await isAdministrator(kernel, asker))) throw new AtomError("atom.kept", "a user's directory");
}

/**
 * A49: a user's own grant in their directory's grant list is changed, moved or removed by the
 * administrators alone: one the user shared their directory with, or the user, does not shut
 * them out of it.
 */
async function keptOwnGrant(kernel: KernelReader, asker: Asker, atom: Atom): Promise<void> {
  if (await isAdministrator(kernel, asker)) return;
  const list = await listOf(kernel, atom);
  if (list === null || list === atom) return;
  const directory = await kernel.get(list.name);
  if (directory === null || directory.type !== DIRECTORY) return;
  // Put away, every grant in its list is the administrators' alone; in its place, the user's own grant.
  if (!(await inPlace(kernel, directory))) throw new AtomError("atom.kept", "the grant list of a user's directory put away");
  if (atom.type === GRANT_TO_USER && atom.name === directory.name) throw new AtomError("atom.kept", "a user's own grant to their directory");
}

/** A49: no grant is made in the list of a user's directory put away, but by the administrators. */
async function keptPutAwayList(kernel: KernelReader, asker: Asker, into: Atom): Promise<void> {
  if (await isAdministrator(kernel, asker)) return;
  const directory = await kernel.get(into.name);
  if (directory !== null && directory.type === DIRECTORY && !(await inPlace(kernel, directory))) throw new AtomError("atom.kept", "the grant list of a user's directory put away");
}

/** A user's directory in its place: directly under `userdirs`, named for a user who is there. */
const inPlace = async (kernel: KernelReader, directory: Atom): Promise<boolean> =>
  directory.parent_id === (await kernel.byUrn("userdirs"))?.id && (await kernel.get(directory.name))?.type === USER;

/**
 * A49: a directory under `userdirs` is named for a user only where its grant list holds that
 * user's grant: a directory put away is put back for its own user, and is never made another's.
 */
async function namedForItsUser(kernel: KernelReader, type: string, parent: Id | null, name: string, id: Id): Promise<void> {
  const directories = await kernel.byUrn("userdirs");
  if (directories === null || parent !== directories.id || type !== DIRECTORY) return;
  if ((await kernel.get(name))?.type !== USER) return;
  const lists = await kernel.byUrn("rbac");
  const list = lists === null ? null : await kernel.child(lists.id, id);
  const grant = list === null ? null : await kernel.child(list.id, name);
  // The user's own grant, as A48 makes it: they own it.
  if (grant === null || grant.type !== GRANT_TO_USER || grant.doc.role_id !== (await kernel.byUrn("role/owner"))?.id) throw new AtomError("atom.kept", "a user's directory is named for its own user");
}

/** A3: every user but the guest is in `authenticated`, and a request does not change that. */
async function keptMember(kernel: KernelReader, atom: Atom): Promise<void> {
  const members = await kernel.byUrn("group/authenticated/members");
  if (members !== null && atom.parent_id === members.id) throw new AtomError("atom.kept", "a member of authenticated");
}

async function keepsMembers(kernel: KernelReader, parent: Atom | null, doc: JsonObject): Promise<void> {
  const members = await kernel.byUrn("group/authenticated/members");
  if (parent !== null && members !== null && parent.id === members.id && doc.name === (await kernel.byUrn("user/guest"))?.id) {
    throw new AtomError("atom.kept", "the guest is not in authenticated");
  }
}

/** W21: the grant to the administrators in a grant list keeps its name, its type and its role, and goes only with its list. */
async function fixedGrant(kernel: KernelReader, atom: Atom): Promise<void> {
  const administrators = await administratorsGroup(kernel);
  const lists = await kernel.byUrn("rbac");
  if (administrators === null || lists === null) return;
  if (atom.type !== GRANT_TO_GROUP || atom.name !== administrators) return;
  const list = atom.parent_id === null ? null : await kernel.get(atom.parent_id);
  if (list !== null && list.type === GRANT_LIST && list.parent_id === lists.id) throw new AtomError("grant.fixed", "the grant to the administrators");
}

/** The grant list an atom is, or is in, under `rbac`; else null. */
export async function listOf(kernel: KernelReader, atom: Atom): Promise<Atom | null> {
  const lists = await kernel.byUrn("rbac");
  if (lists === null) return null;
  if (atom.type === GRANT_LIST && atom.parent_id === lists.id) return atom;
  if (atom.parent_id === null) return null;
  const parent = await kernel.get(atom.parent_id);
  return parent !== null && parent.type === GRANT_LIST && parent.parent_id === lists.id ? parent : null;
}

/**
 * W16: the permissions a role gives, by their names, for a grant that names it: who makes
 * or changes the grant has to hold each of them on the atom of the list. A role that is
 * not there gives nothing (P12), so asks nothing.
 */
async function rolesOf(kernel: KernelReader, role_id: unknown): Promise<string[]> {
  if (typeof role_id !== "string") return [];
  const role = await kernel.get(role_id);
  if (role === null || role.type !== "atom.role") return [];
  const names: string[] = [];
  let after: string | undefined;
  do {
    const page = await kernel.children(role.id, { limit: 1000, after });
    for (const held of page.atoms) {
      const permission = held.type === "atom.role.permission" ? await kernel.get(held.name) : null;
      if (permission !== null) names.push(permission.name);
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
  return names;
}


/** W21: a grant list that a request makes holds a grant to the administrators, as owners, from the start. */
export async function administratorsIn(kernel: KernelWriter, list: Atom, asker: Asker): Promise<void> {
  const administrators = (await administratorsGroup(kernel))!;
  const owner = (await kernel.byUrn("role/owner"))!;
  if ((await kernel.child(list.id, administrators)) !== null) return;
  await kernel.create({ parent_id: list.id, doc: { name: administrators, type: GRANT_TO_GROUP, role_id: owner.id } }, askedBy(asker));
}

/**
 * A3, A48: a user made by a request is in `authenticated`, and has a directory of its own
 * under `userdirs`, with a grant list in which it and the administrators are owners.
 */
export async function welcome(kernel: KernelWriter, user: Atom, asker: Asker): Promise<void> {
  const members = (await kernel.byUrn("group/authenticated/members"))!;
  await kernel.create({ parent_id: members.id, doc: { name: user.id, type: MEMBER } }, askedBy(asker));
  const directories = (await kernel.byUrn("userdirs"))!;
  const directory = await kernel.create({ parent_id: directories.id, doc: { name: user.id, type: DIRECTORY } }, askedBy(asker));
  const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: directory.id, type: GRANT_LIST } }, askedBy(asker));
  await kernel.create({ parent_id: list.id, doc: { name: user.id, type: GRANT_TO_USER, role_id: (await kernel.byUrn("role/owner"))!.id } }, askedBy(asker));
  await administratorsIn(kernel, list, asker);
}

/** A50: the grant of a removed user in the list of its directory. */
async function withoutDirectoryGrant(kernel: KernelWriter, user: Atom): Promise<void> {
  const directories = await kernel.byUrn("userdirs");
  const lists = await kernel.byUrn("rbac");
  if (directories === null || lists === null) return;
  const directory = await kernel.child(directories.id, user.id);
  const list = directory === null ? null : await kernel.child(lists.id, directory.id);
  const grant = list === null ? null : await kernel.child(list.id, user.id);
  if (grant !== null) await kernel.remove(grant.id);
}

/** W8: `If-Match: "<revision>"` is the update that expects that revision. */
function expected(req: Request): number | undefined {
  const header = req.headers.get("if-match");
  if (header === null) return undefined;
  const match = /^"(\d{1,15})"$/.exec(header.trim());
  if (match === null) throw new AtomError("input.invalid", "If-Match");
  return Number(match[1]);
}

/** Raised when a client disconnects while streaming a request body (not a server failure). */
export class ClientDisconnected extends Error {
  constructor(cause?: unknown) {
    super("client disconnected while reading request body", cause !== undefined ? { cause } : undefined);
    this.name = "ClientDisconnected";
  }
}

/** Reads the next chunk from a request body stream, mapping disconnect errors to `ClientDisconnected`. */
export async function readBodyStep<T>(reader: { read(): Promise<T> }): Promise<T> {
  try {
    return await reader.read();
  } catch (err) {
    throw new ClientDisconnected(err);
  }
}

/**
 * W9: a body is JSON (`Content-Type: application/json`), an object, and at most `limit`
 * bytes, whether or not it said its length: it is cut off when it is longer.
 */
export async function bodyOf(req: Request, limit: number, tooLarge: "atom.too_large" | "request.too_large"): Promise<JsonObject> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) throw new AtomError("input.invalid", "Content-Type: application/json");
  const said = req.headers.get("content-length");
  if (said !== null && Number(said) > limit) throw new AtomError(tooLarge);
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (req.body !== null) {
    const reader = req.body.getReader();
    for (;;) {
      const step = await readBodyStep(reader);
      if (step.done) break;
      length += step.value.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => undefined);
        throw new AtomError(tooLarge);
      }
      chunks.push(step.value);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new AtomError("input.invalid", "the body is not JSON");
  }
  return objectOf(parsed, "the body");
}

/** T8: a config as the types read it: an object, or nothing (the kernel refuses what is neither, R13). */
function configOf(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function objectOf(value: unknown, what: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AtomError("input.invalid", `${what}: an object`);
  return value as JsonObject;
}
