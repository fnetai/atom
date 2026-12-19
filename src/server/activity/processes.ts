// AC5: `GET /api/v1/activity/processes` — strictly administrator-only, read-only snapshot of
// this Atom process's live flow processes and active cooldowns (`system.get`, never `flow.run`).

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { AskerOf } from "../atoms";
import type { Flows } from "../flows/pool";
import { answer, type Handler } from "../serve";
import { canSeeProcesses, isActiveAdministrator } from "./access";

const iso = (ms: number): string => new Date(ms).toISOString();

export interface ProcessesActivityDeps {
  kernel: Kernel;
  askerOf: AskerOf;
  flows: Flows;
}

/** AC5: `GET /api/v1/activity/processes`. */
export function listActivityProcesses(at: ProcessesActivityDeps): Handler {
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

      // Strictly read-only pool snapshot (never updates `asked`, never starts processes, prunes expired cooldowns).
      const snap = at.flows.snapshot();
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
        limits: {
          processes: snap.limits.processes,
          runs_per_process: snap.limits.runsPerProcess,
          change_runs_per_process: snap.limits.changeRunsPerProcess,
          idle_seconds: snap.limits.idleSeconds,
          run_seconds: snap.limits.runSeconds,
        },
        processes,
        held,
      };
    });

    return answer(body);
  };
}
