// SH10, SH13: opening an atom in an app. Where consent is needed, the shell asks it in a
// sheet of its own (views/consent.tsx), never in the app's frame. An app open is a step of the
// history at the atom's address (SC1): back closes it, and forward or a reload opens it again,
// asked anew. Monotonic `openSeq` ensures the last opening requested wins and any late `/open`
// answer is immediately dropped and passed to `POST /api/v1/apps/leave`.

import { go, here } from "./address";
import { onSignOutClean } from "./announce";
import { api } from "./api";
import { discardSpare, leaveFrame, retireShown, spareUrlFor } from "./frame-host";
import { readable } from "./kinds";
import { onLiveNotice } from "./live";
import { nameOf } from "./names";
import { scrolled } from "./panes";
import { asking, atomsStoreHooks, changedWhileReading, frameLeft, markFrameInteracted, me, nextAskingRev, opened, registerFrameHooks, way, type App, type AtomSeen, type OpenMode } from "./state";
import { asWords } from "./wording";
import { appGone, said, VIEW_GONE } from "./words";

let openSeq = 0;
let activeOpenInAtomId: string | null = null;
let activeOpenInSeq = 0;

/** True while an explicit `openIn` request is currently in flight for `atomId`. */
export function isOpenInActive(atomId: string): boolean {
  return activeOpenInAtomId === atomId && activeOpenInSeq === openSeq;
}
const KEEP_WAIT_MS = 3_000;
interface PendingKeep {
  frame: string;
  promise: Promise<void>;
}

/** In-flight `POST /api/v1/apps/keep` calls per app mark ID so a follow-up open waits and avoids re-prompting. */
const pendingKeeps = new Map<string, Set<PendingKeep>>();

/** Per-type app list cache so walking 200 Markdown atoms in Explorer needs only 1 POST /open per resting atom. */
const appsByType = new Map<string, App[]>();
const appsByTypeInFlight = new Map<string, Promise<App[]>>();

export function clearAppsTypeCache(): void {
  appsByType.clear();
  appsByTypeInFlight.clear();
}

function keepConsent(appId: string, frame: string): Promise<void> {
  // SH13: never queue behind an older hung keep; each frame's keep runs immediately.
  const entry: PendingKeep = { frame, promise: Promise.resolve() };
  let set = pendingKeeps.get(appId);
  if (set === undefined) {
    set = new Set<PendingKeep>();
    pendingKeeps.set(appId, set);
  }
  set.add(entry);
  const promise = api("/api/v1/apps/keep", { method: "POST", body: { frame } })
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      const cur = pendingKeeps.get(appId);
      if (cur !== undefined) {
        cur.delete(entry);
        if (cur.size === 0) pendingKeeps.delete(appId);
      }
    });
  entry.promise = promise;
  return promise;
}

/** SH13: abandoning a consent question while an older keep of that app is in flight sends leave for its frame. */
export function abandonPendingKeeps(appId: string): void {
  const set = pendingKeeps.get(appId);
  if (set === undefined) return;
  pendingKeeps.delete(appId);
  for (const entry of set) leaveFrame(entry.frame);
}

export type OpenInResult =
  | { kind: "opened" }
  | { kind: "asked" }
  | { kind: "replaced" }
  | { kind: "failed"; message: string };

onSignOutClean(() => {
  clearAppsTypeCache();
  pendingKeeps.clear();
});
onLiveNotice(ev => {
  if (ev.kind === "reset" || ev.apps) clearAppsTypeCache();
});

