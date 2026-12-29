// SC7: atom commands derived from resolveActionsForTargets and executed by runAtomAction.

import { Fragment, h } from "preact";
import { announce, plainShown } from "../announce";
import { api } from "../api";
import type { AtomActionId, ResolvedAction } from "../atoms-actions";
import { askAgain, captureActionPress } from "../changing";
import { focusViewTitle } from "../live";
import { nameOf } from "../names";
import { notice, type AtomSeen } from "../state";
import { VIEW_GONE, said } from "../words";
import type { Command, CommandShortcut, CommandSnapshot } from "./command";
import type { CommandIconId } from "./icons";

function iconFor(id: AtomActionId): CommandIconId {
  switch (id) {
    case "focus":
    case "leave-focus":
      return "focus";
    case "rename":
      return "rename";
    case "duplicate":
      return "duplicate";
    case "move":
      return "move";
    case "copy-link":
      return "copy-link";
    case "bin":
      return "bin";
    case "about":
      return "info";
    default:
      return "move";
  }
}

function shortcutFor(action: ResolvedAction, showShortcuts: boolean, isMac: boolean): CommandShortcut | undefined {
  if (!showShortcuts || !action.shortcut) return undefined;
  switch (action.id) {
    case "focus":
    case "leave-focus":
      return isMac ? { shown: action.shortcut, spoken: "Option F" } : undefined;
    case "rename":
      return { shown: action.shortcut, spoken: "F2" };
    case "bin":
      return {
        shown: action.shortcut,
        spoken: isMac ? "Command Delete" : "Delete",
      };
    default:
      return undefined;
  }
}

function focusModeFor(id: AtomActionId): Command["focusMode"] {
  if (id === "rename" || id === "move") return "sheet";
  if (id === "copy-link" || id === "duplicate") return "restore";
  return "own";
}

function orderActions(actions: readonly ResolvedAction[]): ResolvedAction[] {
  const rank = (id: AtomActionId): number => {
    if (id === "focus" || id === "leave-focus") return 0;
    if (id === "rename") return 1;
    if (id === "move") return 2;
    if (id === "duplicate") return 3;
    if (id === "copy-link") return 4;
    if (id === "about") return 5;
    if (id === "bin") return 6;
    return 7;
  };
  return [...actions].sort((a, b) => rank(a.id) - rank(b.id));
}

function restoreOpener(opener: HTMLElement | null): void {
  setTimeout(() => {
    if (opener !== null && opener.isConnected) opener.focus();
    else focusViewTitle();
  });
}

export async function atomCommands(snapshot: CommandSnapshot): Promise<Command[]> {
  if (snapshot.place !== "atoms" || snapshot.bin || snapshot.seeking) return [];
  const frozenTargets = snapshot.targets;
  if (frozenTargets.length === 0) return [];
  const mod = await import("../atoms-actions");

  const groups = await mod.resolveActionsForTargets(frozenTargets, {
    showShortcuts: snapshot.showShortcuts,
    hideInfo: snapshot.wide,
  });
  const single = frozenTargets.length === 1;
  const singleAtom = single ? frozenTargets[0]!.atom : null;
  const groupTitle = single ? plainShown(nameOf(singleAtom!)) : `${frozenTargets.length} atoms`;
  const groupTitleNode = single ? h(Fragment, null, "“", h("bdi", { dir: "auto" }, groupTitle), "”") : groupTitle;
  const actions = orderActions(
    groups.flatMap(g => g.items).filter(a => a.id !== "open" && !(snapshot.inFocus && !single && a.id === "leave-focus")),
  );

  const out: Command[] = [];
  for (const action of actions) {
    const isFocus = action.id === "focus" && singleAtom !== null;
    const rawTargetName = isFocus ? plainShown(nameOf(singleAtom)) : undefined;
    const title = isFocus ? `Focus on “${rawTargetName}”` : action.label;
    const titleNode = isFocus ? h(Fragment, null, "Focus on “", h("bdi", { dir: "auto" }, rawTargetName), "”") : undefined;
    const outsideDetail =
      !isFocus && action.id !== "leave-focus"
        ? single
          ? h("bdi", { dir: "auto" }, groupTitle)
          : groupTitle
        : undefined;
    out.push({
      id: `atom:${action.id}`,
      title,
      titleNode,
      commandWords: isFocus ? "Focus on" : undefined,
      targetName: rawTargetName,
      outsideDetail,
      icon: iconFor(action.id),
      shortcut: shortcutFor(action, snapshot.showShortcuts, snapshot.isMac),
      group: "atom",
      groupTitle,
      groupTitleNode,
      careful: action.id === "bin",
      focusMode: focusModeFor(action.id),
      run: async ({ opener }) => {
        const press = captureActionPress();
        const startHref = typeof location !== "undefined" ? location.href : "";
        const stillHere = () => press.still() && (typeof location === "undefined" || location.href === startHref);

        if (action.id === "leave-focus") {
          mod.leaveFocusNow();
          return;
        }
        // Re-ask the atom and permissions when run so stale frozen state never acts on a gone, moved or locked atom.
        askAgain();
        const freshTargets: Array<{ atom: AtomSeen; path: readonly AtomSeen[] }> = [];
        for (const t of frozenTargets) {
          const res = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(t.atom.id)}`);
          if (!stillHere()) return;
          if (!res.ok || res.data === null) {
            const gone = res.status === 404 || res.status === 403;
            const msg = gone
              ? VIEW_GONE
              : res.status === 0 || res.status >= 500
                ? said("network.failed")
                : said((res.data as { error?: string } | null)?.error);
            notice.value = { text: msg, tone: gone ? "info" : "failure" };
            announce(msg);
            restoreOpener(opener);
            return;
          }
          const expectedParent = t.path.length >= 2 ? t.path[t.path.length - 2]!.id : t.atom.parent_id;
          if (expectedParent !== undefined && (res.data.parent_id ?? null) !== expectedParent) {
            const msg = "This was moved. Open Search again.";
            notice.value = { text: msg, tone: "info" };
            announce(msg);
            restoreOpener(opener);
            return;
          }
          const nextPath = t.path.map((p, i) => (i === t.path.length - 1 ? res.data! : p));
          freshTargets.push({ atom: res.data, path: nextPath });
        }
        const rechecked = await mod.resolveActionsForTargets(freshTargets, {
          showShortcuts: false,
          hideInfo: snapshot.wide,
        });
        if (!stillHere()) return;
        if (!rechecked.some(g => g.items.some(item => item.id === action.id))) {
          const msg = "You can no longer change this.";
          notice.value = { text: msg, tone: "failure" };
          announce(msg);
          restoreOpener(opener);
          return;
        }
        await mod.runAtomAction(action.id, freshTargets, { opener, fromCommand: true }, press);
      },
    });
  }

  // Inside Focus with a single target, offer Leave Focus even when a file or nested subfolder is chosen.
  if (snapshot.inFocus && single && !out.some(c => c.id === "atom:leave-focus")) {
    const leaveCmd: Command = {
      id: "atom:leave-focus",
      title: "Leave Focus",
      icon: "focus",
      shortcut: snapshot.showShortcuts && snapshot.isMac ? { shown: "⌥F", spoken: "Option F" } : undefined,
      group: "atom",
      groupTitle,
      groupTitleNode,
      focusMode: "own",
      run: () => {
        mod.leaveFocusNow();
      },
    };
    const focusIdx = out.findIndex(c => c.id === "atom:focus");
    out.splice(focusIdx >= 0 ? focusIdx + 1 : 0, 0, leaveCmd);
  }

  return out;
}
