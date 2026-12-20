// AS12 to AS14, SH4: Waiting pagination, deep-link fetch, passive multi-page live refresh, and
// per-tab in-memory drafts — loaded lazily with Waiting, address-routes, and live-sync.

import { syncDocumentTitle } from "./address";
import { api, type Answer } from "./api";
import { activeAsk, activeAskGone, answerError, asksError, asksList, asksNext, _asks, isHeldCall, waitingId, waitingKey, type WaitingItem } from "./asks";
import { onSignOutClean } from "./announce";
import { me } from "./state";
import { said } from "./words";

const MAX_REFRESH_PAGES = 5;

/** In-memory per-tab drafts keyed by `${runId}:${leg}` (AS13: never browser storage; cleared on submit/gone/sign-out). */
const drafts = new Map<string, Record<string, unknown>>();
/** Number of pages currently loaded in `asksList` (capped at 5 on passive refresh, AS12). */
let loadedPages = 1;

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
function pruneObsoleteDrafts(live: readonly WaitingItem[]): void {
  if (drafts.size === 0) return;
  const keep = new Set(live.filter(a => !isHeldCall(a)).map(a => askKey(a.run.id, a.leg)));
  for (const key of drafts.keys()) {
    if (!keep.has(key)) drafts.delete(key);
  }
}

_asks.setHooks({
  onFirstPage(items, done) {
    loadedPages = 1;
    if (done) pruneObsoleteDrafts(items);
  },
});

onSignOutClean(() => {
  drafts.clear();
  loadedPages = 1;
});

/** AS12: loads one more page for `/waiting`'s `Load more` button. */
export async function loadMoreAsks(): Promise<string | null> {
  const who = me.value?.id;
  const cursor = asksNext.value;
  if (!who || cursor === null) return null;
  const myGen = _asks.gen();
  const readSeq = _asks.seq();
  const res = await api<{ asks: WaitingItem[]; next: string | null }>(`/api/v1/me/asks?limit=${_asks.PAGE_LIMIT}&after=${encodeURIComponent(cursor)}`);
  if (_asks.gen() !== myGen || me.value?.id !== who) return null;
  if (!res.ok || res.data === null) return said(answerError(res));
  const incoming = _asks.dropRemoved(res.data.asks, readSeq);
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
  _asks.bumpSeq();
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
  const readSeq = _asks.seq();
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
      const id = waitingId(item);
      if (!seen.has(id)) {
        seen.add(id);
        collected.push(item);
      }
    }
    cursor = res.data.next;
    if (cursor === null) break;
  }

  // If `loadMoreAsks()` loaded another page while this refresh ran, keep the higher page count and avoid clobbering.
  const filtered = _asks.dropRemoved(collected, readSeq);
  if (loadedPages <= targetPages) {
    loadedPages = Math.max(1, pagesRead);
    asksError.value = null;
    asksList.value = _asks.mergeAsks(asksList.value, filtered);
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
      if (!_asks.sameAsk(open, match)) {
        activeAsk.value = match;
        syncDocumentTitle();
      }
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
    } else if (!_asks.sameAsk(open, checked)) {
      activeAsk.value = checked;
      syncDocumentTitle();
    }
  }
}

/** AS13, AS14: immediately removes a flow ask from the shared list signal after `202` or `404`/`409`. */
export function removeAskLocal(runId: string, leg: number, clearDraft = true): void {
  _asks.markRemoved(askKey(runId, leg));
  if (clearDraft) clearAskDraftsForRun(runId);
  const current = asksList.value;
  if (current === null) return;
  const next = current.filter(a => isHeldCall(a) || a.run.id !== runId);
  if (next.length !== current.length) asksList.value = next;
}

/** AG14: immediately removes one held call from the shared list signal after allow/refuse/stale/ended. */
export function removeHeldCallLocal(id: string): void {
  _asks.markRemoved(`hc:${id}`);
  const current = asksList.value;
  if (current === null) return;
  const next = current.filter(a => !isHeldCall(a) || a.id !== id);
  if (next.length !== current.length) asksList.value = next;
}

/** AG14: immediately removes all waiting held calls of one agent (after Don't Allow All or Stop agent). */
export function removeAgentCallsLocal(agentId: string): void {
  _asks.markRemoved(`agent:${agentId}`);
  const current = asksList.value;
  if (current === null) return;
  const next = current.filter(a => !isHeldCall(a) || a.agent.id !== agentId);
  if (next.length !== current.length) asksList.value = next;
}
