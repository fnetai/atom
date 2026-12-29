// SC7: avioos-wide commands. Never includes allowing or refusing an agent's ask.

import { signOut } from "../session";
import { commandSheet, sheetOpener, stopAllOpen } from "../state";
import type { Command, CommandSnapshot } from "./command";

export const STOP_ALL_TITLE = "Stop all agents";

export function stopAllDetail(activeAgentCount: number): string {
  return activeAgentCount === 1 ? "1 active agent" : `${activeAgentCount} active agents`;
}

export function avioosCommands(snapshot: CommandSnapshot): Command[] {
  const out: Command[] = [
    {
      id: "avioos:connect-agent",
      title: "Connect an agent",
      icon: "agent",
      group: "avioos",
      focusMode: "sheet",
      run: ({ opener }) => {
        sheetOpener.current = opener;
        commandSheet.value = "agent";
      },
    },
  ];
  if (snapshot.activeAgentCount > 0) {
    out.push({
      id: "avioos:stop-all-agents",
      title: STOP_ALL_TITLE,
      detail: stopAllDetail(snapshot.activeAgentCount),
      icon: "agent",
      group: "avioos",
      careful: true,
      focusMode: "sheet",
      run: ({ opener }) => {
        sheetOpener.current = opener;
        stopAllOpen.value = true;
      },
    });
  }
  out.push({
    id: "avioos:sign-out",
    title: "Sign out",
    icon: "sign-out",
    group: "avioos",
    careful: true,
    focusMode: "own",
    run: () => {
      void signOut();
    },
  });
  return out;
}
