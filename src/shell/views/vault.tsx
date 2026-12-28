// VT9, VT11, VT17 (the-vault.md): Vault in the shell, under System for administrators who may list it.
// Lists secrets (name, description, current version, last read), inspects one secret (versions,
// bindings, reads, reveal audit), and lazily loads sheets for New secret, New version, Reveal/Copy
// version, Remove version, Bind/Unbind, and Delete secret.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { compareNames } from "../../shared/sort-key";
import { again, canGoBackTo, go, replacePath, replaceView, syncDocumentTitle, up } from "../address";
import { asShown, plainShown } from "../announce";
import { personLabelOf } from "../changed-by";
import { focusViewTitle, useListFocus } from "../live";
import { putBack } from "../panes-back";
import { scrollTo, tries, vaultSecret } from "../state";
import { Badge } from "../ui/badge";
import { Banner, Button, IconButton, List, PlusIcon, Section, Waiting } from "../ui/components";
import { Crumbs, type Crumb } from "../ui/crumbs";
import { Empty, EmptyView } from "../ui/empty-view";
import { VaultIcon } from "../ui/folder-icon";
import { sideBar } from "../ui/layout";
import { ListDetail, type ListDetailEntry } from "../ui/list-detail";
import {
  latestReadOf,
  listVault,
  vaultFailureText,
  type HoldingOlderBinding,
  type VaultBinding,
  type VaultSecret,
} from "../vault-data";
import { saidWhen } from "../when";
import { saidWhenFully } from "../when-fully";
import { asWords } from "../wording";

type VaultSheetsMod = typeof import("./vault-sheets");
let cachedVaultSheets: VaultSheetsMod | null = null;

type VaultListState =
  | { status: "loading" }
  | { status: "denied" }
  | { status: "failed"; message: string }
  | { status: "ready"; secrets: VaultSecret[]; next: string | null; loadingMore: boolean; moreError: string | null };

type VaultSheet =
  | { kind: "new" }
  | { kind: "version"; secret: VaultSecret }
  | { kind: "bind"; secret: VaultSecret; editing?: VaultBinding }
  | { kind: "unbind"; secret: VaultSecret; binding: VaultBinding }
  | { kind: "delete"; secret: VaultSecret }
  | { kind: "deleteVersion"; secret: VaultSecret; version: number; only: boolean }
  | { kind: "reveal"; secret: VaultSecret; version: number; mode: "show" | "copy" };

/** Natural, case- and accent-folded name order matching the store (H14). */
const byName = (a: VaultSecret, b: VaultSecret): number => compareNames(a.name, b.name);

