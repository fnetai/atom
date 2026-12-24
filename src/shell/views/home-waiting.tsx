// Part 6b (H7, H9, AS11, AG14): Home's "Waiting for you" section, lazily loaded only when
// waiting items (or a waiting-section failure) are present so Home's entry chunk stays lean (SH4).

import type { RefObject } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { announce, plainShown } from "../announce";
import { askRowTime, isHeldCall, waitingId, type HeldCallItem, type WaitingItem } from "../asks";
import { NETWORK_FAILED, SESSION_ENDED } from "../common-words";
import { submitHeldCallAnswer } from "../held-answer";
import { HELD_DONT_ALLOW, heldAtomLabel, heldCallPrimaryLabel, heldCallSentenceParts, heldCallSubline, heldDeleteConsequence } from "../held-copy";
import { remoteSignOut } from "../session";
import { AgentIcon, Banner, Button, Chevron, List, Section } from "../ui/components";
import { columns } from "../ui/layout";
import { AskRow } from "./ask-row";

export interface HomeWaitingPart {
  status: "loading" | "loaded" | "failed";
  asks: WaitingItem[];
  more: boolean;
  error: string | null;
}

interface SettledRow {
  ask: HeldCallItem;
  text: string;
  tone: "info" | "failure";
  minHeightRem: number;
  sticky: boolean;
}

/** Delay before removing a cleanly answered inline row so a fast double-tap cannot hit the next row's button (H7). */
const INLINE_SETTLE_MS = 650;

const iso = (s: string) => <bdi dir="auto">{plainShown(s)}</bdi>;

function heldSub(a: HeldCallItem, d?: string | null) {
  const t = a.touch;
  if (a.action === "move" && t.to) return <>to “{iso(heldAtomLabel(t.to, d))}”</>;
  if (a.action === "create" && t.parent) return <>in “{iso(heldAtomLabel(t.parent, d))}”</>;
  const s = heldCallSubline(a, d);
  return s ? iso(s) : null;
}

