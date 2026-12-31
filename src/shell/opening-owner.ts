// SH10, SH13, UX11, SC1: single pure owner for all opening decisions.
// Knows no fetch, no timer, no signal, and no DOM: takes the current state and an event,
// and returns the next state together with the effects the shell must carry out.
//
// Precedence across the five opening sources:
// - `open-in` (Open / Open with / Allow): press of the person. Replaces walk, live-reload,
//   explicit-mode, reopen, and an older open-in. A walk for the same atom is held and
//   replayed if open-in ends without opening while the content view is showing that atom.
// - `explicit-mode` (Edit / Done / Continue / Show / Open again): press of the person.
//   Replaces walk, live-reload, explicit-mode, reopen, and open-in.
// - `reopen` (history forward / reload at an app step): navigation by the person. Starts
//   in the `apps` lookup phase, replaces all other sources, and accepts only the app named
//   by the history step.
// - `walk` (Explorer / Open / PhoneRead automatic preview): replaces only another walk or
//   live-reload.
// - `live-reload` (background refresh of an uninteracted embedded reading frame): starts
//   only when idle on an uninteracted embedded read frame for the currently chosen atom.
//   Replaced by any other source or by frame interaction.
//
// `seq` only ever increases, including across cancel, refuse, close, and sign-out, so a late
// answer from an earlier request can never match a later one.

import { shouldHideDrawnFrame, type OpeningPaneState } from "./opening-pane";
export { shouldHideDrawnFrame, type OpeningPaneState };

export type OwnerOpenMode = "read" | "edit";
export type OpeningKind = "walk" | "explicit-mode" | "open-in" | "live-reload" | "reopen";
export type OpeningPhase = "rest" | "apps" | "open";
export type SettleOutcome = "opened" | "asked" | "failed" | "no-app" | "replaced";

export interface ActiveOpening {
  seq: number;
  kind: OpeningKind;
  phase: OpeningPhase;
  atomId: string;
  appId: string | null;
  mode: OwnerOpenMode;
  caret?: "end";
  embedded: boolean;
  afterLoading?: boolean;
  waitedMs?: number;
}

export interface DrawnFrame {
  frame: string;
  atomId: string;
  appId: string;
  mode: OwnerOpenMode;
  caret?: "end";
  embedded: boolean;
}

export interface HeldWalk {
  atomId: string;
  immediate: boolean;
}

export interface OpeningState {
  seq: number;
  signedIn: boolean;
  showingContent: boolean;
  chosenAtomId: string | null;
  standingAskAtomId: string | null;
  current: ActiveOpening | null;
  heldWalk: HeldWalk | null;
  drawn: DrawnFrame | null;
  pane: OpeningPaneState;
  frameInteracted: boolean;
  restTimerSeq: number | null;
  waitTimerSeq: number | null;
}

export type OpenOutcome =
  | { kind: "opened"; frame: string; appId: string; mode?: OwnerOpenMode }
  | { kind: "unconsented"; appId: string }
  | { kind: "failed"; message: string }
  | { kind: "stale" };

export type OpeningEvent =
  | { type: "sign-in" }
  | { type: "sign-out" }
  | { type: "set-view"; showingContent: boolean }
  | { type: "choose-atom"; atomId: string | null }
  | { type: "adopt-pane"; pane: OpeningPaneState }
  | { type: "show-non-file"; atomId: string; paneKind: "folder" | "no-app" }
  | { type: "request-walk"; atomId: string; immediate: boolean; waitedMs?: number }
  | { type: "request-explicit-mode"; atomId: string; appId: string | null; mode: OwnerOpenMode; caret?: "end"; waitedMs?: number }
  | { type: "request-open-in"; atomId: string; appId: string; mode: OwnerOpenMode }
  | { type: "request-reopen"; atomId: string; appId: string; afterLoading?: boolean }
  | { type: "request-live-reload"; atomId: string; appId: string }
  | { type: "frame-interacted" }
  | { type: "rest-timer-fired"; seq: number }
  | { type: "wait-timer-fired"; seq: number }
  | { type: "apps-answered"; seq: number; appId: string | null; goneMessage?: string; failedMessage?: string }
  | { type: "open-answered"; seq: number; outcome: OpenOutcome }
  | { type: "refuse"; abandonDrawn?: boolean }
  | { type: "cancel" }
  | { type: "close-opened" }
  | { type: "drawn-closed" };

export type OpeningEffect =
  | { type: "timer"; which: "rest" | "wait"; seq: number | null; ms?: number }
  | { type: "lookup-apps"; seq: number; atomId: string }
  | { type: "start-open"; seq: number; kind: OpeningKind; atomId: string; appId: string; mode: OwnerOpenMode; embedded: boolean }
  | { type: "draw-frame"; seq: number; frame: string; atomId: string; appId: string; mode: OwnerOpenMode; embedded: boolean }
  | { type: "end-frame"; frame: string; reason: "stale" | "replaced" | "closed"; atomId?: string; mode?: OwnerOpenMode }
  | { type: "settled"; kind: OpeningKind; seq: number; atomId: string; outcome: SettleOutcome; message?: string }
  | { type: "pane-changed"; pane: OpeningPaneState };

