// SH10, SH13, UX11, SC1: carries out the decisions of `opening-owner.ts`.
// Every decision lives in `opening-owner.ts`; this module performs requests, timers, frame calls,
// and signal writes. Consent is asked in views/consent.tsx, never in the app's frame.

import { batch, signal } from "@preact/signals";
import { go, here, currentVisit } from "./address";
import { onSignOutClean } from "./announce";
import { api } from "./api";
import { clearPendingFocusEditFrame, detachBox, discardSpare, endDrawnFrame, focusShownWikiLink, leaveFrame, mountOpened, requestFocusEditFrame, setShownHidden, spareUrlFor } from "./frame-host";
import { attachLoadedOpening } from "./opening-load";
import { isFolder, readable } from "./kinds";
import { onLiveNotice } from "./live";
import { nameOf } from "./names";
import {
  initialOpeningState,
  reduceOpening,
  shouldHideDrawnFrame,
  type OpenOutcome,
  type OpeningEffect,
  type OpeningEvent,
  type OpeningPaneState,
} from "./opening-owner";
import { scrolled, type Scrolls } from "./panes";
import {
  asking,
  changedWhileReading,
  frameLeft,
  markFrameInteracted,
  me,
  nextAskingRev,
  notice,
  opened,
  registerFrameHooks,
  seeking,
  way,
  type App,
  type AtomSeen,
  type OpenMode,
} from "./state";
import { asWords } from "./wording";
import { appGone, APPS_LOOKUP_FAILED, said, VIEW_GONE } from "./words";

const KEEP_ABORT_MS = 10_000;
type FrameReply = { token: string; can_edit: boolean; builtin: boolean; draft: { at: string } | null };
interface PendingKeep { frame: string; controller: AbortController; promise: Promise<void>; }
interface SeqMeta {
  who: string;
  atom: AtomSeen;
  app?: App;
  back?: string;
  consent?: string;
  mode: OpenMode;
  embedded: boolean;
  preserveOpenedAt?: number;
  initialCaret?: "end";
  still?: () => boolean;
  scroll?: Scrolls;
  spareUrl?: string | null;
  appsFailed?: boolean;
  keepReopenNotice?: boolean;
  reply?: FrameReply;
  resolveOpenIn?: (res: OpenInResult) => void;
  resolveExplicit?: (err: string | null) => void;
  resolveLiveReload?: (ok: boolean) => void;
}
export interface OpeningStoreHooks {
  onPane: (pane: OpeningPaneState, atoms: ReadonlyMap<string, AtomSeen>, apps: ReadonlyMap<string, App>) => void;
  onOpened: (atom: AtomSeen, mode: OpenMode, keepReopenNotice?: boolean) => void;
  onEditFrameEnded: (atomId: string) => void;
  onFallbackOpen: (atom: AtomSeen, keepReopenNotice?: boolean) => void;
  onClearStepApp: () => void;
  onReopenFailed: (message: string, retry?: () => void, atomId?: string) => void;
  onReopenNotice: (message: string) => void;
  onRefused?: () => void;
}
export type OpenInResult =
  | { kind: "opened" }
  | { kind: "asked" }
  | { kind: "replaced" }
  | { kind: "failed"; message: string };

let ownerState = initialOpeningState();
let restTimer: ReturnType<typeof setTimeout> | null = null;
let waitTimer: ReturnType<typeof setTimeout> | null = null;
let storeHooks: OpeningStoreHooks | null = null;
let queuedHookCalls: Array<{ call: (hooks: OpeningStoreHooks) => void; still?: () => boolean }> = [];
const seqMeta = new Map<number, SeqMeta>();
const atomById = new Map<string, AtomSeen>();
const appById = new Map<string, App>();
const pendingKeeps = new Map<string, Set<PendingKeep>>();
const abortedKeepFrames = new Map<string, Set<string>>();
const appsByType = new Map<string, App[]>();
const appsByTypeInFlight = new Map<string, { atomId: string; promise: Promise<App[] | "gone" | { failed: string }> }>();

function runHook(call: (hooks: OpeningStoreHooks) => void, still?: () => boolean): void {
  if (storeHooks !== null) {
    if (still === undefined || still()) call(storeHooks);
  } else {
    queuedHookCalls.push({ call, still });
  }
}

