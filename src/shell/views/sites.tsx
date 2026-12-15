// Sites (SC4, SC5 in the-shell-screens.md): the hosts under `gateway` that the one who signed in
// may get, a page at a time (H15), and for an open host its tree of addresses by their names,
// what each says it serves (GW6), what `GET /api/v1/gateway/served` answers now (GW14), and a
// link to open the site in another tab (never framed).

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { again, go, up } from "../address";
import { api } from "../api";
import { notice, openFind, scrollTo, seeking, site, type AtomSeen } from "../state";
import { AlertIcon, Banner, Button, Empty, EmptyView, ExternalIcon, List, Row, TopBar, Waiting } from "../ui/components";
import { columns, sideBar } from "../ui/layout";
import { said } from "../words";
import "./sites.css";

interface SiteAtom extends AtomSeen {
  parent_id?: string | null;
  path?: string[];
}

interface ServedInfo {
  address: { id: string };
  serves: "files" | "redirect" | "flow";
  open: { guest: boolean };
  version?: string;
  flow?: string;
  to?: string;
  status?: number;
  nothing?: string;
}

type ServedState =
  | { kind: "answered"; data: ServedInfo }
  | { kind: "invalid" }
  | { kind: "offline" }
  | { kind: "failed"; message: string };

interface AddressNode {
  atom: SiteAtom;
  /** Path segments below the host: empty for the host root itself (`/`). */
  segments: string[];
  /** Encoded path for `at` and `href`, beginning with `/`. */
  encodedPath: string;
  /** Human-readable path, beginning with `/`. */
  displayPath: string;
  children: AddressNode[];
}

type HostsState =
  | { status: "loading" }
  | { status: "ready"; gatewayId: string | null; hosts: AtomSeen[]; next: string | null; loadingMore: boolean; moreError: string | null }
  | { status: "failed"; message: string; offline: boolean };

type TreeState =
  | { status: "loading" }
  | { status: "ready"; root: AddressNode; served: Map<string, ServedState>; next: string | null; loadingMore: boolean; moreError: string | null; offline: boolean }
  | { status: "failed"; message: string; offline: boolean };

/** Code-point order, matching the store's own ordering of names. */
const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether an atom's doc declares a `serves` object (GW6). */
function servesDoc(atom: AtomSeen): Record<string, unknown> | null {
  const serves = atom.doc?.serves;
  return isObject(serves) ? serves : null;
}

/** Structured human summary of what an atom says it serves (GW6), for an address row. */
function configuredSummary(atom: AtomSeen): { text: string; extra?: string } | null {
  const serves = servesDoc(atom);
  if (serves === null) return null;
  if (isObject(serves.files)) {
    const of = typeof serves.files.of === "string" ? serves.files.of : "";
    const version = typeof serves.files.version === "string" ? serves.files.version : "";
    const folder = typeof serves.files.folder === "string" && serves.files.folder !== "" ? serves.files.folder : "";
    const target = of ? (version && version !== "*" ? `${of} (${version})` : of) : "";
    return { text: target ? `Files · ${target}` : "Files", ...(folder ? { extra: folder } : {}) };
  }
  if (isObject(serves.redirect)) {
    const to = typeof serves.redirect.to === "string" ? serves.redirect.to : "";
    const rest = serves.redirect.rest === true ? "…" : "";
    return { text: to ? `Redirect → ${to}${rest}` : "Redirect" };
  }
  if (isObject(serves.flow)) {
    const of = typeof serves.flow.of === "string" ? serves.flow.of : "";
    const version = typeof serves.flow.version === "string" ? serves.flow.version : "";
    const flow = typeof serves.flow.flow === "string" ? serves.flow.flow : "main";
    const target = of ? (version && version !== "*" ? `${of} (${version})` : of) : "";
    return { text: target ? `Flow · ${target}` : "Flow", extra: flow };
  }
  return { text: "Unrecognized site setting" };
}

