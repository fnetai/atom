// Focus mode controller and desk head for Atoms: enters/leaves Focus with View Transitions,
// fetches neighbour folders lazily on press, handles ⌥F, and announces transitions once.

import { batch } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { _nav, addressOf, currentPos, canBackLeaveFocus, go, here } from "../address";
import { announce, asShown, onSignOutClean, plainShown } from "../announce";
import { api } from "../api";
import { clearSelection, isMacPlatform, selectedIds, type AtomActionTarget } from "../atoms-actions";
import {
  childrenUrlOf,
  ensureFolderLoaded,
  expandWayFolders,
  focusChosenSeq,
  getFolderEntry,
  pendingFocusChosen,
  pendingFocusTarget,
  sortAtoms,
} from "../atoms-store";
import { focusHead, focusedAtomOn, focusShown, setFocus } from "../focus";
import { isFocusActionCurrent, type FocusActionGuard } from "../focus-load";
import { canFocusFolder, isProtectedFolder, readable, resolveShortcutFocusTarget } from "../kinds";
import { nameOf } from "../names";
import { scrolled } from "../panes";
import { atomsOrder } from "../prefs";
import { atomsBin, atomsOpen, chosenAtom, chosenId, currentVisit, me, way, type AtomSeen } from "../state";
import { ensureCss } from "../ui/css";
import focusCss from "../ui/focus.css" with { type: "file" };
import { FocusHead, type FocusNeighbour } from "../ui/focus";

interface FocusEntryMark {
  pos: number;
  id: string;
  chosen: string | null;
  open: boolean;
}

let focusEntry: FocusEntryMark | null = null;

// Ended by sign-out (`onSignOutClean`); neighbour atoms live in `AtomsFocusHead`'s ref only.
onSignOutClean(() => {
  focusEntry = null;
});

/** Loads Focus stylesheet and registers `AtomsFocusHead` for the shell desk wrapper. */
export async function prepareFocus(): Promise<void> {
  await ensureCss(focusCss);
  if (focusHead.value !== AtomsFocusHead) focusHead.value = AtomsFocusHead;
}

/** Returns whether Focus may be entered for `target` in the current state. */
export function canEnterFocus(target: AtomActionTarget | null): boolean {
  return target !== null && !atomsBin.value && me.value !== null && canFocusFolder(target.atom, target.path.at(-2));
}

function buildTargetWay(target: AtomActionTarget): AtomSeen[] {
  const own = me.value?.directory ?? null;
  const folder = target.atom;
  if (own !== null && folder.id === own) return [folder];
  if (target.path.length > 0 && target.path.at(-1)?.id === folder.id) return [...target.path];
  const cur = way.value;
  const hit = cur.findIndex(a => a.id === folder.id);
  return hit >= 0 ? cur.slice(0, hit + 1) : [...cur, folder];
}

/** Enters Focus on `target` in one step (way known before `go`, zero waiting flash). */
export async function enterFocus(target: AtomActionTarget, guard?: FocusActionGuard): Promise<void> {
  const check: FocusActionGuard = guard ?? { visit: currentVisit(), who: me.value?.id ?? null };
  const who = check.who;
  if (!who || !isFocusActionCurrent(check) || atomsBin.value || !canFocusFolder(target.atom, target.path.at(-2))) return;

  await prepareFocus();
  if (!isFocusActionCurrent(check) || atomsBin.value) return;

  clearSelection();
  const alreadyHere = way.value.at(-1)?.id === target.atom.id;
  const chosen = alreadyHere ? chosenId.value : null;
  const open = alreadyHere ? atomsOpen.value : false;
  const nextWay = buildTargetWay(target);
  const targetView = { place: "atoms" as const, id: target.atom.id };
  const targetPath = addressOf(targetView);

  go(
    targetView,
    { chosen, open, focus: [target.atom.id, who] },
    chosen === null,
    "focus",
    scrolled(),
    () => {
      batch(() => {
        expandWayFolders(nextWay);
        way.value = nextWay;
        if (!alreadyHere) {
          chosenId.value = null;
          chosenAtom.value = null;
          atomsOpen.value = false;
        }
        setFocus([target.atom.id, who]);
        pendingFocusChosen.value = chosen !== null;
        pendingFocusTarget.value =
          chosen !== null ? { expectedPath: targetPath, wayId: target.atom.id, focusId: target.atom.id } : null;
        if (chosen !== null) focusChosenSeq.value++;
      });
      void ensureFolderLoaded(target.atom.id);
    },
  );
  focusEntry = { pos: currentPos(), id: target.atom.id, chosen, open };
  announce(`Focus on ${asShown(nameOf(target.atom))}`);
}

