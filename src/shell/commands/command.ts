// SC7: single command shape, word-prefix matching, and frozen snapshot collector for ⌘K.

import type { ComponentChildren } from "preact";
import type { AtomActionTarget } from "../changing";
import type { AtomsViewMode } from "../prefs";
import type { AtomSeen, PlaceId } from "../state";
import type { CommandIconId } from "./icons";

export type CommandGroupId = "atom" | "create" | "view" | "avioos";

export interface CommandShortcut {
  shown: string;
  spoken: string;
}

export interface Command {
  id: string;
  title: string;
  titleNode?: ComponentChildren;
  /** Command words alone when `targetName` is also part of `title` (e.g. "Focus on" for Focus on “Thoughts”). */
  commandWords?: string;
  /** Atom name embedded in `title`: matches only when at least one word of the command itself matched. */
  targetName?: string;
  detail?: string;
  detailNode?: ComponentChildren;
  /** Secondary detail shown only outside `>` mode (e.g. which atom a command acts on). */
  outsideDetail?: ComponentChildren;
  icon: CommandIconId;
  shortcut?: CommandShortcut;
  group: CommandGroupId;
  groupTitle?: string;
  groupTitleNode?: ComponentChildren;
  careful?: boolean;
  /** How focus behaves after choosing: sheet returns on close, restore returns immediately, own handles itself. */
  focusMode: "sheet" | "restore" | "own";
  run: (ctx: { opener: HTMLElement | null }) => void | Promise<void>;
}

export interface CommandSnapshot {
  place: PlaceId;
  way: readonly AtomSeen[];
  targets: readonly AtomActionTarget[];
  chosenId: string | null;
  chosenAtom: AtomSeen | null;
  atomsOpen: boolean;
  bin: boolean;
  seeking: boolean;
  wide: boolean;
  sideBar: boolean;
  rail: boolean;
  inFocus: boolean;
  focusedFolder: AtomSeen | null;
  showShortcuts: boolean;
  isMac: boolean;
  directory: string | null;
  atomsView: AtomsViewMode;
  showSystemAtoms: boolean;
  infoOpen: boolean;
  activeAgentCount: number;
}

export const GROUP_LABELS: Record<Exclude<CommandGroupId, "atom">, string> = {
  create: "Create",
  view: "View",
  avioos: "avioos",
};

/** Case- and Turkish-i-aware folding matching SC9/SR1. */
export function foldCommand(text: string): string {
  return text.normalize("NFC").replace(/[İIı]/g, "i").toLowerCase();
}

function hasCombiningMark(text: string): boolean {
  return /\p{M}/u.test(text.normalize("NFD"));
}

function stripMarks(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").normalize("NFC");
}

function foldForQuery(text: string, strip: boolean): string {
  const folded = foldCommand(text);
  return strip ? stripMarks(folded) : folded;
}

function splitWords(text: string): string[] {
  return text
    .split(/[\s._\-“”"'()[\]/,:;<>]+/)
    .map(w => w.trim())
    .filter(w => w.length > 0);
}

/**
 * Matches a command against typed words: every query word must prefix-match the start of some
 * word of the command (and in `>` mode, the group heading too). When a command carries a
 * `targetName`, the target name alone never matches unless a word of the command itself matched.
 */
export function matchesCommand(cmd: Command, rawQuery: string, commandOnly: boolean): boolean {
  const trimmed = rawQuery.trim();
  if (trimmed === "") return true;
  const strip = !hasCombiningMark(trimmed);
  const qWords = splitWords(foldForQuery(trimmed, strip));
  if (qWords.length === 0) return false;
  const groupWords =
    commandOnly && cmd.group !== "atom" ? splitWords(foldForQuery(GROUP_LABELS[cmd.group], strip)) : [];
  if (cmd.targetName !== undefined) {
    const cmdPool = [...splitWords(foldForQuery(cmd.commandWords ?? "", strip)), ...groupWords];
    const targetPool = splitWords(foldForQuery(cmd.targetName, strip));
    const allPool = [...cmdPool, ...targetPool];
    return (
      qWords.every(q => allPool.some(w => w.startsWith(q))) &&
      qWords.some(q => cmdPool.some(w => w.startsWith(q)))
    );
  }
  const pool = [...splitWords(foldForQuery(cmd.title, strip)), ...groupWords];
  return qWords.every(q => pool.some(w => w.startsWith(q)));
}