export function registerOpeningStoreHooks(hooks: OpeningStoreHooks): void {
  storeHooks = hooks;
  const queued = queuedHookCalls;
  queuedHookCalls = [];
  for (const entry of queued) {
    if (entry.still === undefined || entry.still()) entry.call(hooks);
  }
}
/** UX11: the atom currently showing a waiting sign over a drawn standalone frame. */
export const openingWaitingAtom = signal<AtomSeen | null>(null);
/** UX11: the back-button folder label for the atom currently opening over a drawn standalone frame. */
export const openingWaitingBack = signal<string | null>(null);
let seekingLoadingVisit: number | null = null;

/** UX11: records whether the view showed its own `Loading` sign while seeking a reopen step. */
export function noteSeekingLoading(shown: boolean): void {
  seekingLoadingVisit = shown ? currentVisit() : null;
}
export let reopenAskedAtom: AtomSeen | null = null;
let reopenAskedStill: (() => boolean) | undefined;

export function clearAppsTypeCache(): void { appsByType.clear(); appsByTypeInFlight.clear(); }

function keepConsent(appId: string, frame: string): Promise<void> {
  // SH13: each frame's keep runs immediately and owns a 10 s abort so a hung keep never stalls follow-up opens forever.
  const controller = new AbortController();
  let unknownOutcome = false;
  const timer = setTimeout(() => {
    unknownOutcome = true;
    controller.abort();
  }, KEEP_ABORT_MS);
  const entry: PendingKeep = { frame, controller, promise: Promise.resolve() };
  let set = pendingKeeps.get(appId);
  if (set === undefined) pendingKeeps.set(appId, (set = new Set()));
  set.add(entry);
  entry.promise = api("/api/v1/apps/keep", { method: "POST", body: { frame }, signal: controller.signal })
    .then(
      res => {
        if (!res.ok && (res.status === 0 || res.status >= 500)) unknownOutcome = true;
      },
      () => {
        unknownOutcome = true;
      },
    )
    .finally(() => {
      clearTimeout(timer);
      if (unknownOutcome && me.value !== null) {
        let aborted = abortedKeepFrames.get(appId);
        if (aborted === undefined) abortedKeepFrames.set(appId, (aborted = new Set()));
        aborted.add(frame);
      }
      const cur = pendingKeeps.get(appId);
      if (cur !== undefined) {
        cur.delete(entry);
        if (cur.size === 0) pendingKeeps.delete(appId);
      }
    });
  return entry.promise;
}

