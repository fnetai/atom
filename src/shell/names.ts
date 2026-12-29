// UX9, UX6: what the shell calls an atom. One's own directory is "My Atoms"; another user's is
// called by its user's name, as an administrator may get it, else "Removed user" (to who may get
// `users`) or "Someone else"; an atom of that type anywhere else is "Untitled folder", never a
// person's. Every other atom by its own name.

import { signal } from "@preact/signals";
import { nameOrUntitled, visibleChars } from "../shared/shown";
import { api } from "./api";
import { DIRECTORY } from "./kinds";
import { me, nameHooks, type AtomSeen } from "./state";

export const MY_ATOMS = "My Atoms";

/** The names of users, by their ids, as they come; a view that shows one is drawn again then. */
const known = signal<Record<string, string>>({});
/** User IDs whose entry in `known` is a server/fallback word (`Someone else`, `Removed user`), never user-supplied text. */
const knownFallback = new Set<string>();
const asking = new Set<string>();
const userDirs = signal<string | null>(null);
let gen = 0;
let directories: Promise<string | null> | null = null;
let mayGetUsers: Promise<boolean> | null = null;

/** The id of `user.directories`, where the one signed in may get it. */
const directoriesId = (): Promise<string | null> => {
  const now = gen;
  return (directories ??= api<{ id: string }>("/api/v1/urn/userdirs", { passive: true }).then(got => {
    const id = got.ok ? got.data!.id : null;
    if (gen === now) userDirs.value = id;
    return id;
  }));
};

/** The cached id of `user.directories` as a signal (null until resolved or if unreadable). */
export function userDirectoriesId(): string | null {
  if (directories === null) void directoriesId();
  return userDirs.value;
}

/** The name of a user, asked once: its own, or what a removed or hidden one is called. */
async function ask(user: string): Promise<void> {
  const now = gen;
  const got = await api<{ name: string }>(`/api/v1/atoms/${encodeURIComponent(user)}`, { passive: true });
  if (gen !== now) return;
  const raw = got.ok ? visibleChars(got.data!.name) : "";
  const name = raw
    ? got.data!.name
    : got.status === 404 && (await (mayGetUsers ??= api("/api/v1/urn/users", { passive: true }).then(u => u.ok)))
      ? "Removed user"
      : "Someone else";
  if (gen !== now) return;
  if (!raw) knownFallback.add(user);
  known.value = { ...known.value, [user]: name };
}

/** Whether `atom` is a user's directory: of its type, directly under `user.directories`. */
const placed = signal<Record<string, boolean>>({});
const placing = new Set<string>();
async function place(atom: AtomSeen): Promise<void> {
  if (placing.has(atom.id)) return;
  placing.add(atom.id);
  const now = gen;
  const dirs = await directoriesId();
  if (gen !== now) return;
  const under = dirs !== null && atom.parent_id === dirs;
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
  if (atom.type !== DIRECTORY) return nameOrUntitled(atom.name);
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

/**
 * FL1, UX6: plain-word display name for a user ID (`created_by` / `updated_by`) — never a raw ID.
 * `null` is Atom itself ("avioos"); the signed-in user is "You"; another user resolves lazily
 * via `ask()` to their name (for admins), "Removed user", or "Someone else".
 */
export function userNameOf(userId: string | null | undefined): string {
  if (userId === undefined) return "";
  if (userId === null) return "avioos";
  if (me.value !== null && userId === me.value.id) return "You";
  const resolved = known.value[userId];
  if (resolved !== undefined) return resolved;
  if (!asking.has(userId)) {
    asking.add(userId);
    void ask(userId);
  }
  return "…";
}

/** Resolves another user's cached name (triggering one fetch if missing), for `changed-by.ts`. */
export function resolvedUserOf(userId: string): { name: string; fallback: boolean } | null {
  const name = known.value[userId];
  if (name !== undefined) return { name, fallback: knownFallback.has(userId) };
  if (!asking.has(userId)) {
    asking.add(userId);
    void ask(userId);
  }
  return null;
}

/** Forgets what was asked for who was signed in. */
export function forgetNames(): void {
  gen++;
  known.value = {};
  knownFallback.clear();
  placed.value = {};
  userDirs.value = null;
  placing.clear();
  asking.clear();
  directories = null;
  mayGetUsers = null;
}

nameHooks.nameOf = nameOf;
nameHooks.forget = forgetNames;
