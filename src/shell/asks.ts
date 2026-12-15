// AS11 to AS14 (the-asks.md): shared asks state, single coalesced `/api/v1/me/asks?limit=50`
// loader (keeping Home within SH4's 4-request ceiling), in-memory per-tab drafts (never
// localStorage/sessionStorage), multi-page passive live refresh, and attribution helpers.

import { signal } from "@preact/signals";
import { api, type Answer } from "./api";
import { me } from "./state";
import { said } from "./words";
export { askAttribution, askRowTime } from "./when";

export interface AskAnswer {
  name: string;
  label?: string;
  form: boolean;
}

export interface AskOneOfOption {
  const: string;
  title: string;
}

export interface AskProperty {
  type: "string" | "number" | "integer" | "boolean";
  title?: string;
  description?: string;
  default?: string | number | boolean;
  minLength?: number;
  maxLength?: number;
  format?: "email" | "uri" | "date" | "date-time";
  enum?: string[];
  enumNames?: string[];
  oneOf?: AskOneOfOption[];
  minimum?: number;
  maximum?: number;
}

export interface AskForm {
  type: "object";
  properties: Record<string, AskProperty>;
  required?: string[];
  additionalProperties?: false;
}

export interface AskAbout {
  id: string;
  name: string;
  type: string;
}

export interface AskFrom {
  flow: string;
  entry?: string;
  version?: string;
  source?: string;
}

export interface AskItem {
  run: { id: string };
  leg: number;
  say: string;
  asked_at: string;
  ends: string;
  until?: string;
  answers: AskAnswer[];
  form?: AskForm;
  about?: AskAbout;
  from: AskFrom;
}

export interface AskIssue {
  path: string;
  code: string;
}

const PAGE_LIMIT = 50;
const MAX_REFRESH_PAGES = 5;

/** AS11: shared list of asks waiting for the signed-in user (Home, badge, Waiting). */
export const asksList = signal<AskItem[] | null>(null);
/** Pagination cursor for `Load more` on `/waiting` (null when all waiting asks are loaded). */
export const asksNext = signal<string | null>(null);
/** Non-null when the initial `/me/asks` load failed (Home stays usable for Atoms & Apps, AS11). */
export const asksError = signal<string | null>(null);
/** Currently open ask on `/waiting/<id>` (populated from list or deep-link `GET /me/asks/<id>`). */
export const activeAsk = signal<AskItem | null>(null);
/** True when the open ask on `/waiting/<id>` disappeared live or returned 404/409 (non-yanking, AS14). */
export const activeAskGone = signal(false);

/** In-memory per-tab drafts keyed by `${runId}:${leg}` (AS13: never browser storage; cleared on submit/gone/sign-out). */
const drafts = new Map<string, Record<string, unknown>>();
/** Number of pages currently loaded in `asksList` (capped at 5 on passive refresh, AS12). */
let loadedPages = 1;
/** Generation counter incremented on sign-out/user-switch so stale in-flight requests never write back. */
let gen = 0;
/** Monotonic sequence for local mutations (`removeAskLocal`, `loadMoreAsks`) so older reads cannot resurrect removed asks. */
let mutationSeq = 0;
/** Recently removed `${runId}:${leg}` keys with their `mutationSeq`, preventing stale in-flight reads from resurrecting them. */
const removedAt = new Map<string, number>();
/** In-flight deduplication promise for initial `loadAsks()` so Home + Shell never double-fetch (SH4). */
let inflight: { gen: number; who: string; passive: boolean; promise: Promise<void> } | null = null;

const askKey = (runId: string, leg: number): string => `${runId}:${leg}`;

export function getAskDraft(runId: string, leg: number): Record<string, unknown> | undefined {
  return drafts.get(askKey(runId, leg));
}

export function setAskDraft(runId: string, leg: number, values: Record<string, unknown>): void {
  drafts.set(askKey(runId, leg), values);
}

export function clearAskDraft(runId: string, leg: number): void {
  drafts.delete(askKey(runId, leg));
}

/** Clears all drafts for `runId` across any leg (AS13: disappearance / stale deep link). */
export function clearAskDraftsForRun(runId: string): void {
  const prefix = `${runId}:`;
  for (const key of drafts.keys()) {
    if (key.startsWith(prefix)) drafts.delete(key);
  }
}

/** Prunes drafts for asks that are no longer waiting when the full list (`next === null`) is known (AS13). */
function pruneObsoleteDrafts(live: readonly AskItem[]): void {
  if (drafts.size === 0) return;
  const keep = new Set(live.map(a => askKey(a.run.id, a.leg)));
  for (const key of drafts.keys()) {
    if (!keep.has(key)) drafts.delete(key);
  }
}

