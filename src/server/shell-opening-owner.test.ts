import { describe, expect, test } from "bun:test";
import {
  OPENING_SWAP_WAIT_MS,
  OPENING_WAIT_MS,
  initialOpeningState,
  reduceOpening,
  shouldHideDrawnFrame,
  type OpeningEffect,
  type OpeningEvent,
  type OpeningState,
} from "../shell/opening-owner";

const A = "atom-a";
const B = "atom-b";
const APP1 = "app-1";
const APP2 = "app-2";

interface PendingReq {
  seq: number;
  atomId: string;
  phase: "apps" | "open";
  kind: "walk" | "explicit-mode" | "open-in" | "live-reload" | "reopen";
  frameId: string;
}

interface Sim {
  state: OpeningState;
  nextFrame: number;
  pending: PendingReq[];
  openedFrames: Set<string>;
  endedFrames: Set<string>;
  drawnFrame: string | null;
  /** Mirrors `setShownHidden` calls performed by `opening.ts` on `pane-changed` / frame lifecycle. */
  frameHidden: boolean;
  /** Active press of the person that has not yet been replaced by another user action or sign-out/leave. */
  trackedPress: { seq: number; kind: "open-in" | "explicit-mode" | "reopen"; atomId: string; settled: boolean } | null;
  /** Whether the person has signed out without signing back in. */
  signedOut: boolean;
  /** Atoms explicitly left by choosing a different atom or clearing choice while viewing content. */
  leftAtoms: Set<string>;
  /** True when the chosen file in a content view expects a non-idle settled pane once `current` finishes. */
  chosenNeedsContent: boolean;
}

function makeSim(initialEvents: OpeningEvent[] = []): Sim {
  const sim: Sim = {
    state: initialOpeningState(),
    nextFrame: 1,
    pending: [],
    openedFrames: new Set(),
    endedFrames: new Set(),
    drawnFrame: null,
    frameHidden: false,
    trackedPress: null,
    signedOut: false,
    leftAtoms: new Set(),
    chosenNeedsContent: false,
  };
  for (const ev of initialEvents) step(sim, ev);
  return sim;
}

function cloneSim(sim: Sim): Sim {
  return {
    state: {
      ...sim.state,
      current: sim.state.current ? { ...sim.state.current } : null,
      heldWalk: sim.state.heldWalk ? { ...sim.state.heldWalk } : null,
      drawn: sim.state.drawn ? { ...sim.state.drawn } : null,
    },
    nextFrame: sim.nextFrame,
    pending: sim.pending.map(p => ({ ...p })),
    openedFrames: new Set(sim.openedFrames),
    endedFrames: new Set(sim.endedFrames),
    drawnFrame: sim.drawnFrame,
    frameHidden: sim.frameHidden,
    trackedPress: sim.trackedPress ? { ...sim.trackedPress } : null,
    signedOut: sim.signedOut,
    leftAtoms: new Set(sim.leftAtoms),
    chosenNeedsContent: sim.chosenNeedsContent,
  };
}

function isEmbeddedStaleFor(s: OpeningState, active: NonNullable<OpeningState["current"]>): boolean {
  if (!active.embedded) return false;
  if (!s.showingContent) return true;
  return s.chosenAtomId !== null && s.chosenAtomId !== active.atomId;
}

