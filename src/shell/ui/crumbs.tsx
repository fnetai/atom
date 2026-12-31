// UX22: the way along, a component of the design system for the views in panes side by side
// (Atoms' views, Sites with a host open, Vault); apart from components.tsx so that Home, which
// has no way along, does not load it (SH4). Its look is in crumbs.css.

import type { ComponentChildren } from "preact";
import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ActionMenu as ActionMenuType } from "./action-menu";

/** A step of the way along, for `Crumbs`: where it is the place shown, it is `current`. */
export interface Crumb {
  key: string;
  label: ComponentChildren;
  /** Plain-text label for the overflow menu when leading steps fold into `…`. */
  text?: string;
  onClick?: () => void;
  current?: boolean;
}

/**
 * UX22: the way along, one crumb for each step: read from the leading edge. When the row does
 * not fit, leading steps fold into one `…` menu button so no name is ever cut at its left edge;
 * if only the last step remains, it truncates cleanly at its trailing edge.
 */
export function Crumbs({ items, heading = false, omitMoreWhenTight = false }: { items: Crumb[]; heading?: boolean; omitMoreWhenTight?: boolean }) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const foldedFocusedRef = useRef(false);
  const [foldCount, setFoldCount] = useState(0);
  const [omitMore, setOmitMore] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [MenuComp, setMenuComp] = useState<typeof ActionMenuType | null>(null);
  const keysSig = items
    .map(i => `${i.key}\u0001${i.text ?? (typeof i.label === "string" ? i.label : "")}`)
    .join("\u0000");

  useEffect(() => {
    if (menuAnchor === null || MenuComp !== null) return;
    let gone = false;
    void import("./action-menu").then(m => {
      if (!gone) setMenuComp(() => m.ActionMenu);
    });
    return () => {
      gone = true;
    };
  }, [menuAnchor !== null, MenuComp === null]);

  useLayoutEffect(() => {
    const el = hostRef.current;
    const mirror = measureRef.current;
    if (!el || !mirror) return;
    const compute = () => {
      if (items.length <= 1) {
        setFoldCount(0);
        return;
      }
      const avail = el.clientWidth;
      if (avail <= 0) {
        setFoldCount(cur => (cur === items.length - 1 ? cur : items.length - 1));
        return;
      }
      const gapEl = mirror.querySelector<HTMLElement>("[data-measure='gap']");
      const moreEl = mirror.querySelector<HTMLElement>("[data-measure='more']");
      const gapW = gapEl?.getBoundingClientRect().width ?? 0;
      const moreW = moreEl?.getBoundingClientRect().width ?? 0;
      const widths = items.map((_, i) => mirror.querySelector<HTMLElement>(`[data-measure-item='${i}']`)?.getBoundingClientRect().width ?? 0);
      let nextFold = items.length - 1;
      for (let k = 0; k < items.length; k++) {
        let total = k > 0 ? moreW + gapW : 0;
        for (let i = k; i < items.length; i++) {
          if (i > k) total += gapW;
          total += widths[i]!;
        }
        if (total <= avail + 0.5) {
          nextFold = k;
          break;
        }
      }
      setFoldCount(cur => (cur === nextFold ? cur : nextFold));
      if (omitMoreWhenTight && nextFold === items.length - 1 && items.length > 1) {
        const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        const tight = avail - (moreW + gapW) < 8 * rootPx;
        setOmitMore(cur => (cur === tight ? cur : tight));
      } else {
        setOmitMore(false);
      }
    };
    compute();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(compute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [keysSig, items.length, omitMoreWhenTight]);

  const effectiveFold = Math.min(foldCount, Math.max(0, items.length - 1));
  const showMore = effectiveFold > 0 && !omitMore;
  const folded = showMore ? items.slice(0, effectiveFold) : [];
  const shown = effectiveFold > 0 ? items.slice(effectiveFold) : items;

  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  if (activeEl instanceof HTMLElement && hostRef.current?.contains(activeEl)) {
    const activeId = activeEl.getAttribute("data-crumb-id");
    const crumbFolded = activeId !== null && effectiveFold > 0 && items.slice(0, effectiveFold).some(item => item.key === activeId);
    const moreHidden = !showMore && activeEl.classList.contains("crumb-more");
    if (crumbFolded || moreHidden) foldedFocusedRef.current = true;
  }

  useLayoutEffect(() => {
    if (!foldedFocusedRef.current) return;
    foldedFocusedRef.current = false;
    const cur = document.activeElement;
    if (cur !== null && cur !== document.body && cur !== document.documentElement && cur.isConnected) return;
    const target =
      (showMore ? hostRef.current?.querySelector<HTMLElement>("button.crumb-more") : null) ??
      hostRef.current?.querySelector<HTMLElement>(".top-bar-title") ??
      document.querySelector<HTMLElement>(".main .top-bar-title");
    target?.focus({ preventScroll: true });
  }, [effectiveFold, showMore, keysSig]);

  useEffect(() => {
    if (!showMore && menuAnchor !== null) {
      const active = document.activeElement;
      const shouldFocusTitle = active === null || active === document.body || active.closest?.(".atom-menu") !== null;
      setMenuAnchor(null);
      if (shouldFocusTitle) {
        setTimeout(() => {
          const title = hostRef.current?.querySelector<HTMLElement>(".top-bar-title") ?? document.querySelector<HTMLElement>(".main .top-bar-title");
          title?.focus({ preventScroll: true });
        });
      }
    }
  }, [showMore, menuAnchor !== null]);

  return (
    <span class="crumbs-host" ref={hostRef}>
      <span class="crumbs">
        {folded.length > 0 ? (
          <Fragment>
            <button
              type="button"
              class="crumb crumb-more"
              aria-label="Earlier steps"
              title="Earlier steps"
              aria-haspopup="menu"
              aria-expanded={menuAnchor !== null ? "true" : "false"}
              onClick={ev => setMenuAnchor(cur => (cur !== null ? null : (ev.currentTarget as HTMLElement)))}
            >
              …
            </button>
            <span class="crumb-gap" aria-hidden="true">
              {" › "}
            </span>
          </Fragment>
        ) : null}
        {shown.map((item, i) => {
          const isLast = i === shown.length - 1;
          const baseCls = item.onClick ? "crumb" : "crumb here";
          const cls = isLast ? `${baseCls} crumb-last` : baseCls;
          return (
            <Fragment key={item.key}>
              {i === 0 ? null : (
                <span class="crumb-gap" aria-hidden="true">
                  {" › "}
                </span>
              )}
              {isLast && heading ? (
                item.onClick ? (
                  <h1 class="crumb-h1 top-bar-title" tabindex={-1}>
                    <button type="button" class={cls} data-crumb-id={item.key} aria-current={item.current ? "location" : undefined} onClick={item.onClick}>
                      {item.label}
                    </button>
                  </h1>
                ) : (
                  <h1 class={`${cls} top-bar-title`} tabindex={-1} aria-current={item.current ? "location" : undefined}>
                    {item.label}
                  </h1>
                )
              ) : item.onClick ? (
                <button type="button" class={cls} data-crumb-id={item.key} aria-current={item.current ? "location" : undefined} onClick={item.onClick}>
                  {item.label}
                </button>
              ) : (
                <span class={cls} aria-current={item.current ? "location" : undefined}>
                  {item.label}
                </span>
              )}
            </Fragment>
          );
        })}
      </span>
      <span class="crumbs-measure" ref={measureRef} aria-hidden="true">
        <span class="crumb crumb-more" data-measure="more">
          …
        </span>
        <span class="crumb-gap" data-measure="gap">
          {" › "}
        </span>
        {items.map((item, i) => (
          <span key={item.key} class="crumb" data-measure-item={String(i)}>
            {item.label}
          </span>
        ))}
      </span>
      {menuAnchor !== null && folded.length > 0 && MenuComp !== null ? (
        <MenuComp
          label="Earlier steps"
          anchor={{ el: menuAnchor }}
          align="start"
          groups={[
            {
              id: "earlier",
              items: folded.map(item => ({
                id: item.key,
                label: item.text ?? (typeof item.label === "string" ? item.label : ""),
                disabled: item.onClick === undefined,
                onSelect: () => item.onClick?.(),
              })),
            },
          ]}
          onClose={restore => {
            const opener = menuAnchor;
            setMenuAnchor(null);
            if (restore && opener.isConnected) opener.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </span>
  );
}