/** Leaves Focus: steps back when unchanged since entry, otherwise pushes a non-Focus step at the same place. */
export function leaveFocus(): void {
  if (!focusShown.value) return;
  const entry = focusEntry;
  focusEntry = null;
  const unchanged =
    entry !== null &&
    canBackLeaveFocus(entry.pos) &&
    way.value.at(-1)?.id === entry.id &&
    chosenId.value === entry.chosen &&
    atomsOpen.value === entry.open;

  announce("Left Focus");
  if (unchanged) {
    _nav.suppressNextPopFocusAnnounce();
    history.back();
    return;
  }
  const chosen = chosenId.value;
  const targetView = here();
  const targetPath = addressOf(targetView);
  go(targetView, { chosen, open: atomsOpen.value, focus: null }, chosen === null, "focus", scrolled(), () => {
    batch(() => {
      setFocus(null);
      pendingFocusChosen.value = chosen !== null;
      pendingFocusTarget.value =
        chosen !== null ? { expectedPath: targetPath, wayId: way.value.at(-1)?.id ?? null, focusId: null } : null;
      if (chosen !== null) focusChosenSeq.value++;
    });
  });
}

/** Resolves the folder targeted by ⌥F when Focus is off (chosen folder, else standing folder). */
export function shortcutFocusTarget(): AtomActionTarget | null {
  if (atomsBin.value || selectedIds.value.size >= 2) return null;
  return resolveShortcutFocusTarget(way.value, chosenId.value, chosenAtom.value);
}

/** Toggles Focus from the Apple-only ⌥F keyboard shortcut. */
export function toggleFocusFromShortcut(guard?: FocusActionGuard): void | Promise<void> {
  const check: FocusActionGuard = guard ?? { visit: currentVisit(), who: me.value?.id ?? null };
  if (!isFocusActionCurrent(check)) return;
  if (focusShown.value) {
    leaveFocus();
    return;
  }
  const target = shortcutFocusTarget();
  if (target !== null) return enterFocus(target, check);
}

/** Loads the parent folder's children (matching List's order and cache), folders only, with `focused` ticked. */
export async function fetchFocusNeighbours(
  parent: AtomSeen,
  focused: AtomSeen,
  outMap?: Map<string, AtomSeen>,
  shouldKeep?: () => boolean,
): Promise<readonly FocusNeighbour[]> {
  const order = atomsOrder.value;
  let source: readonly AtomSeen[];
  let tooManyForSort = false;
  if (order.by !== "name" || order.dir !== "asc") {
    await ensureFolderLoaded(parent.id, true);
    const entry = getFolderEntry(parent.id);
    if (entry === undefined || entry.failed !== null) {
      throw new Error("Could not load folders");
    }
    source = entry.atoms;
    tooManyForSort = entry.tooManyForSort;
  } else {
    const res = await api<{ atoms: AtomSeen[] }>(childrenUrlOf(parent.id));
    if (!res.ok || res.data === null || !Array.isArray(res.data.atoms)) {
      throw new Error("Could not load folders");
    }
    source = res.data.atoms;
  }
  const list = source.filter(a => canFocusFolder(a, parent));
  if (!list.some(a => a.id === focused.id)) list.push(focused);
  const sorted = sortAtoms(list, order, tooManyForSort, parent);
  if (outMap !== undefined && (shouldKeep === undefined || shouldKeep())) {
    outMap.clear();
    for (const a of sorted) outMap.set(a.id, a);
  }
  return sorted.map(a => ({
    id: a.id,
    name: plainShown(nameOf(a)),
    current: a.id === focused.id,
  }));
}

