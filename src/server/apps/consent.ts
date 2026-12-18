// SH13, SH15: what a user consented to, and which app they chose for a type, kept in their
// folder of signing in, under `apps`, where no token reaches.

import { type Atom, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { folderOf } from "../store/folders";
import type { App } from "./marks";

export const CHOICE = "app.choice";
export const CONSENT = "app.consent";
const READING = ["atom.get", "atom.list"];

/** The user's `apps` under `sign-in`, made when it is first needed. */
export function appsFolder(kernel: KernelReader, user: Id, make: false): Promise<Atom | null>;
export function appsFolder(kernel: KernelWriter, user: Id, make: true): Promise<Atom>;
export function appsFolder(kernel: KernelWriter, user: Id, make: boolean): Promise<Atom | null>;
export async function appsFolder(kernel: KernelReader | KernelWriter, user: Id, make: boolean): Promise<Atom | null> {
  const folder = make ? await folderOf(kernel as KernelWriter, "sign-in", user, true) : await folderOf(kernel, "sign-in", user, false);
  if (folder === null) return null;
  const apps = await kernel.child(folder.id, "apps");
  if (apps !== null || !make) return apps;
  return await (kernel as KernelWriter).create({ parent_id: folder.id, doc: { name: "apps", type: "atom.folder" } });
}

/** SH13: whether an opening of the app on the atom needs consent: more than reading was granted, or the atom holds atoms. */
export async function needsConsent(kernel: KernelReader, app: App, atom: Atom): Promise<boolean> {
  return app.let.grants.some(grant => !READING.includes(grant)) || (await kernel.namesOfChildren(atom.id, 1)).length > 0;
}

/** SH13: whether a consent of the user covers the atom for the app: its place is the atom or above it, given for every permission the app is granted now. */
export async function consented(kernel: KernelReader, user: Id, app: App, atom: Atom): Promise<boolean> {
  const apps = await appsFolder(kernel, user, false);
  if (apps === null) return false;
  for (const place of atom.path) {
    const consent = await kernel.child(apps.id, `${app.mark.id}:${place}`);
    const grants = consent?.doc.grants;
    if (consent !== null && consent.type === CONSENT && Array.isArray(grants) && app.let.grants.every(grant => grants.includes(grant))) return true;
  }
  return false;
}

/** SH13: a consent for the app on a place, for the permissions it is granted now. */
export async function consent(kernel: KernelWriter, user: Id, app: App, place: Id): Promise<void> {
  const apps = await appsFolder(kernel, user, true);
  const name = `${app.mark.id}:${place}`;
  const doc = { name, type: CONSENT, app: app.mark.id, place, grants: [...app.let.grants], at: new Date().toISOString() };
  const there = await kernel.child(apps.id, name);
  if (there === null) await kernel.create({ parent_id: apps.id, doc });
  else await kernel.update(there.id, { doc });
}

/** SH12: the user's choices: for each type, the app they chose. */
export async function choices(kernel: KernelReader, user: Id): Promise<Map<string, string>> {
  const chosen = new Map<string, string>();
  const apps = await appsFolder(kernel, user, false);
  if (apps === null) return chosen;
  for (let after: string | undefined; ; ) {
    const page = await kernel.children(apps.id, { limit: 1000, ...(after === undefined ? {} : { after }) });
    for (const atom of page.atoms) if (atom.type === CHOICE && typeof atom.doc.app === "string") chosen.set(atom.name, atom.doc.app);
    if (page.next === null) break;
    after = page.next;
  }
  return chosen;
}

/** Every atom in the user's `apps`. */
export async function records(kernel: KernelReader, user: Id): Promise<Atom[]> {
  const apps = await appsFolder(kernel, user, false);
  if (apps === null) return [];
  const found: Atom[] = [];
  for (let after: string | undefined; ; ) {
    const page = await kernel.children(apps.id, { limit: 1000, ...(after === undefined ? {} : { after }) });
    found.push(...page.atoms);
    if (page.next === null) break;
    after = page.next;
  }
  return found;
}

/** SH15: the user's choices for these types, the app given; and every choice of it and consent to it taken back. */
export async function choose(kernel: KernelWriter, user: Id, app: Id, types: string[]): Promise<void> {
  const apps = await appsFolder(kernel, user, true);
  for (const type of types) {
    const there = await kernel.child(apps.id, type);
    const doc = { name: type, type: CHOICE, app };
    if (there === null) await kernel.create({ parent_id: apps.id, doc });
    else await kernel.update(there.id, { doc });
  }
}

/** SH15, SH16: every choice of the app and consent to it, of this user, goes. */
export async function takeBack(kernel: KernelWriter, user: Id, app: Id): Promise<void> {
  for (const atom of await records(kernel, user)) if (atom.doc.app === app) await kernel.remove(atom.id);
}

/** SH16: an app taken back: every user's choices of it and consents to it go. One search a user who signed in. */
export async function forgetApp(kernel: KernelWriter, app: Id): Promise<void> {
  const signIn = await kernel.byUrn("sign-in");
  if (signIn === null) return;
  for (let after: string | undefined; ; ) {
    const names = await kernel.namesOfChildren(signIn.id, 1000, after);
    for (const user of names) for (const atom of await records(kernel, user)) if (atom.doc.app === app) await kernel.remove(atom.id);
    if (names.length < 1000) break;
    after = names.at(-1);
  }
}
