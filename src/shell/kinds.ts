// UX10, FL4: the kind of an atom, as the shell draws it: a folder, a protected folder, or a
// document. One list, here, until a type says its own sign (UX6). A root of the seed holds atoms:
// a folder too.

import type { AtomSeen } from "./state";

/** The urns of the roots the seed makes, which Atoms' first level puts under System (UX9). */
export const SEED_ROOTS = ["userdirs", "system", "gateway", "registry", "triggers"];

/** FL3, FL4, W14: the eleven secret folders under `system` drawn locked, never empty. */
export const PROTECTED_URNS = new Set([
  "sign-in",
  "sessions",
  "tokens",
  "idps",
  "uploads",
  "archives",
  "firings",
  "runs",
  "vault",
  "agents",
  "held",
]);

/** FL3, FL4: the three user-facing protected folders that list items and open their dedicated app. */
export type ProtectedApp = "vault" | "agents" | "waiting";

const PROTECTED_APP_BY_URN: Record<string, ProtectedApp> = {
  vault: "vault",
  agents: "agents",
  held: "waiting",
};

/** The type of a user's directory, and of the folder of the directories. */
export const DIRECTORY = "atom.user.directory";

const FOLDERS = new Set(["atom.folder", DIRECTORY, "gateway", "registry", "triggers", "vault", "agents", "held", "runs"]);

/** Returns the secret-folder URN if `atom` is one of the eleven W14 protected folders, else null. */
export function protectedUrnOf(atom: AtomSeen, parent?: AtomSeen): string | null {
  if (atom.urn !== undefined && atom.urn !== null && PROTECTED_URNS.has(atom.urn)) return atom.urn;
  // W7: listed-not-got children directly under `system` lack `urn`; match strictly under `system` so user atoms cannot spoof protected folders.
  if (parent?.urn === "system" && PROTECTED_URNS.has(atom.name)) return atom.name;
  return null;
}

/** FL4: whether `atom` is a W14 protected folder that renders locked, never empty. */
export function isProtectedFolder(atom: AtomSeen, parent?: AtomSeen): boolean {
  return protectedUrnOf(atom, parent) !== null;
}

/** FL4: the dedicated app backing `atom` when it is `vault`, `agents`, or `held`; else null. */
export function protectedAppOf(atom: AtomSeen, parent?: AtomSeen): ProtectedApp | null {
  const urn = protectedUrnOf(atom, parent);
  return urn !== null ? (PROTECTED_APP_BY_URN[urn] ?? null) : null;
}

/** Whether the shell draws `atom` as a folder: a list, with a chevron, a column of its own. */
export function isFolder(atom: AtomSeen): boolean {
  return FOLDERS.has(atom.type) || atom.type.endsWith(".folder") || (atom.urn !== undefined && atom.urn !== null && SEED_ROOTS.includes(atom.urn));
}
