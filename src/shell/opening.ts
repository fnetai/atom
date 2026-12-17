// SH10, SH13: opening an atom in an app. Where consent is needed, the shell asks it in a sheet
// of its own (views/consent.tsx), never in the app's frame. An app open is a step of the
// history at the atom's address (SC1): back closes it, and forward or a reload opens it again,
// asked anew.

import { go, here } from "./address";
import { api } from "./api";
import { nameOf } from "./names";
import { scrolled } from "./panes";
import { asking, me, opened, way, type App, type AtomSeen } from "./state";
import { asWords } from "./wording";
import { appGone, said } from "./common-words";

/** Opens the atom in the app; asks first where the app needs consent; says why where it fails. */
export async function openIn(app: App, atom: AtomSeen, consent?: string): Promise<string | null> {
  const who = me.value?.id ?? null;
  if (who === null) return null;
  // Where the list it was pressed in was scrolled, before the app is drawn over it (UX5).
  const scroll = scrolled();
  // The band's way back is named for where it goes: the list the atom was pressed in, else the atom (UX13).
  const list = way.value.at(-1);
  const failed = await open(app, atom, nameOf(list !== undefined && list.id !== atom.id ? list : atom), consent);
  if (me.value?.id !== who) return null;
  // SC1: the app is a step of the history at the atom's address. An atom opened from the list
  // it is in (UX13) is the end of the way from then.
  if (failed === null && opened.value !== null) {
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
  opened.value = null;
  const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
  if (me.value?.id !== who || !still()) return;
  const app = listed.ok ? listed.data!.apps.find(each => each.id === id) : undefined;
  if (app !== undefined) await open(app, atom, nameOf(list ?? atom));
}

async function open(app: App, atom: AtomSeen, back: string, consent?: string): Promise<string | null> {
  const who = me.value?.id ?? null;
  if (who === null) return null;
  // SH13, LV7: right before sending consent, verify the app still exists and its grants have not
  // expanded since the consent sheet was drawn (closing a click-before-notice race).
  if (consent !== undefined) {
    const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
    if (me.value?.id !== who) return null;
    if (listed.ok && listed.data !== null) {
      const fresh = listed.data.apps.find(each => each.id === app.id);
      if (fresh === undefined) return appGone(asWords(app.name));
      if (fresh.grants.some(g => !app.grants.includes(g))) {
        asking.value = { app: fresh, atom, parent: wayTo(atom).at(-2) };
        return null;
      }
      app = fresh;
    }
  }
  const answer = await api(`/api/v1/apps/${encodeURIComponent(app.id)}/open`, { method: "POST", body: consent === undefined ? { atom: atom.id } : { atom: atom.id, consent } });
  if (me.value?.id !== who) return null;
  if (answer.ok) {
    opened.value = { app, atom, back, ...answer.data };
    return null;
  }
  if (answer.data?.error === "app.unconsented") {
    // SH13, LV7: fetch fresh app grants before showing the consent sheet so stale Inspector state
    // can never display narrower grants than what the server will consent to.
    const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
    if (me.value?.id !== who) return null;
    const fresh = listed.ok && listed.data !== null ? listed.data.apps.find(each => each.id === app.id) : app;
    if (fresh === undefined) return appGone(asWords(app.name));
    asking.value = { app: fresh, atom, parent: wayTo(atom).at(-2) };
    return null;
  }
  return said(answer.data?.error);
}

/** The way to `atom`: the way shown, where it ends at it; else that way and the atom, one of its list. */
const wayTo = (atom: AtomSeen): AtomSeen[] => (way.value.at(-1)?.id === atom.id ? way.value : [...way.value, atom]);
