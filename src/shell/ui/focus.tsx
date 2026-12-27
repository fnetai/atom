// Focus UI part: draws the calm desk, title (plain or neighbour menu), leave control,
// and raised sheet. Domain-agnostic: knows nothing about atoms or folders.

import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { announce } from "../announce";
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

export interface FocusHeadProps {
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
  failedLabel?: string;
  loadedLabel?: (count: number) => string;
  retryLabel?: string;
  onChoose?: (id: string) => void;
  onMenuClose?: () => void;
  onLeave?: () => void;
  leaveLabel?: string;
  leaveShortcut?: { shown: string; aria: string };
}

export interface FocusProps extends FocusHeadProps {
  active?: boolean;
  children: ComponentChildren;
}

export function FocusHead({
  name,
  menuKey,
  neighbours,
  showAll,
  failedLabel = "Couldn’t load this list.",
  loadedLabel,
  retryLabel,
  onChoose,
  onMenuClose,
  onLeave,
  leaveLabel = "Leave Focus",
  leaveShortcut,
}: FocusHeadProps) {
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
  const labelsRef = useRef({ failedLabel, loadedLabel });
  labelsRef.current = { failedLabel, loadedLabel };
  const prevEmptyKeyRef = useRef(emptyKey);
  const pendingTitleFocusRef = useRef(false);
  const onMenuCloseRef = useRef(onMenuClose);
  onMenuCloseRef.current = onMenuClose;
  const prevMenuOpenRef = useRef(false);
  const staticEmpty = Array.isArray(neighbours) && neighbours.length === 0 && showAll === undefined;
  const hasNeighbours = neighbours !== undefined && !staticEmpty && !(knownEmptyFor === emptyKey && showAll === undefined);

  useEffect(() => {
    if (prevMenuOpenRef.current && !menuOpen) onMenuCloseRef.current?.();
    prevMenuOpenRef.current = menuOpen;
  }, [menuOpen]);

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

  useEffect(
    () => () => {
      pendingTitleFocusRef.current = false;
      loadSeqRef.current++;
    },
    [],
  );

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

  const runLoad = useCallback(
    (forKey: string) => {
      if (neighbours === undefined) return;
      setFailed(false);
      setItems(null);
      if (typeof neighbours !== "function") {
        applyList(neighbours, false, forKey);
        return;
      }
      const seq = ++loadSeqRef.current;
      let result: Promise<readonly FocusNeighbour[]> | readonly FocusNeighbour[];
      try {
        result = neighbours();
      } catch {
        setItems(null);
        setFailed(true);
        setLoading(false);
        announce(labelsRef.current.failedLabel);
        return;
      }
      if (result instanceof Promise) {
        setLoading(true);
        announce("Loading…");
        void result.then(
          list => {
            if (loadSeqRef.current !== seq || forKey !== emptyKeyRef.current) return;
            applyList(list, true, forKey);
            if (list.length > 0 || showAll !== undefined) {
              const label = labelsRef.current.loadedLabel;
              announce(label !== undefined ? label(list.length) : list.length === 1 ? "1 item" : `${list.length} items`);
            }
          },
          () => {
            if (loadSeqRef.current !== seq || forKey !== emptyKeyRef.current) return;
            setItems(null);
            setFailed(true);
            setLoading(false);
            announce(labelsRef.current.failedLabel);
          },
        );
      } else {
        applyList(result, true, forKey);
      }
    },
    [applyList, neighbours],
  );

  const openMenu = useCallback(() => {
    if (!hasNeighbours || neighbours === undefined) return;
    if (menuOpen) {
      closeMenu(false);
      return;
    }
    setMenuOpen(true);
    runLoad(emptyKey);
  }, [closeMenu, emptyKey, hasNeighbours, menuOpen, neighbours, runLoad]);

  const groups: ActionMenuGroup[] = [];
  if (loading) {
    groups.push({
      id: "loading",
      items: [{ id: "loading", label: "Loading…", disabled: true, onSelect: () => {} }],
    });
  } else if (failed) {
    const failedItems = [{ id: "failed", label: failedLabel, disabled: true, onSelect: () => {} }] as Array<ActionMenuGroup["items"][number]>;
    if (retryLabel !== undefined) {
      failedItems.push({
        id: "retry",
        label: retryLabel,
        keepOpen: true,
        onSelect: () => {
          runLoad(emptyKey);
        },
      });
    }
    groups.push({ id: "failed", items: failedItems });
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
  if (showAll !== undefined && !loading) {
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
    <>
      <header ref={headRef} class="focus-head">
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
      {leaveShortcut !== undefined ? <Hint rail={false} /> : null}
    </>
  );
}

export function Focus({ active = true, children, ...head }: FocusProps) {
  return (
    <div class={active ? "focus-desk focus-on" : "focus-desk"} data-focus-active={active ? "1" : undefined}>
      {active ? <FocusHead key="head" {...head} /> : null}
      <div key="sheet" class="focus-sheet" data-focus-sheet="">
        {children}
      </div>
    </div>
  );
}
