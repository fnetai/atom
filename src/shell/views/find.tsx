// ⌘K (SC6, SC7 in the-shell-screens.md): one dialog over any view that finds places, commands,
// apps and atoms. Arrow keys move through the list, Enter opens the chosen item, and Esc, Cancel
// or a click outside closes the box and returns focus where it was. Typing `>` shows commands only
// with no search request. Nothing typed or found is kept anywhere, also not in the browser.

import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { endFocusGone } from "../address-routes";
import { plainShown } from "../announce";
import { api } from "../api";
import { askBadge } from "../asks";
import { atomCommands } from "../commands/atom";
import { avioosCommands, STOP_ALL_TITLE, stopAllDetail } from "../commands/avioos";
import { GROUP_LABELS, matchesCommand, type Command, type CommandShortcut, type CommandSnapshot } from "../commands/command";
import { createCommands } from "../commands/create";
import { commandIcon } from "../commands/icons";
import { viewCommands } from "../commands/view";
import { selectionTargets, type AtomActionTarget } from "../changing";
import {
  QUERY_LIMIT,
  MEANING_DEBOUNCE_MS,
  MEANING_HEADING,
  MEANING_TIMEOUT_MS,
  MEANING_WAITING_TEXT,
  meaningAnnouncement,
  pickMeaningHits,
  singleLinePassage,
  type QueryAnswerShape,
  type QueryPassageHit,
} from "../find-meaning";
import { levels } from "../first-level";
import { focusedAtomOn, focusShown } from "../focus";
import { loadMeaningStatus, meaningStatus } from "../meaning-data";
import { DIRECTORY, iconKindOf, kindLabelOf } from "../kinds";
import { focusViewTitle } from "../live";
import { MY_ATOMS, nameOf, userDirectoriesId } from "../names";
import { atomsView, showSystemAtoms } from "../prefs";
import { apps, atomsBin, atomsOpen, chosenApp, chosenAtom, chosenId, closeFind, focusApp, me, place, seeking, sheetOpener, stopAllOpen, takeBeforeFind, way, type App } from "../state";
import { ActivityIcon, AtomKindIcon, AtomsIcon, Banner, Button, HomeIcon, IconButton, SearchIcon, Section, SettingsIcon, SitesIcon, Waiting, WaitingIcon } from "../ui/components";
import { FolderIcon } from "../ui/folder-icon";
import { Row } from "../ui/row";
import { Empty } from "../ui/empty-view";
import { AgentIcon } from "../ui/agent-icon";
import { AppIcon, BinIcon, CloseIcon, VaultIcon } from "../ui/icons";
import { finePointer } from "../ui/atoms-layout";
import { atomsWide, rail, sideBar } from "../ui/layout";
import { said } from "../words";
import { asWords } from "../wording";

interface SearchAtom {
  id: string;
  name: string;
  type: string;
  path: string[];
  names: string[];
  found: "name" | "text" | "near";
  matched: [number, number][];
  name_matched?: [number, number][];
  passage?: string;
  heading?: string;
  heading_matched?: [number, number][];
}

type FindGroup =
  | "places"
  | "commands"
  | "actions"
  | "apps"
  | "atoms"
  | "inside"
  | "everywhere"
  | "meaning"
  | "cmd-atom"
  | "cmd-create"
  | "cmd-view"
  | "cmd-avioos";

interface FindItem {
  key: string;
  group: FindGroup;
  title: ComponentChildren;
  detail?: ComponentChildren;
  below?: ComponentChildren;
  icon?: ComponentChildren;
  shortcut?: CommandShortcut;
  careful?: boolean;
  focusMode?: "sheet" | "restore" | "own";
  open: (opener: HTMLElement | null) => void;
}

const FOUND_WORDS: Record<SearchAtom["found"], string> = {
  name: "in the name",
  text: "in the text",
  near: "near",
};

const PARTIAL_NOTE = "No atom found with all your words. These have some of them.";

/** SR9: marks a matched piece of text in search results using its own contrast-checked tokens (UX4). */
function Mark({ children }: { children: ComponentChildren }) {
  return <mark class="mark">{children}</mark>;
}

/**
 * SR9: cuts untrusted text at the server's UTF-16 ranges first, then applies MK13 control/BiDi
 * sign replacement to each piece, wraps matched pieces in `Mark`, and isolates the whole string
 * inside `<bdi dir="auto">`. Nothing of the text is ever markup.
 */
function Marked({ text, ranges }: { text: string; ranges: readonly [number, number][] }) {
  const valid = Array.isArray(ranges)
    ? ranges
        .filter((r): r is [number, number] => Array.isArray(r) && Number.isInteger(r[0]) && Number.isInteger(r[1]))
        .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    : [];
  const pieces: ComponentChildren[] = [];
  let at = 0;
  for (const [rawStart, rawEnd] of valid) {
    const start = Math.max(at, Math.min(text.length, rawStart));
    const end = Math.max(start, Math.min(text.length, rawEnd));
    if (end <= start) continue;
    if (start > at) pieces.push(plainShown(text.slice(at, start)));
    pieces.push(<Mark>{plainShown(text.slice(start, end))}</Mark>);
    at = end;
  }
  if (at < text.length) pieces.push(plainShown(text.slice(at)));
  return <bdi dir="auto">{pieces}</bdi>;
}