/** VT11, VT17: Secret inspector (versions, reveal/copy, bindings, reads, New version, Remove version, Delete secret). */
function SecretInspector({
  secret,
  holdingOlder,
  onNewVersion,
  onRevealVersion,
  onDeleteVersion,
  onBindSecret,
  onEditBinding,
  onUnbindSecret,
  onDeleteSecret,
}: {
  secret: VaultSecret;
  holdingOlder: { version: number; bindings: HoldingOlderBinding[] } | null;
  onNewVersion: () => void;
  onRevealVersion: (version: number, mode: "show" | "copy") => void;
  onDeleteVersion: (version: number) => void;
  onBindSecret: () => void;
  onEditBinding: (binding: VaultBinding) => void;
  onUnbindSecret: (binding: VaultBinding) => void;
  onDeleteSecret: () => void;
}) {
  const versionsRef = useRef<HTMLDivElement>(null);
  const bindingsRef = useRef<HTMLDivElement>(null);
  useListFocus(
    versionsRef,
    secret.versions.map(v => `vault-ver:${v.version}`),
    focusViewTitle,
  );
  useListFocus(
    bindingsRef,
    secret.bindings.map(b => `vault-bind:${b.entry_id}:${b.version}:${b.name}`),
    focusViewTitle,
  );

  return (
    <div class="vault-stack">
      {holdingOlder !== null && holdingOlder.bindings.length > 0 ? (
        <Banner tone="info">
          Saved version {holdingOlder.version}.{" "}
          {holdingOlder.bindings.length === 1 ? (
            <>
              1 flow binding still holds an older version (<bdi dir="auto">{plainShown(holdingOlder.bindings[0]!.entry)}</bdi>{" "}
              <bdi dir="auto">{plainShown(holdingOlder.bindings[0]!.version)}</bdi> ·{" "}
              <bdi dir="auto">{plainShown(holdingOlder.bindings[0]!.name)}</bdi> on v{holdingOlder.bindings[0]!.bound_version}).
            </>
          ) : (
            <>
              {holdingOlder.bindings.length} flow bindings still hold older versions:{" "}
              {holdingOlder.bindings.map((b, i) => (
                <span key={`${b.entry_id}:${b.version}:${b.name}`}>
                  {i > 0 ? ", " : null}
                  <bdi dir="auto">{plainShown(b.entry)}</bdi> <bdi dir="auto">{plainShown(b.version)}</bdi> (
                  <bdi dir="auto">{plainShown(b.name)}</bdi> on v{b.bound_version})
                </span>
              ))}
              .
            </>
          )}
        </Banner>
      ) : null}

      <div class="vault-actions">
        <Button kind="plain" onClick={onNewVersion}>New version</Button>
      </div>

      <div ref={versionsRef}>
        <Section id="vault-versions-heading" title="Versions">
          {secret.versions.length === 0 ? (
            <Empty>No versions are stored.</Empty>
          ) : (
            <List labelledby="vault-versions-heading" inset>
              {secret.versions.map(v => (
                <li key={v.version} class="row-item">
                  <div class="vault-ver-row">
                    <div class="vault-ver-info">
                      <div class="vault-ver-head">
                        <span class="vault-mono">v{v.version}</span>
                        {secret.current === v.version ? <Badge tone="strong" mono>Current</Badge> : null}
                      </div>
                      <span class="vault-sub">{saidWhenFully(v.created_at)}</span>
                      {v.revealed_at !== null ? (
                        <span class="vault-sub vault-ver-audit">
                          {v.reveal_count > 1 ? `Revealed ${v.reveal_count} times · last by ` : "Revealed by "}
                          <bdi dir="auto">{plainShown(v.revealed_by?.name ? personLabelOf(v.revealed_by.name) : "Removed user")}</bdi> · {saidWhenFully(v.revealed_at)}
                        </span>
                      ) : null}
                    </div>
                    <div class="vault-ver-actions">
                      <Button
                        kind="plain"
                        liveId={`vault-ver:${v.version}`}
                        label={`Show version ${v.version}`}
                        onClick={() => onRevealVersion(v.version, "show")}
                      >
                        Show
                      </Button>
                      <Button
                        kind="plain"
                        label={`Copy version ${v.version}`}
                        onClick={() => onRevealVersion(v.version, "copy")}
                      >
                        Copy
                      </Button>
                      <span class="vault-ver-remove">
                        <Button
                          kind="danger"
                          label={`Remove version ${v.version}`}
                          onClick={() => onDeleteVersion(v.version)}
                        >
                          Remove
                        </Button>
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </List>
          )}
        </Section>
      </div>

      <div ref={bindingsRef}>
        <Section
          id="vault-bindings-heading"
          title="Bindings & reads"
          action={{ label: "Bind to version…", onClick: onBindSecret }}
        >
          {secret.bindings.length === 0 ? (
            <Empty>No flows bind this secret yet.</Empty>
          ) : (
            <List labelledby="vault-bindings-heading" inset>
              {secret.bindings.map(b => (
                <li key={`${b.entry_id}:${b.version}:${b.name}`} class="row-item">
                  <div class="vault-bind-row">
                    <div class="vault-bind-info">
                      <div class="vault-bind-head">
                        <strong>
                          <bdi dir="auto">{plainShown(b.entry)}</bdi>
                        </strong>
                        <Badge mono>
                          <bdi dir="auto">{plainShown(b.version)}</bdi>
                        </Badge>
                        <span class="vault-mono">
                          <bdi dir="auto">{plainShown(b.name)}</bdi>
                        </span>
                      </div>
                      <span class="vault-sub">
                        {b.bound_version !== null ? `Pinned to v${b.bound_version}` : "Follows latest"} ·{" "}
                        {b.read_at !== null
                          ? `Last read ${saidWhenFully(b.read_at)}${b.read_by ? ` (run ${b.read_by.id}, leg ${b.read_by.leg})` : ""}`
                          : "Never read"}
                      </span>
                    </div>
                    <div class="vault-bind-actions">
                      {secret.versions.length > 0 ? (
                        <Button
                          kind="plain"
                          label={`Change bound version for ${asShown(b.entry)} ${asShown(b.version)} ${asShown(b.name)}`}
                          onClick={() => onEditBinding(b)}
                        >
                          Version
                        </Button>
                      ) : null}
                      <span class="vault-bind-unbind">
                        <Button
                          kind="quiet"
                          liveId={`vault-bind:${b.entry_id}:${b.version}:${b.name}`}
                          label={`Unbind ${asShown(b.entry)} ${asShown(b.version)} ${asShown(b.name)}`}
                          onClick={() => onUnbindSecret(b)}
                        >
                          Unbind
                        </Button>
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </List>
          )}
        </Section>
      </div>

      <div class="vault-danger-zone">
        <Button kind="danger" onClick={onDeleteSecret}>
          Delete secret
        </Button>
      </div>
    </div>
  );
}

/** VT11: Main Vault place (`/vault` and `/vault/<name>`). */
export function Vault() {
  const [state, setState] = useState<VaultListState>({ status: "loading" });
  const [sheet, setSheet] = useState<VaultSheet | null>(null);
  const [sheetsMod, setSheetsMod] = useState<VaultSheetsMod | null>(() => cachedVaultSheets);
  const [holdingBanner, setHoldingBanner] = useState<{ secret: string; version: number; bindings: HoldingOlderBinding[] } | null>(null);

  useEffect(() => {
    void import("./vault-sheets").then(m => {
      cachedVaultSheets = m;
      if (sheetsMod === null) setSheetsMod(m);
    });
  }, []);
  const [reloadTick, setReloadTick] = useState(0);
  const selectedName = vaultSecret.value;
  const attempt = tries.value;
  const wide = sideBar.value;
  const listRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const autoPagesRef = useRef(0);

  // VT9, MK11: close and clear any open Vault sheet synchronously when the selected secret changes (including popstate).
  const prevSelected = useRef(selectedName);
  useLayoutEffect(() => {
    if (prevSelected.current !== selectedName) {
      prevSelected.current = selectedName;
      autoPagesRef.current = 0;
      setSheet(null);
    }
  }, [selectedName]);

  useEffect(() => {
    let gone = false;
    setState(prev => (prev.status === "ready" ? prev : { status: "loading" }));
    void (async () => {
      const res = await listVault({ limit: 50 });
      if (gone) return;
      if (res.status === 403) {
        setState({ status: "denied" });
        return;
      }
      if (!res.ok || res.data === null) {
        setState({ status: "failed", message: vaultFailureText(res) });
        return;
      }
      setState({ status: "ready", secrets: res.data.secrets, next: res.data.next, loadingMore: false, moreError: null });
    })();
    return () => {
      gone = true;
    };
  }, [attempt, reloadTick]);

  // Reset to loading spinner when the user explicitly presses Try again.
  useEffect(() => {
    if (attempt > 0) setState({ status: "loading" });
  }, [attempt]);

  const secretIds = state.status === "ready" ? state.secrets.map(s => `vault:${s.name}`) : [];
  useListFocus(listRef, secretIds, focusViewTitle);

  const loadMore = async () => {
    if (state.status !== "ready" || state.next === null || state.loadingMore) return;
    setState({ ...state, loadingMore: true, moreError: null });
    const res = await listVault({ limit: 50, after: state.next });
    if (!res.ok || res.data === null) {
      setState(prev => (prev.status === "ready" ? { ...prev, loadingMore: false, moreError: vaultFailureText(res) } : prev));
      return;
    }
    setState(prev =>
      prev.status === "ready"
        ? { ...prev, secrets: [...prev.secrets, ...res.data!.secrets], next: res.data!.next, loadingMore: false, moreError: null }
        : prev,
    );
  };

  const selectedSecret =
    state.status === "ready" && selectedName !== null ? (state.secrets.find(s => s.name === selectedName) ?? null) : null;

  // Deep link to a secret past page 1: auto-page up to 5 pages before falling back to "Secret not loaded yet".
  const seekingDeepSecret =
    state.status === "ready" &&
    selectedName !== null &&
    selectedSecret === null &&
    state.next !== null &&
    !state.moreError &&
    autoPagesRef.current < 5;

  // UX5: the list goes back to where it was scrolled once it is drawn; while a deeper secret is sought it is not.
  useLayoutEffect(() => {
    if (state.status !== "ready" || seekingDeepSecret || scrollTo.value === null) return;
    putBack(scrollTo.value);
    scrollTo.value = null;
  }, [state.status, seekingDeepSecret, selectedName]);

  const readyLoadingMore = state.status === "ready" ? state.loadingMore : false;
  const readyNext = state.status === "ready" ? state.next : null;
  useEffect(() => {
    if (!seekingDeepSecret || state.status !== "ready" || readyLoadingMore) return;
    autoPagesRef.current += 1;
    void loadMore();
  }, [seekingDeepSecret, state.status, readyLoadingMore, readyNext]);

  const chooseSecret = (name: string, replace?: boolean) => {
    setHoldingBanner(null);
    if (replace) replaceView({ place: "vault", name }, {}, false);
    else go({ place: "vault", name }, {}, !wide, !wide ? "down" : null);
  };

  /** MK7: leaves a deleted secret without leaving `/vault/<deleted>` in browser Back history. */
  const leaveDeletedSecret = (deletedName: string) => {
    setHoldingBanner(null);
    setState(prev =>
      prev.status === "ready" ? { ...prev, secrets: prev.secrets.filter(s => s.name !== deletedName) } : prev,
    );
    setReloadTick(t => t + 1);
    if (canGoBackTo("/vault")) {
      history.back();
    } else {
      vaultSecret.value = null;
      replacePath("/vault", true);
      syncDocumentTitle();
      focusViewTitle();
    }
  };

  const shownName = state.status === "ready" ? selectedName : null;

  const crumbs: Crumb[] = [
    { key: "atoms", label: "Atoms", onClick: () => go({ place: "atoms", id: null }) },
    { key: "vault", label: "Vault", current: shownName === null, onClick: () => go({ place: "vault", name: null }) },
    ...(shownName !== null
      ? [{ key: `secret:${shownName}`, label: <bdi dir="auto">{plainShown(shownName)}</bdi>, text: plainShown(shownName), current: true }]
      : []),
  ];

  const isEmpty = state.status === "ready" && state.secrets.length === 0;
  const newBtn =
    state.status === "ready" && (wide || !isEmpty) ? (
      wide ? (
        <Button kind="primary" size="small" onClick={() => setSheet({ kind: "new" })}>
          New secret
        </Button>
      ) : (
        <IconButton label="New secret" onClick={() => setSheet({ kind: "new" })}>
          <PlusIcon />
        </IconButton>
      )
    ) : null;

  const wholeStateNode =
    state.status === "loading" ? (
      <Waiting />
    ) : state.status === "denied" ? (
      <EmptyView title="Vault is restricted" sign="vault" action={{ label: "Back to Atoms", onClick: () => go({ place: "atoms", id: null }) }}>
        Only administrators can view or manage secrets in the vault.
      </EmptyView>
    ) : state.status === "failed" ? (
      <Banner tone="failure" action={{ label: "Try again", onClick: () => void again() }}>
        {state.message}
      </Banner>
    ) : undefined;

  const toSecretEntry = (secret: VaultSecret): ListDetailEntry<string> => {
    const latest = latestReadOf(secret);
    const verPart = secret.current !== null ? `v${secret.current}` : "No versions";
    const readPart = latest !== null ? `Last read ${saidWhen(latest)}` : "Never read";
    const descPart = secret.description ? plainShown(secret.description) : "";
    const activeHolding = holdingBanner !== null && holdingBanner.secret === secret.name ? holdingBanner : null;
    return {
      id: secret.name,
      liveId: `vault:${secret.name}`,
      icon: <VaultIcon />,
      title: plainShown(secret.name),
      titleContent: <bdi dir="auto">{plainShown(secret.name)}</bdi>,
      stateLine: (
        <>
          {verPart} · {readPart}
          {descPart ? (
            <>
              {" "}
              · <bdi dir="auto">{descPart}</bdi>
            </>
          ) : null}
        </>
      ),
      renderDetail: () => (
        <SecretInspector
          secret={secret}
          holdingOlder={activeHolding}
          onNewVersion={() => setSheet({ kind: "version", secret })}
          onRevealVersion={(version, mode) => setSheet({ kind: "reveal", secret, version, mode })}
          onDeleteVersion={version =>
            setSheet({ kind: "deleteVersion", secret, version, only: secret.versions.length <= 1 })
          }
          onBindSecret={() => setSheet({ kind: "bind", secret })}
          onEditBinding={binding => setSheet({ kind: "bind", secret, editing: binding })}
          onUnbindSecret={binding => setSheet({ kind: "unbind", secret, binding })}
          onDeleteSecret={() => setSheet({ kind: "delete", secret })}
        />
      ),
    };
  };

  const ldEntries: ListDetailEntry<string>[] = state.status === "ready" ? state.secrets.map(toSecretEntry) : [];
  const activeEntry: ListDetailEntry<string> | null =
    state.status === "ready" && selectedName !== null && selectedSecret === null && !seekingDeepSecret
      ? {
          id: selectedName,
          liveId: `vault:${selectedName}`,
          title: plainShown(selectedName),
          titleContent: <bdi dir="auto">{plainShown(selectedName)}</bdi>,
          renderDetail: () =>
            state.next !== null ? (
              <EmptyView
                title="Secret not loaded yet"
                sign="vault"
                action={{ label: state.loadingMore ? "Loading…" : "Load more", onClick: () => void loadMore() }}
              >
                More secrets exist in the vault. Load the next page to look for this secret.
              </EmptyView>
            ) : (
              <EmptyView title="Secret not found" sign="vault" action={{ label: "Back to Vault", onClick: () => go({ place: "vault", name: null }) }}>
                This secret is not in the vault.
              </EmptyView>
            ),
        }
      : null;

  const renderVaultHead = (entry: ListDetailEntry<string>) => {
    if (state.status !== "ready") return null;
    const secret = state.secrets.find(s => s.name === entry.id);
    if (!secret) return null;
    const latestRead = latestReadOf(secret);
    return (
      <>
        {secret.description ? (
          <p class="vault-desc">
            <bdi dir="auto">{plainShown(secret.description)}</bdi>
          </p>
        ) : null}
        <p class="vault-meta-line">
          {secret.current !== null ? `Current: v${secret.current}` : "No versions"} · {asWords(secret.kind)} ·{" "}
          {latestRead !== null ? `Last read ${saidWhenFully(latestRead)}` : "Never read"}
        </p>
      </>
    );
  };

  const loadMoreFooter =
    state.status === "ready" && (state.moreError || state.next !== null) ? (
      <>
        {state.moreError ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadMore() }}>
            {state.moreError}
          </Banner>
        ) : null}
        {state.next !== null ? (
          <Button kind="quiet" busy={state.loadingMore} disabled={state.loadingMore} onClick={() => void loadMore()}>
            Load more
          </Button>
        ) : null}
      </>
    ) : undefined;

  const activeSheet =
    sheet === null || sheetsMod === null ? null : sheet.kind === "new" ? (
      <sheetsMod.NewSecretSheet
        onClose={() => setSheet(null)}
        onSaved={saved => {
          setHoldingBanner(null);
          // MK9: update state immediately from the answer so navigating never flashes "Secret not found".
          setState(prev => {
            if (prev.status !== "ready") return prev;
            const created: VaultSecret = {
              name: saved.name,
              description: saved.description,
              kind: saved.kind,
              current: saved.version,
              versions: [
                {
                  version: saved.version,
                  created_at: saved.created_at,
                  created_by: saved.created_by,
                  revealed_at: null,
                  revealed_by: null,
                  reveal_count: 0,
                },
              ],
              bindings: [],
            };
            const others = prev.secrets.filter(s => s.name !== saved.name);
            return { ...prev, secrets: [...others, created].sort(byName) };
          });
          setReloadTick(t => t + 1);
          go({ place: "vault", name: saved.name }, {}, !wide, !wide ? "down" : null);
        }}
      />
    ) : sheet.kind === "version" ? (
      <sheetsMod.NewVersionSheet
        secret={sheet.secret}
        onClose={() => setSheet(null)}
        onSaved={saved => {
          setHoldingBanner(saved.holding_older.length > 0 ? { secret: saved.name, version: saved.version, bindings: saved.holding_older } : null);
          setState(prev => {
            if (prev.status !== "ready") return prev;
            return {
              ...prev,
              secrets: prev.secrets.map(s =>
                s.name !== saved.name
                  ? s
                  : {
                      ...s,
                      description: saved.description,
                      current: saved.version,
                      versions: [
                        {
                          version: saved.version,
                          created_at: saved.created_at,
                          created_by: saved.created_by,
                          revealed_at: null,
                          revealed_by: null,
                          reveal_count: 0,
                        },
                        ...s.versions,
                      ],
                    },
              ),
            };
          });
          setReloadTick(t => t + 1);
        }}
      />
    ) : sheet.kind === "bind" ? (
      <sheetsMod.BindSecretSheet
        secret={sheet.secret}
        editing={sheet.editing}
        onClose={() => setSheet(null)}
        onSaved={() => {
          setHoldingBanner(null);
          setReloadTick(t => t + 1);
        }}
      />
    ) : sheet.kind === "unbind" ? (
      <sheetsMod.UnbindSecretSheet
        secret={sheet.secret}
        binding={sheet.binding}
        onClose={() => setSheet(null)}
        onUnbound={() => {
          setHoldingBanner(null);
          setReloadTick(t => t + 1);
        }}
      />
    ) : sheet.kind === "delete" ? (
      <sheetsMod.DeleteSecretSheet
        secret={sheet.secret}
        onClose={() => setSheet(null)}
        onDeleted={() => leaveDeletedSecret(sheet.secret.name)}
      />
    ) : sheet.kind === "reveal" ? (
      <sheetsMod.RevealSecretSheet
        secret={sheet.secret}
        version={sheet.version}
        mode={sheet.mode}
        onClose={() => setSheet(null)}
        onRevealed={audit => {
          setState(prev => {
            if (prev.status !== "ready") return prev;
            return {
              ...prev,
              secrets: prev.secrets.map(s =>
                s.name !== audit.name
                  ? s
                  : {
                      ...s,
                      versions: s.versions.map(v =>
                        v.version !== audit.version
                          ? v
                          : {
                              ...v,
                              revealed_at: audit.revealed_at,
                              revealed_by: audit.revealed_by,
                              reveal_count: audit.reveal_count,
                            },
                      ),
                    },
              ),
            };
          });
          setReloadTick(t => t + 1);
        }}
      />
    ) : (
      <sheetsMod.DeleteVersionSheet
        secret={sheet.secret}
        version={sheet.version}
        only={sheet.only}
        onClose={() => setSheet(null)}
        onDeleted={secretRemoved => {
          if (secretRemoved) {
            leaveDeletedSecret(sheet.secret.name);
          } else {
            const targetSecret = sheet.secret.name;
            const removedVer = sheet.version;
            setHoldingBanner(null);
            setState(prev => {
              if (prev.status !== "ready") return prev;
              return {
                ...prev,
                secrets: prev.secrets.map(s => {
                  if (s.name !== targetSecret) return s;
                  const nextVersions = s.versions.filter(v => v.version !== removedVer);
                  return { ...s, versions: nextVersions, current: nextVersions[0]?.version ?? null };
                }),
              };
            });
            setReloadTick(t => t + 1);
          }
        }}
      />
    );

  return (
    <>
      <ListDetail
        placeId="vault"
        placeTitle="Vault"
        topBarTitle={wide ? <Crumbs items={crumbs} /> : undefined}
        topBarActions={newBtn}
        phoneRootBack={{ label: "Atoms", onClick: () => up({ place: "atoms", id: null }, true) }}
        entries={ldEntries}
        activeEntry={activeEntry}
        selectedId={selectedName}
        onSelect={chooseSecret}
        onBackToList={() => up({ place: "vault", name: null }, true)}
        renderHead={renderVaultHead}
        wholeState={wholeStateNode}
        empty={
          state.status === "ready" && isEmpty ? (
            <EmptyView title="No secrets yet" sign="vault" action={{ label: "New secret", onClick: () => setSheet({ kind: "new" }) }}>
              Secrets you save here stay sealed, are handed only to flows you bind them to, and require confirming your identity to reveal.
            </EmptyView>
          ) : undefined
        }
        listFooter={loadMoreFooter}
        listPaneRef={listRef}
        detailPaneRef={paneRef}
        listPaneClass="vault-list-pane"
        detailPaneClass="vault-detail-pane"
        splitClass="vault-layout"
        deferFocus={seekingDeepSecret}
      />
      {activeSheet}
    </>
  );
}
