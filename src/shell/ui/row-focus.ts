// UX4: the arrows of Explorer, List, Columns and Tiles. The row an arrow chose has the focus at
// once, so the next key, and what it does (rename, move to the Bin), acts on the row that is chosen.

/** The row chosen by the last arrow while it is not drawn yet (the window of a long list follows in the next frame). */
let awaited: string | null = null;

/** Gives the focus to the row `id` (`attr` is what the view marks its rows with): now, or as soon as it is drawn. */
export function focusRow(container: HTMLElement | null, attr: string, id: string): void {
  const take = (): boolean => {
    const row = container?.querySelector<HTMLElement>(`[${attr}="${CSS.escape(id)}"]`) ?? null;
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return row !== null;
  };
  awaited = null;
  if (take()) return;
  awaited = id;
  // Where the focus goes elsewhere before that frame (an arrow into another column), this row is no longer meant.
  const forget = () => {
    document.removeEventListener("focusin", forget, true);
    if (awaited === id) awaited = null;
  };
  document.addEventListener("focusin", forget, true);
  requestAnimationFrame(() => {
    const waits = awaited === id;
    forget();
    if (waits) take();
  });
}

/** The row a key acts on: the focused one, or the one just chosen whose row is still to be drawn. */
export function keyRow(focused: string | undefined): string | undefined {
  return awaited ?? focused;
}