const LISTBOX_ID = "find-listbox";
const DEBOUNCE_MS = 120;

/** The id of an item's row: of the item and not of its place, so that `aria-activedescendant` changes when, and only when, another is chosen. */
const optionId = (item: FindItem): string => `find-opt-${item.key}`;

/** Case- and Turkish-i-aware local folding for instant matching of places and apps (SC9, SC7). */
function foldLocal(text: string): string {
  return text.normalize("NFC").replace(/[İIı]/g, "i").toLowerCase();
}

function isMacNow(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

/** Display name of a search result atom via `nameOf` (UX9: never an id). */
function atomTitle(atom: { id: string; name: string; type: string; path: string[] }): string {
  const parent_id = atom.path.length >= 2 ? atom.path[atom.path.length - 2]! : null;
  return nameOf({ id: atom.id, name: atom.name, type: atom.type, parent_id });
}

/** Ancestor names above `atom`, each MK13-sanitized and isolated in `<bdi dir="auto">` (SC7, UX9, MK13). */
function atomWay(atom: { path: string[]; names: string[] }, userDirs: string | null): ComponentChildren | null {
  const parts: string[] = [];
  for (let i = 0; i < atom.path.length - 1; i++) {
    const id = atom.path[i]!;
    const raw = atom.names[i] ?? "";
    if (me.value?.directory === id) {
      parts.push(MY_ATOMS);
    } else if (i === 1 && userDirs !== null && atom.path[0] === userDirs) {
      parts.push(nameOf({ id, name: raw, type: DIRECTORY, parent_id: atom.path[0]! }, true));
    } else {
      parts.push(raw);
    }
  }
  if (parts.length === 0) return null;
  return parts.map((part, idx) => (
    <>
      {idx > 0 ? " › " : null}
      <bdi dir="auto">{plainShown(part)}</bdi>
    </>
  ));
}

function captureTargets(): AtomActionTarget[] {
  if (place.value !== "atoms" || atomsBin.value || seeking.value) return [];
  const pub = selectionTargets.value;
  if (pub !== null && pub.length >= 2) return [...pub];
  const target = chosenAtom.value ?? way.value.at(-1) ?? null;
  if (target === null) return [];
  const targetPath =
    way.value.at(-1)?.id === target.id
      ? way.value
      : way.value.some(a => a.id === target.id)
        ? way.value.slice(0, way.value.findIndex(a => a.id === target.id) + 1)
        : [...way.value, target];
  return [{ atom: target, path: targetPath }];
}

function captureSnapshot(): CommandSnapshot {
  const wide = atomsWide.value;
  return {
    place: place.value,
    way: way.value,
    targets: captureTargets(),
    chosenId: chosenId.value,
    chosenAtom: chosenAtom.value,
    atomsOpen: atomsOpen.value,
    bin: atomsBin.value,
    seeking: seeking.value,
    wide,
    sideBar: sideBar.value,
    rail: rail.value,
    inFocus: focusShown.value,
    focusedFolder: focusShown.value ? focusedAtomOn(way.value) : null,
    showShortcuts: wide && finePointer.value,
    isMac: isMacNow(),
    directory: me.value?.directory ?? null,
    atomsView: atomsView.value,
    showSystemAtoms: showSystemAtoms.value,
    infoOpen: false,
    activeAgentCount: 0,
  };
}

function shortcutNode(shortcut: CommandShortcut | undefined): ComponentChildren | undefined {
  if (!shortcut) return undefined;
  return (
    <>
      <kbd class="find-shortcut" aria-hidden="true">
        {shortcut.shown}
      </kbd>
      <span class="visually-hidden">{`, ${shortcut.spoken}`}</span>
    </>
  );
}

export function Find() {
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(0);
  // SC7, LV6: freeze the apps list and command context when ⌘K opens so live updates never shift targets under the cursor.
  // If Search opens on Atoms while the folder is still loading (`seeking` or both `way` and `targets` empty), follow the folder until
  // it finishes loading / holds something and freeze permanently once populated.
  const [frozenApps, setFrozenApps] = useState<App[] | null>(() => apps.value);
  const [openedBy] = useState<string | null>(() => me.value?.id ?? null);
  const [snapshot, setSnapshot] = useState<CommandSnapshot>(() => captureSnapshot());
  const waitingForFolder =
    snapshot.place === "atoms" && !snapshot.bin && (snapshot.seeking || (snapshot.way.length === 0 && snapshot.targets.length === 0));
  const liveSeeking = waitingForFolder ? seeking.value : snapshot.seeking;
  const liveWay = waitingForFolder ? way.value : snapshot.way;
  const liveChosen = waitingForFolder ? chosenAtom.value : snapshot.chosenAtom;
  const liveSelection = waitingForFolder ? selectionTargets.value : null;
  useEffect(() => {
    if (!waitingForFolder) return;
    if (me.value?.id !== openedBy) return;
    if (place.value !== "atoms" || atomsBin.value || liveSeeking) return;
    const next = captureSnapshot();
    if (next.seeking) return;
    if (!snapshot.seeking && next.way.length === 0 && next.targets.length === 0) return;
    setSnapshot(next);
  }, [waitingForFolder, liveSeeking, liveWay, liveChosen, liveSelection, openedBy, snapshot.seeking]);
  const [infoOpenNow, setInfoOpenNow] = useState(false);
  const [atomCmds, setAtomCmds] = useState<Command[]>([]);
  const [createCmds, setCreateCmds] = useState<Command[]>([]);
  const [commandsLoaded, setCommandsLoaded] = useState(false);
  const [atomsHeldDone, setAtomsHeldDone] = useState(false);
  const [activeAgentCount, setActiveAgentCount] = useState<number>(0);
  const [canVault, setCanVault] = useState<boolean>(() => levels.value?.vault === true);
  const [foundAtoms, setFoundAtoms] = useState<SearchAtom[]>([]);
  // The words `foundAtoms` answers: until the answer to what is typed now comes, the atoms of the words before are still shown.
  const [foundFor, setFoundFor] = useState("");
  const [foundInside, setFoundInside] = useState<number | null>(null);
  const [foundPartial, setFoundPartial] = useState(false);
  const [announcedPartial, setAnnouncedPartial] = useState("");
  const [insideMore, setInsideMore] = useState(false);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; retryable: boolean } | null>(null);
  // SM5b: separate second request for "Close in meaning" (~500 ms pause, 5 s timeout, silent on off/unavailable/catching_up).
  const [meaningAnswer, setMeaningAnswer] = useState<Pick<QueryAnswerShape, "meaning" | "calibrated" | "passages"> | null>(null);
  const [meaningFor, setMeaningFor] = useState("");
  const [meaningPending, setMeaningPending] = useState(false);
  const [announcedMeaning, setAnnouncedMeaning] = useState("");
  // Session-local (never persisted): once this ⌘K opening sees `meaning: "off"`, skip further `/api/v1/query` calls until reopened.
  const [meaningOff, setMeaningOff] = useState(false);
  const announcedMeaningForRef = useRef("");
  // SC7: the key of the chosen item, never its place: an item that comes later moves places. `null`: none chosen.
  const [chosen, setChosen] = useState<string | null>(null);
  // How it was chosen: with the arrow keys; as the first non-careful item; or as the first of older atoms still shown.
  const how = useRef<"keys" | "first" | "older">("first");

  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const beforeRef = useRef<HTMLElement | null>(null);
  const navigatedRef = useRef(false);

  const dismiss = () => {
    closeFind();
  };

  // Focus the input synchronously on mount; restore focus after unmount clears `inert` on `.shell` (SC6).
  useLayoutEffect(() => {
    beforeRef.current = takeBeforeFind() ?? (document.activeElement as HTMLElement | null);
    inputRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const before = beforeRef.current;
      if (!navigatedRef.current) {
        setTimeout(() => {
          if (navigatedRef.current) return;
          if (before !== null && before.isConnected) before.focus();
          else focusViewTitle();
        });
      }
    };
  }, []);

  // Load atom/create commands and current Info panel state from the frozen snapshot (zero static atoms-store import).
  // Keep `commandsLoaded` true after the initial load so a late-arriving folder snapshot never wipes visible results or selection.
  useEffect(() => {
    const who = me.value?.id ?? null;
    let gone = false;
    void Promise.all([
      atomCommands(snapshot),
      createCommands(snapshot),
      snapshot.place === "atoms" && !snapshot.bin && !snapshot.seeking && snapshot.wide
        ? import("../atoms-actions").then(a => a.isAtomsInfoOpen(snapshot.atomsView, snapshot.atomsOpen))
        : Promise.resolve(false),
    ]).then(
      ([aList, cList, infoState]) => {
        if (gone || me.value === null || me.value.id !== who) return;
        setAtomCmds(aList);
        setCreateCmds(cList);
        setInfoOpenNow(infoState);
        setCommandsLoaded(true);
      },
      () => {
        if (gone || me.value === null || me.value.id !== who) return;
        setCommandsLoaded(true);
      },
    );
    return () => {
      gone = true;
    };
  }, [snapshot]);

  // Ensure apps are loaded if the user opened ⌘K before visiting Home.
  useEffect(() => {
    if (frozenApps !== null) return;
    const who = me.value?.id ?? null;
    let gone = false;
    void api<{ apps: App[] }>("/api/v1/apps").then(listed => {
      if (gone || me.value === null || me.value.id !== who) return;
      if (listed.ok && listed.data) {
        apps.value = listed.data.apps;
        setFrozenApps(listed.data.apps);
      }
    });
    return () => {
      gone = true;
    };
  }, []);

  // AG11, FL4, SM5b: check passively for active agents, admin Vault access, and current meaning-search status.
  useEffect(() => {
    const who = me.value?.id ?? null;
    if (!who) return;
    let gone = false;
    const meaningCtrl = new AbortController();
    void loadMeaningStatus(true, meaningCtrl.signal);
    void api<{ agents: Array<{ stopped: unknown }> }>("/api/v1/me/agents", { passive: true }).then(res => {
      if (gone || me.value === null || me.value.id !== who) return;
      if (res.ok && res.data !== null) {
        setActiveAgentCount(res.data.agents.filter(a => a.stopped === null).length);
      }
    });
    if (levels.value === null) {
      void api("/api/v1/vault?limit=1", { passive: true }).then(res => {
        if (gone || me.value === null || me.value.id !== who) return;
        setCanVault(res.ok);
      });
    } else {
      setCanVault(levels.value.vault);
    }
    return () => {
      gone = true;
      meaningCtrl.abort();
    };
  }, []);

  const trimmed = query.trim();
  const commandOnly = trimmed.startsWith(">");
  const commandQuery = commandOnly ? trimmed.slice(1).trim() : trimmed;
  const focusedFolder = snapshot.focusedFolder;
  const liveFocusedFolder = focusShown.value ? focusedAtomOn(way.value) : null;
  const atomsHeld = trimmed !== "" && !commandOnly && !commandsLoaded && !atomsHeldDone;

  // SC7: hold atom rows up to 500 ms after search answers if commands have not arrived yet, so late
  // commands never push rows down under a finger tapping an atom.
  useEffect(() => {
    if (commandsLoaded || commandOnly || trimmed === "" || foundFor !== trimmed) {
      setAtomsHeldDone(false);
      return;
    }
    if (atomsHeldDone) return;
    const t = setTimeout(() => setAtomsHeldDone(true), 500);
    return () => clearTimeout(t);
  }, [commandsLoaded, commandOnly, trimmed, foundFor, atomsHeldDone]);
  const firstInId = liveFocusedFolder?.id ?? null;
  const [foundFolderName, setFoundFolderName] = useState<string | null>(null);

  // SC7, SR11-SR13: search atoms via POST /api/v1/search after 120 ms rest, skipped entirely in `>` command-only mode.
  useEffect(() => {
    if (trimmed === "" || commandOnly) {
      setFoundAtoms([]);
      setFoundInside(null);
      setFoundPartial(false);
      setAnnouncedPartial("");
      setFoundFolderName(null);
      setInsideMore(false);
      setMore(false);
      setBusy(false);
      setError(null);
      return;
    }
    if (trimmed.length > 100 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      setFoundAtoms([]);
      setFoundInside(null);
      setFoundPartial(false);
      setAnnouncedPartial("");
      setFoundFolderName(null);
      setInsideMore(false);
      setMore(false);
      setBusy(false);
      setError({ text: said("input.invalid"), retryable: false });
      return;
    }
    let gone = false;
    let controller: AbortController | null = null;
    const who = me.value?.id ?? null;
    const searchFirstIn = firstInId;
    const searchFolderName = liveFocusedFolder !== null ? plainShown(nameOf(liveFocusedFolder)) : null;
    setBusy(true);
    setError(null);
    const delay = attempt > 0 ? 0 : DEBOUNCE_MS;
    const timer = setTimeout(() => {
      const activeController = new AbortController();
      controller = activeController;
      const body = searchFirstIn !== null ? { q: trimmed, first_in: searchFirstIn } : { q: trimmed };
      void api<{ atoms: SearchAtom[]; more: boolean; partial?: true; inside?: number; inside_more?: boolean }>("/api/v1/search", {
        method: "POST",
        body,
        signal: activeController.signal,
      }).then(async answer => {
        if (gone || activeController.signal.aborted || answer.aborted || me.value === null || me.value.id !== who) return;
        if (searchFirstIn !== null && answer.status === 404) {
          // SR11: the focused folder is gone or unreadable; ending Focus clears `firstInId` so the effect searches once without it.
          setFoundInside(null);
          setFoundPartial(false);
          setAnnouncedPartial("");
          setFoundFolderName(null);
          setInsideMore(false);
          endFocusGone();
          return;
        }
        setBusy(false);
        setFoundFor(trimmed);
        if (answer.ok && answer.data !== null) {
          const isPartial = answer.data.partial === true;
          setFoundAtoms(answer.data.atoms);
          setFoundPartial(isPartial);
          if (!isPartial) setAnnouncedPartial("");
          setMore(answer.data.more);
          setFoundInside(searchFirstIn !== null ? (answer.data.inside ?? 0) : null);
          setFoundFolderName(searchFirstIn !== null ? searchFolderName : null);
          setInsideMore(searchFirstIn !== null && answer.data.inside_more === true);
          setError(null);
        } else {
          setFoundAtoms([]);
          setFoundInside(null);
          setFoundPartial(false);
          setAnnouncedPartial("");
          setFoundFolderName(null);
          setInsideMore(false);
          setMore(false);
          setError({ text: said((answer.data as { error?: string } | null)?.error), retryable: answer.status === 0 || answer.status === 429 || answer.status >= 500 });
        }
      });
    }, delay);
    return () => {
      gone = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [trimmed, commandOnly, attempt, firstInId]);

  // SC7: announce the partial fallback sentence about 1 second after typing settles, once per partial run.
  useEffect(() => {
    if (!foundPartial || commandOnly || trimmed === "") {
      setAnnouncedPartial("");
      return;
    }
    if (busy || announcedPartial === PARTIAL_NOTE) return;
    const t = setTimeout(() => setAnnouncedPartial(PARTIAL_NOTE), 1000);
    return () => clearTimeout(t);
  }, [trimmed, commandOnly, foundPartial, busy, announcedPartial]);

  const meaningSnap = meaningStatus.value;
  const meaningKnownOff =
    meaningOff ||
    (meaningSnap.status === "loaded" &&
      meaningSnap.data !== null &&
      (!meaningSnap.data.enabled || meaningSnap.data.disclosure === "stopped_needs_consent"));
  const meaningKnownOn =
    !meaningOff &&
    meaningSnap.status === "loaded" &&
    meaningSnap.data !== null &&
    meaningSnap.data.enabled &&
    meaningSnap.data.disclosure !== "stopped_needs_consent";

  // SM5b: fetch "Close in meaning" via POST /api/v1/query after a 500 ms typing pause (never on `>`,
  // empty, invalid, or when meaning is known off).
  useEffect(() => {
    announcedMeaningForRef.current = "";
    setAnnouncedMeaning("");
    if (
      trimmed === "" ||
      commandOnly ||
      trimmed.length > 100 ||
      /[\u0000-\u001f\u007f]/.test(trimmed) ||
      meaningKnownOff
    ) {
      setMeaningAnswer(null);
      setMeaningFor("");
      setMeaningPending(false);
      return;
    }
    let gone = false;
    let timedOut = false;
    let controller: AbortController | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const who = me.value?.id ?? null;
    setMeaningAnswer(null);
    setMeaningFor("");
    setMeaningPending(true);
    const delay = attempt > 0 ? 0 : MEANING_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      const activeController = new AbortController();
      controller = activeController;
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        activeController.abort();
        if (gone || me.value === null || me.value.id !== who) return;
        setMeaningPending(false);
        setMeaningAnswer(null);
        setMeaningFor(trimmed);
      }, MEANING_TIMEOUT_MS);
      void api<QueryAnswerShape>("/api/v1/query", {
        method: "POST",
        body: { query: trimmed, limit: QUERY_LIMIT },
        signal: activeController.signal,
      }).then(answer => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (gone || timedOut || activeController.signal.aborted || answer.aborted || me.value === null || me.value.id !== who) return;
        setMeaningPending(false);
        setMeaningFor(trimmed);
        if (answer.ok && answer.data !== null) {
          if (answer.data.meaning === "off") {
            setMeaningOff(true);
            setMeaningAnswer(null);
          } else if (answer.data.meaning === "unavailable") {
            setMeaningAnswer(null);
          } else {
            setMeaningAnswer({
              meaning: answer.data.meaning,
              calibrated: answer.data.calibrated === true,
              passages: answer.data.passages,
            });
          }
        } else {
          setMeaningAnswer(null);
        }
      });
    }, delay);
    return () => {
      gone = true;
      clearTimeout(timer);
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      controller?.abort();
    };
  }, [trimmed, commandOnly, attempt, meaningKnownOff]);

  const wordIds = useMemo(
    () => (foundFor === trimmed ? new Set(foundAtoms.map(atom => atom.id)) : new Set<string>()),
    [foundAtoms, foundFor, trimmed],
  );
  const meaningHits: QueryPassageHit[] = useMemo(() => {
    if (trimmed === "" || commandOnly || foundFor !== trimmed || meaningFor !== trimmed) return [];
    return pickMeaningHits(meaningAnswer, wordIds);
  }, [trimmed, commandOnly, foundFor, meaningFor, meaningAnswer, wordIds]);

  // SM5b: announce once per query when meaning hits are settled alongside (or after) word hits.
  useEffect(() => {
    if (trimmed === "" || commandOnly || busy || atomsHeld || foundFor !== trimmed || meaningFor !== trimmed) return;
    if (meaningHits.length === 0) {
      setAnnouncedMeaning("");
      return;
    }
    if (announcedMeaningForRef.current === trimmed) return;
    announcedMeaningForRef.current = trimmed;
    setAnnouncedMeaning(meaningAnnouncement(meaningHits.length));
  }, [trimmed, commandOnly, busy, atomsHeld, foundFor, meaningFor, meaningHits.length]);

  const viewCmds = useMemo(() => viewCommands({ ...snapshot, infoOpen: infoOpenNow }), [snapshot, infoOpenNow]);
  const avioosCmds = useMemo(() => avioosCommands({ ...snapshot, activeAgentCount }), [snapshot, activeAgentCount]);
  const allCommands = useMemo(() => [...atomCmds, ...createCmds, ...viewCmds, ...avioosCmds], [atomCmds, createCmds, viewCmds, avioosCmds]);

  const folded = foldLocal(trimmed);
  const myDir = me.value?.directory ?? null;
  const knownApps = frozenApps ?? [];
  const userDirs =
    foundAtoms.some(atom => atom.path.length > 1) || meaningHits.some(hit => hit.path.length > 1)
      ? userDirectoriesId()
      : null;

  const pushCommand = (cmd: Command, group: FindGroup) => {
    items.push({
      key: `cmd:${cmd.id}`,
      group,
      title: cmd.titleNode ?? cmd.title,
      detail: commandOnly ? (cmd.detailNode ?? cmd.detail) : (cmd.outsideDetail ?? cmd.detailNode ?? cmd.detail),
      icon: commandIcon(cmd.icon),
      shortcut: snapshot.showShortcuts ? cmd.shortcut : undefined,
      careful: cmd.careful,
      focusMode: cmd.focusMode,
      open: opener => {
        void cmd.run({ opener });
      },
    });
  };

  // Build flat ordered list across modes:
  // - Empty box: Places, Actions (Stop all agents), Apps
  // - `>` prefix: wait until commandsLoaded before showing any groups or choosing anything
  // - Words typed: Places, Commands, Apps, Atoms (or focused folder + Everywhere else)
  const items: FindItem[] = [];
  if (commandOnly) {
    if (commandsLoaded) {
      for (const cmd of allCommands) {
        if (matchesCommand(cmd, commandQuery, true)) {
          const g: FindGroup =
            cmd.group === "atom" ? "cmd-atom" : cmd.group === "create" ? "cmd-create" : cmd.group === "view" ? "cmd-view" : "cmd-avioos";
          pushCommand(cmd, g);
        }
      }
    }
  } else {
    const { findDetail } = askBadge();
    const placeEntries: Array<{ key: string; title: string; detail?: string; icon: ComponentChildren; open: () => void }> = [
      {
        key: "place:home",
        title: "Home",
        icon: <HomeIcon />,
        open: () => {
          chosenApp.value = null;
          go({ place: "home" });
        },
      },
      { key: "place:waiting", title: "Waiting", detail: findDetail, icon: <WaitingIcon />, open: () => go({ place: "waiting", id: null }) },
      ...(myDir !== null ? [{ key: "place:mine", title: MY_ATOMS, icon: <FolderIcon plain />, open: () => go({ place: "atoms", id: myDir }) }] : []),
      { key: "place:atoms", title: "Atoms", icon: <AtomsIcon />, open: () => go({ place: "atoms", id: null }) },
      { key: "place:bin", title: "Bin", icon: <BinIcon large />, open: () => go({ place: "atoms", id: null, bin: true }) },
      { key: "place:sites", title: "Sites", icon: <SitesIcon />, open: () => go({ place: "sites", id: null }) },
      { key: "place:activity", title: "Activity", icon: <ActivityIcon />, open: () => go({ place: "activity", tab: "runs", id: null }) },
      ...(canVault ? [{ key: "place:vault", title: "Vault", detail: "Secrets for flows", icon: <VaultIcon plain />, open: () => go({ place: "vault", name: null }) }] : []),
      { key: "place:settings", title: "Settings", icon: <SettingsIcon />, open: () => go({ place: "settings", entry: null }) },
    ];
    for (const p of placeEntries) {
      if (folded === "" || foldLocal(p.title).includes(folded)) {
        items.push({ key: p.key, group: "places", title: p.title, detail: p.detail, icon: p.icon, focusMode: "own", open: () => p.open() });
      }
    }
    if (trimmed === "") {
      if (activeAgentCount > 0) {
        items.push({
          key: "action:stop-all-agents",
          group: "actions",
          title: STOP_ALL_TITLE,
          detail: stopAllDetail(activeAgentCount),
          icon: <AgentIcon />,
          careful: true,
          focusMode: "sheet",
          open: opener => {
            sheetOpener.current = opener;
            stopAllOpen.value = true;
          },
        });
      }
    } else if (commandsLoaded) {
      for (const cmd of allCommands) {
        if (matchesCommand(cmd, trimmed, false)) {
          pushCommand(cmd, "commands");
        }
      }
    }
    for (const app of knownApps) {
      if (folded === "" || foldLocal(app.name).includes(folded)) {
        items.push({
          key: `app:${app.id}`,
          group: "apps",
          title: asWords(app.name),
          detail: app.scope,
          icon: app.icon ? <img class="find-app-icon" src={app.icon} alt="" /> : <AppIcon />,
          focusMode: "own",
          open: () => {
            focusApp(app.entry ?? app.id);
            go({ place: "settings", entry: "apps" }, {}, false);
          },
        });
      }
    }
    if (trimmed !== "" && !atomsHeld) {
      const pushAtom = (atom: SearchAtom, group: "atoms" | "inside" | "everywhere") => {
        const wayText = atomWay(atom, userDirs);
        const kindWord = kindLabelOf({ id: atom.id, name: atom.name, type: atom.type });
        const shownTitle = atomTitle(atom);
        const markTitle = (atom.found === "name" || atom.found === "near") && shownTitle === atom.name;
        const markPartialTitle = foundPartial && atom.found === "text" && Array.isArray(atom.name_matched) && atom.name_matched.length > 0 && shownTitle === atom.name;
        const reason = foundPartial
          ? atom.found === "name"
            ? "some words in the name"
            : "some words in the text"
          : (FOUND_WORDS[atom.found] ?? FOUND_WORDS.name);
        const hasHeading = atom.found === "text" && typeof atom.heading === "string" && atom.heading.trim() !== "";
        const hasPassage = atom.found === "text" && typeof atom.passage === "string" && atom.passage.length > 0;
        items.push({
          key: `atom:${atom.id}`,
          group,
          title: markTitle ? (
            <Marked text={shownTitle} ranges={atom.matched} />
          ) : markPartialTitle ? (
            <Marked text={shownTitle} ranges={atom.name_matched!} />
          ) : (
            <bdi dir="auto">{plainShown(shownTitle)}</bdi>
          ),
          detail: wayText ? (
            <>
              {kindWord}
              {" · "}
              {wayText}
            </>
          ) : (
            kindWord
          ),
          below: (
            <>
              <span class="visually-hidden">{` ${reason} `}</span>
              {hasHeading ? (
                <span class="find-heading">
                  <span class="visually-hidden">in section </span>
                  <Marked text={atom.heading!} ranges={atom.heading_matched ?? []} />
                  {hasPassage ? <span class="visually-hidden">. </span> : null}
                </span>
              ) : null}
              {hasPassage ? (
                <span class="find-passage">
                  <Marked text={atom.passage!} ranges={atom.matched} />
                </span>
              ) : null}
            </>
          ),
          icon: <AtomKindIcon kind={iconKindOf({ id: atom.id, name: atom.name, type: atom.type })} />,
          focusMode: "own",
          open: () => go({ place: "atoms", id: atom.id }),
        });
      };
      if (foundInside !== null) {
        const split = Math.max(0, Math.min(foundAtoms.length, foundInside));
        for (const atom of foundAtoms.slice(0, split)) pushAtom(atom, "inside");
        for (const atom of foundAtoms.slice(split)) pushAtom(atom, "everywhere");
      } else {
        for (const atom of foundAtoms) pushAtom(atom, "atoms");
      }
      for (const hit of meaningHits) {
        const wayText = atomWay(hit, userDirs);
        const kindWord = kindLabelOf({ id: hit.id, name: hit.name, type: hit.type });
        const shownTitle = atomTitle(hit);
        const line = singleLinePassage(hit.text);
        items.push({
          key: `atom:${hit.id}`,
          group: "meaning",
          title: <bdi dir="auto">{plainShown(shownTitle)}</bdi>,
          detail: wayText ? (
            <>
              {kindWord}
              {" · "}
              {wayText}
            </>
          ) : (
            kindWord
          ),
          below: line !== "" ? <span class="find-meaning-passage"><bdi dir="auto">{plainShown(line)}</bdi></span> : undefined,
          icon: <AtomKindIcon kind={iconKindOf({ id: hit.id, name: hit.name, type: hit.type })} />,
          focusMode: "own",
          open: () => go({ place: "atoms", id: hit.id }),
        });
      }
    }
  }

  // SC7: what is shown as chosen stays chosen while the list changes around it; careful items are
  // never auto-chosen outside or inside `>`. If only careful items match, nothing is chosen and Enter does nothing.
  const isAtomGroup = (g: FindItem["group"]) => g === "atoms" || g === "inside" || g === "everywhere";
  const placeOf = (key: string | null) => (key === null ? -1 : items.findIndex(item => item.key === key));
  const safeActive = items.length > 0 ? placeOf(chosen) : -1;
  useLayoutEffect(() => {
    const answered = how.current === "older" && foundFor === trimmed;
    if (chosen !== null && !answered && items.some(item => item.key === chosen)) return;
    const pickable = (item: FindItem) => !item.careful;
    const first =
      (answered ? items.find(item => isAtomGroup(item.group) && pickable(item)) : undefined) ??
      items.find(pickable);
    how.current = first !== undefined && isAtomGroup(first.group) && foundFor !== trimmed ? "older" : "first";
    const nextKey = first?.key ?? null;
    if (nextKey !== chosen) setChosen(nextKey);
  });
  const activeId = safeActive >= 0 ? optionId(items[safeActive]!) : undefined;

  // Keep the chosen option in view when another is chosen or arrow-chosen items shift.
  // Appending "Close in meaning" rows below leaves both `activeId` and `safeActive` unchanged, so nothing scrolls.
  const shown = useRef<string | undefined>(undefined);
  const shownIndex = useRef<number>(-1);
  useEffect(() => {
    const another = shown.current !== activeId;
    const moved = shownIndex.current !== safeActive;
    shown.current = activeId;
    shownIndex.current = safeActive;
    if (activeId === undefined || (!another && !(moved && how.current === "keys"))) return;
    document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, safeActive]);

  /** SC7: other words choose the first non-careful item again. */
  const chooseFirst = () => {
    how.current = "first";
    setChosen(null);
  };

  const choose = (item: FindItem) => {
    const opener = beforeRef.current;
    const mode = item.focusMode ?? "own";
    if (mode === "sheet") {
      navigatedRef.current = true;
      sheetOpener.current = opener;
    } else if (mode === "restore") {
      navigatedRef.current = false;
    } else {
      navigatedRef.current = true;
    }
    closeFind();
    item.open(opener);
  };

  const onInputKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      if (items.length === 0) return;
      event.preventDefault();
      how.current = "keys";
      setChosen(key => {
        const cur = placeOf(key);
        return items[cur < 0 ? 0 : (cur + 1) % items.length]!.key;
      });
    } else if (event.key === "ArrowUp") {
      if (items.length === 0) return;
      event.preventDefault();
      how.current = "keys";
      setChosen(key => {
        const cur = placeOf(key);
        return items[cur < 0 ? items.length - 1 : (cur - 1 + items.length) % items.length]!.key;
      });
    } else if (event.key === "Enter") {
      if (safeActive >= 0 && items[safeActive]) {
        event.preventDefault();
        choose(items[safeActive]!);
      }
    }
  };

  const atomGroupLabel = atomCmds[0]?.groupTitleNode ?? atomCmds[0]?.groupTitle ?? "This atom";
  const insideName = foundFolderName ?? (focusedFolder !== null ? plainShown(nameOf(focusedFolder)) : null);
  const groupDefs: ReadonlyArray<readonly [FindGroup, ComponentChildren]> = commandOnly
    ? [
        ["cmd-atom", atomGroupLabel],
        ["cmd-create", GROUP_LABELS.create],
        ["cmd-view", GROUP_LABELS.view],
        ["cmd-avioos", GROUP_LABELS.avioos],
      ]
    : foundInside !== null
      ? [
          ["places", "Places"],
          ["commands", "Commands"],
          ["actions", "Actions"],
          ["apps", "Apps"],
          ["inside", insideName !== null ? <>“<bdi dir="auto">{insideName}</bdi>”</> : "This folder"],
          ["everywhere", "Everywhere else"],
          ["meaning", MEANING_HEADING],
        ]
      : [
          ["places", "Places"],
          ["commands", "Commands"],
          ["actions", "Actions"],
          ["apps", "Apps"],
          ["atoms", "In Atoms"],
          ["meaning", MEANING_HEADING],
        ];

  const groups: Array<{ id: FindGroup; label: ComponentChildren; entries: Array<{ item: FindItem; index: number }> }> = [];
  for (const [id, label] of groupDefs) {
    const entries = items.map((item, index) => ({ item, index })).filter(({ item }) => item.group === id);
    if (entries.length > 0) groups.push({ id, label, entries });
  }

  const firstAtomGroupId = groups.find(g => isAtomGroup(g.id))?.id ?? null;

  return (
    <div class="find-scrim" onClick={event => event.target === event.currentTarget && dismiss()}>
      <div class="find-box" role="dialog" aria-modal="true" aria-label="Search" ref={boxRef}>
        <div class="find-bar">
          <div class="find-field">
            <SearchIcon />
            <input
              ref={inputRef}
              class="find-input"
              type="search"
              role="combobox"
              list={undefined}
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls={LISTBOX_ID}
              aria-activedescendant={activeId}
              aria-label="Search places, commands, apps and atoms"
              placeholder="Search avioos…"
              maxLength={100}
              autocomplete="off"
              autocorrect="off"
              autocapitalize="off"
              spellcheck={false}
              value={query}
              onInput={event => {
                const typed = (event.target as HTMLInputElement).value;
                setAttempt(0);
                if (typed.trim() !== trimmed) chooseFirst();
                setQuery(typed);
              }}
              onKeyDown={onInputKeyDown}
            />
            {query !== "" ? (
              <IconButton
                label="Clear search"
                onClick={() => {
                  setAttempt(0);
                  chooseFirst();
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                <CloseIcon />
              </IconButton>
            ) : null}
          </div>
          <Button kind="quiet" onClick={dismiss}>
            Cancel
          </Button>
        </div>
        {!busy && trimmed === "" && !snapshot.showShortcuts ? (
          <div class="find-hint find-hint-touch">
            <Button
              kind="quiet"
              onClick={() => {
                chooseFirst();
                setQuery(">");
                inputRef.current?.focus();
              }}
            >
              Commands
            </Button>
          </div>
        ) : null}
        {error ? (
          <Banner tone="failure" action={error.retryable ? { label: "Try again", onClick: () => setAttempt(n => n + 1) } : undefined}>
            {error.text}
          </Banner>
        ) : null}
        <p class="visually-hidden" role="status">{announcedPartial}</p>
        <p class="visually-hidden" role="status">{announcedMeaning}</p>
        <div class="find-body">
          <div id={LISTBOX_ID} role="listbox" aria-label="Search results" class="find-results">
            {groups.map(group => (
              <Section key={group.id} id={`find-group-${group.id}`} title={group.label} options>
                {foundPartial && group.id === firstAtomGroupId ? (
                  <p class="section-note" aria-hidden="true">{PARTIAL_NOTE}</p>
                ) : null}
                <ul class="list" role="presentation">
                  {group.entries.map(({ item, index }) => (
                    <Row
                      key={item.key}
                      id={optionId(item)}
                      option
                      title={item.title}
                      detail={item.detail}
                      below={item.below}
                      icon={item.icon}
                      end={shortcutNode(item.shortcut)}
                      state={index === safeActive ? "focus" : undefined}
                      onClick={() => choose(item)}
                    />
                  ))}
                </ul>
              </Section>
            ))}
          </div>
          {busy || (trimmed !== "" && !commandsLoaded) ? (
            <Waiting label={commandOnly ? "Loading" : "Searching"} />
          ) : null}
          {!busy && commandsLoaded && !error && trimmed !== "" && items.length === 0 && !insideMore ? (
            <Empty>
              {!commandOnly && meaningKnownOn && meaningPending
                ? MEANING_WAITING_TEXT
                : <>Nothing matches “<bdi dir="auto">{plainShown(commandOnly ? commandQuery : trimmed)}</bdi>”.</>}
            </Empty>
          ) : null}
        </div>
        {!busy && trimmed === "" && snapshot.showShortcuts ? (
          <p class="find-hint">Type &gt; for commands</p>
        ) : null}
        {!busy && snapshot.showShortcuts && items.length > 0 && safeActive < 0 ? (
          <p class="find-hint" role="status">Press ↓ to choose, then Enter.</p>
        ) : null}
        {!busy && !commandOnly && !atomsHeld && (more || insideMore) ? (
          <p class="find-hint" role="status">
            {foundPartial || (foundAtoms.length === 0 && !insideMore)
              ? "There may be more. Try other words."
              : insideMore
                ? "There may be more. Type more of the name."
                : "More matches exist — type a longer name to narrow it down."}
          </p>
        ) : null}
      </div>
    </div>
  );
}
