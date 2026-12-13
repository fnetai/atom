// SH13, SH15: what a user consented to, and which app they chose for a type, kept in their
// folder of signing in, under `apps`, where no token reaches.

import { type Atom, type Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { folderOf } from "../store/folders";
import type { App } from "./marks";

export const CHOICE = "app.choice";
export const CONSENT = "app.consent";
const READING = ["atom.get", "atom.list"];

/** The user's `apps` under `sign-in`, made when it is first needed. */
export function appsFolder(kernel: Kernel, user: Id, make: boolean): Atom | null {
  const folder = folderOf(kernel, "sign-in", user, make);
  if (folder === null) return null;
  const apps = kernel.child(folder.id, "apps");
  if (apps !== null || !make) return apps;
  return kernel.create({ parent_id: folder.id, doc: { name: "apps", type: "atom.folder" } });
}

/** SH13: whether an opening of the app on the atom needs consent: more than reading was granted, or the atom holds atoms. */
export function needsConsent(kernel: Kernel, app: App, atom: Atom): boolean {
  return app.let.grants.some(grant => !READING.includes(grant)) || kernel.namesOfChildren(atom.id, 1).length > 0;
}

/** SH13: whether a consent of the user covers the atom for the app: its place is the atom or above it, given for every permission the app is granted now. */
export function consented(kernel: Kernel, user: Id, app: App, atom: Atom): boolean {
  const apps = appsFolder(kernel, user, false);
  if (apps === null) return false;
  for (const place of atom.path) {
    const consent = kernel.child(apps.id, `${app.mark.id}:${place}`);
    const grants = consent?.doc.grants;
    if (consent !== null && consent.type === CONSENT && Array.isArray(grants) && app.let.grants.every(grant => grants.includes(grant))) return true;
  }
  return false;
}

/** SH13: a consent for the app on a place, for the permissions it is granted now. */
export function consent(kernel: Kernel, user: Id, app: App, place: Id): void {
  const apps = appsFolder(kernel, user, true)!;
  const name = `${app.mark.id}:${place}`;
  const doc = { name, type: CONSENT, app: app.mark.id, place, grants: [...app.let.grants], at: new Date().toISOString() };
  const there = kernel.child(apps.id, name);
  if (there === null) kernel.create({ parent_id: apps.id, doc });
  else kernel.update(there.id, { doc });
}

/** SH12: the user's choices: for each type, the app they chose. */
export function choices(kernel: Kernel, user: Id): Map<string, string> {
  const chosen = new Map<string, string>();
  const apps = appsFolder(kernel, user, false);
  if (apps === null) return chosen;
  for (let after: string | undefined; ; ) {
    const page = kernel.children(apps.id, { limit: 1000, ...(after === undefined ? {} : { after }) });
    for (const atom of page.atoms) if (atom.type === CHOICE && typeof atom.doc.app === "string") chosen.set(atom.name, atom.doc.app);
    if (page.next === null) break;
    after = page.next;
  }
  return chosen;
}

/** Every atom in the user's `apps`. */
export function records(kernel: Kernel, user: Id): Atom[] {
  const apps = appsFolder(kernel, user, false);
  if (apps === null) return [];
  const found: Atom[] = [];
  for (let after: string | undefined; ; ) {
    const page = kernel.children(apps.id, { limit: 1000, ...(after === undefined ? {} : { after }) });
    found.push(...page.atoms);
    if (page.next === null) break;
    after = page.next;
  }
  return found;
}

/** SH15: the user's choices for these types, the app given; and every choice of it and consent to it taken back. */
export function choose(kernel: Kernel, user: Id, app: Id, types: string[]): void {
  const apps = appsFolder(kernel, user, true)!;
  for (const type of types) {
    const there = kernel.child(apps.id, type);
    const doc = { name: type, type: CHOICE, app };
    if (there === null) kernel.create({ parent_id: apps.id, doc });
    else kernel.update(there.id, { doc });
  }
}

/** SH15, SH16: every choice of the app and consent to it, of this user, goes. */
export function takeBack(kernel: Kernel, user: Id, app: Id): void {
  for (const atom of records(kernel, user)) if (atom.doc.app === app) kernel.remove(atom.id);
}

/** SH16: an app taken back: every user's choices of it and consents to it go. One search a user who signed in. */
export function forgetApp(kernel: Kernel, app: Id): void {
  const signIn = kernel.byUrn("sign-in");
  if (signIn === null) return;
  for (let after: string | undefined; ; ) {
    const names = kernel.namesOfChildren(signIn.id, 1000, after);
    for (const user of names) for (const atom of records(kernel, user)) if (atom.doc.app === app) kernel.remove(atom.id);
    if (names.length < 1000) break;
    after = names.at(-1);
  }
}
