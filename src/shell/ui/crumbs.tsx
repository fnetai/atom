// UX22: the way along, a component of the design system for the views in panes side by side
// (Atoms' columns, Sites with a host open); apart from components.tsx so that Home, which has no
// way along, does not load it (SH4). Its look is in components.css, with the top bar's.

import type { ComponentChildren } from "preact";
import { Fragment } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

/** A step of the way along, for `Crumbs`: where it is the place shown, it is `current`. */
export interface Crumb {
  key: string;
  label: ComponentChildren;
  onClick?: () => void;
  current?: boolean;
}

/**
 * UX22: the way along, one crumb for each step: each a way to its place; read from the leading
 * edge; a way longer than the bar keeps its end in view and cuts its beginning, and a crumb out
 * of sight takes no focus. For Atoms and Sites alike.
 */
export function Crumbs({ items }: { items: Crumb[] }) {
  const bar = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const crumbs = bar.current;
    if (!crumbs) return;
    const left = crumbs.getBoundingClientRect().left;
    for (const crumb of crumbs.querySelectorAll<HTMLElement>(".crumb")) crumb.inert = crumb.getBoundingClientRect().left < left - 0.5;
    const first = crumbs.querySelector(".crumb");
    crumbs.classList.toggle("cut", first !== null && first.getBoundingClientRect().left < left - 0.5);
  });
  return (
    <span class="crumbs" ref={bar}>
      {items.map((item, i) => (
        <Fragment key={item.key}>
          {i === 0 ? null : (
            <span class="crumb-gap" aria-hidden="true">
              {" › "}
            </span>
          )}
          {item.onClick ? (
            <button type="button" class="crumb" aria-current={item.current ? "location" : undefined} onClick={item.onClick}>
              {item.label}
            </button>
          ) : (
            <span class="crumb here" aria-current={item.current ? "location" : undefined}>
              {item.label}
            </span>
          )}
        </Fragment>
      ))}
    </span>
  );
}