export const OPENING_REST_MS = 60;
export const OPENING_WAIT_MS = 100;
/** Delay before hiding another file's drawn frame and showing the waiting sign (UX11). */
export const OPENING_SWAP_WAIT_MS = 250;

const IDLE_PANE: OpeningPaneState = { kind: "idle" };

export function initialOpeningState(): OpeningState {
  return {
    seq: 0,
    signedIn: false,
    showingContent: false,
    chosenAtomId: null,
    standingAskAtomId: null,
    current: null,
    heldWalk: null,
    drawn: null,
    pane: IDLE_PANE,
    frameInteracted: false,
    restTimerSeq: null,
    waitTimerSeq: null,
  };
}

interface Context {
  state: OpeningState;
  effects: OpeningEffect[];
}

function samePane(a: OpeningPaneState, b: OpeningPaneState): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "idle":
      return true;
    case "waiting":
      return b.kind === "waiting" && a.atomId === b.atomId;
    case "app":
      return b.kind === "app" && a.atomId === b.atomId && a.appId === b.appId;
    case "folder":
      return b.kind === "folder" && a.atomId === b.atomId;
    case "no-app":
      return b.kind === "no-app" && a.atomId === b.atomId;
    case "unconsented":
      return b.kind === "unconsented" && a.atomId === b.atomId && a.appId === b.appId;
    case "failed":
      return b.kind === "failed" && a.atomId === b.atomId && a.message === b.message && a.mode === b.mode && a.caret === b.caret && a.appId === b.appId;
  }
}

function isPaneSettledFor(pane: OpeningPaneState, atomId: string): boolean {
  return pane.kind !== "idle" && pane.kind !== "waiting" && pane.atomId === atomId;
}

function isUserPress(kind: OpeningKind): boolean {
  return kind === "open-in" || kind === "explicit-mode" || kind === "reopen";
}

function isEmbeddedStale(state: OpeningState, active: ActiveOpening): boolean {
  if (!active.embedded) return false;
  if (!state.showingContent) return true;
  return state.chosenAtomId !== null && state.chosenAtomId !== active.atomId;
}

function setPane(ctx: Context, next: OpeningPaneState): void {
  if (samePane(ctx.state.pane, next)) return;
  ctx.state.pane = next;
  ctx.effects.push({ type: "pane-changed", pane: next });
}

function clearWaitingPane(ctx: Context): void {
  if (ctx.state.pane.kind === "waiting") {
    setPane(ctx, IDLE_PANE);
  }
}

function clearContentPane(ctx: Context): void {
  if (ctx.state.pane.kind === "waiting" || ctx.state.pane.kind === "app") {
    setPane(ctx, IDLE_PANE);
  }
}

function setTimer(ctx: Context, which: "rest" | "wait", seq: number | null, ms?: number): void {
  const key = which === "rest" ? "restTimerSeq" : "waitTimerSeq";
  if (seq === null && ctx.state[key] === null) return;
  ctx.state[key] = seq;
  if (seq === null) {
    ctx.effects.push({ type: "timer", which, seq: null });
  } else {
    ctx.effects.push({ type: "timer", which, seq, ms });
  }
}

function emitSettled(ctx: Context, active: ActiveOpening, outcome: SettleOutcome, message?: string): void {
  if (active.kind !== "walk" && active.kind !== "explicit-mode" && active.kind !== "open-in" && active.kind !== "reopen") return;
  if (message !== undefined) {
    ctx.effects.push({ type: "settled", kind: active.kind, seq: active.seq, atomId: active.atomId, outcome, message });
  } else {
    ctx.effects.push({ type: "settled", kind: active.kind, seq: active.seq, atomId: active.atomId, outcome });
  }
}

function clearCurrent(ctx: Context, notify = true): void {
  setTimer(ctx, "rest", null);
  setTimer(ctx, "wait", null);
  const active = ctx.state.current;
  ctx.state.current = null;
  if (active !== null && notify) {
    emitSettled(ctx, active, "replaced");
  }
}

function closeDrawn(ctx: Context, reason: "closed" | "replaced"): void {
  const drawn = ctx.state.drawn;
  if (drawn === null) return;
  ctx.state.drawn = null;
  ctx.state.frameInteracted = false;
  ctx.effects.push({ type: "end-frame", frame: drawn.frame, reason, atomId: drawn.atomId, mode: drawn.mode });
}

function endStaleFrame(ctx: Context, frame: string): void {
  ctx.effects.push({ type: "end-frame", frame, reason: "stale" });
}

