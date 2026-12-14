// SH10, SH13: opening an atom in an app. Where consent is needed, the shell asks it in a sheet
// of its own (views/consent.tsx), never in the app's frame. An app open is a step of the
// history at the atom's address (SC1): back closes it, and forward or a reload opens it again,
// asked anew.

import { go, here } from "./address";
import { api } from "./api";
import { asking, opened, way, type App, type AtomSeen } from "./state";
import { said } from "./words";

/** Opens the atom in the app; asks first where the app needs consent; says why where it fails. */
export async function openIn(app: App, atom: AtomSeen, consent?: string): Promise<string | null> {
  const failed = await open(app, atom, consent);
  // SC1: the app is a step of the history at the atom's address.
  if (failed === null && opened.value !== null) go(here(), { app: app.id });
  return failed;
}

/**
 * SC1: a step of the history where the atom was open in an app, come to again (forward, a
 * reload): the app is asked for anew, and the atom opened in it where it still opens it. Where
 * it no longer does, the atom is shown, as the step's address says.
 */
export async function reopen(id: string, atom: AtomSeen, still: () => boolean): Promise<void> {
  if (opened.value?.app.id === id && opened.value.atom.id === atom.id) return;
  opened.value = null;
  const listed = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
  const app = listed.ok ? listed.data!.apps.find(each => each.id === id) : undefined;
  if (app !== undefined && still()) await open(app, atom);
}

async function open(app: App, atom: AtomSeen, consent?: string): Promise<string | null> {
  const answer = await api(`/api/v1/apps/${encodeURIComponent(app.id)}/open`, { method: "POST", body: consent === undefined ? { atom: atom.id } : { atom: atom.id, consent } });
  if (answer.ok) {
    opened.value = { app, atom, ...answer.data };
    return null;
  }
  if (answer.data?.error === "app.unconsented") {
    asking.value = { app, atom, parent: way.value.at(-2) };
    return null;
  }
  return said(answer.data?.error);
}
