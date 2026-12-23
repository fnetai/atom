// SH10, SH13: opening an atom in an app. Where consent is needed, the shell asks it in a
// sheet of its own (views/consent.tsx), never in the app's frame. An app open is a step of the
// history at the atom's address (SC1): back closes it, and forward or a reload opens it again,
// asked anew. Monotonic `openSeq` ensures the last opening requested wins and any late `/open`
// answer is immediately dropped and passed to `POST /api/v1/apps/leave`.

import { go, here } from "./address";
import { api } from "./api";
import { discardSpare, leaveFrame, spareUrlFor } from "./frame-host";
import { nameOf } from "./names";
import { scrolled } from "./panes";
import { asking, frameLeft, me, opened, registerFrameHooks, way, type App, type AtomSeen, type OpenMode } from "./state";
import { asWords } from "./wording";
import { appGone, said } from "./words";

let openSeq = 0;

/** Invalidates any in-flight `/open` requests (sign-out, leaving the place, Close, or a newer open). */
export function cancelOpenings(): void {
  openSeq++;
}

registerFrameHooks({ cancelOpenings });

/** Opens the atom in the app; asks first where the app needs consent; says why where it fails. */
export async function openIn(app: App, atom: AtomSeen, consent?: string, mode: OpenMode = "read"): Promise<string | null> {
  const who = me.value?.id ?? null;
  if (who === null) return null;
  const seq = ++openSeq;
  // Where the list it was pressed in was scrolled, before the app is drawn over it (UX5).
  const scroll = scrolled();
  // The band's way back is named for where `history.back()` actually goes:
  // - pressed from a folder list (`list.id !== atom.id`) -> that folder's name;
  // - opened from the atom's own inspector page (`list.id === atom.id`) -> "Info" for built-ins
  //   (matching the inspector destination without repeating the file name beside the title),
  //   or the atom's name for outside apps.
  const list = way.value.at(-1);
  const back =
    opened.value !== null && opened.value.atom.id === atom.id
      ? opened.value.back
      : list !== undefined && list.id !== atom.id
        ? nameOf(list)
        : app.builtin === true
          ? "Info"
          : nameOf(atom);
  const failed = await open(app, atom, back, seq, consent, mode);
  if (seq !== openSeq || me.value?.id !== who) return null;
  // SC1: the app is a step of the history at the atom's address. An atom opened from the list
  // it is in (UX13) is the end of the way from then.
  if (failed === null && opened.value !== null && opened.value.app.id === app.id && opened.value.atom.id === atom.id) {
    way.value = wayTo(atom);
    go(here(), { app: app.id }, true, null, scroll);
  }
  return failed;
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
    await open(app, atom, back, seq, undefined, "read");
  }
}

async function open(app: App, atom: AtomSeen, back: string, seq: number, consent?: string, mode: OpenMode = "read"): Promise<string | null> {
  const who = me.value?.id ?? null;
  if (who === null) return null;
  // SH13, LV7: right before sending consent, verify the app still exists and its grants have not
  // expanded since the consent sheet was drawn (closing a click-before-notice race).
  if (consent !== undefined) {
    const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
    if (seq !== openSeq || me.value?.id !== who) return null;
    if (listed.ok && listed.data !== null) {
      const fresh = listed.data.apps.find(each => each.id === app.id);
      if (fresh === undefined) return appGone(asWords(app.name));
      if (fresh.grants.some(g => !app.grants.includes(g))) {
        asking.value = { app: fresh, atom, parent: wayTo(atom).at(-2), mode };
        return null;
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
    if (seq !== openSeq || me.value?.id !== who) {
      // SH10: a newer opening or navigation won while this request was in flight; drop it and end its token.
      // Only discard the held spare if it is still that exact spare URL (never discard a freshly warmed replacement).
      if (spareUrl !== null && answer.data.frame === spareUrl && spareUrlFor(app.id) === spareUrl) discardSpare();
      else leaveFrame(answer.data.frame);
      return null;
    }
    const draftRaw = answer.data.draft;
    const draft =
      draftRaw !== null && typeof draftRaw === "object" && typeof (draftRaw as { at?: unknown }).at === "string"
        ? { at: (draftRaw as { at: string }).at }
        : null;
    frameLeft.value = null;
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
    };
    return null;
  }
  if (seq !== openSeq || me.value?.id !== who) return null;
  if (answer.data?.error === "app.unconsented") {
    // SH13, LV7: fetch fresh app grants before showing the consent sheet so stale Inspector state
    // can never display narrower grants than what the server will consent to.
    const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
    if (seq !== openSeq || me.value?.id !== who) return null;
    const fresh = listed.ok && listed.data !== null ? listed.data.apps.find(each => each.id === app.id) : app;
    if (fresh === undefined) return appGone(asWords(app.name));
    asking.value = { app: fresh, atom, parent: wayTo(atom).at(-2), mode };
    return null;
  }
  return said(answer.data?.error);
}

/** The way to `atom`: the way shown, where it ends at it; else that way and the atom, one of its list. */
const wayTo = (atom: AtomSeen): AtomSeen[] => (way.value.at(-1)?.id === atom.id ? way.value : [...way.value, atom]);