function drawnIsAtom(state: OpeningState, atomId: string): boolean {
  return state.drawn !== null && state.drawn.atomId === atomId;
}

function restoreDrawnPane(ctx: Context): void {
  const drawn = ctx.state.drawn;
  if (drawn !== null) {
    setPane(ctx, { kind: "app", atomId: drawn.atomId, appId: drawn.appId });
  } else {
    clearWaitingPane(ctx);
  }
}

function needsWaitTimer(state: OpeningState, active: ActiveOpening): boolean {
  if (active.kind === "reopen") return true;
  if (active.kind === "explicit-mode" && state.drawn !== null && active.appId !== null && state.drawn.appId !== active.appId) {
    return true;
  }
  return (
    (active.kind === "walk" || active.kind === "explicit-mode") &&
    !drawnIsAtom(state, active.atomId) &&
    !(active.kind === "walk" && state.pane.kind === "unconsented" && state.pane.atomId === active.atomId)
  );
}

function waitDelayFor(state: OpeningState, active: ActiveOpening): number {
  if (active.kind === "reopen" && active.afterLoading === true) return 0;
  const base =
    active.kind === "reopen"
      ? state.drawn !== null
        ? OPENING_SWAP_WAIT_MS
        : OPENING_WAIT_MS
      : state.drawn !== null && state.drawn.atomId !== active.atomId
        ? OPENING_SWAP_WAIT_MS
        : OPENING_WAIT_MS;
  return active.waitedMs !== undefined ? Math.max(0, base - active.waitedMs) : base;
}

function ensureWaitTimer(ctx: Context, active: ActiveOpening): void {
  if (!needsWaitTimer(ctx.state, active)) return;
  if (ctx.state.waitTimerSeq === active.seq) return;
  if (ctx.state.pane.kind === "waiting" && ctx.state.pane.atomId === active.atomId) return;
  const delay = waitDelayFor(ctx.state, active);
  if (delay === 0) {
    setPane(ctx, { kind: "waiting", atomId: active.atomId });
    return;
  }
  setTimer(ctx, "wait", active.seq, delay);
}

function emitStartOpen(ctx: Context, active: ActiveOpening, appId: string): void {
  ensureWaitTimer(ctx, active);
  ctx.effects.push({
    type: "start-open",
    seq: active.seq,
    kind: active.kind,
    atomId: active.atomId,
    appId,
    mode: active.mode,
    embedded: active.embedded,
  });
}

function startOpening(
  ctx: Context,
  kind: OpeningKind,
  atomId: string,
  appId: string | null,
  mode: OwnerOpenMode,
  embedded: boolean,
  phase: OpeningPhase = appId !== null ? "open" : "apps",
  afterLoading?: boolean,
  waitedMs?: number,
  caret?: "end",
): void {
  const seq = ++ctx.state.seq;
  const active: ActiveOpening = {
    seq,
    kind,
    phase,
    atomId,
    appId,
    mode,
    ...(caret !== undefined ? { caret } : {}),
    embedded,
    ...(afterLoading ? { afterLoading: true } : {}),
    ...(waitedMs !== undefined && waitedMs > 0 ? { waitedMs } : {}),
  };
  ctx.state.current = active;
  if (phase === "rest") {
    setTimer(ctx, "rest", seq, OPENING_REST_MS);
  } else if (phase === "apps") {
    ensureWaitTimer(ctx, active);
    ctx.effects.push({ type: "lookup-apps", seq, atomId });
  } else {
    emitStartOpen(ctx, active, appId!);
  }
}

function replayHeldWalk(ctx: Context, afterRefuse = false): void {
  const { state } = ctx;
  const held = state.heldWalk;
  if (held === null || state.current !== null) return;
  if (state.standingAskAtomId === held.atomId) return;
  state.heldWalk = null;
  if (!state.signedIn || !state.showingContent) return;
  if (state.chosenAtomId !== held.atomId) return;
  const blockedByPane = afterRefuse
    ? isPaneSettledFor(state.pane, held.atomId) && state.pane.kind !== "unconsented"
    : isPaneSettledFor(state.pane, held.atomId);
  if (blockedByPane) return;
  if (state.drawn !== null && state.drawn.embedded && state.drawn.atomId === held.atomId) {
    setPane(ctx, { kind: "app", atomId: held.atomId, appId: state.drawn.appId });
    return;
  }
  startOpening(ctx, "walk", held.atomId, null, "read", true, held.immediate ? "apps" : "rest");
}

function onSignIn(ctx: Context): void {
  ctx.state.signedIn = true;
}

function onSignOut(ctx: Context): void {
  // `seq` only ever grows across sign-out so no late answer can match a new session.
  ctx.state.seq++;
  ctx.state.signedIn = false;
  ctx.state.showingContent = false;
  ctx.state.chosenAtomId = null;
  ctx.state.standingAskAtomId = null;
  ctx.state.heldWalk = null;
  clearCurrent(ctx);
  closeDrawn(ctx, "closed");
  setPane(ctx, IDLE_PANE);
}

