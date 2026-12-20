// AS11 to AS14 (the-asks.md): shared asks state and single coalesced `/api/v1/me/asks?limit=50`
// loader (keeping Home within SH4's 4-request ceiling). Pagination, deep-link fetch, passive
// multi-page refresh, and drafts live in lazily loaded `asks-more.ts`.

import { signal } from "@preact/signals";
import { api, type Answer } from "./api";
import type { HeldCallAction, HeldCallItem, HeldTouch, HeldTouchAtom, HeldTouchDiff, HeldTouchPair } from "./held-copy";
import { me } from "./state";
import { NETWORK_FAILED, SESSION_ENDED } from "./common-words";
export { askAttribution, askRowTime } from "./when";
export type { HeldCallAction, HeldCallItem, HeldTouch, HeldTouchAtom, HeldTouchDiff, HeldTouchPair };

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

export interface FlowAskItem {
  kind?: "ask";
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

export type WaitingItem = FlowAskItem | HeldCallItem;
export type AskItem = WaitingItem;

export function isHeldCall(item: WaitingItem): item is HeldCallItem {
  return item.kind === "held_call";
}

export function waitingId(item: WaitingItem): string {
  return isHeldCall(item) ? item.id : item.run.id;
}

export function waitingKey(item: WaitingItem): string {
  return isHeldCall(item) ? `hc:${item.id}` : `${item.run.id}:${item.leg}`;
}

export interface AskIssue {
  path: string;
  code: string;
}

const PAGE_LIMIT = 50;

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

/** Generation counter incremented on sign-out/user-switch so stale in-flight requests never write back. */
let gen = 0;
/** Monotonic sequence for local mutations (`removeAskLocal`, `loadMoreAsks`) so older reads cannot resurrect removed asks. */
let mutationSeq = 0;
/** Recently removed `${runId}:${leg}` keys with their `mutationSeq`, preventing stale in-flight reads from resurrecting them. */
const removedAt = new Map<string, number>();
/** In-flight deduplication promise for initial `loadAsks()` so Home + Shell never double-fetch (SH4). */
let inflight: { gen: number; who: string; passive: boolean; promise: Promise<void> } | null = null;
let hooks: { onFirstPage: (items: readonly AskItem[], done: boolean) => void } | null = null;

/** Filters out items that were removed locally after `readSeq` began. */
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

/** AS11: badge text, accessible nav label, and ⌘K detail from the shared asks signal. */
export function askBadge(): { badge?: string; ariaLabel: string; findDetail?: string } {
  const list = asksList.value;
  if (list === null || list.length === 0) return { ariaLabel: "Waiting" };
  const more = asksNext.value !== null || list.length > PAGE_LIMIT;
  if (more) return { badge: "50+", ariaLabel: "Waiting, 50 or more", findDetail: "50+ waiting" };
  const n = list.length;
  return { badge: String(n), ariaLabel: `Waiting, ${n}`, findDetail: `${n} waiting` };
}

function sameAsk(a: WaitingItem, b: WaitingItem): boolean {
  if (isHeldCall(a) || isHeldCall(b)) {
    return isHeldCall(a) && isHeldCall(b) && a.id === b.id && a.until === b.until && a.agent.name === b.agent.name && a.reason === b.reason && JSON.stringify(a.touch) === JSON.stringify(b.touch);
  }
  return a.run.id === b.run.id && a.leg === b.leg && a.asked_at === b.asked_at && a.until === b.until && a.say === b.say && a.about?.id === b.about?.id && a.about?.name === b.about?.name;
}

/** Preserves object identity for unchanged items so focus/selection never flickers on live refresh (LV6). */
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
    changed = true;
    return item;
  });
  return changed ? merged : (prev as WaitingItem[]);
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
      if (!passive) {
        const code = answerError(res);
        if (code === "network.failed") asksError.value = NETWORK_FAILED;
        else if (code === "session.ended") asksError.value = SESSION_ENDED;
        else {
          const { said } = await import("./words");
          if (gen === myGen && me.value?.id === who) asksError.value = said(code);
        }
      }
      return;
    }
    const items = dropRemoved(res.data.asks, readSeq);
    asksError.value = null;
    asksList.value = mergeAsks(asksList.value, items);
    asksNext.value = res.data.next;
    hooks?.onFirstPage(items, res.data.next === null);
  })().finally(() => {
    if (inflight?.promise === promise) inflight = null;
  });
  inflight = { gen: myGen, who, passive, promise };
  return promise;
}

/** Internal bridge for lazily loaded `asks-more.ts` (SH4). */
export const _asks = {
  PAGE_LIMIT,
  gen: () => gen,
  seq: () => mutationSeq,
  bumpSeq: () => ++mutationSeq,
  markRemoved(key: string) {
    mutationSeq++;
    removedAt.set(key, mutationSeq);
    if (removedAt.size > 200) {
      const oldest = removedAt.keys().next().value;
      if (oldest !== undefined) removedAt.delete(oldest);
    }
  },
  dropRemoved,
  sameAsk,
  mergeAsks,
  setHooks(h: { onFirstPage: (items: readonly AskItem[], done: boolean) => void }) {
    hooks = h;
  },
};

/** AS13, SC3: forgets all asks state on sign-out or user switch (drafts cleared via `onSignOutClean`). */
export function forgetAsks(): void {
  gen++;
  mutationSeq++;
  removedAt.clear();
  asksList.value = null;
  asksNext.value = null;
  asksError.value = null;
  activeAsk.value = null;
  activeAskGone.value = false;
  inflight = null;
}