function step(sim: Sim, ev: OpeningEvent): OpeningEffect[] {
  const prevState = {
    ...sim.state,
    current: sim.state.current ? { ...sim.state.current } : null,
    heldWalk: sim.state.heldWalk ? { ...sim.state.heldWalk } : null,
    drawn: sim.state.drawn ? { ...sim.state.drawn } : null,
  };
  const prevSeq = prevState.seq;
  const prevChosen = prevState.chosenAtomId;
  const prevCurrent = prevState.current;
  const wasEmbeddedStale = prevCurrent !== null ? isEmbeddedStaleFor(prevState, prevCurrent) : false;

  if (ev.type === "sign-out") {
    sim.signedOut = true;
    sim.trackedPress = null;
    sim.leftAtoms.clear();
    sim.chosenNeedsContent = false;
  } else if (ev.type === "sign-in") {
    sim.signedOut = false;
  } else if (ev.type === "choose-atom") {
    if (prevChosen !== null && prevChosen !== ev.atomId) {
      sim.leftAtoms.add(prevChosen);
    }
    if (ev.atomId !== null) sim.leftAtoms.delete(ev.atomId);
    if (prevChosen !== ev.atomId) sim.chosenNeedsContent = false;
    if (sim.trackedPress !== null && sim.trackedPress.atomId !== ev.atomId) {
      sim.trackedPress = null;
    }
  } else if (ev.type === "open-answered" && ev.outcome.kind === "stale") {
    // A `stale` report means the caller's external `still()` check already became false (navigation/sign-out).
    if (sim.trackedPress !== null && sim.trackedPress.seq === ev.seq) {
      sim.trackedPress = null;
    }
    if (prevCurrent !== null && prevCurrent.seq === ev.seq && prevCurrent.kind !== "open-in") {
      sim.chosenNeedsContent = false;
    }
  } else if (
    ev.type === "request-open-in" ||
    ev.type === "request-explicit-mode" ||
    ev.type === "request-reopen" ||
    ev.type === "refuse" ||
    ev.type === "cancel" ||
    ev.type === "close-opened" ||
    ev.type === "show-non-file" ||
    (ev.type === "set-view" && !ev.showingContent)
  ) {
    // A later act of the person replaces the tracked press.
    sim.trackedPress = null;
    if (ev.type === "request-open-in" || ev.type === "request-explicit-mode" || ev.type === "request-reopen") {
      sim.leftAtoms.delete(ev.atomId);
    }
    if (
      ev.type === "cancel" ||
      ev.type === "close-opened" ||
      ev.type === "show-non-file" ||
      (ev.type === "set-view" && !ev.showingContent)
    ) {
      sim.chosenNeedsContent = false;
    }
  }

  // Record frames that are returned by the simulated network before reducing.
  if (ev.type === "open-answered" && ev.outcome.kind === "opened") {
    sim.openedFrames.add(ev.outcome.frame);
  }
  if (ev.type === "apps-answered") {
    sim.pending = sim.pending.filter(p => !(p.seq === ev.seq && p.phase === "apps"));
  }
  if (ev.type === "open-answered") {
    sim.pending = sim.pending.filter(p => !(p.seq === ev.seq && p.phase === "open"));
  }

  const { state, effects } = reduceOpening(sim.state, ev);
  sim.state = state;

  if (
    prevState.signedIn &&
    prevState.showingContent &&
    (ev.type === "request-walk" || ev.type === "request-explicit-mode") &&
    ev.atomId === state.chosenAtomId &&
    ((state.current !== null && (state.current.kind === "walk" || state.current.kind === "explicit-mode") && state.current.atomId === ev.atomId) ||
      state.heldWalk?.atomId === ev.atomId ||
      state.drawn?.atomId === ev.atomId)
  ) {
    sim.chosenNeedsContent = true;
  }
  if (ev.type === "drawn-closed" && state.current === null) {
    sim.chosenNeedsContent = false;
  }
  if (ev.type === "open-answered" && ev.outcome.kind === "stale" && state.current === null) {
    sim.chosenNeedsContent = false;
  }
  if (
    ev.type === "open-answered" &&
    ev.outcome.kind === "opened" &&
    prevCurrent !== null &&
    prevCurrent.seq === ev.seq &&
    (prevCurrent.kind === "open-in" || prevCurrent.kind === "reopen")
  ) {
    sim.chosenNeedsContent = false;
  }

  // seq strictly never decreases across any event, including sign-out.
  expect(state.seq).toBeGreaterThanOrEqual(prevSeq);

  // Check 1: Open-in or explicit-mode always becomes current with a new seq when signed in.
  if (prevState.signedIn && (ev.type === "request-open-in" || ev.type === "request-explicit-mode")) {
    const expectedKind = ev.type === "request-open-in" ? "open-in" : "explicit-mode";
    expect(state.current).not.toBe(null);
    expect(state.current!.kind).toBe(expectedKind);
    expect(state.current!.seq).toBeGreaterThan(prevSeq);
    expect(state.current!.atomId).toBe(ev.atomId);
    expect(state.current!.mode).toBe(ev.mode);
  }

  // Check 2: Answering a current walk or explicit-mode yields the matching pane or a frame with the asked mode.
  if (
    prevState.signedIn &&
    prevCurrent !== null &&
    !wasEmbeddedStale &&
    (prevCurrent.kind === "walk" || prevCurrent.kind === "explicit-mode")
  ) {
    if (ev.type === "apps-answered" && ev.seq === prevCurrent.seq && prevCurrent.phase === "apps" && ev.appId === null) {
      if (ev.failedMessage !== undefined) {
        expect(state.pane).toEqual({
          kind: "failed",
          atomId: prevCurrent.atomId,
          message: ev.failedMessage,
          ...(prevCurrent.mode === "edit"
            ? { mode: "edit", ...(prevCurrent.caret !== undefined ? { caret: prevCurrent.caret } : {}), ...(prevCurrent.appId !== null ? { appId: prevCurrent.appId } : {}) }
            : {}),
        });
      } else if (ev.goneMessage !== undefined) {
        expect(state.pane.kind).not.toBe("failed");
        expect(state.pane.kind).not.toBe("no-app");
      } else {
        expect(state.pane).toEqual({ kind: "no-app", atomId: prevCurrent.atomId });
      }
    }
    if (ev.type === "open-answered" && ev.seq === prevCurrent.seq && prevCurrent.phase === "open") {
      if (ev.outcome.kind === "opened") {
        const expectedMode = ev.outcome.mode ?? prevCurrent.mode;
        expect(state.drawn?.atomId).toBe(prevCurrent.atomId);
        expect(state.drawn?.mode).toBe(expectedMode);
        expect(state.pane).toEqual({ kind: "app", atomId: prevCurrent.atomId, appId: ev.outcome.appId });
        expect(effects.some(e => e.type === "draw-frame" && e.seq === prevCurrent.seq && e.mode === expectedMode)).toBe(true);
      } else if (ev.outcome.kind === "unconsented") {
        expect(state.pane).toEqual({ kind: "unconsented", atomId: prevCurrent.atomId, appId: ev.outcome.appId });
      } else if (ev.outcome.kind === "failed") {
        expect(state.pane).toEqual({
          kind: "failed",
          atomId: prevCurrent.atomId,
          message: ev.outcome.message,
          ...(prevCurrent.mode === "edit"
            ? { mode: "edit", ...(prevCurrent.caret !== undefined ? { caret: prevCurrent.caret } : {}), ...(prevCurrent.appId !== null ? { appId: prevCurrent.appId } : {}) }
            : {}),
        });
      }
    }
  }

  // Check 3: A reopen on its way always has its wait timer or "waiting" (whatever is drawn); a walk or
  // explicit-mode without this file drawn has its wait timer or "waiting" (unless keeping walk's unconsented notice).
  const needsWaitCheck =
    state.current !== null &&
    (state.current.phase === "apps" || state.current.phase === "open") &&
    (state.current.kind === "reopen" ||
      ((state.current.kind === "walk" || state.current.kind === "explicit-mode") &&
        state.drawn?.atomId !== state.current.atomId &&
        !(state.current.kind === "walk" && state.pane.kind === "unconsented" && state.pane.atomId === state.current.atomId)));
  if (needsWaitCheck) {
    const hasWaitTimer = state.waitTimerSeq === state.current!.seq;
    const isWaitingPane = state.pane.kind === "waiting" && state.pane.atomId === state.current!.atomId;
    expect(hasWaitTimer || isWaitingPane).toBe(true);
  }

  // Check 3b: Whenever an opening settles or a standing question ends (when prevState was not already
  // left in a bare choose-atom mismatch before any walk started), leaving nothing on its way and no
  // question standing, a drawn embedded frame belongs to the chosen file.
  const noPreExistingBareMismatch =
    prevState.drawn === null ||
    !prevState.drawn.embedded ||
    prevState.chosenAtomId === null ||
    prevState.drawn.atomId === prevState.chosenAtomId;
  const openingSettledOrAskEnded =
    (prevCurrent !== null && state.current === null) ||
    (prevState.standingAskAtomId !== null && state.standingAskAtomId === null);
  if (
    openingSettledOrAskEnded &&
    noPreExistingBareMismatch &&
    ev.type !== "choose-atom" &&
    ev.type !== "cancel" &&
    !(ev.type === "open-answered" && ev.outcome.kind === "stale") &&
    state.current === null &&
    state.standingAskAtomId === null &&
    state.showingContent &&
    state.chosenAtomId !== null &&
    state.drawn !== null &&
    state.drawn.embedded
  ) {
    expect(state.drawn.atomId).toBe(state.chosenAtomId);
  }

  // Check 4: live-reload starts if and only if idle on an uninteracted embedded reading frame for the chosen atom.
  if (ev.type === "request-live-reload") {
    const eligible =
      prevState.signedIn &&
      prevState.showingContent &&
      prevState.chosenAtomId === ev.atomId &&
      prevState.current === null &&
      prevState.drawn !== null &&
      prevState.drawn.embedded &&
      prevState.drawn.mode === "read" &&
      prevState.drawn.atomId === ev.atomId &&
      !prevState.frameInteracted;
    const started = state.current?.kind === "live-reload" && state.current.seq > prevSeq;
    expect(started).toBe(eligible);
  }

  if (
    (ev.type === "request-open-in" || ev.type === "request-explicit-mode" || ev.type === "request-reopen") &&
    state.current !== null &&
    state.current.kind !== "walk" &&
    state.current.kind !== "live-reload" &&
    state.current.seq > prevSeq
  ) {
    sim.trackedPress = {
      seq: state.current.seq,
      kind: state.current.kind,
      atomId: state.current.atomId,
      settled: false,
    };
  }

  // Process effects and check invariants against them.
  for (const eff of effects) {
    if (eff.type === "lookup-apps") {
      expect(sim.signedOut).toBe(false);
      expect(sim.leftAtoms.has(eff.atomId)).toBe(false);
      sim.pending.push({
        seq: eff.seq,
        atomId: eff.atomId,
        phase: "apps",
        kind: state.current?.seq === eff.seq ? state.current.kind : "walk",
        frameId: `f-${sim.nextFrame++}`,
      });
    } else if (eff.type === "start-open") {
      expect(sim.signedOut).toBe(false);
      expect(sim.leftAtoms.has(eff.atomId)).toBe(false);
      sim.pending.push({
        seq: eff.seq,
        atomId: eff.atomId,
        phase: "open",
        kind: eff.kind,
        frameId: `f-${sim.nextFrame++}`,
      });
    } else if (eff.type === "draw-frame") {
      expect(sim.signedOut).toBe(false);
      expect(sim.leftAtoms.has(eff.atomId)).toBe(false);
      expect(sim.endedFrames.has(eff.frame)).toBe(false);
      sim.drawnFrame = eff.frame;
      sim.frameHidden = false;
    } else if (eff.type === "end-frame") {
      expect(sim.endedFrames.has(eff.frame)).toBe(false);
      sim.endedFrames.add(eff.frame);
      if (sim.drawnFrame === eff.frame) {
        sim.drawnFrame = null;
        sim.frameHidden = false;
      } else if (eff.reason !== "stale") {
        sim.frameHidden = false;
      }
    } else if (eff.type === "pane-changed") {
      sim.frameHidden = state.drawn !== null && shouldHideDrawnFrame(eff.pane, false);
    } else if (eff.type === "settled" && (eff.kind === "open-in" || eff.kind === "explicit-mode")) {
      if (sim.trackedPress !== null && sim.trackedPress.seq === eff.seq) {
        if (eff.outcome === "replaced") {
          // A walk, live-reload, or timer may NEVER replace a press of the person.
          throw new Error(
            `Tracked ${sim.trackedPress.kind} (seq=${eff.seq}) was replaced by ${ev.type}`,
          );
        }
        sim.trackedPress.settled = true;
      }
    }
  }

  // Invariant 2 (direct check): a walk or live-reload never replaces a press of the person.
  if (
    prevCurrent !== null &&
    (prevCurrent.kind === "open-in" || prevCurrent.kind === "explicit-mode" || prevCurrent.kind === "reopen") &&
    (ev.type === "request-walk" || ev.type === "request-live-reload" || ev.type === "rest-timer-fired" || ev.type === "wait-timer-fired")
  ) {
    expect(state.current?.seq).toBe(prevCurrent.seq);
    expect(state.current?.kind).toBe(prevCurrent.kind);
  }

  // Frame visibility property: `frameHidden` matches `shouldHideDrawnFrame(pane, false)` whenever drawn;
  // when nothing is pending, no frame is hidden and no `waiting` sign stands.
  if (state.drawn !== null) {
    expect(sim.frameHidden).toBe(shouldHideDrawnFrame(state.pane, false));
  }
  if (state.drawn !== null && sim.frameHidden) {
    expect(state.pane.kind).toBe("waiting");
  }
  if (state.current === null) {
    expect(sim.frameHidden).toBe(false);
    expect(state.pane.kind).not.toBe("waiting");
    if (state.drawn !== null && state.drawn.embedded) {
      expect(state.pane.kind).not.toBe("idle");
    }
    if (
      sim.chosenNeedsContent &&
      state.signedIn &&
      state.showingContent &&
      state.chosenAtomId !== null &&
      state.standingAskAtomId === null &&
      (state.drawn === null || state.drawn.embedded)
    ) {
      expect(state.pane.kind).not.toBe("idle");
    }
  }

  // Invariant 3: every opened frame is exclusively either drawn or ended.
  for (const f of sim.openedFrames) {
    const isDrawn = sim.drawnFrame === f;
    const isEnded = sim.endedFrames.has(f);
    expect(isDrawn !== isEnded).toBe(true);
  }

  // Invariant 4: nothing is drawn after sign-out.
  if (sim.signedOut) {
    expect(sim.drawnFrame).toBe(null);
    expect(state.current).toBe(null);
    expect(state.heldWalk).toBe(null);
  }

  return effects;
}

/** Drains any active rest timer / pending apps / open requests to verify a press reaches a terminal outcome. */
function assertDrainable(sim: Sim): void {
  const probe = cloneSim(sim);
  for (let i = 0; i < 8; i++) {
    if (probe.state.restTimerSeq !== null) {
      step(probe, { type: "rest-timer-fired", seq: probe.state.restTimerSeq });
      continue;
    }
    const cur = probe.state.current;
    if (cur === null) break;
    const match = probe.pending.find(p => p.seq === cur.seq && p.phase === cur.phase);
    if (!match) break;
    if (match.phase === "apps") {
      step(probe, { type: "apps-answered", seq: match.seq, appId: APP1 });
    } else {
      step(probe, {
        type: "open-answered",
        seq: match.seq,
        outcome: { kind: "opened", frame: match.frameId, appId: cur.appId ?? APP1 },
      });
    }
  }
  if (probe.state.standingAskAtomId !== null) {
    step(probe, { type: "refuse" });
    for (let i = 0; i < 8; i++) {
      if (probe.state.restTimerSeq !== null) {
        step(probe, { type: "rest-timer-fired", seq: probe.state.restTimerSeq });
        continue;
      }
      const cur = probe.state.current;
      if (cur === null) break;
      const match = probe.pending.find(p => p.seq === cur.seq && p.phase === cur.phase);
      if (!match) break;
      if (match.phase === "apps") {
        step(probe, { type: "apps-answered", seq: match.seq, appId: APP1 });
      } else {
        step(probe, {
          type: "open-answered",
          seq: match.seq,
          outcome: { kind: "opened", frame: match.frameId, appId: cur.appId ?? APP1 },
        });
      }
    }
  }
  expect(probe.state.current).toBe(null);
  expect(probe.state.pane.kind).not.toBe("waiting");
  if (probe.trackedPress !== null) {
    expect(probe.trackedPress.settled || probe.trackedPress.kind === "reopen").toBe(true);
  }
}

