// Part 6a (UX1, SC1, OW14, AG4, AG11): You — shared List-Detail with four entries:
// Who you are, Where you are signed in, Who works for you, and What you share, and with whom.
// Preserves `/you/agents/<id>` for one agent's page.

import { signal } from "@preact/signals";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { go, replaceView, up } from "../address";
import { visibleChars } from "../../shared/shown";
import { announce, asShown, plainShown } from "../announce";
import { api } from "../api";
import { AGENT_WORDS, isExpiringWithinDays } from "../agent-words";
import {
  bumpAgentsChanged,
  loadMyAgents,
  myAgentsError,
  myAgentsList,
  myAgentsSeq,
  signOutIfSessionEnded,
  type AgentSummary,
  type CreatedAgentResult,
} from "../agents-data";
import { NETWORK_FAILED } from "../common-words";
import { isFolder } from "../kinds";
import { onLiveNotice, onLiveReconnect, scheduleRefresh } from "../live";
import { MY_ATOMS } from "../names";
import { signOut } from "../session";
import { canApplyLateFocus } from "../late-focus";
import { findViewTitle, me, notice, openFind, pendingFocusListDetail, stopAllOpen, updateDot, youAgent, youEntry, type YouEntryId } from "../state";
import { Badge } from "../ui/badge";
import { ActivityIcon, Avatar, Banner, Button, Chevron, Section, SettingsIcon, TopBar, Waiting } from "../ui/components";
import { Empty } from "../ui/empty-view";
import { Field } from "../ui/field";
import { AgentIcon } from "../ui/agent-icon";
import { AtomKindIcon, PersonIcon, SessionsIcon, ShareIcon } from "../ui/icons";
import { sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { useSystemUpdate } from "../update-data";
import { createPasskeyResponse, webAuthnSupported, type CreationOptionsJson } from "../webauthn";
import { locale, saidWhen } from "../when";
import { saidUntil } from "../when-fully";
import { said } from "../words";
import { ListDetail, type ListDetailEntry } from "../ui/list-detail";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

interface WayItem {
  id: string;
  kind: "password" | "passkey" | "provider" | "app" | "recovery";
  name?: string | null;
  email?: string | null;
  at?: string | null;
  used?: string | null;
}

interface SessionItem {
  id: string;
  began: string;
  used: string;
  ends: string;
  how: string;
  label?: string;
  this: boolean;
}

interface ShareRecipient {
  kind: "user" | "group";
  name: string | null;
  builtin?: "authenticated" | "unauthenticated";
  role: string;
}

interface SharedAtomItem {
  id: string;
  name: string;
  type: string;
  is_directory: boolean;
  with: ShareRecipient[];
}

type LoadState<T> = { status: "loading" | "loaded" | "failed"; data: T | null };

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

function isSameLocalDay(iso: string | null): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

function howWords(how: string): string {
  switch (how) {
    case "setup":
      return "Signed in when avioos was set up";
    case "password":
      return "Signed in with a password";
    case "passkey":
      return "Signed in with a passkey";
    case "provider":
      return "Signed in with a sign-in provider";
    case "welcome":
      return "Signed in with a welcome link";
    case "recover":
      return "Signed in with a recovery link";
    case "password+app":
      return "Signed in with a password and authenticator app";
    case "password+recovery":
      return "Signed in with a password and recovery code";
    default:
      return "Signed in";
  }
}

function roleWords(role: string): string {
  if (role === "viewer") return "can read";
  if (role === "editor") return "can edit";
  if (role === "owner") return "can manage";
  return asShown(role);
}

function recipientLabel(r: ShareRecipient): string {
  if (r.builtin === "authenticated") return "Everyone signed in";
  if (r.builtin === "unauthenticated") return "Anyone";
  if (r.name !== null && r.name !== "") return asShown(r.name);
  return r.kind === "group" ? "A group" : "A person";
}

function shareDetailText(recipients: readonly ShareRecipient[]): string {
  return recipients.map(r => `${recipientLabel(r)} (${roleWords(r.role)})`).join(" · ");
}

function sharesStateLine(shares: readonly SharedAtomItem[], total: number, truncated: boolean): string {
  if (truncated) {
    if (total === 0) return "Not fully checked";
    return `At least ${total.toLocaleString()} ${total === 1 ? "item" : "items"}`;
  }
  if (total === 0) return "Nothing";
  const itemWord =
    total === 1
      ? shares[0] !== undefined && (shares[0].is_directory || isFolder({ id: shares[0].id, name: shares[0].name, type: shares[0].type }))
        ? "1 folder"
        : "1 item"
      : `${total.toLocaleString()} items`;
  if (total > shares.length) return itemWord;

  const seen = new Map<string, { kind: "user" | "group"; label: string | null }>();
  let unnamedIdx = 0;
  for (const s of shares) {
    for (const r of s.with) {
      let key: string;
      let label: string | null = null;
      if (r.builtin === "authenticated") {
        key = "group:authenticated";
        label = "everyone here";
      } else if (r.builtin === "unauthenticated") {
        key = "group:unauthenticated";
        label = "anyone";
      } else if (r.name !== null && r.name !== "") {
        key = `${r.kind}:name:${r.name}`;
        label = asShown(r.name);
      } else {
        key = `${r.kind}:anon:${++unnamedIdx}`;
        label = null;
      }
      if (!seen.has(key)) seen.set(key, { kind: r.kind, label });
    }
  }

  const all = [...seen.values()];
  // Up to two recipients with readable names: name them directly (e.g. "2 items, with Bob and everyone here").
  if (all.length > 0 && all.length <= 2 && all.every(x => x.label !== null)) {
    const names = all.map(x => x.label!);
    // Put named people before broad groups ("Bob and everyone here") for natural reading.
    if (all.length === 2 && all[0]!.kind === "group" && all[1]!.kind === "user") {
      names.reverse();
    }
    return names.length === 1 ? `${itemWord}, with ${names[0]}` : `${itemWord}, with ${names[0]} and ${names[1]}`;
  }

  let people = 0;
  let groups = 0;
  for (const entry of all) {
    if (entry.kind === "user") people++;
    else groups++;
  }
  const parts: string[] = [];
  if (people > 0) parts.push(people === 1 ? "1 person" : `${people} people`);
  if (groups > 0) parts.push(groups === 1 ? "1 group" : `${groups} groups`);
  return parts.length > 0 ? `${itemWord}, with ${parts.join(" and ")}` : itemWord;
}

function agentsStateLine(agents: readonly AgentSummary[]): string {
  if (agents.length === 0) return "No agents yet";
  const workedToday = agents.filter(a => isSameLocalDay(a.used)).length;
  const base = agents.length === 1 ? "1 agent" : `${agents.length} agents`;
  if (workedToday === 0) return base;
  if (agents.length === 1) return "1 agent, worked today";
  if (workedToday === 1) return `${base}, one worked today`;
  return `${base}, ${workedToday} worked today`;
}

function agentPlacesText(agent: AgentSummary, myDir: string | null): string {
  if (agent.places === undefined) {
    if (agent.atoms === null) return "Everything you can read";
    const n = agent.atoms.length;
    return n === 1 ? "1 place" : `${n} places`;
  }
  if (agent.places === null) return "Everything you can read";
  const names = agent.places.shown.map(p => (myDir !== null && p.id === myDir ? MY_ATOMS : asShown(p.name)));
  const hidden = agent.places.hidden;
  if (names.length === 0) {
    if (hidden === 0) return "No places";
    return hidden === 1 ? "1 place" : `${hidden} places`;
  }
  const shownPart = names.join(", ");
  if (hidden === 0) return shownPart;
  return `${shownPart}, ${hidden === 1 ? "1 more place" : `${hidden} more places`}`;
}

type SheetsMod = typeof import("./agent-sheets");
type DetailMod = typeof import("./agent-detail");
let cachedSheets: SheetsMod | null = null;
let cachedDetailMod: DetailMod | null = null;

function useAgentDetailMod(needed: boolean): { mod: DetailMod | null; failed: boolean; retry: () => void } {
  const [mod, setMod] = useState<DetailMod | null>(() => cachedDetailMod);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!needed) return;
    if (cachedDetailMod !== null) {
      if (mod === null) setMod(() => cachedDetailMod);
      return;
    }
    setFailed(false);
    let gone = false;
    void import("./agent-detail").then(
      m => {
        cachedDetailMod = m;
        if (!gone) setMod(() => cachedDetailMod);
      },
      () => {
        if (!gone) setFailed(true);
      },
    );
    return () => {
      gone = true;
    };
  }, [needed, attempt]);
  return { mod, failed, retry: () => setAttempt(a => a + 1) };
}

