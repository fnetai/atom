// GR4, GR5, GR6 (d6): lazily loaded relations panel mounted below "More" in the Inspector.
// Mount position guarantees zero vertical shift for controls above when answers arrive.

import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { addressOf, go } from "../address";

type EdgeKind = "link" | "ref" | "trigger";
import { api, isRetryableStatus } from "../api";
import { plainShown } from "../changing";
import { onLiveNotice, scheduleRefresh } from "../live";
import { Button, Section } from "../ui/components";
import { saidWhen } from "../when";

export interface InspectorLinksProps {
  atomId: string;
}

interface OutgoingLinkRow {
  key: string;
  id: string;
  name: string;
  path: string[];
  kind: EdgeKind;
}

interface BacklinkRow {
  id: string;
  name: string;
  path: string[];
  names: string[];
  kind: EdgeKind;
  updated_at: string;
}

interface RelatedRow {
  id: string;
  name: string;
  path: string[];
  names: string[];
  why: string;
  via?: { id: string; name: string; why: string };
}

interface OutgoingPayload {
  links: OutgoingLinkRow[];
  more: boolean;
  catching_up?: true;
}

interface BacklinksPayload {
  backlinks: BacklinkRow[];
  more: boolean;
  catching_up?: true;
}

interface RelatedPayload {
  related: RelatedRow[];
  more: boolean;
  catching_up?: true;
}

type SlotKey = "links" | "backlinks" | "related";
type SlotStatus = "idle" | "pending" | "ok" | "failed";

interface SlotState<T> {
  status: SlotStatus;
  items: T[];
  more: boolean;
  catchingUp: boolean;
  loadedAll: boolean;
  expandFailed: boolean;
  expandPending: boolean;
}

interface LinksBatchState {
  atomId: string;
  committed: boolean;
  timedOut: boolean;
  links: SlotState<OutgoingLinkRow>;
  backlinks: SlotState<BacklinkRow>;
  related: SlotState<RelatedRow>;
}

const PREVIEW_COUNT = 5;
const SWITCH_DEBOUNCE_MS = 350;
const REMOUNT_WINDOW_MS = 50;
const SETTLE_WAIT_MS = 1000;
const BACKLINKS_PREVIEW_LIMIT = 6;
const BACKLINKS_ALL_LIMIT = 100;
const RELATED_PREVIEW_LIMIT = 6;
const RELATED_ALL_LIMIT = 50;

// Inspector mounts with `key={atom.id}` in Explorer/List/Columns, so switching rows remounts
// InspectorLinks in the same commit. Track the previous unmount timestamp to debounce switches
// while keeping a fresh Info open immediate.
let lastUnmountAt = 0;
let lastUnmountedAtomId: string | null = null;

const KIND_PRIORITY: Record<EdgeKind, number> = {
  link: 0,
  ref: 1,
  trigger: 2,
};

function emptySlot<T>(): SlotState<T> {
  return {
    status: "idle",
    items: [],
    more: false,
    catchingUp: false,
    loadedAll: false,
    expandFailed: false,
    expandPending: false,
  };
}

function emptyBatch(atomId: string): LinksBatchState {
  return {
    atomId,
    committed: false,
    timedOut: false,
    links: emptySlot<OutgoingLinkRow>(),
    backlinks: emptySlot<BacklinkRow>(),
    related: emptySlot<RelatedRow>(),
  };
}

function cloneBatch(b: LinksBatchState): LinksBatchState {
  return {
    atomId: b.atomId,
    committed: b.committed,
    timedOut: b.timedOut,
    links: { ...b.links },
    backlinks: { ...b.backlinks },
    related: { ...b.related },
  };
}

function dedupeOutgoing(rows: readonly OutgoingLinkRow[]): OutgoingLinkRow[] {
  const bestById = new Map<string, { row: OutgoingLinkRow; index: number }>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const prev = bestById.get(row.id);
    if (prev === undefined) {
      bestById.set(row.id, { row, index: i });
    } else if (KIND_PRIORITY[row.kind] < KIND_PRIORITY[prev.row.kind]) {
      bestById.set(row.id, { row, index: prev.index });
    }
  }
  return [...bestById.values()].sort((a, b) => a.index - b.index).map(entry => entry.row);
}

