// UX9, UX6: what the shell calls an atom. One's own directory is "My Atoms"; another user's is
// called by its user's name, as an administrator may get it, else "Removed user" (to who may get
// `users`) or "Someone else"; an atom of that type anywhere else is "Untitled folder", never a
// person's. Every other atom by its own name.

import { signal } from "@preact/signals";
import { api } from "./api";
import { DIRECTORY } from "./kinds";
import { me, type AtomSeen } from "./state";

export const MY_ATOMS = "My Atoms";

/** The names of users, by their ids, as they come; a view that shows one is drawn again then. */
const known = signal<Record<string, string>>({});
const asking = new Set<string>();
let directories: Promise<string | null> | null = null;
let mayGetUsers: Promise<boolean> | null = null;

/** The id of `user.directories`, where the one signed in may get it. */
const directoriesId = (): Promise<string | null> => (directories ??= api<{ id: string }>("/api/v1/urn/userdirs").then(got => (got.ok ? got.data!.id : null)));

/** The name of a user, asked once: its own, or what a removed or hidden one is called. */
async function ask(user: string): Promise<void> {
  const got = await api<{ name: string }>(`/api/v1/atoms/${encodeURIComponent(user)}`);
  const name = got.ok ? got.data!.name : (await (mayGetUsers ??= api("/api/v1/urn/users").then(users => users.ok))) ? "Removed user" : "Someone else";
  known.value = { ...known.value, [user]: name };
}

/** Whether `atom` is a user's directory: of its type, directly under `user.directories`. */
const placed = signal<Record<string, boolean>>({});
const placing = new Set<string>();
async function place(atom: AtomSeen): Promise<void> {
  if (placing.has(atom.id)) return;
  placing.add(atom.id);
  const under = (await directoriesId()) !== null && atom.parent_id === (await directoriesId());
  placed.value = { ...placed.value, [atom.id]: under };
  if (under && !asking.has(atom.name)) {
    asking.add(atom.name);
    void ask(atom.name);
  }
}

/**
 * What the shell calls `atom`. `under`, where the caller knows it (a row of a list knows its
 * parent): whether the atom lies directly under `user.directories`. An atom listed and not got
 * (W7) says no parent of its own.
 */
export function nameOf(atom: AtomSeen, under?: boolean): string {
  if (me.value?.directory === atom.id) return MY_ATOMS;
  if (atom.type !== DIRECTORY) return atom.name;
  if (under !== undefined) {
    if (!under) return "Untitled folder";
    if (!asking.has(atom.name)) {
      asking.add(atom.name);
      void ask(atom.name);
    }
    return known.value[atom.name] ?? "…";
  }
  const placedHere = placed.value[atom.id];
  if (placedHere === undefined) {
    void place(atom);
    return "…";
  }
  if (!placedHere) return "Untitled folder";
  return known.value[atom.name] ?? "…";
}

/** Forgets what was asked for who was signed in. */
export function forgetNames(): void {
  known.value = {};
  placed.value = {};
  placing.clear();
  asking.clear();
  directories = null;
  mayGetUsers = null;
}