function stateKey(sim: Sim): string {
  const s = sim.state;
  const cur = s.current ? `${s.current.kind}:${s.current.phase}:${s.current.atomId}:${s.current.appId ?? ""}` : "-";
  const held = s.heldWalk ? `${s.heldWalk.atomId}:${s.heldWalk.immediate ? 1 : 0}` : "-";
  const dr = s.drawn ? `${s.drawn.atomId}:${s.drawn.appId}:${s.drawn.mode}:${s.drawn.embedded ? 1 : 0}` : "-";
  const pn = s.pane.kind === "idle" ? "-" : `${s.pane.kind}:${"atomId" in s.pane ? s.pane.atomId : ""}`;
  const pr = sim.trackedPress ? `${sim.trackedPress.kind}:${sim.trackedPress.atomId}:${sim.trackedPress.settled ? 1 : 0}` : "-";
  const pend = sim.pending
    .map(p => `${p.seq === s.current?.seq ? "C" : "S"}:${p.phase}:${p.atomId}`)
    .sort()
    .join(",");
  return `${s.signedIn ? 1 : 0}|${s.showingContent ? 1 : 0}|${s.chosenAtomId ?? "-"}|${s.standingAskAtomId ?? "-"}|${cur}|${held}|${dr}|${sim.frameHidden ? 1 : 0}|${pn}|${s.frameInteracted ? 1 : 0}|${s.restTimerSeq !== null ? 1 : 0}|${s.waitTimerSeq !== null ? 1 : 0}|${sim.chosenNeedsContent ? 1 : 0}|${pr}|${pend}`;
}