/** Short one-line detail for a host row in the list of hosts (never a type name, UX6). */
function hostRowDetail(host: AtomSeen): string | undefined {
  const serves = servesDoc(host);
  if (serves === null) return undefined;
  if (isObject(serves.files) && typeof serves.files.of === "string") return `Files · ${serves.files.of}`;
  if (isObject(serves.redirect) && typeof serves.redirect.to === "string") return `Redirect → ${serves.redirect.to}`;
  if (isObject(serves.flow) && typeof serves.flow.of === "string") return `Flow · ${serves.flow.of}`;
  return undefined;
}

/** GW14 live status in people's words (UX6, SC5). Offline is said once in the banner (UX5). */
function liveSummary(state: ServedState | undefined): { text: string; problem: boolean } | null {
  if (state === undefined || state.kind === "offline") return null;
  if (state.kind === "failed") return { text: state.message, problem: true };
  if (state.kind === "invalid") return { text: "Not serving: site setting cannot be used", problem: true };
  const info = state.data;
  const access = info.open.guest ? "Public" : "Private";
  if (info.serves === "redirect") {
    const status = info.status ?? 302;
    const kind = status === 301 || status === 308 ? "Permanent redirect" : "Temporary redirect";
    return { text: `${kind} (${status}) · ${access}`, problem: false };
  }
  if (info.serves === "files") {
    if (info.nothing === "folder") return { text: `Not serving: folder missing in ${info.version ?? "this version"}`, problem: true };
    if (info.nothing === "writer") return { text: "Not serving: writer no longer has access", problem: true };
    if (info.nothing === "version") return { text: "Not serving: no matching version", problem: true };
    if (info.nothing === "archive") return { text: "Not serving: no files or version withdrawn", problem: true };
    if (info.nothing !== undefined) return { text: `Not serving (${info.nothing})`, problem: true };
    return { text: `${info.version ? `Serving ${info.version}` : "Serving"} · ${access}`, problem: false };
  }
  if (info.serves === "flow") {
    if (info.nothing === "writer") return { text: "Not running: writer is not an administrator or lost access", problem: true };
    if (info.nothing === "version") return { text: "Not running: no allowed version matches", problem: true };
    if (info.nothing === "flow") return { text: "Not running: flow not allowed in this version", problem: true };
    if (info.nothing === "unloadable") return { text: "Not running: flow failed to start", problem: true };
    if (info.nothing === "entry") return { text: "Not running: package unavailable", problem: true };
    if (info.nothing !== undefined) return { text: `Not running (${info.nothing})`, problem: true };
    const what = info.version ? `Running ${info.version}${info.flow ? ` (${info.flow})` : ""}` : "Running";
    return { text: `${what} · ${access}`, problem: false };
  }
  return null;
}

/** GW2 host name check: 2+ lowercase labels of a-z/0-9/-, last starting with a letter, <= 253 bytes, not Atom's own host. */
function isHostName(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  if (!/^[a-z]/.test(labels[labels.length - 1]!)) return false;
  return host !== location.hostname.toLowerCase();
}

/** SC5: link to the site using Atom's own scheme and port, opened in another tab. */
function siteUrl(host: string, encodedPath: string): string | null {
  if (!isHostName(host)) return null;
  const port = location.port ? `:${location.port}` : "";
  return `${location.protocol}//${host}${port}${encodedPath}`;
}

/** Builds a name-ordered tree of addresses from a host and its subtree atoms. */
function buildTree(host: SiteAtom, atoms: SiteAtom[]): AddressNode {
  const byId = new Map<string, SiteAtom>();
  byId.set(host.id, host);
  for (const atom of atoms) {
    // Keep the fuller copy where both exist (host may already be whole).
    const existing = byId.get(atom.id);
    if (existing === undefined || (existing.doc === undefined && atom.doc !== undefined)) byId.set(atom.id, atom);
  }

  const childrenOf = new Map<string, Map<string, SiteAtom>>();
  const link = (parentId: string, child: SiteAtom) => {
    let kids = childrenOf.get(parentId);
    if (!kids) {
      kids = new Map();
      childrenOf.set(parentId, kids);
    }
    kids.set(child.id, child);
  };

  for (const atom of byId.values()) {
    if (atom.id === host.id) continue;
    if (atom.path && atom.path.length >= 2) {
      const start = atom.path.indexOf(host.id);
      if (start !== -1) {
        for (let i = start; i < atom.path.length - 1; i++) {
          const parentId = atom.path[i]!;
          const childId = atom.path[i + 1]!;
          const child = byId.get(childId);
          if (child) link(parentId, child);
        }
        continue;
      }
    }
    if (atom.parent_id && byId.has(atom.parent_id)) link(atom.parent_id, atom);
  }

  const make = (atom: SiteAtom, segments: string[]): AddressNode => {
    const kids = [...(childrenOf.get(atom.id)?.values() ?? [])].sort(byName);
    const encodedPath = segments.length === 0 ? "/" : `/${segments.map(encodeURIComponent).join("/")}`;
    const displayPath = segments.length === 0 ? "/" : `/${segments.join("/")}`;
    return {
      atom,
      segments,
      encodedPath,
      displayPath,
      children: kids.map(child => make(child, [...segments, child.name])),
    };
  };

  return make(byId.get(host.id)!, []);
}

