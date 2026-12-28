// MK8, UX4, UX7: shared floating popover (desktop/tablet) and bottom action sheet (phone).
// Zero domain imports: callers resolve actions, icons, and labels and pass them in.

import { Fragment, type ComponentChildren, type Ref } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Chevron } from "./components";
import { CheckIcon } from "./row";
import { CloseIcon, DotsIcon } from "./icons";

export interface ActionMenuSubItem {
  key: string;
  label: string;
  hint?: string;
  checked?: boolean;
  disabled?: boolean;
  keepOpen?: boolean;
  dataAction?: string;
  onSelect: () => void;
}

export interface ActionMenuItem {
  id: string;
  label: string;
  hint?: string;
  danger?: boolean;
  checked?: boolean;
  radio?: boolean;
  icon?: ComponentChildren;
  disabled?: boolean;
  keepOpen?: boolean;
  dataAction?: string;
  onSelect: () => void;
  /** Optional submenu (inline heading on desktop/tablet, expandable row on phone). */
  sub?: {
    label: string;
    items: readonly ActionMenuSubItem[];
  };
}

export interface ActionMenuGroup {
  id: string;
  heading?: string;
  items: readonly ActionMenuItem[];
}

export interface ActionMenuPhoneHeader {
  icon?: ComponentChildren;
  title: string;
  subtitle?: ComponentChildren;
}

function hasBlockingOverlay(): boolean {
  return typeof document !== "undefined" && document.querySelector('dialog[open], [role="dialog"]:not(.atom-menu)') !== null;
}

export function ActionMenu({
  label,
  anchor,
  align = "end",
  groups,
  onClose,
  ignoreBackdropClick,
  phoneHeader,
}: {
  label: string;
  anchor: { x: number; y: number } | { el: HTMLElement } | "phone";
  align?: "start" | "end";
  groups: readonly ActionMenuGroup[];
  onClose: (restoreFocus: boolean, reason?: "anchor-gone") => void;
  ignoreBackdropClick?: () => boolean;
  phoneHeader?: ActionMenuPhoneHeader;
}) {
  if (anchor === "phone") {
    return (
      <PhoneActionMenu
        label={label}
        groups={groups}
        onClose={onClose}
        ignoreBackdropClick={ignoreBackdropClick}
        header={phoneHeader}
      />
    );
  }
  return (
    <DesktopActionMenu
      label={label}
      anchor={anchor}
      align={align}
      groups={groups}
      onClose={onClose}
      ignoreBackdropClick={ignoreBackdropClick}
    />
  );
}

function menuItemSig(groups: readonly ActionMenuGroup[]): string {
  return groups
    .map(
      g =>
        `${g.id}:${g.items
          .map(i => `${i.id}${i.checked ? "*" : ""}${i.disabled ? "!" : ""}${i.sub ? `(${i.sub.items.map(s => s.key).join(",")})` : ""}`)
          .join(",")}`,
    )
    .join("|");
}

