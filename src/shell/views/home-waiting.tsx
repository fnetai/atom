// Part 6b (UX4, UX12, AS11, AG14, LV6): Home's "Waiting for you" section, lazily loaded only when
// waiting items are present so Home's entry chunk stays lean (SH4).

import type { RefObject } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { agentShown } from "../../shared/agent-shown";
import { go } from "../address";
import { announce } from "../announce";
import { isHeldCall, waitingId, type HeldCallItem, type WaitingItem } from "../asks";
import { NETWORK_FAILED, SESSION_ENDED } from "../common-words";
import { submitHeldCallAnswer } from "../held-answer";
import { ANSWER_SETTLE_MS, isAnswerGuarded, noteAnswerGiven, resetAnswerGuard, useGlobalAnswerGuard, useListShiftGuard } from "../answer-guard";
import { HELD_DONT_ALLOW, heldCallSentence } from "../held-copy";
import { focusViewTitle } from "../live";
import { remoteSignOut } from "../session";
import { Banner, Button, List, Section } from "../ui/components";
import { columns } from "../ui/layout";
import { AskRow } from "./ask-row";

export interface HomeWaitingPart {
  asks: WaitingItem[];
  more: boolean;
}

interface SettledRow {
  ask: HeldCallItem;
  index: number;
  text: string;
  tone: "info" | "failure";
  minHeightRem: number;
  sticky: boolean;
}