function onSetView(ctx: Context, event: Extract<OpeningEvent, { type: "set-view" }>): void {
  ctx.state.showingContent = event.showingContent;
  if (event.showingContent) return;
  ctx.state.standingAskAtomId = null;
  ctx.state.heldWalk = null;
  if (ctx.state.current !== null && ctx.state.current.embedded) {
    ctx.state.seq++;
    clearCurrent(ctx);
  }
  if (ctx.state.drawn !== null && ctx.state.drawn.embedded) {
    closeDrawn(ctx, "closed");
  }
  const keepReopenWaiting =
    ctx.state.current !== null &&
    ctx.state.current.kind === "reopen" &&
    ctx.state.pane.kind === "waiting" &&
    ctx.state.pane.atomId === ctx.state.current.atomId;
  if (!keepReopenWaiting) {
    if (ctx.state.drawn !== null && ctx.state.pane.kind === "waiting") restoreDrawnPane(ctx);
    else setPane(ctx, IDLE_PANE);
  }
  const active = ctx.state.current;
  if (active !== null && (active.phase === "apps" || active.phase === "open")) {
    ensureWaitTimer(ctx, active);
  }
}

function onChooseAtom(ctx: Context, event: Extract<OpeningEvent, { type: "choose-atom" }>): void {
  const { state } = ctx;
  const previousChosen = state.chosenAtomId;
  state.chosenAtomId = event.atomId;
  const clearedStandingAsk = state.standingAskAtomId !== null && state.standingAskAtomId !== event.atomId;
  if (clearedStandingAsk) {
    state.standingAskAtomId = null;
  }
  if (state.heldWalk !== null && state.heldWalk.atomId !== event.atomId) {
    state.heldWalk = null;
  }
  const active = state.current;
  const shouldCancel =
    active !== null &&
    active.atomId !== event.atomId &&
    (event.atomId !== null || active.embedded || previousChosen === active.atomId);
  if (state.pane.kind === "failed" && state.pane.atomId !== event.atomId) {
    setPane(ctx, IDLE_PANE);
  }
  if (shouldCancel) {
    state.seq++;
    clearCurrent(ctx);
    replayHeldWalk(ctx);
    if (state.current === null) {
      if (state.pane.kind === "waiting") restoreDrawnPane(ctx);
    }
    return;
  }
  if (clearedStandingAsk && state.current === null) {
    replayHeldWalk(ctx, true);
  }
}

function onShowNonFile(ctx: Context, event: Extract<OpeningEvent, { type: "show-non-file" }>): void {
  ctx.state.standingAskAtomId = null;
  ctx.state.heldWalk = null;
  ctx.state.seq++;
  clearCurrent(ctx);
  if (ctx.state.drawn !== null && ctx.state.drawn.embedded) {
    closeDrawn(ctx, "closed");
  }
  setPane(ctx, { kind: event.paneKind, atomId: event.atomId });
}

function onRequestWalk(ctx: Context, event: Extract<OpeningEvent, { type: "request-walk" }>): void {
  const { state } = ctx;
  if (!state.signedIn || !state.showingContent || state.chosenAtomId !== event.atomId) return;
  if (state.heldWalk !== null && state.heldWalk.atomId !== event.atomId) {
    state.heldWalk = null;
  }
  const active = state.current;
  if (active !== null && isUserPress(active.kind)) {
    if (active.kind === "open-in" || ((active.kind === "explicit-mode" || active.kind === "reopen") && active.atomId === event.atomId)) {
      const alreadyImmediate = state.heldWalk !== null && state.heldWalk.atomId === event.atomId && state.heldWalk.immediate;
      state.heldWalk = { atomId: event.atomId, immediate: alreadyImmediate || event.immediate };
    }
    return;
  }
  if (state.standingAskAtomId === event.atomId) {
    const alreadyImmediate = state.heldWalk !== null && state.heldWalk.atomId === event.atomId && state.heldWalk.immediate;
    state.heldWalk = { atomId: event.atomId, immediate: alreadyImmediate || event.immediate };
    return;
  }
  if (active !== null && active.kind === "walk" && active.atomId === event.atomId) {
    if (event.immediate && active.phase === "rest") {
      setTimer(ctx, "rest", null);
      active.phase = "apps";
      ensureWaitTimer(ctx, active);
      ctx.effects.push({ type: "lookup-apps", seq: active.seq, atomId: event.atomId });
    }
    return;
  }
  const drawn = state.drawn;
  if (drawn !== null && drawn.embedded && drawn.atomId === event.atomId) {
    if (active === null) {
      setPane(ctx, { kind: "app", atomId: event.atomId, appId: drawn.appId });
    }
    return;
  }
  clearCurrent(ctx);
  startOpening(ctx, "walk", event.atomId, null, "read", true, event.immediate ? "apps" : "rest", undefined, event.waitedMs);
}

