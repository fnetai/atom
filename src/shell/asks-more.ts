// AS12 to AS14, SH4: Waiting loader, pagination, deep-link fetch, passive multi-page live refresh,
// and per-tab in-memory drafts — loaded lazily with Waiting, address-routes, and live-sync.

import { syncDocumentTitle } from "./address";
import { onSignOutClean } from "./announce";
import { api, type Answer } from "./api";
import {
  activeAsk,
  activeAskGone,
  answerError,
  asksError,
  asksList,
  asksNext,
  homeWaitingHint,
  isHeldCall,
  waitingId,
  waitingKey,
  _asks,
  type AskItem,
  type HeldCallItem,
  type WaitingItem,
} from "./asks";
import { NETWORK_FAILED, SESSION_ENDED } from "./common-words";
import { me } from "./state";
import { said } from "./words";

const MAX_REFRESH_PAGES = 5;

/** In-memory per-tab drafts keyed by `${runId}:${leg}` (AS13: never browser storage; cleared on submit/gone/sign-out). */
const drafts = new Map<string, Record<string, unknown>>();
/** Number of pages currently loaded in `asksList` (capped at 5 on passive refresh, AS12). */
let loadedPages = 1;
/** Monotonic sequence for local mutations so older in-flight reads cannot resurrect removed items. */
let mutationSeq = 0;
/** Recently removed keys with their `mutationSeq`, preventing stale in-flight reads from resurrecting them. */
const removedAt = new Map<string, number>();
/** In-flight deduplication promise for initial `loadAsksImpl()`. */
let inflight: { gen: number; who: string; passive: boolean; promise: Promise<void> } | null = null;

const askKey = (runId: string, leg: number): string => `${runId}:${leg}`;

function markRemoved(key: string): void {
  mutationSeq++;
  removedAt.set(key, mutationSeq);
  if (removedAt.size > 200) {
    const oldest = removedAt.keys().next().value;
    if (oldest !== undefined) removedAt.delete(oldest);
  }
}

function dropRemoved(items: WaitingItem[], readSeq: number): WaitingItem[] {
  if (removedAt.size === 0) return items;
  return items.filter(a => {
    const seq = removedAt.get(waitingKey(a));
    if (seq !== undefined && seq > readSeq) return false;
    if (isHeldCall(a)) {
      const agSeq = removedAt.get(`agent:${a.agent.id}`);
      if (agSeq !== undefined && agSeq > readSeq) return false;
    }
    return true;
  });
}

function heldCallCoreEqual(a: HeldCallItem, b: HeldCallItem): boolean {
  if (a.id !== b.id || a.until !== b.until || a.agent.name !== b.agent.name || a.reason !== b.reason) return false;
  const aFull = a.touch.request !== undefined;
  const bFull = b.touch.request !== undefined;
  if (aFull === bFull) return JSON.stringify(a.touch) === JSON.stringify(b.touch);
  const ta = a.touch;
  const tb = b.touch;
  return (
    ta.copy === tb.copy &&
    ta.name === tb.name &&
    ta.type === tb.type &&
    ta.has_config === tb.has_config &&
    ta.urn === tb.urn &&
    ta.descendants === tb.descendants &&
    ta.descendants_more === tb.descendants_more &&
    ta.descendants_hidden === tb.descendants_hidden &&
    ta.descendants_uncounted === tb.descendants_uncounted &&
    ta.flow === tb.flow &&
    ta.version === tb.version &&
    ta.entry === tb.entry &&
    ta.request_method === tb.request_method &&
    ta.request_host === tb.request_host &&
    ta.request_pathname === tb.request_pathname &&
    ta.run_id === tb.run_id &&
    ta.path_more === tb.path_more &&
    ta.from_path_more === tb.from_path_more &&
    ta.to_path_more === tb.to_path_more &&
    ta.source_path_more === tb.source_path_more &&
    JSON.stringify(ta.atom) === JSON.stringify(tb.atom) &&
    JSON.stringify(ta.parent) === JSON.stringify(tb.parent) &&
    JSON.stringify(ta.source) === JSON.stringify(tb.source) &&
    JSON.stringify(ta.from) === JSON.stringify(tb.from) &&
    JSON.stringify(ta.to) === JSON.stringify(tb.to) &&
    JSON.stringify(ta.path) === JSON.stringify(tb.path) &&
    JSON.stringify(ta.from_path) === JSON.stringify(tb.from_path) &&
    JSON.stringify(ta.to_path) === JSON.stringify(tb.to_path) &&
    JSON.stringify(ta.source_path) === JSON.stringify(tb.source_path)
  );
}

