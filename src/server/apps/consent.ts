// SH13, SH15: what a user consented to, and which app they chose for a type, kept in their
// folder of signing in, under `apps`, where no token reaches.

import { type Atom, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { folderOf } from "../store/folders";
import { BUILTIN_APPS, type BuiltinAppSpec } from "./builtin";
import { appsOfEntry, type App } from "./marks";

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

/**
 * SH15 (#297): replaces the user's choices for this app (keyed by `entryId`, not version mark),
 * removing any prior choice of this app (including legacy mark-ID choices of `markIds`) for types
 * no longer in `types`, while NEVER touching any `app.consent` record.
 */
export async function choose(
  kernel: KernelWriter,
  user: Id,
  entryId: Id,
  types: string[],
  legacyMarkIds: readonly Id[] = [],
): Promise<void> {
  const apps = await appsFolder(kernel, user, true);
  const matches = new Set<Id>([entryId, ...legacyMarkIds]);
  const wanted = new Set<string>(types);
  for (const atom of await records(kernel, user)) {
    if (atom.type === CHOICE && typeof atom.doc.app === "string" && matches.has(atom.doc.app) && !wanted.has(atom.name)) {
      await kernel.remove(atom.id);
    }
  }
  for (const type of types) {
    const there = await kernel.child(apps.id, type);
    const doc = { name: type, type: CHOICE, app: entryId };
    if (there === null) await kernel.create({ parent_id: apps.id, doc });
    else await kernel.update(there.id, { doc });
  }
}

/** SH15, SH16 (#297): every choice of the app (by entry or mark ID) and consent to it, of this user, goes. */
export async function takeBack(
  kernel: KernelWriter,
  user: Id,
  entryId: Id,
  markIds: readonly Id[],
): Promise<void> {
  const choiceIds = new Set<Id>([entryId, ...markIds]);
  const consentIds = new Set<Id>(markIds);
  for (const atom of await records(kernel, user)) {
    const appRef = typeof atom.doc.app === "string" ? atom.doc.app : null;
    if (appRef === null) continue;
    if (atom.type === CHOICE && choiceIds.has(appRef)) await kernel.remove(atom.id);
    else if (atom.type === CONSENT && consentIds.has(appRef)) await kernel.remove(atom.id);
  }
}

/**
 * FL14 (#297): migrates every user's `app.choice` records referencing any retired built-in entry
 * (or legacy version mark) in `fromIds` to `toEntryId` for types supported by `opens`.
 */
export async function migrateChoices(
  kernel: KernelWriter,
  fromIds: ReadonlySet<Id>,
  toEntryId: Id,
  opens: readonly string[],
): Promise<void> {
  if (fromIds.size === 0) return;
  const signIn = await kernel.byUrn("sign-in");
  if (signIn === null) return;
  for (let after: string | undefined; ; ) {
    const names = await kernel.namesOfChildren(signIn.id, 1000, after);
    for (const user of names) {
      for (const atom of await records(kernel, user)) {
        if (
          atom.type === CHOICE &&
          typeof atom.doc.app === "string" &&
          fromIds.has(atom.doc.app) &&
          opens.includes(atom.name)
        ) {
          await kernel.update(atom.id, { doc: { ...atom.doc, app: toEntryId } });
        }
      }
    }
    if (names.length < 1000) break;
    after = names.at(-1);
  }
}

/**
 * SH16 (#297): a version mark taken back: every user's consents to `markId` go; per-app choices
 * for its `entryId` stay when another allowed version of that app remains (or when `keepEntryChoices`
 * is set during a built-in upgrade / grant narrowing that is about to write the replacement mark),
 * and go when none does.
 */
export async function forgetApp(
  kernel: KernelWriter,
  markId: Id,
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
  options?: { keepEntryChoices?: boolean },
): Promise<void> {
  const mark = await kernel.get(markId);
  const entryId = mark?.parent_id ?? null;
  let dropEntryChoices = false;
  if (entryId !== null && options?.keepEntryChoices !== true) {
    const remaining = (await appsOfEntry(kernel, entryId, manifest)).filter(a => a.mark.id !== markId);
    dropEntryChoices = remaining.length === 0;
  }
  const signIn = await kernel.byUrn("sign-in");
  if (signIn === null) return;
  for (let after: string | undefined; ; ) {
    const names = await kernel.namesOfChildren(signIn.id, 1000, after);
    for (const user of names) {
      for (const atom of await records(kernel, user)) {
        if (atom.doc.app === markId) {
          if (atom.type === CHOICE && !dropEntryChoices && entryId !== null) {
            // Migrate legacy per-mark choice to per-app `entryId` when another version stands or is replacing it.
            await kernel.update(atom.id, { doc: { ...atom.doc, app: entryId } });
          } else {
            await kernel.remove(atom.id);
          }
        } else if (dropEntryChoices && entryId !== null && atom.type === CHOICE && atom.doc.app === entryId) {
          await kernel.remove(atom.id);
        }
      }
    }
    if (names.length < 1000) break;
    after = names.at(-1);
  }
}
