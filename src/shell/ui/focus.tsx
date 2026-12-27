// Focus UI part: draws the calm desk, title (plain or neighbour menu), leave control, banners,
// and raised sheet. Domain-agnostic: knows nothing about atoms or folders.

import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { canApplyLateFocus } from "../late-focus";
import { ActionMenu, type ActionMenuGroup } from "./action-menu";
import { Hint, hintOf } from "./components";
import { ChevronDownIcon } from "./icons";
import { sideBar } from "./layout";

export interface FocusNeighbour {
  id: string;
  /** Plain-text name, already sanitized by the caller (for example via `plainShown`). */
  name: string;
  current?: boolean;
}

export interface FocusProps {
  active?: boolean;
  /** Plain-text heading name, already sanitized by the caller (for example via `plainShown`). */
  name: string;
  /**
   * Explicit identity key for resetting cached empty-menu state and closing an open menu
   * (defaults to `name`). Callers whose neighbour list can grow while staying on the same
   * item should include a list or revision token in `menuKey` so the menu button returns.
   */
  menuKey?: string;
  neighbours?: readonly FocusNeighbour[] | (() => Promise<readonly FocusNeighbour[]> | readonly FocusNeighbour[]);
  showAll?: { label: string; onSelect: () => void };
  onChoose?: (id: string) => void;
  onLeave?: () => void;
  leaveLabel?: string;
  leaveShortcut?: { shown: string; aria: string };
  banners?: ComponentChildren;
  children: ComponentChildren;
}

