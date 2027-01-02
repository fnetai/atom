// GR10: lazy Read-mode strip showing the newest visible note that supersedes the open note.
// Kept outside `state.ts` so Home's entry payload stays untouched.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "./address";
import { api } from "./api";
import { plainShown } from "./changing";
import { compensateShownReadScroll } from "./frame-host";
import { onLiveNotice } from "./live";
import { parseRetryAfterMs } from "./retry-after";
import { me } from "./state";
import { DraftBar } from "./ui/draft-bar";

export interface SupersededTarget {
  id: string;
  name: string;
}

const CACHE_TTL_MS = 2_000;
const CACHE_MAX = 200;
const REQUEST_TIMEOUT_MS = 10_000;

interface CacheEntry {
  userId: string;
  target: SupersededTarget | null;
  at: number;
}

const cache = new Map<string, CacheEntry>();

function writeCache(atomId: string, entry: CacheEntry): void {
  cache.delete(atomId);
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(atomId, entry);
}

function stripMdExt(name: string): string {
  return name.length > 3 && name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}
const listeners = new Map<string, Set<(target: SupersededTarget | null) => void>>();

function notify(atomId: string, target: SupersededTarget | null): void {
  const subs = listeners.get(atomId);
  if (subs === undefined) return;
  for (const fn of subs) fn(target);
}

/** Records the newest visible superseding note from Info's `backlinks?kind=supersedes` load. */
export function recordSupersededFromBacklinks(atomId: string, rows: readonly { id: string; name: string }[]): void {
  const userId = me.value?.id;
  if (!userId) return;
  const first = rows[0];
  const target = first && typeof first.id === "string" && first.id !== "" && typeof first.name === "string"
    ? { id: first.id, name: first.name }
    : null;
  writeCache(atomId, { userId, target, at: Date.now() });
  notify(atomId, target);
}

function readCached(atomId: string, userId: string): { hit: true; target: SupersededTarget | null } | { hit: false } {
  const entry = cache.get(atomId);
  if (entry === undefined || entry.userId !== userId) return { hit: false };
  if (Date.now() - entry.at > CACHE_TTL_MS) return { hit: false };
  return { hit: true, target: entry.target };
}

/**
 * Renders `A newer note takes its place: **Title**` + `Open` in Read mode when a visible newer note
 * supersedes `atomId`. Reserves no height while loading or absent, defers appearing while a pointer
 * press is active, and compensates the shown reader iframe's scroll position when it appears.
 */
