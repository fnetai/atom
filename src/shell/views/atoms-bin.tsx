// MK7, UX9: Bin as a place in Atoms (`/atoms/bin`).
// Shows "Your Bin" (`GET /api/v1/me/bin`) and, for administrators when non-empty,
// "From shared places" (`GET /api/v1/bin`). Supports Restore (naming former_shares),
// Delete for good, and per-section Empty Bin with confirmation.

import { useEffect, useRef, useState } from "preact/hooks";
import { nameOrUntitled } from "../../shared/shown";
import { go, up } from "../address";
import { announce, asShown, plainShown } from "../announce";
import { api } from "../api";
import { focusRow } from "../changing";
import { iconKindOf } from "../kinds";
import { nameOf } from "../names";
import { RETRY_FAIL_MIN_MS, failNotBefore, nowMs } from "../retry-wait";
import { me, openFind, type AtomSeen } from "../state";
import { ActionMenu, MoreButton } from "../ui/action-menu";
import { Banner, Button, Pane, Section, TopBar, Waiting } from "../ui/components";
import { Crumbs } from "../ui/crumbs";
import { Empty, EmptyView } from "../ui/empty-view";
import { AtomKindIcon } from "../ui/icons";
import { atomsWide, sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidWhen } from "../when";
import { said } from "../words";

interface BinEntrySeen {
  id: string;
  owner_id: string | null;
  was_owner: string | null;
  by: string | null;
  from_parent: string | null;
  name: string;
  root_id: string;
  root_type: string;
  deleted_at: string;
  expires_at: string;
  atoms: number;
  bytes: number;
  share_count: number;
}

interface BinListResponse {
  entries: BinEntrySeen[];
  next: string | null;
  usage: { entries: number; bytes: number; max_entries: number; max_bytes: number };
  error?: string;
}

interface FormerShareSeen {
  atom_id: string;
  kind: "user" | "group";
  principal_id: string;
  role_id: string;
  principal_name?: string;
  role_name?: string;
}

interface RestoreResponse {
  atom?: AtomSeen;
  atoms?: number;
  moved_to_my_atoms?: boolean;
  renamed?: boolean;
  former_shares?: FormerShareSeen[];
  former_shares_more?: boolean;
  error?: string;
}

type BinScope = "me" | "admin";

interface SectionState {
  loading: boolean;
  loadingMore: boolean;
  entries: BinEntrySeen[];
  next: string | null;
  failed: string | null;
  allowed: boolean;
}

const initialSection = (allowed = true): SectionState => ({
  loading: true,
  loadingMore: false,
  entries: [],
  next: null,
  failed: null,
  allowed,
});

function formatFormerSharesNotice(name: string, res: RestoreResponse): string {
  const parts: string[] = [`Restored “${asShown(res.atom?.name ?? name)}”.`];
  if (res.moved_to_my_atoms) parts.push("Placed in My Atoms because its original folder was unavailable.");
  if (res.renamed && res.atom?.name && res.atom.name !== name) {
    parts.push(`Renamed to “${asShown(res.atom.name)}”.`);
  }
  const shares = res.former_shares ?? [];
  if (shares.length > 0) {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const s of shares) {
      const label = s.principal_name ? asShown(s.principal_name) : s.kind === "group" ? "a group" : "someone";
      if (!seen.has(label)) {
        seen.add(label);
        names.push(label);
      }
      if (names.length >= 5) break;
    }
    const more = res.former_shares_more || shares.length > names.length ? " and others" : "";
    parts.push(`Previously shared with ${names.join(", ")}${more} — shares were not restored.`);
  }
  return parts.join(" ");
}

function daysLeftText(expiresAt: string): string | null {
  const diffMs = Date.parse(expiresAt) - Date.now();
  const days = Math.max(1, Math.ceil(diffMs / 86_400_000));
  if (days > 7) return null;
  return days === 1 ? "1 day left" : `${days} days left`;
}