function onRequestExplicitMode(ctx: Context, event: Extract<OpeningEvent, { type: "request-explicit-mode" }>): void {
  if (!ctx.state.signedIn) return;
  ctx.state.standingAskAtomId = null;
  if (ctx.state.heldWalk !== null && ctx.state.heldWalk.atomId === event.atomId) {
    ctx.state.heldWalk = null;
  }
  clearCurrent(ctx);
  startOpening(ctx, "explicit-mode", event.atomId, event.appId, event.mode, true, undefined, undefined, event.waitedMs, event.caret);
}

function onRequestOpenIn(ctx: Context, event: Extract<OpeningEvent, { type: "request-open-in" }>): void {
  const { state } = ctx;
  if (!state.signedIn) return;
  // Keep `standingAskAtomId` when retrying Allow for the same atom so a failed Allow leaves the
  // question standing and holds automatic walks behind it until Allow succeeds or the question ends.
  if (state.standingAskAtomId !== event.atomId) {
    state.standingAskAtomId = null;
  }
  const active = state.current;
  const replacesChosenView =
    state.showingContent &&
    state.chosenAtomId !== null &&
    active !== null &&
    (active.kind === "walk" || active.kind === "explicit-mode" || (active.kind === "reopen" && !drawnIsAtom(state, active.atomId))) &&
    active.atomId === state.chosenAtomId;
  if (replacesChosenView) {
    state.heldWalk = { atomId: state.chosenAtomId!, immediate: true };
  } else if (state.heldWalk !== null && state.heldWalk.atomId !== state.chosenAtomId) {
    state.heldWalk = null;
  }
  clearCurrent(ctx);
  startOpening(ctx, "open-in", event.atomId, event.appId, event.mode, false);
}

function onRequestReopen(ctx: Context, event: Extract<OpeningEvent, { type: "request-reopen" }>): void {
  const { state } = ctx;
  if (!state.signedIn) return;
  if (state.drawn !== null && !state.drawn.embedded && state.drawn.appId === event.appId && state.drawn.atomId === event.atomId) {
    if (state.current?.kind === "reopen") {
      state.seq++;
      clearCurrent(ctx);
      if (state.pane.kind === "waiting") restoreDrawnPane(ctx);
    }
    return;
  }
  state.standingAskAtomId = null;
  const active = state.current;
  const replacesChosenView =
    !drawnIsAtom(state, event.atomId) &&
    state.showingContent &&
    state.chosenAtomId !== null &&
    active !== null &&
    (active.kind === "walk" || active.kind === "explicit-mode") &&
    active.atomId === state.chosenAtomId;
  if (replacesChosenView) {
    state.heldWalk = { atomId: state.chosenAtomId!, immediate: true };
  } else if (state.heldWalk !== null && state.heldWalk.atomId !== state.chosenAtomId) {
    state.heldWalk = null;
  }
  clearCurrent(ctx);
  // UX11: leave the drawn frame and pane in place until the reopen has a frame to draw.
  startOpening(ctx, "reopen", event.atomId, event.appId, "read", false, "apps", event.afterLoading);
}

function onRequestLiveReload(ctx: Context, event: Extract<OpeningEvent, { type: "request-live-reload" }>): void {
  const { state } = ctx;
  if (!state.signedIn || !state.showingContent || state.chosenAtomId !== event.atomId) return;
  if (state.current !== null) return;
  const drawn = state.drawn;
  if (drawn === null || !drawn.embedded || drawn.mode !== "read") return;
  if (drawn.atomId !== event.atomId || state.frameInteracted) return;
  startOpening(ctx, "live-reload", event.atomId, event.appId, "read", true);
}

function onFrameInteracted(ctx: Context): void {
  ctx.state.frameInteracted = true;
  if (ctx.state.current !== null && ctx.state.current.kind === "live-reload") {
    ctx.state.seq++;
    clearCurrent(ctx);
  }
}

function onRestTimerFired(ctx: Context, event: Extract<OpeningEvent, { type: "rest-timer-fired" }>): void {
  const { state } = ctx;
  if (state.restTimerSeq === event.seq) {
    state.restTimerSeq = null;
  }
  const active = state.current;
  if (!state.signedIn || active === null || active.seq !== event.seq || active.phase !== "rest") return;
  active.phase = "apps";
  ensureWaitTimer(ctx, active);
  ctx.effects.push({ type: "lookup-apps", seq: event.seq, atomId: active.atomId });
}

