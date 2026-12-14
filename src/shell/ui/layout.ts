// UX1: how wide the screen is, as signals: a phone is a stack; from 700 CSS pixels a side bar;
// from 1,000 Atoms as columns. Read from the browser's media queries, kept up to date as the
// window or the phone turns.

import { signal, type Signal } from "@preact/signals";

function widerThan(em: number): Signal<boolean> {
  const query = window.matchMedia(`(min-width: ${em}em)`);
  const wide = signal(query.matches);
  query.addEventListener("change", event => (wide.value = event.matches));
  return wide;
}

/** 700 CSS pixels and wider: a side bar holds the places. */
export const sideBar = widerThan(43.75);
/** 1,000 CSS pixels and wider: Atoms shows the way as columns, the inspector beside them. */
export const columns = widerThan(62.5);
