// SH4, SH22, UX5: single shared lazy module/view loader with stylesheet loading, failure
// classification, update-reload prompt, and optional frame wrapper so late parts keep the
// view's top bar and way back while waiting and when failing.

import type { ComponentChildren, ComponentType } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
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
  frame?: (content: ComponentChildren, props: P) => ComponentChildren;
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
    const [attempt, setAttempt] = useState(0);
    const prevRef = useRef<Element | null>(null);
    const retryRef = useRef(false);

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
      const retry = retryRef.current;
      prevRef.current = null;
      retryRef.current = false;
      const doc = document;
      const cur = doc.activeElement;
      const lost = prev !== null && prev !== doc.body && prev !== doc.documentElement && !prev.isConnected;
      if ((retry || lost) && (cur === null || cur === doc.body || cur === doc.documentElement)) {
        const t =
          doc.querySelector<HTMLElement>(".main .home-title,.main .ask-title,.main .activity-title,.main .vault-title,.main .agent-title,.main .phone-folder-title") ??
          doc.querySelector<HTMLElement>(".main h1.top-bar-title") ??
          doc.querySelector<HTMLElement>(".main .top-bar .back");
        t?.focus({ preventScroll: true });
      }
    }, [Comp]);

    if (Comp !== null) return <Comp {...props} />;
    if (quiet) return null;
    if (failKind !== null) {
      if (failKind === "updated" && !unreachedWrap) return frame !== undefined ? frame(null, props) : null;
      const tone = failKind === "updated" && updateReloadError.value === null ? "info" : "failure";
      const banner = (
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
      if (frame !== undefined) return frame(banner, props);
      return unreachedWrap ? <main class="unreached">{banner}</main> : banner;
    }
    const waitEl = waiting ?? <Waiting />;
    return frame !== undefined ? frame(waitEl, props) : waitEl;
  } as LazyPartComponent<P>;

  LazyPart.preload = () =>
    ensureLoaded().then(
      () => undefined,
      () => undefined,
    );

  return LazyPart;
}
