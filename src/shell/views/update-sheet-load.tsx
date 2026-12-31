// SH4, SH22, SC3, DI9: lazy loader for `update-sheet.tsx` opened by a press in Settings or Columns.
// The host owns the open/loading/error state: pressing shows waiting on the pressed button itself,
// failure renders an inline banner next to the button (next press retries), and the sheet mounts
// only once its module has arrived. Uses one single-flight load with one retry when a press joined
// a failing earlier attempt, and discards late results after sign-out.

import { useEffect, useRef, useState } from "preact/hooks";
import { onSignOutClean } from "../announce";
import { RETRY_FAIL_MIN_MS, failNotBefore, nowMs } from "../retry-wait";
import { classifyChunkFailure, updateReloadNeeded } from "../stale-build";
import { me, sheetOpener } from "../state";
import { ensureCss } from "../ui/css";
import sheetCss from "../ui/sheet.css" with { type: "file" };
import { said } from "../words";
import proofFieldsCss from "./proof-fields.css" with { type: "file" };

const UPDATE_SHEET_FAILED_MESSAGE = "Something didn’t load. Try again.";
const WAIT_MS = 100;

export type UpdateSheetModule = typeof import("./update-sheet");
export type UpdateSheetLoadResult =
  | UpdateSheetModule
  | { failed: { text: string; retry: true } }
  | { updated: true }
  | { signedOut: true };

let cached: UpdateSheetModule | null = null;
let loadPromise: Promise<UpdateSheetModule> | null = null;
let signOutGen = 0;

onSignOutClean(() => {
  signOutGen++;
  if (cached === null) loadPromise = null;
});

function ensureUpdateSheetPromise(
  loader: () => Promise<UpdateSheetModule> = () =>
    Promise.all([import("./update-sheet"), ensureCss(sheetCss, proofFieldsCss)]).then(([mod]) => mod),
): { promise: Promise<UpdateSheetModule>; joined: boolean } {
  if (cached !== null) return { promise: Promise.resolve(cached), joined: false };
  if (loadPromise !== null) return { promise: loadPromise, joined: true };
  const created = loader().then(
    mod => {
      if (loadPromise === created) cached = mod;
      return mod;
    },
    err => {
      if (loadPromise === created) loadPromise = null;
      throw err;
    },
  );
  loadPromise = created;
  return { promise: created, joined: false };
}

/** Loads `update-sheet.tsx`, retrying once when a non-silent press joined a failing earlier load. */
export async function loadUpdateSheet(opts?: {
  silent?: boolean;
  loader?: () => Promise<UpdateSheetModule>;
  classify?: typeof classifyChunkFailure;
}): Promise<UpdateSheetLoadResult> {
  const pressWho = me.value?.id ?? null;
  const pressGen = signOutGen;
  const stillSame = (): boolean => pressWho !== null && pressGen === signOutGen && (me.value?.id ?? null) === pressWho;
  if (!stillSame()) return { signedOut: true };
  if (cached !== null) return cached;
  const silent = opts?.silent === true;
  const runAttempt = async (allowRetry: boolean): Promise<UpdateSheetLoadResult> => {
    const { promise, joined } = ensureUpdateSheetPromise(opts?.loader);
    try {
      const mod = await promise;
      return stillSame() ? mod : { signedOut: true };
    } catch {
      if (!stillSame()) return { signedOut: true };
      if (!silent && joined && allowRetry) return runAttempt(false);
      if (silent) return { failed: { text: UPDATE_SHEET_FAILED_MESSAGE, retry: true } };
      const kind = await (opts?.classify ?? classifyChunkFailure)();
      if (!stillSame()) return { signedOut: true };
      if (kind === "updated") {
        updateReloadNeeded.value = true;
        return { updated: true };
      }
      if (kind === "signed_out") return { signedOut: true };
      if (kind === "offline") return { failed: { text: said("network.failed"), retry: true } };
      return { failed: { text: UPDATE_SHEET_FAILED_MESSAGE, retry: true } };
    }
  };
  return runAttempt(true);
}

