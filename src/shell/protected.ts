// FL3, FL4: session-only protected-folder listing (`GET /api/v1/protected/:id/children`) and
// navigation helpers for `system/vault`, `system/agents`, and `system/held`. Kept in its own
// module loaded only by Atoms/Inspector so Home's entry bundle stays small (SH4).

import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { go } from "./address";
import { api, isRetryableStatus } from "./api";
import { levels } from "./first-level";
import type { ProtectedApp } from "./kinds";
import { onLiveNotice, scheduleRefresh } from "./live";
import { scrolled } from "./panes";
import { me, tries } from "./state";
import { said } from "./words";

const MAX_REFRESH_PAGES = 5;

export interface ProtectedItem {
  id: string;
  name: string;
  type: string;
  created_at: string;
  updated_at: string;
  locked: true;
}

interface ProtectedPageResponse {
  locked: true;
  app: ProtectedApp;
  items: ProtectedItem[];
  next: string | null;
  error?: string;
}

export type ProtectedListed =
  | { app: ProtectedApp; items: ProtectedItem[]; next: string | null; loadingMore: boolean; moreError: string | null }
  | { denied: true }
  | { failed: string; retryable: boolean }
  | null;

export function protectedAppTitle(app: ProtectedApp): string {
  return app === "vault" ? "Vault" : app === "agents" ? "Agents" : "Waiting";
}

export function protectedOpenLabel(app: ProtectedApp): string {
  return `Open in ${protectedAppTitle(app)}`;
}

export function protectedEmptyText(app: ProtectedApp): string {
  return `Protected — nothing in ${protectedAppTitle(app)} yet`;
}

export function protectedItemKind(item: ProtectedItem): string {
  if (item.type === "vault.secret") return "Secret";
  if (item.type === "atom.agent") return "Agent";
  if (item.type === "atom.held_call") return "Waiting";
  return "Protected";
}

/** Whether the signed-in user is authorized to open `app` from a protected folder. */
export function canOpenProtectedApp(app: ProtectedApp): boolean {
  if (me.value === null) return false;
  if (app === "vault") return levels.value?.vault === true;
  return true;
}

/** Navigates directly to the dedicated app backing a protected folder (non-admin with 0 agents goes to You › Agents to create one). */
export function openProtectedApp(app: ProtectedApp, slide: boolean, empty = false): void {
  const dir = slide ? "down" : null;
  if (app === "vault") go({ place: "vault", name: null }, {}, true, dir, scrolled());
  else if (app === "agents") {
    if (empty && levels.value?.vault !== true) go({ place: "you", agent: null }, {}, true, dir, scrolled());
    else go({ place: "activity", tab: "agents", id: null }, {}, true, dir, scrolled());
  } else go({ place: "waiting", id: null }, {}, true, dir, scrolled());
}

/** Navigates directly to a specific locked item inside its dedicated app (FL4). */
export function openProtectedItem(app: ProtectedApp, item: ProtectedItem, slide: boolean): void {
  const dir = slide ? "down" : null;
  if (app === "vault") go({ place: "vault", name: item.name }, {}, true, dir, scrolled());
  else if (app === "agents") go({ place: "activity", tab: "agents", id: item.id }, {}, true, dir, scrolled());
  else go({ place: "waiting", id: item.id }, {}, true, dir, scrolled());
}

