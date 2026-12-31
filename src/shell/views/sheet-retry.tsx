// UX5, MK10, MK11: shared retry-wait lifecycle and inline failure line for sheets.
// Holds a repeated failure until at least 400 ms after the press while keeping Escape/Cancel live
// once the server answer is in. Imported only by lazy views and sheets.

import { useEffect, useRef, useState } from "preact/hooks";
import { captureActionPress, type ActionPress, type Failure } from "../changing";
import { RETRY_FAIL_MIN_MS, failNotBefore, nowMs } from "../retry-wait";

export interface SheetRetryRun {
  readonly press: ActionPress;
  gone: () => boolean;
  stop: () => void;
  fail: (failed: Failure) => Promise<boolean>;
  done: () => void;
}

/** Keeps a sheet's repeated-failure wait (400 ms), Escape/Cancel hold state, and height placeholder. */
export function useSheetRetry(onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [holding, setHolding] = useState(false);
  const [heldText, setHeldText] = useState<string | null>(null);
  const [retryLabel, setRetryLabel] = useState(false);
  const [failSeq, setFailSeq] = useState(0);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const close = () => {
    abortRef.current?.abort();
    onClose();
  };

  const reset = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setHolding(false);
    setBusy(false);
    setHeldText(null);
    setRetryLabel(false);
  };

  const clearError = () => {
    setHeldText(null);
    setRetryLabel(false);
  };

  const begin = (isRetry: boolean, prevText?: string | null): SheetRetryRun => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const press = captureActionPress();
    const startedAt = nowMs();
    if (isRetry) setHeldText(prevText ?? null);
    setBusy(true);
    setHolding(false);
    const mine = () => abortRef.current === ac;
    const gone = () => !mountedRef.current || !press.still() || ac.signal.aborted || !mine();
    const stop = () => {
      if (!mountedRef.current || !mine()) return;
      setHolding(false);
      setBusy(false);
      setHeldText(null);
    };
    const fail = async (failed: Failure): Promise<boolean> => {
      if (isRetry && !failed.gone) {
        setHolding(true);
        const show = await failNotBefore(startedAt, RETRY_FAIL_MIN_MS, ac.signal);
        if (!show || gone()) return false;
      } else if (gone()) {
        return false;
      }
      setHolding(false);
      setBusy(false);
      setHeldText(null);
      setRetryLabel(failed.retry === true);
      setFailSeq(n => n + 1);
      return true;
    };
    const done = () => {
      if (!mine()) return;
      setHolding(false);
      setBusy(false);
      setHeldText(null);
      setRetryLabel(false);
    };
    return { press, gone, stop, fail, done };
  };

  return { busy, holding, heldText, retryLabel, failSeq, close, reset, clearError, begin };
}

/** Shows a sheet's failure line as a fresh alert node, or invisibly reserves its height while retrying. */
export function SheetFailure({ text, heldText, seq }: { text: string | null; heldText: string | null; seq: number }) {
  if (text !== null) {
    return (
      <p key={`err-${seq}`} class="sheet-line failure" role="alert">
        {text}
      </p>
    );
  }
  if (heldText !== null) {
    return (
      <p key={`hold-${seq}`} class="sheet-line sheet-line-held" aria-hidden="true">
        {heldText}
      </p>
    );
  }
  return null;
}
