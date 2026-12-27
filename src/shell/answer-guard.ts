// Shared answer guard across Home, Waiting lists, HeldDetail, AskDetail, and "Don't Allow All".
// Keeps buttons looking normal (aria-disabled, not dimmed) while ignoring presses:
// - after any answer given anywhere in the shell,
// - after a detail card mounts or its full content is first drawn,
// - on Home and in lists after rows change place (one came, went, or reordered).

import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { onSignOutClean } from "./announce";

/** Delay before a newly drawn request, shifted list, or post-answer surface accepts a press. */
export const ANSWER_SETTLE_MS = 650;

let answeredUntil = 0;
const guardTick = signal(0);

onSignOutClean(() => {
  answeredUntil = 0;
  guardTick.value++;
});

/** Records that an answer was just submitted or settled so all views share the pause. */
export function noteAnswerGiven(): void {
  answeredUntil = Date.now() + ANSWER_SETTLE_MS;
  guardTick.value++;
}

/** Clears the shared pause (used when a submission fails before answering, e.g. 422 or proof prompt). */
export function resetAnswerGuard(): void {
  if (answeredUntil === 0) return;
  answeredUntil = 0;
  guardTick.value++;
}

/** Synchronous check: true while inside the shared post-answer pause. */
export const isAnswerGuarded = (): boolean => answeredUntil > Date.now();

function useGuardTimer(until: number, dep: number): boolean {
  const [, bump] = useState(0);
  const rem = Number.isFinite(until) && until > Date.now() ? until - Date.now() : 0;
  useLayoutEffect(() => {
    if (rem <= 0) return;
    const t = setTimeout(() => bump(n => n + 1), rem);
    return () => clearTimeout(t);
  }, [dep, rem > 0 ? until : 0]);
  return rem > 0;
}

/** Reactive hook: true while inside the shared post-answer pause, clearing automatically when it expires. */
export function useGlobalAnswerGuard(): boolean {
  const tick = guardTick.value;
  const [, bump] = useState(0);
  const rem = answeredUntil > Date.now() ? answeredUntil - Date.now() : 0;
  useEffect(() => {
    if (rem <= 0) return;
    const t = setTimeout(() => bump(n => n + 1), rem);
    return () => clearTimeout(t);
  }, [tick, rem > 0 ? answeredUntil : 0]);
  return rem > 0;
}

/**
 * Guards list rows and group actions for `ANSWER_SETTLE_MS` after rows change place (come, go,
 * or reorder) following the initial loaded snapshot.
 */
export function useListShiftGuard(orderSig: string, initialized: boolean): { shifted: boolean; isShifted: () => boolean } {
  const prevSig = useRef<string | null>(null);
  const until = useRef(0);
  if (initialized) {
    if (prevSig.current === null) prevSig.current = orderSig;
    else if (prevSig.current !== orderSig) {
      prevSig.current = orderSig;
      until.current = Date.now() + ANSWER_SETTLE_MS;
    }
  }
  return {
    shifted: useGuardTimer(until.current, until.current),
    isShifted: () => Date.now() < until.current,
  };
}

/**
 * Guards a detail card for `ANSWER_SETTLE_MS` after mount (`mountGuarded`) and again for a fresh
 * `ANSWER_SETTLE_MS` window once its full content is first drawn (`cardGuarded`).
 * Deadlines update synchronously during render so there is never an unguarded frame.
 */
export function useCardGuard(
  cardKey: string,
  ready: boolean,
): { cardGuarded: boolean; mountGuarded: boolean; isCardGuarded: () => boolean; isMountGuarded: () => boolean } {
  const keyRef = useRef<string | null>(null);
  const wasReady = useRef(false);
  const mountUntil = useRef(0);
  const readyUntil = useRef(0);
  const now = Date.now();
  if (keyRef.current !== cardKey) {
    keyRef.current = cardKey;
    wasReady.current = ready;
    mountUntil.current = now + ANSWER_SETTLE_MS;
    readyUntil.current = ready ? now + ANSWER_SETTLE_MS : Infinity;
  } else if (ready !== wasReady.current) {
    wasReady.current = ready;
    readyUntil.current = ready ? now + ANSWER_SETTLE_MS : Infinity;
  }
  const mountGuarded = useGuardTimer(mountUntil.current, mountUntil.current);
  const readyGuarded = useGuardTimer(readyUntil.current, readyUntil.current);
  return {
    cardGuarded: ready ? readyGuarded : true,
    mountGuarded,
    isCardGuarded: () => (wasReady.current ? Date.now() < readyUntil.current : true),
    isMountGuarded: () => Date.now() < mountUntil.current,
  };
}
