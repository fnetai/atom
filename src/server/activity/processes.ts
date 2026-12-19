// AC5, CL10: `GET /api/v1/activity/processes` — strictly administrator-only, read-only snapshot of
// live flow processes and active cooldowns (`system.get`, never `flow.run`). On SQLite answers
// `scope: "local"`; on PostgreSQL aggregates non-expired `process_state` rows as `scope: "cluster"`.

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { AskerOf } from "../atoms";
import type { Flows } from "../flows/pool";
import { answer, type Handler } from "../serve";
import { canSeeProcesses, isActiveAdministrator } from "./access";
import { isValidReplicaId, parseProcessStatePayload } from "./process-state";

const iso = (ms: number): string => new Date(ms).toISOString();

export interface ProcessesActivityDeps {
  kernel: Kernel;
  askerOf: AskerOf;
  flows: Flows;
  now?: () => number;
}

/** AC5, CL10: `GET /api/v1/activity/processes`. */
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
      const admin = await isActiveAdministrator(tx, asker.user);
      if (!canSeeProcesses(asker, admin)) throw new AtomError("permission.denied", "system.get");

      const entryCache = new Map<Id, string | null>();
      const resolveEntry = async (entryId: Id): Promise<string | null> => {
        if (entryCache.has(entryId)) return entryCache.get(entryId)!;
        const entryPlace = await tx.place(entryId);
        const scopePlace = entryPlace?.parent_id ? await tx.place(entryPlace.parent_id) : null;
        const ref = entryPlace !== null && scopePlace !== null ? `${scopePlace.name}/${entryPlace.name}` : null;
        entryCache.set(entryId, ref);
        return ref;
      };

      const mapSources = async (sources: Array<{ entry: Id; version: string }>): Promise<JsonObject[]> => {
        const out: JsonObject[] = [];
        for (const s of sources) {
          const ref = await resolveEntry(s.entry);
          if (ref !== null) out.push({ entry: ref, version: s.version });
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
        // CL10: aggregate all non-expired replica snapshots from PostgreSQL `process_state`.
        const rows = await at.kernel.processState.listActive(clock());
        const processes: JsonObject[] = [];
        const held: JsonObject[] = [];
        const replicas: JsonObject[] = [];
        for (const row of rows) {
          if (!isValidReplicaId(row.replicaId)) continue;
          const parsed = parseProcessStatePayload(row.payload);
          if (parsed === null) continue;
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
            processes.push({
              replica: row.replicaId,
              state: p.state,
              sources: await mapSources(p.sources),
              file: p.file,
              running: p.running,
              waiting: p.waiting,
              by_change: p.byChange,
              started: iso(p.started),
              asked: iso(p.asked),
              ...(p.idleEnds !== undefined ? { idle_ends: iso(p.idleEnds) } : {}),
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
        };
      }

      // Strictly read-only local pool snapshot on SQLite (never updates `asked`, never starts processes).
      const processes: JsonObject[] = [];
      for (const p of snap.processes) {
        processes.push({
          state: p.state,
          sources: await mapSources(p.sources),
          file: p.file,
          running: p.running,
          waiting: p.waiting,
          by_change: p.byChange,
          started: iso(p.started),
          asked: iso(p.asked),
          ...(p.idleEnds !== undefined ? { idle_ends: iso(p.idleEnds) } : {}),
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

      return {
        scope: "local",
        limits: localLimits,
        processes,
        held,
      };
    });

    return answer(body);
  };
}