function onWaitTimerFired(ctx: Context, event: Extract<OpeningEvent, { type: "wait-timer-fired" }>): void {
  const { state } = ctx;
  if (state.waitTimerSeq === event.seq) {
    state.waitTimerSeq = null;
  }
  const active = state.current;
  if (!state.signedIn || active === null || active.seq !== event.seq) return;
  if (active.kind !== "walk" && active.kind !== "explicit-mode" && active.kind !== "reopen") return;
  if (!needsWaitTimer(state, active)) return;
  if (active.kind === "walk" && state.pane.kind === "unconsented" && state.pane.atomId === active.atomId) return;
  if (isEmbeddedStale(state, active)) return;
  setPane(ctx, { kind: "waiting", atomId: active.atomId });
}

function onAppsAnswered(ctx: Context, event: Extract<OpeningEvent, { type: "apps-answered" }>): void {
  const { state } = ctx;
  const active = state.current;
  if (!state.signedIn || active === null || active.seq !== event.seq || active.phase !== "apps") return;
  if (isEmbeddedStale(state, active)) {
    clearCurrent(ctx);
    if (state.pane.kind === "waiting") restoreDrawnPane(ctx);
    return;
  }
  if (event.failedMessage !== undefined) {
    clearCurrent(ctx, false);
    if (active.kind === "reopen") {
      const notDrawn = !drawnIsAtom(state, active.atomId);
      if (notDrawn && state.drawn !== null) {
        closeDrawn(ctx, "closed");
      }
      if (notDrawn) {
        clearWaitingPane(ctx);
      } else if (state.pane.kind === "waiting") {
        restoreDrawnPane(ctx);
      }
      emitSettled(ctx, active, "failed", event.failedMessage);
      return;
    }
    if (state.drawn !== null && state.drawn.embedded) {
      closeDrawn(ctx, "closed");
    }
    setPane(ctx, {
      kind: "failed",
      atomId: active.atomId,
      message: event.failedMessage,
      ...(active.mode === "edit"
        ? { mode: "edit", ...(active.caret !== undefined ? { caret: active.caret } : {}), ...(active.appId !== null ? { appId: active.appId } : {}) }
        : {}),
    });
    emitSettled(ctx, active, "failed", event.failedMessage);
    return;
  }
  if (event.goneMessage !== undefined) {
    clearCurrent(ctx, false);
    clearWaitingPane(ctx);
    if (active.kind === "reopen" ? state.drawn !== null : state.drawn !== null && state.drawn.embedded) {
      closeDrawn(ctx, "closed");
    }
    emitSettled(ctx, active, "failed", event.goneMessage);
    return;
  }
  const appId = event.appId;
  if (appId === null || (active.kind === "reopen" && active.appId !== null && appId !== active.appId)) {
    clearCurrent(ctx, false);
    if (active.kind === "reopen") {
      const notDrawn = !drawnIsAtom(state, active.atomId);
      if (notDrawn && state.drawn !== null) {
        closeDrawn(ctx, "closed");
      }
      if (notDrawn) {
        clearWaitingPane(ctx);
      } else {
        restoreDrawnPane(ctx);
      }
      emitSettled(ctx, active, "no-app");
      if (notDrawn && state.showingContent) {
        state.chosenAtomId = active.atomId;
        startOpening(ctx, "walk", active.atomId, null, "read", true, "apps");
      }
      return;
    }
    if (state.drawn !== null && state.drawn.embedded) {
      closeDrawn(ctx, "closed");
    }
    setPane(ctx, { kind: "no-app", atomId: active.atomId });
    emitSettled(ctx, active, "no-app");
    return;
  }
  active.appId = appId;
  active.phase = "open";
  emitStartOpen(ctx, active, appId);
}

