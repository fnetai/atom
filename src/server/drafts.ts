// #297 (Part 4): per-user unsaved drafts HTTP API (`GET`, `PUT`, `DELETE /api/v1/atoms/:id/draft`,
// and session-only `GET /api/v1/me/drafts`), plus reusable `listUserDraftSummaries` shared with Home.
//
// Security invariants:
// - Drafts belong strictly to `(user_id, atom_id, app)` and are NEVER readable by agents, personal
//   tokens, other users, or administrators inspecting another person's draft.
// - `/api/v1/atoms/:id/draft` accepts ONLY a signed-in user session OR an active app edit token
//   opened with `mode: "edit"` on that exact `:id` (never descendants, for outside apps too;
//   `Origin: null` is accepted strictly for that matching app edit token).
// - `GET` checks live `atom.get` (`W3`/`W14`) and returns `200 { draft: null }` when absent.
// - `PUT` checks live `atom.get` + `atom.edit`, enforces <= 1 MiB UTF-8 text (2.5 MiB JSON body
//   ceiling for JSON escapes), stores `revision` + nullable `base` (`doc.sha256`), runs outside
//   `STORE_WRITE_LOCK` on PostgreSQL, and on `409 draft.full` reports `{ in_bin, unreadable }`.
// - `DELETE` in a session needs NO right on the atom at all (so users can always free slots toward
//   their 50-draft cap) and always returns `200 { ok: true }` (zero existence oracle).

import { AtomError, type Id, type JsonObject } from "../../contract/model";
import { DRAFT_MAX_BYTES, DRAFT_MAX_PER_USER, validateDraftBase } from "../kernel/format14";
import type { Kernel, KernelReader } from "../kernel/kernel";
import { may, type Asker } from "./asker";
import { readable, type AskerOf } from "./atoms";
import { ATOM_BODY_LIMIT, bodyOf, type Guard } from "./changes";
import { manifestFor, type BuiltinAppSpec } from "./apps/builtin";
import { appById } from "./apps/marks";
import { answer, failure, type Routes } from "./serve";
import { isAdministrator } from "./store/users";
import { stillStands } from "./store/standing";

const DEFAULT_SESSION_DRAFT_APP = "@avioos/editor";
const APP_NAME_MAX_BYTES = 128;

export interface DraftSummary {
  atom_id: Id;
  name: string | null;
  app: string;
  at: string;
  size: number;
  in_bin: boolean;
}

export interface DraftRoutesOptions {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
  now?: () => number;
}

/** Canonical `@scope/entry` identifier for an app mark ID (survives built-in version upgrades). */
export async function appCanonicalName(
  tx: KernelReader,
  appId: Id,
  manifest: readonly BuiltinAppSpec[],
): Promise<string | null> {
  const found = await appById(tx, appId, manifest);
  if (found === null) return null;
  return `${found.scope.name}/${found.entry.name}`;
}

function validateAppParam(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.includes("\u0000") ||
    !raw.isWellFormed() ||
    Buffer.byteLength(raw, "utf8") > APP_NAME_MAX_BYTES
  ) {
    throw new AtomError("input.invalid", "app");
  }
  return raw;
}

/**
 * Reusable per-user draft summary loader shared by `GET /api/v1/me/drafts`, `409 draft.full`
 * diagnostics, and Home (Part 6). Never returns draft text and never reveals names of atoms
 * the caller cannot currently read (`W3`/`W14`).
 */