function duplicateNames(rows: readonly { name: string }[]): Set<string> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  }
  const dupes = new Set<string>();
  for (const [name, count] of counts) {
    if (count > 1) dupes.add(name);
  }
  return dupes;
}

function joinDetail(parts: readonly ComponentChildren[]): ComponentChildren | null {
  const kept = parts.filter(part => part !== null && part !== undefined && part !== false && part !== "");
  if (kept.length === 0) return null;
  return kept.map((part, idx) => (
    <>
      {idx > 0 ? " · " : null}
      {part}
    </>
  ));
}

function parentNameOf(names: readonly string[]): string | null {
  const parent = names.at(-2);
  return typeof parent === "string" && parent !== "" ? parent : null;
}

function navigateToAtom(ev: MouseEvent, id: string): void {
  if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  ev.preventDefault();
  go({ place: "atoms", id });
}

function LinksRowItem({
  id,
  name,
  detail,
  rowRef,
}: {
  id: string;
  name: string;
  detail: ComponentChildren | null;
  rowRef?: (el: HTMLAnchorElement | null) => void;
}) {
  return (
    <li class="links-item">
      <a
        ref={rowRef}
        class="links-row"
        href={addressOf({ place: "atoms", id })}
        onClick={ev => navigateToAtom(ev, id)}
      >
        <span class="links-row-name">
          <bdi dir="auto">{plainShown(name)}</bdi>
        </span>
        {detail !== null ? <span class="links-row-detail">{detail}</span> : null}
      </a>
    </li>
  );
}

