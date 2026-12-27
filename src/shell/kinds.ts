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

/** Whether `atom` may enter Focus (readable non-protected folder; never Bin, documents, or W7 stubs). */
export function canFocusFolder(atom: AtomSeen | null | undefined, parent?: AtomSeen): boolean {
  return atom !== null && atom !== undefined && isFolder(atom) && !isProtectedFolder(atom, parent) && readable(atom);
}

/**
 * W7, UX10: single canonical check distinguishing a readable atom (full or `?fields=light`)
 * from a W7 listed-not-got atom (`{ id, name, type }` alone).
 */
export function readable(atom: AtomSeen | undefined): boolean {
  return atom !== undefined && (atom.doc !== undefined || atom.updated_at !== undefined || atom.system !== undefined);
}

/** UX10: plain-word kind label for List's Kind column, Kind sorting, and Info panel. */
export function kindLabelOf(atom: AtomSeen, parent?: AtomSeen): string {
  if (isProtectedFolder(atom, parent)) return "Protected";
  if (isFolder(atom)) return "Folder";
  if (atom.type === "atom.file.markdown") return "Markdown";
  if (atom.type === "atom.file.json") return "JSON";
  if (atom.type === "atom.file.yaml") return "YAML";
  if (atom.type === "atom.file.text" || atom.type === "atom.file") return "Text";
  return "Document";
}

export type AtomIconKind = "protected" | "folder" | "markdown" | "data" | "text" | "document";

/** UX10: visual icon category shared across Columns, List, Tiles, Explorer, and Phone. */
export function iconKindOf(atom: AtomSeen, parent?: AtomSeen): AtomIconKind {
  if (isProtectedFolder(atom, parent)) return "protected";
  if (isFolder(atom)) return "folder";
  if (atom.type === "atom.file.markdown") return "markdown";
  if (atom.type === "atom.file.json" || atom.type === "atom.file.yaml") return "data";
  if (atom.type === "atom.file.text" || atom.type === "atom.file") return "text";
  return "document";
}

/** Resolves the folder targeted by ⌥F: chosen focusable folder, else the folder one stands in (null while chosen atom is still loading). */
export function resolveShortcutFocusTarget(
  path: readonly AtomSeen[],
  cId: string | null,
  chosen: AtomSeen | null,
): { atom: AtomSeen; path: AtomSeen[] } | null {
  if (cId !== null) {
    if (chosen === null || chosen.id !== cId) return null;
    const atEnd = path.at(-1)?.id === chosen.id;
    const parent = atEnd ? path.at(-2) : path.at(-1);
    const targetPath = atEnd ? [...path] : [...path, chosen];
    if (canFocusFolder(chosen, parent)) return { atom: chosen, path: targetPath };
  }
  const standing = path.at(-1);
  return canFocusFolder(standing, path.at(-2)) ? { atom: standing!, path: [...path] } : null;
}