export async function listUserDraftSummaries(
  tx: KernelReader,
  asker: Asker,
  nowMs: number,
  limit = DRAFT_MAX_PER_USER,
): Promise<DraftSummary[]> {
  const rows = await tx.listDraftMetas(asker.user, limit);
  if (rows.length === 0) return [];
  // Evaluate live user-level readability (`W3`/`W14`) and admin Bin visibility (passing recorded `asker` for `AG3`).
  const userReadAsker: Asker = asker.how === "session" ? asker : { user: asker.user, how: "session" };
  const isAdmin = await isAdministrator(tx, asker);
  const ownerBins: (Id | null)[] = isAdmin ? [asker.user, null] : [asker.user];
  const atomIds = [...new Set(rows.map(r => r.atomId))];
  const [inBinIds, liveAtoms] = await Promise.all([
    tx.binAtomIds(ownerBins, atomIds, nowMs),
    tx.getMany(atomIds),
  ]);
  const liveById = new Map(liveAtoms.map(a => [a.id, a]));
  const nameById = new Map<Id, string | null>();
  for (const aid of atomIds) {
    const atom = liveById.get(aid) ?? null;
    const seen = atom === null ? null : await readable(tx, userReadAsker, atom);
    nameById.set(aid, seen !== null ? seen.name : null);
  }
  return rows.map(row => ({
    atom_id: row.atomId,
    name: nameById.get(row.atomId) ?? null,
    app: row.app,
    at: new Date(row.at).toISOString(),
    size: row.size,
    in_bin: inBinIds.has(row.atomId),
  }));
}

type DraftCaller =
  | { kind: "session"; asker: Asker }
  | { kind: "app_edit"; asker: Asker; appId: Id };

function requireDraftCaller(asker: Asker, atomId: Id): DraftCaller {
  if (asker.how === "session") {
    return { kind: "session", asker };
  }
  if (asker.how === "guest" || asker.agent !== undefined || asker.scope?.app === undefined) {
    throw new AtomError("session.unknown");
  }
  const appScope = asker.scope.app;
  if (appScope.mode !== "edit" || appScope.place !== atomId || !asker.scope.permissions.includes("atom.edit")) {
    throw new AtomError("permission.denied", "atom.edit");
  }
  return { kind: "app_edit", asker, appId: appScope.id };
}

function parsePutBody(body: JsonObject): { text: string; revision: number; base: string | null; app: string | undefined } {
  for (const key of Object.keys(body)) {
    if (key !== "text" && key !== "revision" && key !== "base" && key !== "app") {
      throw new AtomError("input.invalid", key);
    }
  }
  const rawText = body.text;
  if (typeof rawText !== "string" || rawText.includes("\u0000") || !rawText.isWellFormed()) {
    throw new AtomError("input.invalid", "text");
  }
  if (Buffer.byteLength(rawText, "utf8") > DRAFT_MAX_BYTES) {
    throw new AtomError("file.too_large", "draft");
  }
  const revision = body.revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    throw new AtomError("input.invalid", "revision");
  }
  const base = body.base === undefined ? null : validateDraftBase(body.base);
  const app = body.app === undefined ? undefined : validateAppParam(body.app);
  return { text: rawText, revision, base, app };
}

