// Shared folder-page stepper for both Move sheets (MK6): reads up to 10 light pages per press
// until finding at least one readable folder or reaching the end, and surfaces failures for retry.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { api, isRetryableStatus } from "../api";
import { isFolder, readable } from "../kinds";
import type { AtomSeen } from "../state";
import { said } from "../words";

const MOVE_STEP_PAGES = 10;

interface FolderPageState {
  of: string | null;
  atoms: AtomSeen[];
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  retryable: boolean;
  tries: number;
  /** The request this answer came with. */
  done: number;
}

const EMPTY_STATE: FolderPageState = {
  of: null,
  atoms: [],
  cursor: null,
  hasMore: false,
  loading: false,
  loadingMore: false,
  error: null,
  retryable: false,
  tries: 0,
  done: 0,
};

export function useFolderPages(folderId: string | null) {
  const [state, setState] = useState<FolderPageState>(EMPTY_STATE);
  const reqGen = useRef(0);
  const pendingMoreRef = useRef<{ count: number; gen: number } | null>(null);

  const run = useCallback(async (id: string, startCursor: string | null, existing: AtomSeen[], keepError: string | null = null, keepRetryable = false) => {
    const gen = ++reqGen.current;
    const isInitial = keepError === null && existing.length === 0 && startCursor === null;
    setState(prev => ({
      of: id,
      atoms: existing,
      cursor: startCursor,
      hasMore: startCursor !== null,
      loading: isInitial,
      loadingMore: !isInitial,
      error: keepError,
      retryable: keepError !== null ? keepRetryable : false,
      tries: prev.of === id ? prev.tries : 0,
      done: prev.done,
    }));

    const collected = [...existing];
    const seen = new Set(existing.map(a => a.id));
    let cursor = startCursor;
    let hasMore = startCursor !== null;
    let error: string | null = null;
    let retryable = false;

    for (let step = 0; step < MOVE_STEP_PAGES; step++) {
      const query = cursor === null ? "?fields=light" : `?fields=light&after=${encodeURIComponent(cursor)}`;
      const ans = await api<{ atoms?: AtomSeen[]; next?: string | null; error?: string }>(
        `/api/v1/atoms/${encodeURIComponent(id)}/children${query}`,
      );
      if (gen !== reqGen.current) return;
      if (!ans.ok || ans.data === null || !Array.isArray(ans.data.atoms)) {
        error = said(ans.data?.error);
        retryable = isRetryableStatus(ans.status);
        hasMore = cursor !== null;
        break;
      }
      for (const item of ans.data.atoms) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          collected.push(item);
        }
      }
      cursor = ans.data.next ?? null;
      hasMore = cursor !== null;
      if (collected.slice(existing.length).some(a => isFolder(a) && readable(a)) || cursor === null) break;
    }

    if (gen !== reqGen.current) return;
    setState(prev => ({
      of: id,
      atoms: collected,
      cursor,
      hasMore,
      loading: false,
      loadingMore: false,
      error,
      retryable,
      tries: keepError !== null && error !== null ? (prev.of === id ? prev.tries + 1 : 1) : (prev.of === id ? prev.tries : 0),
      done: gen,
    }));
  }, []);

  useEffect(() => {
    pendingMoreRef.current = null;
    if (folderId === null) {
      reqGen.current++;
      setState(EMPTY_STATE);
      return;
    }
    void run(folderId, null, []);
    return () => {
      reqGen.current++;
    };
  }, [folderId, run]);

  const loadMore = useCallback(() => {
    if (folderId === null || state.of !== folderId || state.loading || state.loadingMore || state.cursor === null) return;
    pendingMoreRef.current = { count: state.atoms.filter(a => isFolder(a) && readable(a)).length, gen: reqGen.current + 1 };
    void run(folderId, state.cursor, state.atoms);
  }, [folderId, state, run]);

  const retry = useCallback(() => {
    if (folderId === null || state.of !== folderId || state.loading || state.loadingMore) return;
    pendingMoreRef.current = { count: state.atoms.filter(a => isFolder(a) && readable(a)).length, gen: reqGen.current + 1 };
    void run(folderId, state.cursor, state.atoms, state.error, state.retryable);
  }, [folderId, state, run]);

  const active = folderId !== null && state.of === folderId;
  const folders = active && !state.loading ? state.atoms.filter(a => isFolder(a) && readable(a)) : null;
  const loadingMore = active && state.loadingMore;
  const hasMore = active && state.hasMore;
  const error = active ? state.error : null;

  // MK6: when Load more unmounts on the final page, move focus from body/more to the first new row or heading.
  // Only the answer to that very press settles it: the effect of an earlier drawing can run after the press.
  useEffect(() => {
    const pending = pendingMoreRef.current;
    if (pending === null || state.done !== pending.gen) return;
    pendingMoreRef.current = null;
    if (hasMore || error !== null) return;
    const ae = document.activeElement;
    if (ae === document.body || ae === null || !ae.isConnected || ae.closest("dialog[open] .atoms-more")) {
      const count = folders?.length ?? 0;
      const rows = document.querySelectorAll<HTMLButtonElement>("dialog[open] .row");
      const target = count > pending.count ? rows[pending.count] : document.querySelector<HTMLElement>("dialog[open] .move-heading");
      target?.focus();
    }
  }, [state.done]);

  return {
    folders,
    loading: folderId !== null && (!active || state.loading),
    loadingMore,
    hasMore,
    error,
    retryable: active && state.retryable,
    tries: active ? state.tries : 0,
    loadMore,
    retry,
  };
}