export function HomeWaitingSection({
  part,
  directory,
  waitingRef,
  pointerDownRef,
  onRetry,
  onRefresh,
  onDropLocal,
}: {
  part: HomeWaitingPart;
  directory: string | null;
  waitingRef: RefObject<HTMLDivElement | null>;
  pointerDownRef: RefObject<boolean>;
  onRetry: () => void;
  onRefresh: () => void;
  onDropLocal: (id: string) => void;
}) {
  const mountedRef = useRef(true);
  const inlineBusyRef = useRef(false);
  const settledTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [inlineBusy, setInlineBusy] = useState<{ id: string; choice: "allow" | "refuse" } | null>(null);
  const [inlineErr, setInlineErr] = useState<string | null>(null);
  const [settledRows, setSettledRows] = useState<Record<string, SettledRow>>({});
  const settledRowsRef = useRef<Record<string, SettledRow>>({});
  settledRowsRef.current = settledRows;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of settledTimersRef.current.values()) clearTimeout(timer);
      settledTimersRef.current.clear();
    };
  }, []);

  const dismissSettledRow = useCallback((id: string) => {
    const prevTimer = settledTimersRef.current.get(id);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      settledTimersRef.current.delete(id);
    }
    setSettledRows(prev => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    onDropLocal(id);
    onRefresh();
  }, [onDropLocal, onRefresh]);

  const settleRowInPlace = useCallback((ask: HeldCallItem, text: string, tone: "info" | "failure", sticky: boolean) => {
    const id = ask.id;
    const rowEl = waitingRef.current?.querySelector<HTMLElement>(`[data-held-row="${CSS.escape(id)}"]`);
    const rootFontSize = typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 : 16;
    const minHeightRem = rowEl ? Number((rowEl.offsetHeight / rootFontSize).toFixed(3)) : 0;
    setSettledRows(prev => ({
      ...prev,
      [id]: { ask, text, tone, minHeightRem, sticky },
    }));
    if (!sticky) {
      const existing = settledTimersRef.current.get(id);
      if (existing !== undefined) clearTimeout(existing);
      const timer = setTimeout(() => {
        settledTimersRef.current.delete(id);
        if (!mountedRef.current) return;
        const finishRemove = () => {
          if (!mountedRef.current) return;
          if (pointerDownRef.current) {
            // H9: wait until finger/pointer is released before collapsing the settled slot.
            const waitRelease = () => {
              window.removeEventListener("pointerup", waitRelease, true);
              window.removeEventListener("pointercancel", waitRelease, true);
              setTimeout(() => finishRemove(), 0);
            };
            window.addEventListener("pointerup", waitRelease, true);
            window.addEventListener("pointercancel", waitRelease, true);
            return;
          }
          dismissSettledRow(id);
        };
        finishRemove();
      }, INLINE_SETTLE_MS);
      settledTimersRef.current.set(id, timer);
    }
  }, [dismissSettledRow, pointerDownRef, waitingRef]);

  const handleInlineHeldAction = async (item: HeldCallItem, choice: "allow" | "refuse") => {
    if (inlineBusyRef.current) return;
    if (item.id in settledRowsRef.current) return;
    if (choice === "allow" && item.needs_proof) {
      // Proof-required deletes open the Waiting detail screen for passkey/password confirmation (H7).
      go({ place: "waiting", id: item.id }, {}, true, !columns.value ? "down" : null);
      return;
    }
    inlineBusyRef.current = true;
    setInlineErr(null);
    setInlineBusy({ id: item.id, choice });
    try {
      const outcome = await submitHeldCallAnswer(item.id, choice);
      if (!mountedRef.current || outcome === null) return;

      if (outcome.kind === "allowed") {
        settleRowInPlace(item, "Allowed.", "info", false);
        announce("Allowed.");
        onRefresh();
        return;
      }
      if (outcome.kind === "refused") {
        settleRowInPlace(item, "You didn’t allow it.", "info", false);
        announce("You didn’t allow it.");
        onRefresh();
        return;
      }
      if (outcome.kind === "session_ended") {
        remoteSignOut();
        return;
      }
      if (outcome.kind === "needs_proof") {
        go({ place: "waiting", id: item.id }, {}, true, !columns.value ? "down" : null);
        return;
      }
      if (outcome.kind === "gone") {
        // H7: answered elsewhere meanwhile — keep the row's slot calmly in place without jumping under the finger.
        settleRowInPlace(item, "This request is no longer waiting.", "info", true);
        announce("This request is no longer waiting.");
        onRefresh();
        return;
      }
      const { said } = await import("../words");
      if (!mountedRef.current) return;
      if (outcome.kind === "stale") {
        const msg = said("held_call.stale");
        settleRowInPlace(item, msg, "info", true);
        announce(msg);
        onRefresh();
        return;
      }
      if (outcome.kind === "failed") {
        const msg = said(outcome.failure);
        settleRowInPlace(item, msg, "failure", true);
        announce(msg);
        onRefresh();
        return;
      }
      setInlineErr(outcome.code === "network.failed" ? NETWORK_FAILED : outcome.code === "session.ended" ? SESSION_ENDED : said(outcome.code));
    } finally {
      inlineBusyRef.current = false;
      if (mountedRef.current) setInlineBusy(null);
    }
  };

  // Preserve any currently settling/sticky row in place even after a background refresh drops it (H7).
  const incomingIds = new Set(part.asks.map(waitingId));
  const keptSettled: WaitingItem[] = Object.values(settledRows)
    .filter(s => !incomingIds.has(s.ask.id))
    .map(s => s.ask);
  const shownAsks = keptSettled.length > 0 ? [...keptSettled, ...part.asks] : part.asks;

  if (part.status !== "failed" && shownAsks.length === 0) return null;

  return (
    <Section
      id="waiting-heading"
      title="Waiting for you"
      action={part.more ? { label: "See all", onClick: () => go({ place: "waiting", id: null }) } : undefined}
    >
      {inlineErr ? <Banner tone="failure">{inlineErr}</Banner> : null}
      {part.status === "failed" ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: onRetry }}>
          {part.error ?? NETWORK_FAILED}
        </Banner>
      ) : (
        <List labelledby="waiting-heading" inset>
          {shownAsks.map(ask => {
            const id = waitingId(ask);
            if (!isHeldCall(ask)) {
              return (
                <AskRow
                  key={id}
                  ask={ask}
                  onClick={() => go({ place: "waiting", id }, {}, true, !columns.value ? "down" : null)}
                />
              );
            }
            const settled = settledRows[ask.id];
            if (settled !== undefined) {
              return (
                <li
                  class="home-held-item"
                  key={id}
                  data-held-row={ask.id}
                  data-held-settled="1"
                  style={settled.minHeightRem > 0 ? { minHeight: `${settled.minHeightRem}rem` } : undefined}
                >
                  <div class={settled.tone === "failure" ? "home-held-settled failure" : "home-held-settled"} role="status">
                    <p class="home-held-settled-text">{settled.text}</p>
                    {settled.sticky ? (
                      <Button kind="quiet" onClick={() => dismissSettledRow(ask.id)}>
                        Dismiss
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            }
            const p = heldCallSentenceParts(ask, directory);
            const sub = heldSub(ask, directory);
            const time = askRowTime({ asked_at: ask.held_at, until: ask.until });
            const rowBusy = inlineBusy !== null && inlineBusy.id === ask.id;
            return (
              <li class="home-held-item" key={id} data-held-row={ask.id}>
                <button
                  class="row ask-row"
                  type="button"
                  data-live-id={id}
                  onClick={() => go({ place: "waiting", id }, {}, true, !columns.value ? "down" : null)}
                >
                  <AgentIcon kind />
                  <span class="row-text">
                    <span class="ask-row-say">
                      {iso(p.who)} {p.verb} {p.target !== undefined ? <>“{iso(p.target)}”</> : p.fallback}
                    </span>
                    <span class="row-detail">
                      {sub}
                      {sub && time ? " · " : ""}
                      {time ? <span class="ask-row-time">{time}</span> : null}
                    </span>
                  </span>
                  <Chevron />
                </button>
                {ask.action === "delete" ? <p class="home-held-consequence">{heldDeleteConsequence(ask)}</p> : null}
                <div class="home-held-actions">
                  <Button
                    kind={ask.needs_proof ? "danger" : "primary"}
                    busy={rowBusy && inlineBusy?.choice === "allow"}
                    disabled={rowBusy && inlineBusy?.choice !== "allow"}
                    onClick={() => void handleInlineHeldAction(ask, "allow")}
                  >
                    {heldCallPrimaryLabel(ask)}
                  </Button>
                  <Button
                    kind="plain"
                    busy={rowBusy && inlineBusy?.choice === "refuse"}
                    disabled={rowBusy && inlineBusy?.choice !== "refuse"}
                    onClick={() => void handleInlineHeldAction(ask, "refuse")}
                  >
                    {HELD_DONT_ALLOW}
                  </Button>
                </div>
              </li>
            );
          })}
        </List>
      )}
    </Section>
  );
}
