// SC7: Create commands matching the New control of the current place.

import { Fragment, h } from "preact";
import { announce, plainShown } from "../announce";
import { api } from "../api";
import { actionDialog, askAgain, askCan, can, captureActionPress, makeableIn } from "../changing";
import { isFolder, isProtectedFolder } from "../kinds";
import { focusViewTitle } from "../live";
import { MY_ATOMS, nameOf } from "../names";
import { commandSheet, notice, sheetOpener, type AtomSeen } from "../state";
import { said } from "../words";
import type { Command, CommandSnapshot } from "./command";

function restoreOpener(opener: HTMLElement | null): void {
  setTimeout(() => {
    if (opener !== null && opener.isConnected) opener.focus();
    else focusViewTitle();
  });
}

export async function createCommands(snapshot: CommandSnapshot): Promise<Command[]> {
  if (snapshot.place === "home") {
    const dir = snapshot.directory;
    if (dir === null || !(await can(dir, "atom.create"))) return [];
    return [
      {
        id: "create:note",
        title: "New note",
        detail: `in ${MY_ATOMS}`,
        detailNode: h(Fragment, null, "in ", h("bdi", { dir: "auto" }, MY_ATOMS)),
        icon: "file",
        group: "create",
        focusMode: "sheet",
        run: async ({ opener }) => {
          const press = captureActionPress();
          const startHref = typeof location !== "undefined" ? location.href : "";
          const stillHere = () => press.still() && (typeof location === "undefined" || location.href === startHref);
          askAgain();
          const state = await askCan(dir, "atom.create");
          if (!stillHere()) return;
          if (state !== true) {
            const msg = state === null ? said("network.failed") : "You can no longer change this.";
            notice.value = { text: msg, tone: "failure" };
            announce(msg);
            restoreOpener(opener);
            return;
          }
          sheetOpener.current = opener;
          commandSheet.value = "note";
        },
      },
    ];
  }

  if (snapshot.place !== "atoms" || snapshot.bin || snapshot.seeking) return [];
  const last = snapshot.way.at(-1);
  const folderPath = last !== undefined && !isFolder(last) ? snapshot.way.slice(0, -1) : snapshot.way;
  const folder = folderPath.at(-1);
  if (folder === undefined || isProtectedFolder(folder, folderPath.at(-2)) || !makeableIn(folderPath)) return [];
  if (!(await can(folder.id, "atom.create"))) return [];

  const folderName = plainShown(nameOf(folder));
  const inLabel = `in ${folderName}`;
  const inNode = h(Fragment, null, "in ", h("bdi", { dir: "auto" }, folderName));
  const openCreate = (kind: "new-file" | "new-folder") => async ({ opener }: { opener: HTMLElement | null }) => {
    const press = captureActionPress();
    const startHref = typeof location !== "undefined" ? location.href : "";
    const stillHere = () => press.still() && (typeof location === "undefined" || location.href === startHref);
    askAgain();
    const res = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(folder.id)}`);
    if (!stillHere()) return;
    if (!res.ok || res.data === null) {
      const gone = res.status === 404 || res.status === 403;
      const msg = gone
        ? "That folder is no longer available."
        : res.status === 0 || res.status >= 500
          ? said("network.failed")
          : said((res.data as { error?: string } | null)?.error);
      notice.value = { text: msg, tone: gone ? "info" : "failure" };
      announce(msg);
      restoreOpener(opener);
      return;
    }
    const state = await askCan(folder.id, "atom.create");
    if (!stillHere()) return;
    if (state !== true) {
      const msg = state === null ? said("network.failed") : "You can no longer change this.";
      notice.value = { text: msg, tone: "failure" };
      announce(msg);
      restoreOpener(opener);
      return;
    }
    sheetOpener.current = opener;
    const nextPath = folderPath.map((p, i) => (i === folderPath.length - 1 ? res.data! : p));
    actionDialog.value =
      kind === "new-file"
        ? { kind: "new-file", folder: res.data, parentPath: nextPath }
        : { kind: "new-folder", folder: res.data, parentPath: nextPath, fromCommand: true };
  };

  return [
    {
      id: "create:file",
      title: "New file",
      detail: inLabel,
      detailNode: inNode,
      icon: "file",
      group: "create",
      focusMode: "sheet",
      run: openCreate("new-file"),
    },
    {
      id: "create:folder",
      title: "New folder",
      detail: inLabel,
      detailNode: inNode,
      icon: "folder",
      group: "create",
      focusMode: "sheet",
      run: openCreate("new-folder"),
    },
  ];
}
