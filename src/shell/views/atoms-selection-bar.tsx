// MK7, MK8, MK11: lightweight stacking foot (Undo toast + multi-select action bar) kept separate
// from modal sheets (`atoms-menu.tsx`) so Atoms view chunks stay well under SH4's 96 KiB budget.

import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import {
  actionDialog,
  endSelection,
  executeDuplicate,
  executeMoveToBin,
  executeUndoBin,
  pauseBinToast,
  phoneSelectMode,
  resolveActionsForTargets,
  selectedIds,
  type AtomActionTarget,
  type ResolvedActionGroup,
} from "../atoms-actions";
import { columnsInfoOpen, infoChoice, infoOpen } from "../atoms-store";
import { binToast, selectionTargets } from "../changing";
import { atomsView } from "../prefs";
import { atomsOpen, sheetOpener } from "../state";
import { listPanelDefault } from "../ui/atoms-layout";
import { atomsWide } from "../ui/layout";
import { SelectionBar as BaseSelectionBar } from "../ui/selection-bar";
import { Foot, UndoToast } from "../ui/undo-toast";

function sameTargets(a: readonly AtomActionTarget[] | null, b: readonly AtomActionTarget[] | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.atom !== y.atom || x.path.length !== y.path.length) return false;
    for (let j = 0; j < x.path.length; j++) {
      if (x.path[j] !== y.path[j]) return false;
    }
  }
  return true;
}

/**
 * Publishes the current view's active multi-selection targets to Atoms' shared lazy `AtomsFoot`
 * synchronously before paint (updating whenever an atom or path object changes) and clears them
 * on unmount.
 */
export function useSelectionTargets(targets: readonly AtomActionTarget[] | null): void {
  useLayoutEffect(() => {
    if (!sameTargets(selectionTargets.value, targets)) {
      selectionTargets.value = targets;
    }
  });
  useLayoutEffect(() => {
    return () => {
      selectionTargets.value = null;
    };
  }, []);
}

/**
 * Single fixed foot rendered once inside `<Atoms />` that stacks `UndoToast` and `SelectionBar`
 * in one flex column without overlap at any text size.
 */
export function AtomsFoot() {
  const toast = binToast.value;
  const wide = atomsWide.value;
  const selSize = selectedIds.value.size;
  const phoneMode = !wide && phoneSelectMode.value;
  const published = selectionTargets.value;
  const targets = published ?? [];
  const panelShowing =
    wide &&
    (atomsView.value === "columns" && !atomsOpen.value
      ? columnsInfoOpen.value
      : atomsView.value === "list" && !atomsOpen.value
        ? (infoChoice.value ?? listPanelDefault.value)
        : infoOpen.value);
  const showBar = published !== null && (phoneMode || (selSize >= 2 && !panelShowing));
  const [groups, setGroups] = useState<ResolvedActionGroup[]>([]);

  useEffect(() => {
    if (!showBar || targets.length === 0) {
      setGroups([]);
      return;
    }
    let gone = false;
    void resolveActionsForTargets(targets, { showShortcuts: false }).then(g => {
      if (!gone) setGroups(g);
    });
    return () => {
      gone = true;
    };
  }, [published, showBar]);

  if (toast === null && !showBar) return null;

  const actions =
    targets.length > 0
      ? groups
          .flatMap(g => g.items)
          .filter(a => a.id === "duplicate" || a.id === "move" || a.id === "bin")
          .map(a => ({
            id: a.id,
            label: a.label,
            danger: a.danger,
            onSelect: () => {
              if (a.id === "duplicate") void executeDuplicate(targets);
              else if (a.id === "move") {
                sheetOpener.current = null;
                actionDialog.value =
                  targets.length === 1 ? { kind: "move", target: targets[0]! } : { kind: "batch-move", targets };
              } else if (a.id === "bin") void executeMoveToBin(targets);
            },
          }))
      : [];

  return (
    <Foot phone={!wide} hasBar={showBar}>
      {toast !== null ? (
        <UndoToast
          text={toast.text}
          spoken={toast.spoken}
          phone={!wide}
          onAction={() => void executeUndoBin()}
          onPause={pauseBinToast}
        />
      ) : null}
      {showBar ? (
        <BaseSelectionBar
          count={targets.length}
          actions={actions}
          phone={!wide}
          onCancel={wide ? endSelection : undefined}
        />
      ) : null}
    </Foot>
  );
}
