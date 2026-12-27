// UX15, SH4: EmptyView separated from components.tsx so Home, which never renders it, does not load it.

import type { ComponentChildren, RefObject } from "preact";
import { ActivityIcon, AtomsIcon, Button, FolderIcon, SitesIcon, WaitingIcon } from "./components";
import { VaultIcon } from "./vault-icon";

/** What a view says where it has nothing to show. */
export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}

export function EmptyView({
  title,
  sign = "folder",
  action,
  children,
}: {
  title: string;
  sign?: "folder" | "atoms" | "sites" | "waiting" | "activity" | "vault";
  action?: { label: string; onClick: () => void; kind?: "plain" | "quiet"; buttonRef?: RefObject<HTMLButtonElement | null> };
  children?: ComponentChildren;
}) {
  return (
    <div class="empty-view">
      <div class="empty-said" role="status">
        <span class="empty-sign">{sign === "sites" ? <SitesIcon /> : sign === "atoms" ? <AtomsIcon /> : sign === "waiting" ? <WaitingIcon /> : sign === "activity" ? <ActivityIcon /> : sign === "vault" ? <VaultIcon /> : <FolderIcon />}</span>
        <h2 class="empty-title" tabIndex={-1}>{title}</h2>
        {children ? <p class="empty-sentence">{children}</p> : null}
      </div>
      {action ? (
        <Button kind={action.kind ?? "plain"} buttonRef={action.buttonRef} onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}
