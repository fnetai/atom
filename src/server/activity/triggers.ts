// AC4: `GET /api/v1/activity/triggers` and `GET /api/v1/activity/triggers/<id>` — batched,
// budgeted trigger summaries with their own domain-separated sealed cursor and exact TR10/TR23
// firing formatting & redaction parity.

import { AtomError, NAME_LIMIT, PAGE_BYTES, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader, Place } from "../../kernel/kernel";
import { may, recorded, type Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { RUN } from "../gateway/places";
import { REGISTRY } from "../registry/places";
import { runOf } from "../runs/places";
import { runIn, type Run } from "../runs/said";
import { answer, type Handler } from "../serve";
import { formatLastFiring } from "../triggers/asked";
import { firingsOf, isTrigger, TRIGGERS_AT_MOST, triggersOf } from "../triggers/places";
import { firingOf, historyOf, recordOf, takingOf, type Firing, type Took } from "../triggers/record";
import { nextAfter, saidOf } from "../triggers/said";
import { canSeeAgents, canSeeProcesses, createBudgetedAccess, isActiveAdministrator, requireActivityReader, type BudgetedAccess } from "./access";
import { sealTriggerCursor, unsealTriggerCursor } from "./cursor";
import { effectiveOf } from "./runs";

export const TRIGGERS_PAGE_DEFAULT = 50;
export const TRIGGERS_PAGE_LIMIT = 100;
const LOOKUPS_AT_MOST = 10_000;
const SCAN_AT_MOST = 10_000;
const SCAN_BATCH = 100;

const iso = (ms: number): string => new Date(ms).toISOString();

export interface TriggersActivityDeps {
  kernel: Kernel;
  key: Uint8Array;
  askerOf: AskerOf;
  now(): number;
  longest: number;
}

interface TriggerFormatCtx {
  kernel: KernelReader;
  asker: Asker;
  admin: boolean;
  access: BudgetedAccess;
  firingsId: Id | null;
  registryId: Id | null;
  inFirst1000: (name: string) => boolean;
  entryPlaceByRef: Map<string, Place | null>;
  runStateById: Map<string, Run["state"] | null>;
  now: number;
  longest: number;
  includeDetail: boolean;
}

/**
 * AC4 (#206): resolves the live effective state of a waiting run linked from a trigger firing,
 * gated strictly on `run.how === "trigger" && run.source === triggerId` so malformed or foreign
 * run IDs can never leak state across sources.
 */
async function liveRunStateOf(ctx: TriggerFormatCtx, triggerId: Id, runId: string): Promise<Run["state"] | null> {
  const cacheKey = `${triggerId}\0${runId}`;
  const cached = ctx.runStateById.get(cacheKey);
  if (cached !== undefined) return cached;
  const found = await runOf(ctx.kernel, runId);
  let state: Run["state"] | null = null;
  if (found !== null && found.source.name === triggerId) {
    const run = runIn(found.run);
    if (run !== null && run.how === "trigger" && run.source === triggerId) {
      state = effectiveOf(run, ctx.now).state;
    }
  }
  ctx.runStateById.set(cacheKey, state);
  return state;
}

async function formatTriggerFiring(
  ctx: TriggerFormatCtx,
  triggerId: Id,
  entry: Firing | Took | null,
  opts: { getsEntry: boolean; hasPlace: boolean },
): Promise<JsonObject | null> {
  const formatted = formatLastFiring(entry, {
    now: ctx.now,
    longest: ctx.longest,
    getsEntry: opts.getsEntry,
    hasPlace: opts.hasPlace,
  });
  if (formatted === null) return null;
  if (entry !== null && entry.came === "waiting" && entry.run !== undefined) {
    const runState = await liveRunStateOf(ctx, triggerId, entry.run);
    if (runState !== null) formatted.run_state = runState;
  }
  return formatted;
}

/**
 * AC4: formats one readable trigger atom under the shared `BudgetedAccess` budget.
 * Returns `null` if the group-grant lookup budget is exhausted mid-evaluation (never when `allowFirst` is true).
 */
async function formatTriggerItem(
  ctx: TriggerFormatCtx,
  trigger: Atom,
  triggerPlace: Place,
  allowFirst: boolean,
): Promise<JsonObject | null> {
  const openable = await ctx.access.isOpenable(triggerPlace, allowFirst);
  if (openable === null) return null;

  const says = saidOf(trigger.doc);
  const byChange = says?.on !== undefined;

  // Entry resolution & permission check (F13, TR10, AC4).
  let getsEntry = false;
  if (says !== null && ctx.registryId !== null) {
    const key = `${says.scope}/${says.name}`;
    let entryPlace = ctx.entryPlaceByRef.get(key);
    if (entryPlace === undefined) {
      const scopePlace = await ctx.kernel.childPlace(ctx.registryId, says.scope);
      entryPlace = scopePlace === null ? null : await ctx.kernel.childPlace(scopePlace.id, says.name);
      ctx.entryPlaceByRef.set(key, entryPlace);
    }
    if (entryPlace !== null) {
      const okEntry = await ctx.access.canPlace(entryPlace, "atom.get", allowFirst);
      if (okEntry === null) return null;
      getsEntry = okEntry;
    }
  }

  // Change trigger watched place readability & openable check (TR23, AC4, W14, P18).
  let placeInfo: { id: Id; name: string; openable: boolean } | null = null;
  if (byChange) {
    const underPlace = await ctx.access.getPlace(says.on.under);
    if (underPlace !== null && !(await ctx.access.isSecretPlace(underPlace))) {
      const canUnder = await ctx.access.canPlace(underPlace, "atom.get", allowFirst);
      if (canUnder === null) return null;
      if (canUnder) {
        const underOpenable = await ctx.access.isOpenable(underPlace, allowFirst);
        if (underOpenable === null) return null;
        placeInfo = { id: underPlace.id, name: underPlace.name, openable: underOpenable };
      }
    }
  }

  const read = ctx.inFirst1000(trigger.name);
  const next = says === null || byChange || says.off || !read ? null : iso(nextAfter(says, ctx.now));

  const record = ctx.firingsId === null ? null : await recordOf(ctx.kernel, ctx.firingsId, trigger.id);
  const taking = byChange ? takingOf(record) : null;
  const lastRaw: Firing | Took | null = byChange
    ? taking !== null && taking.of === trigger.revision
      ? taking.firing
      : null
    : firingOf(record);

  const firingOpts = { getsEntry, hasPlace: placeInfo !== null };
  const lastFormatted = await formatTriggerFiring(ctx, trigger.id, lastRaw, firingOpts);

  let recentFormatted: JsonObject[] | undefined;
  let canEdit: boolean | undefined;
  let canDelete: boolean | undefined;
  if (ctx.includeDetail) {
    const priorRaw: Array<Firing | Took> = byChange
      ? taking !== null && taking.of === trigger.revision
        ? (taking.history ?? [])
        : []
      : historyOf(record);
    recentFormatted = [];
    if (lastFormatted !== null) recentFormatted.push(lastFormatted);
    for (const prior of priorRaw) {
      const formatted = await formatTriggerFiring(ctx, trigger.id, prior, firingOpts);
      if (formatted !== null) recentFormatted.push(formatted);
    }

    // AC4 (#206): detail action gates matching `PATCH /api/v1/atoms/:id` + `TR4` (`written.ts`) & `DELETE` (`AG3`/`MC8`).
    const isAgent = ctx.asker.agent !== undefined || recorded(ctx.asker)?.agent === true;
    const hasFlowRun = ctx.admin && (ctx.asker.scope === undefined || ctx.asker.scope.permissions.includes(RUN));
    canEdit =
      says !== null &&
      hasFlowRun &&
      getsEntry &&
      (!byChange || placeInfo !== null) &&
      (await may(ctx.kernel, ctx.asker, "atom.edit", triggerPlace.id));
    canDelete = !isAgent && (await may(ctx.kernel, ctx.asker, "atom.delete", triggerPlace.id));
  }

  const item: JsonObject = {
    trigger: {
      id: trigger.id,
      name: trigger.name,
      openable,
    },
    kind: says === null ? "invalid" : byChange ? "change" : "time",
    off: says?.off ?? false,
    ...(says !== null && !byChange ? { schedule: { every: says.every, at: says.at } } : {}),
    ...(byChange
      ? {
          on: {
            kinds: [...says.on.kinds],
            ...(says.on.types !== null ? { types: [...says.on.types] } : {}),
            ...(placeInfo !== null ? { place: placeInfo } : {}),
          },
        }
      : {}),
    next,
    ...(getsEntry && says !== null
      ? {
          runs: {
            entry: `${says.scope}/${says.name}`,
            version: says.version,
            flow: says.flow,
          },
        }
      : {}),
    last: lastFormatted,
    ...(recentFormatted !== undefined ? { recent: recentFormatted } : {}),
    ...(canEdit !== undefined ? { can_edit: canEdit } : {}),
    ...(canDelete !== undefined ? { can_delete: canDelete } : {}),
  };
  return item;
}

/** AC4: `GET /api/v1/activity/triggers`. */
export function listActivityTriggers(at: TriggersActivityDeps): Handler {
  return async req => {
    const asker = await at.askerOf(req);
    requireActivityReader(asker);

    // AC4: validate query params strictly before `kernel.reading` (zero W3 oracle, H18).
    const query = new URL(req.url).searchParams;
    const rawLimit = query.get("limit");
    const rawAfter = query.get("after");

    let limit = TRIGGERS_PAGE_DEFAULT;
    if (rawLimit !== null) {
      if (!/^[1-9][0-9]*$/.test(rawLimit)) throw new AtomError("page.invalid", `limit: 1 to ${TRIGGERS_PAGE_LIMIT}`);
      const n = Number(rawLimit);
      if (n < 1 || n > TRIGGERS_PAGE_LIMIT) throw new AtomError("page.invalid", `limit: 1 to ${TRIGGERS_PAGE_LIMIT}`);
      limit = n;
    }

    let afterName: string | null = null;
    if (rawAfter !== null) {
      afterName = unsealTriggerCursor(at.key, asker.user, rawAfter);
      if (afterName === null) throw new AtomError("page.invalid", "after: invalid cursor");
    }

    const body = await at.kernel.reading(async tx => {
      const admin = await isActiveAdministrator(tx, asker);
      const canProcesses = canSeeProcesses(asker, admin);
      const canAgents = await canSeeAgents(tx, asker, admin);
      const root = await triggersOf(tx);
      if (root === null || !(await may(tx, asker, "atom.get", root.id)) || !(await may(tx, asker, "atom.list", root.id))) {
        return { triggers: [] as JsonObject[], next: null as string | null, can_see_processes: canProcesses, can_see_agents: canAgents };
      }

      const firstNames = await tx.namesOfChildren(root.id, TRIGGERS_AT_MOST);
      const firstSet = firstNames.length < TRIGGERS_AT_MOST ? null : new Set(firstNames);
      const inFirst1000 = (name: string): boolean => firstSet === null || firstSet.has(name);

      const access = await createBudgetedAccess(tx, asker, LOOKUPS_AT_MOST);
      const ctx: TriggerFormatCtx = {
        kernel: tx,
        asker,
        admin,
        access,
        firingsId: (await firingsOf(tx))?.id ?? null,
        registryId: (await tx.placeByUrn(REGISTRY))?.id ?? null,
        inFirst1000,
        entryPlaceByRef: new Map(),
        runStateById: new Map(),
        now: at.now(),
        longest: at.longest,
        includeDetail: false,
      };

      const triggersOut: JsonObject[] = [];
      const triggerTypeCache = new Map<string, boolean>();
      const isTriggerCached = async (type: string): Promise<boolean> => {
        const hit = triggerTypeCache.get(type);
        if (hit !== undefined) return hit;
        const val = await isTrigger(tx, type);
        triggerTypeCache.set(type, val);
        return val;
      };
      let bytes = 0;
      let scanned = 0;
      let cursor = afterName ?? undefined;
      let lastScannedName: string | null = null;
      let lastMatchedName: string | null = null;
      let nextName: string | null = null;

      outer: for (;;) {
        const batch = await tx.placesOfChildren(root.id, SCAN_BATCH, cursor, { order: "sort" });
        if (batch.length === 0) break;
        for (const place of batch) {
          if (scanned >= SCAN_AT_MOST) {
            nextName = lastScannedName;
            break outer;
          }
          scanned++;
          const allowFirst = lastScannedName === null;
          if (!(await isTriggerCached(place.type))) {
            lastScannedName = place.name;
            continue;
          }
          // AC4: check `atom.list` and `atom.get` (+ token P18 scope) doc-free before reading full trigger doc.
          const canList = await access.canPlace(place, "atom.list", allowFirst);
          if (canList === null) {
            nextName = lastScannedName;
            break outer;
          }
          if (!canList) {
            lastScannedName = place.name;
            continue;
          }
          const canGet = await access.canPlace(place, "atom.get", allowFirst);
          if (canGet === null) {
            nextName = lastScannedName;
            break outer;
          }
          if (!canGet) {
            lastScannedName = place.name;
            continue;
          }

          // Already have `limit` matched triggers: this next readable trigger proves more exist.
          if (triggersOut.length === limit) {
            nextName = lastMatchedName;
            break outer;
          }

          const full = await tx.get(place.id);
          if (full === null) {
            lastScannedName = place.name;
            continue;
          }
          const item = await formatTriggerItem(ctx, full, place, allowFirst);
          if (item === null) {
            nextName = lastScannedName;
            break outer;
          }
          const itemBytes = Buffer.byteLength(JSON.stringify(item));
          if (triggersOut.length > 0 && bytes + itemBytes > PAGE_BYTES) {
            nextName = lastScannedName;
            break outer;
          }
          bytes += itemBytes;
          triggersOut.push(item);
          lastMatchedName = place.name;
          lastScannedName = place.name;
        }
        if (batch.length < SCAN_BATCH) break;
        cursor = batch.at(-1)!.name;
      }

      return {
        triggers: triggersOut,
        next: nextName === null ? null : sealTriggerCursor(at.key, asker.user, nextName),
        can_see_processes: canProcesses,
        can_see_agents: canAgents,
      };
    });

    return answer(body);
  };
}

/** AC4: `GET /api/v1/activity/triggers/<id>`. */
export function getActivityTrigger(at: TriggersActivityDeps): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    requireActivityReader(asker);
    const id = params.id!;
    // W3: reject overlong/ill-formed ids uniformly as 404 before reading `triggers` (zero permission/existence oracle).
    if (id === "" || !id.isWellFormed() || Buffer.byteLength(id, "utf8") > NAME_LIMIT) {
      throw new AtomError("atom.not_found");
    }

    const item = await at.kernel.reading(async tx => {
      const root = await triggersOf(tx);
      if (root === null || !(await may(tx, asker, "atom.get", root.id)) || !(await may(tx, asker, "atom.list", root.id))) {
        throw new AtomError("atom.not_found");
      }
      const place = await tx.place(id);
      if (place === null || place.parent_id !== root.id || !(await isTrigger(tx, place.type))) {
        throw new AtomError("atom.not_found");
      }
      if (!(await may(tx, asker, "atom.get", place.id))) {
        throw new AtomError("atom.not_found");
      }
      const trigger = await tx.get(place.id);
      if (trigger === null) throw new AtomError("atom.not_found");

      const admin = await isActiveAdministrator(tx, asker);
      const firstNames = await tx.namesOfChildren(root.id, TRIGGERS_AT_MOST);
      const inFirst1000 = (name: string): boolean => firstNames.length < TRIGGERS_AT_MOST || firstNames.includes(name);
      const access = await createBudgetedAccess(tx, asker, LOOKUPS_AT_MOST);
      const ctx: TriggerFormatCtx = {
        kernel: tx,
        asker,
        admin,
        access,
        firingsId: (await firingsOf(tx))?.id ?? null,
        registryId: (await tx.placeByUrn(REGISTRY))?.id ?? null,
        inFirst1000,
        entryPlaceByRef: new Map(),
        runStateById: new Map(),
        now: at.now(),
        longest: at.longest,
        includeDetail: true,
      };
      return (await formatTriggerItem(ctx, trigger, place, true))!;
    });

    return answer({ trigger: item });
  };
}