/** Resolves apps that open `atom` (in SH12 order), caching and sharing only successes by `atom.type` until apps change or sign-out. */
export async function resolveAppsForAtom(atom: AtomSeen): Promise<App[] | "gone" | { failed: string }> {
  if (!readable(atom)) return [];
  const cached = appsByType.get(atom.type);
  if (cached !== undefined) {
    for (const app of cached) appById.set(app.id, app);
    return cached;
  }
  const who = me.value?.id ?? null;
  const pending = appsByTypeInFlight.get(atom.type);
  if (pending !== undefined) {
    if (pending.atomId === atom.id) return pending.promise;
    const shared = await pending.promise;
    if (me.value?.id !== who) return [];
    if (Array.isArray(shared)) return shared;
  }
  const cachedAfter = appsByType.get(atom.type);
  if (cachedAfter !== undefined) {
    for (const app of cachedAfter) appById.set(app.id, app);
    return cachedAfter;
  }
  const again = appsByTypeInFlight.get(atom.type);
  if (again !== undefined && again.atomId === atom.id) return again.promise;
  const p = api<{ apps: App[]; error?: string }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`, { passive: true }).then(
    (res): App[] | "gone" | { failed: string } => {
      if (appsByTypeInFlight.get(atom.type)?.promise === p) appsByTypeInFlight.delete(atom.type);
      if (me.value?.id !== who) return [];
      if (!res.ok || res.data === null) {
        if (res.status === 404 || res.status === 403) return "gone";
        return { failed: res.status === 0 ? said("network.failed") : APPS_LOOKUP_FAILED };
      }
      for (const app of res.data.apps) appById.set(app.id, app);
      appsByType.set(atom.type, res.data.apps);
      return res.data.apps;
    },
  );
  appsByTypeInFlight.set(atom.type, { atomId: atom.id, promise: p });
  return p;
}

const clearRest = () => { if (restTimer !== null) { clearTimeout(restTimer); restTimer = null; } };
const clearWait = () => { if (waitTimer !== null) { clearTimeout(waitTimer); waitTimer = null; } };
const clearReopenAsked = () => { reopenAskedAtom = null; reopenAskedStill = undefined; };
const clearOpeningWaiting = () => { openingWaitingAtom.value = null; openingWaitingBack.value = null; };
const remember = (atom: AtomSeen, app?: App) => { atomById.set(atom.id, atom); if (app) appById.set(app.id, app); };
const syncSignedIn = () => { if (me.value !== null && !ownerState.signedIn) dispatch({ type: "sign-in" }); };
const folderBefore = (atom: AtomSeen): AtomSeen | undefined => {
  const wayLast = way.value.at(-1);
  const candidate = wayLast?.id === atom.id ? way.value.at(-2) : wayLast;
  if (candidate === undefined) return undefined;
  return atom.parent_id != null ? (candidate.id === atom.parent_id ? candidate : undefined) : isFolder(candidate) ? candidate : undefined;
};
const backLabelFor = (atom: AtomSeen, app: App, keepCurrent: boolean): string => {
  if (keepCurrent && opened.value !== null && opened.value.atom.id === atom.id) return opened.value.back;
  const folder = folderBefore(atom);
  return folder !== undefined ? nameOf(folder) : app.builtin === true ? "Info" : nameOf(atom);
};
const endUndrawnFrame = (frame: string, meta?: SeqMeta) => {
  if (meta?.app && meta.spareUrl && frame === meta.spareUrl && spareUrlFor(meta.app.id) === meta.spareUrl) discardSpare();
  else leaveFrame(frame);
};
const settleLive = (seq: number, ok: boolean) => {
  const meta = seqMeta.get(seq);
  const fn = meta?.resolveLiveReload;
  if (meta && fn) { meta.resolveLiveReload = undefined; fn(ok); }
};
const finishOpen = (seq: number, outcome: OpenOutcome, liveOk = false) => {
  settleLive(seq, liveOk);
  dispatch({ type: "open-answered", seq, outcome });
  seqMeta.delete(seq);
};

function runLookupApps(seq: number, atomId: string, kind: "walk" | "explicit-mode" | "reopen"): void {
  const atom = atomById.get(atomId);
  const meta = seqMeta.get(seq);
  const who = meta?.who ?? me.value?.id ?? null;
  if (atom === undefined || who === null) {
    dispatch({ type: "apps-answered", seq, appId: null });
    seqMeta.delete(seq);
    return;
  }
  const lookup = kind === "reopen"
    ? api<{ apps: App[]; error?: string }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`).then(res => {
        if (res.status === 404 || res.status === 403) return "gone" as const;
        if (!res.ok || res.data === null) return { failed: res.status === 0 ? said("network.failed") : APPS_LOOKUP_FAILED };
        return res.data.apps;
      })
    : resolveAppsForAtom(atom);
  void lookup.then(apps => {
    if (me.value?.id !== who || (meta?.still && !meta.still())) {
      if (ownerState.current?.seq === seq) dispatch({ type: "cancel" });
      seqMeta.delete(seq);
      return;
    }
    if (apps === "gone") {
      dispatch({ type: "apps-answered", seq, appId: null, goneMessage: VIEW_GONE });
    } else if (!Array.isArray(apps)) {
      if (meta) meta.appsFailed = true;
      dispatch({ type: "apps-answered", seq, appId: null, failedMessage: apps.failed });
    } else {
      const targetAppId = kind === "reopen" ? meta?.app?.id : undefined;
      const picked = targetAppId !== undefined ? apps.find(a => a.id === targetAppId) : apps[0];
      if (picked !== undefined) {
        appById.set(picked.id, picked);
        if (meta) { meta.app = picked; meta.back ??= backLabelFor(atom, picked, false); }
      }
      dispatch({ type: "apps-answered", seq, appId: picked?.id ?? null });
    }
    if (ownerState.current?.seq !== seq) seqMeta.delete(seq);
  });
}

