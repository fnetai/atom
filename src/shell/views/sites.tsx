// Sites (SC4, SC5 in the-shell-screens.md): the hosts under `gateway` that the one who signed in
// may get, a page at a time (H15), and for an open host its tree of addresses by their names,
// what each says it serves (GW6), what `GET /api/v1/gateway/served` answers now (GW14), and a
// link to open the site in another tab (never framed).

import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { compareNames } from "../../shared/sort-key";
import { addressOf, again, go, replaceView, syncDocumentTitle, up } from "../address";
import { stepUpFromGone } from "../address-routes";
import { plainShown } from "../announce";
import { api, isRetryableStatus } from "../api";
import { focusViewTitle, onLiveNotice, sameAtom, scheduleRefresh, useListFocus } from "../live";
import { gatewayId, me, notice, openFind, scrollTo, seeking, site, tries, type AtomSeen } from "../state";
import { AlertIcon, Banner, Button, Waiting } from "../ui/components";
import { Empty, EmptyView } from "../ui/empty-view";
import { ExternalIcon } from "../ui/icons";
import { Crumbs } from "../ui/crumbs";
import { putBack } from "../panes-back";
import { sideBar } from "../ui/layout";
import { ListDetail, type ListDetailEntry } from "../ui/list-detail";
import { said, VIEW_GONE } from "../words";
import { asWords } from "../wording";

/** LV6: paginated lists re-read up to the pages already loaded, capped at 5 pages. */
const MAX_REFRESH_PAGES = 5;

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
  | { status: "failed"; message: string; offline: boolean; retryable: boolean };

type TreeState =
  | { status: "loading" }
  | { status: "ready"; root: AddressNode; served: Map<string, ServedState>; next: string | null; loadingMore: boolean; moreError: string | null; offline: boolean }
  | { status: "failed"; message: string; offline: boolean; retryable: boolean };

/** Natural, case- and accent-folded name order matching the store (H14). */
const byName = (a: { name: string }, b: { name: string }): number => compareNames(a.name, b.name);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether an atom's doc declares a `serves` object (GW6). */
function servesDoc(atom: AtomSeen): Record<string, unknown> | null {
  const serves = atom.doc?.serves;
  return isObject(serves) ? serves : null;
}

const SINGLE_COMP = /^(\^|~|>=|<=|>|<|=)?\s*(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

/** Formats one semver comparator into people's words, or null if not a simple comparator. */
function plainComparator(token: string): string | null {
  const m = SINGLE_COMP.exec(token.trim());
  if (m === null) return null;
  const op = m[1] ?? "";
  const ver = m[2]!;
  if (op === "" || op === "=") return `version ${ver}`;
  if (op === "^" || op === ">=") return `version ${ver} or newer`;
  if (op === "~") return `version ${ver} patches`;
  if (op === "<=") return `up to version ${ver}`;
  if (op === ">") return `newer than version ${ver}`;
  if (op === "<") return `before version ${ver}`;
  return `version ${ver}`;
}

/** GW10: the version an address asks for, `*` when it says none; `null` when what it says is no version. */
function askedVersion(said: unknown): string | null {
  if (said === undefined) return "*";
  return typeof said === "string" && said.trim() !== "" ? said.trim() : null;
}

/** UX6: turns a version or semver range into people's words (never raw `^1.0.0`, `>=1.0.0 <2.0.0`, or `*`). */
function plainVersion(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "*" || trimmed.toLowerCase() === "x") return "always the newest version";
  const branches = trimmed.split(/\s*\|\|\s*/);
  const formattedBranches: string[] = [];
  for (const branch of branches) {
    const parts = branch.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return `version ${plainShown(trimmed)}`;
    const formattedParts: string[] = [];
    for (const part of parts) {
      const words = plainComparator(part);
      if (words === null) return `version ${plainShown(trimmed)}`;
      formattedParts.push(words);
    }
    formattedBranches.push(formattedParts.join(", "));
  }
  return formattedBranches.join(" or ");
}

/** A flow's address runs the highest version that may run (F4), so its newest is said with that. */
function plainFlowVersion(raw: string): string {
  const words = plainVersion(raw);
  return words === "always the newest version" ? `${words} allowed to run` : words;
}