/** Calm desk header rendered above `.focus-sheet` whenever Focus is active on Atoms. */
export function AtomsFocusHead() {
  const neighbourAtomsRef = useRef<Map<string, AtomSeen>>(new Map());
  const activeLoadKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeLoadKeyRef.current = null;
      neighbourAtomsRef.current.clear();
    };
  }, []);
  const path = way.value;
  const focused = focusedAtomOn(path);
  if (focused === null) return null;

  const focusIdx = path.findIndex(a => a.id === focused.id);
  const parent = focusIdx > 0 ? path[focusIdx - 1]! : null;
  const grandParent = focusIdx > 1 ? path[focusIdx - 2] : undefined;
  const parentListable = parent !== null && readable(parent) && !isProtectedFolder(parent, grandParent);
  const parentPath = focusIdx > 0 ? path.slice(0, focusIdx) : [];
  const displayName = plainShown(nameOf(focused));
  const menuKey = `${focused.id}:${parent?.id ?? ""}`;

  return (
    <FocusHead
      name={displayName}
      menuKey={menuKey}
      neighbours={
        parentListable
          ? () => {
              const who = me.value?.id ?? null;
              activeLoadKeyRef.current = menuKey;
              return fetchFocusNeighbours(
                parent,
                focused,
                neighbourAtomsRef.current,
                () => mountedRef.current && me.value?.id === who && activeLoadKeyRef.current === menuKey,
              );
            }
          : undefined
      }
      failedLabel="Couldn’t load the folders beside this one."
      loadedLabel={n => (n === 1 ? "1 folder" : `${n} folders`)}
      retryLabel="Try again"
      onMenuClose={() => {
        activeLoadKeyRef.current = null;
        neighbourAtomsRef.current.clear();
      }}
      showAll={
        parentListable
          ? {
              label: `Show in ${plainShown(nameOf(parent))}`,
              onSelect: () => {
                focusEntry = null;
                announce("Left Focus");
                const targetView = { place: "atoms" as const, id: parent.id };
                const targetPath = addressOf(targetView);
                go(targetView, { chosen: focused.id, open: false, focus: null }, false, "focus", scrolled(), () => {
                  batch(() => {
                    way.value = parentPath;
                    chosenId.value = focused.id;
                    chosenAtom.value = focused;
                    atomsOpen.value = false;
                    setFocus(null);
                    pendingFocusChosen.value = true;
                    pendingFocusTarget.value = { expectedPath: targetPath, wayId: parent.id, focusId: null };
                    focusChosenSeq.value++;
                  });
                });
              },
            }
          : undefined
      }
      onChoose={id => {
        const who = me.value?.id;
        if (!who) return;
        const chosen = neighbourAtomsRef.current.get(id);
        const nextWay = chosen !== undefined ? [...parentPath, chosen] : null;
        focusEntry = null;
        const chosenName = chosen !== undefined ? nameOf(chosen) : displayName;
        go(
          { place: "atoms", id },
          { chosen: null, open: false, focus: [id, who] },
          true,
          "focus",
          scrolled(),
          () => {
            batch(() => {
              setFocus([id, who]);
              pendingFocusChosen.value = false;
              pendingFocusTarget.value = null;
              if (nextWay !== null) {
                expandWayFolders(nextWay);
                way.value = nextWay;
                chosenId.value = null;
                chosenAtom.value = null;
                atomsOpen.value = false;
              }
            });
            if (nextWay !== null) void ensureFolderLoaded(id);
          },
        );
        announce(`Focus on ${asShown(chosenName)}`);
      }}
      onLeave={leaveFocus}
      leaveShortcut={isMacPlatform() ? { shown: "⌥F", aria: "Alt+F" } : undefined}
    />
  );
}
