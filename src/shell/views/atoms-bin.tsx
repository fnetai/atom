// MK7, UX9: Bin as a place in Atoms (`/atoms/bin`).
// Shows "Your Bin" (`GET /api/v1/me/bin`) and, for administrators when non-empty,
// "From shared places" (`GET /api/v1/bin`). Supports Restore (naming former_shares),
// Delete for good, and per-section Empty Bin with confirmation.

import { useEffect, useState } from "preact/hooks";
import { go, up } from "../address";
import { announce, asShown, plainShown } from "../announce";
import { api } from "../api";
import { iconKindOf } from "../kinds";
import { openFind, type AtomSeen } from "../state";
import { Banner, Button, Pane, TopBar, Waiting } from "../ui/components";
import { Crumbs } from "../ui/crumbs";
import { EmptyView } from "../ui/empty-view";
import { AtomKindIcon } from "../ui/icons";
import { atomsWide, sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidWhen } from "../when";
import { said } from "../words";

interface BinEntrySeen {
  id: string;
  owner_id: string | null;
  was_owner: boolean;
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

const initialSection = (): SectionState => ({
  loading: true,
  loadingMore: false,
  entries: [],
  next: null,
  failed: null,
  allowed: true,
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
      const label = s.principal_name ? plainShown(s.principal_name) : s.kind === "group" ? "a group" : "someone";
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

function daysLeftText(expiresAt: string): string {
  const diffMs = Date.parse(expiresAt) - Date.now();
  const days = Math.max(1, Math.ceil(diffMs / 86_400_000));
  return days === 1 ? "1 day left" : `${days} days left`;
}

export function AtomsBin() {
  const wide = atomsWide.value;
  const [mine, setMine] = useState<SectionState>(initialSection);
  const [shared, setShared] = useState<SectionState>(initialSection);
  const [banner, setBanner] = useState<{ tone: "info" | "failure"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<
    | { kind: "delete"; scope: BinScope; entry: BinEntrySeen }
    | { kind: "empty"; scope: BinScope }
    | null
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const loadSection = async (scope: BinScope) => {
    const endpoint = scope === "me" ? "/api/v1/me/bin" : "/api/v1/bin";
    const set = scope === "me" ? setMine : setShared;
    set(s => ({ ...s, loading: true, failed: null }));
    const res = await api<BinListResponse>(endpoint, scope === "admin" ? { passive: true } : {});
    if (scope === "admin" && (res.status === 403 || res.status === 404)) {
      set({ loading: false, loadingMore: false, entries: [], next: null, failed: null, allowed: false });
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
  };

  useEffect(() => {
    void loadSection("me");
    void loadSection("admin");
  }, []);

  const loadMore = async (scope: BinScope) => {
    const cur = scope === "me" ? mine : shared;
    if (cur.loadingMore || cur.next === null) return;
    const set = scope === "me" ? setMine : setShared;
    const endpoint = scope === "me" ? "/api/v1/me/bin" : "/api/v1/bin";
    set(s => ({ ...s, loadingMore: true }));
    const res = await api<BinListResponse>(`${endpoint}?after=${encodeURIComponent(cur.next)}`);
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
    const endpoint =
      scope === "me"
        ? `/api/v1/me/bin/${encodeURIComponent(entry.id)}/restore`
        : `/api/v1/bin/${encodeURIComponent(entry.id)}/restore`;
    setBusyId(entry.id);
    setBanner(null);
    const res = await api<RestoreResponse>(endpoint, { method: "POST" });
    setBusyId(null);
    if (!res.ok || res.data === null) {
      setBanner({ tone: "failure", text: said(res.data?.error) });
      return;
    }
    const set = scope === "me" ? setMine : setShared;
    set(s => ({ ...s, entries: s.entries.filter(e => e.id !== entry.id) }));
    const msg = formatFormerSharesNotice(entry.name, res.data);
    setBanner({ tone: "info", text: msg });
    announce(msg);
  };

  const confirmDelete = async () => {
    if (confirm === null) return;
    setConfirmBusy(true);
    setBanner(null);
    if (confirm.kind === "delete") {
      const endpoint =
        confirm.scope === "me"
          ? `/api/v1/me/bin/${encodeURIComponent(confirm.entry.id)}`
          : `/api/v1/bin/${encodeURIComponent(confirm.entry.id)}`;
      const res = await api<{ deleted?: string; error?: string }>(endpoint, { method: "DELETE" });
      setConfirmBusy(false);
      if (!res.ok) {
        setBanner({ tone: "failure", text: said(res.data?.error) });
        setConfirm(null);
        return;
      }
      const set = confirm.scope === "me" ? setMine : setShared;
      set(s => ({ ...s, entries: s.entries.filter(e => e.id !== confirm.entry.id) }));
      const msg = `Deleted “${asShown(confirm.entry.name)}” for good.`;
      setBanner({ tone: "info", text: msg });
      announce(msg);
      setConfirm(null);
      return;
    }

    const endpoint = confirm.scope === "me" ? "/api/v1/me/bin" : "/api/v1/bin";
    const res = await api<{ deleted_entries?: number; error?: string }>(endpoint, { method: "DELETE" });
    setConfirmBusy(false);
    if (!res.ok) {
      setBanner({ tone: "failure", text: said(res.data?.error) });
      setConfirm(null);
      return;
    }
    const set = confirm.scope === "me" ? setMine : setShared;
    set(s => ({ ...s, entries: [], next: null }));
    const msg = confirm.scope === "me" ? "Your Bin is now empty." : "Shared Bin is now empty.";
    setBanner({ tone: "info", text: msg });
    announce(msg);
    setConfirm(null);
  };

  const renderSection = (scope: BinScope, heading: string, state: SectionState) => {
    if (scope === "admin" && (!state.allowed || (!state.loading && state.entries.length === 0 && state.failed === null))) {
      return null;
    }
    return (
      <section class="atoms-bin-section" aria-label={heading}>
        <div class="atoms-bin-section-head">
          <h2 class="atoms-bin-section-title">{heading}</h2>
          {state.entries.length > 0 ? (
            <button
              type="button"
              class="atoms-bin-btn danger"
              onClick={() => setConfirm({ kind: "empty", scope })}
            >
              Empty Bin
            </button>
          ) : null}
        </div>
        {state.loading ? (
          <Waiting />
        ) : state.failed !== null ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadSection(scope) }}>
            {state.failed}
          </Banner>
        ) : state.entries.length === 0 ? (
          <EmptyView title="Your Bin is empty" sign="atoms">
            Items you move to the Bin stay here for 30 days.
          </EmptyView>
        ) : (
          <>
            <p class="atoms-bin-note">Items stay in the Bin for 30 days before being removed automatically.</p>
            <div class="atoms-bin-list" role="list" aria-label={heading}>
              {state.entries.map(entry => {
                const iconKind = iconKindOf({ id: entry.root_id, name: entry.name, type: entry.root_type });
                const subParts = [
                  `Deleted ${saidWhen(entry.deleted_at)}`,
                  entry.atoms > 1 ? `${entry.atoms} items` : null,
                  daysLeftText(entry.expires_at),
                ].filter(Boolean);
                return (
                  <div key={entry.id} class="atoms-bin-row" role="listitem" data-bin-id={entry.id}>
                    <div class="atoms-bin-row-main">
                      <AtomKindIcon kind={iconKind} />
                      <div class="atoms-bin-row-text">
                        <span class="atoms-bin-row-name">
                          <bdi dir="auto">{plainShown(entry.name)}</bdi>
                        </span>
                        <span class="atoms-bin-row-meta">{subParts.join(" · ")}</span>
                      </div>
                    </div>
                    <div class="atoms-bin-row-actions">
                      <button
                        type="button"
                        class="atoms-bin-btn"
                        disabled={busyId === entry.id}
                        onClick={() => void restoreEntry(scope, entry)}
                      >
                        Restore
                      </button>
                      <button
                        type="button"
                        class="atoms-bin-btn danger"
                        disabled={busyId === entry.id}
                        onClick={() => setConfirm({ kind: "delete", scope, entry })}
                      >
                        Delete for good
                      </button>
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
        )}
      </section>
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
                { key: "bin", label: "Bin" },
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
      {banner !== null ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
      <Pane id="atoms:bin" label="Bin" main print class="atoms-bin-pane">
        <div class="atoms-bin-inner">
          {renderSection("me", "Your Bin", mine)}
          {renderSection("admin", "From shared places", shared)}
        </div>
      </Pane>
      {confirm !== null ? (
        <Sheet
          title={
            confirm.kind === "delete"
              ? `Delete “${asShown(confirm.entry.name)}” for good?`
              : confirm.scope === "me"
                ? "Empty your Bin?"
                : "Empty shared Bin?"
          }
          shown
          cancel="Cancel"
          primary={{
            label: confirm.kind === "delete" ? "Delete for good" : "Empty Bin",
            danger: true,
            busy: confirmBusy,
            onClick: () => void confirmDelete(),
          }}
          onClose={() => setConfirm(null)}
        >
          <p class="sheet-words">
            {confirm.kind === "delete"
              ? "This cannot be undone."
              : "Everything in this Bin will be deleted for good. This cannot be undone."}
          </p>
        </Sheet>
      ) : null}
    </>
  );
}