/** UX6: turns a flow identifier into people's words, omitting the default `main` flow and avoiding doubled "flow". */
function plainFlowName(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "main") return null;
  const words = plainShown(asWords(trimmed));
  return /\bflow$/i.test(words) ? words : `${words} flow`;
}

/** Structured human summary of what an atom says it serves (GW6, UX6, MK13), for an address row. */
function configuredSummary(atom: AtomSeen, healthyLive = false, liveVersion?: string): ComponentChildren | null {
  const serves = servesDoc(atom);
  if (serves === null) return null;
  if (isObject(serves.files)) {
    const of = typeof serves.files.of === "string" ? serves.files.of.trim() : "";
    const rawVer = askedVersion(serves.files.version);
    const ver = rawVer === null ? null : plainVersion(rawVer);
    const folder = typeof serves.files.folder === "string" ? serves.files.folder.trim() : "";
    const showVer = ver !== null && (!healthyLive || liveVersion === undefined || rawVer !== liveVersion);
    if (healthyLive) {
      if (!of && !showVer && !folder) return null;
      return (
        <>
          {of ? (
            <>
              From <bdi dir="auto">{plainShown(of)}</bdi>
            </>
          ) : showVer ? (
            <>{ver![0]!.toUpperCase() + ver!.slice(1)}</>
          ) : (
            <>
              Folder <bdi dir="auto">{plainShown(folder)}</bdi>
            </>
          )}
          {of && showVer ? <>, {ver}</> : null}
          {(of || showVer) && folder ? (
            <>
              {" "}
              · folder <bdi dir="auto">{plainShown(folder)}</bdi>
            </>
          ) : null}
        </>
      );
    }
    return (
      <>
        {of ? (
          <>
            Files from <bdi dir="auto">{plainShown(of)}</bdi>
          </>
        ) : (
          "Files"
        )}
        {ver ? <>, {ver}</> : null}
        {folder ? (
          <>
            {" "}
            · folder <bdi dir="auto">{plainShown(folder)}</bdi>
          </>
        ) : null}
      </>
    );
  }
  if (isObject(serves.redirect)) {
    const to = typeof serves.redirect.to === "string" ? serves.redirect.to.trim() : "";
    const rest = serves.redirect.rest === true ? " (keeping the path)" : "";
    return to ? (
      <>
        Redirects to <bdi dir="auto">{plainShown(to)}</bdi>
        {rest}
      </>
    ) : (
      "Redirect"
    );
  }
  if (isObject(serves.flow)) {
    const of = typeof serves.flow.of === "string" ? serves.flow.of.trim() : "";
    const rawVer = askedVersion(serves.flow.version);
    const ver = rawVer === null ? null : plainFlowVersion(rawVer);
    const showVer = ver !== null && (!healthyLive || liveVersion === undefined || rawVer !== liveVersion);
    if (healthyLive) {
      if (!of && !showVer) return null;
      return (
        <>
          {of ? (
            <>
              From <bdi dir="auto">{plainShown(of)}</bdi>
            </>
          ) : (
            <>{ver![0]!.toUpperCase() + ver!.slice(1)}</>
          )}
          {of && showVer ? <>, {ver}</> : null}
        </>
      );
    }
    const flowLabel = typeof serves.flow.flow === "string" ? plainFlowName(serves.flow.flow) : null;
    return (
      <>
        Runs {flowLabel ? <bdi dir="auto">{flowLabel}</bdi> : "flow"}
        {of ? (
          <>
            {" "}
            from <bdi dir="auto">{plainShown(of)}</bdi>
          </>
        ) : null}
        {ver ? <>, {ver}</> : null}
      </>
    );
  }
  return "Unrecognized site setting";
}

/** Short one-line detail for a host row in the list of hosts (never a type name, UX6, MK13). */
function hostRowDetail(host: AtomSeen): ComponentChildren | undefined {
  const serves = servesDoc(host);
  if (serves === null) return undefined;
  if (isObject(serves.files) && typeof serves.files.of === "string" && serves.files.of.trim() !== "") {
    return (
      <>
        Files from <bdi dir="auto">{plainShown(serves.files.of.trim())}</bdi>
      </>
    );
  }
  if (isObject(serves.redirect) && typeof serves.redirect.to === "string" && serves.redirect.to.trim() !== "") {
    return (
      <>
        Redirects to <bdi dir="auto">{plainShown(serves.redirect.to.trim())}</bdi>
      </>
    );
  }
  if (isObject(serves.flow) && typeof serves.flow.of === "string" && serves.flow.of.trim() !== "") {
    return (
      <>
        Flow from <bdi dir="auto">{plainShown(serves.flow.of.trim())}</bdi>
      </>
    );
  }
  return undefined;
}