function RemoveWaySheet({
  way,
  onClose,
  onRemoved,
}: {
  way: WayItem;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const proof = useProofState();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<ProofIssue | undefined>();
  const [error, setError] = useState("");

  const label =
    way.kind === "password" ? "your password" : way.kind === "passkey" ? `passkey “${asShown(way.name || "Passkey")}”` : asShown(way.name || "this provider");

  const confirm = async () => {
    setIssue(undefined);
    setError("");
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setIssue({ text: "Confirm it's you before continuing.", target: "general" });
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ removed?: boolean; error?: string }>(`/api/v1/me/ways/${encodeURIComponent(way.id)}`, {
        method: "DELETE",
        body: payload,
      });
      if (res.ok) {
        proof.clear();
        onRemoved();
        return;
      }
      const err = res.data?.error;
      const pi = proofIssueForCode(proof, err, said(err));
      if (pi !== null) {
        proof.clearTicket();
        setIssue(pi);
        return;
      }
      setError(said(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={`Remove ${label}?`}
      onClose={onClose}
      cancel="Cancel"
      primary={{ label: "Remove", danger: true, busy, onClick: () => void confirm() }}
    >
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setError("");
        }}
      />
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}

function AddPasskeySheet({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const proof = useProofState();
  const [label, setLabel] = useState("Passkey");
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<ProofIssue | undefined>();
  const [error, setError] = useState("");

  const add = async () => {
    setIssue(undefined);
    setError("");
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setIssue({ text: "Confirm it's you before continuing.", target: "general" });
      return;
    }
    setBusy(true);
    try {
      const optRes = await api<CreationOptionsJson & { error?: string }>("/api/v1/me/ways/passkey/options", {
        method: "POST",
        body: payload,
      });
      if (!optRes.ok || optRes.data === null) {
        const err = optRes.data?.error;
        const pi = proofIssueForCode(proof, err, said(err));
        if (pi !== null) {
          proof.clearTicket();
          setIssue(pi);
        } else {
          setError(said(err));
        }
        return;
      }
      let created: Awaited<ReturnType<typeof createPasskeyResponse>>;
      try {
        created = await createPasskeyResponse(optRes.data);
      } catch {
        setError("The passkey wasn't created. Try again.");
        return;
      }
      if (created === null) {
        setError("The passkey wasn't created. Try again.");
        return;
      }
      const saveRes = await api<{ id?: string; error?: string }>("/api/v1/me/ways/passkey", {
        method: "POST",
        body: { name: label.trim() || "Passkey", response: created.response },
      });
      if (!saveRes.ok) {
        setError(said(saveRes.data?.error));
        return;
      }
      proof.clear();
      onAdded();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Add a passkey"
      focus="field"
      onClose={onClose}
      cancel="Cancel"
      primary={{ label: "Create a passkey", busy, onClick: () => void add() }}
    >
      <Field label="Name" name="passkey-name" value={label} onInput={e => setLabel((e.target as HTMLInputElement).value)} />
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setError("");
        }}
      />
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}

export function You() {
  return <YouPlaces />;
}

function YouPlaces() {
  const wide = sideBar.value;
  const selectedAgent = youAgent.value;
  const selected = selectedAgent !== null ? "agents" : youEntry.value;
  const user = me.value;
  const noticeVal = notice.value;
  const agents = myAgentsList.value;
  const agentsErr = myAgentsError.value;
  const seq = myAgentsSeq.value;
  const prevSeqRef = useRef(seq);
  const mountedRef = useRef(true);

  // Sync the quiet update dot on Settings for administrators only (never triggers checks for non-admins).
  useSystemUpdate(user?.admin === true);

  const [waysState, setWaysState] = useState<LoadState<WayItem[]>>({ status: "loading", data: null });
  const [sessionsState, setSessionsState] = useState<LoadState<SessionItem[]>>({ status: "loading", data: null });
  const [sharesState, setSharesState] = useState<LoadState<{ shares: SharedAtomItem[]; total: number; truncated: boolean; limit: number }>>({
    status: "loading",
    data: null,
  });

  const [sessionBusyId, setSessionBusyId] = useState<string | null>(null);
  const [endingOthers, setEndingOthers] = useState(false);
  const [sessionErr, setSessionErr] = useState("");
  const [removingWay, setRemovingWay] = useState<WayItem | null>(null);
  const [addingPasskey, setAddingPasskey] = useState(false);
  const [sheets, setSheets] = useState<SheetsMod | null>(() => cachedSheets);
  const [sheetsErr, setSheetsErr] = useState<string | null>(null);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [extendingAgent, setExtendingAgent] = useState<AgentSummary | null>(null);
  const [revealedKey, setRevealedKey] = useState<{ name: string; token: string } | null>(null);
  const agentDetailSig = useMemo(() => signal<import("./agent-detail").AgentDetailSnapshot | null>(null), []);
  const detailLoader = useAgentDetailMod(selectedAgent !== null);

  // Wipe any revealed one-time key and close Extend synchronously whenever the user switches You section or agent.
  useLayoutEffect(() => {
    setRevealedKey(null);
    setExtendingAgent(null);
    const el = document.querySelector<HTMLTextAreaElement>("#agent-revealed-key");
    if (el !== null) el.value = "";
  }, [selected, selectedAgent]);

  // Focus the agent row we came back from once the agents list has drawn (no timer); fall back if gone.
  const focusWish = pendingFocusListDetail.value;
  useEffect(() => {
    if (typeof focusWish !== "object" || focusWish === null || focusWish.kind !== "agent-row") return;
    if (selected !== "agents" || selectedAgent !== null) return;
    if (agents === null && agentsErr === null) return;
    pendingFocusListDetail.value = false;
    if (
      !canApplyLateFocus({
        allowed: el => Boolean(el.closest(".ld-list-pane")) || el.classList.contains("top-bar-title"),
      })
    ) {
      return;
    }
    const row = document.querySelector<HTMLElement>(`.you-agent-item[data-agent-id="${CSS.escape(focusWish.id)}"] .ld-link-row`);
    if (row) {
      row.focus({ preventScroll: true });
      return;
    }
    (sideBar.value ? document.querySelector<HTMLElement>('.ld-list-pane [data-entry-id="agents"]') : findViewTitle())?.focus({
      preventScroll: true,
    });
  }, [focusWish, selected, selectedAgent, agents, agentsErr]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureSheets = useCallback(async () => {
    setSheetsErr(null);
    if (cachedSheets !== null) {
      if (sheets === null) setSheets(cachedSheets);
      return;
    }
    try {
      const mod = await import("./agent-sheets");
      cachedSheets = mod;
      if (mountedRef.current) setSheets(mod);
    } catch {
      if (!mountedRef.current) return;
      setCreatingAgent(false);
      setExtendingAgent(null);
      setSheetsErr(NETWORK_FAILED);
    }
  }, [sheets]);

  const loadWays = useCallback(async () => {
    const who = me.value?.id;
    if (!who) return;
    setWaysState(prev => (prev.status === "loaded" ? prev : { status: "loading", data: null }));
    const res = await api<{ ways: WayItem[]; error?: string }>("/api/v1/me/ways", { passive: true });
    if (!mountedRef.current || me.value?.id !== who) return;
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (res.ok && res.data) {
      setWaysState({ status: "loaded", data: res.data.ways });
    } else {
      setWaysState({ status: "failed", data: null });
    }
  }, []);

  const loadSessions = useCallback(async () => {
    const who = me.value?.id;
    if (!who) return;
    setSessionsState(prev => (prev.status === "loaded" ? prev : { status: "loading", data: null }));
    const res = await api<{ sessions: SessionItem[]; error?: string }>("/api/v1/me/sessions", { passive: true });
    if (!mountedRef.current || me.value?.id !== who) return;
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (res.ok && res.data) {
      setSessionsState({ status: "loaded", data: res.data.sessions });
    } else {
      setSessionsState({ status: "failed", data: null });
    }
  }, []);

  const loadShares = useCallback(async () => {
    const who = me.value?.id;
    if (!who) return;
    setSharesState(prev => (prev.status === "loaded" ? prev : { status: "loading", data: null }));
    const res = await api<{ shares: SharedAtomItem[]; total: number; truncated: boolean; limit: number; error?: string }>("/api/v1/me/shares", {
      passive: true,
    });
    if (!mountedRef.current || me.value?.id !== who) return;
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (res.ok && res.data) {
      setSharesState({ status: "loaded", data: res.data });
    } else {
      setSharesState({ status: "failed", data: null });
    }
  }, []);

  useEffect(() => {
    void loadWays();
    void loadSessions();
    void loadMyAgents(false);
    // Shares are asked for after the page is drawn (10,000-atom scan).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const raf = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        if (mountedRef.current) void loadShares();
      }, 0);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [loadWays, loadSessions, loadShares]);

  useEffect(() => {
    if (seq === prevSeqRef.current) return;
    prevSeqRef.current = seq;
    scheduleRefresh("you:agents", async () => {
      await loadMyAgents(true);
    });
  }, [seq]);

  useEffect(() => {
    const unsubNotice = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !ev.activity) return;
      scheduleRefresh("you:agents", async () => {
        await loadMyAgents(true);
      });
    });
    const unsubReconnect = onLiveReconnect(reconnect => {
      if (!reconnect) return;
      scheduleRefresh("you:agents", async () => {
        await loadMyAgents(true);
      });
    });
    return () => {
      unsubNotice();
      unsubReconnect();
    };
  }, []);

  const endOneSession = async (id: string) => {
    if (sessionBusyId !== null || endingOthers) return;
    const who = me.value?.id;
    if (!who) return;
    const removedIdx = otherSessions.findIndex(s => s.id === id);
    const nextSessionId =
      removedIdx >= 0 ? (otherSessions[removedIdx + 1]?.id ?? otherSessions[removedIdx - 1]?.id ?? null) : null;
    setSessionBusyId(id);
    setSessionErr("");
    const res = await api<{ ended?: number; error?: string }>(`/api/v1/me/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!mountedRef.current || me.value?.id !== who) return;
    setSessionBusyId(null);
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (!res.ok) {
      setSessionErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    setSessionsState(prev =>
      prev.status === "loaded" && prev.data !== null ? { status: "loaded", data: prev.data.filter(s => s.id !== id) } : prev,
    );
    announce("Signed out of that browser.");
    setTimeout(() => {
      const target =
        (nextSessionId !== null
          ? document.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(nextSessionId)}"] button`)
          : null) ??
        document.querySelector<HTMLElement>('[data-ld-detail="sessions"] [data-session-id] button') ??
        document.querySelector<HTMLElement>('[data-ld-detail="sessions"] .ld-detail-title') ??
        document.querySelector<HTMLElement>(".main h1.top-bar-title");
      target?.focus({ preventScroll: true });
    });
  };

  const endOtherSessions = async () => {
    if (sessionBusyId !== null || endingOthers) return;
    const who = me.value?.id;
    if (!who) return;
    setEndingOthers(true);
    setSessionErr("");
    const res = await api<{ ended?: number; error?: string }>("/api/v1/me/sessions", {
      method: "DELETE",
    });
    if (!mountedRef.current || me.value?.id !== who) return;
    setEndingOthers(false);
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (!res.ok) {
      setSessionErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    setSessionsState(prev =>
      prev.status === "loaded" && prev.data !== null ? { status: "loaded", data: prev.data.filter(s => s.this) } : prev,
    );
    announce("Signed out everywhere else.");
    setTimeout(() => {
      const heading =
        document.querySelector<HTMLElement>('[data-ld-detail="sessions"] .ld-detail-title') ??
        document.querySelector<HTMLElement>(".main h1.top-bar-title");
      heading?.focus({ preventScroll: true });
    });
  };

  const signInWays = (waysState.data ?? []).filter(w => w.kind === "passkey" || w.kind === "password" || w.kind === "provider");
  const canRemoveAlone = signInWays.length > 1;
  const providerEmails = [...new Set(signInWays.map(w => w.email).filter((e): e is string => typeof e === "string" && e.trim() !== ""))];

  const orderedSessions = [...(sessionsState.data ?? [])].sort((a, b) => {
    if (a.this !== b.this) return a.this ? -1 : 1;
    return b.used.localeCompare(a.used);
  });
  const otherSessions = orderedSessions.filter(s => !s.this);
  const sessionsLine =
    sessionsState.status === "loaded"
      ? otherSessions.length === 0
        ? "Here only"
        : otherSessions.length === 1
          ? "Here, and in 1 other place"
          : `Here, and in ${otherSessions.length} other places`
      : "";

  const activeAgents = (agents ?? []).filter(a => a.stopped === null);
  const agentsLoading = agents === null && agentsErr === null;
  const agentsFailed = agents === null && agentsErr !== null;

  const hasVisibleName = Boolean(user && visibleChars(user.name));
  const accountLine = user
    ? hasVisibleName
      ? user.admin
        ? `${asShown(user.name)}, an administrator`
        : asShown(user.name)
      : user.admin
        ? "An administrator"
        : "You"
    : "";

  const entries: ListDetailEntry<YouEntryId>[] = [
    {
      id: "account",
      icon: <PersonIcon />,
      title: "Who you are",
      stateLine: accountLine,
      sentence: "This is the name others here see beside what you make and change.",
      renderDetail: () => (
        <>
          <div class="you-identity">
            <Avatar name={user?.name} />
            <div class="you-identity-text">
              <p class="you-name">
                <bdi dir="auto">{hasVisibleName ? plainShown(user!.name) : "You"}</bdi>
              </p>
              {user?.admin ? <p class="you-meta">Administrator</p> : null}
              {providerEmails.map(email => (
                <p class="you-meta" key={email}>
                  <bdi dir="auto">{plainShown(email)}</bdi>
                </p>
              ))}
            </div>
          </div>

          <Section
            id="you-signing-in"
            title="Ways to sign in"
            action={webAuthnSupported() ? { label: "Add a passkey", onClick: () => setAddingPasskey(true) } : undefined}
          >
            {waysState.status === "failed" ? (
              <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadWays() }}>
                Could not load ways to sign in.
              </Banner>
            ) : waysState.status === "loading" ? (
              <Waiting />
            ) : (
              <ul class="ld-card-list" aria-labelledby="you-signing-in">
                {signInWays.map(way => {
                  const title =
                    way.kind === "password" ? "Password" : way.kind === "passkey" ? plainShown(way.name || "Passkey") : plainShown(way.name || "Provider");
                  const detail =
                    way.kind === "provider" && way.email
                      ? plainShown(way.email)
                      : way.at
                        ? `${way.kind === "password" ? "Set" : "Added"} ${saidWhen(way.at)}`
                        : undefined;
                  return (
                    <li class="ld-card" key={way.id}>
                      <div class="ld-card-text">
                        <span class="ld-card-title">
                          <bdi dir="auto">{title}</bdi>
                        </span>
                        {detail ? <span class="ld-card-detail">{detail}</span> : null}
                      </div>
                      {canRemoveAlone ? (
                        <Button
                          kind="danger"
                          label={way.kind === "password" ? "Remove password" : `Remove ${title}`}
                          onClick={() => setRemovingWay(way)}
                        >
                          Remove
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>
        </>
      ),
    },
    {
      id: "sessions",
      icon: <SessionsIcon />,
      title: "Where you are signed in",
      stateLine: sessionsLine,
      loading: sessionsState.status === "loading",
      failed: sessionsState.status === "failed",
      onRetry: () => void loadSessions(),
      sentence: "Each browser you signed in with stays signed in until you end it here.",
      renderDetail: () =>
        sessionsState.status === "loading" ? (
          <Waiting />
        ) : (
          <>
            {sessionErr ? <Banner tone="failure">{sessionErr}</Banner> : null}
            {orderedSessions.length === 0 ? (
              <Empty>Not signed in on any browser.</Empty>
            ) : (
              <ul class="ld-card-list" aria-label="Signed-in browsers">
                {orderedSessions.map(s => (
                  <li class="ld-card" key={s.id} data-session-id={s.id}>
                    <div class="ld-card-text">
                      <span class="ld-card-title">
                        <bdi dir="auto">{plainShown(s.label || "A browser")}</bdi>
                        {s.this ? <Badge tone="strong">This browser</Badge> : null}
                      </span>
                      <span class="ld-card-detail">{`${howWords(s.how)} · Last used ${saidWhen(s.used)}`}</span>
                    </div>
                    {!s.this ? (
                      <Button
                        kind="plain"
                        label={`Sign out ${plainShown(s.label || "A browser")}`}
                        busy={sessionBusyId === s.id}
                        onClick={() => void endOneSession(s.id)}
                      >
                        Sign out
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {otherSessions.length > 0 ? (
              <div class="ld-actions">
                <Button kind="danger" busy={endingOthers} onClick={() => void endOtherSessions()}>
                  Sign out everywhere else
                </Button>
              </div>
            ) : null}
          </>
        ),
    },
    {
      id: "agents",
      icon: <AgentIcon />,
      title: "Who works for you",
      stateLine: agents !== null ? agentsStateLine(agents) : "",
      loading: agentsLoading && selectedAgent === null,
      failed: agentsFailed && selectedAgent === null,
      onRetry: () => void loadMyAgents(false),
      sentence: "An agent is a program that reads and changes atoms for you. It reaches only what you gave it, and you can stop it at any time.",
      ownDetailHead: selectedAgent !== null,
      renderDetail: () =>
        selectedAgent !== null ? (
          detailLoader.mod !== null ? (
            <detailLoader.mod.AgentDetailBody key={selectedAgent} id={selectedAgent} snapshot={agentDetailSig} />
          ) : detailLoader.failed ? (
            <div class="agent-page">
              <Banner tone="failure" action={{ label: "Try again", onClick: detailLoader.retry }}>
                {NETWORK_FAILED}
              </Banner>
            </div>
          ) : (
            <Waiting />
          )
        ) : (
          <>
          <div class="ld-actions">
            <Button
              kind="primary"
              onClick={() => {
                setCreatingAgent(true);
                void ensureSheets();
              }}
            >
              Connect an agent
            </Button>
            {activeAgents.length > 0 ? (
              <Button kind="quiet" onClick={() => (stopAllOpen.value = true)}>
                {AGENT_WORDS.stopAllButton}
              </Button>
            ) : null}
          </div>
          {sheetsErr ? <Banner tone="failure">{sheetsErr}</Banner> : null}
          {agents === null ? (
            <Waiting />
          ) : agents.length === 0 ? (
            <Empty>{AGENT_WORDS.noAgents}</Empty>
          ) : (
            <ul class="ld-card-list" aria-label="Your agents">
              {agents.map(agent => {
                const isStopped = agent.stopped !== null;
                const expiring = !isStopped && isExpiringWithinDays(agent.until);
                const statusLine = isStopped
                  ? AGENT_WORDS.statusStopped
                  : expiring
                    ? AGENT_WORDS.stopsWorkingSoon(saidUntil(agent.until))
                    : `${agent.used ? AGENT_WORDS.lastUsed(saidWhen(agent.used)) : AGENT_WORDS.neverUsed} · ${AGENT_WORDS.worksUntil(formatDate(agent.until))}`;
                const placesLine = agentPlacesText(agent, user?.directory ?? null);
                return (
                  <li class="you-agent-item" key={agent.id} data-agent-id={agent.id}>
                    <button
                      type="button"
                      class={isStopped ? "ld-link-row stopped" : "ld-link-row"}
                      onClick={() => go({ place: "you", entry: "agents", agent: agent.id }, {}, true, "down")}
                    >
                      <AgentIcon />
                      <span class="ld-card-text">
                        <span class="ld-card-title">
                          <bdi dir="auto">{plainShown(agent.name)}</bdi>
                        </span>
                        <span class="ld-card-detail">{statusLine}</span>
                        <span class="ld-card-detail">Reaches: {placesLine}</span>
                      </span>
                      {!expiring ? <Chevron /> : null}
                    </button>
                    {expiring ? (
                      <div class="you-agent-extend">
                        <Button
                          kind="plain"
                          onClick={() => {
                            setExtendingAgent(agent);
                            void ensureSheets();
                          }}
                        >
                          {AGENT_WORDS.extendButton}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          </>
        ),
    },
    {
      id: "shares",
      icon: <ShareIcon />,
      title: "What you share, and with whom",
      stateLine:
        sharesState.data !== null ? sharesStateLine(sharesState.data.shares, sharesState.data.total, sharesState.data.truncated) : "",
      loading: sharesState.status === "loading",
      failed: sharesState.status === "failed",
      onRetry: () => void loadShares(),
      sentence: "What is in My Atoms is yours alone until you share it.",
      renderDetail: () =>
        sharesState.status === "loading" ? (
          <Waiting />
        ) : sharesState.data === null || sharesState.data.shares.length === 0 ? (
          sharesState.data?.truncated ? (
            <Empty>Nothing shared among the first {sharesState.data.limit.toLocaleString()} atoms checked.</Empty>
          ) : (
            <Empty>Nothing in My Atoms is shared with anyone else.</Empty>
          )
        ) : (
          <>
            <ul class="ld-card-list" aria-label="Shared atoms">
              {sharesState.data.shares.map(share => {
                const kind = share.is_directory || isFolder({ id: share.id, name: share.name, type: share.type }) ? "folder" : "document";
                const title = share.is_directory ? MY_ATOMS : plainShown(share.name);
                return (
                  <li key={share.id}>
                    <button
                      type="button"
                      class="ld-link-row"
                      data-share-id={share.id}
                      onClick={() => go({ place: "atoms", id: share.id }, { about: true }, true, "down")}
                    >
                      <span class="you-share-row-icon">
                        <AtomKindIcon kind={kind} />
                      </span>
                      <span class="ld-card-text">
                        <span class="ld-card-title">
                          <bdi dir="auto">{title}</bdi>
                        </span>
                        <span class="ld-card-detail">{shareDetailText(share.with)}</span>
                      </span>
                      <Chevron />
                    </button>
                  </li>
                );
              })}
            </ul>
            {sharesState.data.total > sharesState.data.shares.length ? (
              <p class="ld-note">and {(sharesState.data.total - sharesState.data.shares.length).toLocaleString()} more</p>
            ) : null}
            {sharesState.data.truncated ? (
              <p class="ld-note">Checked the first {sharesState.data.limit.toLocaleString()} atoms in My Atoms.</p>
            ) : null}
          </>
        ),
    },
  ];

  const hasUpdateDot = updateDot.value;
  const phoneFooter = (
    <>
      <li class="ld-phone-item">
        <button
          type="button"
          class="ld-phone-row"
          data-you-activity="1"
          aria-label="Activity"
          onClick={() => go({ place: "activity", tab: "runs", id: null }, {}, true, "down")}
        >
          <span class="ld-entry-icon">
            <ActivityIcon />
          </span>
          <span class="ld-entry-text">
            <span class="ld-entry-head">
              <span class="ld-entry-title">Activity</span>
            </span>
          </span>
          <Chevron />
        </button>
      </li>
      <li class="ld-phone-item">
        <button
          type="button"
          class="ld-phone-row"
          data-you-settings="1"
          aria-label={hasUpdateDot ? "Settings, update ready" : "Settings"}
          onClick={() => go({ place: "settings", entry: null }, {}, true, "down")}
        >
          <span class="ld-entry-icon">
            <SettingsIcon />
          </span>
          <span class="ld-entry-text">
            <span class="ld-entry-head">
              <span class="ld-entry-title">Settings</span>
            </span>
            {hasUpdateDot ? <span class="ld-entry-state">Update ready</span> : null}
          </span>
          {hasUpdateDot ? <span class="ld-phone-dot" aria-hidden="true" /> : null}
          <Chevron />
        </button>
      </li>
    </>
  );

  return (
    <>
      <ListDetail
        placeId="you"
        placeTitle="You"
        entries={entries}
        selectedId={selected}
        onSelect={(id, replace) =>
          replace
            ? replaceView({ place: "you", entry: id, agent: null }, {}, false)
            : go({ place: "you", entry: id, agent: null }, {}, !wide, wide ? null : "down")
        }
        onReselect={id => {
          if (id === "agents" && selectedAgent !== null) {
            up({ place: "you", entry: "agents", agent: null }, true);
            return true;
          }
          return false;
        }}
        onBackToList={() =>
          selectedAgent !== null
            ? up({ place: "you", entry: "agents", agent: null }, true)
            : up({ place: "you", entry: null, agent: null }, true)
        }
        phoneDetailTopBar={
          selectedAgent !== null
            ? () => (
                <TopBar
                  title=""
                  heading={false}
                  back={{ label: "Who works for you", onClick: () => up({ place: "you", entry: "agents", agent: null }, true) }}
                  search={openFind}
                />
              )
            : undefined
        }
        phoneFooter={phoneFooter}
        listFooter={
          <div class="you-sign-out">
            <Button kind="plain" onClick={() => void signOut()}>
              Sign out
            </Button>
          </div>
        }
        topBanner={noticeVal ? <Banner tone={noticeVal.tone}>{noticeVal.text}</Banner> : null}
      />
      {selectedAgent !== null && detailLoader.mod !== null ? (
        <detailLoader.mod.AgentDetailHost
          key={selectedAgent}
          id={selectedAgent}
          snapshot={agentDetailSig}
          onRemoved={removedId => {
            if (myAgentsList.value !== null) {
              myAgentsList.value = myAgentsList.value.filter(a => a.id !== removedId);
            }
          }}
        />
      ) : null}
      {removingWay ? (
        <RemoveWaySheet
          way={removingWay}
          onClose={() => setRemovingWay(null)}
          onRemoved={() => {
            setRemovingWay(null);
            void loadWays();
          }}
        />
      ) : null}
      {addingPasskey ? (
        <AddPasskeySheet
          onClose={() => setAddingPasskey(false)}
          onAdded={() => {
            setAddingPasskey(false);
            void loadWays();
          }}
        />
      ) : null}
      {creatingAgent && sheets ? (
        <sheets.CreateAgentSheet
          onClose={() => setCreatingAgent(false)}
          onCreated={(created: CreatedAgentResult) => {
            setCreatingAgent(false);
            bumpAgentsChanged();
            if (created.key !== undefined) {
              setRevealedKey({ name: created.name, token: created.key.token });
            }
          }}
        />
      ) : null}
      {extendingAgent && sheets ? (
        <sheets.ExtendAgentSheet
          agent={extendingAgent}
          onClose={() => setExtendingAgent(null)}
          onExtended={() => {
            setExtendingAgent(null);
            bumpAgentsChanged();
          }}
        />
      ) : null}
      {revealedKey && sheets ? (
        <sheets.AgentKeyRevealSheet
          agentName={revealedKey.name}
          keyValue={revealedKey.token}
          onClose={() => setRevealedKey(null)}
        />
      ) : null}
    </>
  );
}
