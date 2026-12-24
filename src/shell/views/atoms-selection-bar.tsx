// MK8, MK11: lightweight multi-select action bar kept separate from modal sheets (`atoms-menu.tsx`)
// so Atoms view chunks stay well under the SH4 96 KiB incremental JS budget.

import { useEffect, useState } from "preact/hooks";
import {
  actionDialog,
  clearSelection,
  executeDuplicate,
  executeMoveToBin,
  phoneSelectMode,
  resolveActionsForTargets,
  selectedIds,
  type AtomActionTarget,
  type ResolvedActionGroup,
} from "../atoms-actions";
import { atomsWide } from "../ui/layout";

/**
 * Multi-select action bar shown when 2+ items are selected (desktop/tablet) or in Phone Select mode.
 * Resolves only the actions permitted for EVERY selected item.
 */
export function SelectionBar({ targets }: { targets: readonly AtomActionTarget[] }) {
  const wide = atomsWide.value;
  const selSize = selectedIds.value.size;
  const phoneMode = !wide && phoneSelectMode.value;
  const [groups, setGroups] = useState<ResolvedActionGroup[]>([]);

  const key = targets.map(t => t.atom.id).join(",");
  useEffect(() => {
    if ((targets.length < 2 && !phoneMode) || targets.length === 0) {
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
  }, [key, phoneMode]);

  if (!phoneMode && selSize < 2) return null;

  const actions = groups.flatMap(g => g.items).filter(a => a.id === "duplicate" || a.id === "move" || a.id === "bin");

  return (
    <div class={wide ? "atoms-selection-bar" : "atoms-selection-bar phone"} role="region" aria-label="Selection">
      <span class="atoms-selection-count">{`${targets.length} selected`}</span>
      <div class="atoms-selection-actions">
        {targets.length > 0
          ? actions.map(a => (
              <button
                key={a.id}
                type="button"
                class={a.danger ? "atoms-sel-btn danger" : "atoms-sel-btn"}
                onClick={() => {
                  if (a.id === "duplicate") void executeDuplicate(targets);
                  else if (a.id === "move") {
                    actionDialog.value =
                      targets.length === 1 ? { kind: "move", target: targets[0]! } : { kind: "batch-move", targets };
                  } else if (a.id === "bin") void executeMoveToBin(targets);
                }}
              >
                {a.label}
              </button>
            ))
          : null}
        {wide ? (
          <button type="button" class="atoms-sel-btn" onClick={clearSelection}>
            Cancel
          </button>
        ) : null}
      </div>
    </div>
  );
}