/** GW14 live status in people's words (UX6, SC5, MK13). Offline is said once in the banner (UX5). */
function liveSummary(state: ServedState | undefined): { text: ComponentChildren; problem: boolean } | null {
  if (state === undefined || state.kind === "offline") return null;
  if (state.kind === "failed") return { text: state.message, problem: true };
  if (state.kind === "invalid") return { text: "Not serving: site setting cannot be used", problem: true };
  const info = state.data;
  const access = info.open.guest ? "Public" : "Private";
  if (info.serves === "redirect") {
    const status = info.status ?? 302;
    const kind = status === 301 || status === 308 ? "Permanent redirect" : "Temporary redirect";
    return { text: `${kind} · ${access}`, problem: false };
  }
  if (info.serves === "files") {
    if (info.nothing === "folder") {
      return {
        text: (
          <>
            Not serving: folder missing in {info.version ? `version ${plainShown(info.version)}` : "this version"}
          </>
        ),
        problem: true,
      };
    }
    if (info.nothing === "writer") return { text: "Not serving: writer no longer has access", problem: true };
    if (info.nothing === "version") return { text: "Not serving: no matching version", problem: true };
    if (info.nothing === "archive") return { text: "Not serving: no files or version withdrawn", problem: true };
    if (info.nothing !== undefined) return { text: "Not serving", problem: true };
    return { text: `${info.version ? `Serving version ${plainShown(info.version)}` : "Serving"} · ${access}`, problem: false };
  }
  if (info.serves === "flow") {
    if (info.nothing === "writer") return { text: "Not running: writer is not an administrator or lost access", problem: true };
    if (info.nothing === "version") return { text: "Not running: no allowed version matches", problem: true };
    if (info.nothing === "flow") return { text: "Not running: flow not allowed in this version", problem: true };
    if (info.nothing === "unloadable") return { text: "Not running: flow failed to start", problem: true };
    if (info.nothing === "entry") return { text: "Not running: package unavailable", problem: true };
    if (info.nothing !== undefined) return { text: "Not running", problem: true };
    const flowLabel = info.flow ? plainFlowName(info.flow) : null;
    return {
      text: (
        <>
          Running
          {flowLabel ? (
            <>
              {" "}
              <bdi dir="auto">{flowLabel}</bdi>
            </>
          ) : null}
          {info.version ? (flowLabel ? `, version ${plainShown(info.version)}` : ` version ${plainShown(info.version)}`) : null} · {access}
        </>
      ),
      problem: false,
    };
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
async function askServed(hostName: string, nodes: AddressNode[], existing: Map<string, ServedState>, passive = false): Promise<{ served: Map<string, ServedState>; offline: boolean }> {
  const next = new Map(existing);
  const pending = nodes.filter(node => !next.has(node.atom.id));
  let offline = false;
  const BATCH = 8;
  for (let i = 0; i < pending.length; i += BATCH) {
    const slice = pending.slice(i, i + BATCH);
    const results = await Promise.all(
      slice.map(async node => {
        const at = `${hostName}${node.encodedPath}`;
        const answer = await api<ServedInfo>(`/api/v1/gateway/served?at=${encodeURIComponent(at)}`, passive ? { passive: true } : {});
        // LV6: on passive refreshes, treat network/5xx/429/401 as transient so existing good `served` summaries stay intact.
        if (answer.status === 0 || (passive && (answer.status >= 500 || answer.status === 429 || answer.status === 401))) {
          return { id: node.atom.id, state: { kind: "offline" } as ServedState };
        }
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
  const pagesRef = useRef(1);

  const fetchReadablePage = useCallback(async (gid: string, startAfter: string | null, passive = false): Promise<{ hosts: AtomSeen[]; next: string | null } | { failed: string; offline: boolean; retryable: boolean } | { empty: true }> => {
    let cursor = startAfter;
    // If a page contains only list-only atoms (W7, no doc) and more pages exist, step forward until readable hosts or end.
    for (let steps = 0; steps < 20; steps++) {
      const query = cursor === null ? "" : `?after=${encodeURIComponent(cursor)}`;
      const answer = await api<{ atoms: AtomSeen[]; next: string | null }>(`/api/v1/atoms/${encodeURIComponent(gid)}/children${query}`, passive ? { passive: true } : {});
      if (answer.status === 0) return { failed: said("network.failed"), offline: true, retryable: true };
      if (answer.status === 403 || answer.status === 404) return { empty: true };
      if (!answer.ok || answer.data === null) return { failed: said((answer.data as { error?: string } | null)?.error), offline: false, retryable: isRetryableStatus(answer.status) };
      // SC4: hosts the one who signed in may get (W7 omits `doc` where only `atom.list` holds).
      const readable = answer.data.atoms.filter(atom => atom.doc !== undefined);
      if (readable.length > 0 || answer.data.next === null) return { hosts: readable, next: answer.data.next };
      cursor = answer.data.next;
    }
    return { hosts: [], next: cursor };
  }, []);

  useEffect(() => {
    let gone = false;
    pagesRef.current = 1;
    setState({ status: "loading" });
    void (async () => {
      const root = await api<AtomSeen>("/api/v1/urn/gateway");
      if (gone) return;
      if (root.status === 0) {
        setState({ status: "failed", message: said("network.failed"), offline: true, retryable: true });
        return;
      }
      if (root.status === 404) {
        gatewayId.value = null;
        setState({ status: "ready", gatewayId: null, hosts: [], next: null, loadingMore: false, moreError: null });
        return;
      }
      if (!root.ok || root.data === null) {
        setState({ status: "failed", message: said((root.data as { error?: string } | null)?.error), offline: false, retryable: isRetryableStatus(root.status) });
        return;
      }
      gatewayId.value = root.data.id;
      const page = await fetchReadablePage(root.data.id, null);
      if (gone) return;
      if ("empty" in page) {
        setState({ status: "ready", gatewayId: root.data.id, hosts: [], next: null, loadingMore: false, moreError: null });
      } else if ("failed" in page) {
        setState({ status: "failed", message: page.failed, offline: page.offline, retryable: page.retryable });
      } else {
        setState({ status: "ready", gatewayId: root.data.id, hosts: page.hosts, next: page.next, loadingMore: false, moreError: null });
      }
    })();

    // LV6, LV7: passively refresh up to loaded pages (capped at 5) without flashing Waiting or wiping on failure.
    let pendingReset = false;
    const unsub = onLiveNotice(ev => {
      const gid = gatewayId.value;
      const isReset = ev.kind === "reset";
      const hit = isReset || (gid !== null ? (ev.atoms?.includes(gid) ?? false) : Boolean(ev.roots));
      if (!hit) return;
      if (isReset) pendingReset = true;
      scheduleRefresh("sites:hosts", async () => {
        const recheckRoot = pendingReset;
        pendingReset = false;
        if (gone) return;
        let targetGid = gatewayId.value;
        if (targetGid === null || recheckRoot) {
          const root = await api<AtomSeen>("/api/v1/urn/gateway", { passive: true });
          if (gone || root.status === 0 || root.status >= 500 || root.status === 429 || root.status === 401) return;
          if (root.status === 404) {
            gatewayId.value = null;
            setState({ status: "ready", gatewayId: null, hosts: [], next: null, loadingMore: false, moreError: null });
            return;
          }
          if (!root.ok || root.data === null) return;
          targetGid = root.data.id;
          gatewayId.value = targetGid;
        }
        const pages = Math.min(Math.max(1, pagesRef.current), MAX_REFRESH_PAGES);
        const collected: AtomSeen[] = [];
        let cursor: string | null = null;
        for (let p = 0; p < pages; p++) {
          const res = await fetchReadablePage(targetGid, cursor, true);
          if (gone) return;
          if ("failed" in res) return;
          if ("empty" in res) {
            setState({ status: "ready", gatewayId: targetGid, hosts: [], next: null, loadingMore: false, moreError: null });
            return;
          }
          collected.push(...res.hosts);
          cursor = res.next;
          if (cursor === null) break;
        }
        setState({ status: "ready", gatewayId: targetGid, hosts: collected, next: cursor, loadingMore: false, moreError: null });
      });
    });

    return () => {
      gone = true;
      unsub();
    };
  }, [attempt, fetchReadablePage]);

  const loadMore = useCallback(() => {
    if (state.status !== "ready" || state.gatewayId === null || state.next === null || state.loadingMore) return;
    const { gatewayId: gid, next } = state;
    setState(current => (current.status === "ready" ? { ...current, loadingMore: true, moreError: null } : current));
    void fetchReadablePage(gid, next).then(page => {
      setState(current => {
        if (current.status !== "ready" || current.gatewayId !== gid) return current;
        if ("empty" in page) return { ...current, next: null, loadingMore: false };
        if ("failed" in page) return { ...current, loadingMore: false, moreError: page.failed };
        pagesRef.current = Math.min(MAX_REFRESH_PAGES, pagesRef.current + 1);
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
  const retryCount = tries.value;
  const [state, setState] = useState<TreeState>({ status: "loading" });
  const [collected, setCollected] = useState<SiteAtom[]>([]);
  const activeHost = useRef(host.id);
  activeHost.current = host.id;
  const hostRef = useRef(host);
  hostRef.current = host;
  const pagesRef = useRef(1);

  useEffect(() => {
    let gone = false;
    pagesRef.current = 1;
    setState({ status: "loading" });
    setCollected([]);
    const who = me.value?.id ?? null;
    void (async () => {
      const currentHost = hostRef.current;
      const answer = await api<{ atoms: SiteAtom[]; next: string | null }>(`/api/v1/atoms/${encodeURIComponent(currentHost.id)}/subtree`);
      if (gone) return;
      if (answer.status === 0) {
        setState({ status: "failed", message: said("network.failed"), offline: true, retryable: true });
        return;
      }
      // If user may get the host but not list below it, still show the host itself.
      const atoms = answer.ok && answer.data !== null ? answer.data.atoms : answer.status === 403 ? [currentHost] : null;
      if (atoms === null) {
        setState({ status: "failed", message: said((answer.data as { error?: string } | null)?.error), offline: false, retryable: isRetryableStatus(answer.status) });
        return;
      }
      const root = buildTree(currentHost, atoms);
      const { served, offline } = await askServed(currentHost.name, servingNodes(root), new Map());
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

    // LV6, LV7: passively refresh the open host and up to 5 loaded subtree pages + `served` summaries.
    const unsub = onLiveNotice(ev => {
      const targetId = host.id;
      const gid = gatewayId.value;
      const hit = ev.kind === "reset" || (ev.subtrees?.includes(targetId) ?? false) || (gid !== null && (ev.atoms?.includes(gid) ?? false));
      if (!hit) return;
      scheduleRefresh(`sites:tree:${targetId}`, async () => {
        if (gone || activeHost.current !== targetId || me.value?.id !== who) return;
        const [gwRes, hostRes] = await Promise.all([
          gatewayId.value !== null ? Promise.resolve({ ok: true, status: 200, data: { id: gatewayId.value } as AtomSeen }) : api<AtomSeen>("/api/v1/urn/gateway", { passive: true }),
          api<SiteAtom>(`/api/v1/atoms/${encodeURIComponent(targetId)}`, { passive: true }),
        ]);
        if (gone || activeHost.current !== targetId || me.value?.id !== who) return;
        // LV6: only treat 404/403 (or host moved out of gateway) as gone; transient 0/401/429/5xx leave the view intact.
        const transient = (s: number) => s === 0 || s >= 500 || s === 429 || s === 401;
        if (transient(gwRes.status) || transient(hostRes.status)) return;
        const gidNow = gwRes.ok && gwRes.data !== null ? gwRes.data.id : null;
        if (gidNow !== null) gatewayId.value = gidNow;
        // LV7: host removed, lost access, or moved out of gateway -> step up cleanly to `/sites`.
        if (!hostRes.ok || hostRes.data === null || gidNow === null || hostRes.data.parent_id !== gidNow) {
          stepUpFromGone({ place: "sites", id: null }, addressOf({ place: "sites", id: targetId }), VIEW_GONE);
          return;
        }
        const freshHost = hostRes.data;
        if (site.value?.id === targetId && !sameAtom(site.value, freshHost)) {
          site.value = freshHost;
          syncDocumentTitle();
        }
        const pages = Math.min(Math.max(1, pagesRef.current), MAX_REFRESH_PAGES);
        const atoms: SiteAtom[] = [];
        let cursor: string | null = null;
        for (let p = 0; p < pages; p++) {
          const query: string = cursor === null ? "" : `?after=${encodeURIComponent(cursor)}`;
          const sub = await api<{ atoms: SiteAtom[]; next: string | null }>(`/api/v1/atoms/${encodeURIComponent(targetId)}/subtree${query}`, { passive: true });
          if (gone || activeHost.current !== targetId || me.value?.id !== who) return;
          if (transient(sub.status)) return;
          if (sub.status === 404) {
            stepUpFromGone({ place: "sites", id: null }, addressOf({ place: "sites", id: targetId }), VIEW_GONE);
            return;
          }
          if (sub.status === 403) {
            atoms.length = 0;
            atoms.push(freshHost);
            cursor = null;
            break;
          }
          if (!sub.ok || sub.data === null) return;
          atoms.push(...sub.data.atoms);
          cursor = sub.data.next;
          if (cursor === null) break;
        }
        const nextRoot = buildTree(freshHost, atoms);
        // LV6: existing rows and `served` summaries remain visible while fresh `served` answers are in flight.
        const { served: freshServed, offline } = await askServed(freshHost.name, servingNodes(nextRoot), new Map(), true);
        if (gone || activeHost.current !== targetId || me.value?.id !== who) return;
        setCollected(atoms);
        setState(prev => ({
          status: "ready",
          root: nextRoot,
          served: offline && prev.status === "ready" ? prev.served : freshServed,
          next: cursor,
          loadingMore: false,
          moreError: null,
          offline: false,
        }));
      });
    });

    return () => {
      gone = true;
      unsub();
    };
  }, [host.id, attempt, retryCount]);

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
      const root = buildTree(hostRef.current, merged);
      const { served, offline } = await askServed(hostRef.current.name, servingNodes(root), existingServed);
      if (activeHost.current !== targetId) return;
      pagesRef.current = Math.min(MAX_REFRESH_PAGES, pagesRef.current + 1);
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

/** UX5, UX20: once the list of hosts is there, each pane goes back to where it was scrolled (the page, on a phone). */
function useScrollKept(ready: boolean, shown: unknown): void {
  useLayoutEffect(() => {
    if (!ready || scrollTo.value === null) return;
    putBack(scrollTo.value);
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
  const wide = sideBar.value;
  const openHost = site.value;
  const hosts = useHosts();
  const listRef = useRef<HTMLDivElement>(null);
  const { state, loadMore, reload } = hosts;

  const hostIds = state.status === "ready" ? state.hosts.map(h => h.id) : [];
  useListFocus(listRef, hostIds, focusViewTitle);
  useScrollKept((wide || openHost === null) && !seeking.value && state.status !== "loading", openHost?.id ?? null);

  const toHostEntry = (host: AtomSeen): ListDetailEntry<string> => ({
    id: host.id,
    liveId: host.id,
    title: plainShown(host.name),
    titleContent: <bdi dir="auto">{plainShown(host.name)}</bdi>,
    stateLine: hostRowDetail(host),
    renderDetail: () => <HostAddresses key={host.id} host={host} />,
  });

  const entries: ListDetailEntry<string>[] = state.status === "ready" ? state.hosts.map(toHostEntry) : [];
  const inList = openHost !== null && state.status === "ready" && state.hosts.some(h => h.id === openHost.id);
  const activeEntry: ListDetailEntry<string> | null = openHost !== null && !inList ? toHostEntry(openHost) : null;

  // Keep `site` synced only for explicit picks (never mutating history on initial auto-selection).
  const handleSelect = (id: string, replace?: boolean) => {
    const found = state.status === "ready" ? state.hosts.find(h => h.id === id) : undefined;
    if (replace) {
      if (found) site.value = found;
      replaceView({ place: "sites", id }, {}, false);
    } else if (found) chooseHost(found, !wide);
    else go({ place: "sites", id }, {}, !wide);
  };

  const topBannerNode = <Notice />;

  const wholeState =
    state.status === "loading" && openHost === null ? (
      <Waiting />
    ) : state.status === "failed" && openHost === null ? (
      notice.value?.tone === "failure" ? null : state.retryable ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: reload }}>
          {state.message}
        </Banner>
      ) : (
        <Empty>{state.message}</Empty>
      )
    ) : undefined;

  const listEmptyNode =
    state.status === "loading" ? (
      <Waiting />
    ) : state.status === "failed" ? (
      notice.value?.tone === "failure" ? null : state.retryable ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: reload }}>
          {state.message}
        </Banner>
      ) : (
        <Empty>{state.message}</Empty>
      )
    ) : undefined;

  const loadMoreFooter =
    state.status === "ready" && (state.moreError || state.next !== null) ? (
      <div class="sites-more">
        {state.moreError ? <Banner tone="failure">{state.moreError}</Banner> : null}
        {state.next !== null ? (
          <Button kind="plain" busy={state.loadingMore} onClick={loadMore}>
            Load more
          </Button>
        ) : null}
      </div>
    ) : undefined;

  const topBarTitle =
    openHost !== null ? (
      <Crumbs
        items={[
          { key: "sites", label: "Sites", onClick: () => go({ place: "sites", id: null }) },
          { key: openHost.id, label: openHost.name, current: true },
        ]}
      />
    ) : (
      "Sites"
    );

  return (
    <ListDetail
      placeId="sites"
      placeTitle="Sites"
      topBarTitle={topBarTitle}
      entries={entries}
      activeEntry={activeEntry}
      selectedId={openHost?.id ?? null}
      onSelect={handleSelect}
      onBackToList={() => up({ place: "sites", id: null })}
      topBanner={topBannerNode}
      wholeState={wholeState}
      listEmpty={listEmptyNode}
      empty={
        state.status === "ready" && state.hosts.length === 0 && state.next === null ? (
          <EmptyView title="No sites" sign="sites">
            avioos serves no site to you.
          </EmptyView>
        ) : undefined
      }
      listFooter={loadMoreFooter}
      listPaneRef={listRef}
      listPaneClass="sites-list-pane"
      detailPaneClass="sites-detail-pane"
      splitClass="sites-columns"
      deferFocus={seeking.value}
    />
  );
}

function HostAddresses({ host }: { host: SiteAtom }) {
  const treeRef = useRef<HTMLDivElement>(null);
  const { state, loadMore, reload } = useHostTree(host);
  const openLinkIds =
    state.status === "ready"
      ? [
          ...servingNodes(state.root)
            .filter(n => siteUrl(host.name, n.encodedPath) !== null)
            .map(n => n.atom.id),
          ...(state.next !== null ? ["sites:more"] : []),
        ]
      : [];
  useListFocus(treeRef, openLinkIds, focusViewTitle);
  if (state.status === "loading") return <Waiting />;
  if (state.status === "failed") {
    if (notice.value?.tone === "failure") return null;
    if (state.retryable) {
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
    <div ref={treeRef}>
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
            <Button kind="plain" busy={state.loadingMore} onClick={loadMore}>
              Load more
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function AddressItem({ host, node, served, depth }: { host: string; node: AddressNode; served: Map<string, ServedState>; depth: number }) {
  const hasServes = servesDoc(node.atom) !== null;
  const servedState = hasServes ? served.get(node.atom.id) : undefined;
  const live = hasServes ? liveSummary(servedState) : null;
  const liveVersion = servedState?.kind === "answered" ? servedState.data.version : undefined;
  const configured = configuredSummary(node.atom, live !== null && !live.problem, liveVersion);
  const href = hasServes ? siteUrl(host, node.encodedPath) : null;
  const label = depth === 0 ? "/" : node.atom.name;
  return (
    <li class="address-item">
      <div class="address-row">
        <div class="address-info">
          <div class="address-head">
            <span class="address-name">
              <bdi dir="auto">{plainShown(label)}</bdi>
            </span>
            {depth > 1 ? (
              <span class="address-path">
                <bdi dir="auto">{plainShown(node.displayPath)}</bdi>
              </span>
            ) : null}
          </div>
          {live !== null ? (
            <p class={live.problem ? "address-live problem" : "address-live"}>
              {live.problem ? <AlertIcon small /> : null}
              <span>{live.text}</span>
            </p>
          ) : null}
          {configured !== null ? <p class="address-configured">{configured}</p> : null}
        </div>
        {href !== null ? (
          <a
            data-live-id={node.atom.id}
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
