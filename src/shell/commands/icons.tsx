// SC7: command-only outline icons loaded lazily with Find (zero bytes in Home, Atoms, or You).

import type { ComponentChildren } from "preact";
import { AgentIcon } from "../ui/agent-icon";
import { AtomsIcon, InfoIcon, SideBarIcon } from "../ui/components";
import { BinIcon, ColumnsViewIcon, ExplorerViewIcon, ListViewIcon, PlusIcon, TilesViewIcon } from "../ui/icons";

export type CommandIconId =
  | "focus"
  | "rename"
  | "move"
  | "duplicate"
  | "copy-link"
  | "bin"
  | "file"
  | "folder"
  | "columns"
  | "list"
  | "tiles"
  | "explorer"
  | "sidebar"
  | "atoms"
  | "info"
  | "agent"
  | "sign-out";

export function FocusCommandIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function PencilIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M16.5 4.5a2.12 2.12 0 0 1 3 3L8 19l-4 1 1-4z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ArrowRightIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function DuplicateIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="8" y="8" width="11" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h2" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

export function LinkIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M10 14a4 4 0 0 0 5.66 0l2.83-2.83a4 4 0 0 0-5.66-5.66L11.5 6.84M14 10a4 4 0 0 0-5.66 0l-2.83 2.83a4 4 0 0 0 5.66 5.66l1.33-1.33" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function SignOutIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M10 5H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function FileCommandIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
      <path d="M14 3v5h5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
    </svg>
  );
}

export function commandIcon(id: CommandIconId): ComponentChildren {
  switch (id) {
    case "focus": return <FocusCommandIcon />;
    case "rename": return <PencilIcon />;
    case "move": return <ArrowRightIcon />;
    case "duplicate": return <DuplicateIcon />;
    case "copy-link": return <LinkIcon />;
    case "bin": return <BinIcon large />;
    case "file": return <FileCommandIcon />;
    case "folder": return <PlusIcon />;
    case "columns": return <ColumnsViewIcon />;
    case "list": return <ListViewIcon />;
    case "tiles": return <TilesViewIcon />;
    case "explorer": return <ExplorerViewIcon />;
    case "sidebar": return <SideBarIcon />;
    case "atoms": return <AtomsIcon />;
    case "info": return <InfoIcon />;
    case "agent": return <AgentIcon />;
    case "sign-out": return <SignOutIcon />;
  }
}
