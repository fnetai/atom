// SC7: View commands (Atoms views, side bar, system atoms, and Info panel), reusing the buttons' functions.

import { setShowSystemAtoms, type AtomsViewMode } from "../prefs";
import { chooseRail } from "../ui/layout";
import type { Command, CommandSnapshot } from "./command";
import type { CommandIconId } from "./icons";

const VIEW_CHOICES: ReadonlyArray<{ id: AtomsViewMode; title: string; icon: CommandIconId }> = [
  { id: "columns", title: "Show as Columns", icon: "columns" },
  { id: "list", title: "Show as List", icon: "list" },
  { id: "tiles", title: "Show as Tiles", icon: "tiles" },
  { id: "explorer", title: "Show as Explorer", icon: "explorer" },
];

export function viewCommands(snapshot: CommandSnapshot): Command[] {
  const out: Command[] = [];
  const inAtoms = snapshot.place === "atoms" && !snapshot.bin && !snapshot.seeking;

  if (snapshot.inFocus && snapshot.targets.length > 1) {
    out.push({
      id: "view:leave-focus",
      title: "Leave Focus",
      icon: "focus",
      shortcut: snapshot.showShortcuts && snapshot.isMac ? { shown: "⌥F", spoken: "Option F" } : undefined,
      group: "view",
      focusMode: "own",
      run: async () => {
        const m = await import("../atoms-actions");
        m.leaveFocusNow();
      },
    });
  }

  if (inAtoms && snapshot.wide) {
    for (const mode of VIEW_CHOICES) {
      if (mode.id === snapshot.atomsView) continue;
      out.push({
        id: `view:mode:${mode.id}`,
        title: mode.title,
        icon: mode.icon,
        group: "view",
        focusMode: "own",
        run: async () => {
          const m = await import("../atoms-actions");
          m.switchAtomsView(mode.id, { focusViewBtn: true });
        },
      });
    }
  }

  if (snapshot.sideBar && !snapshot.inFocus) {
    out.push({
      id: "view:sidebar",
      title: snapshot.rail ? "Show side bar" : "Hide side bar",
      icon: "sidebar",
      shortcut:
        snapshot.showShortcuts && snapshot.isMac
          ? { shown: "⌃⌘S", spoken: "Control Command S" }
          : undefined,
      group: "view",
      focusMode: "restore",
      run: () => {
        chooseRail(!snapshot.rail);
      },
    });
  }

  if (inAtoms) {
    out.push({
      id: "view:system-atoms",
      title: snapshot.showSystemAtoms ? "Hide system atoms" : "Show system atoms",
      icon: "atoms",
      shortcut:
        snapshot.showShortcuts && snapshot.isMac
          ? { shown: "⌘⇧.", spoken: "Command Shift Period" }
          : undefined,
      group: "view",
      focusMode: "restore",
      run: async () => {
        await setShowSystemAtoms(!snapshot.showSystemAtoms);
      },
    });
  }

  if (inAtoms && snapshot.wide) {
    out.push({
      id: "view:info",
      title: snapshot.infoOpen ? "Hide info" : "Info",
      icon: "info",
      group: "view",
      focusMode: "restore",
      run: async () => {
        const m = await import("../atoms-actions");
        m.setAtomsInfo(!snapshot.infoOpen, snapshot.atomsOpen);
      },
    });
  }

  return out;
}
