// SH4, SH22, UX5: single shared lazy module/view loader with stylesheet loading, failure
// classification, update-reload prompt, and optional frame wrapper so late parts keep the
// view's top bar and way back while waiting and when failing.

import type { ComponentChildren, ComponentType } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { findViewTitle } from "./state";
import { Banner, Waiting } from "./ui/components";
import { ensureCss } from "./ui/css";
import {
  chunkFailureMessage,
  classifyChunkFailure,
  reloadAfterUpdate,
  updateReloadBusy,
  updateReloadError,
  type ChunkFailureKind,
} from "./stale-build";

export type LazyPartComponent<P extends object> = ComponentType<P> & {
  /** Starts loading the module and its stylesheets ahead of mounting (one wait alongside data). */
  preload: () => Promise<void>;
};

export interface LazyPartOptions<P extends object> {
  load: () => Promise<ComponentType<P>>;
  styles?: readonly string[];
  mode?: "quiet" | "unreached";
  onFail?: () => void;
  /** Called on quiet failure so callers can close the overlay and restore focus. */
  onQuietFail?: () => void;
  /** Called after the component resolves and mounts (not called in quiet mode or when framed). */
  onReady?: () => void;
  /** Optional wrapper drawn while waiting and when failed (keeps TopBar, Back, and Pane). */
  frame?: (content: ComponentChildren, props: P, state: "waiting" | "slow" | "failed") => ComponentChildren;
  /** Optional fallback element while waiting (defaults to `<Waiting />`). */
  waiting?: ComponentChildren;
}

export function lazyPart<P extends object>(opts: LazyPartOptions<P>): LazyPartComponent<P> {
  const { load, styles = [], mode, onFail, onQuietFail, onReady, frame, waiting } = opts;
  const quiet = mode === "quiet";
  const unreachedWrap = mode === "unreached";
  let cached: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;

  const ensureLoaded = (): Promise<ComponentType<P>> => {
    if (cached !== null) return Promise.resolve(cached);
    pending ??= Promise.all([load(), ...(styles.length > 0 ? [ensureCss(...styles)] : [])])
      .then(([comp]) => {
        cached = comp;
        return cached;
      })
      .catch(err => {
        pending = null;
        throw err;
      });
    return pending;
  };

  const LazyPart = function LazyPart(props: P) {
    const [Comp, setComp] = useState<ComponentType<P> | null>(() => cached);
    const [failKind, setFailKind] = useState<ChunkFailureKind | null>(null);
    const [slow, setSlow] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const prevRef = useRef<Element | null>(null);
    const retryRef = useRef(false);

    useEffect(() => {
      if (Comp || slow) return;
      const t = setTimeout(() => setSlow(true), 1000);
      return () => clearTimeout(t);
    }, [Comp, slow]);

    useEffect(() => {
      if (cached !== null) {
        if (Comp === null) setComp(() => cached);
        return;
      }
      setFailKind(null);
      let gone = false;
      void ensureLoaded().then(
        loaded => {
          if (!gone) {
            prevRef.current = document.activeElement;
            setComp(() => loaded);
          }
        },
        () => {
          if (gone) return;
          setSlow(true);
          if (onFail !== undefined) {
            onFail();
          } else if (quiet) {
            onQuietFail?.();
            void classifyChunkFailure();
          } else {
            void classifyChunkFailure().then(kind => {
              if (!gone && kind !== "signed_out") setFailKind(kind);
            });
          }
        },
      );
      return () => {
        gone = true;
      };
    }, [attempt]);

    useEffect(() => {
      if (Comp === null || quiet) return;
      onReady?.();
      const prev = prevRef.current;
      const retried = retryRef.current;
      prevRef.current = null;
      retryRef.current = false;
      const cur = document.activeElement;
      const lost = prev !== null && prev !== document.body && prev !== document.documentElement && !prev.isConnected;
      if ((retried || lost) && (cur === null || cur === document.body || cur === document.documentElement)) {
        (findViewTitle() ?? document.querySelector<HTMLElement>(".main .top-bar .back"))?.focus({ preventScroll: true });
      }
    }, [Comp]);

    if (Comp !== null) return <Comp {...props} />;
    if (quiet) return null;
    if (failKind !== null) {
      if (failKind === "updated" && !unreachedWrap) return frame ? frame(null, props, "failed") : null;
      const tone = failKind === "updated" && updateReloadError.value === null ? "info" : "failure";
      const b = (
        <Banner
          tone={tone}
          action={
            failKind === "updated"
              ? { label: updateReloadBusy.value ? "Reloading…" : "Reload", onClick: () => void reloadAfterUpdate() }
              : { label: "Try again", onClick: () => { retryRef.current = true; setAttempt(a => a + 1); } }
          }
        >
          {chunkFailureMessage(failKind)}
        </Banner>
      );
      if (frame) return frame(b, props, "failed");
      return unreachedWrap ? <main class="unreached">{b}</main> : b;
    }
    const w = waiting === undefined ? <Waiting /> : waiting;
    return frame ? frame(w, props, slow ? "slow" : "waiting") : w;
  } as LazyPartComponent<P>;

  LazyPart.preload = () =>
    ensureLoaded().then(
      () => undefined,
      () => undefined,
    );

  return LazyPart;
}