/** Filters out asks that were removed locally after `readSeq` began. */
function dropRemoved(items: AskItem[], readSeq: number): AskItem[] {
  if (removedAt.size === 0) return items;
  return items.filter(a => {
    const seq = removedAt.get(askKey(a.run.id, a.leg));
    return seq === undefined || seq <= readSeq;
  });
}

/** AS11: badge text, accessible nav label, and ⌘K detail from the shared asks signal. */
export function askBadge(): { badge?: string; ariaLabel: string; findDetail?: string } {
  const list = asksList.value;
  if (list === null || list.length === 0) return { ariaLabel: "Waiting" };
  const more = asksNext.value !== null || list.length > PAGE_LIMIT;
  if (more) return { badge: "50+", ariaLabel: "Waiting, 50 or more", findDetail: "50+ waiting" };
  const n = list.length;
  return { badge: String(n), ariaLabel: `Waiting, ${n}`, findDetail: `${n} waiting` };
}

function sameAsk(a: AskItem, b: AskItem): boolean {
  return a.run.id === b.run.id && a.leg === b.leg && a.asked_at === b.asked_at && a.until === b.until && a.say === b.say && a.about?.id === b.about?.id && a.about?.name === b.about?.name;
}

/** Preserves object identity for unchanged items so focus/selection never flickers on live refresh (LV6). */
function mergeAsks(prev: readonly AskItem[] | null, next: AskItem[]): AskItem[] {
  if (prev === null) return next;
  const byId = new Map(prev.map(a => [a.run.id, a]));
  let changed = prev.length !== next.length;
  const merged = next.map((item, i) => {
    const old = byId.get(item.run.id);
    if (old !== undefined && sameAsk(old, item)) {
      if (prev[i] !== old) changed = true;
      return old;
    }
    changed = true;
    return item;
  });
  return changed ? merged : (prev as AskItem[]);
}

/** Extracts the contract error code from an `Answer` (`network.failed` when offline). */
export function answerError(res: Answer<unknown>): string | undefined {
  if (res.status === 0) return "network.failed";
  return (res.data as { error?: string } | null)?.error;
}

/** AS11: loads the first page (`limit=50`), deduplicated across Home, badge, and Waiting (SH4). */
export function loadAsks(passive = false): Promise<void> {
  const who = me.value?.id;
  if (!who) return Promise.resolve();
  const myGen = gen;
  if (inflight !== null && inflight.gen === myGen && inflight.who === who && (passive || !inflight.passive)) {
    return inflight.promise;
  }
  const readSeq = mutationSeq;
  const promise = (async () => {
    const res = await api<{ asks: AskItem[]; next: string | null }>(`/api/v1/me/asks?limit=${PAGE_LIMIT}`, passive ? { passive: true } : {});
    if (gen !== myGen || me.value?.id !== who) return;
    if (!res.ok || res.data === null) {
      if (!passive) asksError.value = said(answerError(res));
      return;
    }
    const items = dropRemoved(res.data.asks, readSeq);
    loadedPages = 1;
    asksError.value = null;
    asksList.value = mergeAsks(asksList.value, items);
    asksNext.value = res.data.next;
    if (res.data.next === null) pruneObsoleteDrafts(items);
  })().finally(() => {
    if (inflight?.promise === promise) inflight = null;
  });
  inflight = { gen: myGen, who, passive, promise };
  return promise;
}

/** AS12: loads one more page for `/waiting`'s `Load more` button. */
export async function loadMoreAsks(): Promise<string | null> {
  const who = me.value?.id;
  const cursor = asksNext.value;
  if (!who || cursor === null) return null;
  const myGen = gen;
  const readSeq = mutationSeq;
  const res = await api<{ asks: AskItem[]; next: string | null }>(`/api/v1/me/asks?limit=${PAGE_LIMIT}&after=${encodeURIComponent(cursor)}`);
  if (gen !== myGen || me.value?.id !== who) return null;
  if (!res.ok || res.data === null) return said(answerError(res));
  const incoming = dropRemoved(res.data.asks, readSeq);
  const existing = asksList.value ?? [];
  const seen = new Set(existing.map(a => a.run.id));
  const combined = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.run.id)) {
      seen.add(item.run.id);
      combined.push(item);
    }
  }
  mutationSeq++;
  loadedPages = Math.min(MAX_REFRESH_PAGES, loadedPages + 1);
  asksList.value = combined;
  asksNext.value = res.data.next;
  if (res.data.next === null) pruneObsoleteDrafts(combined);
  return null;
}