export function AtomsBin() {
  const wide = atomsWide.value;
  const [mine, setMine] = useState<SectionState>(() => initialSection(true));
  const [shared, setShared] = useState<SectionState>(() => initialSection(false));
  const [parentNames, setParentNames] = useState<Record<string, string>>({});
  const fetchedParentsRef = useRef<Set<string>>(new Set());
  const inflightParentsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const retryFocusScopeRef = useRef<BinScope | null>(null);
  const [waited, setWaited] = useState(false);
  const drawnRef = useRef(false);
  const dualRef = useRef(false);
  const sharedShown = shared.allowed && (shared.loading || shared.entries.length > 0 || shared.failed !== null);
  const ready = drawnRef.current || (!mine.loading && !shared.loading) || waited;
  if (ready && !drawnRef.current) {
    drawnRef.current = true;
    dualRef.current = sharedShown;
  }
  useEffect(() => {
    if (ready) return;
    const t = setTimeout(() => setWaited(true), 1000);
    return () => clearTimeout(t);
  }, [ready]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      confirmAbortRef.current?.abort();
    };
  }, []);
  const [banner, setBanner] = useState<{ tone: "info" | "failure"; text: string; showAtomId?: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowMenu, setRowMenu] = useState<{ scope: BinScope; entry: BinEntrySeen; anchorEl: HTMLElement } | null>(null);
  type ConfirmState =
    | { kind: "delete"; scope: BinScope; entry: BinEntrySeen }
    | { kind: "empty"; scope: BinScope };
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmHolding, setConfirmHolding] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmHoldingError, setConfirmHoldingError] = useState<string | null>(null);
  const [confirmHadError, setConfirmHadError] = useState(false);
  const [confirmFailSeq, setConfirmFailSeq] = useState(0);
  const confirmAbortRef = useRef<AbortController | null>(null);
  const confirmGenRef = useRef(0);

  const resetConfirmState = () => {
    confirmAbortRef.current?.abort();
    confirmAbortRef.current = null;
    confirmGenRef.current++;
    setConfirmBusy(false);
    setConfirmHolding(false);
    setConfirmError(null);
    setConfirmHoldingError(null);
    setConfirmHadError(false);
  };

  const openConfirm = (next: ConfirmState) => {
    resetConfirmState();
    setConfirm(next);
  };

  const closeConfirm = () => {
    resetConfirmState();
    setConfirm(null);
  };

  const closeRowMenu = (restoreFocus: boolean, reason?: "anchor-gone") => {
    const prev = rowMenu;
    setRowMenu(null);
    if (restoreFocus && prev?.anchorEl && prev.anchorEl.isConnected) {
      prev.anchorEl.focus({ preventScroll: true });
    } else if (reason === "anchor-gone") {
      const first = document.querySelector<HTMLElement>(".atoms-bin-row button");
      if (first !== null) first.focus({ preventScroll: true });
      else focusRow(null);
    }
  };

  const same = (who: string | null) => mountedRef.current && (me.value?.id ?? null) === who;

  /** After "Try again": back to its button where it failed again, or to the title where the part is gone; never where the person moved on. */
  const settleRetryFocus = (scope: BinScope, who: string | null) => {
    if (retryFocusScopeRef.current !== scope) return;
    retryFocusScopeRef.current = null;
    requestAnimationFrame(() => {
      if (!same(who)) return;
      const part = document.querySelector<HTMLElement>(`[data-bin-section="${scope}"]`);
      const at = document.activeElement;
      if (at !== part && at !== document.body && at !== document.documentElement) return;
      if (part === null) focusRow(null);
      else part.querySelector<HTMLElement>(".banner.failure button")?.focus({ preventScroll: true });
    });
  };

  const loadSection = async (scope: BinScope, fromRetry = false) => {
    const who = me.value?.id ?? null;
    const endpoint = scope === "me" ? "/api/v1/me/bin" : "/api/v1/bin";
    const set = scope === "me" ? setMine : setShared;
    if (fromRetry) {
      retryFocusScopeRef.current = scope;
      document.querySelector<HTMLElement>(`[data-bin-section="${scope}"]`)?.focus({ preventScroll: true });
    }
    set(s => ({ ...s, loading: true, failed: null }));
    const res = await api<BinListResponse>(endpoint, scope === "admin" ? { passive: true } : {});
    if (!same(who)) return;
    if (scope === "admin" && (res.status === 401 || res.status === 403 || res.status === 404 || (!res.ok && me.value?.admin === false))) {
      set({ loading: false, loadingMore: false, entries: [], next: null, failed: null, allowed: false });
      if (fromRetry) settleRetryFocus(scope, who);
      return;
    }
    if (!res.ok || res.data === null) {
      set({
        loading: false,
        loadingMore: false,
        entries: [],
        next: null,
        failed: said(res.data?.error),
        allowed: true,
      });
      if (fromRetry) settleRetryFocus(scope, who);
      return;
    }
    set({
      loading: false,
      loadingMore: false,
      entries: res.data.entries,
      next: res.data.next,
      failed: null,
      allowed: true,
    });
    if (fromRetry) settleRetryFocus(scope, who);
  };

  useEffect(() => {
    void loadSection("me");
    void loadSection("admin");
  }, []);

  // Passively resolve readable original folder names (`from_parent`); unreadable/missing parents stay omitted.
  // Only leaving the page (or signing out / changing user) may drop an answer — never a second list arriving —
  // and an id is marked fetched only when its answer is actually kept.
  useEffect(() => {
    const who = me.value?.id ?? null;
    if (who === null) return;
    const ids = new Set<string>();
    for (const e of mine.entries) if (e.from_parent) ids.add(e.from_parent);
    for (const e of shared.entries) if (e.from_parent) ids.add(e.from_parent);
    const missing = [...ids].filter(id => !fetchedParentsRef.current.has(id) && !inflightParentsRef.current.has(id));
    if (missing.length === 0) return;
    for (const id of missing) inflightParentsRef.current.add(id);
    void Promise.all(
      missing.map(async id => {
        try {
          const res = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(id)}`, { passive: true });
          return { id, ok: res.ok && res.data !== null, name: res.ok && res.data !== null ? nameOf(res.data) : null, resolved: res.status !== 0 };
        } finally {
          inflightParentsRef.current.delete(id);
        }
      }),
    ).then(results => {
      if (!mountedRef.current || me.value?.id !== who) return;
      const updates: Record<string, string> = {};
      for (const item of results) {
        if (item.resolved) fetchedParentsRef.current.add(item.id);
        if (item.ok && item.name !== null) updates[item.id] = item.name;
      }
      if (Object.keys(updates).length > 0) {
        setParentNames(prev => ({ ...prev, ...updates }));
      }
    });
  }, [mine.entries, shared.entries]);

  const loadMore = async (scope: BinScope) => {
    const who = me.value?.id ?? null;
    if (who === null) return;
    const cur = scope === "me" ? mine : shared;
    if (cur.loadingMore || cur.next === null) return;
    const set = scope === "me" ? setMine : setShared;
    const endpoint = scope === "me" ? "/api/v1/me/bin" : "/api/v1/bin";
    set(s => ({ ...s, loadingMore: true }));
    const res = await api<BinListResponse>(`${endpoint}?after=${encodeURIComponent(cur.next)}`);
    if (!same(who)) return;
    if (!res.ok || res.data === null) {
      set(s => ({ ...s, loadingMore: false }));
      setBanner({ tone: "failure", text: said(res.data?.error) });
      return;
    }
    set(s => ({
      ...s,
      loadingMore: false,
      entries: [...s.entries, ...res.data!.entries],
      next: res.data!.next,
    }));
  };

  const restoreEntry = async (scope: BinScope, entry: BinEntrySeen) => {
    const who = me.value?.id ?? null;
    if (who === null) return;
    const endpoint =
      scope === "me"
        ? `/api/v1/me/bin/${encodeURIComponent(entry.id)}/restore`
        : `/api/v1/bin/${encodeURIComponent(entry.id)}/restore`;
    setBusyId(entry.id);
    setBanner(null);
    const res = await api<RestoreResponse>(endpoint, { method: "POST" });
    if (!same(who)) return;
    setBusyId(null);
    if (!res.ok || res.data === null) {
      setBanner({ tone: "failure", text: said(res.data?.error) });
      return;
    }
    const cur = scope === "me" ? mine : shared;
    const idx = cur.entries.findIndex(e => e.id === entry.id);
    const remaining = cur.entries.filter(e => e.id !== entry.id);
    const nextFocusId = remaining[idx]?.id ?? remaining[idx - 1]?.id ?? null;
    const set = scope === "me" ? setMine : setShared;
    set(s => ({ ...s, entries: s.entries.filter(e => e.id !== entry.id) }));
    const msg = formatFormerSharesNotice(entry.name, res.data);
    setBanner({ tone: "info", text: msg, showAtomId: res.data.atom?.id });
    announce(msg);
    requestAnimationFrame(() => {
      if (!same(who)) return;
      if (nextFocusId !== null) {
        const nextBtn = document.querySelector<HTMLElement>(`[data-bin-id="${CSS.escape(nextFocusId)}"] button`);
        if (nextBtn !== null) {
          nextBtn.focus({ preventScroll: true });
          return;
        }
      }
      document.querySelector<HTMLElement>(".main .top-bar-title, .atoms-bin-pane")?.focus({ preventScroll: true });
    });
  };

  const confirmDelete = async () => {
    if (confirm === null || confirmBusy) return;
    const target = confirm;
    const who = me.value?.id ?? null;
    if (who === null) return;
    const isRetry = confirmError !== null;
    const prevError = confirmError;
    const startedAt = nowMs();
    confirmAbortRef.current?.abort();
    const ac = new AbortController();
    confirmAbortRef.current = ac;
    const gen = ++confirmGenRef.current;
    const stillOpen = () => same(who) && confirmGenRef.current === gen && !ac.signal.aborted;

    setConfirmBusy(true);
    setConfirmHolding(false);
    setBanner(null);
    if (isRetry) {
      setConfirmHoldingError(prevError);
      setConfirmError(null);
    }

    if (target.kind === "delete") {
      const endpoint =
        target.scope === "me"
          ? `/api/v1/me/bin/${encodeURIComponent(target.entry.id)}`
          : `/api/v1/bin/${encodeURIComponent(target.entry.id)}`;
      const res = await api<{ deleted?: string; error?: string }>(endpoint, { method: "DELETE" });
      if (!stillOpen()) return;
      if (res.status === 404) {
        closeConfirm();
        const set = target.scope === "me" ? setMine : setShared;
        set(s => ({ ...s, entries: s.entries.filter(e => e.id !== target.entry.id) }));
        const msg = `“${asShown(nameOrUntitled(target.entry.name))}” is no longer in the Bin.`;
        setBanner({ tone: "info", text: msg });
        announce(msg);
        void loadSection(target.scope);
        return;
      }
      if (!res.ok) {
        const errText = said(res.data?.error);
        if (isRetry) {
          setConfirmHolding(true);
          const show = await failNotBefore(startedAt, RETRY_FAIL_MIN_MS, ac.signal);
          if (!show || !stillOpen()) return;
        }
        setConfirmHolding(false);
        setConfirmBusy(false);
        setConfirmHoldingError(null);
        setConfirmHadError(true);
        setConfirmFailSeq(n => n + 1);
        setConfirmError(errText);
        return;
      }
      closeConfirm();
      const set = target.scope === "me" ? setMine : setShared;
      set(s => ({ ...s, entries: s.entries.filter(e => e.id !== target.entry.id) }));
      const msg = `Deleted “${asShown(nameOrUntitled(target.entry.name))}” for good.`;
      setBanner({ tone: "info", text: msg });
      announce(msg);
      return;
    }

    const endpoint = target.scope === "me" ? "/api/v1/me/bin" : "/api/v1/bin";
    const res = await api<{ deleted_entries?: number; error?: string }>(endpoint, { method: "DELETE" });
    if (!stillOpen()) return;
    if (!res.ok) {
      if (res.status === 404) {
        closeConfirm();
        void loadSection(target.scope);
        return;
      }
      const errText = said(res.data?.error);
      if (isRetry) {
        setConfirmHolding(true);
        const show = await failNotBefore(startedAt, RETRY_FAIL_MIN_MS, ac.signal);
        if (!show || !stillOpen()) return;
      }
      setConfirmHolding(false);
      setConfirmBusy(false);
      setConfirmHoldingError(null);
      setConfirmHadError(true);
      setConfirmFailSeq(n => n + 1);
      setConfirmError(errText);
      return;
    }
    closeConfirm();
    const set = target.scope === "me" ? setMine : setShared;
    set(s => ({ ...s, entries: [], next: null }));
    const msg = target.scope === "me" ? "Your Bin is now empty." : "Shared Bin is now empty.";
    setBanner({ tone: "info", text: msg });
    announce(msg);
  };

  const dual = dualRef.current;
  const showShared = sharedShown;

  const renderSection = (scope: BinScope, heading: string, state: SectionState, withHeading: boolean) => {
    if (scope === "admin" && !showShared) {
      return null;
    }
    const body = state.loading ? (
      <Waiting />
    ) : state.failed !== null ? (
      <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadSection(scope, true) }}>
        {state.failed}
      </Banner>
    ) : state.entries.length === 0 && withHeading ? (
      <Empty>Your Bin is empty.</Empty>
    ) : state.entries.length === 0 ? (
      <EmptyView title="Your Bin is empty" sign="bin">
        What you delete stays here for 30 days.
      </EmptyView>
    ) : (
      <>
        <div class="atoms-bin-list" role="list" aria-label={heading}>
          {state.entries.map(entry => {
            const iconKind = iconKindOf({ id: entry.root_id, name: entry.name, type: entry.root_type });
            const fromName = entry.from_parent ? parentNames[entry.from_parent] : undefined;
            const daysLeft = daysLeftText(entry.expires_at);
            const tailParts = wide
              ? [
                  `Deleted ${saidWhen(entry.deleted_at)}`,
                  entry.atoms > 1 ? `${entry.atoms} items` : null,
                  daysLeft,
                ].filter((p): p is string => p !== null)
              : [
                  entry.atoms > 1 ? `${entry.atoms} items` : null,
                  daysLeft,
                ].filter((p): p is string => p !== null);
            if (!wide && !fromName && tailParts.length === 0) {
              tailParts.push(`Deleted ${saidWhen(entry.deleted_at)}`);
            }
            const isMenuOpen = rowMenu?.entry.id === entry.id;
            return (
              <div key={entry.id} class={isMenuOpen ? "atoms-bin-row menu-open" : "atoms-bin-row"} role="listitem" data-bin-id={entry.id}>
                <div class="atoms-bin-row-main">
                  <AtomKindIcon kind={iconKind} />
                  <div class="atoms-bin-row-text">
                    <span class="atoms-bin-row-name">
                      <bdi dir="auto">{plainShown(nameOrUntitled(entry.name))}</bdi>
                    </span>
                    <span class="atoms-bin-row-meta">
                      {fromName ? (
                        <>
                          {"From "}
                          <bdi dir="auto">{plainShown(fromName)}</bdi>
                          {tailParts.length > 0 ? ` · ${tailParts.join(" · ")}` : null}
                        </>
                      ) : (
                        tailParts.join(" · ")
                      )}
                    </span>
                  </div>
                </div>
                <div class="atoms-bin-row-actions">
                  <Button
                    kind="plain"
                    size="small"
                    disabled={busyId === entry.id}
                    onClick={() => void restoreEntry(scope, entry)}
                  >
                    Restore
                  </Button>
                  <MoreButton
                    variant="bin"
                    popup={wide ? "menu" : "dialog"}
                    disabled={busyId === entry.id}
                    label={`More actions for ${plainShown(nameOrUntitled(entry.name))}`}
                    expanded={isMenuOpen}
                    onClick={ev => setRowMenu({ scope, entry, anchorEl: ev.currentTarget as HTMLElement })}
                  />
                </div>
              </div>
            );
          })}
        </div>
        {state.next !== null ? (
          <div class="atoms-more">
            <Button kind="plain" busy={state.loadingMore} onClick={() => void loadMore(scope)}>
              Load more
            </Button>
          </div>
        ) : null}
      </>
    );

    if (!withHeading) {
      return (
        <div class="atoms-bin-section" data-bin-section={scope} tabIndex={-1}>
          {body}
        </div>
      );
    }

    return (
      <div class="atoms-bin-section" data-bin-section={scope} tabIndex={-1}>
        <Section
          id={`atoms-bin-${scope}`}
          title={heading}
          action={
            state.entries.length > 0
              ? { label: "Empty Bin", onClick: () => openConfirm({ kind: "empty", scope }), danger: true }
              : undefined
          }
        >
          {body}
        </Section>
      </div>
    );
  };

  return (
    <>
      {wide ? (
        <TopBar
          lead
          title={
            <Crumbs
              items={[
                { key: "atoms", label: "Atoms", onClick: () => go({ place: "atoms", id: null }) },
                { key: "bin", label: "Bin", current: true },
              ]}
            />
          }
        />
      ) : (
        <TopBar
          title="Bin"
          back={{ label: "Atoms", onClick: () => up({ place: "atoms", id: null }) }}
          search={sideBar.value ? undefined : openFind}
        />
      )}
      {banner !== null ? (
        <Banner
          tone={banner.tone}
          action={
            banner.showAtomId
              ? { label: "Show", onClick: () => go({ place: "atoms", id: banner.showAtomId! }) }
              : undefined
          }
        >
          {banner.text}
        </Banner>
      ) : null}
      <Pane id="atoms:bin" label="Bin" main print class="atoms-bin-pane">
        <div class="atoms-bin-inner">
          {!ready ? (
            <Waiting />
          ) : (
            <>
              {dual ? (
                <p class="atoms-bin-note">What you delete stays here for 30 days.</p>
              ) : mine.entries.length > 0 ? (
                <div class="atoms-bin-note-row">
                  <p class="atoms-bin-note">What you delete stays here for 30 days.</p>
                  <Button kind="danger" size="small" onClick={() => openConfirm({ kind: "empty", scope: "me" })}>
                    Empty Bin
                  </Button>
                </div>
              ) : null}
              {renderSection("me", "Your Bin", mine, dual)}
              {renderSection("admin", "From shared places", shared, true)}
            </>
          )}
        </div>
      </Pane>
      {rowMenu !== null && (!wide || rowMenu.anchorEl !== null) ? (
        <ActionMenu
          label={wide ? `More actions for ${plainShown(nameOrUntitled(rowMenu.entry.name))}` : plainShown(nameOrUntitled(rowMenu.entry.name))}
          anchor={wide ? { el: rowMenu.anchorEl! } : "phone"}
          phoneHeader={{ title: plainShown(nameOrUntitled(rowMenu.entry.name)) }}
          groups={[
            {
              id: "bin",
              items: [
                {
                  id: "delete-permanent",
                  label: "Delete for good",
                  danger: true,
                  dataAction: "delete-permanent",
                  onSelect: () => {
                    const target = rowMenu;
                    openConfirm({ kind: "delete", scope: target.scope, entry: target.entry });
                  },
                },
              ],
            },
          ]}
          onClose={closeRowMenu}
        />
      ) : null}
      {confirm !== null ? (
        <Sheet
          title={
            confirm.kind === "delete"
              ? `Delete “${asShown(nameOrUntitled(confirm.entry.name))}” for good?`
              : confirm.scope === "me"
                ? "Empty your Bin?"
                : "Empty shared Bin?"
          }
          cancel="Cancel"
          primary={{
            label: confirmHadError ? "Try again" : confirm.kind === "delete" ? "Delete for good" : "Empty Bin",
            danger: true,
            busy: confirmBusy,
            closable: confirmHolding,
            onClick: () => void confirmDelete(),
          }}
          onClose={closeConfirm}
        >
          <p class="sheet-words">
            {confirm.kind === "delete"
              ? "This cannot be undone."
              : "Everything in this Bin will be deleted for good. This cannot be undone."}
          </p>
          {confirmError !== null ? (
            <p key={`err-${confirmFailSeq}`} class="sheet-line failure" role="alert">
              {confirmError}
            </p>
          ) : confirmHoldingError !== null ? (
            <p key={`hold-${confirmFailSeq}`} class="sheet-line" aria-hidden="true" style={{ visibility: "hidden" }}>
              {confirmHoldingError}
            </p>
          ) : null}
        </Sheet>
      ) : null}
    </>
  );
}
