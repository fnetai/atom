// AC1, AC2: `GET /api/v1/activity/runs` (doc-free, bucketed, sealed-cursor list) and
// `GET /api/v1/activity/runs/<id>` (O(1) SQLite detail without `runs.sync()`).
// Address-begun runs are strictly administrator-only (closing RN15 run.id -> value escalation);
// trigger-begun runs are visible to callers holding `atom.get` + `atom.list` on `triggers` and
// `atom.get` on `run.source`.

import { AtomError, PAGE_BYTES, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel, Place } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { isAboutId } from "../runs/ask-schema";
import { stops } from "../runs/goes";
import { compareRunOrder, type Known } from "../runs/memory";
import type { Runs } from "../runs/open";
import { runOf } from "../runs/places";
import { mayAnswerTargets } from "../runs/roles";
import { isOver, isProblem, runIn, type Run } from "../runs/said";
import { answer, type Handler } from "../serve";
import { triggersOf } from "../triggers/places";
import { canCancelAsReader, canSeeAgents, canSeeProcesses, createBudgetedAccess, isActiveAdministrator, requireActivityReader, type BudgetedAccess } from "./access";
import { sealRunCursor, unsealRunCursor, type ActivityRunStateFilter, type RunActivityCursor } from "./cursor";
import { buildRunInput, buildRunResult } from "./payload";

export const RUNS_PAGE_DEFAULT = 20;
export const RUNS_PAGE_LIMIT = 50;
const SCAN_AT_MOST = 10_000;
const LOOKUPS_AT_MOST = 1_000;
const REFUSED_NAME = /^[a-z0-9._-]{1,64}$/;

const iso = (ms: number): string => new Date(ms).toISOString();

export interface RunsActivityDeps {
  kernel: Kernel;
  key: Uint8Array;
  askerOf: AskerOf;
  runs: Runs;
  now(): number;
}