export function InspectorLinks({ atomId }: InspectorLinksProps) {
  const [view, setView] = useState<LinksBatchState | null>(null);
  const [expanded, setExpanded] = useState<{ atomId: string; links: boolean; backlinks: boolean; related: boolean }>({
    atomId,
    links: false,
    backlinks: false,
    related: false,
  });

  const activeAtomRef = useRef(atomId);
  const genRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controllersRef = useRef<Partial<Record<SlotKey, AbortController>>>({});
  const expandControllersRef = useRef<Partial<Record<"backlinks" | "related", AbortController>>>({});
  const batchRef = useRef<LinksBatchState | null>(null);
  const expandedRef = useRef(expanded);
  const pendingFocusRef = useRef<{ atomId: string; section: SlotKey } | null>(null);
  const rowRefs = useRef<Record<SlotKey, Array<HTMLAnchorElement | null>>>({
    links: [],
    backlinks: [],
    related: [],
  });

  activeAtomRef.current = atomId;
  const curExpanded =
    expanded.atomId === atomId ? expanded : { atomId, links: false, backlinks: false, related: false };
  expandedRef.current = curExpanded;

  const clearDebounce = () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };

  const clearSettle = () => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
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
    if (activeAtomRef.current !== b.atomId) return;
    setView(cloneBatch(b));
  };

  const armSettleTimer = (targetId: string, gen: number) => {
    clearSettle();
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      const b = batchRef.current;
      if (b === null || b.atomId !== targetId || genRef.current !== gen) return;
      const anyPending = b.links.status === "pending" || b.backlinks.status === "pending" || b.related.status === "pending";
      if (!b.committed || anyPending) {
        b.committed = true;
        b.timedOut = anyPending || b.timedOut;
        commitBatch(b);
      }
    }, SETTLE_WAIT_MS);
  };

  const fetchSlots = (
    targetId: string,
    keys: readonly SlotKey[],
    opts: { fresh: boolean; preserveExpanded?: boolean },
  ) => {
    const gen = opts.fresh ? ++genRef.current : genRef.current;
    if (opts.fresh) {
      abortSlots(["links", "backlinks", "related"]);
      abortExpands();
      batchRef.current = emptyBatch(targetId);
    }
    const b = batchRef.current;
    if (b === null || b.atomId !== targetId) return;

    if (opts.fresh) {
      b.committed = false;
      b.timedOut = false;
    } else {
      b.timedOut = false;
    }

    const useExpanded = opts.preserveExpanded === true && expandedRef.current.atomId === targetId;
    const encoded = encodeURIComponent(targetId);

    for (const key of keys) {
      controllersRef.current[key]?.abort();
      const ctrl = new AbortController();
      controllersRef.current[key] = ctrl;
      b[key].status = "pending";
      if (opts.fresh) {
        b[key].expandFailed = false;
        b[key].expandPending = false;
      }

      const finish = (apply: () => void) => {
        if (ctrl.signal.aborted || activeAtomRef.current !== targetId || genRef.current !== gen) return;
        const cur = batchRef.current;
        if (cur === null || cur.atomId !== targetId) return;
        delete controllersRef.current[key];
        apply();
        const stillPending =
          cur.links.status === "pending" || cur.backlinks.status === "pending" || cur.related.status === "pending";
        if (!cur.committed) {
          if (!stillPending) {
            clearSettle();
            cur.committed = true;
            cur.timedOut = false;
            commitBatch(cur);
          }
        } else {
          if (!stillPending) {
            clearSettle();
            cur.timedOut = false;
          }
          commitBatch(cur);
        }
      };

      if (key === "links") {
        void api<OutgoingPayload>(`/api/v1/atoms/${encoded}/links`, { passive: true, signal: ctrl.signal }).then(res => {
          if (res.aborted) return;
          finish(() => {
            if (res.ok && res.data !== null) {
              b.links.status = "ok";
              b.links.items = dedupeOutgoing(res.data.links ?? []);
              b.links.more = Boolean(res.data.more);
              b.links.catchingUp = Boolean(res.data.catching_up);
              b.links.loadedAll = true;
            } else if (!res.ok && isRetryableStatus(res.status)) {
              b.links.status = "failed";
            } else {
              b.links.status = "ok";
              b.links.items = [];
              b.links.more = false;
              b.links.catchingUp = false;
              b.links.loadedAll = true;
            }
          });
        });
      } else if (key === "backlinks") {
        const wantAll = useExpanded && (expandedRef.current.backlinks || b.backlinks.loadedAll);
        const limit = wantAll ? BACKLINKS_ALL_LIMIT : BACKLINKS_PREVIEW_LIMIT;
        void api<BacklinksPayload>(`/api/v1/atoms/${encoded}/backlinks?limit=${limit}`, {
          passive: true,
          signal: ctrl.signal,
        }).then(res => {
          if (res.aborted) return;
          finish(() => {
            if (res.ok && res.data !== null) {
              b.backlinks.status = "ok";
              b.backlinks.items = res.data.backlinks ?? [];
              b.backlinks.more = Boolean(res.data.more);
              b.backlinks.catchingUp = Boolean(res.data.catching_up);
              b.backlinks.loadedAll = wantAll || (!res.data.more && (res.data.backlinks?.length ?? 0) <= PREVIEW_COUNT);
            } else if (!res.ok && isRetryableStatus(res.status)) {
              b.backlinks.status = "failed";
            } else {
              b.backlinks.status = "ok";
              b.backlinks.items = [];
              b.backlinks.more = false;
              b.backlinks.catchingUp = false;
              b.backlinks.loadedAll = true;
            }
          });
        });
      } else {
        const wantAll = useExpanded && (expandedRef.current.related || b.related.loadedAll);
        const limit = wantAll ? RELATED_ALL_LIMIT : RELATED_PREVIEW_LIMIT;
        void api<RelatedPayload>(`/api/v1/atoms/${encoded}/related?beyond=true&limit=${limit}`, {
          passive: true,
          signal: ctrl.signal,
        }).then(res => {
          if (res.aborted) return;
          finish(() => {
            if (res.ok && res.data !== null) {
              b.related.status = "ok";
              b.related.items = res.data.related ?? [];
              b.related.more = Boolean(res.data.more);
              b.related.catchingUp = Boolean(res.data.catching_up);
              b.related.loadedAll = wantAll || (!res.data.more && (res.data.related?.length ?? 0) <= PREVIEW_COUNT);
            } else if (!res.ok && isRetryableStatus(res.status)) {
              b.related.status = "failed";
            } else {
              b.related.status = "ok";
              b.related.items = [];
              b.related.more = false;
              b.related.catchingUp = false;
              b.related.loadedAll = true;
            }
          });
        });
      }
    }

    if (opts.fresh || b.committed) {
      armSettleTimer(targetId, gen);
    }
    if (!opts.fresh) {
      commitBatch(b);
    }
  };

  useEffect(() => {
    clearDebounce();
    clearSettle();
    abortSlots(["links", "backlinks", "related"]);
    abortExpands();
    genRef.current += 1;
    batchRef.current = null;
    pendingFocusRef.current = null;
    rowRefs.current = { links: [], backlinks: [], related: [] };

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const isSwitch =
      lastUnmountedAtomId !== null && now - lastUnmountAt < REMOUNT_WINDOW_MS && atomId !== lastUnmountedAtomId;
    const immediate = !isSwitch;

    const start = () => {
      if (activeAtomRef.current !== atomId) return;
      fetchSlots(atomId, ["links", "backlinks", "related"], { fresh: true });
    };

    if (immediate) {
      start();
    } else {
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
        fetchSlots(atomId, ["links", "backlinks", "related"], { fresh: false, preserveExpanded: true });
      });
    });

    return () => {
      lastUnmountAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      lastUnmountedAtomId = atomId;
      clearDebounce();
      clearSettle();
      abortSlots(["links", "backlinks", "related"]);
      abortExpands();
      unsub();
    };
  }, [atomId]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null || pending.atomId !== atomId) return;
    const isNowOpen = curExpanded[pending.section];
    if (!isNowOpen) return;
    const target = rowRefs.current[pending.section][PREVIEW_COUNT];
    if (target) {
      pendingFocusRef.current = null;
      target.focus({ preventScroll: true });
    }
  }, [atomId, curExpanded.links, curExpanded.backlinks, curExpanded.related, view]);

  const retryMissing = () => {
    const b = batchRef.current;
    if (b === null || b.atomId !== atomId) {
      fetchSlots(atomId, ["links", "backlinks", "related"], { fresh: true });
      return;
    }
    const missing: SlotKey[] = [];
    if (b.links.status !== "ok") missing.push("links");
    if (b.backlinks.status !== "ok") missing.push("backlinks");
    if (b.related.status !== "ok") missing.push("related");
    if (missing.length === 0) return;
    fetchSlots(atomId, missing, { fresh: false, preserveExpanded: true });
  };

  const expandSection = (section: SlotKey) => {
    const b = batchRef.current;
    if (b === null || b.atomId !== atomId) return;
    if (section === "links") {
      pendingFocusRef.current = { atomId, section: "links" };
      setExpanded({ ...curExpanded, atomId, links: true });
      return;
    }
    const slot = b[section];
    if (slot.loadedAll || (!slot.more && slot.items.length <= PREVIEW_COUNT)) {
      pendingFocusRef.current = { atomId, section };
      setExpanded({ ...curExpanded, atomId, [section]: true });
      return;
    }
    if (slot.expandPending) return;
    expandControllersRef.current[section]?.abort();
    const ctrl = new AbortController();
    expandControllersRef.current[section] = ctrl;
    slot.expandPending = true;
    slot.expandFailed = false;
    commitBatch(b);
    const encoded = encodeURIComponent(atomId);
    const url =
      section === "backlinks"
        ? `/api/v1/atoms/${encoded}/backlinks?limit=${BACKLINKS_ALL_LIMIT}`
        : `/api/v1/atoms/${encoded}/related?beyond=true&limit=${RELATED_ALL_LIMIT}`;
    void api<BacklinksPayload | RelatedPayload>(url, { passive: true, signal: ctrl.signal }).then(res => {
      if (res.aborted || ctrl.signal.aborted || activeAtomRef.current !== atomId) return;
      const cur = batchRef.current;
      if (cur === null || cur.atomId !== atomId) return;
      delete expandControllersRef.current[section];
      cur[section].expandPending = false;
      if (res.ok && res.data !== null) {
        if (section === "backlinks") {
          const data = res.data as BacklinksPayload;
          cur.backlinks.items = data.backlinks ?? [];
          cur.backlinks.more = Boolean(data.more);
          cur.backlinks.catchingUp = Boolean(data.catching_up);
        } else {
          const data = res.data as RelatedPayload;
          cur.related.items = data.related ?? [];
          cur.related.more = Boolean(data.more);
          cur.related.catchingUp = Boolean(data.catching_up);
        }
        cur[section].loadedAll = true;
        cur[section].expandFailed = false;
        pendingFocusRef.current = { atomId, section };
        commitBatch(cur);
        setExpanded(prev => {
          const base = prev.atomId === atomId ? prev : { atomId, links: false, backlinks: false, related: false };
          return { ...base, atomId, [section]: true };
        });
      } else if (!res.ok && isRetryableStatus(res.status)) {
        cur[section].expandFailed = true;
        commitBatch(cur);
      } else {
        cur[section].loadedAll = true;
        cur[section].expandFailed = false;
        commitBatch(cur);
      }
    });
  };

  const collapseSection = (section: SlotKey) => {
    pendingFocusRef.current = null;
    setExpanded({ ...curExpanded, atomId, [section]: false });
  };

  const active = view !== null && view.atomId === atomId && view.committed ? view : null;

  const shownLinks = useMemo(() => {
    if (active === null) return [];
    return curExpanded.links ? active.links.items : active.links.items.slice(0, PREVIEW_COUNT);
  }, [active, curExpanded.links]);

  const shownBacklinks = useMemo(() => {
    if (active === null) return [];
    return curExpanded.backlinks ? active.backlinks.items : active.backlinks.items.slice(0, PREVIEW_COUNT);
  }, [active, curExpanded.backlinks]);

  const shownRelated = useMemo(() => {
    if (active === null) return [];
    return curExpanded.related ? active.related.items : active.related.items.slice(0, PREVIEW_COUNT);
  }, [active, curExpanded.related]);

  const backlinkDupes = useMemo(() => duplicateNames(shownBacklinks), [shownBacklinks]);
  const relatedDupes = useMemo(() => duplicateNames(shownRelated), [shownRelated]);

  if (active === null) return null;

  const hasLinksSection = active.links.status === "ok" && active.links.items.length > 0;
  const hasBacklinksSection = active.backlinks.status === "ok" && active.backlinks.items.length > 0;
  const hasRelatedSection = active.related.status === "ok" && active.related.items.length > 0;
  const hasAnySection = hasLinksSection || hasBacklinksSection || hasRelatedSection;

  const catchingUp =
    (active.links.status === "ok" && active.links.catchingUp) ||
    (active.backlinks.status === "ok" && active.backlinks.catchingUp) ||
    (active.related.status === "ok" && active.related.catchingUp);

  const anyFailed =
    active.links.status === "failed" ||
    active.backlinks.status === "failed" ||
    active.related.status === "failed";
  const anyPending =
    active.links.status === "pending" ||
    active.backlinks.status === "pending" ||
    active.related.status === "pending";
  const showMissing = anyFailed || (active.timedOut && anyPending);

  if (!hasAnySection && !catchingUp && !showMissing) return null;

  const linksHeadingId = `inspector-links-to-${atomId}`;
  const backlinksHeadingId = `inspector-linked-from-${atomId}`;
  const relatedHeadingId = `inspector-related-${atomId}`;

  return (
    <div class="inspector-links" data-links-for={atomId}>
      {hasLinksSection ? (
        <Section id={linksHeadingId} title="Links to">
          <ul class="links-list" aria-labelledby={linksHeadingId}>
            {shownLinks.map((item, idx) => (
              <LinksRowItem
                key={item.id}
                id={item.id}
                name={item.name}
                detail={item.kind === "trigger" ? "Triggers" : null}
                rowRef={el => {
                  rowRefs.current.links[idx] = el;
                }}
              />
            ))}
          </ul>
          {active.links.items.length > PREVIEW_COUNT || active.links.more ? (
            <div class="links-more">
              <Button
                kind="quiet"
                expanded={curExpanded.links}
                onClick={() => (curExpanded.links ? collapseSection("links") : expandSection("links"))}
              >
                {curExpanded.links ? "Show fewer" : "Show all"}
              </Button>
            </div>
          ) : null}
          {curExpanded.links && active.links.more ? (
            <p class="links-more-note">More exist than are shown here.</p>
          ) : null}
        </Section>
      ) : null}

      {hasBacklinksSection ? (
        <Section id={backlinksHeadingId} title="Linked from">
          <ul class="links-list" aria-labelledby={backlinksHeadingId}>
            {shownBacklinks.map((item, idx) => {
              const parent = backlinkDupes.has(item.name) ? parentNameOf(item.names) : null;
              const detail = joinDetail([
                item.kind === "trigger" ? "Triggered by" : null,
                parent !== null ? <bdi dir="auto">{plainShown(parent)}</bdi> : null,
                saidWhen(item.updated_at),
              ]);
              return (
                <LinksRowItem
                  key={item.id}
                  id={item.id}
                  name={item.name}
                  detail={detail}
                  rowRef={el => {
                    rowRefs.current.backlinks[idx] = el;
                  }}
                />
              );
            })}
          </ul>
          {active.backlinks.expandFailed ? (
            <div class="links-status-row" role="status">
              <span class="links-status-text">Could not load links.</span>
              <Button kind="quiet" onClick={() => expandSection("backlinks")}>
                Try again
              </Button>
            </div>
          ) : active.backlinks.items.length > PREVIEW_COUNT || active.backlinks.more ? (
            <div class="links-more">
              <Button
                kind="quiet"
                expanded={curExpanded.backlinks}
                onClick={() => (curExpanded.backlinks ? collapseSection("backlinks") : expandSection("backlinks"))}
              >
                {curExpanded.backlinks ? "Show fewer" : "Show all"}
              </Button>
            </div>
          ) : null}
          {curExpanded.backlinks && active.backlinks.more ? (
            <p class="links-more-note">More exist than are shown here.</p>
          ) : null}
        </Section>
      ) : null}

      {hasRelatedSection ? (
        <Section id={relatedHeadingId} title="Related">
          <ul class="links-list" aria-labelledby={relatedHeadingId}>
            {shownRelated.map((item, idx) => {
              const parent = relatedDupes.has(item.name) ? parentNameOf(item.names) : null;
              const detail = joinDetail([
                item.via ? (
                  <>
                    Via <bdi dir="auto">{plainShown(item.via.name)}</bdi>
                  </>
                ) : null,
                parent !== null ? <bdi dir="auto">{plainShown(parent)}</bdi> : null,
              ]);
              return (
                <LinksRowItem
                  key={item.id}
                  id={item.id}
                  name={item.name}
                  detail={detail}
                  rowRef={el => {
                    rowRefs.current.related[idx] = el;
                  }}
                />
              );
            })}
          </ul>
          {active.related.expandFailed ? (
            <div class="links-status-row" role="status">
              <span class="links-status-text">Could not load links.</span>
              <Button kind="quiet" onClick={() => expandSection("related")}>
                Try again
              </Button>
            </div>
          ) : active.related.items.length > PREVIEW_COUNT || active.related.more ? (
            <div class="links-more">
              <Button
                kind="quiet"
                expanded={curExpanded.related}
                onClick={() => (curExpanded.related ? collapseSection("related") : expandSection("related"))}
              >
                {curExpanded.related ? "Show fewer" : "Show all"}
              </Button>
            </div>
          ) : null}
          {curExpanded.related && active.related.more ? (
            <p class="links-more-note">More exist than are shown here.</p>
          ) : null}
        </Section>
      ) : null}

      {catchingUp ? (
        <p class="links-status" role="status">
          Still catching up on older links.
        </p>
      ) : null}

      {showMissing ? (
        <div class="links-status-row" role="status">
          <span class="links-status-text">
            {hasAnySection ? "Some links could not be loaded." : "Could not load links."}
          </span>
          <Button kind="quiet" onClick={retryMissing}>
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}