async function runOpenRequest(eff: Extract<OpeningEffect, { type: "start-open" }>): Promise<void> {
  const { seq, atomId, appId, mode, embedded } = eff;
  const meta = seqMeta.get(seq);
  const atom = meta?.atom ?? atomById.get(atomId);
  const app = meta?.app ?? appById.get(appId);
  const who = meta?.who ?? me.value?.id ?? null;
  const isCurrent = () => ownerState.current?.seq === seq && me.value?.id === who && (!meta?.still || meta.still());
  const fail = (m: string) => finishOpen(seq, { kind: "failed", message: m });
  const stale = () => finishOpen(seq, { kind: "stale" });
  if (!atom || !app || !who) return stale();

  const consent = meta?.consent;
  // SH13: wait until all in-flight `keep` calls for this app settle (each owns a 10 s abort); Back/navigation cancels immediately via owner.
  if (consent === undefined) {
    while (true) {
      const keeping = pendingKeeps.get(app.id);
      if (!keeping || keeping.size === 0) break;
      await Promise.all([...keeping].map(e => e.promise));
      if (!isCurrent()) return stale();
    }
  }
  const spareUrl = app.builtin === true ? spareUrlFor(app.id) : null;
  const entry: SeqMeta = meta ?? { who, atom, app, mode, embedded };
  entry.spareUrl = spareUrl;
  if (!meta) seqMeta.set(seq, entry);
  const body: Record<string, unknown> = { atom: atom.id, mode, ...(consent !== undefined ? { consent, grants: [...app.grants] } : {}), ...(spareUrl !== null ? { spare: spareUrl } : {}) };

  const answer = await api(`/api/v1/apps/${encodeURIComponent(app.id)}/open`, { method: "POST", body });
  if (answer.ok && answer.data !== null && typeof answer.data.frame === "string") {
    if (!isCurrent()) {
      settleLive(seq, false);
      if (ownerState.current?.seq === seq) dispatch({ type: "open-answered", seq, outcome: { kind: "stale" } });
      return finishOpen(seq, { kind: "opened", frame: answer.data.frame, appId: app.id, mode });
    }
    const d = answer.data.draft;
    entry.reply = {
      token: answer.data.token,
      can_edit: answer.data.can_edit === true,
      builtin: answer.data.builtin === true,
      draft: d && typeof d === "object" && typeof (d as { at?: unknown }).at === "string" ? { at: (d as { at: string }).at } : null,
    };
    return finishOpen(seq, { kind: "opened", frame: answer.data.frame, appId: app.id, mode }, true);
  }
  if (!isCurrent()) return stale();
  if (answer.data?.error !== "app.unconsented" && answer.data?.error !== "atom.not_found") return fail(said(answer.data?.error));
  const isNotFound = answer.data?.error === "atom.not_found";
  if (!isNotFound && embedded && consent === undefined && mode === "read") return finishOpen(seq, { kind: "unconsented", appId: app.id });

  const [listed, atomRes] = await Promise.all([
    api<{ apps: App[]; error?: string }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`),
    api<AtomSeen & { error?: string }>(`/api/v1/atoms/${encodeURIComponent(atom.id)}`),
  ]);
  if (!isCurrent()) return stale();
  // Check atomRes 404/403 before listed.ok because GET /apps?for= answers 404 itself for a gone file.
  if (atomRes.status === 404 || atomRes.status === 403) return fail(VIEW_GONE);
  if (!listed.ok || !listed.data) return fail(said(listed.data?.error));
  if (!atomRes.ok || !atomRes.data) return fail(said(atomRes.data?.error));
  const fresh = listed.data.apps.find(e => e.id === app.id);
  if (!fresh) return fail(appGone(asWords(app.name)));
  if (isNotFound) return fail(said("atom.not_found"));
  const freshAtom = atomRes.data;
  appById.set(fresh.id, fresh);
  atomById.set(freshAtom.id, freshAtom);
  const ask = asking.value;
  const prevParentId = ask?.atom.id === atom.id && ask.app.id === app.id ? ask.parent?.id : undefined;
  let freshParent: AtomSeen | undefined;
  if (freshAtom.id !== me.value?.directory && freshAtom.parent_id != null) {
    const pRes = await api<AtomSeen & { error?: string }>(`/api/v1/atoms/${encodeURIComponent(freshAtom.parent_id)}`);
    if (!isCurrent()) return stale();
    if (pRes.ok && pRes.data) freshParent = pRes.data;
    else if (pRes.status !== 404 && pRes.status !== 403) return fail(said(pRes.data?.error));
  }
  const addedGrants = consent !== undefined ? fresh.grants.filter(g => !app.grants.includes(g)) : [];
  asking.value = { app: fresh, atom: freshAtom, parent: freshParent, mode, ...(addedGrants.length ? { addedGrants } : {}), ...(consent !== undefined && freshParent?.id !== prevParentId ? { moved: true } : {}), rev: nextAskingRev() };
  finishOpen(seq, { kind: "unconsented", appId: fresh.id });
}

function executeEffect(eff: OpeningEffect, keepEditFocus = false): void {
  switch (eff.type) {
    case "timer": {
      const clear = eff.which === "rest" ? clearRest : clearWait;
      clear();
      if (eff.seq === null) return;
      const t = setTimeout(() => {
        if (eff.which === "rest") restTimer = null;
        else waitTimer = null;
        dispatch({ type: eff.which === "rest" ? "rest-timer-fired" : "wait-timer-fired", seq: eff.seq! });
      }, eff.ms);
      if (eff.which === "rest") restTimer = t;
      else waitTimer = t;
      return;
    }
    case "lookup-apps": {
      const kind = ownerState.current?.seq === eff.seq ? ownerState.current.kind : "walk";
      if (kind === "walk" || kind === "explicit-mode" || kind === "reopen") runLookupApps(eff.seq, eff.atomId, kind);
      return;
    }
    case "start-open": void runOpenRequest(eff); return;
    case "draw-frame": {
      const meta = seqMeta.get(eff.seq);
      const atom = meta?.atom ?? atomById.get(eff.atomId);
      const app = meta?.app ?? appById.get(eff.appId);
      if (!atom || !app || !meta?.reply) return endUndrawnFrame(eff.frame, meta);
      frameLeft.value = null;
      changedWhileReading.value = null;
      clearOpeningWaiting();
      clearReopenAsked();
      markFrameInteracted(false);
      opened.value = {
        app, atom, back: meta.back ?? backLabelFor(atom, app, false), frame: eff.frame, token: meta.reply.token,
        mode: eff.mode, can_edit: meta.reply.can_edit, builtin: meta.reply.builtin, draft: meta.reply.draft,
        embedded: eff.embedded, frameRevision: atom.revision, frameUpdatedAt: atom.updated_at,
        openedAt: meta.preserveOpenedAt ?? Date.now(), ...(meta.initialCaret !== undefined ? { initialCaret: meta.initialCaret } : {}),
      };
      if (eff.embedded) runHook(h => h.onOpened(atom, eff.mode, meta.keepReopenNotice === true));
      if (meta.consent !== undefined) void keepConsent(app.id, eff.frame);
      return;
    }
    case "end-frame":
      if (eff.mode === "edit" && eff.atomId !== undefined) {
        const atomId = eff.atomId;
        runHook(h => h.onEditFrameEnded(atomId));
      }
      if (eff.reason === "stale") {
        endUndrawnFrame(eff.frame, [...seqMeta.values()].find(m => m.spareUrl === eff.frame));
      } else {
        const reason = eff.reason;
        clearOpeningWaiting();
        batch(() => {
          endDrawnFrame(eff.frame, reason);
          if (reason === "closed" && opened.value?.frame === eff.frame) opened.value = null;
        });
      }
      return;
    case "settled": {
      if (eff.kind === "explicit-mode" || eff.kind === "open-in") {
        const o = eff.outcome;
        const editAsk = asking.value?.mode === "edit";
        if (!(o === "opened" ? ownerState.drawn?.mode === "edit" : o === "asked" ? editAsk : o === "replaced" ? keepEditFocus : editAsk && ownerState.standingAskAtomId === eff.atomId)) {
          clearPendingFocusEditFrame();
        }
      }
      if (eff.kind === "walk") {
        if (eff.outcome === "replaced") settleLive(eff.seq, false);
        else if (eff.outcome === "failed" && eff.message === VIEW_GONE) {
          const meta = seqMeta.get(eff.seq);
          const atomId = meta?.atom.id ?? eff.atomId;
          runHook(h => h.onReopenFailed(VIEW_GONE, undefined, atomId), meta?.still);
        }
        return;
      }
      const meta = seqMeta.get(eff.seq);
      if (!meta) return;
      if (eff.kind === "reopen") {
        const notDrawn = ownerState.drawn === null || ownerState.drawn.atomId !== meta.atom.id;
        if (eff.outcome === "failed" && eff.message !== undefined) {
          const message = eff.message;
          const retryAppId = meta.app?.id;
          const retryAtom = meta.atom;
          const retryStill = meta.still;
          const retry =
            retryAppId !== undefined && message !== VIEW_GONE
              ? () => {
                  if (retryStill !== undefined && !retryStill()) return;
                  if (notice.value?.text === message) notice.value = null;
                  reopen(retryAppId, retryAtom, retryStill ?? (() => true));
                }
              : undefined;
          runHook(h => h.onReopenFailed(message, retry, meta.atom.id), meta.still);
        }
        if (eff.outcome === "asked") {
          reopenAskedAtom = meta.atom;
          reopenAskedStill = meta.still;
        } else if (eff.outcome === "no-app" || eff.outcome === "failed") {
          clearReopenAsked();
          runHook(h => h.onClearStepApp(), meta.still);
          if (eff.outcome === "no-app") {
            const name = appById.get(meta.app?.id ?? "")?.name ?? meta.app?.name;
            const text = name ? appGone(asWords(name)) : "That app is no longer available.";
            runHook(h => h.onReopenNotice(text), meta.still);
          }
          if (notDrawn && eff.message !== VIEW_GONE && meta.appsFailed !== true) {
            const atom = meta.atom;
            const keepReopenNotice = eff.outcome === "failed";
            runHook(h => h.onFallbackOpen(atom, keepReopenNotice), meta.still);
          }
        }
        return;
      }
      if (eff.kind === "explicit-mode" && eff.outcome === "failed" && eff.message === VIEW_GONE) {
        runHook(h => h.onReopenFailed(VIEW_GONE, undefined, meta.atom.id), meta.still);
      }
      if (eff.kind === "open-in" && meta.resolveOpenIn) {
        const resolve = meta.resolveOpenIn;
        meta.resolveOpenIn = undefined;
        if (eff.outcome === "opened") {
          // Clear `asking` before navigating so address.ts knows Allow succeeded rather than the user leaving.
          asking.value = null;
          clearReopenAsked();
          if (meta.app && opened.value?.app.id === meta.app.id && opened.value.atom.id === meta.atom.id) {
            way.value = wayTo(meta.atom);
            go(here(), { app: meta.app.id }, true, null, meta.scroll);
          }
          resolve({ kind: "opened" });
        } else if (eff.outcome === "asked") resolve({ kind: "asked" });
        else if (eff.outcome === "failed") resolve({ kind: "failed", message: eff.message ?? said(undefined) });
        else resolve({ kind: "replaced" });
      } else if (eff.kind === "explicit-mode" && meta.resolveExplicit) {
        const resolve = meta.resolveExplicit;
        meta.resolveExplicit = undefined;
        resolve(eff.outcome === "failed" ? (eff.message ?? said(undefined)) : null);
      }
      return;
    }
    case "pane-changed": {
      const hide = ownerState.drawn !== null && shouldHideDrawnFrame(eff.pane, seeking.value && opened.value?.embedded !== false);
      setShownHidden(hide);
      if (eff.pane.kind === "waiting" && ownerState.drawn !== null) {
        const waitingAtom = atomById.get(eff.pane.atomId) ?? null;
        const curMeta = ownerState.current !== null ? seqMeta.get(ownerState.current.seq) : undefined;
        const folder = waitingAtom !== null ? folderBefore(waitingAtom) : undefined;
        openingWaitingAtom.value = waitingAtom;
        openingWaitingBack.value =
          waitingAtom === null
            ? null
            : (curMeta?.back ?? (folder !== undefined ? nameOf(folder) : "Back"));
      } else {
        clearOpeningWaiting();
      }
      runHook(h => h.onPane(eff.pane, atomById, appById));
      return;
    }
  }
}

function dispatch(ev: OpeningEvent, keepEditFocus = false): void {
  const { state, effects } = reduceOpening(ownerState, ev);
  ownerState = state;
  for (const eff of effects) executeEffect(eff, keepEditFocus);
}

function startOwner(ev: OpeningEvent, kind: NonNullable<typeof ownerState.current>["kind"], meta: SeqMeta): boolean {
  syncSignedIn();
  const prevSeq = ownerState.seq;
  const keepEditFocus = (kind === "explicit-mode" || kind === "open-in") && meta.mode === "edit";
  const { state, effects } = reduceOpening(ownerState, ev);
  ownerState = state;
  const accepted = state.seq !== prevSeq && state.current?.kind === kind;
  if (accepted) seqMeta.set(state.current!.seq, meta);
  for (const eff of effects) executeEffect(eff, keepEditFocus);
  return accepted;
}

export const setOpeningView = (showingContent: boolean) => dispatch({ type: "set-view", showingContent });
export const chooseOpeningAtom = (atomId: string | null) => dispatch({ type: "choose-atom", atomId });
export const notifyOpeningFrameInteracted = () => dispatch({ type: "frame-interacted" });
export const refuseOpening = (appId?: string) => {
  clearPendingFocusEditFrame();
  const asked = reopenAskedAtom;
  const askedStill = reopenAskedStill;
  clearReopenAsked();
  const frames = appId !== undefined ? abortedKeepFrames.get(appId) : undefined;
  if (appId !== undefined && frames !== undefined) abortedKeepFrames.delete(appId);
  const drawn = ownerState.drawn;
  const drawnFrame = drawn?.frame;
  const abandonDrawn = drawnFrame !== undefined && frames?.has(drawnFrame) === true;
  if (abandonDrawn && frames !== undefined && drawn?.mode !== "edit") frames.delete(drawnFrame);
  dispatch({ type: "refuse", ...(abandonDrawn ? { abandonDrawn: true } : {}) });
  if (abandonDrawn) {
    runHook(h => h.onClearStepApp());
  }
  if (frames !== undefined) {
    for (const frame of frames) leaveFrame(frame);
  }
  if (asked !== null) {
    runHook(h => h.onClearStepApp(), askedStill);
    const notDrawn = ownerState.drawn === null || ownerState.drawn.atomId !== asked.id;
    if (notDrawn && ownerState.current === null) {
      runHook(h => h.onFallbackOpen(asked), askedStill);
    }
  }
  runHook(h => h.onRefused?.());
};
export const cancelOpenings = () => {
  clearPendingFocusEditFrame();
  clearReopenAsked();
  queuedHookCalls = [];
  dispatch({ type: "cancel" });
};
export const cancelReopen = () => {
  if (ownerState.current?.kind === "reopen") cancelOpenings();
};
export const closeOpened = () => dispatch({ type: "close-opened" });

/** Adopts a cold pane already drawn by `opening-load.ts` without emitting a duplicate `pane-changed` effect. */
export function adoptColdPane(pane: OpeningPaneState, atoms: ReadonlyMap<string, AtomSeen>): void {
  for (const [id, atom] of atoms) atomById.set(id, atom);
  const { state } = reduceOpening(ownerState, { type: "adopt-pane", pane });
  ownerState = state;
  if (state.pane !== pane) {
    // Refused (owner already has current/drawn/standing-ask or pane is app/unconsented): sync UI back to owner's truth.
    executeEffect({ type: "pane-changed", pane: state.pane }, false);
  }
}

export function showNonFileOpening(atom: AtomSeen, paneKind: "folder" | "no-app"): void {
  syncSignedIn();
  remember(atom);
  dispatch({ type: "show-non-file", atomId: atom.id, paneKind });
}

export function requestWalkOpening(atom: AtomSeen, immediate: boolean, keepReopenNotice = false, waitedMs?: number): void {
  syncSignedIn();
  remember(atom);
  dispatch({ type: "request-walk", atomId: atom.id, immediate, ...(waitedMs !== undefined ? { waitedMs } : {}) });
  const cur = ownerState.current;
  if (keepReopenNotice && cur?.kind === "walk" && cur.atomId === atom.id) {
    seqMeta.set(cur.seq, { ...(seqMeta.get(cur.seq) ?? { who: me.value?.id ?? "", atom, mode: "read", embedded: true }), keepReopenNotice: true });
  }
}

function startAsync<K extends "resolveOpenIn" | "resolveExplicit" | "resolveLiveReload">(
  ev: OpeningEvent,
  kind: NonNullable<typeof ownerState.current>["kind"],
  meta: SeqMeta,
  key: K,
  fallback: Parameters<NonNullable<SeqMeta[K]>>[0],
): Promise<Parameters<NonNullable<SeqMeta[K]>>[0]> {
  return new Promise(resolve => {
    meta[key] = resolve as SeqMeta[K];
    if (!startOwner(ev, kind, meta)) {
      if (kind === "explicit-mode" || kind === "open-in") clearPendingFocusEditFrame();
      resolve(fallback);
    }
  });
}

export function requestExplicitOpening(
  atom: AtomSeen,
  mode: OpenMode,
  explicitApp?: App,
  consent?: string,
  initialCaret?: "end",
  waitedMs?: number,
): Promise<string | null> {
  const who = me.value?.id ?? null;
  if (!who) return Promise.resolve(null);
  remember(atom, explicitApp);
  return startAsync(
    { type: "request-explicit-mode", atomId: atom.id, appId: explicitApp?.id ?? null, mode, ...(initialCaret !== undefined ? { caret: initialCaret } : {}), ...(waitedMs !== undefined ? { waitedMs } : {}) },
    "explicit-mode",
    { who, atom, app: explicitApp, back: explicitApp ? backLabelFor(atom, explicitApp, false) : undefined, consent, mode, embedded: true, initialCaret },
    "resolveExplicit",
    null,
  );
}

export function requestLiveReloadOpening(app: App, atom: AtomSeen, preserveOpenedAt: number, still: () => boolean): Promise<boolean> {
  const who = me.value?.id ?? null;
  if (!who) return Promise.resolve(false);
  remember(atom, app);
  return startAsync(
    { type: "request-live-reload", atomId: atom.id, appId: app.id },
    "live-reload",
    { who, atom, app, back: backLabelFor(atom, app, false), mode: "read", embedded: true, preserveOpenedAt, still },
    "resolveLiveReload",
    false,
  );
}

export function openIn(app: App, atom: AtomSeen, consent?: string, mode: OpenMode = "read"): Promise<OpenInResult> {
  const who = me.value?.id ?? null;
  if (!who) return Promise.resolve({ kind: "replaced" });
  remember(atom, app);
  return startAsync(
    { type: "request-open-in", atomId: atom.id, appId: app.id, mode },
    "open-in",
    { who, atom, app, back: backLabelFor(atom, app, true), consent, mode, embedded: false, scroll: scrolled() },
    "resolveOpenIn",
    { kind: "replaced" },
  );
}

export function reopen(id: string, atom: AtomSeen, still: () => boolean, afterLoading?: boolean): void {
  const who = me.value?.id ?? null;
  if (!who) return;
  const fromLoading = afterLoading ?? (seekingLoadingVisit === currentVisit());
  seekingLoadingVisit = null;
  remember(atom);
  const from = (history.state as { from?: string } | null)?.from;
  const parent = folderBefore(atom);
  const list = from !== undefined && from !== location.pathname ? parent : undefined;
  startOwner(
    { type: "request-reopen", atomId: atom.id, appId: id, ...(fromLoading ? { afterLoading: true } : {}) },
    "reopen",
    { who, atom, app: { id, scope: "", name: "", version: "", grants: [] }, back: list ? nameOf(list) : undefined, mode: "read", embedded: false, still },
  );
}

registerFrameHooks({ cancelOpenings, notifyDrawnClosed: () => dispatch({ type: "drawn-closed" }), refuseOpening });
attachLoadedOpening({
  opening: {
    registerOpeningStoreHooks,
    setOpeningView,
    chooseOpeningAtom,
    adoptColdPane,
    noteSeekingLoading,
    notifyOpeningFrameInteracted,
    cancelOpenings,
    closeOpened,
    showNonFileOpening,
    requestWalkOpening,
    requestExplicitOpening,
    requestLiveReloadOpening,
    clearAppsTypeCache,
    resolveAppsForAtom,
    openIn,
  },
  frameHost: {
    setShownHidden,
    requestFocusEditFrame,
    focusShownWikiLink,
    mountOpened,
    detachBox,
  },
});
if (typeof window !== "undefined") window.addEventListener("pagehide", cancelOpenings);
onSignOutClean(() => {
  clearPendingFocusEditFrame();
  seekingLoadingVisit = null;
  clearReopenAsked();
  clearOpeningWaiting();
  queuedHookCalls = [];
  dispatch({ type: "sign-out" });
  clearAppsTypeCache();
  for (const set of pendingKeeps.values()) {
    for (const entry of set) entry.controller.abort();
  }
  pendingKeeps.clear();
  abortedKeepFrames.clear();
  atomById.clear();
  appById.clear();
  seqMeta.clear();
});
onLiveNotice(ev => { if (ev.kind === "reset" || ev.apps) clearAppsTypeCache(); });

const wayTo = (atom: AtomSeen): AtomSeen[] => (way.value.at(-1)?.id === atom.id ? way.value : [...way.value, atom]);