/** Binary search: index of first run in `sorted` strictly after `cursor` in `(updated desc, id asc)`. */
function firstAfterRun(sorted: readonly Known[], cursor: RunActivityCursor): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = sorted[mid]!;
    if (compareRunOrder(item, cursor) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** AC2: computes effective state & leg with `ends <= now` precedence over `until <= now`. */
export function effectiveOf(run: Pick<Run, "state" | "leg" | "ends" | "until">, now: number): { state: Run["state"]; leg: number } {
  if (!isOver(run.state)) {
    if (run.ends <= now) return { state: "expired", leg: run.leg };
    if (run.state === "waiting" && run.until !== undefined && run.until <= now) {
      return { state: "owed", leg: run.leg + 1 };
    }
  }
  return { state: run.state, leg: run.leg };
}

/** AC2: formats a run activity item (list or detail), never exposing forbidden run fields. */
function formatRunItem(
  one: Pick<Run, "id" | "source" | "how" | "entry" | "version" | "flow" | "began" | "ends" | "leg" | "state" | "until" | "again" | "over" | "why" | "status" | "said">,
  updatedMs: number,
  sourcePlace: Place,
  opts: {
    now: number;
    openable: boolean;
    canCancel: boolean;
    getsEntry: boolean;
    entryRef: string | null;
    detail?: {
      forNames?: readonly string[];
      waitingForYou: boolean;
      input?: JsonObject;
      result?: JsonObject;
    };
  },
): JsonObject {
  const eff = effectiveOf(one, opts.now);
  const item: JsonObject = {
    run: { id: one.id },
    source: {
      id: one.source,
      name: sourcePlace.name,
      how: one.how,
      openable: opts.openable,
    },
    state: eff.state,
    leg: eff.leg,
    again: one.again,
    began: iso(one.began),
    updated: iso(updatedMs),
    ends: iso(one.ends),
    ...(one.over !== undefined ? { over: iso(one.over) } : {}),
    ...(eff.state === "waiting" && one.until !== undefined ? { until: iso(one.until) } : {}),
    can_cancel: !isOver(eff.state) && opts.canCancel,
  };
  if (opts.getsEntry && opts.entryRef !== null) {
    item.entry = opts.entryRef;
    item.version = one.version;
    item.flow = one.flow;
  }
  if (eff.state === "refused" && opts.getsEntry) {
    if (one.status !== undefined) item.status = one.status;
    if (one.said !== undefined && REFUSED_NAME.test(one.said)) item.name = one.said;
  }
  if (one.why !== undefined) {
    item.why = eff.state === "nothing" ? (opts.getsEntry ? one.why : "entry") : one.why;
  }
  if (opts.detail !== undefined) {
    if (eff.state === "waiting") {
      const waitsObj: JsonObject = {};
      if (opts.detail.forNames !== undefined) waitsObj.for = [...opts.detail.forNames];
      if (one.until !== undefined) waitsObj.until = iso(one.until);
      item.waits = waitsObj;
    }
    item.waiting_for_you = opts.detail.waitingForYou;
    if (opts.detail.input !== undefined) item.input = opts.detail.input;
    if (opts.detail.result !== undefined) item.result = opts.detail.result;
  }
  return item;
}

/** AC1: `GET /api/v1/activity/runs`. */
export function listActivityRuns(at: RunsActivityDeps): Handler {
  return async req => {
    const asker = await at.askerOf(req);
    requireActivityReader(asker);

    // AC1: validate query parameters strictly before touching the store (zero W3 oracle; W7 first value).
    const query = new URL(req.url).searchParams;
    const rawState = query.get("state");
    const rawSource = query.get("source");
    const rawLimit = query.get("limit");
    const rawAfter = query.get("after");

    let stateFilter: ActivityRunStateFilter = "all";
    if (rawState !== null) {
      if (rawState !== "all" && rawState !== "active" && rawState !== "problems") {
        throw new AtomError("input.invalid", "state: all, active, or problems");
      }
      stateFilter = rawState;
    }

    let sourceFilter: Id | null = null;
    if (rawSource !== null) {
      if (!isAboutId(rawSource)) throw new AtomError("input.invalid", "source: a valid atom id");
      sourceFilter = rawSource;
    }

    let limit = RUNS_PAGE_DEFAULT;
    if (rawLimit !== null) {
      if (!/^[1-9][0-9]*$/.test(rawLimit)) throw new AtomError("page.invalid", `limit: 1 to ${RUNS_PAGE_LIMIT}`);
      const n = Number(rawLimit);
      if (n < 1 || n > RUNS_PAGE_LIMIT) throw new AtomError("page.invalid", `limit: 1 to ${RUNS_PAGE_LIMIT}`);
      limit = n;
    }

    let after: RunActivityCursor | null = null;
    if (rawAfter !== null) {
      after = unsealRunCursor(at.key, asker.user, stateFilter, sourceFilter ?? "", rawAfter);
      if (after === null) throw new AtomError("page.invalid", "after: invalid cursor");
    }

    const body = await at.kernel.reading(async tx => {
      const admin = await isActiveAdministrator(tx, asker);
      const canProcesses = canSeeProcesses(asker, admin);
      const canAgents = await canSeeAgents(tx, asker, admin);
      const triggersRoot = await triggersOf(tx);
      const canListTriggers =
        triggersRoot !== null && (await may(tx, asker, "atom.get", triggersRoot.id)) && (await may(tx, asker, "atom.list", triggersRoot.id));

      // AC1: non-admin without triggers root read+list immediately returns empty without touching Memory (zero W14 oracle).
      if (!admin && !canListTriggers) {
        return { runs: [] as JsonObject[], next: null as string | null, can_see_processes: false, can_see_agents: canAgents };
      }

      const access: BudgetedAccess = await createBudgetedAccess(tx, asker, LOOKUPS_AT_MOST);
      const canCancel = canCancelAsReader(asker, admin);

      if (sourceFilter !== null) {
        const srcPlace = await access.getPlace(sourceFilter);
        if (srcPlace === null || (await access.isSecretPlace(srcPlace))) {
          return { runs: [] as JsonObject[], next: null as string | null, can_see_processes: canProcesses, can_see_agents: canAgents };
        }
        const isTriggerSource = triggersRoot !== null && srcPlace.parent_id === triggersRoot.id;
        const okSource = isTriggerSource
          ? canListTriggers && (await access.canPlace(srcPlace, "atom.get", true)) === true
          : admin && (await access.canPlace(srcPlace, "atom.get", true)) === true;
        if (!okSource) {
          return { runs: [] as JsonObject[], next: null as string | null, can_see_processes: canProcesses, can_see_agents: canAgents };
        }
      }

      // AC1: advance Runs Memory to this exact snapshot for multi-Atom consistency.
      await at.runs.sync(tx);
      const now = at.now();
      const scope = admin ? "all" : "trigger";

      const runsOut: JsonObject[] = [];
      let bytes = 0;
      let scanned = 0;
      let lastScanned: Known | null = null;
      let lastMatched: Known | null = null;
      let nextCursor: RunActivityCursor | null = null;

      /** Evaluates one candidate in sorted order; returns false when the page should stop. */
      const visit = async (one: Known): Promise<boolean> => {
        const allowFirst = lastScanned === null;

        // Defense-in-depth: never let non-admins inspect address-begun runs.
        if (!admin && one.how !== "trigger") {
          lastScanned = one;
          return true;
        }
        if (one.how === "trigger" && !canListTriggers) {
          lastScanned = one;
          return true;
        }

        const sourcePlace = await access.getPlace(one.source);
        if (sourcePlace === null || (await access.isSecretPlace(sourcePlace))) {
          lastScanned = one;
          return true;
        }

        const canSource = await access.canPlace(sourcePlace, "atom.get", allowFirst);
        if (canSource === null) {
          if (lastScanned !== null) nextCursor = { updated: lastScanned.updated, id: lastScanned.id };
          return false;
        }
        if (!canSource) {
          lastScanned = one;
          return true;
        }

        // We already filled `limit`; this match proves more visible runs follow.
        if (runsOut.length === limit) {
          nextCursor = { updated: lastMatched!.updated, id: lastMatched!.id };
          return false;
        }

        const getsEntry = await access.canId(one.entry, "atom.get", allowFirst);
        if (getsEntry === null) {
          if (lastScanned !== null) nextCursor = { updated: lastScanned.updated, id: lastScanned.id };
          return false;
        }
        const openable = await access.isOpenable(sourcePlace, allowFirst);
        if (openable === null) {
          if (lastScanned !== null) nextCursor = { updated: lastScanned.updated, id: lastScanned.id };
          return false;
        }
        const entryRef = getsEntry ? await access.entryRef(one.entry) : null;
        const item = formatRunItem(one, one.updated, sourcePlace, {
          now,
          openable,
          canCancel,
          getsEntry,
          entryRef,
        });
        const itemBytes = Buffer.byteLength(JSON.stringify(item));
        if (runsOut.length > 0 && bytes + itemBytes > PAGE_BYTES) {
          nextCursor = { updated: lastScanned!.updated, id: lastScanned!.id };
          return false;
        }
        bytes += itemBytes;
        runsOut.push(item);
        lastMatched = one;
        lastScanned = one;
        return true;
      };

      if (sourceFilter !== null) {
        const sorted = at.runs.sortedRuns(scope, "all", sourceFilter);
        const start = after === null ? 0 : firstAfterRun(sorted, after);
        for (let i = start; i < sorted.length; i++) {
          if (scanned >= SCAN_AT_MOST) {
            if (lastScanned !== null) nextCursor = { updated: lastScanned.updated, id: lastScanned.id };
            break;
          }
          const one = sorted[i]!;
          scanned++;
          if (stateFilter === "active") {
            if (isOver(one.state) || one.ends <= now) {
              lastScanned = one;
              continue;
            }
          } else if (stateFilter === "problems") {
            if (!isProblem(one.state) && (isOver(one.state) || one.ends > now)) {
              lastScanned = one;
              continue;
            }
          }
          if (!(await visit(one))) break;
        }
      } else if (stateFilter === "problems") {
        // AC1: deterministic two-pointer merge of sorted `problems` bucket and `ends <= now` items from sorted `active` bucket.
        const prob = at.runs.sortedRuns(scope, "problems");
        const act = at.runs.sortedRuns(scope, "active");
        let i = after === null ? 0 : firstAfterRun(prob, after);
        let j = after === null ? 0 : firstAfterRun(act, after);
        while (i < prob.length || j < act.length) {
          if (scanned >= SCAN_AT_MOST) {
            if (lastScanned !== null) nextCursor = { updated: lastScanned.updated, id: lastScanned.id };
            break;
          }
          const pickActive = i >= prob.length || (j < act.length && compareRunOrder(act[j]!, prob[i]!) < 0);
          const one = pickActive ? act[j++]! : prob[i++]!;
          scanned++;
          if (pickActive && one.ends > now) {
            lastScanned = one;
            continue;
          }
          if (!(await visit(one))) break;
        }
      } else {
        const sorted = at.runs.sortedRuns(scope, stateFilter);
        const start = after === null ? 0 : firstAfterRun(sorted, after);
        for (let i = start; i < sorted.length; i++) {
          if (scanned >= SCAN_AT_MOST) {
            if (lastScanned !== null) nextCursor = { updated: lastScanned.updated, id: lastScanned.id };
            break;
          }
          const one = sorted[i]!;
          scanned++;
          if (stateFilter === "active" && one.ends <= now) {
            lastScanned = one;
            continue;
          }
          if (!(await visit(one))) break;
        }
      }

      return {
        runs: runsOut,
        next: nextCursor === null ? null : sealRunCursor(at.key, asker.user, stateFilter, sourceFilter ?? "", nextCursor),
        can_see_processes: canProcesses,
        can_see_agents: canAgents,
      };
    });

    return answer(body);
  };
}

/** AC2: `GET /api/v1/activity/runs/<id>` — O(1) SQLite lookup without `runs.sync()`. */
export function getActivityRun(at: RunsActivityDeps): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    requireActivityReader(asker);
    const id = params.id!;

    const item = await at.kernel.reading(async tx => {
      const found = await runOf(tx, id);
      if (found === null) throw new AtomError("atom.not_found");
      const run = runIn(found.run);
      const access = await createBudgetedAccess(tx, asker, LOOKUPS_AT_MOST);
      const sourcePlace = await access.getPlace(run.source);
      if (sourcePlace === null || (await access.isSecretPlace(sourcePlace))) throw new AtomError("atom.not_found");

      const admin = await isActiveAdministrator(tx, asker);
      if (run.how === "address") {
        if (!admin || !(await may(tx, asker, "atom.get", run.source))) throw new AtomError("atom.not_found");
      } else {
        const triggersRoot = await triggersOf(tx);
        if (
          triggersRoot === null ||
          !(await may(tx, asker, "atom.get", triggersRoot.id)) ||
          !(await may(tx, asker, "atom.list", triggersRoot.id)) ||
          !(await may(tx, asker, "atom.get", run.source))
        ) {
          throw new AtomError("atom.not_found");
        }
      }

      const now = at.now();
      const getsEntry = await may(tx, asker, "atom.get", run.entry);
      const openable = (await access.isOpenable(sourcePlace, true)) === true;
      const entryRef = getsEntry ? await access.entryRef(run.entry) : null;
      const canCancel = canCancelAsReader(asker, admin);
      const eff = effectiveOf(run, now);
      const waitingForYou =
        asker.how === "session" &&
        eff.state === "waiting" &&
        run.ask !== undefined &&
        run.asked_at !== undefined &&
        (await stops(tx, run)) === null &&
        (await mayAnswerTargets(tx, asker.user, run.entry, run.version, run.ask.of));
      const parsedUpdated = Date.parse(found.run.updated_at);
      const updatedMs = Number.isNaN(parsedUpdated) ? run.began : parsedUpdated;
      // AC2 (#205): expose bounded, redacted `input` & `result` strictly on detail to active admins
      // with full flow authority (`canCancelAsReader`) who also hold `atom.get` on `run.entry`.
      const canInspectPayloads = canCancel && getsEntry;
      const input = canInspectPayloads ? await buildRunInput(tx, access, run) : undefined;
      const result = canInspectPayloads ? buildRunResult(run, eff.state) : undefined;

      return formatRunItem(run, updatedMs, sourcePlace, {
        now,
        openable,
        canCancel,
        getsEntry,
        entryRef,
        detail: {
          forNames: run.for,
          waitingForYou,
          input,
          result,
        },
      });
    });

    return answer({ run: item });
  };
}