export function Focus({
  active = true,
  name,
  menuKey,
  neighbours,
  showAll,
  onChoose,
  onLeave,
  leaveLabel = "Leave Focus",
  leaveShortcut,
  banners,
  children,
}: FocusProps) {
  const headRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [items, setItems] = useState<readonly FocusNeighbour[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [knownEmptyFor, setKnownEmptyFor] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const emptyKey = menuKey ?? name;
  const emptyKeyRef = useRef(emptyKey);
  emptyKeyRef.current = emptyKey;
  const prevEmptyKeyRef = useRef(emptyKey);
  const pendingTitleFocusRef = useRef(false);
  const staticEmpty = Array.isArray(neighbours) && neighbours.length === 0 && showAll === undefined;
  const hasNeighbours = neighbours !== undefined && !staticEmpty && !(knownEmptyFor === emptyKey && showAll === undefined);

  useLayoutEffect(() => {
    if (prevEmptyKeyRef.current === emptyKey) return;
    prevEmptyKeyRef.current = emptyKey;
    loadSeqRef.current++;
    pendingTitleFocusRef.current = false;
    setMenuOpen(false);
    setLoading(false);
    setFailed(false);
    setItems(null);
  }, [emptyKey]);

  useEffect(() => {
    if (!active) {
      pendingTitleFocusRef.current = false;
      if (menuOpen) {
        setMenuOpen(false);
        setLoading(false);
        loadSeqRef.current++;
      }
    }
  }, [active, menuOpen]);

  useLayoutEffect(() => {
    if (!pendingTitleFocusRef.current || menuOpen || hasNeighbours) return;
    pendingTitleFocusRef.current = false;
    if (
      titleRef.current?.isConnected &&
      canApplyLateFocus({
        fromStart: false,
        allowed: el => el === titleBtnRef.current || el === titleRef.current,
      })
    ) {
      titleRef.current.focus();
    }
  }, [menuOpen, hasNeighbours]);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    loadSeqRef.current++;
    pendingTitleFocusRef.current = false;
    setMenuOpen(false);
    setLoading(false);
    if (restoreFocus && titleBtnRef.current?.isConnected) {
      titleBtnRef.current.focus();
    }
  }, []);

  const applyList = useCallback(
    (list: readonly FocusNeighbour[], hadFocus: boolean, forKey: string) => {
      if (forKey !== emptyKeyRef.current) return;
      if (list.length === 0 && showAll === undefined) {
        const cur = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
        const ownDialog = headRef.current?.querySelector("dialog[open]") ?? null;
        const focusIsOurs =
          cur === null ||
          cur === document.body ||
          cur === document.documentElement ||
          cur === titleBtnRef.current ||
          cur.closest?.('[role="menu"]') != null ||
          (ownDialog !== null && ownDialog.contains(cur));
        pendingTitleFocusRef.current = hadFocus && focusIsOurs;
        setItems([]);
        setFailed(false);
        setLoading(false);
        setMenuOpen(false);
        setKnownEmptyFor(forKey);
        return;
      }
      setItems(list);
      setFailed(false);
      setLoading(false);
    },
    [showAll],
  );

  const openMenu = useCallback(() => {
    if (!hasNeighbours || neighbours === undefined) return;
    if (menuOpen) {
      closeMenu(false);
      return;
    }
    const forKey = emptyKey;
    setMenuOpen(true);
    setFailed(false);
    setItems(null);
    if (typeof neighbours !== "function") {
      applyList(neighbours, false, forKey);
      return;
    }
    const seq = ++loadSeqRef.current;
    const result = neighbours();
    if (result instanceof Promise) {
      setLoading(true);
      void result.then(
        list => {
          if (loadSeqRef.current !== seq || forKey !== emptyKeyRef.current) return;
          applyList(list, true, forKey);
        },
        () => {
          if (loadSeqRef.current !== seq || forKey !== emptyKeyRef.current) return;
          setItems(null);
          setFailed(true);
          setLoading(false);
        },
      );
    } else {
      applyList(result, true, forKey);
    }
  }, [applyList, closeMenu, emptyKey, hasNeighbours, menuOpen, neighbours]);

  const groups: ActionMenuGroup[] = [];
  if (loading) {
    groups.push({
      id: "loading",
      items: [{ id: "loading", label: "Loading…", disabled: true, onSelect: () => {} }],
    });
  } else if (failed) {
    groups.push({
      id: "failed",
      items: [{ id: "failed", label: "Couldn’t load this list.", disabled: true, onSelect: () => {} }],
    });
  } else if (items !== null && items.length > 0) {
    groups.push({
      id: "neighbours",
      items: items.map(item => ({
        id: item.id,
        label: item.name,
        checked: item.current === true,
        onSelect: () => {
          closeMenu(false);
          if (!item.current) onChoose?.(item.id);
        },
      })),
    });
  }
  if (showAll !== undefined) {
    groups.push({
      id: "show-all",
      items: [
        {
          id: "show-all",
          label: showAll.label,
          onSelect: () => {
            closeMenu(false);
            showAll.onSelect();
          },
        },
      ],
    });
  }

  return (
    <div class={active ? "focus-desk focus-on" : "focus-desk"} data-focus-active={active ? "1" : undefined}>
      {active ? (
        <header key="head" ref={headRef} class="focus-head">
          <h1 ref={titleRef} class="focus-title" tabIndex={hasNeighbours ? undefined : -1}>
            {hasNeighbours ? (
              <button
                ref={titleBtnRef}
                type="button"
                class="focus-title-btn"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={openMenu}
              >
                <span class="focus-title-text"><bdi dir="auto">{name}</bdi></span>
                <ChevronDownIcon />
              </button>
            ) : (
              <bdi dir="auto">{name}</bdi>
            )}
          </h1>
          {onLeave !== undefined ? (
            <button
              type="button"
              class="button quiet focus-leave"
              data-hint={leaveLabel}
              aria-keyshortcuts={leaveShortcut?.aria}
              onClick={onLeave}
              {...hintOf(leaveShortcut ? leaveLabel : null, leaveShortcut?.shown)}
            >
              {leaveLabel}
            </button>
          ) : null}
          {menuOpen && (sideBar.value ? titleBtnRef.current !== null : true) ? (
            <ActionMenu
              label={name}
              anchor={sideBar.value ? { el: titleBtnRef.current! } : "phone"}
              align="start"
              groups={groups}
              onClose={closeMenu}
              phoneHeader={{ title: name }}
            />
          ) : null}
        </header>
      ) : null}
      {active && banners ? (
        <div key="banners" class="focus-banners">
          {banners}
        </div>
      ) : null}
      <div key="sheet" class="focus-sheet" data-focus-sheet="">
        {children}
      </div>
      {active && leaveShortcut !== undefined ? <Hint rail={false} /> : null}
    </div>
  );
}