function onOpenAnswered(ctx: Context, event: Extract<OpeningEvent, { type: "open-answered" }>): void {
  const { state } = ctx;
  const outcome = event.outcome;
  const active = state.current;
  if (!state.signedIn || active === null || active.seq !== event.seq || active.phase !== "open") {
    if (outcome.kind === "opened") {
      endStaleFrame(ctx, outcome.frame);
    }
    return;
  }
  if (isEmbeddedStale(state, active)) {
    if (outcome.kind === "opened") {
      endStaleFrame(ctx, outcome.frame);
    }
    clearCurrent(ctx);
    if (state.pane.kind === "waiting") restoreDrawnPane(ctx);
    return;
  }
  state.current = null;
  setTimer(ctx, "wait", null);

  if (outcome.kind === "opened") {
    if (active.kind === "live-reload" && state.frameInteracted) {
      endStaleFrame(ctx, outcome.frame);
      return;
    }
    if (state.drawn !== null) {
      closeDrawn(ctx, "replaced");
    }
    state.frameInteracted = false;
    const mode = outcome.mode ?? active.mode;
    state.drawn = {
      frame: outcome.frame,
      atomId: active.atomId,
      appId: outcome.appId,
      mode,
      embedded: active.embedded,
    };
    ctx.effects.push({
      type: "draw-frame",
      seq: active.seq,
      frame: outcome.frame,
      atomId: active.atomId,
      appId: outcome.appId,
      mode,
      embedded: active.embedded,
    });
    if (active.kind === "open-in") {
      state.heldWalk = null;
      state.standingAskAtomId = null;
      setPane(ctx, IDLE_PANE);
    } else if (active.kind === "explicit-mode") {
      state.heldWalk = null;
      state.standingAskAtomId = null;
      setPane(ctx, { kind: "app", atomId: active.atomId, appId: outcome.appId });
    } else if (active.kind === "reopen") {
      state.standingAskAtomId = null;
      setPane(ctx, IDLE_PANE);
    } else {
      if (state.standingAskAtomId === active.atomId) state.standingAskAtomId = null;
      setPane(ctx, { kind: "app", atomId: active.atomId, appId: outcome.appId });
    }
    emitSettled(ctx, active, "opened");
    return;
  }

  if (active.kind === "live-reload") return;

  if (outcome.kind === "stale") {
    const reopenSameDrawn = active.kind === "reopen" && drawnIsAtom(state, active.atomId);
    emitSettled(ctx, active, "replaced");
    if (active.kind === "open-in" || (active.kind === "reopen" && !drawnIsAtom(state, active.atomId))) {
      replayHeldWalk(ctx);
    }
    if (state.current === null) {
      if (reopenSameDrawn || state.pane.kind === "waiting") restoreDrawnPane(ctx);
    }
    return;
  }

  const nextPane: OpeningPaneState =
    outcome.kind === "unconsented"
      ? { kind: "unconsented", atomId: active.atomId, appId: outcome.appId }
      : {
          kind: "failed",
          atomId: active.atomId,
          message: outcome.message,
          ...(active.mode === "edit"
            ? { mode: "edit", ...(active.caret !== undefined ? { caret: active.caret } : {}), ...(active.appId !== null ? { appId: active.appId } : {}) }
            : {}),
        };
  const settledOutcome: SettleOutcome = outcome.kind === "unconsented" ? "asked" : "failed";
  const message = outcome.kind === "failed" ? outcome.message : undefined;

  if (active.kind === "open-in") {
    if (outcome.kind === "unconsented") {
      state.standingAskAtomId = active.atomId;
      emitSettled(ctx, active, settledOutcome, message);
      if (state.pane.kind === "waiting") {
        setPane(ctx, nextPane);
      }
      return;
    }
    emitSettled(ctx, active, settledOutcome, message);
    if (state.standingAskAtomId === active.atomId) {
      // A failed Allow leaves the consent question standing; keep heldWalk waiting for Don't allow.
      return;
    }
    const held = state.heldWalk;
    const canReplay =
      held !== null &&
      state.showingContent &&
      state.chosenAtomId === held.atomId &&
      !isPaneSettledFor(state.pane, held.atomId);
    if (canReplay) {
      replayHeldWalk(ctx);
      return;
    }
    state.heldWalk = null;
    if (state.pane.kind === "waiting" || (state.showingContent && state.chosenAtomId === active.atomId && state.pane.kind === "idle")) {
      setPane(ctx, nextPane);
    }
    return;
  }

  if (active.kind === "reopen") {
    const notDrawn = !drawnIsAtom(state, active.atomId);
    if (outcome.kind === "unconsented") {
      state.standingAskAtomId = active.atomId;
      if (notDrawn) {
        clearWaitingPane(ctx);
        if (state.drawn !== null) {
          closeDrawn(ctx, "closed");
        }
        if (state.showingContent) {
          state.chosenAtomId = active.atomId;
          state.heldWalk = { atomId: active.atomId, immediate: true };
        }
      } else {
        restoreDrawnPane(ctx);
      }
      emitSettled(ctx, active, "asked");
      return;
    }
    if (notDrawn) {
      clearWaitingPane(ctx);
      if (state.drawn !== null) {
        closeDrawn(ctx, "closed");
      }
    } else {
      restoreDrawnPane(ctx);
    }
    emitSettled(ctx, active, "failed", message);
    if (notDrawn && state.showingContent) {
      state.chosenAtomId = active.atomId;
      startOpening(ctx, "walk", active.atomId, null, "read", true, "apps");
    }
    return;
  }

  if (active.kind === "explicit-mode" && outcome.kind === "unconsented") {
    state.standingAskAtomId = active.atomId;
    if (active.mode === "read" && active.appId !== null && state.showingContent && state.chosenAtomId === active.atomId) {
      state.heldWalk = { atomId: active.atomId, immediate: true };
    }
  }
  if (state.drawn !== null && state.drawn.embedded) {
    closeDrawn(ctx, "closed");
  }
  setPane(ctx, nextPane);
  emitSettled(ctx, active, settledOutcome, message);
}