/** Resets cached lazy update-sheet state for deterministic unit tests. */
export function resetUpdateSheetLoadForTest(): void {
  signOutGen++;
  cached = null;
  loadPromise = null;
}

/**
 * Host hook for opening `UpdateSheet` lazily on a press:
 * - second press while loading or open does nothing;
 * - failure turns `loading` off so the next press retries, and scrolls the inline banner into view;
 * - clears failure on next press, when `resetKey` changes, and on sign-out;
 * - sets `sheetOpener.current` once right before mounting `<Sheet>` when opened asynchronously.
 */
export function useUpdateSheetOpener(resetKey?: string | null) {
  const [loading, setLoading] = useState(false);
  const [slowLoading, setSlowLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [mod, setMod] = useState<UpdateSheetModule | null>(() => cached);
  const [error, setError] = useState<string | null>(null);
  const bannerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const loadingRef = useRef(false);
  const openRef = useRef(false);
  const errorRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pressGenRef = useRef(0);
  const resetKeyRef = useRef(resetKey);
  if (resetKeyRef.current !== resetKey) {
    resetKeyRef.current = resetKey;
    pressGenRef.current++;
  }
  loadingRef.current = loading;
  openRef.current = open;
  errorRef.current = error;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pressGenRef.current++;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    pressGenRef.current++;
    abortRef.current?.abort();
    setLoading(false);
    setSlowLoading(false);
    setError(null);
  }, [resetKey]);

  useEffect(() => {
    return onSignOutClean(() => {
      pressGenRef.current++;
      abortRef.current?.abort();
      if (!mountedRef.current) return;
      setLoading(false);
      setSlowLoading(false);
      setOpen(false);
      setError(null);
    });
  }, []);

  useEffect(() => {
    if (!loading) {
      setSlowLoading(false);
      return;
    }
    const timer = setTimeout(() => {
      if (mountedRef.current) setSlowLoading(true);
    }, WAIT_MS);
    return () => clearTimeout(timer);
  }, [loading]);

  useEffect(() => {
    if (error === null) return;
    const el = bannerRef.current;
    if (el === null) return;
    el.scrollIntoView({ block: "nearest" });
    const tab = document.querySelector<HTMLElement>(".tab-bar");
    if (tab !== null) {
      const overlap = el.getBoundingClientRect().bottom - tab.getBoundingClientRect().top;
      if (overlap > 0) window.scrollBy({ top: overlap + 12 });
    }
  }, [error]);

  const triggerOpen = (ev?: MouseEvent) => {
    if (loadingRef.current || openRef.current) return;
    const isRetry = errorRef.current !== null;
    const startedAt = nowMs();
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setError(null);
    const opener =
      ev?.currentTarget instanceof HTMLElement
        ? ev.currentTarget
        : typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    if (cached !== null) {
      setMod(() => cached);
      setOpen(true);
      return;
    }
    const startWho = me.value?.id ?? null;
    const startGen = signOutGen;
    const startKey = resetKeyRef.current;
    const myPress = ++pressGenRef.current;
    const stillSame = () =>
      pressGenRef.current === myPress &&
      resetKeyRef.current === startKey &&
      startWho !== null &&
      startGen === signOutGen &&
      (me.value?.id ?? null) === startWho;
    setLoading(true);
    void loadUpdateSheet().then(async res => {
      if (!mountedRef.current || !stillSame()) return;
      if ("signedOut" in res || "updated" in res) {
        setLoading(false);
        return;
      }
      if ("failed" in res) {
        if (isRetry) {
          const show = await failNotBefore(startedAt, RETRY_FAIL_MIN_MS, ac.signal);
          if (!show || !mountedRef.current || !stillSame()) return;
        }
        setLoading(false);
        setError(res.failed.text);
        return;
      }
      setLoading(false);
      if (opener !== null && opener.isConnected) sheetOpener.current = opener;
      setMod(() => res);
      setOpen(true);
    });
  };

  const close = () => {
    setOpen(false);
  };

  return {
    loading,
    slowLoading,
    error,
    bannerRef,
    Sheet: open && mod !== null ? mod.UpdateSheet : null,
    open: triggerOpen,
    close,
  };
}