/** Resolves apps that open `atom` (in SH12 order), caching by `atom.type` until apps change or sign-out. */
export async function resolveAppsForAtom(atom: AtomSeen): Promise<App[]> {
  if (!readable(atom)) return [];
  const cached = appsByType.get(atom.type);
  if (cached !== undefined) return cached;
  const pending = appsByTypeInFlight.get(atom.type);
  if (pending !== undefined) return pending;
  const who = me.value?.id ?? null;
  const p = api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`, { passive: true }).then(res => {
    appsByTypeInFlight.delete(atom.type);
    if (me.value?.id !== who) return [];
    if (!res.ok || res.data === null) return [];
    appsByType.set(atom.type, res.data.apps);
    return res.data.apps;
  });
  appsByTypeInFlight.set(atom.type, p);
  return p;
}

/** Invalidates any in-flight `/open` requests (sign-out, leaving the place, Close, or a newer open). */
export function cancelOpenings(): void {
  activeOpenInAtomId = null;
  activeOpenInSeq = 0;
  atomsStoreHooks.clearDeferredWalk?.();
  openSeq++;
}

/** Closes any active embedded or standalone opening cleanly. */
export function closeOpened(): void {
  openSeq++;
  opened.value = null;
  retireShown();
}

registerFrameHooks({ cancelOpenings });
if (typeof window !== "undefined") window.addEventListener("pagehide", cancelOpenings);
onSignOutClean(cancelOpenings);

/** Opens the atom inside Atoms' embedded Explorer/Open/PhoneRead frame box without pushing an extra app step. */
export async function openEmbedded(
  app: App,
  atom: AtomSeen,
  mode: OpenMode = "read",
  consent?: string,
  still?: () => boolean,
  preserveOpenedAt?: number,
  initialCaret?: "end",
): Promise<{ ok: true } | { unconsented: true } | { error: string } | { stale: true }> {
  const who = me.value?.id ?? null;
  if (who === null) return { stale: true };
  const seq = ++openSeq;
  const list = way.value.at(-1);
  const back = list !== undefined && list.id !== atom.id ? nameOf(list) : app.builtin === true ? "Info" : nameOf(atom);
  const res = await openCore(app, atom, back, seq, consent, mode, true, still, preserveOpenedAt, initialCaret);
  if (seq !== openSeq || me.value?.id !== who || (still && !still())) return { stale: true };
  if ("ok" in res) {
    if (consent !== undefined) void keepConsent(app.id, res.frame);
    return { ok: true };
  }
  return res;
}

/** Opens the atom in the app; asks first where the app needs consent; returns a discriminated outcome. */
export async function openIn(app: App, atom: AtomSeen, consent?: string, mode: OpenMode = "read"): Promise<OpenInResult> {
  const who = me.value?.id ?? null;
  if (who === null) return { kind: "replaced" };
  // UX11: cancel any pending Explorer walk debounce so it cannot bump openSeq and swallow this explicit opening.
  if (activeOpenInAtomId !== null && activeOpenInAtomId !== atom.id) {
    atomsStoreHooks.clearDeferredWalk?.();
  }
  atomsStoreHooks.cancelScheduledWalk?.();
  const seq = ++openSeq;
  activeOpenInAtomId = atom.id;
  activeOpenInSeq = seq;
  // Where the list it was pressed in was scrolled, before the app is drawn over it (UX5).
  const scroll = scrolled();
  const list = way.value.at(-1);
  const back =
    opened.value !== null && opened.value.atom.id === atom.id
      ? opened.value.back
      : list !== undefined && list.id !== atom.id
        ? nameOf(list)
        : app.builtin === true
          ? "Info"
          : nameOf(atom);
  let res: Awaited<ReturnType<typeof openCore>>;
  try {
    res = await openCore(app, atom, back, seq, consent, mode, false);
  } finally {
    if (activeOpenInSeq === seq) activeOpenInAtomId = null;
  }
  if (seq !== openSeq || me.value?.id !== who) {
    if (me.value?.id === who && activeOpenInAtomId === null) atomsStoreHooks.onOpenInSettled?.(atom.id, false);
    return { kind: "replaced" };
  }
  if ("error" in res) {
    atomsStoreHooks.onOpenInSettled?.(atom.id, false);
    return { kind: "failed", message: res.error };
  }
  if ("unconsented" in res) {
    atomsStoreHooks.onOpenInSettled?.(atom.id, false);
    return { kind: "asked" };
  }
  if ("stale" in res) {
    atomsStoreHooks.onOpenInSettled?.(atom.id, false);
    return { kind: "replaced" };
  }
  atomsStoreHooks.onOpenInSettled?.(atom.id, true);
  if (opened.value !== null && opened.value.app.id === app.id && opened.value.atom.id === atom.id) {
    way.value = wayTo(atom);
    go(here(), { app: app.id }, true, null, scroll);
  }
  asking.value = null;
  if (consent !== undefined) void keepConsent(app.id, res.frame);
  return { kind: "opened" };
}

/**
 * SC1: a step of the history where the atom was open in an app, come to again (forward, a
 * reload): the app is asked for anew, and the atom opened in it where it still opens it. Where
 * it no longer does, the atom is shown, as the step's address says.
 */
export async function reopen(id: string, atom: AtomSeen, still: () => boolean): Promise<void> {
  const who = me.value?.id ?? null;
  if (who === null) return;
  const from = (history.state as { from?: string } | null)?.from;
  const list = from !== undefined && from !== location.pathname ? way.value.at(-2) : undefined;
  if (opened.value?.app.id === id && opened.value.atom.id === atom.id) return;
  const seq = ++openSeq;
  opened.value = null;
  const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
  if (seq !== openSeq || me.value?.id !== who || !still()) return;
  const app = listed.ok ? listed.data!.apps.find(each => each.id === id) : undefined;
  if (app !== undefined) {
    const back = list !== undefined ? nameOf(list) : app.builtin === true ? "Info" : nameOf(atom);
    await openCore(app, atom, back, seq, undefined, "read", false, still);
  }
}

async function openCore(
  app: App,
  atom: AtomSeen,
  back: string,
  seq: number,
  consent: string | undefined,
  mode: OpenMode,
  embedded: boolean,
  still?: () => boolean,
  preserveOpenedAt?: number,
  initialCaret?: "end",
): Promise<{ ok: true; frame: string } | { unconsented: true } | { error: string } | { stale: true }> {
  const who = me.value?.id ?? null;
  if (who === null) return { stale: true };
  // SH13: wait up to 3 s for any in-flight `keep` for this app before opening again (e.g. Edit right after Allow).
  if (consent === undefined) {
    const keeping = pendingKeeps.get(app.id);
    if (keeping !== undefined && keeping.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([...keeping].map(entry => entry.promise)),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, KEEP_WAIT_MS);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (seq !== openSeq || me.value?.id !== who || (still && !still())) return { stale: true };
    }
  }
  const spareUrl = app.builtin === true ? spareUrlFor(app.id) : null;
  const body: Record<string, unknown> = { atom: atom.id, mode };
  if (consent !== undefined) {
    body.consent = consent;
    body.grants = [...app.grants];
  }
  if (spareUrl !== null) body.spare = spareUrl;

  const answer = await api(`/api/v1/apps/${encodeURIComponent(app.id)}/open`, { method: "POST", body });
  if (answer.ok && answer.data !== null && typeof answer.data.frame === "string") {
    if (seq !== openSeq || me.value?.id !== who || (still && !still())) {
      // SH10, SH13: a newer opening or refusal won while this request was in flight; drop it and end its token.
      if (spareUrl !== null && answer.data.frame === spareUrl && spareUrlFor(app.id) === spareUrl) discardSpare();
      else leaveFrame(answer.data.frame);
      return { stale: true };
    }
    const draftRaw = answer.data.draft;
    const draft =
      draftRaw !== null && typeof draftRaw === "object" && typeof (draftRaw as { at?: unknown }).at === "string"
        ? { at: (draftRaw as { at: string }).at }
        : null;
    frameLeft.value = null;
    changedWhileReading.value = null;
    markFrameInteracted(false);
    opened.value = {
      app,
      atom,
      back,
      frame: answer.data.frame,
      token: answer.data.token,
      mode,
      can_edit: answer.data.can_edit === true,
      builtin: answer.data.builtin === true,
      draft,
      embedded,
      frameRevision: atom.revision,
      frameUpdatedAt: atom.updated_at,
      openedAt: preserveOpenedAt ?? Date.now(),
      ...(initialCaret !== undefined ? { initialCaret } : {}),
    };
    return { ok: true, frame: answer.data.frame };
  }
  if (seq !== openSeq || me.value?.id !== who || (still && !still())) return { stale: true };
  if (answer.data?.error === "app.unconsented") {
    if (embedded && consent === undefined && mode === "read") {
      // While walking in Explorer, an outside app without consent on record is not opened automatically;
      // the caller shows a calm prompt / button that opens Consent on demand.
      return { unconsented: true };
    }
    const [listed, atomRes] = await Promise.all([
      api<{ apps: App[]; error?: string }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`),
      api<AtomSeen & { error?: string }>(`/api/v1/atoms/${encodeURIComponent(atom.id)}`),
    ]);
    if (seq !== openSeq || me.value?.id !== who || (still && !still())) return { stale: true };
    // SH13: never fall back to old grants when refreshing the app list or atom fails.
    if (!listed.ok || listed.data === null) return { error: said(listed.data?.error) };
    if (atomRes.status === 404 || atomRes.status === 403) return { error: VIEW_GONE };
    if (!atomRes.ok || atomRes.data === null) return { error: said(atomRes.data?.error) };
    const fresh = listed.data.apps.find(each => each.id === app.id);
    if (fresh === undefined) return { error: appGone(asWords(app.name)) };
    const freshAtom = atomRes.data;
    const prevParentId = asking.value?.atom.id === atom.id && asking.value?.app.id === app.id ? asking.value.parent?.id : undefined;
    let freshParent: AtomSeen | undefined;
    if (freshAtom.id !== me.value?.directory && freshAtom.parent_id !== null && freshAtom.parent_id !== undefined) {
      const pRes = await api<AtomSeen & { error?: string }>(`/api/v1/atoms/${encodeURIComponent(freshAtom.parent_id)}`);
      if (seq !== openSeq || me.value?.id !== who || (still && !still())) return { stale: true };
      if (pRes.ok && pRes.data !== null) freshParent = pRes.data;
      else if (pRes.status !== 404 && pRes.status !== 403) return { error: said(pRes.data?.error) };
    }
    const addedGrants = consent !== undefined ? fresh.grants.filter(g => !app.grants.includes(g)) : [];
    const moved = consent !== undefined && freshParent?.id !== prevParentId;
    asking.value = {
      app: fresh,
      atom: freshAtom,
      parent: freshParent,
      mode,
      ...(addedGrants.length > 0 ? { addedGrants } : {}),
      ...(moved ? { moved: true } : {}),
      rev: nextAskingRev(),
    };
    return { unconsented: true };
  }
  return { error: said(answer.data?.error) };
}

/** The way to `atom`: the way shown, where it ends at it; else that way and the atom, one of its list. */
const wayTo = (atom: AtomSeen): AtomSeen[] => (way.value.at(-1)?.id === atom.id ? way.value : [...way.value, atom]);