/** FL3, FL4: fetches `GET /api/v1/protected/:id/children` with cursor pagination and passive LV6 refresh. */
export function useProtectedChildren(
  folderId: string | null,
  expectedApp: ProtectedApp | null,
  paneRef: RefObject<HTMLDivElement | null>,
  onEmptyFocus?: () => void,
): { listed: ProtectedListed; loadMore: () => Promise<void> } {
  const syncDeniedVault = () => {
    if (expectedApp === "vault" && levels.value !== null && levels.value.vault) {
      levels.value = { ...levels.value, vault: false };
    }
  };
  const [state, setState] = useState<{ of: string | null; listed: ProtectedListed }>({ of: folderId, listed: null });
  const stateRef = useRef(state);
  stateRef.current = state;
  const pagesRef = useRef(1);
  const loadingMoreRef = useRef(false);
  const loadMoreSeqRef = useRef(0);
  const genRef = useRef(0);
  const emptyFocusRef = useRef(onEmptyFocus);
  emptyFocusRef.current = onEmptyFocus;
  const attempt = tries.value;

  useEffect(() => {
    const gen = ++genRef.current;
    pagesRef.current = 1;
    loadingMoreRef.current = false;
    loadMoreSeqRef.current++;
    setState({ of: folderId, listed: null });
    if (folderId === null) return;
    let gone = false;
    void api<ProtectedPageResponse>(`/api/v1/protected/${encodeURIComponent(folderId)}/children`).then(answer => {
      if (gone || genRef.current !== gen) return;
      if (answer.status === 404) {
        syncDeniedVault();
        setState({ of: folderId, listed: { denied: true } });
        return;
      }
      setState({
        of: folderId,
        listed:
          answer.ok && answer.data !== null
            ? { app: answer.data.app, items: answer.data.items, next: answer.data.next, loadingMore: false, moreError: null }
            : { failed: said(answer.data?.error), retryable: isRetryableStatus(answer.status) },
      });
    });

    const unsub = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !ev.asks && !ev.activity && !(ev.atoms?.includes(folderId) ?? false)) return;
      scheduleRefresh(`protected:${folderId}`, async () => {
        if (gone || genRef.current !== gen || loadingMoreRef.current) return;
        const seq = loadMoreSeqRef.current;
        const targetPages = Math.max(1, Math.min(MAX_REFRESH_PAGES, pagesRef.current));
        const collected: ProtectedItem[] = [];
        const seen = new Set<string>();
        let cursor: string | null = null;
        let nextCursor: string | null = null;
        let app: ProtectedApp | null = null;
        let pagesRead = 0;
        for (let page = 0; page < targetPages; page++) {
          const url: string =
            cursor === null
              ? `/api/v1/protected/${encodeURIComponent(folderId)}/children`
              : `/api/v1/protected/${encodeURIComponent(folderId)}/children?after=${encodeURIComponent(cursor)}`;
          const answer = await api<ProtectedPageResponse>(url, { passive: true });
          if (gone || genRef.current !== gen) return;
          if (answer.status === 404) {
            syncDeniedVault();
            setState(prev => (prev.of === folderId ? { of: folderId, listed: { denied: true } } : prev));
            return;
          }
          if (!answer.ok || answer.data === null) return;
          app = answer.data.app;
          pagesRead++;
          for (const item of answer.data.items) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              collected.push(item);
            }
          }
          nextCursor = answer.data.next;
          if (nextCursor === null) break;
          cursor = nextCursor;
        }
        if (app === null || gone || genRef.current !== gen || loadingMoreRef.current || loadMoreSeqRef.current !== seq) return;
        pagesRef.current = Math.max(1, pagesRead);
        const container = paneRef.current;
        const focusedMore =
          nextCursor === null &&
          container !== null &&
          document.activeElement instanceof HTMLElement &&
          container.querySelector(".atoms-more")?.contains(document.activeElement) === true;
        setState(prev =>
          prev.of === folderId
            ? { of: folderId, listed: { app, items: collected, next: nextCursor, loadingMore: false, moreError: null } }
            : prev,
        );
        if (focusedMore && container !== null) {
          setTimeout(() => {
            if (genRef.current !== gen || !container.isConnected) return;
            const target = [...container.querySelectorAll<HTMLElement>("[data-live-id]")].at(-1) ?? null;
            if (target !== null && target.isConnected) target.focus({ preventScroll: true });
            else emptyFocusRef.current?.();
          });
        }
      });
    });

    return () => {
      gone = true;
      genRef.current++;
      unsub();
    };
  }, [folderId, attempt]);

  const loadMore = async () => {
    if (folderId === null || loadingMoreRef.current) return;
    const cur = stateRef.current;
    if (cur.of !== folderId || cur.listed === null || !("items" in cur.listed) || cur.listed.next === null) return;
    const cursor = cur.listed.next;
    const gen = genRef.current;
    loadingMoreRef.current = true;
    loadMoreSeqRef.current++;
    setState(prev =>
      prev.of === folderId && prev.listed !== null && "items" in prev.listed
        ? { of: folderId, listed: { ...prev.listed, loadingMore: true, moreError: null } }
        : prev,
    );
    const answer = await api<ProtectedPageResponse>(
      `/api/v1/protected/${encodeURIComponent(folderId)}/children?after=${encodeURIComponent(cursor)}`,
    );
    if (genRef.current !== gen) return;
    loadingMoreRef.current = false;
    if (answer.status === 404) {
      syncDeniedVault();
      const container = paneRef.current;
      const focusStillOnMore =
        container !== null &&
        document.activeElement instanceof HTMLElement &&
        container.querySelector(".atoms-more")?.contains(document.activeElement) === true;
      setState({ of: folderId, listed: { denied: true } });
      if (focusStillOnMore) setTimeout(() => emptyFocusRef.current?.());
      return;
    }
    if (!answer.ok || answer.data === null) {
      setState(prev =>
        prev.of === folderId && prev.listed !== null && "items" in prev.listed
          ? { of: folderId, listed: { ...prev.listed, loadingMore: false, moreError: said(answer.data?.error) } }
          : prev,
      );
      return;
    }
    const container = paneRef.current;
    const focusStillOnMore =
      container !== null &&
      document.activeElement instanceof HTMLElement &&
      container.querySelector(".atoms-more")?.contains(document.activeElement) === true;
    const incoming = answer.data.items;
    const nextCursor = answer.data.next;
    let firstAddedId: string | null = null;
    pagesRef.current = Math.min(MAX_REFRESH_PAGES, pagesRef.current + 1);
    loadMoreSeqRef.current++;
    setState(prev => {
      if (prev.of !== folderId || prev.listed === null || !("items" in prev.listed)) return prev;
      const seen = new Set(prev.listed.items.map(i => i.id));
      const added = incoming.filter(i => !seen.has(i.id));
      firstAddedId = added[0]?.id ?? null;
      return {
        of: folderId,
        listed: {
          ...prev.listed,
          items: [...prev.listed.items, ...added],
          next: nextCursor,
          loadingMore: false,
          moreError: null,
        },
      };
    });
    if (focusStillOnMore && nextCursor === null && container !== null) {
      setTimeout(() => {
        if (genRef.current !== gen || !container.isConnected) return;
        const target =
          (firstAddedId !== null ? container.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(firstAddedId)}"]`) : null) ??
          [...container.querySelectorAll<HTMLElement>("[data-live-id]")].at(-1) ??
          null;
        if (target !== null && target.isConnected) target.focus({ preventScroll: true });
        else emptyFocusRef.current?.();
      });
    }
  };

  return { listed: state.of === folderId ? state.listed : null, loadMore };
}
