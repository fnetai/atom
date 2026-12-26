// AC5, CL10, PT7: `GET /api/v1/activity/processes` (enriched live trees + local recent ended
// processes) and session-only `POST /api/v1/activity/processes/:id/end` (whole-tree administrator
// End with `409 process.over` and `DI5` audit logging).

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { PROCESS_UUID_RE, type ProcessFirstAsker } from "../../process/records";
import type { AskerOf } from "../atoms";
import { readBodyStep, type Guard } from "../changes";
import type { Flows, PoolProcessSnapshot, PoolProcessSource } from "../flows/pool";
import { runOf } from "../runs/places";
import { runIn } from "../runs/said";
import { answer, type Handler, type Log } from "../serve";
import { sessionStandsByDigest } from "../store/sessions";
import { isTrigger } from "../triggers/places";
import { canSeeProcesses, createBudgetedAccess, isActiveAdministrator } from "./access";
import { isValidReplicaId, parseProcessStatePayload } from "./process-state";

const END_BODY_LIMIT = 1024;
const ACCESS_LOOKUP_BUDGET = 1_000;
const iso = (ms: number): string => new Date(ms).toISOString();

export interface ProcessesActivityDeps {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
  flows: Flows;
  plainHttp?: (req: Request) => boolean;
  processReplicaId?: () => string | null;
  log?: Log;
  now?: () => number;
}

/** PT7, AC3, W9: reads a 0-byte body (with or without Content-Type) or a `{}` JSON body within 1 KiB. */
async function readEndBody(req: Request): Promise<void> {
  const said = req.headers.get("content-length");
  if (said !== null && Number(said) > END_BODY_LIMIT) throw new AtomError("request.too_large");
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (req.body !== null) {
    const reader = req.body.getReader();
    for (;;) {
      const step = await readBodyStep(reader);
      if (step.done) break;
      length += step.value.byteLength;
      if (length > END_BODY_LIMIT) {
        await reader.cancel().catch(() => undefined);
        throw new AtomError("request.too_large");
      }
      chunks.push(step.value);
    }
  }
  if (length === 0) return;
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new AtomError("input.invalid", "Content-Type: application/json");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new AtomError("input.invalid", "the body is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length !== 0) {
    throw new AtomError("input.invalid", "end takes an empty body or {}");
  }
}