/** Collects every node in `tree` whose doc declares `serves`. */
function servingNodes(node: AddressNode, out: AddressNode[] = []): AddressNode[] {
  if (servesDoc(node.atom) !== null) out.push(node);
  for (const child of node.children) servingNodes(child, out);
  return out;
}

/** Asks `GET /api/v1/gateway/served` for each node, with bounded concurrency. */
async function askServed(hostName: string, nodes: AddressNode[], existing: Map<string, ServedState>): Promise<{ served: Map<string, ServedState>; offline: boolean }> {
  const next = new Map(existing);
  const pending = nodes.filter(node => !next.has(node.atom.id));
  let offline = false;
  const BATCH = 8;
  for (let i = 0; i < pending.length; i += BATCH) {
    const slice = pending.slice(i, i + BATCH);
    const results = await Promise.all(
      slice.map(async node => {
        const at = `${hostName}${node.encodedPath}`;
        const answer = await api<ServedInfo>(`/api/v1/gateway/served?at=${encodeURIComponent(at)}`);
        if (answer.status === 0) return { id: node.atom.id, state: { kind: "offline" } as ServedState };
        if (answer.ok && answer.data !== null) {
          if (answer.data.address?.id !== node.atom.id) return { id: node.atom.id, state: { kind: "invalid" } as ServedState };
          return { id: node.atom.id, state: { kind: "answered", data: answer.data } as ServedState };
        }
        if (answer.status === 404) return { id: node.atom.id, state: { kind: "invalid" } as ServedState };
        return { id: node.atom.id, state: { kind: "failed", message: said((answer.data as { error?: string } | null)?.error) } as ServedState };
      }),
    );
    for (const item of results) {
      if (item.state.kind === "offline") offline = true;
      next.set(item.id, item.state);
    }
  }
  return { served: next, offline };
}

/**
 * SC4: fetches hosts under `gateway` that the signed-in user may get, a page at a time (H15).
 * A 404 on `gateway` or 403/404 on its children means the user may see no hosts, not an error.
 */
