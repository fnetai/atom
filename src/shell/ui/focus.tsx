// Focus UI part: draws the calm desk, title (plain or neighbour menu), leave control, banners,
// and raised sheet. Domain-agnostic: knows nothing about atoms or folders.

import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { ActionMenu, type ActionMenuGroup } from "./action-menu";
import { ChevronDownIcon } from "./icons";
import { sideBar } from "./layout";

export interface FocusNeighbour {
  id: string;
  name: string;
  current?: boolean;
}

export interface FocusProps {
  active?: boolean;
  name: string;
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
  neighbours,
  showAll,
  onChoose,
  onLeave,
  leaveLabel = "Leave Focus",
  leaveShortcut,
  banners,
  children,
}: FocusProps) {
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [items, setItems] = useState<readonly FocusNeighbour[] | null>(null);
  const [loading, setLoading] = useState(false);
  const loadSeqRef = useRef(0);
  const hasNeighbours = neighbours !== undefined;

  useEffect(() => {
    if (!active && menuOpen) {
      setMenuOpen(false);
      loadSeqRef.current++;
    }
  }, [active, menuOpen]);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    loadSeqRef.current++;
    setMenuOpen(false);
    setLoading(false);
    if (restoreFocus && titleBtnRef.current?.isConnected) {
      titleBtnRef.current.focus();
    }
  }, []);

  const openMenu = useCallback(() => {
    if (!hasNeighbours) return;
    if (menuOpen) {
      closeMenu(false);
      return;
    }
    setMenuOpen(true);
    if (typeof neighbours !== "function") {
      setItems(neighbours);
      setLoading(false);
      return;
    }
    const seq = ++loadSeqRef.current;
    const result = neighbours();
    if (result instanceof Promise) {
      setLoading(true);
      setItems(null);
      void result.then(
        list => {
          if (loadSeqRef.current !== seq) return;
          setItems(list);
          setLoading(false);
        },
        () => {
          if (loadSeqRef.current !== seq) return;
          setItems([]);
          setLoading(false);
        },
      );
    } else {
      setItems(result);
      setLoading(false);
    }
  }, [closeMenu, hasNeighbours, menuOpen, neighbours]);

  const groups: ActionMenuGroup[] = [];
  if (loading) {
    groups.push({
      id: "loading",
      items: [{ id: "loading", label: "Loading…", disabled: true, onSelect: () => {} }],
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
        <header key="head" class="focus-head">
          <h1 class="focus-title" tabIndex={hasNeighbours ? undefined : -1}>
            {hasNeighbours ? (
              <button
                ref={titleBtnRef}
                type="button"
                class="focus-title-btn"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={openMenu}
              >
                <span class="focus-title-text">{name}</span>
                <ChevronDownIcon />
              </button>
            ) : (
              name
            )}
          </h1>
          {onLeave !== undefined ? (
            <button
              type="button"
              class="button quiet focus-leave"
              aria-keyshortcuts={leaveShortcut?.aria}
              onClick={onLeave}
            >
              {leaveLabel}
            </button>
          ) : null}
          {menuOpen && (sideBar.value ? titleBtnRef.current !== null : true) ? (
            <ActionMenu
              label={name}
              anchor={sideBar.value ? { el: titleBtnRef.current! } : "phone"}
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
    </div>
  );
}
