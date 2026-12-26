// SH10, SH13, FL14, #297: opening an atom in an app (`POST /api/v1/apps/<id>/open`), minting a
// spare built-in frame (`POST /api/v1/apps/<id>/spare`), keeping a pending consent once seen
// (`POST /api/v1/apps/keep`), and ending a left frame's token 10 s later (`POST /api/v1/apps/leave`,
// zero idle timers — DI14).

import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { may, within, writingAs, type Asker, type Scope } from "../asker";
import { readable, type AskerOf } from "../atoms";
import { bodyOf, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import { consented, needsConsent } from "./consent";
import { manifestFor, type BuiltinAppSpec } from "./builtin";
import { appById, isShippedBuiltin, type App } from "./marks";
import { appsFor } from "./list";
import type { OpenedTracker } from "./opened";
import { ASKS } from "./said";
import { keepFrameConsent, leaveFrame, openFor, parseFrameUrl, spareFor, type PendingConsent } from "./tokens";

const READING = ["atom.get", "atom.list"];

export interface Opening {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
  now?: () => number;
  opened?: OpenedTracker;
}

type OpenMode = "read" | "edit";

/** The body: an atom's id, optional mode (`"read" | "edit"`), optional paired `(consent, grants)`, and optional spare frame address. */
function saidBy(body: JsonObject): { atom: string; mode: OpenMode | undefined; consent: string | null; grants: string[] | null; spare: string | null } {
  const keys = Object.keys(body);
  if (
    !keys.every(key => key === "atom" || key === "mode" || key === "consent" || key === "grants" || key === "spare") ||
    typeof body.atom !== "string" ||
    (body.mode !== undefined && body.mode !== "read" && body.mode !== "edit") ||
    (body.consent !== undefined && typeof body.consent !== "string") ||
    (body.spare !== undefined && typeof body.spare !== "string")
  ) {
    throw new AtomError("input.invalid", "{ atom, mode?, consent?, grants?, spare? }");
  }
  if ((body.consent === undefined) !== (body.grants === undefined)) {
    throw new AtomError("input.invalid", "consent and grants must be sent together");
  }
  let grants: string[] | null = null;
  if (body.grants !== undefined) {
    if (
      !Array.isArray(body.grants) ||
      body.grants.length > ASKS.length ||
      !body.grants.every(g => typeof g === "string" && (ASKS as readonly string[]).includes(g)) ||
      new Set(body.grants).size !== body.grants.length
    ) {
      throw new AtomError("input.invalid", "grants must be unique known app permissions");
    }
    grants = body.grants as string[];
  }
  return {
    atom: body.atom,
    mode: body.mode as OpenMode | undefined,
    consent: (body.consent as string | undefined) ?? null,
    grants,
    spare: (body.spare as string | undefined) ?? null,
  };
}

/** SH10: the app, and the atom the one who asks may get, of a type it opens or one it extends; else not there alike. */
async function found(kernel: KernelReader, asker: Asker, id: string, atomId: string, manifest: readonly BuiltinAppSpec[]): Promise<{ app: App; atom: Atom }> {
  const app = await appById(kernel, id, manifest);
  const atom = await readable(kernel, asker, await kernel.get(atomId));
  if (app === null || atom === null || !(await may(kernel, asker, "atom.get", app.entry.id)) || (await appsFor(kernel, [app], atom)).length === 0) {
    throw new AtomError("atom.not_found");
  }
  return { app, atom };
}

/**
 * SH10, P18 (#297): computes whether the token this opening would mint can edit/mutate `atom`.
 * - Verified built-in: requires `atom.edit` (and `atom.get` when `exact`), checked via `within` (`P18`) and live `may`.
 * - Outside app: true when the app holds any grant beyond reading (`atom.create`, `atom.edit`, `atom.delete`)
 *   that both `within` (`P18`, so `system: true` stays false) and the user's live permissions allow on `atom`.
 */
async function canTokenEdit(tx: KernelReader, asker: Asker, app: App, atom: Atom, exact: boolean, builtin: boolean): Promise<boolean> {
  if (builtin) {
    if (!app.let.grants.includes("atom.edit")) return false;
    if (exact && !app.let.grants.includes("atom.get")) return false;
    const editPerms = (["atom.get", "atom.edit"] as const).filter(g => app.let.grants.includes(g));
    const editScope: Scope = { token: "", permissions: editPerms, atoms: [atom.id], ...(exact ? { exact: true } : {}) };
    if (!(await within(tx, editScope, "atom.edit", atom))) return false;
    return await may(tx, asker, "atom.edit", atom.id);
  }
  const writeGrants = app.let.grants.filter(g => !READING.includes(g));
  if (writeGrants.length === 0) return false;
  const editScope: Scope = { token: "", permissions: [...app.let.grants], atoms: [atom.id] };
  for (const grant of writeGrants) {
    if ((await within(tx, editScope, grant, atom)) && (await may(tx, asker, grant, atom.id))) {
      return true;
    }
  }
  return false;
}

/** SH10, P18 (#297): verifies the token's scope can actually read `atom` (blocks `system: true` for app tokens). */
async function assertTokenCanRead(tx: KernelReader, atom: Atom, permissions: readonly string[], exact: boolean): Promise<void> {
  const readScope: Scope = { token: "", permissions, atoms: [atom.id], ...(exact ? { exact: true } : {}) };
  if (!(await within(tx, readScope, "atom.get", atom))) {
    throw new AtomError("permission.denied", atom.system ? "system.get" : "atom.get");
  }
}

/** `POST /api/v1/apps/<id>/open`. */
export function openApp(at: Opening): Handler {
  const { kernel } = at;
  const clock = at.now ?? (() => Date.now());
  return async (req, params) => {
    const asker = await at.askerOf(req);
    // SH10: in a session, with its guard: no token opens an app, an app's least of all.
    if (asker.how !== "session" || asker.session === undefined) throw new AtomError("session.unknown");
    at.guard(req, asker);
    const said = saidBy(await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large"));
    const manifest = manifestFor(kernel);
    const now = clock();
    const opened = await writingAs(kernel, asker, async tx => {
      const { app, atom } = await found(tx, asker, params.id!, said.atom, manifest);
      const builtin = await isShippedBuiltin(tx, app, manifest);
      const parsedSpare = said.spare !== null ? parseFrameUrl(said.spare) : null;
      const spareKey = parsedSpare !== null && parsedSpare.appId === app.mark.id ? parsedSpare.key : null;

      // SH10, P18: compute `can_edit` against the scope the edit token would actually hold.
      const exact = builtin && said.mode !== undefined;
      const canEdit = await canTokenEdit(tx, asker, app, atom, exact, builtin);

      let permissions: string[];
      let pendingConsent: PendingConsent | undefined;
      if (said.consent !== null && !app.let.grants.every(g => said.grants!.includes(g))) {
        throw new AtomError("app.unconsented");
      }
      if (said.mode === undefined) {
        // SH10, SH13: omitted `mode` preserves legacy opening rules (consent included, for built-in apps too).
        permissions = app.let.grants.filter(grant => READING.includes(grant));
        if (await needsConsent(tx, app, atom)) {
          if (!(await consented(tx, asker.user, app, atom))) {
            const place = said.consent;
            const mayPlace = place !== null && (place === atom.id || place === atom.parent_id) && (await readable(tx, asker, await tx.get(place))) !== null;
            if (!mayPlace) throw new AtomError("app.unconsented");
            pendingConsent = { place, grants: [...app.let.grants] };
          }
          permissions = [...app.let.grants];
        }
      } else if (builtin) {
        // SH10, SH13, FL14: verified shipped built-in with `mode` gets a single-atom non-subtree token exempt from consent,
        // strictly intersected with `app.let.grants` so admin `builtin:grants` narrowing is never bypassed.
        if (said.mode === "read") {
          permissions = app.let.grants.includes("atom.get") ? ["atom.get"] : [];
          await assertTokenCanRead(tx, atom, permissions, true);
        } else {
          if (!canEdit) throw new AtomError("permission.denied", atom.system ? "system.edit" : "atom.edit");
          permissions = (["atom.get", "atom.edit"] as const).filter(g => app.let.grants.includes(g));
          await assertTokenCanRead(tx, atom, permissions, true);
        }
      } else {
        // SH10, SH13: an outside app with `mode` always requires a consent on record (even for read-only leaves).
        if (!(await consented(tx, asker.user, app, atom))) {
          const place = said.consent;
          const mayPlace = place !== null && (place === atom.id || place === atom.parent_id) && (await readable(tx, asker, await tx.get(place))) !== null;
          if (!mayPlace) throw new AtomError("app.unconsented");
          pendingConsent = { place, grants: [...app.let.grants] };
        }
        if (said.mode === "read") {
          permissions = app.let.grants.filter(grant => READING.includes(grant));
          await assertTokenCanRead(tx, atom, permissions, false);
        } else {
          if (!canEdit) {
            const firstWrite = app.let.grants.find(g => !READING.includes(g)) ?? "atom.edit";
            throw new AtomError("permission.denied", atom.system ? `system.${firstWrite.slice(5)}` : firstWrite);
          }
          permissions = [...app.let.grants];
          await assertTokenCanRead(tx, atom, permissions, false);
        }
      }

      const made = await openFor(tx, asker.user, asker.session!, app.mark.id, atom.id, permissions, now, manifest, {
        exact,
        mode: said.mode,
        spareKey,
        pendingConsent,
      });
      const existingDraft = await tx.getDraft(asker.user, atom.id, `${app.scope.name}/${app.entry.name}`);
      return {
        ...made,
        app: app.mark.id,
        atomId: atom.id,
        canEdit,
        builtin,
        draft: existingDraft === null ? null : { at: new Date(existingDraft.at).toISOString() },
      };
    });
    // SH22: record real session opening AFTER permission checks succeed (never for tokens, agents, MCP, or spare).
    // Edit openings commit immediately; read openings dwell 3 s and coalesce writes to at most once a minute.
    at.opened?.record(asker.user, opened.atomId, said.mode);
    return answer({
      frame: `/api/v1/apps/${opened.app}/frames/${opened.key}/`,
      token: opened.token,
      ends: new Date(opened.ends).toISOString(),
      can_edit: opened.canEdit,
      builtin: opened.builtin,
      draft: opened.draft,
    });
  };
}

/** #297 (SH9): `POST /api/v1/apps/<id>/spare` — mints an unused spare frame for a verified shipped built-in app (no token). */
export function spareApp(at: Opening): Handler {
  const { kernel } = at;
  const clock = at.now ?? (() => Date.now());
  return async (req, params) => {
    const asker = await at.askerOf(req);
    if (asker.how !== "session" || asker.session === undefined) throw new AtomError("session.unknown");
    at.guard(req, asker);
    const manifest = manifestFor(kernel);
    const now = clock();
    const made = await writingAs(kernel, asker, async tx => {
      const app = await appById(tx, params.id!, manifest);
      if (app === null || !(await isShippedBuiltin(tx, app, manifest)) || !(await may(tx, asker, "atom.get", app.entry.id))) {
        throw new AtomError("atom.not_found");
      }
      const spare = await spareFor(tx, asker.user, asker.session!, app.mark.id, now, manifest);
      return { ...spare, app: app.mark.id };
    });
    return answer({ frame: `/api/v1/apps/${made.app}/frames/${made.key}/`, ends: new Date(made.ends).toISOString() });
  };
}

/** SH13: `POST /api/v1/apps/keep` — commits a frame token's pending consent atomically once the person sees the app. */
export function keepApp(at: Opening): Handler {
  const { kernel } = at;
  const clock = at.now ?? (() => Date.now());
  return async req => {
    const asker = await at.askerOf(req);
    if (asker.how !== "session" || asker.session === undefined) throw new AtomError("session.unknown");
    at.guard(req, asker);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== "frame" || typeof body.frame !== "string") {
      throw new AtomError("input.invalid", "{ frame }");
    }
    const parsed = parseFrameUrl(body.frame);
    if (parsed === null) throw new AtomError("input.invalid", "{ frame }");
    const manifest = manifestFor(kernel);
    const now = clock();
    await writingAs(kernel, asker, async tx => {
      await keepFrameConsent(tx, asker, asker.session!, parsed.appId, parsed.key, now, manifest);
    });
    return answer({ ok: true });
  };
}

/** #297 (SH10, DI14): `POST /api/v1/apps/leave` — clamps a left frame's token to end in 10 s (or removes an unused spare). */
export function leaveApp(at: Opening): Handler {
  const { kernel } = at;
  const clock = at.now ?? (() => Date.now());
  return async req => {
    const asker = await at.askerOf(req);
    if (asker.how !== "session" || asker.session === undefined) throw new AtomError("session.unknown");
    at.guard(req, asker);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== "frame" || typeof body.frame !== "string") {
      throw new AtomError("input.invalid", "{ frame }");
    }
    const parsed = parseFrameUrl(body.frame);
    if (parsed === null) throw new AtomError("input.invalid", "{ frame }");
    const now = clock();
    await writingAs(kernel, asker, async tx => {
      await leaveFrame(tx, asker.user, asker.session!, parsed.key, now);
    });
    return answer({ ok: true });
  };
}