/** AC5, CL10, PT7: `GET /api/v1/activity/processes`. */
export function listActivityProcesses(at: ProcessesActivityDeps): Handler {
  const clock = at.now ?? (() => Date.now());
  return async req => {
    const asker = await at.askerOf(req);
    if (asker.how === "guest") throw new AtomError("permission.denied", "system.get");
    if (asker.how === "token") {
      if (asker.scope === undefined || asker.scope.atoms !== null || !asker.scope.permissions.includes("system.get")) {
        throw new AtomError("permission.denied", "system.get");
      }
    }

    const body = await at.kernel.reading(async tx => {
      const admin = await isActiveAdministrator(tx, asker);
      if (!canSeeProcesses(asker, admin)) throw new AtomError("permission.denied", "system.get");

      const isAdminSession = asker.how === "session";
      const tokenHasAtomGet = asker.how !== "token" || Boolean(asker.scope?.permissions.includes("atom.get"));
      const tokenHasAtomList = asker.how !== "token" || Boolean(asker.scope?.permissions.includes("atom.list"));

      const access = await createBudgetedAccess(tx, asker, ACCESS_LOOKUP_BUDGET);
      const triggersRoot = await tx.placeByUrn("triggers");
      const userCache = new Map<Id, { id: Id; name: string | null }>();
      const triggerTypeCache = new Map<string, boolean>();
      const firstCache = new Map<string, JsonObject>();

      const resolveUser = async (userId: Id): Promise<{ id: Id; name: string | null }> => {
        const cached = userCache.get(userId);
        if (cached !== undefined) return cached;
        const place = await access.getPlace(userId);
        const resolved = {
          id: userId,
          name: place !== null && place.type === "atom.user" ? place.name : null,
        };
        userCache.set(userId, resolved);
        return resolved;
      };

      const isTriggerCached = async (type: string): Promise<boolean> => {
        const cached = triggerTypeCache.get(type);
        if (cached !== undefined) return cached;
        const ok = await isTrigger(tx, type);
        triggerTypeCache.set(type, ok);
        return ok;
      };

      // PT7, W3, W14, P18: strictly verify non-secret place, expected kind, and token scope so a
      // `system.get`-only token lacking `atom.get` never learns atom, trigger, or run source names.
      const resolveFirst = async (first: ProcessFirstAsker): Promise<JsonObject> => {
        const key = `${first.kind}\0${first.id}`;
        const cached = firstCache.get(key);
        if (cached !== undefined) return cached;

        let out: JsonObject = { kind: first.kind, id: first.id, openable: false };
        if (tokenHasAtomGet && first.id !== "unknown") {
          if (first.kind === "address") {
            const place = await access.getPlace(first.id);
            if (place !== null && !(await access.isSecretPlace(place))) {
              const readable = (await access.canPlace(place, "atom.get", true)) === true;
              if (readable) {
                const openable = (await access.isOpenable(place, true)) === true;
                out = { kind: "address", id: first.id, name: place.name, openable };
              }
            }
          } else if (first.kind === "trigger") {
            const place = await access.getPlace(first.id);
            if (
              triggersRoot !== null &&
              place !== null &&
              !(await access.isSecretPlace(place)) &&
              place.parent_id === triggersRoot.id &&
              (await isTriggerCached(place.type))
            ) {
              const readable = (await access.canPlace(place, "atom.get", true)) === true;
              if (readable) {
                const openable =
                  tokenHasAtomList &&
                  (await access.canPlace(triggersRoot, "atom.get", true)) === true &&
                  (await access.canPlace(triggersRoot, "atom.list", true)) === true;
                out = { kind: "trigger", id: first.id, name: place.name, openable };
              }
            }
          } else if (first.kind === "run") {
            if (tokenHasAtomList) {
              const found = await runOf(tx, first.id);
              if (found !== null) {
                const run = runIn(found.run);
                const triggerRootOk =
                  run.how !== "trigger" ||
                  (triggersRoot !== null &&
                    (await access.canPlace(triggersRoot, "atom.get", true)) === true &&
                    (await access.canPlace(triggersRoot, "atom.list", true)) === true);
                if (triggerRootOk) {
                  const srcPlace = await access.getPlace(run.source);
                  if (srcPlace !== null && !(await access.isSecretPlace(srcPlace))) {
                    const readable = (await access.canPlace(srcPlace, "atom.get", true)) === true;
                    if (readable) {
                      out = { kind: "run", id: first.id, name: srcPlace.name, openable: true };
                    }
                  }
                }
              }
            }
          }
        }
        firstCache.set(key, out);
        return out;
      };

      const mapSources = async (sources: readonly PoolProcessSource[]): Promise<JsonObject[]> => {
        const out: JsonObject[] = [];
        for (const s of sources) {
          const ref = await access.entryRef(s.entry);
          if (ref !== null) {
            out.push({
              entry: ref,
              version: s.version,
              ...(s.allowedBy !== undefined ? { allowed_by: await resolveUser(s.allowedBy) } : {}),
            });
          }
        }
        return out;
      };

      const snap = at.flows.snapshot();
      const localLimits = {
        processes: snap.limits.processes,
        runs_per_process: snap.limits.runsPerProcess,
        change_runs_per_process: snap.limits.changeRunsPerProcess,
        idle_seconds: snap.limits.idleSeconds,
        run_seconds: snap.limits.runSeconds,
      };

      if (at.kernel.processState !== null) {
        // CL10, PT7: aggregate all non-expired replica snapshots from PostgreSQL `process_state`.
        // `ended` is intentionally empty on `scope: "cluster"`; live/paused rows are shown as today.
        const localById = new Map<string, PoolProcessSnapshot>();
        for (const p of snap.processes) localById.set(p.id, p);
        const localReplicaId = at.processReplicaId?.() ?? null;

        const rows = await at.kernel.processState.listActive(clock());
        const processes: JsonObject[] = [];
        const held: JsonObject[] = [];
        const replicas: JsonObject[] = [];
        for (const row of rows) {
          if (!isValidReplicaId(row.replicaId)) continue;
          const parsed = parseProcessStatePayload(row.payload);
          if (parsed === null) continue;
          const isLocalOwned = localReplicaId !== null && row.replicaId === localReplicaId;
          replicas.push({
            replica: row.replicaId,
            limits: {
              processes: parsed.limits.processes,
              runs_per_process: parsed.limits.runsPerProcess,
              change_runs_per_process: parsed.limits.changeRunsPerProcess,
              idle_seconds: parsed.limits.idleSeconds,
              run_seconds: parsed.limits.runSeconds,
            },
          });
          for (const p of parsed.processes) {
            const localMatch = isLocalOwned ? localById.get(p.id) : undefined;
            const live = localMatch ?? p;
            const output =
              localMatch !== undefined
                ? (localMatch.output ?? "empty")
                : isLocalOwned && at.flows.runnerReplicaId === undefined
                  ? "empty"
                  : "remote";
            const canEnd = isAdminSession && localMatch !== undefined && localMatch.state !== "ending";
            const canReadOutput = isAdminSession && output === "available";
            processes.push({
              id: live.id,
              replica: row.replicaId,
              kind: live.kind,
              state: live.state,
              sources: await mapSources(live.sources),
              file: live.file,
              first: await resolveFirst(live.first),
              running: live.running,
              waiting: live.waiting,
              by_change: live.byChange,
              started: iso(live.started),
              asked: iso(live.asked),
              ...(live.idleEnds !== undefined ? { idle_ends: iso(live.idleEnds) } : {}),
              descendants: { count: live.descendants.count, names: [...live.descendants.names] },
              memory_bytes: live.memoryBytes,
              output,
              can_end: canEnd,
              can_read_output: canReadOutput,
            });
          }
          for (const h of parsed.held) {
            held.push({
              replica: row.replicaId,
              sources: await mapSources(h.sources),
              file: h.file,
              until: iso(h.until),
            });
          }
        }
        return {
          scope: "cluster",
          limits: localLimits,
          replicas,
          processes,
          held,
          ended: [],
        };
      }

      // Strictly read-only local pool (or connected local runner) snapshot on SQLite.
      const processes: JsonObject[] = [];
      for (const p of snap.processes) {
        const output = p.output ?? "empty";
        processes.push({
          id: p.id,
          kind: p.kind,
          state: p.state,
          sources: await mapSources(p.sources),
          file: p.file,
          first: await resolveFirst(p.first),
          running: p.running,
          waiting: p.waiting,
          by_change: p.byChange,
          started: iso(p.started),
          asked: iso(p.asked),
          ...(p.idleEnds !== undefined ? { idle_ends: iso(p.idleEnds) } : {}),
          descendants: { count: p.descendants.count, names: [...p.descendants.names] },
          memory_bytes: p.memoryBytes,
          output,
          can_end: isAdminSession && p.state !== "ending",
          can_read_output: isAdminSession && output === "available",
        });
      }
      const held: JsonObject[] = [];
      for (const h of snap.held) {
        held.push({
          sources: await mapSources(h.sources),
          file: h.file,
          until: iso(h.until),
        });
      }
      const ended: JsonObject[] = [];
      for (const e of snap.ended ?? []) {
        const output = e.output ?? "empty";
        ended.push({
          id: e.id,
          kind: e.kind,
          sources: await mapSources(e.sources),
          file: e.file,
          first: await resolveFirst(e.first),
          started: iso(e.started),
          ended: iso(e.ended),
          why: e.why,
          ...(e.why === "self" && e.exitCode !== undefined ? { exit_code: e.exitCode } : {}),
          ...(e.why === "self" && e.signal !== undefined ? { signal: e.signal } : {}),
          ...(e.why === "person" && e.endedBy !== undefined ? { ended_by: await resolveUser(e.endedBy) } : {}),
          descendants: { count: e.descendants.count, names: [...e.descendants.names] },
          stray: e.stray,
          output,
          can_end: false,
          can_read_output: isAdminSession && output === "available",
        });
      }

      return {
        scope: "local",
        limits: localLimits,
        processes,
        held,
        ended,
      };
    });

    return answer(body);
  };
}

