// UX5: holds a repeated failure on a retry until at least 400 ms after the press so the
// 100 ms waiting sign is seen before the failure returns as a fresh alert. Successes are
// never held back. Imported only by lazy views and sheets, never by Home's entry chunk.

export const RETRY_FAIL_MIN_MS = 400;

export function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Resolves `true` once `minMs` have elapsed since `startMs`, or `false` immediately if `signal` aborts. */
export function failNotBefore(startMs: number, minMs = RETRY_FAIL_MIN_MS, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  const remain = Math.max(0, minMs - (nowMs() - startMs));
  if (remain === 0) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, remain);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
