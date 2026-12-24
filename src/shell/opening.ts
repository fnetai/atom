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
import { asking, changedWhileReading, frameLeft, markFrameInteracted, me, opened, registerFrameHooks, way, type App, type AtomSeen, type OpenMode } from "./state";
import { asWords } from "./wording";
import { appGone, said } from "./words";

let openSeq = 0;

/** Per-type app list cache so walking 200 Markdown atoms in Explorer needs only 1 POST /open per resting atom. */
const appsByType = new Map<string, App[]>();
const appsByTypeInFlight = new Map<string, Promise<App[]>>();

export function clearAppsTypeCache(): void {
  appsByType.clear();
  appsByTypeInFlight.clear();
}

onSignOutClean(clearAppsTypeCache);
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
  openSeq++;
}

/** Closes any active embedded or standalone opening cleanly. */
export function closeOpened(): void {
  openSeq++;
  opened.value = null;
  retireShown();
}

registerFrameHooks({ cancelOpenings });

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
  return res;
}

/** Opens the atom in the app; asks first where the app needs consent; says why where it fails. */
export async function openIn(app: App, atom: AtomSeen, consent?: string, mode: OpenMode = "read"): Promise<string | null> {
  const who = me.value?.id ?? null;
  if (who === null) return null;
  const seq = ++openSeq;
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
  const res = await openCore(app, atom, back, seq, consent, mode, false);
  if (seq !== openSeq || me.value?.id !== who) return null;
  if ("error" in res) return res.error;
  if ("unconsented" in res || "stale" in res) return null;
  if (opened.value !== null && opened.value.app.id === app.id && opened.value.atom.id === atom.id) {
    way.value = wayTo(atom);
    go(here(), { app: app.id }, true, null, scroll);
  }
  return null;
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
): Promise<{ ok: true } | { unconsented: true } | { error: string } | { stale: true }> {
  const who = me.value?.id ?? null;
  if (who === null) return { stale: true };
  // SH13, LV7: right before sending consent, verify the app still exists and its grants have not
  // expanded since the consent sheet was drawn (closing a click-before-notice race).
  if (consent !== undefined) {
    const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
    if (seq !== openSeq || me.value?.id !== who || (still && !still())) return { stale: true };
    if (listed.ok && listed.data !== null) {
      const fresh = listed.data.apps.find(each => each.id === app.id);
      if (fresh === undefined) return { error: appGone(asWords(app.name)) };
      if (fresh.grants.some(g => !app.grants.includes(g))) {
        asking.value = { app: fresh, atom, parent: wayTo(atom).at(-2), mode };
        return { unconsented: true };
      }
      app = fresh;
    }
  }
  const spareUrl = app.builtin === true ? spareUrlFor(app.id) : null;
  const body: Record<string, unknown> = { atom: atom.id, mode };
  if (consent !== undefined) body.consent = consent;
  if (spareUrl !== null) body.spare = spareUrl;

  const answer = await api(`/api/v1/apps/${encodeURIComponent(app.id)}/open`, { method: "POST", body });
  if (answer.ok && answer.data !== null && typeof answer.data.frame === "string") {
    if (seq !== openSeq || me.value?.id !== who || (still && !still())) {
      // SH10: a newer opening or navigation won while this request was in flight; drop it and end its token.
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
    return { ok: true };
  }
  if (seq !== openSeq || me.value?.id !== who || (still && !still())) return { stale: true };
  if (answer.data?.error === "app.unconsented") {
    if (embedded && consent === undefined && mode === "read") {
      // While walking in Explorer, an outside app without consent on record is not opened automatically;
      // the caller shows a calm prompt / button that opens Consent on demand.
      return { unconsented: true };
    }
    const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
    if (seq !== openSeq || me.value?.id !== who || (still && !still())) return { stale: true };
    const fresh = listed.ok && listed.data !== null ? listed.data.apps.find(each => each.id === app.id) : app;
    if (fresh === undefined) return { error: appGone(asWords(app.name)) };
    asking.value = { app: fresh, atom, parent: wayTo(atom).at(-2), mode };
    return { unconsented: true };
  }
  return { error: said(answer.data?.error) };
}

/** The way to `atom`: the way shown, where it ends at it; else that way and the atom, one of its list. */
const wayTo = (atom: AtomSeen): AtomSeen[] => (way.value.at(-1)?.id === atom.id ? way.value : [...way.value, atom]);