function useHosts(): { state: HostsState; loadMore: () => void; reload: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<HostsState>({ status: "loading" });

  const fetchReadablePage = useCallback(async (gatewayId: string, startAfter: string | null): Promise<{ hosts: AtomSeen[]; next: string | null } | { failed: string; offline: boolean } | { empty: true }> => {
    let cursor = startAfter;
    // If a page contains only list-only atoms (W7, no doc) and more pages exist, step forward until readable hosts or end.
    for (let steps = 0; steps < 20; steps++) {
      const query = cursor === null ? "" : `?after=${encodeURIComponent(cursor)}`;
      const answer = await api<{ atoms: AtomSeen[]; next: string | null }>(`/api/v1/atoms/${encodeURIComponent(gatewayId)}/children${query}`);
      if (answer.status === 0) return { failed: said("network.failed"), offline: true };
      if (answer.status === 403 || answer.status === 404) return { empty: true };
      if (!answer.ok || answer.data === null) return { failed: said((answer.data as { error?: string } | null)?.error), offline: false };
      // SC4: hosts the one who signed in may get (W7 omits `doc` where only `atom.list` holds).
      const readable = answer.data.atoms.filter(atom => atom.doc !== undefined);
      if (readable.length > 0 || answer.data.next === null) return { hosts: readable, next: answer.data.next };
      cursor = answer.data.next;
    }
    return { hosts: [], next: cursor };
  }, []);

  useEffect(() => {
    let gone = false;
    setState({ status: "loading" });
    void (async () => {
      const root = await api<AtomSeen>("/api/v1/urn/gateway");
      if (gone) return;
      if (root.status === 0) {
        setState({ status: "failed", message: said("network.failed"), offline: true });
        return;
      }
      if (root.status === 404) {
        setState({ status: "ready", gatewayId: null, hosts: [], next: null, loadingMore: false, moreError: null });
        return;
      }
      if (!root.ok || root.data === null) {
        setState({ status: "failed", message: said((root.data as { error?: string } | null)?.error), offline: false });
        return;
      }
      const page = await fetchReadablePage(root.data.id, null);
      if (gone) return;
      if ("empty" in page) {
        setState({ status: "ready", gatewayId: root.data.id, hosts: [], next: null, loadingMore: false, moreError: null });
      } else if ("failed" in page) {
        setState({ status: "failed", message: page.failed, offline: page.offline });
      } else {
        setState({ status: "ready", gatewayId: root.data.id, hosts: page.hosts, next: page.next, loadingMore: false, moreError: null });
      }
    })();
    return () => {
      gone = true;
    };
  }, [attempt, fetchReadablePage]);

  const loadMore = useCallback(() => {
    if (state.status !== "ready" || state.gatewayId === null || state.next === null || state.loadingMore) return;
    const { gatewayId, next } = state;
    setState(current => (current.status === "ready" ? { ...current, loadingMore: true, moreError: null } : current));
    void fetchReadablePage(gatewayId, next).then(page => {
      setState(current => {
        if (current.status !== "ready" || current.gatewayId !== gatewayId) return current;
        if ("empty" in page) return { ...current, next: null, loadingMore: false };
        if ("failed" in page) return { ...current, loadingMore: false, moreError: page.failed };
        return { ...current, hosts: [...current.hosts, ...page.hosts], next: page.next, loadingMore: false, moreError: null };
      });
    });
  }, [state, fetchReadablePage]);

  const reload = useCallback(() => setAttempt(n => n + 1), []);
  return { state, loadMore, reload };
}

/** SC5: fetches the open host's address tree and live `served` answers. */
function useHostTree(host: SiteAtom): { state: TreeState; loadMore: () => void; reload: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<TreeState>({ status: "loading" });
  const [collected, setCollected] = useState<SiteAtom[]>([]);
  const activeHost = useRef(host.id);
  activeHost.current = host.id;

  useEffect(() => {
    let gone = false;
    setState({ status: "loading" });
    setCollected([]);
    void (async () => {
      const answer = await api<{ atoms: SiteAtom[]; next: string | null }>(`/api/v1/atoms/${encodeURIComponent(host.id)}/subtree`);
      if (gone) return;
      if (answer.status === 0) {
        setState({ status: "failed", message: said("network.failed"), offline: true });
        return;
      }
      // If user may get the host but not list below it, still show the host itself.
      const atoms = answer.ok && answer.data !== null ? answer.data.atoms : answer.status === 403 ? [host] : null;
      if (atoms === null) {
        setState({ status: "failed", message: said((answer.data as { error?: string } | null)?.error), offline: false });
        return;
      }
      const root = buildTree(host, atoms);
      const { served, offline } = await askServed(host.name, servingNodes(root), new Map());
      if (gone) return;
      setCollected(atoms);
      setState({
        status: "ready",
        root,
        served,
        next: answer.ok && answer.data !== null ? answer.data.next : null,
        loadingMore: false,
        moreError: null,
        offline,
      });
    })();
    return () => {
      gone = true;
    };
  }, [host.id, attempt]);

  const loadMore = useCallback(() => {
    if (state.status !== "ready" || state.next === null || state.loadingMore) return;
    const targetId = host.id;
    const cursor = state.next;
    const existingServed = state.served;
    setState(current => (current.status === "ready" ? { ...current, loadingMore: true, moreError: null } : current));
    void (async () => {
      const answer = await api<{ atoms: SiteAtom[]; next: string | null }>(`/api/v1/atoms/${encodeURIComponent(targetId)}/subtree?after=${encodeURIComponent(cursor)}`);
      if (activeHost.current !== targetId) return;
      if (answer.status === 0) {
        setState(current => (current.status === "ready" ? { ...current, loadingMore: false, moreError: null, offline: true } : current));
        return;
      }
      if (!answer.ok || answer.data === null) {
        setState(current => (current.status === "ready" ? { ...current, loadingMore: false, moreError: said((answer.data as { error?: string } | null)?.error) } : current));
        return;
      }
      const merged = [...collected, ...answer.data.atoms];
      const root = buildTree(host, merged);
      const { served, offline } = await askServed(host.name, servingNodes(root), existingServed);
      if (activeHost.current !== targetId) return;
      setCollected(merged);
      setState({
        status: "ready",
        root,
        served,
        next: answer.data.next,
        loadingMore: false,
        moreError: null,
        offline,
      });
    })();
  }, [state, collected, host]);

  const reload = useCallback(() => setAttempt(n => n + 1), []);
  return { state, loadMore, reload };
}

