// UX7, GR8: shared pressable tag chip button (`--accent-ink`, 44 pt touch target on phones, compact
// on fine pointers). Zero imports from views or domain modules.

import type { ComponentChildren } from "preact";

export function TagChip({
  tag,
  onPress,
  children,
}: {
  tag: string;
  onPress: (el: HTMLButtonElement) => void;
  children: ComponentChildren;
}) {
  return (
    <button
      type="button"
      class="tag-chip"
      data-tag={tag}
      onClick={event => onPress(event.currentTarget)}
    >
      {children}
    </button>
  );
}