function onRefuse(ctx: Context, event: Extract<OpeningEvent, { type: "refuse" }>): void {
  const active = ctx.state.current;
  ctx.state.standingAskAtomId = null;
  if (active !== null && active.kind === "open-in") {
    ctx.state.seq++;
    clearCurrent(ctx);
  }
  if (event.abandonDrawn === true && ctx.state.drawn !== null) {
    const { atomId, appId } = ctx.state.drawn;
    closeDrawn(ctx, "closed");
    ctx.state.heldWalk = null;
    setPane(ctx, { kind: "unconsented", atomId, appId });
    return;
  }
  replayHeldWalk(ctx, true);
  if (ctx.state.current === null) {
    if (ctx.state.pane.kind === "waiting") restoreDrawnPane(ctx);
  }
}

function onCancel(ctx: Context): void {
  ctx.state.seq++;
  ctx.state.standingAskAtomId = null;
  ctx.state.heldWalk = null;
  clearCurrent(ctx);
  if (ctx.state.pane.kind === "waiting") restoreDrawnPane(ctx);
}

function onCloseOpened(ctx: Context): void {
  ctx.state.seq++;
  ctx.state.standingAskAtomId = null;
  ctx.state.heldWalk = null;
  clearCurrent(ctx);
  closeDrawn(ctx, "closed");
  setPane(ctx, IDLE_PANE);
}

function onDrawnClosed(ctx: Context): void {
  const { state } = ctx;
  const drawn = state.drawn;
  state.drawn = null;
  state.frameInteracted = false;
  if (drawn !== null) {
    ctx.effects.push({ type: "end-frame", frame: drawn.frame, reason: "closed", atomId: drawn.atomId, mode: drawn.mode });
  }
  if (state.current !== null && state.current.kind === "live-reload") {
    state.seq++;
    clearCurrent(ctx);
  }
  if (state.pane.kind === "app") {
    setPane(ctx, IDLE_PANE);
  }
  if (
    drawn !== null &&
    state.showingContent &&
    state.chosenAtomId === drawn.atomId &&
    state.current !== null &&
    state.current.kind === "open-in" &&
    state.heldWalk === null
  ) {
    state.heldWalk = { atomId: drawn.atomId, immediate: true };
  }
  const active = state.current;
  if (active !== null && (active.phase === "apps" || active.phase === "open")) {
    ensureWaitTimer(ctx, active);
  }
}

function onAdoptPane(ctx: Context, event: Extract<OpeningEvent, { type: "adopt-pane" }>): void {
  // Adopts a pane already drawn while the opener chunk was cold, without emitting a duplicate pane-changed.
  if (ctx.state.current !== null || ctx.state.drawn !== null || ctx.state.standingAskAtomId !== null) return;
  if (event.pane.kind === "app" || event.pane.kind === "unconsented") return;
  ctx.state.pane = event.pane;
}

/** Pure transition function for all opening state. */
export function reduceOpening(prev: OpeningState, event: OpeningEvent): { state: OpeningState; effects: OpeningEffect[] } {
  const ctx: Context = {
    state: {
      ...prev,
      current: prev.current !== null ? { ...prev.current } : null,
      heldWalk: prev.heldWalk !== null ? { ...prev.heldWalk } : null,
      drawn: prev.drawn !== null ? { ...prev.drawn } : null,
    },
    effects: [],
  };

  switch (event.type) {
    case "sign-in":
      onSignIn(ctx);
      break;
    case "sign-out":
      onSignOut(ctx);
      break;
    case "set-view":
      onSetView(ctx, event);
      break;
    case "choose-atom":
      onChooseAtom(ctx, event);
      break;
    case "adopt-pane":
      onAdoptPane(ctx, event);
      break;
    case "show-non-file":
      onShowNonFile(ctx, event);
      break;
    case "request-walk":
      onRequestWalk(ctx, event);
      break;
    case "request-explicit-mode":
      onRequestExplicitMode(ctx, event);
      break;
    case "request-open-in":
      onRequestOpenIn(ctx, event);
      break;
    case "request-reopen":
      onRequestReopen(ctx, event);
      break;
    case "request-live-reload":
      onRequestLiveReload(ctx, event);
      break;
    case "frame-interacted":
      onFrameInteracted(ctx);
      break;
    case "rest-timer-fired":
      onRestTimerFired(ctx, event);
      break;
    case "wait-timer-fired":
      onWaitTimerFired(ctx, event);
      break;
    case "apps-answered":
      onAppsAnswered(ctx, event);
      break;
    case "open-answered":
      onOpenAnswered(ctx, event);
      break;
    case "refuse":
      onRefuse(ctx, event);
      break;
    case "cancel":
      onCancel(ctx);
      break;
    case "close-opened":
      onCloseOpened(ctx);
      break;
    case "drawn-closed":
      onDrawnClosed(ctx);
      break;
  }

  return ctx;
}
