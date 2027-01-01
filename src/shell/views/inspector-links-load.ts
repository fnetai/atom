// Table-driven loader hook for Inspector links (d6): 350 ms remount debounce, single paint
// with 1 s quiet "Loading links…" hint, 10 s per-request timeout, and single silent 429 retry.

import { useEffect, useRef, useState } from "preact/hooks";
import { api, isRetryableStatus, type Answer } from "../api";
import { onLiveNotice, scheduleRefresh } from "../live";
import {
  cloneBatch,
  emptyBatch,
  LINK_ENDPOINTS,
  LOADING_HINT_MS,
  parseRetryAfterMs,
  PREVIEW_COUNT,
  REMOUNT_WINDOW_MS,
  REQUEST_TIMEOUT_MS,
  SLOT_KEYS,
  SWITCH_DEBOUNCE_MS,
  type ExpandedState,
  type LinksBatchState,
  type SlotKey,
} from "./inspector-links-data";

// Inspector mounts with `key={atom.id}` in Explorer/List/Columns, so switching rows remounts
// InspectorLinks in the same commit. Track the previous unmount to debounce switches while
// keeping a fresh Info open immediate.
let lastUnmountAt = 0;
let lastUnmountedAtomId: string | null = null;

type SlotResult =
  | { kind: "aborted" }
  | { kind: "failed" }
  | { kind: "ok"; items: unknown[]; more: boolean; catchingUp: boolean; loadedAll: boolean };

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchEndpointOnce<T>(url: string, parentSignal: AbortSignal): Promise<Answer<T>> {
  const child = new AbortController();
  let timedOut = false;
  const onParentAbort = () => child.abort();
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    child.abort();
  }, REQUEST_TIMEOUT_MS);
  try {
    const res = await api<T>(url, { passive: true, signal: child.signal });
    if (timedOut && !parentSignal.aborted) {
      return { ok: false, status: 0, data: { error: "network.failed" } as T };
    }
    return res;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

async function fetchEndpointWith429Retry<T>(url: string, signal: AbortSignal): Promise<Answer<T>> {
  const first = await fetchEndpointOnce<T>(url, signal);
  if (first.aborted || first.status !== 429) return first;
  const waitMs = parseRetryAfterMs(first.retryAfter, (first.data as { wait?: unknown } | null)?.wait);
  const waited = await sleepAbortable(waitMs, signal);
  if (!waited) return { ok: false, status: -1, data: null, aborted: true };
  return fetchEndpointOnce<T>(url, signal);
}

async function fetchSlot(key: SlotKey, atomId: string, full: boolean, signal: AbortSignal): Promise<SlotResult> {
  const spec = LINK_ENDPOINTS[key];
  const url = spec.buildUrl(encodeURIComponent(atomId), full);
  const res = await fetchEndpointWith429Retry<unknown>(url, signal);
  if (res.aborted || signal.aborted) return { kind: "aborted" };
  if (res.ok && res.data !== null) {
    const extracted = spec.extract(res.data);
    return {
      kind: "ok",
      items: extracted.items,
      more: extracted.more,
      catchingUp: extracted.catchingUp,
      loadedAll: spec.allAtOnce || full || (!extracted.more && extracted.items.length <= PREVIEW_COUNT),
    };
  }
  if (!res.ok && isRetryableStatus(res.status)) return { kind: "failed" };
  return { kind: "ok", items: [], more: false, catchingUp: false, loadedAll: true };
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function applySlotResult(batch: LinksBatchState, key: SlotKey, res: Exclude<SlotResult, { kind: "aborted" }>): void {
  const slot = batch[key];
  if (res.kind === "ok") {
    slot.status = "ok";
    slot.items = res.items as never[];
    slot.more = res.more;
    slot.catchingUp = res.catchingUp;
    slot.loadedAll = res.loadedAll;
  } else {
    slot.status = "failed";
  }
}

export interface UseInspectorLinksResult {
  view: LinksBatchState | null;
  expanded: ExpandedState;
  pendingFocusSection: SlotKey | null;
  clearPendingFocus: () => void;
  retryMissing: () => void;
  expandSection: (key: SlotKey) => void;
  collapseSection: (key: SlotKey) => void;
}

export function useInspectorLinks(atomId: string): UseInspectorLinksResult {
  const [view, setView] = useState<LinksBatchState | null>(null);
  const [expanded, setExpanded] = useState<ExpandedState>({
    atomId,
    links: false,
    backlinks: false,
    related: false,
  });

  const activeAtomRef = useRef(atomId);
  const genRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controllersRef = useRef<Partial<Record<SlotKey, AbortController>>>({});
  const expandControllersRef = useRef<Partial<Record<"backlinks" | "related", AbortController>>>({});
  const batchRef = useRef<LinksBatchState | null>(null);
  const pendingFocusRef = useRef<{ atomId: string; section: SlotKey } | null>(null);

  activeAtomRef.current = atomId;
  const curExpanded: ExpandedState =
    expanded.atomId === atomId ? expanded : { atomId, links: false, backlinks: false, related: false };
  const expandedRef = useRef(curExpanded);
  expandedRef.current = curExpanded;

  const clearDebounce = () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };

  const clearLoadingTimer = () => {
    if (loadingTimerRef.current !== null) {
      clearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    }
  };

  const abortSlots = (keys: readonly SlotKey[]) => {
    for (const key of keys) {
      controllersRef.current[key]?.abort();
      delete controllersRef.current[key];
    }
  };

  const abortExpands = () => {
    for (const key of ["backlinks", "related"] as const) {
      expandControllersRef.current[key]?.abort();
      delete expandControllersRef.current[key];
    }
  };

  const commitBatch = (b: LinksBatchState) => {
    if (activeAtomRef.current === b.atomId) setView(cloneBatch(b));
  };

  const armLoadingHintTimer = (targetId: string, gen: number) => {
    clearLoadingTimer();
    loadingTimerRef.current = setTimeout(() => {
      loadingTimerRef.current = null;
      const b = batchRef.current;
      if (b === null || b.atomId !== targetId || genRef.current !== gen || b.committed) return;
      b.loadingHint = true;
      commitBatch(b);
    }, LOADING_HINT_MS);
  };

  const fetchSlots = (
    targetId: string,
    keys: readonly SlotKey[],
    opts: { fresh: boolean; preserveExpanded?: boolean },
  ) => {
    const gen = opts.fresh ? ++genRef.current : genRef.current;
    if (opts.fresh) {
      abortSlots(SLOT_KEYS);
      abortExpands();
      batchRef.current = emptyBatch(targetId);
    }
    const b = batchRef.current;
    if (b === null || b.atomId !== targetId) return;

    const useExpanded = opts.preserveExpanded === true && expandedRef.current.atomId === targetId;
    if (opts.fresh) armLoadingHintTimer(targetId, gen);

    for (const key of keys) {
      controllersRef.current[key]?.abort();
      const ctrl = new AbortController();
      controllersRef.current[key] = ctrl;
      const slot = b[key];
      slot.status = "pending";
      if (opts.fresh) {
        slot.expandFailed = false;
        slot.expandPending = false;
      }
      const wantAll = useExpanded && (expandedRef.current[key] || slot.loadedAll);
      void fetchSlot(key, targetId, wantAll, ctrl.signal).then(res => {
        if (res.kind === "aborted" || ctrl.signal.aborted) return;
        if (activeAtomRef.current !== targetId || genRef.current !== gen) return;
        const cur = batchRef.current;
        if (cur === null || cur.atomId !== targetId) return;
        delete controllersRef.current[key];
        applySlotResult(cur, key, res);
        const stillPending = SLOT_KEYS.some(k => cur[k].status === "pending");
        if (!stillPending) {
          clearLoadingTimer();
          cur.loadingHint = false;
          cur.committed = true;
          commitBatch(cur);
        } else if (cur.committed) {
          commitBatch(cur);
        }
      });
    }

    if (!opts.fresh) commitBatch(b);
  };

  useEffect(() => {
    clearDebounce();
    clearLoadingTimer();
    abortSlots(SLOT_KEYS);
    abortExpands();
    genRef.current += 1;
    batchRef.current = null;
    pendingFocusRef.current = null;

    const isSwitch =
      lastUnmountedAtomId !== null && nowMs() - lastUnmountAt < REMOUNT_WINDOW_MS && atomId !== lastUnmountedAtomId;

    const start = () => {
      if (activeAtomRef.current !== atomId) return;
      fetchSlots(atomId, SLOT_KEYS, { fresh: true });
    };

    if (!isSwitch) start();
    else {
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        start();
      }, SWITCH_DEBOUNCE_MS);
    }

    const unsub = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !(ev.atoms?.includes(atomId) ?? false)) return;
      scheduleRefresh(`inspector-links:${atomId}`, async () => {
        const cur = batchRef.current;
        if (activeAtomRef.current !== atomId || cur === null || cur.atomId !== atomId) return;
        fetchSlots(atomId, SLOT_KEYS, { fresh: false, preserveExpanded: true });
      });
    });

    return () => {
      lastUnmountAt = nowMs();
      lastUnmountedAtomId = atomId;
      clearDebounce();
      clearLoadingTimer();
      abortSlots(SLOT_KEYS);
      abortExpands();
      unsub();
    };
  }, [atomId]);

  const retryMissing = () => {
    const b = batchRef.current;
    if (b === null || b.atomId !== atomId) {
      fetchSlots(atomId, SLOT_KEYS, { fresh: true });
      return;
    }
    const missing = SLOT_KEYS.filter(key => b[key].status === "failed");
    if (missing.length === 0) return;
    fetchSlots(atomId, missing, { fresh: false, preserveExpanded: true });
  };

  const expandSection = (key: SlotKey) => {
    const b = batchRef.current;
    if (b === null || b.atomId !== atomId) return;
    const slot = b[key];
    if (key === "links" || slot.loadedAll || (!slot.more && slot.items.length <= PREVIEW_COUNT)) {
      pendingFocusRef.current = { atomId, section: key };
      setExpanded({ ...curExpanded, atomId, [key]: true });
      return;
    }
    if (slot.expandPending) return;
    expandControllersRef.current[key]?.abort();
    const ctrl = new AbortController();
    expandControllersRef.current[key] = ctrl;
    slot.expandPending = true;
    slot.expandFailed = false;
    commitBatch(b);

    void fetchSlot(key, atomId, true, ctrl.signal).then(res => {
      if (res.kind === "aborted" || ctrl.signal.aborted || activeAtomRef.current !== atomId) return;
      const cur = batchRef.current;
      if (cur === null || cur.atomId !== atomId) return;
      delete expandControllersRef.current[key];
      const target = cur[key];
      target.expandPending = false;
      if (res.kind === "ok") {
        applySlotResult(cur, key, res);
        target.expandFailed = false;
        pendingFocusRef.current = { atomId, section: key };
        commitBatch(cur);
        setExpanded(prev => {
          const base = prev.atomId === atomId ? prev : { atomId, links: false, backlinks: false, related: false };
          return { ...base, atomId, [key]: true };
        });
      } else {
        target.expandFailed = true;
        commitBatch(cur);
      }
    });
  };

  const collapseSection = (key: SlotKey) => {
    pendingFocusRef.current = null;
    setExpanded({ ...curExpanded, atomId, [key]: false });
  };

  const pendingFocusSection =
    pendingFocusRef.current !== null && pendingFocusRef.current.atomId === atomId
      ? pendingFocusRef.current.section
      : null;

  return {
    view: view !== null && view.atomId === atomId ? view : null,
    expanded: curExpanded,
    pendingFocusSection,
    clearPendingFocus: () => {
      pendingFocusRef.current = null;
    },
    retryMissing,
    expandSection,
    collapseSection,
  };
}