/** #297: Drafts HTTP routes (`GET /api/v1/me/drafts` and `GET`/`PUT`/`DELETE /api/v1/atoms/:id/draft`). */
export function draftRoutes(opts: DraftRoutesOptions): Routes {
  const { kernel, askerOf, guard } = opts;
  const clock = opts.now ?? (() => Date.now());

  return {
    "/api/v1/me/drafts": {
      GET: async req => {
        const asker = await askerOf(req);
        if (asker.how !== "session") throw new AtomError("session.unknown");
        const now = clock();
        const drafts = await kernel.reading(tx => listUserDraftSummaries(tx, asker, now));
        return answer({ drafts });
      },
    },
    "/api/v1/atoms/:id/draft": {
      GET: async (req, { id }) => {
        const asker = await askerOf(req);
        const caller = requireDraftCaller(asker, id!);
        const url = new URL(req.url);
        const queryAppRaw = url.searchParams.get("app");
        const queryApp = queryAppRaw !== null ? validateAppParam(queryAppRaw) : undefined;
        const manifest = manifestFor(kernel);
        const found = await kernel.reading(async tx => {
          const atom = await readable(tx, asker, await tx.get(id!));
          if (atom === null) throw new AtomError("atom.not_found");
          let resolvedApp: string | undefined;
          if (caller.kind === "app_edit") {
            const name = await appCanonicalName(tx, caller.appId, manifest);
            if (name === null) throw new AtomError("token.ended");
            if (queryApp !== undefined && queryApp !== name) throw new AtomError("input.invalid", "app");
            resolvedApp = name;
          } else {
            resolvedApp = queryApp;
          }
          return await tx.getDraft(asker.user, atom.id, resolvedApp);
        });
        return answer({
          draft:
            found === null
              ? null
              : {
                  atom_id: found.atomId,
                  app: found.app,
                  revision: found.revision,
                  base: found.base,
                  text: found.text,
                  at: new Date(found.at).toISOString(),
                },
        });
      },
      PUT: async (req, { id }) => {
        const asker = await askerOf(req);
        const caller = requireDraftCaller(asker, id!);
        if (caller.kind === "session") guard(req, asker);
        // Body cap `ATOM_BODY_LIMIT` (2.5 MiB) accommodates JSON escapes for up to 1 MiB UTF-8 text.
        const body = await bodyOf(req, ATOM_BODY_LIMIT, "request.too_large");
        const parsed = parsePutBody(body);
        const manifest = manifestFor(kernel);
        const now = clock();

        const resolvedApp = await kernel.reading(async tx => {
          // A28: the body took its time: who asks still stands.
          await stillStands(tx, asker);
          const atom = await readable(tx, asker, await tx.get(id!));
          if (atom === null) throw new AtomError("atom.not_found");
          if (!(await may(tx, asker, "atom.edit", atom.id))) {
            throw new AtomError("permission.denied", atom.system ? "system.edit" : "atom.edit");
          }
          if (caller.kind === "app_edit") {
            const name = await appCanonicalName(tx, caller.appId, manifest);
            if (name === null) throw new AtomError("token.ended");
            if (parsed.app !== undefined && parsed.app !== name) throw new AtomError("input.invalid", "app");
            return name;
          }
          return parsed.app ?? DEFAULT_SESSION_DRAFT_APP;
        });

        try {
          await kernel.putDraft({
            userId: asker.user,
            atomId: id!,
            app: resolvedApp,
            revision: parsed.revision,
            base: parsed.base,
            text: parsed.text,
            at: now,
          });
        } catch (err) {
          if (err instanceof AtomError && err.code === "draft.full") {
            const counts = await kernel.reading(async tx => {
              const summaries = await listUserDraftSummaries(tx, asker, now);
              let in_bin = 0;
              let unreadable = 0;
              for (const s of summaries) {
                if (s.in_bin) in_bin++;
                else if (s.name === null) unreadable++;
              }
              return { in_bin, unreadable };
            });
            return failure("draft.full", {}, counts);
          }
          throw err;
        }
        return answer({ ok: true, at: new Date(now).toISOString() });
      },
      DELETE: async (req, { id }) => {
        const asker = await askerOf(req);
        const caller = requireDraftCaller(asker, id!);
        const url = new URL(req.url);
        const queryAppRaw = url.searchParams.get("app");
        const queryApp = queryAppRaw !== null ? validateAppParam(queryAppRaw) : undefined;
        if (caller.kind === "session") {
          guard(req, asker);
          // A person can always delete their own draft regardless of current rights on the atom,
          // and always receives 200 (zero existence oracle).
          await kernel.deleteDraft(asker.user, id!, queryApp);
          return answer({ ok: true });
        }
        const manifest = manifestFor(kernel);
        const appName = await kernel.reading(tx => appCanonicalName(tx, caller.appId, manifest));
        if (appName === null) throw new AtomError("token.ended");
        if (queryApp !== undefined && queryApp !== appName) throw new AtomError("input.invalid", "app");
        await kernel.deleteDraft(asker.user, id!, appName);
        return answer({ ok: true });
      },
    },
  };
}