function sameAsk(a: WaitingItem, b: WaitingItem): boolean {
  if (isHeldCall(a) || isHeldCall(b)) {
    return isHeldCall(a) && isHeldCall(b) && heldCallCoreEqual(a, b);
  }
  return (
    a.run.id === b.run.id &&
    a.leg === b.leg &&
    a.asked_at === b.asked_at &&
    a.until === b.until &&
    a.say === b.say &&
    a.about?.id === b.about?.id &&
    a.about?.name === b.about?.name
  );
}

/** Preserves object identity for unchanged items (and never overwrites a full held call with a shortened list item). */
function mergeAsks(prev: readonly WaitingItem[] | null, next: WaitingItem[]): WaitingItem[] {
  if (prev === null) return next;
  const byId = new Map(prev.map(a => [waitingId(a), a]));
  let changed = prev.length !== next.length;
  const merged = next.map((item, i) => {
    const old = byId.get(waitingId(item));
    if (old !== undefined && sameAsk(old, item)) {
      if (prev[i] !== old) changed = true;
      return old;
    }
    if (old !== undefined && isHeldCall(old) && isHeldCall(item) && old.touch.request !== undefined && item.touch.request === undefined) {
      if (prev[i] !== old) changed = true;
      return old;
    }
    changed = true;
    return item;
  });
  return changed ? merged : (prev as WaitingItem[]);
}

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
function pruneObsoleteDrafts(live: readonly WaitingItem[]): void {
  if (drafts.size === 0) return;
  const keep = new Set(live.filter(a => !isHeldCall(a)).map(a => askKey(a.run.id, a.leg)));
  for (const key of drafts.keys()) {
    if (!keep.has(key)) drafts.delete(key);
  }
}

onSignOutClean(() => {
  drafts.clear();
  loadedPages = 1;
  mutationSeq++;
  removedAt.clear();
  inflight = null;
});

