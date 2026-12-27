// Shared answer guard across Home, Waiting lists, HeldDetail, AskDetail, and "Don't Allow All".
// Keeps buttons looking normal (aria-disabled, not dimmed) while ignoring presses:
// - after any answer given anywhere in the shell,
// - after a detail card mounts or its full content is first drawn,
// - on Home and in lists after rows change place (one came, went, or reordered).

import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { onSignOutClean } from "./announce";
import { answeredUntil, isAnswerGuarded, setAnswerGuardUntil } from "./answer-guard-core";

export { isAnswerGuarded };

/** Delay before a newly drawn request, shifted list, or post-answer surface accepts a press. */
export const ANSWER_SETTLE_MS = 650;

const guardTick = signal(0);

onSignOutClean(() => {
  setAnswerGuardUntil(0);
  guardTick.value++;
});

/** Records that an answer was just submitted or settled so all views share the pause. */
export function noteAnswerGiven(): void {
  setAnswerGuardUntil(performance.now() + ANSWER_SETTLE_MS);
  guardTick.value++;
}

/** Clears the shared pause (used when a submission fails before answering, e.g. 422 or proof prompt). */
export function resetAnswerGuard(): void {
  if (answeredUntil === 0) return;
  setAnswerGuardUntil(0);
  guardTick.value++;
}

/** A timer drops the fraction of a millisecond, so it is asked for the whole one after the pause. */
const wakeAfter = (rem: number): number => Math.ceil(rem) + 1;

function useGuardTimer(until: number): boolean {
  // `woken` stands in the effect's dependencies: a timer that comes too early sets the next one,
  // so a pause that is over is always drawn as over.
  const [woken, bump] = useState(0);
  const now = performance.now();
  const rem = Number.isFinite(until) && until > now ? until - now : 0;
  useLayoutEffect(() => {
    if (rem <= 0) return;
    const t = setTimeout(() => bump(n => n + 1), wakeAfter(rem));
    return () => clearTimeout(t);
  }, [woken, rem > 0 ? until : 0]);
  return rem > 0;
}

/** Reactive hook: true while inside the shared post-answer pause, clearing automatically when it expires. */
export function useGlobalAnswerGuard(): boolean {
  const tick = guardTick.value;
  const [woken, bump] = useState(0);
  const until = answeredUntil;
  const now = performance.now();
  const rem = until > now ? until - now : 0;
  useEffect(() => {
    if (rem <= 0) return;
    const t = setTimeout(() => bump(n => n + 1), wakeAfter(rem));
    return () => clearTimeout(t);
  }, [tick, woken, rem > 0 ? until : 0]);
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
      until.current = performance.now() + ANSWER_SETTLE_MS;
    }
  }
  return {
    shifted: useGuardTimer(until.current),
    isShifted: () => performance.now() < until.current,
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
  const now = performance.now();
  if (keyRef.current !== cardKey) {
    keyRef.current = cardKey;
    wasReady.current = ready;
    mountUntil.current = now + ANSWER_SETTLE_MS;
    readyUntil.current = ready ? now + ANSWER_SETTLE_MS : Infinity;
  } else if (ready !== wasReady.current) {
    wasReady.current = ready;
    readyUntil.current = ready ? now + ANSWER_SETTLE_MS : Infinity;
  }
  const mountGuarded = useGuardTimer(mountUntil.current);
  const readyGuarded = useGuardTimer(readyUntil.current);
  return {
    cardGuarded: ready ? readyGuarded : true,
    mountGuarded,
    isCardGuarded: () => (wasReady.current ? performance.now() < readyUntil.current : true),
    isMountGuarded: () => performance.now() < mountUntil.current,
  };
}