export function SupersededStrip({ atomId, active }: { atomId: string | null; active: boolean }) {
  const [target, setTarget] = useState<{ atomId: string; value: SupersededTarget } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const shownForRef = useRef<string | null>(null);
  const pressingRef = useRef(false);
  const deferredRef = useRef<{ atomId: string; value: SupersededTarget | null } | null>(null);

  useEffect(() => {
    const flushDeferred = () => {
      pressingRef.current = false;
      const pending = deferredRef.current;
      deferredRef.current = null;
      if (pending === null) return;
      if (pending.value === null) setTarget(cur => (cur?.atomId === pending.atomId ? null : cur));
      else setTarget({ atomId: pending.atomId, value: pending.value });
    };
    const onDown = () => {
      pressingRef.current = true;
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", flushDeferred, true);
    window.addEventListener("pointercancel", flushDeferred, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", flushDeferred, true);
      window.removeEventListener("pointercancel", flushDeferred, true);
    };
  }, []);

  useEffect(() => {
    if (!active || atomId === null) {
      deferredRef.current = null;
      setTarget(null);
      return;
    }
    const userId = me.value?.id ?? null;
    if (userId === null) {
      setTarget(null);
      return;
    }

    const applyTarget = (next: SupersededTarget | null) => {
      if (pressingRef.current) {
        deferredRef.current = { atomId, value: next };
        return;
      }
      if (next === null) setTarget(cur => (cur?.atomId === atomId ? null : cur));
      else setTarget({ atomId, value: next });
    };

    let subs = listeners.get(atomId);
    if (subs === undefined) {
      subs = new Set();
      listeners.set(atomId, subs);
    }
    subs.add(applyTarget);

    let gone = false;
    let activeCtrl: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const load = () => {
      activeCtrl?.abort();
      if (timer !== null) clearTimeout(timer);
      const ctrl = new AbortController();
      activeCtrl = ctrl;
      let timedOut = false;
      timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, REQUEST_TIMEOUT_MS);
      const url = `/api/v1/atoms/${encodeURIComponent(atomId)}/backlinks?kind=supersedes&limit=1`;
      const fetchOnce = () =>
        api<{ backlinks?: Array<{ id?: unknown; name?: unknown }>; wait?: unknown }>(url, {
          passive: true,
          signal: ctrl.signal,
        });
      const finish = (res: Awaited<ReturnType<typeof fetchOnce>>) => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (gone || timedOut || ctrl.signal.aborted || res.aborted || me.value === null || me.value.id !== userId) {
          return;
        }
        if (!res.ok || res.status !== 200 || res.data === null || typeof res.data !== "object") {
          // Silent on failed read: show no strip and no error banner.
          return;
        }
        const first = Array.isArray(res.data.backlinks) ? res.data.backlinks[0] : undefined;
        const next =
          first !== undefined &&
          typeof first.id === "string" &&
          first.id !== "" &&
          typeof first.name === "string"
            ? { id: first.id, name: first.name }
            : null;
        writeCache(atomId, { userId, target: next, at: Date.now() });
        applyTarget(next);
      };
      void fetchOnce().then(res => {
        if (gone || timedOut || ctrl.signal.aborted || res.aborted || me.value === null || me.value.id !== userId) {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          return;
        }
        if (res.status !== 429) {
          finish(res);
          return;
        }
        const waitMs = parseRetryAfterMs(res.retryAfter, res.data?.wait);
        const onAbort = () => clearTimeout(retryTimer);
        const retryTimer = setTimeout(() => {
          ctrl.signal.removeEventListener("abort", onAbort);
          if (gone || timedOut || ctrl.signal.aborted || me.value === null || me.value.id !== userId) return;
          void fetchOnce().then(finish);
        }, waitMs);
        ctrl.signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    const cached = readCached(atomId, userId);
    if (cached.hit) applyTarget(cached.target);
    else {
      setTarget(cur => (cur?.atomId === atomId ? cur : null));
      load();
    }

    const unsubLive = onLiveNotice(ev => {
      if (ev.kind === "reset") {
        cache.clear();
        load();
      } else if (ev.atoms?.includes(atomId)) {
        cache.delete(atomId);
        load();
      }
    });

    return () => {
      gone = true;
      activeCtrl?.abort();
      if (timer !== null) clearTimeout(timer);
      unsubLive();
      const set = listeners.get(atomId);
      if (set !== undefined) {
        set.delete(applyTarget);
        if (set.size === 0) listeners.delete(atomId);
      }
    };
  }, [active, atomId]);

  const activeTarget = active && atomId !== null && target !== null && target.atomId === atomId ? target.value : null;

  useLayoutEffect(() => {
    if (activeTarget === null || atomId === null) {
      shownForRef.current = null;
      return;
    }
    if (shownForRef.current === atomId) return;
    shownForRef.current = atomId;
    const h = wrapRef.current?.getBoundingClientRect().height ?? 0;
    if (h > 0) compensateShownReadScroll(h);
  }, [atomId, activeTarget]);

  if (activeTarget === null) return null;

  return (
    <div ref={wrapRef}>
      <DraftBar
        message={
          <>
            A newer note takes its place: <strong><bdi dir="auto">{plainShown(stripMdExt(activeTarget.name))}</bdi></strong>
          </>
        }
        action={{ label: "Open", onClick: () => go({ place: "atoms", id: activeTarget.id }) }}
      />
    </div>
  );
}