function DesktopActionMenu({
  label,
  anchor,
  align = "end",
  groups,
  onClose,
  ignoreBackdropClick,
}: {
  label: string;
  anchor: { x: number; y: number } | { el: HTMLElement };
  align?: "start" | "end";
  groups: readonly ActionMenuGroup[];
  onClose: (restoreFocus: boolean, reason?: "anchor-gone") => void;
  ignoreBackdropClick?: () => boolean;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusedOnceRef = useRef(false);
  const hadFocusInsideRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const anchorEl = "el" in anchor ? anchor.el : null;
  const anchorX = "el" in anchor ? null : anchor.x;
  const anchorY = "el" in anchor ? null : anchor.y;

  const itemSig = menuItemSig(groups);

  const placeMenu = useCallback(() => {
    const menu = menuRef.current;
    if (menu === null) return;
    const mw = menu.offsetWidth || 224;
    const mh = menu.offsetHeight || 240;
    let x: number;
    let y: number;
    if (anchorEl !== null) {
      if (!anchorEl.isConnected) {
        onCloseRef.current(false, "anchor-gone");
        return;
      }
      const rect = anchorEl.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        onCloseRef.current(false, "anchor-gone");
        return;
      }
      if (align === "start") {
        x = rect.left;
        if (x + mw > window.innerWidth - 12) x = rect.right - mw;
      } else {
        x = rect.right - mw;
        if (x < 12) x = rect.left;
      }
      y = rect.bottom + 4;
    } else {
      x = anchorX ?? 0;
      y = anchorY ?? 0;
    }
    const left = Math.max(12, Math.min(x, window.innerWidth - mw - 12));
    const top = Math.max(12, Math.min(y, window.innerHeight - mh - 12));
    setPos(prev => (prev !== null && prev.left === left && prev.top === top ? prev : { left, top }));
  }, [anchorEl, anchorX, anchorY, align]);

  useLayoutEffect(() => {
    if (hasBlockingOverlay()) {
      onCloseRef.current(false);
      return;
    }
    const layer = layerRef.current;
    if (layer !== null && typeof layer.showPopover === "function") {
      try {
        if (!layer.matches?.(":popover-open")) layer.showPopover();
      } catch {
        // Already open or unsupported in test DOM stub.
      }
    }
    placeMenu();
  }, [placeMenu, itemSig]);

  useEffect(() => {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined" || !document.body) return;
    const obs = new MutationObserver(() => {
      if (hasBlockingOverlay()) onCloseRef.current(false);
    });
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "role"] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      const layer = layerRef.current;
      if (layer !== null && typeof layer.hidePopover === "function") {
        try {
          if (layer.matches?.(":popover-open")) layer.hidePopover();
        } catch {
          // Already closed or unsupported in test DOM stub.
        }
      }
    };
  }, []);

  useEffect(() => {
    window.addEventListener("resize", placeMenu);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", placeMenu);
    }
    const observer = new ResizeObserver(placeMenu);
    if (anchorEl !== null) observer.observe(anchorEl);
    const pageMain = anchorEl?.closest(".main") ?? document.querySelector(".main") ?? document.body;
    observer.observe(pageMain);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", placeMenu);
    };
  }, [placeMenu, anchorEl]);

  useEffect(() => {
    const onFocusIn = (ev: Event) => {
      const target = ev.target as Node | null;
      const menu = menuRef.current;
      if (menu !== null && target !== null && target !== document.body && target !== document.documentElement && !menu.contains?.(target)) {
        hadFocusInsideRef.current = false;
      }
    };
    document.addEventListener?.("focusin", onFocusIn);
    return () => document.removeEventListener?.("focusin", onFocusIn);
  }, []);

  useLayoutEffect(() => {
    if (pos === null) return;
    const focusPreferred = () => {
      const menu = menuRef.current;
      if (menu === null) return;
      const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')];
      const enabled = items.filter(el => el.getAttribute("aria-disabled") !== "true");
      const target =
        enabled.find(el => (el.getAttribute("role") === "menuitemcheckbox" || el.getAttribute("role") === "menuitemradio") && el.getAttribute("aria-checked") === "true") ??
        enabled[0] ??
        items[0] ??
        null;
      if (target !== null) {
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: "nearest" });
      }
    };
    if (!focusedOnceRef.current) {
      focusedOnceRef.current = true;
      hadFocusInsideRef.current = true;
      focusPreferred();
      return;
    }
    const cur = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    if (cur !== null && menuRef.current?.contains?.(cur)) {
      hadFocusInsideRef.current = true;
    } else if (hadFocusInsideRef.current && (cur === null || cur === document.body || cur === document.documentElement)) {
      focusPreferred();
    } else {
      hadFocusInsideRef.current = false;
    }
  }, [pos !== null, itemSig]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onMenuKeyDown = (ev: KeyboardEvent) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]') ?? [])];
    if (items.length === 0) return;
    const cur = items.indexOf(document.activeElement as HTMLButtonElement);
    const focusItem = (el: HTMLButtonElement | undefined) => {
      el?.focus();
      el?.scrollIntoView?.({ block: "nearest" });
    };
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      focusItem(items[(cur + 1) % items.length]);
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      focusItem(items[(cur - 1 + items.length) % items.length]);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      focusItem(items[0]);
    } else if (ev.key === "End") {
      ev.preventDefault();
      focusItem(items.at(-1));
    } else if (ev.key === "Tab") {
      onClose(true);
    }
  };

  const hasChecks = groups.some(g => g.items.some(it => it.checked !== undefined || it.radio || it.icon !== undefined || it.sub?.items.some(s => s.checked !== undefined)));

  return (
    <div ref={layerRef} popover="manual" class="atom-menu-layer">
      <div
        class="atom-menu-backdrop"
        onClick={() => {
          if (ignoreBackdropClick?.()) return;
          onClose(true);
        }}
        onContextMenu={ev => {
          ev.preventDefault();
          if (ignoreBackdropClick?.()) return;
          onClose(true);
        }}
      />
      <div
        ref={menuRef}
        class="atom-menu"
        role="menu"
        aria-label={label}
        style={pos !== null ? { left: `${pos.left}px`, top: `${pos.top}px` } : { visibility: "hidden" }}
        onFocusIn={() => { hadFocusInsideRef.current = true; }}
        onKeyDown={onMenuKeyDown}
      >
        {groups.map((group, gIdx) => {
          const groupBody = group.items.map(item => (
              <div key={item.id} role="none">
                <button
                  type="button"
                  role={item.radio ? "menuitemradio" : item.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
                  aria-checked={item.radio || item.checked !== undefined ? (item.checked ? "true" : "false") : undefined}
                  aria-disabled={item.disabled ? "true" : undefined}
                  class={`atom-menu-item${item.danger ? " danger" : ""}${item.disabled ? " disabled" : ""}`}
                  data-action={item.dataAction}
                  onClick={() => {
                    if (item.disabled) return;
                    if (!item.keepOpen) onClose(false);
                    item.onSelect();
                  }}
                >
                  {hasChecks ? (
                    <span class="atom-menu-check" aria-hidden="true">
                      {item.checked ? <CheckIcon /> : item.icon ?? null}
                    </span>
                  ) : null}
                  <span class="atom-menu-label"><bdi dir="auto">{item.label}</bdi></span>
                  {item.hint ? <span class="atom-menu-hint">{item.hint}</span> : null}
                </button>
                {item.sub !== undefined && item.sub.items.length >= 1 ? (
                  <>
                    <div class="atom-menu-heading" aria-hidden="true">
                      {hasChecks ? <span class="atom-menu-check" /> : null}
                      <span class="atom-menu-label">{item.sub.label}</span>
                    </div>
                    <div role="group" aria-label={item.sub.label}>
                      {item.sub.items.map(entry => (
                        <button
                          key={entry.key}
                          type="button"
                          role={entry.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
                          aria-checked={entry.checked !== undefined ? (entry.checked ? "true" : "false") : undefined}
                          aria-disabled={entry.disabled ? "true" : undefined}
                          class={`atom-menu-item sub${entry.disabled ? " disabled" : ""}`}
                          data-action={entry.dataAction}
                          onClick={() => {
                            if (entry.disabled) return;
                            onClose(false);
                            entry.onSelect();
                          }}
                        >
                          {hasChecks ? (
                            <span class="atom-menu-check" aria-hidden="true">
                              {entry.checked ? <CheckIcon /> : null}
                            </span>
                          ) : null}
                          <span class="atom-menu-label"><bdi dir="auto">{entry.label}</bdi></span>
                          {entry.hint ? <span class="atom-menu-hint">{entry.hint}</span> : null}
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}
              </div>
          ));
          return (
            <div key={group.id} role="none">
              {gIdx > 0 ? <hr class="atom-menu-sep" role="separator" /> : null}
              {group.heading ? (
                <>
                  <div class="atom-menu-heading" aria-hidden="true">
                    {hasChecks ? <span class="atom-menu-check" /> : null}
                    <span class="atom-menu-label">{group.heading}</span>
                  </div>
                  <div role="group" aria-label={group.heading}>
                    {groupBody}
                  </div>
                </>
              ) : (
                groupBody
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PhoneActionMenu({
  label,
  groups,
  onClose,
  ignoreBackdropClick,
  header,
}: {
  label: string;
  groups: readonly ActionMenuGroup[];
  onClose: (restoreFocus: boolean, reason?: "anchor-gone") => void;
  ignoreBackdropClick?: () => boolean;
  header?: ActionMenuPhoneHeader;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [expandedSubs, setExpandedSubs] = useState<Readonly<Record<string, boolean>>>({});
  const itemSig = menuItemSig(groups);

  useLayoutEffect(() => {
    const dlg = dialogRef.current;
    if (dlg !== null && !dlg.open) dlg.showModal();
  }, []);

  useLayoutEffect(() => {
    const dlg = dialogRef.current;
    if (dlg === null || !dlg.open) return;
    const cur = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    if (cur !== null && cur !== document.body && cur !== document.documentElement && cur !== dlg) return;
    const items = [...dlg.querySelectorAll<HTMLButtonElement>(".atom-phone-sheet-row")];
    const enabled = items.filter(el => el.getAttribute("aria-disabled") !== "true");
    const target =
      enabled.find(el => el.getAttribute("aria-checked") === "true") ??
      enabled[0] ??
      items[0] ??
      null;
    if (target !== null) {
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: "nearest" });
    }
  }, [itemSig]);

  const title = header?.title ?? label;

  return (
    <dialog
      ref={dialogRef}
      class="atom-phone-sheet"
      aria-label={label}
      onCancel={ev => {
        ev.preventDefault();
        onClose(true);
      }}
      onClick={ev => {
        if (ev.target === dialogRef.current && !ignoreBackdropClick?.()) onClose(true);
      }}
    >
      <div class="atom-phone-sheet-head">
        {header?.icon ?? null}
        <div class="atom-phone-sheet-meta">
          <h2 class="atom-phone-sheet-title">
            <bdi dir="auto">{title}</bdi>
          </h2>
          {header?.subtitle ? <p class="atom-phone-sheet-sub">{header.subtitle}</p> : null}
        </div>
        <button type="button" class="atom-phone-sheet-close" aria-label="Close" onClick={() => onClose(true)}>
          <CloseIcon />
        </button>
      </div>
      {groups.map(group => {
        const groupHasRadio = group.items.some(it => it.radio);
        const rows = group.items.map(item => {
            const expanded = expandedSubs[item.id] === true;
            return (
              <Fragment key={item.id}>
                <button
                  type="button"
                  role={item.radio ? "menuitemradio" : item.checked !== undefined ? "checkbox" : undefined}
                  aria-checked={item.radio || item.checked !== undefined ? (item.checked ? "true" : "false") : undefined}
                  aria-disabled={item.disabled ? "true" : undefined}
                  class={`atom-phone-sheet-row${item.danger ? " danger" : ""}${item.disabled ? " disabled" : ""}`}
                  data-action={item.dataAction}
                  onClick={() => {
                    if (item.disabled) return;
                    if (!item.keepOpen) onClose(false);
                    item.onSelect();
                  }}
                >
                  {item.icon ? <span class="atom-phone-sheet-icon" aria-hidden="true">{item.icon}</span> : null}
                  <span class="atom-menu-label"><bdi dir="auto">{item.label}</bdi></span>
                  {item.checked ? <CheckIcon /> : null}
                  {item.disabled && item.hint ? <span class="atom-menu-hint">{item.hint}</span> : null}
                </button>
                {item.sub !== undefined && item.sub.items.length >= 1 ? (
                  <>
                    <button
                      type="button"
                      class="atom-phone-sheet-row"
                      aria-expanded={expanded ? "true" : "false"}
                      onClick={() => setExpandedSubs(prev => ({ ...prev, [item.id]: !prev[item.id] }))}
                    >
                      <span>{item.sub.label}</span>
                      <Chevron />
                    </button>
                    {expanded
                      ? item.sub.items.map(entry => (
                          <button
                            key={entry.key}
                            type="button"
                            role={entry.checked !== undefined ? "checkbox" : undefined}
                            aria-checked={entry.checked !== undefined ? (entry.checked ? "true" : "false") : undefined}
                            aria-disabled={entry.disabled ? "true" : undefined}
                            class={`atom-phone-sheet-row sub${entry.disabled ? " disabled" : ""}`}
                            data-action={entry.dataAction}
                            onClick={() => {
                              if (entry.disabled) return;
                              onClose(false);
                              entry.onSelect();
                            }}
                          >
                            <span class="atom-menu-label"><bdi dir="auto">{entry.label}</bdi></span>
                            {entry.checked ? <CheckIcon /> : null}
                            {entry.hint && (entry.disabled || !entry.checked) ? <span class="atom-menu-hint">{entry.hint}</span> : null}
                          </button>
                        ))
                      : null}
                  </>
                ) : null}
              </Fragment>
            );
        });
        return (
          <div key={group.id} class="atom-phone-sheet-group" role={groupHasRadio ? "menu" : undefined} aria-label={groupHasRadio ? (group.heading ?? label) : undefined}>
            {group.heading ? <h3 class="atom-phone-sheet-heading">{group.heading}</h3> : null}
            {rows}
          </div>
        );
      })}
    </dialog>
  );
}

/** Shared "…" trigger button for row menus (`row`, `phone`, and `bin` looks). */
export function MoreButton({
  label,
  variant,
  popup,
  expanded,
  disabled,
  hiddenFromTree,
  liveId,
  class: cls,
  buttonRef,
  onClick,
}: {
  label: string;
  variant: "row" | "phone" | "bin";
  popup?: "menu" | "dialog";
  expanded?: boolean;
  disabled?: boolean;
  hiddenFromTree?: boolean;
  liveId?: string;
  class?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick: (ev: MouseEvent) => void;
}) {
  const base = variant === "phone" ? "phone-row-dots" : variant === "bin" ? "atoms-bin-dots" : "row-dots-btn";
  return (
    <button
      type="button"
      ref={buttonRef}
      class={cls ? `${base} ${cls}` : base}
      data-live-id={liveId}
      disabled={disabled}
      aria-label={label}
      aria-haspopup={popup ?? (variant === "phone" ? "dialog" : "menu")}
      aria-expanded={expanded !== undefined ? (expanded ? "true" : "false") : undefined}
      aria-hidden={hiddenFromTree ? "true" : undefined}
      tabIndex={hiddenFromTree ? -1 : undefined}
      onClick={onClick}
    >
      <DotsIcon />
    </button>
  );
}