/** PT7: `POST /api/v1/activity/processes/:id/end` (session-only administrator End, no A27 proof). */
export function endActivityProcess(at: ProcessesActivityDeps): Handler {
  return async (req, params) => {
    // 1. Origin: null is blocked before auth in serve.ts (`ACTIVITY_PATH`, W13).
    // 2. Refuse non-loopback plain HTTP explicitly before `askerOf(req)` (A43).
    if (at.plainHttp?.(req)) {
      throw new AtomError("sign_in.way_off");
    }
    // 3. Active browser session only (A34): invalid/ended bearer fails `token.unknown`/`token.ended`
    // inside `askerOf`; valid bearer/agent/app token or guest fails `401 session.unknown`.
    const asker = await at.askerOf(req);
    if (asker.how !== "session") {
      throw new AtomError("session.unknown");
    }
    // 4. CSRF guard (`W11`) strictly before touching the store.
    at.guard(req, asker);
    // 5. Active administrator pre-check before reading `:id` or body (zero existence oracle).
    if (!(await at.kernel.reading(tx => isActiveAdministrator(tx, asker)))) {
      throw new AtomError("permission.denied", "system.get");
    }
    // 6. Strict UUID `:id` validation before reading the body, then body size (<= 1 KiB) & shape (empty or `{}`).
    const id = params.id ?? "";
    if (!PROCESS_UUID_RE.test(id)) {
      throw new AtomError("input.invalid", "invalid process id");
    }
    await readEndBody(req);
    // 7. Direct post-body re-verification of wall-clock session standing & active administrator.
    const endedBy = await at.kernel.reading(async tx => {
      if (asker.session === undefined || !(await sessionStandsByDigest(tx, asker.session))) {
        throw new AtomError("session.ended");
      }
      if (!(await isActiveAdministrator(tx, asker))) {
        throw new AtomError("permission.denied", "system.get");
      }
      const place = await tx.place(asker.user);
      return {
        id: asker.user,
        name: place !== null && place.type === "atom.user" ? place.name : null,
      };
    });

    const result = at.flows.endProcess?.(id, asker.user) ?? { kind: "not_found" as const };
    if (result.kind === "already_over") {
      throw new AtomError("process.over");
    }
    if (result.kind === "not_found") {
      throw new AtomError("atom.not_found");
    }

    // DI5: metadata-only daily log line (never in store or C1).
    try {
      at.log?.info(`process ended: id=${result.id} by=${asker.user} reason=person runs=${result.affectedRuns}`);
    } catch {
      // Never prevent returning 200 once termination has started.
    }

    return answer(
      {
        id: result.id,
        state: "ending",
        why: "person",
        ended_by: endedBy,
        affected_runs: result.affectedRuns,
      },
      200,
    );
  };
}
