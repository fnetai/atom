// AS11 to AS14 (the-asks.md): lightweight shared asks signals and badge helper for Home and Shell.
// Fetching, deduplication, pagination, deep-link fetch, passive multi-page refresh, and drafts
// live in lazily loaded `asks-more.ts` (SH4).

import { signal } from "@preact/signals";
import type { Answer } from "./api";
import type { HeldCallAction, HeldCallItem, HeldTouch, HeldTouchAtom, HeldTouchDiff, HeldTouchPair } from "./held-title";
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

export const PAGE_LIMIT = 50;

/** AS11: shared list of asks waiting for the signed-in user (Home, badge, Waiting). */
export const asksList = signal<AskItem[] | null>(null);
/** Pagination cursor for `Load more` on `/waiting` (null when all waiting asks are loaded). */
export const asksNext = signal<string | null>(null);
/** Non-null when the initial `/me/asks` load failed (Home stays usable for Atoms & Apps, AS11). */
export const asksError = signal<string | null>(null);
/** Lightweight Waiting badge hint populated by `GET /api/v1/me/home` so Home never fires `/me/asks` on mount (SH4). */
export const homeWaitingHint = signal<{ count: number; more: boolean } | null>(null);
/** Currently open ask on `/waiting/<id>` (populated from list or deep-link `GET /me/asks/<id>`). */
export const activeAsk = signal<AskItem | null>(null);
/** True when the open ask on `/waiting/<id>` disappeared live or returned 404/409 (non-yanking, AS14). */
export const activeAskGone = signal(false);

/** Generation counter incremented on sign-out/user-switch so stale in-flight requests never write back. */
let gen = 0;

/** AS11: badge text, accessible nav label, and ⌘K detail from the shared asks signal (or Home's hint before `/me/asks` loads). */
export function askBadge(): { badge?: string; ariaLabel: string; findDetail?: string } {
  const list = asksList.value;
  if (list !== null) {
    if (list.length === 0) return { ariaLabel: "Waiting" };
    const more = asksNext.value !== null || list.length > PAGE_LIMIT;
    if (more) return { badge: "50+", ariaLabel: "Waiting, 50 or more", findDetail: "50+ waiting" };
    const n = list.length;
    return { badge: String(n), ariaLabel: `Waiting, ${n}`, findDetail: `${n} waiting` };
  }
  const hint = homeWaitingHint.value;
  if (hint === null || hint.count <= 0) return { ariaLabel: "Waiting" };
  if (hint.more || hint.count > PAGE_LIMIT) return { badge: "50+", ariaLabel: "Waiting, 50 or more", findDetail: "50+ waiting" };
  return { badge: String(hint.count), ariaLabel: `Waiting, ${hint.count}`, findDetail: `${hint.count} waiting` };
}

/** Extracts the contract error code from an `Answer` (`network.failed` when offline). */
export function answerError(res: Answer<unknown>): string | undefined {
  if (res.status === 0) return "network.failed";
  return (res.data as { error?: string } | null)?.error;
}

/** AS11: loads the first page (`limit=50`) lazily via `asks-more.ts` (SH4: zero bytes in Home entry). */
export function loadAsks(passive = false): Promise<void> {
  return import("./asks-more").then(m => m.loadAsksImpl(passive));
}

/** Internal generation reader for lazily loaded `asks-more.ts` (SH4). */
export const _asks = {
  PAGE_LIMIT,
  gen: () => gen,
};

/** AS13, SC3: forgets all asks state on sign-out or user switch (drafts cleared via `onSignOutClean`). */
export function forgetAsks(): void {
  gen++;
  asksList.value = null;
  asksNext.value = null;
  asksError.value = null;
  homeWaitingHint.value = null;
  activeAsk.value = null;
  activeAskGone.value = false;
}
