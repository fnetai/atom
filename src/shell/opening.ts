// SH10, SH13: opening an atom in an app. Where consent is needed, the shell asks it in a sheet
// of its own (views/consent.tsx), never in the app's frame.

import { go, here } from "./address";
import { api } from "./api";
import { asking, opened, way, type App, type AtomSeen } from "./state";
import { said } from "./words";

/** Opens the atom in the app; asks first where the app needs consent; says why where it fails. */
export async function openIn(app: App, atom: AtomSeen, consent?: string): Promise<string | null> {
  const answer = await api(`/api/v1/apps/${encodeURIComponent(app.id)}/open`, { method: "POST", body: consent === undefined ? { atom: atom.id } : { atom: atom.id, consent } });
  if (answer.ok) {
    opened.value = { app, atom, ...answer.data };
    // SC1: the app is a step of the history at the atom's address: back closes it.
    go(here(), { app: true });
    return null;
  }
  if (answer.data?.error === "app.unconsented") {
    asking.value = { app, atom, parent: way.value.at(-2) };
    return null;
  }
  return said(answer.data?.error);
}