/** UX5: once the list of hosts is there, restore scroll position when returning to it. */
function useScrollKept(ready: boolean, shown: unknown): void {
  useLayoutEffect(() => {
    if (!ready || scrollTo.value === null) return;
    window.scrollTo(0, scrollTo.value);
    scrollTo.value = null;
  }, [ready, shown]);
}

function Notice() {
  if (notice.value === null) return null;
  return (
    <Banner tone={notice.value.tone} action={notice.value.tone === "failure" ? { label: "Try again", onClick: () => void again() } : undefined}>
      {notice.value.text}
    </Banner>
  );
}

function chooseHost(host: AtomSeen, focus: boolean): void {
  site.value = host;
  go({ place: "sites", id: host.id }, {}, focus);
}

export function Sites() {
  if (seeking.value) {
    return (
      <>
        <TopBar title="Sites" search={sideBar.value ? undefined : openFind} />
        <Waiting />
      </>
    );
  }
  return columns.value ? <WideSites /> : <StackSites />;
}

/** Wide screen: hosts column beside the open host's address tree. */
function WideSites() {
  const openHost = site.value;
  const hosts = useHosts();
  return (
    <>
      <TopBar
        title={
          openHost ? (
            <span class="site-crumbs">
              <button type="button" class="site-crumb" onClick={() => go({ place: "sites", id: null })}>
                Sites
              </button>
              <span class="site-crumb-gap" aria-hidden="true">
                ›
              </span>
              <span class="site-crumb-here" aria-current="location">
                {openHost.name}
              </span>
            </span>
          ) : (
            "Sites"
          )
        }
      />
      <Notice />
      <div class="sites-columns">
        <div class="sites-list-pane">
          <HostList hosts={hosts} chosenId={openHost?.id ?? null} wide />
        </div>
        <section class="sites-detail-pane" aria-label={openHost ? openHost.name : "Site addresses"}>
          {openHost !== null ? (
            <HostAddresses key={openHost.id} host={openHost} />
          ) : hosts.state.status === "ready" && hosts.state.hosts.length > 0 ? (
            <Empty>Choose a site to see its addresses here.</Empty>
          ) : null}
        </section>
      </div>
    </>
  );
}

/** Phone and tablet: stack layout — either the list of hosts or the open host's addresses. */
function StackSites() {
  const openHost = site.value;
  const hosts = useHosts();
  useScrollKept(openHost === null && hosts.state.status !== "loading", openHost?.id ?? null);
  return (
    <>
      <TopBar
        title={openHost?.name ?? "Sites"}
        back={openHost ? { label: "Sites", onClick: () => up({ place: "sites", id: null }) } : undefined}
        search={sideBar.value ? undefined : openFind}
      />
      <Notice />
      <div class="sites-stack">
        {openHost ? <HostAddresses key={openHost.id} host={openHost} /> : <HostList hosts={hosts} chosenId={null} wide={false} />}
      </div>
    </>
  );
}