/** AS11: loads the first page (`limit=50`), deduplicated across Waiting and live refresh. */
export function loadAsksImpl(passive = false): Promise<void> {
  const who = me.value?.id;
  if (!who) return Promise.resolve();
  const myGen = _asks.gen();
  if (inflight !== null && inflight.gen === myGen && inflight.who === who && (passive || !inflight.passive)) {
    return inflight.promise;
  }
  const readSeq = mutationSeq;
  const promise = (async () => {
    const res = await api<{ asks: AskItem[]; next: string | null }>(`/api/v1/me/asks?limit=${_asks.PAGE_LIMIT}`, passive ? { passive: true } : {});
    if (_asks.gen() !== myGen || me.value?.id !== who) return;
    if (!res.ok || res.data === null) {
      if (!passive) {
        const code = answerError(res);
        if (code === "network.failed") asksError.value = NETWORK_FAILED;
        else if (code === "session.ended") asksError.value = SESSION_ENDED;
        else asksError.value = said(code);
      }
      return;
    }
    const items = dropRemoved(res.data.asks, readSeq);
    asksError.value = null;
    asksList.value = mergeAsks(asksList.value, items);
    asksNext.value = res.data.next;
    homeWaitingHint.value = null;
    loadedPages = 1;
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
  const myGen = _asks.gen();
  const readSeq = mutationSeq;
  const res = await api<{ asks: WaitingItem[]; next: string | null }>(`/api/v1/me/asks?limit=${_asks.PAGE_LIMIT}&after=${encodeURIComponent(cursor)}`);
  if (_asks.gen() !== myGen || me.value?.id !== who) return null;
  if (!res.ok || res.data === null) return said(answerError(res));
  const incoming = dropRemoved(res.data.asks, readSeq);
  const existing = asksList.value ?? [];
  const seen = new Set(existing.map(waitingId));
  const combined = [...existing];
  for (const item of incoming) {
    const id = waitingId(item);
    if (!seen.has(id)) {
      seen.add(id);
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

/** AS5, AS13, AG14: loads a single ask or held call for `/waiting/<id>` deep links at any queue depth. */
export async function fetchAskById(id: string, passive = false): Promise<WaitingItem | null | "unreachable"> {
  const myGen = _asks.gen();
  const res = await api<{ ask: WaitingItem }>(`/api/v1/me/asks/${encodeURIComponent(id)}`, passive ? { passive: true } : {});
  if (_asks.gen() !== myGen) return "unreachable";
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
  const myGen = _asks.gen();
  if (me.value?.id !== who) return;
  const readSeq = mutationSeq;
  const targetPages = Math.max(1, Math.min(loadedPages, MAX_REFRESH_PAGES));
  const collected: WaitingItem[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pagesRead = 0;

  for (let p = 0; p < targetPages; p++) {
    const path: string = cursor === null ? `/api/v1/me/asks?limit=${_asks.PAGE_LIMIT}` : `/api/v1/me/asks?limit=${_asks.PAGE_LIMIT}&after=${encodeURIComponent(cursor)}`;
    const res: Answer<{ asks: WaitingItem[]; next: string | null }> = await api<{ asks: WaitingItem[]; next: string | null }>(path, { passive: true });
    if (_asks.gen() !== myGen || me.value?.id !== who) return;
    if (!res.ok || res.data === null) return;
    pagesRead++;
    for (const item of res.data.asks) {
      const key = waitingKey(item);
      if (!seen.has(key)) {
        seen.add(key);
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

  // AS14, AG14: check whether the currently open item is still waiting without yanking it.
  const open = activeAsk.value;
  if (open !== null && !activeAskGone.value) {
    const openKey = waitingKey(open);
    const openId = waitingId(open);
    const match = filtered.find(a => waitingKey(a) === openKey);
    if (match !== undefined) {
      if (!sameAsk(open, match)) {
        activeAsk.value = match;
        syncDocumentTitle();
      }
      return;
    }
    // If the list holds a newer leg of the same run, the open leg has ended immediately without a lookup.
    if (!isHeldCall(open) && filtered.some(a => !isHeldCall(a) && a.run.id === open.run.id && a.leg !== open.leg)) {
      clearAskDraftsForRun(open.run.id);
      activeAskGone.value = true;
      return;
    }
    // If more pages exist (or leg changed), confirm directly via `/me/asks/<id>` before marking gone.
    const checked = await fetchAskById(openId, true);
    if (_asks.gen() !== myGen || me.value?.id !== who) return;
    const currentOpen = activeAsk.value;
    if (currentOpen === null || waitingKey(currentOpen) !== openKey) return;
    if (checked === "unreachable") return;
    if (checked === null || waitingKey(checked) !== openKey) {
      if (!isHeldCall(open)) clearAskDraftsForRun(open.run.id);
      activeAskGone.value = true;
    } else if (!sameAsk(open, checked)) {
      activeAsk.value = checked;
      syncDocumentTitle();
    }
  }
}

/** AG14: immediately removes one held call from the shared list signal after allow/refuse/stale/ended. */
export function removeHeldCallLocal(id: string): void {
  markRemoved(`hc:${id}`);
  const current = asksList.value;
  if (current !== null) {
    const next = current.filter(a => !isHeldCall(a) || a.id !== id);
    if (next.length !== current.length) asksList.value = next;
  }
  const hint = homeWaitingHint.value;
  if (hint !== null && !hint.more && hint.count > 0) {
    homeWaitingHint.value = { count: Math.max(0, hint.count - 1), more: false };
  }
}

/** AS13, AS14: immediately removes a flow ask from the shared list signal after `202` or `404`/`409`. */
export function removeAskLocal(runId: string, leg: number, clearDraft = true): void {
  markRemoved(askKey(runId, leg));
  if (clearDraft) clearAskDraftsForRun(runId);
  const current = asksList.value;
  if (current === null) return;
  const next = current.filter(a => isHeldCall(a) || a.run.id !== runId || a.leg !== leg);
  if (next.length !== current.length) asksList.value = next;
}

/** AG14: immediately removes all waiting held calls of one agent (after Don't Allow All or Stop agent). */
export function removeAgentCallsLocal(agentId: string): void {
  markRemoved(`agent:${agentId}`);
  const current = asksList.value;
  if (current === null) return;
  const next = current.filter(a => !isHeldCall(a) || a.agent.id !== agentId);
  if (next.length !== current.length) asksList.value = next;
}
