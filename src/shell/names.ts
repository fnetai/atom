// UX9, UX6: what the shell calls an atom. One's own directory is "My Atoms"; another user's is
// called by its user's name, as an administrator may get it, else "Removed user" (to who may get
// `users`) or "Someone else"; an atom of that type anywhere else is "Untitled folder", never a
// person's. Every other atom by its own name.

import { signal } from "@preact/signals";
import { api } from "./api";
import { DIRECTORY } from "./kinds";
import { me, nameHooks, type AtomSeen } from "./state";

export const MY_ATOMS = "My Atoms";

/** The names of users, by their ids, as they come; a view that shows one is drawn again then. */
const known = signal<Record<string, string>>({});
/** Own agents' names by id, populated lazily via one `GET /api/v1/me/agents` call for List/Explorer `By`. */
const knownAgents = signal<Record<string, string>>({});
let agentsLoaded = false;
let agentsLoading = false;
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
  const name = got.ok ? got.data!.name : (await (mayGetUsers ??= api("/api/v1/urn/users", { passive: true }).then(users => users.ok))) ? "Removed user" : "Someone else";
  if (gen !== now) return;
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

/** Loads the signed-in user's own agents once so `updated_via` agent IDs show their labels in Atoms lists. */
function ensureMyAgents(): void {
  if (agentsLoaded || agentsLoading || me.value === null) return;
  agentsLoading = true;
  const now = gen;
  void api<{ agents: Array<{ id: string; label?: string; name?: string }> }>("/api/v1/me/agents", { passive: true }).then(res => {
    if (gen !== now) return;
    agentsLoading = false;
    if (res.ok && res.data !== null && Array.isArray(res.data.agents)) {
      agentsLoaded = true;
      const map: Record<string, string> = {};
      for (const ag of res.data.agents) {
        const label = typeof ag.label === "string" && ag.label.trim() !== "" ? ag.label : ag.name;
        if (typeof label === "string" && label.trim() !== "") map[ag.id] = label;
      }
      knownAgents.value = map;
    }
  });
}

/**
 * UX10: plain-word author/agent label for Atoms rows and Explorer header.
 * Own agents resolve via `GET /api/v1/me/agents`; unknown/other agents say "Agent".
 * Another person's name is resolved only through what the shell may already ask; if unknown,
 * returns "" so the row shows the time alone, never an id or placeholder.
 */
export function rowByOf(userId: string | null | undefined, via?: string | true): string {
  if (via !== undefined) {
    if (typeof via === "string") {
      const label = knownAgents.value[via];
      if (label !== undefined) return label;
      if (!agentsLoaded) ensureMyAgents();
      return "Agent";
    }
    return "Agent";
  }
  if (userId === undefined) return "";
  if (userId === null) return "avioos";
  if (me.value !== null && userId === me.value.id) return "You";
  const resolved = known.value[userId];
  if (resolved !== undefined) {
    return resolved === "Someone else" ? "" : resolved;
  }
  if (!asking.has(userId)) {
    asking.add(userId);
    void ask(userId);
  }
  return "";
}

/** Forgets what was asked for who was signed in. */
export function forgetNames(): void {
  gen++;
  known.value = {};
  knownAgents.value = {};
  agentsLoaded = false;
  agentsLoading = false;
  placed.value = {};
  userDirs.value = null;
  placing.clear();
  asking.clear();
  directories = null;
  mayGetUsers = null;
}

nameHooks.nameOf = nameOf;
nameHooks.forget = forgetNames;