function HostList({ hosts, chosenId, wide }: { hosts: ReturnType<typeof useHosts>; chosenId: string | null; wide: boolean }) {
  const { state, loadMore, reload } = hosts;
  if (state.status === "loading") return <Waiting />;
  if (state.status === "failed") {
    if (notice.value?.tone === "failure") return null;
    if (state.offline) {
      return (
        <Banner tone="failure" action={{ label: "Try again", onClick: reload }}>
          {state.message}
        </Banner>
      );
    }
    return <Empty>{state.message}</Empty>;
  }
  if (state.hosts.length === 0 && state.next === null)
    return (
      <EmptyView title="No sites" sign="sites">
        Atom serves no site to you.
      </EmptyView>
    );
  return (
    <>
      {state.hosts.length > 0 ? (
        <List label="Sites">
          {state.hosts.map(host => (
            <Row
              key={host.id}
              title={host.name}
              detail={hostRowDetail(host)}
              chevron
              state={wide && chosenId === host.id ? "focus" : undefined}
              onClick={() => chooseHost(host, !wide)}
            />
          ))}
        </List>
      ) : null}
      {state.moreError ? <Banner tone="failure">{state.moreError}</Banner> : null}
      {state.next !== null ? (
        <div class="sites-more">
          <Button kind="plain" onClick={loadMore}>
            {state.loadingMore ? "Loading…" : "Load more"}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function HostAddresses({ host }: { host: SiteAtom }) {
  const { state, loadMore, reload } = useHostTree(host);
  if (state.status === "loading") return <Waiting />;
  if (state.status === "failed") {
    if (notice.value?.tone === "failure") return null;
    if (state.offline) {
      return (
        <Banner tone="failure" action={{ label: "Try again", onClick: reload }}>
          {state.message}
        </Banner>
      );
    }
    return <Empty>{state.message}</Empty>;
  }
  const hasAny = servesDoc(state.root.atom) !== null || state.root.children.length > 0;
  if (!hasAny) return <Empty>This host serves nothing yet.</Empty>;
  return (
    <>
      {state.offline && notice.value?.tone !== "failure" ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: reload }}>
          {said("network.failed")}
        </Banner>
      ) : null}
      {state.moreError ? <Banner tone="failure">{state.moreError}</Banner> : null}
      <div class="site-tree">
        <ul class="address-tree" aria-label={`Addresses of ${host.name}`}>
          <AddressItem host={host.name} node={state.root} served={state.served} depth={0} />
        </ul>
        {state.next !== null ? (
          <div class="sites-more">
            <Button kind="plain" onClick={loadMore}>
              {state.loadingMore ? "Loading…" : "Load more"}
            </Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

function AddressItem({ host, node, served, depth }: { host: string; node: AddressNode; served: Map<string, ServedState>; depth: number }) {
  const configured = configuredSummary(node.atom);
  const live = configured !== null ? liveSummary(served.get(node.atom.id)) : null;
  const href = configured !== null ? siteUrl(host, node.encodedPath) : null;
  const label = depth === 0 ? "/" : node.atom.name;
  return (
    <li class="address-item">
      <div class="address-row">
        <div class="address-info">
          <div class="address-head">
            <span class="address-name">{label}</span>
            {depth > 1 ? <span class="address-path">{node.displayPath}</span> : null}
          </div>
          {live !== null ? (
            <p class={live.problem ? "address-live problem" : "address-live"}>
              {live.problem ? <AlertIcon small /> : null}
              <span>{live.text}</span>
            </p>
          ) : null}
          {configured !== null ? (
            <p class="address-configured">
              <span>{configured.text}</span>
              {configured.extra ? <span class="address-extra">{configured.extra}</span> : null}
            </p>
          ) : null}
        </div>
        {href !== null ? (
          <a
            class={live?.problem ? "site-open subdued" : "site-open"}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${host}${node.displayPath} in a new tab`}
          >
            <span>Open</span>
            <ExternalIcon />
          </a>
        ) : null}
      </div>
      {node.children.length > 0 ? (
        <ul class={depth >= 4 ? "address-children flat" : "address-children"}>
          {node.children.map(child => (
            <AddressItem key={child.atom.id} host={host} node={child} served={served} depth={depth + 1} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
