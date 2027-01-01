// GR1 (Format 18): `'ref'` (`T1`/`T5`) and `'trigger'` (`runs.of`, `on.under`, `on.types`) edge collection and diffing.

import type { Atom, Id } from "../../../contract/model";
import type { EdgeKind } from "../../kernel/edges";
import type { KernelReader } from "../../kernel/kernel";
import { isTrigger, triggersOf } from "../triggers/places";
import { readSaid } from "../triggers/said";
import { refPathsFor } from "../types/check";
import { fieldAt } from "../types/fields";
import { asPathArray, EDGE_CAP_PER_KIND, isEligiblePlace, type EligibilityCtx } from "./shared";

export interface TriggerLookupCtx {
  isTriggerCache: Map<string, boolean>;
  loadedRoots: boolean;
  triggersId: Id | null;
  registryId: Id | null;
  typesId: Id | null;
}

export function makeTriggerLookupCtx(): TriggerLookupCtx {
  return { isTriggerCache: new Map(), loadedRoots: false, triggersId: null, registryId: null, typesId: null };
}

export type RefRuleCache = Map<string, readonly { ref: boolean; parts: string[] }[]>;

/** Collects valid `ref: true` target IDs declared on `atom.type` / `atom.config` (`T1`/`T5`). Caller should wrap in `remembering`. */
export async function collectRefTargets(
  tx: KernelReader,
  ctx: EligibilityCtx,
  atom: Atom,
  refCache?: RefRuleCache,
): Promise<Id[]> {
  let rules: readonly { ref: boolean; parts: string[] }[];
  const useCache = refCache !== undefined && atom.config === null;
  if (useCache && refCache.has(atom.type)) {
    rules = refCache.get(atom.type)!;
  } else {
    try {
      rules = await refPathsFor(tx, atom.type, atom.config);
    } catch {
      rules = [];
    }
    if (useCache) refCache.set(atom.type, rules);
  }
  const rawIds = new Set<Id>();
  for (const rule of rules) {
    if (!rule.ref) continue;
    // GR1: a `ref: true` path on `doc.name` is a bookkeeping key (directory, member, role permission, grant), not a relation.
    if (rule.parts.length === 1 && rule.parts[0] === "name") continue;
    const f = fieldAt(atom.doc, rule.parts);
    if (f.there && typeof f.value === "string" && f.value !== atom.id) rawIds.add(f.value);
  }
  if (rawIds.size === 0) return [];
  const places = await tx.places([...rawIds]);
  const outIds: Id[] = [];
  for (const id of [...rawIds].sort()) {
    const p = places.get(id);
    if (!p) continue;
    if (!(await isEligiblePlace(ctx, { id: p.id, path: asPathArray(p.path), type: p.type, name: p.name }))) continue;
    outIds.push(id);
    if (outIds.length >= EDGE_CAP_PER_KIND) break;
  }
  return outIds;
}

/** Collects valid `'trigger'` target IDs: `runs.of` registry entry, `on.under` place, and `on.types` type atoms. */
export async function collectTriggerTargets(
  tx: KernelReader,
  ctx: EligibilityCtx,
  atom: Atom,
  trigCtx: TriggerLookupCtx,
): Promise<Id[]> {
  let isTrig = trigCtx.isTriggerCache.get(atom.type);
  if (isTrig === undefined) {
    isTrig = await isTrigger(tx, atom.type);
    trigCtx.isTriggerCache.set(atom.type, isTrig);
  }
  if (!isTrig) return [];

  if (!trigCtx.loadedRoots) {
    const found = await tx.placesByUrn(["triggers", "registry", "types"]);
    trigCtx.triggersId = found.get("triggers")?.id ?? (await triggersOf(tx))?.id ?? null;
    trigCtx.registryId = found.get("registry")?.id ?? null;
    trigCtx.typesId = found.get("types")?.id ?? null;
    trigCtx.loadedRoots = true;
  }
  if (trigCtx.triggersId === null || atom.parent_id !== trigCtx.triggersId) return [];
  const said = readSaid(atom.doc);
  if ("wrong" in said) return [];

  const targets = new Set<Id>();
  // 1. `runs.of` -> `registry/<scope>/<name>` entry atom.
  if (trigCtx.registryId !== null) {
    const scope = await tx.childPlace(trigCtx.registryId, said.scope);
    const entry = scope === null ? null : await tx.childPlace(scope.id, said.name);
    if (entry !== null && entry.id !== atom.id && (await isEligiblePlace(ctx, { id: entry.id, path: asPathArray(entry.path), type: entry.type, name: entry.name }))) {
      targets.add(entry.id);
    }
  }
  // 2. `on.under` -> watched target atom ID.
  if (said.on !== undefined) {
    const place = await tx.place(said.on.under);
    if (place !== null && place.id !== atom.id && (await isEligiblePlace(ctx, { id: place.id, path: asPathArray(place.path), type: place.type, name: place.name }))) {
      targets.add(place.id);
    }
    // 3. `on.types` -> `atom.type` atoms under `urn: types` via exact `(parent_id, name)` index.
    if (said.on.types !== null && said.on.types.length > 0 && trigCtx.typesId !== null) {
      const rows = await tx.childrenByExactNames(said.on.types.map(t => ({ parent_id: trigCtx.typesId, name: t })));
      for (const hit of rows) {
        if (hit.id !== atom.id && (await isEligiblePlace(ctx, { id: hit.id, path: asPathArray(hit.path), type: hit.type, name: hit.name }))) {
          targets.add(hit.id);
        }
      }
    }
  }
  return [...targets].sort().slice(0, EDGE_CAP_PER_KIND);
}

/** Computes minimal `'ref'` / `'trigger'` diff for one atom. */
export async function diffKindTargets(
  tx: KernelReader,
  atom: Atom,
  kind: "ref" | "trigger",
  desired: readonly Id[],
): Promise<{ del: { kind: EdgeKind; anchor_key: string; to_id: Id }[]; ins: { kind: EdgeKind; anchor_key: string; to_id: Id }[] }> {
  const existing = await tx.edgesFrom([atom.id], kind);
  const existingSet = new Set(existing.map(e => e.to_id));
  const desiredSet = new Set(desired);
  const del: { kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
  const ins: { kind: EdgeKind; anchor_key: string; to_id: Id }[] = [];
  for (const e of existing) {
    if (!desiredSet.has(e.to_id)) del.push({ kind, anchor_key: e.anchor_key, to_id: e.to_id });
  }
  for (const toId of desired) {
    if (!existingSet.has(toId)) ins.push({ kind, anchor_key: "", to_id: toId });
  }
  return { del, ins };
}
