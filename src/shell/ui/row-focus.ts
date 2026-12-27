// UX4: the arrows of Explorer, List, Columns and Tiles. The row an arrow chose has the focus before
// any other key can come, so that key, and what it does (rename, move to the Bin), acts on that row.

/** Ends the wait for a chosen row that is still to be drawn. */
let stopWaiting = (): void => {};

let taking = false;

/** Whether the focus that comes in just now is an arrow's: the list had it all along, although its row may be gone. */
export function arrowTakesFocus(): boolean {
  return taking;
}

/** Gives the focus to the row `id` (`attr` is what the view marks its rows with): now, or as soon as it is drawn. */
export function focusRow(container: HTMLElement | null, attr: string, id: string): void {
  stopWaiting();
  const take = (): boolean => {
    const row = container?.querySelector<HTMLElement>(`[${attr}="${CSS.escape(id)}"]`) ?? null;
    taking = true;
    row?.focus({ preventScroll: true });
    taking = false;
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return row !== null;
  };
  if (container === null || take()) return;
  // A long list always draws its chosen row, at the end of this same task. The observer hears of that
  // drawing at once; a frame would be too late, for a second key can come before it.
  const drawn = new MutationObserver(() => {
    if (take()) stopWaiting();
  });
  drawn.observe(container, { childList: true, subtree: true });
  const frame = requestAnimationFrame(() => stopWaiting());
  stopWaiting = () => {
    drawn.disconnect();
    cancelAnimationFrame(frame);
    stopWaiting = () => {};
  };
}
