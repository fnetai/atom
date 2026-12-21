// UX10, FL4: an atom's row, as Atoms, Home and others draw it: the sign of its kind (or a lock
// for W14 protected folders), what the shell calls it (UX9), and when it changed where it is no
// folder.

import { isFolder, isProtectedFolder, protectedAppOf } from "../kinds";
import { nameOf } from "../names";
import type { AtomSeen } from "../state";
import { Row } from "../ui/components";
import { VaultIcon } from "../ui/icons";
import { saidWhen } from "../when";

export function AtomRow({ atom, parent, state, waiting, tabIndex, onClick }: { atom: AtomSeen; parent?: AtomSeen; state?: "on" | "focus"; waiting?: boolean; tabIndex?: number; onClick: () => void }) {
  const locked = isProtectedFolder(atom, parent);
  if (locked) {
    const hasApp = protectedAppOf(atom, parent) !== null;
    return (
      <Row
        liveId={atom.id}
        title={nameOf(atom)}
        icon={<VaultIcon />}
        detail="Protected"
        chevron={hasApp}
        state={state}
        waiting={waiting}
        tabIndex={tabIndex}
        onClick={onClick}
      />
    );
  }
  const folder = isFolder(atom);
  // A row knows its parent: directly under user.directories, an atom.user.directory is a person's.
  const under = parent === undefined ? undefined : parent.urn === "userdirs";
  return <Row liveId={atom.id} title={nameOf(atom, under)} kind={folder ? "folder" : "document"} detail={folder || atom.updated_at === undefined ? undefined : saidWhen(atom.updated_at)} chevron={folder} state={state} waiting={waiting} tabIndex={tabIndex} onClick={onClick} />;
}
