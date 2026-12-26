// MK7, MK8, MK11: lightweight stacking foot (Undo toast + multi-select action bar) kept separate
// from modal sheets (`atoms-menu.tsx`) so Atoms view chunks stay well under SH4's 96 KiB budget.

import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import {
  actionDialog,
  clearSelection,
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
import { binToast, selectionTargets } from "../changing";
import { atomsWide } from "../ui/layout";
import { SelectionBar as BaseSelectionBar } from "../ui/selection-bar";
import { Foot, UndoToast } from "../ui/undo-toast";

/**
 * Publishes the current view's active multi-selection targets to Atoms' shared lazy `AtomsFoot`
 * synchronously before paint and clears them on unmount.
 */
export function useSelectionTargets(targets: readonly AtomActionTarget[] | null): void {
  const key = targets !== null && targets.length > 0 ? targets.map(t => t.atom.id).join(",") : "";
  const active = targets !== null;
  useLayoutEffect(() => {
    selectionTargets.value = active ? (targets ?? []) : null;
  }, [active, key]);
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
  const targets = selectionTargets.value ?? [];
  const showBar = phoneMode || selSize >= 2;
  const [groups, setGroups] = useState<ResolvedActionGroup[]>([]);

  const key = targets.map(t => t.atom.id).join(",");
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
  }, [key, showBar]);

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
          phone={!wide}
          stacked={showBar}
          onAction={() => void executeUndoBin()}
          onPause={pauseBinToast}
        />
      ) : null}
      {showBar ? (
        <BaseSelectionBar
          count={targets.length}
          actions={actions}
          phone={!wide}
          onCancel={wide ? clearSelection : undefined}
        />
      ) : null}
    </Foot>
  );
}