export function HomeWaitingSection({
  part,
  directory,
  waitingRef,
  pointerDownRef,
  onRefresh,
  onDropLocal,
}: {
  part: HomeWaitingPart;
  directory: string | null;
  waitingRef: RefObject<HTMLDivElement | null>;
  pointerDownRef: RefObject<boolean>;
  onRefresh: () => void;
  onDropLocal: (id: string) => void;
}) {
  const mountedRef = useRef(true);
  const inlineBusyRef = useRef(false);
  const settledTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const releaseCleanupsRef = useRef<Set<() => void>>(new Set());
  const [inlineBusy, setInlineBusy] = useState<{ id: string; choice: "refuse" } | null>(null);
  const [inlineErr, setInlineErr] = useState<string | null>(null);
  const [settledRows, setSettledRows] = useState<Record<string, SettledRow>>({});
  const settledRowsRef = useRef<Record<string, SettledRow>>({});
  settledRowsRef.current = settledRows;
  const globalGuarded = useGlobalAnswerGuard();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of settledTimersRef.current.values()) clearTimeout(timer);
      settledTimersRef.current.clear();
      for (const cleanup of releaseCleanupsRef.current) cleanup();
      releaseCleanupsRef.current.clear();
    };
  }, []);

  const dismissSettledRow = useCallback((id: string) => {
    const prevTimer = settledTimersRef.current.get(id);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      settledTimersRef.current.delete(id);
    }
    const host = waitingRef.current;
    const rowEl = host?.querySelector<HTMLElement>(`[data-held-row="${CSS.escape(id)}"]`) ?? null;
    const active = document.activeElement;
    const shouldRecoverFocus =
      (rowEl !== null && active !== null && rowEl.contains(active)) ||
      active === document.body ||
      active === document.documentElement;
    let fallbackTargetId: string | null = null;
    if (shouldRecoverFocus && host !== null) {
      const items = [...host.querySelectorAll<HTMLElement>("li")];
      const idx = rowEl !== null ? items.indexOf(rowEl) : -1;
      const ordered = idx >= 0 ? [...items.slice(idx + 1), ...items.slice(0, idx).reverse()] : items;
      for (const li of ordered) {
        const nextRow = li.querySelector<HTMLElement>("button.row[data-live-id]");
        if (nextRow?.dataset.liveId) {
          fallbackTargetId = nextRow.dataset.liveId;
          break;
        }
      }
    }
    setSettledRows(prev => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    onDropLocal(id);
    onRefresh();
    if (shouldRecoverFocus) {
      requestAnimationFrame(() => {
        if (!mountedRef.current) return;
        const cur = document.activeElement;
        if (cur !== null && cur !== document.body && cur !== document.documentElement && cur.isConnected) return;
        const nextEl =
          (fallbackTargetId !== null
            ? waitingRef.current?.querySelector<HTMLElement>(`button.row[data-live-id="${CSS.escape(fallbackTargetId)}"]`)
            : null) ?? waitingRef.current?.querySelector<HTMLElement>("button.row[data-live-id]");
        if (nextEl !== null && nextEl !== undefined) nextEl.focus({ preventScroll: true });
        else focusViewTitle();
      });
    }
  }, [onDropLocal, onRefresh, waitingRef]);

  const settleRowInPlace = useCallback((ask: HeldCallItem, index: number, text: string, tone: "info" | "failure", sticky: boolean) => {
    const id = ask.id;
    const rowEl = waitingRef.current?.querySelector<HTMLElement>(`[data-held-row="${CSS.escape(id)}"]`);
    const hadFocus = rowEl !== null && rowEl !== undefined && document.activeElement !== null && rowEl.contains(document.activeElement);
    const rootFontSize = typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 : 16;
    const minHeightRem = rowEl ? Number((rowEl.offsetHeight / rootFontSize).toFixed(3)) : 0;
    setSettledRows(prev => ({
      ...prev,
      [id]: { ask, index, text, tone, minHeightRem, sticky },
    }));
    if (hadFocus) {
      // UX4: keep focus inside the settled row (Dismiss button when sticky, else status container) instead of dropping to document.body.
      requestAnimationFrame(() => {
        if (!mountedRef.current) return;
        const settledRow = waitingRef.current?.querySelector<HTMLElement>(`[data-held-row="${CSS.escape(id)}"]`);
        const focusEl = sticky
          ? settledRow?.querySelector<HTMLElement>("button") ?? settledRow?.querySelector<HTMLElement>(".home-held-settled")
          : settledRow?.querySelector<HTMLElement>(".home-held-settled");
        focusEl?.focus({ preventScroll: true });
      });
    }
    if (!sticky) {
      const existing = settledTimersRef.current.get(id);
      if (existing !== undefined) clearTimeout(existing);
      const timer = setTimeout(() => {
        settledTimersRef.current.delete(id);
        if (!mountedRef.current) return;
        const finishRemove = () => {
          if (!mountedRef.current) return;
          if (pointerDownRef.current) {
            // Defer collapsing the settled slot while a pointer/finger is pressed so rows never shift under it.
            let done = false;
            let flushTimer: ReturnType<typeof setTimeout> | null = null;
            const cleanup = () => {
              if (done) return;
              done = true;
              window.removeEventListener("pointerup", waitRelease, true);
              window.removeEventListener("pointercancel", waitRelease, true);
              if (flushTimer !== null) clearTimeout(flushTimer);
              releaseCleanupsRef.current.delete(cleanup);
            };
            const waitRelease = () => {
              window.removeEventListener("pointerup", waitRelease, true);
              window.removeEventListener("pointercancel", waitRelease, true);
              flushTimer = setTimeout(() => {
                releaseCleanupsRef.current.delete(cleanup);
                finishRemove();
              }, 0);
            };
            releaseCleanupsRef.current.add(cleanup);
            window.addEventListener("pointerup", waitRelease, true);
            window.addEventListener("pointercancel", waitRelease, true);
            return;
          }
          dismissSettledRow(id);
        };
        finishRemove();
      }, ANSWER_SETTLE_MS);
      settledTimersRef.current.set(id, timer);
    }
  }, [dismissSettledRow, pointerDownRef, waitingRef]);

  const handleInlineRefuse = async (item: HeldCallItem, index: number) => {
    if (inlineBusyRef.current) return;
    if (item.id in settledRowsRef.current) return;
    // Layout-independent double-tap guard shared across Home and Waiting.
    if (isAnswerGuarded() || isShifted()) return;
    inlineBusyRef.current = true;
    noteAnswerGiven();
    setInlineErr(null);
    setInlineBusy({ id: item.id, choice: "refuse" });
    try {
      const outcome = await submitHeldCallAnswer(item.id, "refuse");
      if (!mountedRef.current || outcome === null) return;

      if (outcome.kind === "refused") {
        noteAnswerGiven();
        settleRowInPlace(item, index, "You didn’t allow it.", "info", false);
        announce("You didn’t allow it.");
        onRefresh();
        return;
      }
      if (outcome.kind === "session_ended") {
        remoteSignOut();
        return;
      }
      if (outcome.kind === "gone") {
        // Answered elsewhere meanwhile — pin the settled row at its exact slot without shifting neighbours.
        noteAnswerGiven();
        settleRowInPlace(item, index, "This request is no longer waiting.", "info", true);
        announce("This request is no longer waiting.");
        onRefresh();
        return;
      }
      const { said } = await import("../words");
      if (!mountedRef.current) return;
      if (outcome.kind === "stale") {
        noteAnswerGiven();
        const msg = said("held_call.stale");
        settleRowInPlace(item, index, msg, "info", true);
        announce(msg);
        onRefresh();
        return;
      }
      if (outcome.kind === "failed") {
        noteAnswerGiven();
        const msg = said(outcome.failure);
        settleRowInPlace(item, index, msg, "failure", true);
        announce(msg);
        onRefresh();
        return;
      }
      resetAnswerGuard();
      const errCode = outcome.kind === "error" ? outcome.code : undefined;
      setInlineErr(errCode === "network.failed" ? NETWORK_FAILED : errCode === "session.ended" ? SESSION_ENDED : said(errCode));
    } finally {
      inlineBusyRef.current = false;
      if (mountedRef.current) setInlineBusy(null);
    }
  };

  // Keep every settled row pinned at its exact rendered index so neighbours never move under a finger;
  // any newly arrived waiting item only appears below existing rows until the settled row is dismissed.
  const settledList = Object.values(settledRows).sort((a, b) => a.index - b.index);
  const settledIdSet = new Set(settledList.map(s => s.ask.id));
  const liveWithoutSettled = part.asks.filter(a => !settledIdSet.has(waitingId(a)));
  const shownAsks: WaitingItem[] = [];
  let liveCursor = 0;
  for (const s of settledList) {
    while (shownAsks.length < s.index && liveCursor < liveWithoutSettled.length) {
      shownAsks.push(liveWithoutSettled[liveCursor++]!);
    }
    shownAsks.push(s.ask);
  }
  while (liveCursor < liveWithoutSettled.length) {
    shownAsks.push(liveWithoutSettled[liveCursor++]!);
  }

  const homeOrderSig = shownAsks.map(waitingId).join("\0");
  const { shifted: listShifted, isShifted } = useListShiftGuard(homeOrderSig, true);
  const answerPaused = globalGuarded || listShifted;
  const openItem = (id: string) => {
    if (isAnswerGuarded()) return;
    go({ place: "waiting", id }, {}, true, !columns.value ? "down" : null);
  };

  if (shownAsks.length === 0) return null;

  return (
    <Section
      id="waiting-heading"
      title="Waiting for you"
      action={part.more ? { label: "See all", onClick: () => go({ place: "waiting", id: null }) } : undefined}
    >
      {inlineErr ? <Banner tone="failure">{inlineErr}</Banner> : null}
      <List labelledby="waiting-heading" inset>
        {shownAsks.map((ask, idx) => {
          const id = waitingId(ask);
          if (!isHeldCall(ask)) {
            return (
              <AskRow
                key={id}
                ask={ask}
                onClick={() => openItem(id)}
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
                <div
                  class={settled.tone === "failure" ? "home-held-settled failure" : "home-held-settled"}
                  role={settled.tone === "failure" ? "alert" : "status"}
                  tabIndex={-1}
                >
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
          const sentence = agentShown(heldCallSentence(ask, directory));
          const rowBusy = inlineBusy !== null && inlineBusy.id === ask.id;
          return (
            <AskRow
              key={id}
              ask={ask}
              chevron={false}
              itemClass="home-held-item"
              dataHeldRow={ask.id}
              directory={directory}
              onClick={() => openItem(id)}
              actions={
                <div class="home-held-actions">
                  <Button
                    kind="plain"
                    label={`Review: ${sentence}`}
                    disabled={rowBusy}
                    ariaDisabled={globalGuarded}
                    onClick={() => openItem(id)}
                  >
                    Review
                  </Button>
                  <Button
                    kind="plain"
                    label={`${HELD_DONT_ALLOW}: ${sentence}`}
                    busy={rowBusy && inlineBusy?.choice === "refuse"}
                    disabled={rowBusy && inlineBusy?.choice !== "refuse"}
                    ariaDisabled={answerPaused}
                    onClick={() => void handleInlineRefuse(ask, idx)}
                  >
                    {HELD_DONT_ALLOW}
                  </Button>
                </div>
              }
            />
          );
        })}
      </List>
    </Section>
  );
}