/** AS5, AS13: loads a single ask for `/waiting/<id>` deep links at any queue depth. */
export async function fetchAskById(id: string, passive = false): Promise<AskItem | null | "unreachable"> {
  const myGen = gen;
  const res = await api<{ ask: AskItem }>(`/api/v1/me/asks/${encodeURIComponent(id)}`, passive ? { passive: true } : {});
  if (gen !== myGen) return "unreachable";
  if (res.status === 0 || res.status >= 500 || res.status === 429 || res.status === 401 || (passive && res.status !== 404 && !res.ok)) {
    return "unreachable";
  }
  if (!res.ok || res.data === null) return null;
  return res.data.ask;
}

/**
 * AS12, AS14: passive live refresh re-reading up to `min(loadedPages, 5)` pages with `X-Atom-Passive: 1`.
 * Never flashes a spinner or clears drafts for still-waiting asks; if an open ask on `/waiting/<id>`
 * disappeared, marks `activeAskGone` without yanking the open view and clears its draft from `drafts`.
 */
export async function refreshAsksPassive(who: string): Promise<void> {
  const myGen = gen;
  if (me.value?.id !== who) return;
  const readSeq = mutationSeq;
  const targetPages = Math.max(1, Math.min(loadedPages, MAX_REFRESH_PAGES));
  const collected: AskItem[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pagesRead = 0;

  for (let p = 0; p < targetPages; p++) {
    const path: string = cursor === null ? `/api/v1/me/asks?limit=${PAGE_LIMIT}` : `/api/v1/me/asks?limit=${PAGE_LIMIT}&after=${encodeURIComponent(cursor)}`;
    const res: Answer<{ asks: AskItem[]; next: string | null }> = await api<{ asks: AskItem[]; next: string | null }>(path, { passive: true });
    if (gen !== myGen || me.value?.id !== who) return;
    if (!res.ok || res.data === null) return;
    pagesRead++;
    for (const item of res.data.asks) {
      if (!seen.has(item.run.id)) {
        seen.add(item.run.id);
        collected.push(item);
      }
    }
    cursor = res.data.next;
    if (cursor === null) break;
  }

  // If `loadMoreAsks()` loaded another page while this refresh ran, keep the higher page count and avoid clobbering.
  const filtered = dropRemoved(collected, readSeq);
  if (loadedPages <= targetPages) {
    loadedPages = Math.max(1, pagesRead);
    asksError.value = null;
    asksList.value = mergeAsks(asksList.value, filtered);
    asksNext.value = cursor;
    if (cursor === null) pruneObsoleteDrafts(filtered);
  }

  // AS14: check whether the currently open ask is still waiting without yanking it.
  const open = activeAsk.value;
  if (open !== null && !activeAskGone.value) {
    const match = filtered.find(a => a.run.id === open.run.id && a.leg === open.leg);
    if (match !== undefined) {
      if (!sameAsk(open, match)) activeAsk.value = match;
      return;
    }
    // If more pages exist (or leg changed), confirm directly via `/me/asks/<id>` before marking gone.
    const checked = await fetchAskById(open.run.id, true);
    if (gen !== myGen || me.value?.id !== who || activeAsk.value?.run.id !== open.run.id || activeAsk.value?.leg !== open.leg) return;
    if (checked === "unreachable") return;
    if (checked === null || checked.leg !== open.leg) {
      clearAskDraftsForRun(open.run.id);
      activeAskGone.value = true;
    } else if (!sameAsk(open, checked)) {
      activeAsk.value = checked;
    }
  }
}

/** AS13, AS14: immediately removes an ask from the shared list signal after `202` or `404`/`409`. */
export function removeAskLocal(runId: string, leg: number, clearDraft = true): void {
  mutationSeq++;
  removedAt.set(askKey(runId, leg), mutationSeq);
  if (removedAt.size > 200) {
    const oldest = removedAt.keys().next().value;
    if (oldest !== undefined) removedAt.delete(oldest);
  }
  if (clearDraft) clearAskDraftsForRun(runId);
  const current = asksList.value;
  if (current === null) return;
  const next = current.filter(a => a.run.id !== runId);
  if (next.length !== current.length) asksList.value = next;
}

/** AS13, SC3: forgets all asks state and in-memory drafts on sign-out or user switch. */
export function forgetAsks(): void {
  gen++;
  mutationSeq++;
  removedAt.clear();
  asksList.value = null;
  asksNext.value = null;
  asksError.value = null;
  activeAsk.value = null;
  activeAskGone.value = false;
  drafts.clear();
  loadedPages = 1;
  inflight = null;
}