function candidateEvents(sim: Sim): OpeningEvent[] {
  const s = sim.state;
  const evs: OpeningEvent[] = [];

  if (!s.signedIn) {
    evs.push({ type: "sign-in" });
    // Late answers after sign-out must never draw or ask for anything.
    const staleOpen = sim.pending.find(p => p.phase === "open");
    if (staleOpen) {
      evs.push({
        type: "open-answered",
        seq: staleOpen.seq,
        outcome: { kind: "opened", frame: staleOpen.frameId, appId: APP1 },
      });
    }
    return evs;
  }

  // User navigation / selection / view switching.
  evs.push({ type: "choose-atom", atomId: A });
  evs.push({ type: "choose-atom", atomId: B });
  evs.push({ type: "choose-atom", atomId: null });
  evs.push({ type: "set-view", showingContent: !s.showingContent });

  // Opening sources.
  if (s.showingContent) {
    const active = s.chosenAtomId ?? A;
    const other = active === A ? B : A;
    evs.push({ type: "request-walk", atomId: active, immediate: false });
    evs.push({ type: "request-walk", atomId: active, immediate: true });
    evs.push({ type: "request-walk", atomId: other, immediate: true });
    evs.push({ type: "request-open-in", atomId: active, appId: APP2, mode: "read" });
    evs.push({ type: "request-open-in", atomId: other, appId: APP2, mode: "read" });
    evs.push({ type: "request-explicit-mode", atomId: active, appId: APP1, mode: "edit" });
    evs.push({ type: "show-non-file", atomId: active, paneKind: "folder" });
    evs.push({ type: "show-non-file", atomId: active, paneKind: "no-app" });
  } else {
    evs.push({ type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
  }
  evs.push({ type: "request-reopen", atomId: A, appId: APP1 });
  evs.push({ type: "request-live-reload", atomId: A, appId: APP1 });
  evs.push({ type: "frame-interacted" });

  // Consent refusal, cancel, Back / close, external drawn-closed, sign-out.
  evs.push({ type: "refuse" });
  evs.push({ type: "cancel" });
  evs.push({ type: "close-opened" });
  if (s.drawn !== null) evs.push({ type: "drawn-closed" });
  evs.push({ type: "sign-out" });

  // Timers (60 ms rest, 100 ms wait).
  if (s.restTimerSeq !== null) evs.push({ type: "rest-timer-fired", seq: s.restTimerSeq });
  if (s.waitTimerSeq !== null) evs.push({ type: "wait-timer-fired", seq: s.waitTimerSeq });

  // Network answers (both current and at most one stale in-flight request).
  const currentPending = sim.pending.find(p => p.seq === s.current?.seq);
  const stalePending = sim.pending.find(p => p.seq !== s.current?.seq);
  for (const p of [currentPending, stalePending]) {
    if (!p) continue;
    if (p.phase === "apps") {
      evs.push({ type: "apps-answered", seq: p.seq, appId: APP1 });
      evs.push({ type: "apps-answered", seq: p.seq, appId: null });
    } else {
      evs.push({
        type: "open-answered",
        seq: p.seq,
        outcome: { kind: "opened", frame: p.frameId, appId: s.current?.appId ?? APP1 },
      });
      evs.push({ type: "open-answered", seq: p.seq, outcome: { kind: "unconsented", appId: APP2 } });
      evs.push({ type: "open-answered", seq: p.seq, outcome: { kind: "failed", message: "boom" } });
      evs.push({ type: "open-answered", seq: p.seq, outcome: { kind: "stale" } });
    }
  }

  return evs;
}

describe("opening-owner exhaustive order check", () => {
  test("all explored orders up to depth 5 hold all four invariants", () => {
    const start = makeSim([
      { type: "sign-in" },
      { type: "set-view", showingContent: true },
      { type: "choose-atom", atomId: A },
    ]);

    const visited = new Set<string>();
    const maxDepth = 5;
    let transitions = 0;
    let states = 0;

    const queue: Array<{ sim: Sim; depth: number }> = [{ sim: start, depth: 0 }];
    visited.add(stateKey(start));

    while (queue.length > 0) {
      const { sim, depth } = queue.shift()!;
      states++;
      assertDrainable(sim);
      if (depth >= maxDepth) continue;
      for (const ev of candidateEvents(sim)) {
        const next = cloneSim(sim);
        step(next, ev);
        transitions++;
        const key = stateKey(next);
        if (!visited.has(key)) {
          visited.add(key);
          queue.push({ sim: next, depth: depth + 1 });
        }
      }
    }

    expect(states).toBeGreaterThan(500);
    expect(transitions).toBeGreaterThan(5_000);
  });

  test("focused fault & precedence checks across all five opening sources", () => {
    // 1. Interrupted walk is held during open-in and replayed on Don't allow (refuse).
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      const walkApps = sim.pending.find(p => p.phase === "apps")!;
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      // Late walk apps answer must be ignored.
      step(sim, { type: "apps-answered", seq: walkApps.seq, appId: APP1 });
      expect(sim.state.current?.kind).toBe("open-in");
      // Refusing open-in replays the held walk immediately.
      const refuseEffects = step(sim, { type: "refuse" });
      expect(sim.state.current?.kind).toBe("walk");
      expect(refuseEffects.some(e => e.type === "lookup-apps" && e.atomId === A)).toBe(true);
    }

    // 2. Hidden view drops held walk so no editor opens behind Columns.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      const openSeq = sim.state.current!.seq;
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      step(sim, { type: "set-view", showingContent: false });
      expect(sim.state.heldWalk).toBe(null);
      const effs = step(sim, { type: "open-answered", seq: openSeq, outcome: { kind: "unconsented", appId: APP2 } });
      expect(effs.some(e => e.type === "lookup-apps" || e.type === "start-open")).toBe(false);
    }

    // 3. Replaced open-in never blocks a later walk or traps Loading.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      const firstSeq = sim.state.current!.seq;
      step(sim, { type: "choose-atom", atomId: B });
      step(sim, { type: "choose-atom", atomId: A });
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      expect(sim.state.current?.kind).toBe("walk");
      const effs = step(sim, { type: "open-answered", seq: firstSeq, outcome: { kind: "opened", frame: "late-1", appId: APP2 } });
      expect(effs.some(e => e.type === "end-frame" && e.frame === "late-1" && e.reason === "stale")).toBe(true);
      expect(sim.drawnFrame).toBe(null);
    }

    // 4. While a consent question of open-in stands, walks for the same atom stay held until refuse.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      const openSeq = sim.state.current!.seq;
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      step(sim, { type: "open-answered", seq: openSeq, outcome: { kind: "unconsented", appId: APP2 } });
      expect(sim.state.current).toBe(null);
      expect(sim.state.standingAskAtomId).toBe(A);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      expect(sim.state.current).toBe(null);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      const refuseEffects = step(sim, { type: "refuse" });
      expect(sim.state.standingAskAtomId).toBe(null);
      expect(sim.state.current?.kind).toBe("walk");
      expect(refuseEffects.some(e => e.type === "lookup-apps" && e.atomId === A)).toBe(true);
    }

    // 5. live-reload only runs when idle on uninteracted read frame; failure keeps drawn frame; interaction cancels it.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      const wApps = sim.pending.find(p => p.phase === "apps")!;
      step(sim, { type: "apps-answered", seq: wApps.seq, appId: APP1 });
      const wOpen = sim.pending.find(p => p.phase === "open")!;
      step(sim, { type: "open-answered", seq: wOpen.seq, outcome: { kind: "opened", frame: "f-read", appId: APP1 } });
      expect(sim.drawnFrame).toBe("f-read");

      // Failure leaves the drawn reading frame intact.
      step(sim, { type: "request-live-reload", atomId: A, appId: APP1 });
      expect(sim.state.current?.kind).toBe("live-reload");
      const lr1 = sim.state.current!.seq;
      step(sim, { type: "open-answered", seq: lr1, outcome: { kind: "failed", message: "offline" } });
      expect(sim.drawnFrame).toBe("f-read");

      // Frame interaction cancels in-flight live-reload and ends its late frame.
      step(sim, { type: "request-live-reload", atomId: A, appId: APP1 });
      const lr2 = sim.state.current!.seq;
      step(sim, { type: "frame-interacted" });
      expect(sim.state.current).toBe(null);
      const late = step(sim, { type: "open-answered", seq: lr2, outcome: { kind: "opened", frame: "f-lr-late", appId: APP1 } });
      expect(late.some(e => e.type === "end-frame" && e.frame === "f-lr-late" && e.reason === "stale")).toBe(true);
      expect(sim.drawnFrame).toBe("f-read");
    }

    // 6. reopen replaces walk and is never replaced by walk; mismatched app settles cleanly.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      step(sim, { type: "request-reopen", atomId: A, appId: APP1 });
      expect(sim.state.current?.kind).toBe("reopen");
      const reopenSeq = sim.state.current!.seq;
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      expect(sim.state.current?.seq).toBe(reopenSeq);
      step(sim, { type: "apps-answered", seq: reopenSeq, appId: APP2 });
      expect(sim.state.current?.kind).toBe("walk");
      expect(sim.state.current?.atomId).toBe(A);
      expect(sim.state.pane.kind).not.toBe("waiting");
    }

    // 7. seq strictly grows across sign-out and sign-in.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      const beforeSeq = sim.state.seq;
      step(sim, { type: "sign-out" });
      expect(sim.state.seq).toBeGreaterThan(beforeSeq);
      const outSeq = sim.state.seq;
      step(sim, { type: "sign-in" });
      step(sim, { type: "set-view", showingContent: true });
      step(sim, { type: "choose-atom", atomId: A });
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      expect(sim.state.seq).toBeGreaterThan(outSeq);
      const late = step(sim, { type: "open-answered", seq: beforeSeq, outcome: { kind: "opened", frame: "f-prev-user", appId: APP2 } });
      expect(late.some(e => e.type === "end-frame" && e.frame === "f-prev-user" && e.reason === "stale")).toBe(true);
    }

    // 8. choose-atom(null) from chosenAtomId === null does not cancel standalone reopen.
    {
      const sim = makeSim([{ type: "sign-in" }]);
      step(sim, { type: "request-reopen", atomId: A, appId: APP1 });
      const reopenSeq = sim.state.current!.seq;
      step(sim, { type: "choose-atom", atomId: null });
      expect(sim.state.current?.seq).toBe(reopenSeq);
      expect(sim.state.current?.kind).toBe("reopen");
    }

    // 9. drawn-closed clears drawn state so a subsequent reopen for the same (app, atom) runs again.
    {
      const sim = makeSim([{ type: "sign-in" }]);
      step(sim, { type: "request-reopen", atomId: A, appId: APP1 });
      const seq1 = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: seq1, appId: APP1 });
      step(sim, { type: "open-answered", seq: seq1, outcome: { kind: "opened", frame: "f-reopen-1", appId: APP1 } });
      expect(sim.drawnFrame).toBe("f-reopen-1");
      step(sim, { type: "drawn-closed" });
      expect(sim.drawnFrame).toBe(null);
      expect(sim.state.drawn).toBe(null);
      const effs = step(sim, { type: "request-reopen", atomId: A, appId: APP1 });
      expect(effs.some(e => e.type === "lookup-apps" && e.atomId === A)).toBe(true);
      expect(sim.state.current?.kind).toBe("reopen");
    }

    // 10. Open for B interrupting the walk of chosen A, then Don't allow, restores A.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      step(sim, { type: "request-open-in", atomId: B, appId: APP2, mode: "read" });
      expect(sim.state.current?.kind).toBe("open-in");
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      const refuseEffects = step(sim, { type: "refuse" });
      expect(sim.state.current?.kind).toBe("walk");
      expect(sim.state.current?.atomId).toBe(A);
      expect(refuseEffects.some(e => e.type === "lookup-apps" && e.atomId === A)).toBe(true);
    }

    // 11. Walk -> Edit -> Open (for B or A) -> Don't allow restores chosen A cleanly.
    for (const openTarget of [A, B]) {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      step(sim, { type: "request-explicit-mode", atomId: A, appId: APP1, mode: "edit" });
      step(sim, { type: "request-open-in", atomId: openTarget, appId: APP2, mode: "read" });
      expect(sim.state.current?.kind).toBe("open-in");
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      const refuseEffects = step(sim, { type: "refuse" });
      expect(sim.state.current?.kind).toBe("walk");
      expect(sim.state.current?.atomId).toBe(A);
      expect(refuseEffects.some(e => e.type === "lookup-apps" && e.atomId === A)).toBe(true);
    }

    // 12. Leaving an edit frame via set-view(false) emits end-frame carrying atomId and mode: "edit".
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-explicit-mode", atomId: A, appId: APP1, mode: "edit" });
      const editOpen = sim.pending.find(p => p.phase === "open")!;
      step(sim, { type: "open-answered", seq: editOpen.seq, outcome: { kind: "opened", frame: "f-edit-1", appId: APP1, mode: "edit" } });
      const leaveEffects = step(sim, { type: "set-view", showingContent: false });
      expect(leaveEffects.some(e => e.type === "end-frame" && e.frame === "f-edit-1" && e.reason === "closed" && e.atomId === A && e.mode === "edit")).toBe(true);
    }

    // 13. drawn-closed on an open frame emits end-frame with reason "closed", atomId, and mode.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-explicit-mode", atomId: A, appId: APP1, mode: "edit" });
      const editOpen = sim.pending.find(p => p.phase === "open")!;
      step(sim, { type: "open-answered", seq: editOpen.seq, outcome: { kind: "opened", frame: "f-edit-2", appId: APP1, mode: "edit" } });
      const closedEffects = step(sim, { type: "drawn-closed" });
      expect(closedEffects.some(e => e.type === "end-frame" && e.frame === "f-edit-2" && e.reason === "closed" && e.atomId === A && e.mode === "edit")).toBe(true);
    }

    // 14. open-answered while embedded-stale ends the frame as stale and clears current.
    {
      const prev = {
        ...initialOpeningState(),
        seq: 1,
        signedIn: true,
        showingContent: false,
        chosenAtomId: A,
        current: { seq: 1, kind: "walk" as const, phase: "open" as const, atomId: A, appId: APP1, mode: "read" as const, embedded: true },
      };
      const out = reduceOpening(prev, { type: "open-answered", seq: 1, outcome: { kind: "opened", frame: "f-stale", appId: APP1 } });
      expect(out.state.current).toBe(null);
      expect(out.effects.some(e => e.type === "end-frame" && e.frame === "f-stale" && e.reason === "stale")).toBe(true);
    }

    // 15. Context-menu Open with (explicit-mode -> unconsented) holds automatic walks until Don't allow.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-explicit-mode", atomId: A, appId: APP2, mode: "read" });
      const expSeq = sim.state.current!.seq;
      step(sim, { type: "open-answered", seq: expSeq, outcome: { kind: "unconsented", appId: APP2 } });
      expect(sim.state.standingAskAtomId).toBe(A);
      expect(sim.state.pane).toEqual({ kind: "unconsented", atomId: A, appId: APP2 });
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      expect(sim.state.current).toBe(null);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      expect(sim.state.pane).toEqual({ kind: "unconsented", atomId: A, appId: APP2 });
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      const openSeq = sim.state.current!.seq;
      step(sim, { type: "open-answered", seq: openSeq, outcome: { kind: "unconsented", appId: APP2 } });
      expect(sim.state.standingAskAtomId).toBe(A);
      expect(sim.state.current).toBe(null);
      const refuseEffects = step(sim, { type: "refuse" });
      expect(sim.state.standingAskAtomId).toBe(null);
      expect(sim.state.current?.kind).toBe("walk");
      expect(refuseEffects.some(e => e.type === "lookup-apps" && e.atomId === A)).toBe(true);
    }

    // 15b. Direct explicit-mode read (no prior walk) -> unconsented -> Open with -> Don't allow still replays default walk.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-explicit-mode", atomId: A, appId: APP2, mode: "read" });
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "unconsented", appId: APP2 } });
      expect(sim.state.standingAskAtomId).toBe(A);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "unconsented", appId: APP2 } });
      const refuseEffects = step(sim, { type: "refuse" });
      expect(sim.state.standingAskAtomId).toBe(null);
      expect(sim.state.current?.kind).toBe("walk");
      expect(refuseEffects.some(e => e.type === "lookup-apps" && e.atomId === A)).toBe(true);
    }

    // 16. Choosing another file ends a standing question so the first file can open again later.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-explicit-mode", atomId: A, appId: APP2, mode: "read" });
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "unconsented", appId: APP2 } });
      expect(sim.state.standingAskAtomId).toBe(A);
      step(sim, { type: "choose-atom", atomId: B });
      expect(sim.state.standingAskAtomId).toBe(null);
      step(sim, { type: "choose-atom", atomId: A });
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      expect(sim.state.current?.kind).toBe("walk");
      expect(sim.state.current?.atomId).toBe(A);
    }

    // 17. Failed Allow keeps standingAskAtomId and heldWalk; Don't allow after failed Allow replays default walk.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-explicit-mode", atomId: A, appId: APP2, mode: "read" });
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "unconsented", appId: APP2 } });
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      expect(sim.state.standingAskAtomId).toBe(A);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      expect(sim.state.standingAskAtomId).toBe(A);
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "failed", message: "boom" } });
      expect(sim.state.standingAskAtomId).toBe(A);
      expect(sim.state.current).toBe(null);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      const refuseEffects = step(sim, { type: "refuse" });
      expect(sim.state.standingAskAtomId).toBe(null);
      expect(sim.state.current?.kind).toBe("walk");
      expect(refuseEffects.some(e => e.type === "lookup-apps" && e.atomId === A)).toBe(true);
    }

    // 18. close-opened and show-non-file end drawn frames; set-view(false) ignores standalone opening/frame; already-drawn walk does not reopen.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: APP1 });
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "opened", frame: "f-emb-1", appId: APP1 } });
      const walkAgain = step(sim, { type: "request-walk", atomId: A, immediate: true });
      expect(walkAgain.some(e => e.type === "lookup-apps" || e.type === "start-open")).toBe(false);
      const nonFileEffects = step(sim, { type: "show-non-file", atomId: B, paneKind: "folder" });
      expect(nonFileEffects.some(e => e.type === "end-frame" && e.frame === "f-emb-1" && e.reason === "closed")).toBe(true);

      // close-opened ends a standalone frame.
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "opened", frame: "f-std-1", appId: APP2 } });
      // set-view(false) must NOT touch the standalone frame or opening.
      const hideView = step(sim, { type: "set-view", showingContent: false });
      expect(hideView.some(e => e.type === "end-frame" && e.frame === "f-std-1")).toBe(false);
      expect(sim.state.drawn?.frame).toBe("f-std-1");
      const closeEff = step(sim, { type: "close-opened" });
      expect(closeEff.some(e => e.type === "end-frame" && e.frame === "f-std-1" && e.reason === "closed")).toBe(true);

      // set-view(false) must NOT cancel an in-flight standalone open-in.
      step(sim, { type: "set-view", showingContent: true });
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      const stdSeq = sim.state.current!.seq;
      step(sim, { type: "set-view", showingContent: false });
      expect(sim.state.current?.seq).toBe(stdSeq);
    }

    // 19. Reopen leaves drawn frame/pane intact on no-app, failed, and unconsented; with nothing drawn, falls back to walk.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: APP1 });
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "opened", frame: "f-keep", appId: APP1 } });

      // no-app with drawn frame keeps f-keep.
      step(sim, { type: "request-reopen", atomId: A, appId: APP2 });
      expect(sim.state.drawn?.frame).toBe("f-keep");
      step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: null });
      expect(sim.state.drawn?.frame).toBe("f-keep");
      expect(sim.state.pane).toEqual({ kind: "app", atomId: A, appId: APP1 });

      // failed with drawn frame keeps f-keep and emits settled failed.
      step(sim, { type: "request-reopen", atomId: A, appId: APP2 });
      step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: APP2 });
      const failEff = step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "failed", message: "down" } });
      expect(sim.state.drawn?.frame).toBe("f-keep");
      expect(failEff.some(e => e.type === "settled" && e.kind === "reopen" && e.outcome === "failed" && e.message === "down")).toBe(true);

      // Nothing drawn (reload): reopen no-app falls back to walk on that atom.
      const reload = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
      ]);
      step(reload, { type: "request-reopen", atomId: A, appId: APP2 });
      step(reload, { type: "apps-answered", seq: reload.state.current!.seq, appId: null });
      expect(reload.state.chosenAtomId).toBe(A);
      expect(reload.state.current?.kind).toBe("walk");
    }

    // 20. Wait timer starts when entering phase "apps" (100 ms empty, 250 ms swapping), not during rest, and does not restart on apps -> open.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);

      // Rest phase does not start wait timer.
      const restEff = step(sim, { type: "request-walk", atomId: A, immediate: false });
      expect(restEff.some(e => e.type === "timer" && e.which === "wait" && e.seq !== null)).toBe(false);

      // Firing rest enters phase "apps" and starts the 100 ms wait timer (nothing drawn).
      const appsEff = step(sim, { type: "rest-timer-fired", seq: sim.state.current!.seq });
      expect(appsEff.some(e => e.type === "timer" && e.which === "wait" && e.seq === sim.state.current!.seq && e.ms === OPENING_WAIT_MS)).toBe(true);

      // Answering apps -> open for the same seq must NOT restart the wait timer.
      const openEff = step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: APP1 });
      expect(openEff.some(e => e.type === "timer" && e.which === "wait" && e.seq !== null)).toBe(false);

      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "opened", frame: "f-wait-1", appId: APP1 } });

      // Swapping to another file while f-wait-1 is drawn starts the 250 ms wait timer when entering phase "apps".
      step(sim, { type: "choose-atom", atomId: B });
      const swapEff = step(sim, { type: "request-walk", atomId: B, immediate: true });
      expect(swapEff.some(e => e.type === "timer" && e.which === "wait" && e.seq === sim.state.current!.seq && e.ms === OPENING_SWAP_WAIT_MS)).toBe(true);
      const swapOpenEff = step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: APP1 });
      expect(swapOpenEff.some(e => e.type === "timer" && e.which === "wait" && e.seq !== null)).toBe(false);
    }

    // 21. Reopen when another file is drawn closes the other frame on no-app/failed/unconsented, gets wait timers,
    // and covers the 7 targeted mutation guards.
    {
      // (a) Reopen of A while B is drawn: wait timer is 250 ms; unconsented closes B's frame and holds walk for A.
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: B },
      ]);
      step(sim, { type: "request-walk", atomId: B, immediate: true });
      step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: APP1 });
      step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "opened", frame: "f-b", appId: APP1 } });

      const reopenEff = step(sim, { type: "request-reopen", atomId: A, appId: APP2 });
      expect(reopenEff.some(e => e.type === "timer" && e.which === "wait" && e.seq === sim.state.current!.seq && e.ms === OPENING_SWAP_WAIT_MS)).toBe(true);
      step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: APP2 });
      const askEff = step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "unconsented", appId: APP2 } });
      expect(askEff.some(e => e.type === "end-frame" && e.frame === "f-b" && e.reason === "closed")).toBe(true);
      expect(sim.state.drawn).toBe(null);
      expect(sim.state.chosenAtomId).toBe(A);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });

      // (b) Reopen of A while B is drawn with no-app closes B's frame and starts walk for A.
      const simNoApp = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: B },
      ]);
      step(simNoApp, { type: "request-walk", atomId: B, immediate: true });
      step(simNoApp, { type: "apps-answered", seq: simNoApp.state.current!.seq, appId: APP1 });
      step(simNoApp, { type: "open-answered", seq: simNoApp.state.current!.seq, outcome: { kind: "opened", frame: "f-b2", appId: APP1 } });
      step(simNoApp, { type: "request-reopen", atomId: A, appId: APP2 });
      step(simNoApp, { type: "wait-timer-fired", seq: simNoApp.state.current!.seq });
      expect(simNoApp.state.pane).toEqual({ kind: "waiting", atomId: A });
      const noAppEff = step(simNoApp, { type: "apps-answered", seq: simNoApp.state.current!.seq, appId: null });
      expect(noAppEff.some(e => e.type === "end-frame" && e.frame === "f-b2" && e.reason === "closed")).toBe(true);
      expect(simNoApp.state.pane).toEqual({ kind: "idle" });
      expect(simNoApp.state.chosenAtomId).toBe(A);
      expect(simNoApp.state.current?.kind).toBe("walk");
      expect(simNoApp.state.current?.atomId).toBe(A);

      // (c) Reopen of A while B is drawn with failed closes B's frame and starts walk for A.
      const simFail = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: B },
      ]);
      step(simFail, { type: "request-walk", atomId: B, immediate: true });
      step(simFail, { type: "apps-answered", seq: simFail.state.current!.seq, appId: APP1 });
      step(simFail, { type: "open-answered", seq: simFail.state.current!.seq, outcome: { kind: "opened", frame: "f-b3", appId: APP1 } });
      step(simFail, { type: "request-reopen", atomId: A, appId: APP2 });
      step(simFail, { type: "apps-answered", seq: simFail.state.current!.seq, appId: APP2 });
      const failEff = step(simFail, { type: "open-answered", seq: simFail.state.current!.seq, outcome: { kind: "failed", message: "down" } });
      expect(failEff.some(e => e.type === "end-frame" && e.frame === "f-b3" && e.reason === "closed")).toBe(true);
      expect(simFail.state.chosenAtomId).toBe(A);
      expect(simFail.state.current?.kind).toBe("walk");

      // (d) Break 1: open-in replacing a waiting reopen holds the walk.
      const simOI = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(simOI, { type: "request-reopen", atomId: A, appId: APP2 });
      step(simOI, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      expect(simOI.state.heldWalk).toEqual({ atomId: A, immediate: true });

      // (e) Break 2 & 3: no-app fallback does NOT run when this file's frame is drawn; waiting pane cleared after reopen no-app.
      const simSame = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(simSame, { type: "request-walk", atomId: A, immediate: true });
      step(simSame, { type: "apps-answered", seq: simSame.state.current!.seq, appId: APP1 });
      step(simSame, { type: "open-answered", seq: simSame.state.current!.seq, outcome: { kind: "opened", frame: "f-a", appId: APP1 } });
      step(simSame, { type: "request-reopen", atomId: A, appId: APP2 });
      step(simSame, { type: "apps-answered", seq: simSame.state.current!.seq, appId: null });
      expect(simSame.state.drawn?.frame).toBe("f-a");
      expect(simSame.state.current).toBe(null);

      // (f) Break 4: replay never drops heldWalk while standingAskAtomId stands, and never runs over a current opening.
      const simAsk = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(simAsk, { type: "request-explicit-mode", atomId: A, appId: APP2, mode: "read" });
      step(simAsk, { type: "open-answered", seq: simAsk.state.current!.seq, outcome: { kind: "unconsented", appId: APP2 } });
      step(simAsk, { type: "request-walk", atomId: A, immediate: true });
      // Cancelling or failing another open-in for A must NOT clear heldWalk while standingAskAtomId === A.
      step(simAsk, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      step(simAsk, { type: "open-answered", seq: simAsk.state.current!.seq, outcome: { kind: "failed", message: "err" } });
      expect(simAsk.state.standingAskAtomId).toBe(A);
      expect(simAsk.state.heldWalk).toEqual({ atomId: A, immediate: true });
      // Refuse while a reopen is already current must NOT replace it with a replayed walk.
      step(simAsk, { type: "request-reopen", atomId: A, appId: APP1 });
      const activeReopenSeq = simAsk.state.current!.seq;
      expect(simAsk.state.heldWalk).toEqual({ atomId: A, immediate: true });
      step(simAsk, { type: "refuse" });
      expect(simAsk.state.current?.kind).toBe("reopen");
      expect(simAsk.state.current?.seq).toBe(activeReopenSeq);
      expect(simAsk.state.heldWalk).toEqual({ atomId: A, immediate: true });

      // (g) Break 5: close-opened clears standingAskAtomId.
      step(simAsk, { type: "close-opened" });
      expect(simAsk.state.standingAskAtomId).toBe(null);

      // (h) Break 6: cancel clears heldWalk.
      const simCancel = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(simCancel, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      step(simCancel, { type: "request-walk", atomId: A, immediate: true });
      expect(simCancel.state.heldWalk).toEqual({ atomId: A, immediate: true });
      step(simCancel, { type: "cancel" });
      expect(simCancel.state.heldWalk).toBe(null);

      // (i) Break 7: drawn-closed clears the app pane.
      const simDC = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(simDC, { type: "request-walk", atomId: A, immediate: true });
      step(simDC, { type: "apps-answered", seq: simDC.state.current!.seq, appId: APP1 });
      step(simDC, { type: "open-answered", seq: simDC.state.current!.seq, outcome: { kind: "opened", frame: "f-dc", appId: APP1 } });
      expect(simDC.state.pane.kind).toBe("app");
      step(simDC, { type: "drawn-closed" });
      expect(simDC.state.pane).toEqual({ kind: "idle" });

      // (j) Back (cancel) during reopen wait with same file's frame drawn restores app pane and frame visibility.
      const simBackWait = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(simBackWait, { type: "request-walk", atomId: A, immediate: true });
      step(simBackWait, { type: "apps-answered", seq: simBackWait.state.current!.seq, appId: APP1 });
      step(simBackWait, { type: "open-answered", seq: simBackWait.state.current!.seq, outcome: { kind: "opened", frame: "f-bw", appId: APP1 } });
      step(simBackWait, { type: "request-reopen", atomId: A, appId: APP2 });
      step(simBackWait, { type: "wait-timer-fired", seq: simBackWait.state.current!.seq });
      expect(simBackWait.state.pane).toEqual({ kind: "waiting", atomId: A });
      expect(simBackWait.frameHidden).toBe(true);
      step(simBackWait, { type: "cancel" });
      expect(simBackWait.state.current).toBe(null);
      expect(simBackWait.state.pane).toEqual({ kind: "app", atomId: A, appId: APP1 });
      expect(simBackWait.frameHidden).toBe(false);

      // (k) Stale open answer while another file's frame is hidden restores the drawn frame.
      const simStaleHidden = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: B },
      ]);
      step(simStaleHidden, { type: "request-walk", atomId: B, immediate: true });
      step(simStaleHidden, { type: "apps-answered", seq: simStaleHidden.state.current!.seq, appId: APP1 });
      step(simStaleHidden, { type: "open-answered", seq: simStaleHidden.state.current!.seq, outcome: { kind: "opened", frame: "f-sh", appId: APP1 } });
      step(simStaleHidden, { type: "request-reopen", atomId: A, appId: APP2 });
      const shSeq = simStaleHidden.state.current!.seq;
      step(simStaleHidden, { type: "apps-answered", seq: shSeq, appId: APP2 });
      step(simStaleHidden, { type: "wait-timer-fired", seq: shSeq });
      expect(simStaleHidden.frameHidden).toBe(true);
      step(simStaleHidden, { type: "open-answered", seq: shSeq, outcome: { kind: "stale" } });
      expect(simStaleHidden.state.current).toBe(null);
      expect(simStaleHidden.state.pane).toEqual({ kind: "app", atomId: B, appId: APP1 });
      expect(simStaleHidden.frameHidden).toBe(false);

      // (l) Reopen with nothing drawn waits OPENING_WAIT_MS (100 ms), not OPENING_SWAP_WAIT_MS (250 ms).
      const simEmptyReopen = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
      ]);
      const emptyReopenEff = step(simEmptyReopen, { type: "request-reopen", atomId: A, appId: APP2 });
      expect(emptyReopenEff.some(e => e.type === "timer" && e.which === "wait" && e.seq === simEmptyReopen.state.current!.seq && e.ms === OPENING_WAIT_MS)).toBe(true);
    }
  });

  test("seeded random-order property: drawn frame hidden iff waiting; idle has no hidden frame or waiting sign", () => {
    let seed = 0x31688901;
    const nextRand = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const walks = 2_000;
    const stepsPerWalk = 25;
    let totalSteps = 0;
    let cancelWhileHidden = 0;

    for (let w = 0; w < walks; w++) {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: w % 2 === 0 },
      ]);
      for (let i = 0; i < stepsPerWalk; i++) {
        const evs = candidateEvents(sim);
        if (sim.state.signedIn) {
          evs.push({ type: "request-reopen", atomId: B, appId: APP2 });
          // Bias the walk toward drawing frames, entering `reopen` wait, and cancelling mid-wait
          // so `cancel` while a drawn frame is hidden runs frequently.
          if (sim.state.drawn === null && sim.state.current === null && sim.state.showingContent && sim.state.chosenAtomId !== null) {
            for (let k = 0; k < 4; k++) evs.push({ type: "request-walk", atomId: sim.state.chosenAtomId, immediate: true });
          }
          if (sim.state.drawn !== null && sim.state.current === null) {
            for (let k = 0; k < 6; k++) {
              evs.push({ type: "request-reopen", atomId: sim.state.drawn.atomId, appId: APP2 });
              evs.push({ type: "request-reopen", atomId: B, appId: APP2 });
            }
          }
          if (sim.state.waitTimerSeq !== null) {
            for (let k = 0; k < 8; k++) evs.push({ type: "wait-timer-fired", seq: sim.state.waitTimerSeq });
          }
          if (sim.state.drawn !== null && sim.frameHidden) {
            for (let k = 0; k < 10; k++) evs.push({ type: "cancel" });
          }
        }
        const ev = evs[Math.floor(nextRand() * evs.length)]!;
        if (ev.type === "cancel" && sim.state.drawn !== null && sim.frameHidden) {
          cancelWhileHidden++;
        }
        // For random-walk visibility checking we run `reduceOpening` directly with our mirrored
        // `frameHidden` state so cross-atom `reopen(B)` orders do not trip the single-file BFS tracker.
        const { state, effects } = reduceOpening(sim.state, ev);
        sim.state = state;
        for (const eff of effects) {
          if (eff.type === "lookup-apps") {
            sim.pending.push({
              seq: eff.seq,
              atomId: eff.atomId,
              phase: "apps",
              kind: state.current?.kind ?? "walk",
              frameId: `f-${sim.nextFrame++}`,
            });
          } else if (eff.type === "start-open") {
            sim.pending.push({
              seq: eff.seq,
              atomId: eff.atomId,
              phase: "open",
              kind: eff.kind,
              frameId: `f-${sim.nextFrame++}`,
            });
          } else if (eff.type === "draw-frame") {
            sim.drawnFrame = eff.frame;
            sim.frameHidden = false;
          } else if (eff.type === "end-frame") {
            if (sim.drawnFrame === eff.frame) {
              sim.drawnFrame = null;
              sim.frameHidden = false;
            } else if (eff.reason !== "stale") {
              sim.frameHidden = false;
            }
          } else if (eff.type === "pane-changed") {
            sim.frameHidden = state.drawn !== null && shouldHideDrawnFrame(eff.pane, false);
          }
        }
        if (ev.type === "apps-answered") {
          sim.pending = sim.pending.filter(p => !(p.seq === ev.seq && p.phase === "apps"));
        }
        if (ev.type === "open-answered") {
          sim.pending = sim.pending.filter(p => !(p.seq === ev.seq && p.phase === "open"));
        }
        if (state.drawn !== null && sim.frameHidden) {
          expect(state.pane.kind).toBe("waiting");
        }
        if (state.current === null) {
          expect(sim.frameHidden).toBe(false);
          expect(state.pane.kind).not.toBe("waiting");
          if (state.drawn !== null && state.drawn.embedded) {
            expect(state.pane.kind).not.toBe("idle");
          }
        }
        totalSteps++;
      }
    }

    expect(cancelWhileHidden).toBeGreaterThanOrEqual(50);
    expect(totalSteps).toBe(walks * stepsPerWalk);
  });

  test("shouldHideDrawnFrame, reachable restoreDrawnPane sites, and replayHeldWalk standing-ask preservation", () => {
    // Item 2: single hiding rule covers every pane kind with seeking false/true.
    for (const kind of ["idle", "waiting", "app", "folder", "no-app", "unconsented", "failed"] as const) {
      expect(shouldHideDrawnFrame({ kind }, true)).toBe(true);
      expect(shouldHideDrawnFrame({ kind }, false)).toBe(kind === "waiting");
    }

    const withStandaloneA = () => {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: false }]);
      step(sim, { type: "request-reopen", atomId: A, appId: APP1 });
      const seq1 = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: seq1, appId: APP1 });
      step(sim, { type: "open-answered", seq: seq1, outcome: { kind: "opened", frame: "f-a", appId: APP1 } });
      expect(sim.state.drawn?.atomId).toBe(A);
      expect(sim.state.drawn?.embedded).toBe(false);
      return sim;
    };

    // Item 3 (onSetView): standalone A drawn, walk(B) waiting, open-in(B) replaces walk keeping waiting pane,
    // then set-view(false) cancels open-in -> restores app(A), never idle.
    {
      const sim = withStandaloneA();
      step(sim, { type: "set-view", showingContent: true });
      step(sim, { type: "choose-atom", atomId: B });
      step(sim, { type: "request-walk", atomId: B, immediate: true });
      step(sim, { type: "wait-timer-fired", seq: sim.state.current!.seq });
      expect(sim.state.pane.kind).toBe("waiting");
      step(sim, { type: "request-open-in", atomId: B, appId: APP2, mode: "read" });
      step(sim, { type: "set-view", showingContent: false });
      expect(sim.state.pane).toEqual({ kind: "app", atomId: A, appId: APP1 });
    }

    // Item 3 (reopen unconsented on same drawn atom A): restores app(A), never idle.
    {
      const sim = withStandaloneA();
      step(sim, { type: "request-reopen", atomId: A, appId: APP2 });
      const seq2 = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: seq2, appId: APP2 });
      step(sim, { type: "wait-timer-fired", seq: seq2 });
      expect(sim.state.pane.kind).toBe("waiting");
      step(sim, { type: "open-answered", seq: seq2, outcome: { kind: "unconsented", appId: APP2 } });
      expect(sim.state.pane).toEqual({ kind: "app", atomId: A, appId: APP1 });
    }

    // Item 3 (reopen failed on same drawn atom A): restores app(A), never idle.
    {
      const sim = withStandaloneA();
      step(sim, { type: "request-reopen", atomId: A, appId: APP2 });
      const seq2 = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: seq2, appId: APP2 });
      step(sim, { type: "wait-timer-fired", seq: seq2 });
      expect(sim.state.pane.kind).toBe("waiting");
      step(sim, { type: "open-answered", seq: seq2, outcome: { kind: "failed", message: "boom" } });
      expect(sim.state.pane).toEqual({ kind: "app", atomId: A, appId: APP1 });
    }

    // Item 3 (onRefuse with waiting pane and no held walk): restores app(A), never idle.
    {
      const sim = withStandaloneA();
      step(sim, { type: "request-reopen", atomId: A, appId: APP2 });
      const seq2 = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: seq2, appId: APP2 });
      step(sim, { type: "wait-timer-fired", seq: seq2 });
      expect(sim.state.pane.kind).toBe("waiting");
      step(sim, { type: "request-open-in", atomId: A, appId: APP2, mode: "read" });
      expect(sim.state.heldWalk).toBe(null);
      step(sim, { type: "refuse" });
      expect(sim.state.pane).toEqual({ kind: "app", atomId: A, appId: APP1 });
    }

    // Item 4: replayHeldWalk checks standingAskAtomId BEFORE dropping heldWalk (stale answer preserves heldWalk).
    {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: true }, { type: "choose-atom", atomId: A }]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      step(sim, { type: "request-open-in", atomId: A, appId: APP1, mode: "read" });
      const firstOpenIn = sim.state.current!.seq;
      step(sim, { type: "open-answered", seq: firstOpenIn, outcome: { kind: "unconsented", appId: APP1 } });
      expect(sim.state.standingAskAtomId).toBe(A);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      step(sim, { type: "request-open-in", atomId: A, appId: APP1, mode: "read" });
      const retryOpenIn = sim.state.current!.seq;
      step(sim, { type: "open-answered", seq: retryOpenIn, outcome: { kind: "stale" } });
      expect(sim.state.standingAskAtomId).toBe(A);
      expect(sim.state.heldWalk).toEqual({ atomId: A, immediate: true });
      step(sim, { type: "refuse" });
      expect(sim.state.standingAskAtomId).toBe(null);
      expect(sim.state.current?.kind).toBe("walk");
      expect(sim.state.current?.atomId).toBe(A);
    }

    // Explicit-mode started while not showing content / chosenAtomId === null
    // is stopped by isEmbeddedStale in both onWaitTimerFired and onAppsAnswered (never asks consent over Home).
    {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: false }, { type: "choose-atom", atomId: null }]);
      step(sim, { type: "request-explicit-mode", atomId: A, appId: null, mode: "edit" });
      const seq = sim.state.current!.seq;
      const afterWait = reduceOpening(sim.state, { type: "wait-timer-fired", seq });
      expect(afterWait.state.pane.kind).toBe("idle");
      const afterApps = reduceOpening(afterWait.state, { type: "apps-answered", seq, appId: APP1 });
      expect(afterApps.state.current).toBe(null);
      expect(afterApps.effects.some(e => e.type === "start-open")).toBe(false);
    }

    // SH13: Don't allow with abandonDrawn closes the drawn frame immediately and shows the unconsented notice for that file.
    {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: true }, { type: "choose-atom", atomId: A }]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      const seq = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq, appId: APP1 });
      step(sim, { type: "open-answered", seq, outcome: { kind: "opened", frame: "f-aborted", appId: APP1, mode: "read" } });
      expect(sim.state.drawn?.frame).toBe("f-aborted");
      step(sim, { type: "request-open-in", atomId: A, appId: APP1, mode: "edit" });
      const effs = step(sim, { type: "refuse", abandonDrawn: true });
      expect(sim.state.drawn).toBe(null);
      expect(sim.state.pane).toEqual({ kind: "unconsented", atomId: A, appId: APP1 });
      expect(effs.some(e => e.type === "end-frame" && e.frame === "f-aborted" && e.reason === "closed")).toBe(true);
    }

    // S2 item 2: reopen immediately after view Loading enters waiting with 0 ms delay (no timer).
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      const openSeq = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: openSeq, appId: APP1 });
      step(sim, { type: "open-answered", seq: openSeq, outcome: { kind: "opened", frame: "/f/a", appId: APP1 } });

      const afterLoadRes = reduceOpening(sim.state, { type: "request-reopen", atomId: B, appId: APP2, afterLoading: true });
      expect(afterLoadRes.state.pane).toEqual({ kind: "waiting", atomId: B });
      expect(afterLoadRes.effects.some(e => e.type === "timer" && e.which === "wait" && e.seq !== null)).toBe(false);

      const delayedRes = reduceOpening(sim.state, { type: "request-reopen", atomId: B, appId: APP2, afterLoading: false });
      expect(delayedRes.state.pane).toEqual({ kind: "app", atomId: A, appId: APP1 });
      expect(delayedRes.effects.some(e => e.type === "timer" && e.which === "wait" && e.ms === OPENING_SWAP_WAIT_MS)).toBe(true);
    }

    // S2 item 8: reopen apps-answered with goneMessage closes drawn frame and does not start a walk.
    {
      const sim = makeSim([
        { type: "sign-in" },
        { type: "set-view", showingContent: true },
        { type: "choose-atom", atomId: A },
      ]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      const openSeq = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: openSeq, appId: APP1 });
      step(sim, { type: "open-answered", seq: openSeq, outcome: { kind: "opened", frame: "/f/a", appId: APP1 } });

      step(sim, { type: "request-reopen", atomId: B, appId: APP2 });
      const reopenSeq = sim.state.current!.seq;
      const goneEffs = step(sim, { type: "apps-answered", seq: reopenSeq, appId: null, goneMessage: "That item is no longer here." });
      expect(sim.state.drawn).toBe(null);
      expect(sim.state.current).toBe(null);
      expect(goneEffs.some(e => e.type === "end-frame" && e.frame === "/f/a")).toBe(true);
      expect(goneEffs.some(e => e.type === "settled" && e.outcome === "failed" && e.message === "That item is no longer here.")).toBe(true);
      expect(goneEffs.some(e => e.type === "lookup-apps")).toBe(false);
    }

    // C1: Forward back to the already-drawn standalone app B while slow reopen A is waiting clears A and restores B.
    {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: true }, { type: "choose-atom", atomId: B }]);
      step(sim, { type: "request-open-in", atomId: B, appId: APP2, mode: "read" });
      const bSeq = sim.state.current!.seq;
      step(sim, { type: "open-answered", seq: bSeq, outcome: { kind: "opened", frame: "/f/b", appId: APP2 } });
      step(sim, { type: "request-reopen", atomId: A, appId: APP1 });
      const aSeq = sim.state.current!.seq;
      step(sim, { type: "wait-timer-fired", seq: aSeq });
      expect(sim.state.pane.kind).toBe("waiting");
      step(sim, { type: "request-reopen", atomId: B, appId: APP2 });
      expect(sim.state.current).toBe(null);
      expect(sim.state.pane).toEqual({ kind: "app", atomId: B, appId: APP2 });
      expect(sim.state.seq).toBeGreaterThan(aSeq);
    }

    // D7: explicit-mode onto a DIFFERENT app on the same atom shows waiting once wait-timer fires.
    {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: true }, { type: "choose-atom", atomId: A }]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      const wSeq = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: wSeq, appId: APP1 });
      step(sim, { type: "open-answered", seq: wSeq, outcome: { kind: "opened", frame: "/f/a1", appId: APP1 } });
      step(sim, { type: "request-explicit-mode", atomId: A, appId: APP2, mode: "read" });
      const eSeq = sim.state.current!.seq;
      step(sim, { type: "wait-timer-fired", seq: eSeq });
      expect(sim.state.pane).toEqual({ kind: "waiting", atomId: A });
    }

    // E1 (Design 1): reopen apps lookup failing (500/offline) closes another file's frame, clears waiting, and settles failed.
    {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: true }, { type: "choose-atom", atomId: A }]);
      step(sim, { type: "request-open-in", atomId: A, appId: APP1, mode: "read" });
      const aSeq = sim.state.current!.seq;
      step(sim, { type: "open-answered", seq: aSeq, outcome: { kind: "opened", frame: "/f/a1", appId: APP1 } });
      step(sim, { type: "request-reopen", atomId: B, appId: APP2 });
      const rSeq = sim.state.current!.seq;
      step(sim, { type: "wait-timer-fired", seq: rSeq });
      const effs = step(sim, { type: "apps-answered", seq: rSeq, appId: null, failedMessage: "Server error." });
      expect(sim.state.current).toBe(null);
      expect(sim.state.drawn).toBe(null);
      expect(sim.state.pane).toEqual({ kind: "idle" });
      expect(effs.some(e => e.type === "end-frame" && e.frame === "/f/a1" && e.reason === "closed")).toBe(true);
      expect(effs.some(e => e.type === "settled" && e.outcome === "failed" && e.message === "Server error.")).toBe(true);
    }

    // E1 (same atom): reopen apps lookup failing for the already-drawn atom keeps that atom's frame drawn.
    {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: true }, { type: "choose-atom", atomId: A }]);
      step(sim, { type: "request-open-in", atomId: A, appId: APP1, mode: "read" });
      const aSeq = sim.state.current!.seq;
      step(sim, { type: "open-answered", seq: aSeq, outcome: { kind: "opened", frame: "/f/a1", appId: APP1 } });
      step(sim, { type: "request-reopen", atomId: A, appId: APP2 });
      const rSeq = sim.state.current!.seq;
      step(sim, { type: "wait-timer-fired", seq: rSeq });
      const effs = step(sim, { type: "apps-answered", seq: rSeq, appId: null, failedMessage: "Server error." });
      expect(sim.state.current).toBe(null);
      expect(sim.state.pane).toEqual({ kind: "app", atomId: A, appId: APP1 });
      expect(effs.some(e => e.type === "end-frame")).toBe(false);
      expect(effs.some(e => e.type === "settled" && e.outcome === "failed" && e.message === "Server error.")).toBe(true);
    }

    // PA4: walk and explicit-mode apps lookup failures show a failed pane (never "no-app") and close any embedded frame.
    for (const kind of ["walk", "explicit-mode"] as const) {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: true }, { type: "choose-atom", atomId: A }]);
      if (kind === "walk") {
        step(sim, { type: "request-walk", atomId: A, immediate: true });
      } else {
        step(sim, { type: "request-explicit-mode", atomId: A, appId: null, mode: "read" });
      }
      const seq = sim.state.current!.seq;
      const effs = step(sim, { type: "apps-answered", seq, appId: null, failedMessage: "Could not load apps." });
      expect(sim.state.current).toBe(null);
      expect(sim.state.pane).toEqual({ kind: "failed", atomId: A, message: "Could not load apps." });
      expect(effs.some(e => e.type === "settled" && e.outcome === "failed" && e.message === "Could not load apps.")).toBe(true);
    }

    // K3, C1: walk and explicit-mode apps lookup returning `goneMessage` clear current/waiting, close any embedded frame,
    // emit settled("failed", goneMessage), and never leave a red `failed` pane.
    for (const kind of ["walk", "explicit-mode"] as const) {
      const sim = makeSim([{ type: "sign-in" }, { type: "set-view", showingContent: true }, { type: "choose-atom", atomId: A }]);
      step(sim, { type: "request-walk", atomId: A, immediate: true });
      const prevSeq = sim.state.current!.seq;
      step(sim, { type: "apps-answered", seq: prevSeq, appId: APP1 });
      step(sim, { type: "open-answered", seq: prevSeq, outcome: { kind: "opened", frame: "/f/a-prev", appId: APP1 } });
      if (kind === "walk") {
        step(sim, { type: "choose-atom", atomId: B });
        step(sim, { type: "request-walk", atomId: B, immediate: true });
      } else {
        step(sim, { type: "choose-atom", atomId: B });
        step(sim, { type: "request-explicit-mode", atomId: B, appId: null, mode: "read" });
      }
      const seq = sim.state.current!.seq;
      const effs = step(sim, { type: "apps-answered", seq, appId: null, goneMessage: "What you were viewing is no longer available." });
      expect(sim.state.current).toBe(null);
      expect(sim.state.pane.kind).not.toBe("failed");
      expect(effs.some(e => e.type === "end-frame" && e.frame === "/f/a-prev" && e.reason === "closed")).toBe(true);
      expect(
        effs.some(e => e.type === "settled" && e.outcome === "failed" && e.message === "What you were viewing is no longer available."),
      ).toBe(true);
    }
  });

  test("adopt-pane adopts cold panes without duplicate pane-changed and clears them on set-view(false) / close-opened", () => {
    // Adopts folder, no-app, failed, and waiting without emitting pane-changed.
    for (const pane of [
      { kind: "folder", atomId: A },
      { kind: "no-app", atomId: A },
      { kind: "failed", atomId: A, message: "Offline." },
      { kind: "waiting", atomId: A },
    ] as const) {
      const base = reduceOpening(
        reduceOpening(initialOpeningState(), { type: "sign-in" }).state,
        { type: "set-view", showingContent: true },
      ).state;
      const adopted = reduceOpening(base, { type: "adopt-pane", pane });
      expect(adopted.state.pane).toEqual(pane);
      expect(adopted.effects).toEqual([]);

      // Switching back to List (`set-view(false)`) transitions adopted cold pane back to idle.
      const toList = reduceOpening(adopted.state, { type: "set-view", showingContent: false });
      expect(toList.state.pane).toEqual({ kind: "idle" });
      expect(toList.effects).toContainEqual({ type: "pane-changed", pane: { kind: "idle" } });

      // Closing opened transitions adopted cold pane back to idle.
      const closed = reduceOpening(adopted.state, { type: "close-opened" });
      expect(closed.state.pane).toEqual({ kind: "idle" });
      expect(closed.effects).toContainEqual({ type: "pane-changed", pane: { kind: "idle" } });
    }

    // Never adopts `app` or `unconsented`.
    const clean = reduceOpening(initialOpeningState(), { type: "sign-in" }).state;
    expect(reduceOpening(clean, { type: "adopt-pane", pane: { kind: "app", atomId: A, appId: APP1 } }).state.pane).toEqual({ kind: "idle" });
    expect(reduceOpening(clean, { type: "adopt-pane", pane: { kind: "unconsented", atomId: A, appId: APP1 } }).state.pane).toEqual({ kind: "idle" });

    // Ignores adopt-pane when current, drawn, or standingAskAtomId is non-null.
    const sim = makeSim([
      { type: "sign-in" },
      { type: "set-view", showingContent: true },
      { type: "choose-atom", atomId: A },
    ]);
    step(sim, { type: "request-walk", atomId: A, immediate: true });
    const withCurrent = reduceOpening(sim.state, { type: "adopt-pane", pane: { kind: "folder", atomId: B } });
    expect(withCurrent.state.pane).toEqual(sim.state.pane);
    expect(withCurrent.effects).toEqual([]);

    const seq = sim.state.current!.seq;
    step(sim, { type: "apps-answered", seq, appId: APP1 });
    step(sim, { type: "open-answered", seq, outcome: { kind: "opened", frame: "/f/a", appId: APP1 } });
    const withDrawn = reduceOpening(sim.state, { type: "adopt-pane", pane: { kind: "folder", atomId: B } });
    expect(withDrawn.state.pane).toEqual(sim.state.pane);
    expect(withDrawn.effects).toEqual([]);

    const askState: OpeningState = { ...clean, standingAskAtomId: A };
    const withAsk = reduceOpening(askState, { type: "adopt-pane", pane: { kind: "folder", atomId: B } });
    expect(withAsk.state.pane).toEqual({ kind: "idle" });
    expect(withAsk.effects).toEqual([]);
  });

  test("waitedMs carries over cold wait time to walk, explicit-mode, and swap timers (UX5)", () => {
    const base = reduceOpening(
      reduceOpening(initialOpeningState(), { type: "sign-in" }).state,
      { type: "set-view", showingContent: true },
    ).state;
    const chosen = reduceOpening(base, { type: "choose-atom", atomId: A }).state;

    // 1. waitedMs: 70 -> wait timer is 30 ms (100 - 70).
    const r70 = reduceOpening(chosen, { type: "request-walk", atomId: A, immediate: true, waitedMs: 70 });
    expect(r70.effects).toContainEqual({ type: "timer", which: "wait", seq: r70.state.current!.seq, ms: 30 });

    // 2. waitedMs: 120 -> immediate waiting pane with no wait timer.
    const r120 = reduceOpening(chosen, { type: "request-explicit-mode", atomId: A, appId: APP1, mode: "edit", waitedMs: 120 });
    expect(r120.state.pane).toEqual({ kind: "waiting", atomId: A });
    expect(r120.effects.some(e => e.type === "timer" && e.which === "wait")).toBe(false);

    // 3. waitedMs: 70 with a different drawn atom (swap = 250 ms) -> wait timer is 180 ms.
    const sim = makeSim([
      { type: "sign-in" },
      { type: "set-view", showingContent: true },
      { type: "choose-atom", atomId: A },
    ]);
    step(sim, { type: "request-walk", atomId: A, immediate: true });
    const seq = sim.state.current!.seq;
    step(sim, { type: "apps-answered", seq, appId: APP1 });
    step(sim, { type: "open-answered", seq, outcome: { kind: "opened", frame: "/f/a", appId: APP1 } });
    const chosenB = reduceOpening(sim.state, { type: "choose-atom", atomId: B }).state;
    const rSwap = reduceOpening(chosenB, { type: "request-walk", atomId: B, immediate: true, waitedMs: 70 });
    expect(rSwap.effects).toContainEqual({ type: "timer", which: "wait", seq: rSwap.state.current!.seq, ms: 180 });
  });

  test("failed explicit edit opening preserves mode and caret across repeated retries", () => {
    const sim = makeSim([
      { type: "sign-in" },
      { type: "set-view", showingContent: true },
      { type: "choose-atom", atomId: A },
    ]);

    // 1st attempt fails during apps lookup -> keeps mode: "edit", caret: "end".
    step(sim, { type: "request-explicit-mode", atomId: A, appId: null, mode: "edit", caret: "end" });
    step(sim, { type: "apps-answered", seq: sim.state.current!.seq, appId: null, failedMessage: "Couldn’t find apps." });
    expect(sim.state.pane).toEqual({ kind: "failed", atomId: A, message: "Couldn’t find apps.", mode: "edit", caret: "end" });

    // 2nd attempt (retry with saved mode/caret) fails during /open -> STILL keeps mode: "edit", caret: "end", and resolved appId.
    step(sim, { type: "request-explicit-mode", atomId: A, appId: null, mode: "edit", caret: "end" });
    const seq2 = sim.state.current!.seq;
    step(sim, { type: "apps-answered", seq: seq2, appId: APP1 });
    step(sim, { type: "open-answered", seq: seq2, outcome: { kind: "failed", message: "Open failed." } });
    expect(sim.state.pane).toEqual({ kind: "failed", atomId: A, message: "Open failed.", mode: "edit", caret: "end", appId: APP1 });

    // 3rd attempt (retry again) still opens in edit mode.
    step(sim, { type: "request-explicit-mode", atomId: A, appId: null, mode: "edit", caret: "end" });
    const seq3 = sim.state.current!.seq;
    step(sim, { type: "apps-answered", seq: seq3, appId: APP1 });
    const openFx = step(sim, { type: "open-answered", seq: seq3, outcome: { kind: "opened", frame: "/f/a", appId: APP1, mode: "edit" } });
    expect(openFx.some(e => e.type === "draw-frame" && e.mode === "edit")).toBe(true);

    // Explicit app choice (APP2) is preserved across a failed edit open so retry uses APP2.
    step(sim, { type: "request-explicit-mode", atomId: A, appId: APP2, mode: "edit", caret: "end" });
    step(sim, { type: "open-answered", seq: sim.state.current!.seq, outcome: { kind: "failed", message: "Open failed." } });
    expect(sim.state.pane).toEqual({ kind: "failed", atomId: A, message: "Open failed.", mode: "edit", caret: "end", appId: APP2 });
  });
});
