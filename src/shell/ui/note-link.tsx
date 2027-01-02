// UX7, GR10: shared inline pressable note-link button (zero domain imports).

import type { ComponentChildren } from "preact";

export function NoteLink({
  children,
  onClick,
}: {
  children: ComponentChildren;
  onClick: () => void;
}) {
  return (
    <button type="button" class="note-link" onClick={onClick}>
      <bdi dir="auto">{children}</bdi>
    </button>
  );
}
