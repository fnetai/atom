// Tiny lazy helper shared by Search (`find.tsx`), Info (`inspector-properties.tsx`), and the
// Markdown reader host (`frame-host.ts`) so Home's entry chunk (`state.ts`) stays unchanged.

import { asking, finding, me, openFind } from "./state";

export interface FindTagOpen {
  tag: string;
  opener: HTMLElement | null;
  onReturnFocus: (() => void) | null;
}

let pending: FindTagOpen | null = null;

/** Opens Search directly on `Tagged “<tag>”`, remembering focus return target. */
export function openFindTag(tag: string, opener: HTMLElement | null, onReturnFocus?: () => void): void {
  if (me.value === null || asking.value !== null || finding.value) return;
  pending = { tag, opener, onReturnFocus: onReturnFocus ?? null };
  openFind();
}

/** Returns and clears any pending tag-open request when Search mounts. */
export function takeFindTagOpen(): FindTagOpen | null {
  const out = pending;
  pending = null;
  return out;
}
