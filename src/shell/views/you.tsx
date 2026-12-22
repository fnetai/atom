// UX1, SC1, AC8, OW14, AG4, AG11: the place of who signed in: Signing in, Agents, Keys for
// programs, updates, and the way out.

import type { ComponentType } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { go, up } from "../address";
import { announce, plainShown } from "../announce";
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
import { levels } from "../first-level";
import { onLiveNotice, onLiveReconnect, scheduleRefresh } from "../live";
import { ensurePrefs, prefsBusy, prefsError, prefsLoaded, setShowSystemAtoms, showSystemAtoms } from "../prefs";
import { signOut } from "../session";
import { me, notice, openFind, stopAllOpen, youAgent } from "../state";
import { AgentIcon, Avatar, Banner, Button, Chevron, Empty, LiveBanner, Pane, Section, TopBar, Waiting } from "../ui/components";
import { Field } from "../ui/field";
import { Toggle } from "../ui/form-controls";
import { sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { FRESHNESS_NOTICE_TEXT, UpdateSheet, useSystemUpdate } from "../update-data";
import { createPasskeyResponse, webAuthnSupported, type CreationOptionsJson } from "../webauthn";
import { locale, saidUntil, saidWhen } from "../when";
import { permissionWords, said } from "../words";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";
import { RemoveKeySheet } from "./remove-key-sheet";

interface WayItem {
  id: string;
  kind: "password" | "passkey" | "provider" | "app" | "recovery";
  name?: string | null;
  email?: string | null;
  at?: string | null;
  used?: string | null;
}

interface KeyItem {
  id: string;
  name: string;
  permissions: string[];
  ends: string;
  made?: string | null;
}

interface NotificationStatus {
  supported: boolean;
  enabled?: boolean;
  permission?: "allowed" | "not_asked" | "denied";
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

type SheetsMod = typeof import("./agent-sheets");
let cachedSheets: SheetsMod | null = null;
let cachedDetail: ComponentType<{ id: string }> | null = null;

function LazyAgentDetail({ id }: { id: string }) {
  const [Comp, setComp] = useState<ComponentType<{ id: string }> | null>(() => cachedDetail);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (cachedDetail !== null) {
      if (Comp === null) setComp(() => cachedDetail);
      return;
    }
    setFailed(false);
    let gone = false;
    void import("./agent-detail").then(
      m => {
        cachedDetail = m.AgentDetailView;
        if (!gone) setComp(() => cachedDetail);
      },
      () => {
        if (!gone) setFailed(true);
      },
    );
    return () => {
      gone = true;
    };
  }, [attempt]);
  if (Comp !== null) return <Comp key={id} id={id} />;
  if (failed) {
    return (
      <Pane id={`you:agent:${id}`} label="Agent" main print>
        <Banner tone="failure" action={{ label: "Try again", onClick: () => setAttempt(a => a + 1) }}>
          {NETWORK_FAILED}
        </Banner>
      </Pane>
    );
  }
  return <Waiting />;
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
    way.kind === "password" ? "your password" : way.kind === "passkey" ? `passkey "${way.name || "Passkey"}"` : (way.name || "this provider");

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
  const selectedAgent = youAgent.value;
  if (selectedAgent !== null) return <LazyAgentDetail key={selectedAgent} id={selectedAgent} />;
  return <YouOverview />;
}

function YouOverview() {
  const wide = sideBar.value;
  const update = useSystemUpdate(levels.value === null || levels.value.vault);
  const agents = myAgentsList.value;
  const agentsErr = myAgentsError.value;
  const seq = myAgentsSeq.value;
  const noticeVal = notice.value;
  const prevSeqRef = useRef(seq);

  const [updating, setUpdating] = useState(false);
  const [ways, setWays] = useState<WayItem[] | null>(null);
  const [keys, setKeys] = useState<KeyItem[] | null>(null);
  const [removingWay, setRemovingWay] = useState<WayItem | null>(null);
  const [removingKey, setRemovingKey] = useState<KeyItem | null>(null);
  const [addingPasskey, setAddingPasskey] = useState(false);
  const [sheets, setSheets] = useState<SheetsMod | null>(() => cachedSheets);
  const [sheetsErr, setSheetsErr] = useState<string | null>(null);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [extendingAgent, setExtendingAgent] = useState<AgentSummary | null>(null);
  const [revealedKey, setRevealedKey] = useState<{ name: string; token: string } | null>(null);
  const [notif, setNotif] = useState<NotificationStatus | null>(null);
  const [notifBusy, setNotifBusy] = useState(false);
  const [notifError, setNotifError] = useState("");
  const mountedRef = useRef(true);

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
      setSheets(mod);
    } catch {
      setCreatingAgent(false);
      setExtendingAgent(null);
      setSheetsErr(NETWORK_FAILED);
    }
  }, [sheets]);

  const loadSignIn = useCallback(async () => {
    const [wRes, tRes, nRes] = await Promise.all([
      api<{ ways: WayItem[] }>("/api/v1/me/ways", { passive: true }),
      api<{ tokens: KeyItem[] }>("/api/v1/me/tokens", { passive: true }),
      api<NotificationStatus>("/api/v1/system/notifications", { passive: true }),
      ensurePrefs(true),
    ]);
    if (wRes.ok && wRes.data) setWays(wRes.data.ways);
    if (tRes.ok && tRes.data) setKeys(tRes.data.tokens);
    if (nRes.ok && nRes.data) {
      setNotif(nRes.data);
      if (nRes.data.permission === "allowed" || nRes.data.permission === "denied") {
        setNotifError("");
      }
    }
  }, []);

  useEffect(() => {
    void loadSignIn();
    void loadMyAgents(false);
  }, [loadSignIn]);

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

  const signInWays = (ways ?? []).filter(w => w.kind === "passkey" || w.kind === "password" || w.kind === "provider");
  const canRemoveAlone = signInWays.length > 1;
  const activeAgents = (agents ?? []).filter(a => a.stopped === null);

  const toggleNotifications = async (next: boolean) => {
    if (notifBusy) return;
    const who = me.value?.id;
    setNotifBusy(true);
    setNotifError("");
    const res = await api<NotificationStatus & { request_failed?: boolean; error?: string }>("/api/v1/system/notifications", {
      method: "POST",
      body: { enabled: next },
    });
    if (!mountedRef.current || !who || me.value?.id !== who) return;
    setNotifBusy(false);
    if (!res.ok || !res.data) {
      setNotifError(said(res.data?.error));
      return;
    }
    setNotif(res.data);
    if (next && (res.data.request_failed || res.data.permission === "not_asked")) {
      setNotifError(AGENT_WORDS.notifyRequestFailed);
      return;
    }
    if (res.data.enabled && res.data.permission === "denied") {
      announce(AGENT_WORDS.notifyDeniedHint);
    } else if (res.data.enabled && res.data.permission === "allowed") {
      announce(AGENT_WORDS.notifyTurnedOn);
    } else {
      announce(AGENT_WORDS.notifyTurnedOff);
    }
  };

  const removeKey = async (id: string): Promise<string | null> => {
    const who = me.value?.id;
    if (!who) return null;
    const res = await api<{ ended?: number; error?: string }>(`/api/v1/me/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!mountedRef.current || me.value?.id !== who) return null;
    if (res.status === 401) {
      const ended = await signOutIfSessionEnded(res.data?.error);
      if (!mountedRef.current || me.value?.id !== who) return null;
      return ended ? null : said(res.data?.error);
    }
    if (!res.ok) {
      return said(res.status === 0 ? "network.failed" : res.data?.error);
    }
    setKeys(prev => (prev === null ? null : prev.filter(k => k.id !== id)));
    return null;
  };

  return (
    <>
      <TopBar title="You" back={wide ? undefined : { label: "Home", onClick: () => up({ place: "home" }, true) }} search={wide ? undefined : openFind} />
      <LiveBanner />
      <Pane id="you" label="You" main print>
        <div class="you">
          {noticeVal ? <Banner tone={noticeVal.tone}>{noticeVal.text}</Banner> : null}
          <Avatar name={me.value?.name} />
          <p class="you-name">{me.value?.name}</p>
          <Button kind="plain" onClick={() => void signOut()}>
            Sign out
          </Button>

          <div class="you-sections">
            <Section
              id="you-signing-in"
              title="Signing in"
              action={webAuthnSupported() ? { label: "Add a passkey", onClick: () => setAddingPasskey(true) } : undefined}
            >
              <ul class="you-list" aria-labelledby="you-signing-in">
                {signInWays.map(way => {
                  const title =
                    way.kind === "password" ? "Password" : way.kind === "passkey" ? (way.name || "Passkey") : (way.name || "Provider");
                  const detail =
                    way.kind === "provider" && way.email
                      ? way.email
                      : way.at
                        ? `${way.kind === "password" ? "Set" : "Added"} ${saidWhen(way.at)}`
                        : undefined;
                  return (
                    <li class="you-list-item" key={way.id}>
                      <div class="you-list-text">
                        <span class="you-list-title">{title}</span>
                        {detail ? <span class="you-list-detail">{detail}</span> : null}
                      </div>
                      {canRemoveAlone ? (
                        <Button kind="danger" onClick={() => setRemovingWay(way)}>
                          Remove
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </Section>

            <Section id="you-preferences" title="Preferences">
              <Toggle
                id="you-show-system-atoms"
                label="Show system atoms"
                description="Show system, gateway, registry, triggers, and user directories in Atoms."
                checked={showSystemAtoms.value}
                busy={prefsBusy.value || !prefsLoaded.value}
                error={prefsError.value || undefined}
                onChange={next => void setShowSystemAtoms(next)}
              />
            </Section>

            {notif?.supported ? (
              <Section id="you-notifications" title={AGENT_WORDS.notificationsTitle}>
                <Toggle
                  id="you-notify-mac"
                  label={AGENT_WORDS.notifyOnThisMac}
                  description={
                    notif.enabled && notif.permission === "denied"
                      ? AGENT_WORDS.notifyDeniedHint
                      : AGENT_WORDS.notifyOnThisMacDesc
                  }
                  checked={notif.enabled === true && notif.permission !== "not_asked"}
                  busy={notifBusy}
                  error={notifError || undefined}
                  onChange={next => void toggleNotifications(next)}
                />
              </Section>
            ) : null}

            <Section
              id="you-agents"
              title={AGENT_WORDS.sectionTitle}
              action={{
                label: AGENT_WORDS.newAgent,
                onClick: () => {
                  setCreatingAgent(true);
                  void ensureSheets();
                },
              }}
            >
              {sheetsErr ? <Banner tone="failure">{sheetsErr}</Banner> : null}
              {agentsErr ? (
                <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadMyAgents(false) }}>
                  {said(agentsErr)}
                </Banner>
              ) : null}
              {agents === null ? (
                agentsErr ? null : <Waiting />
              ) : agents.length === 0 ? (
                <Empty>{AGENT_WORDS.noAgents}</Empty>
              ) : (
                <>
                  <ul class="you-list" aria-labelledby="you-agents">
                    {agents.map(agent => {
                      const isStopped = agent.stopped !== null;
                      const expiring = !isStopped && isExpiringWithinDays(agent.until);
                      const detail = isStopped
                        ? AGENT_WORDS.statusStopped
                        : expiring
                          ? AGENT_WORDS.stopsWorkingSoon(saidUntil(agent.until))
                          : `${agent.used ? AGENT_WORDS.lastUsed(saidWhen(agent.used)) : AGENT_WORDS.neverUsed} · ${AGENT_WORDS.worksUntil(formatDate(agent.until))}`;
                      return (
                        <li class="you-agent-row" key={agent.id} data-agent-id={agent.id}>
                          <button
                            type="button"
                            class={isStopped ? "you-agent-link stopped" : "you-agent-link"}
                            onClick={() => go({ place: "you", agent: agent.id }, {}, true, "down")}
                          >
                            <AgentIcon />
                            <span class="you-list-text">
                              <span class="you-list-title">
                                <bdi dir="auto">{plainShown(agent.name)}</bdi>
                              </span>
                              <span class="you-list-detail">{detail}</span>
                            </span>
                            {!expiring ? <Chevron /> : null}
                          </button>
                          {expiring ? (
                            <div class="you-agent-actions">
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
                  {activeAgents.length > 0 ? (
                    <div class="you-agents-foot">
                      <Button kind="quiet" onClick={() => (stopAllOpen.value = true)}>
                        {AGENT_WORDS.stopAllButton}
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </Section>

            <Section id="you-program-keys" title={AGENT_WORDS.keysForProgramsTitle}>
              {keys !== null ? (
                keys.length === 0 ? (
                  <Empty>{AGENT_WORDS.noProgramKeys}</Empty>
                ) : (
                  <ul class="you-list" aria-labelledby="you-program-keys">
                    {keys.map(k => (
                      <li class="you-list-item" key={k.id}>
                        <div class="you-list-text">
                          <span class="you-list-title">
                            <bdi dir="auto">{plainShown(k.name)}</bdi>
                          </span>
                          <span class="you-list-detail">
                            {`${k.permissions.map(permissionWords).join(", ")} · Works until ${formatDate(k.ends)}`}
                          </span>
                        </div>
                        <Button kind="danger" onClick={() => setRemovingKey(k)}>
                          Remove
                        </Button>
                      </li>
                    ))}
                  </ul>
                )
              ) : null}
            </Section>
          </div>

          {update?.available || update?.notice === "release.expired" || update?.notice === "system.too_old" ? (
            <div class="you-foot">
              {update.available ? (
                <>
                  <p>
                    {update.managed === "homebrew"
                      ? `Update available: avioos ${update.available.version} — run brew upgrade avioos, then avioos start.`
                      : `Update available: avioos ${update.available.version}`}
                  </p>
                  <Button kind="plain" onClick={() => setUpdating(true)}>
                    {update.managed === "homebrew" ? "What’s new" : "Update"}
                  </Button>
                </>
              ) : null}
              {update.notice === "release.expired" ? <p>{FRESHNESS_NOTICE_TEXT}</p> : null}
              {update.notice === "system.too_old" && update.message ? <Banner tone="info">{update.message}</Banner> : null}
            </div>
          ) : null}
        </div>
      </Pane>
      {removingWay ? (
        <RemoveWaySheet
          way={removingWay}
          onClose={() => setRemovingWay(null)}
          onRemoved={() => {
            setRemovingWay(null);
            void loadSignIn();
          }}
        />
      ) : null}
      {removingKey ? (
        <RemoveKeySheet
          keyName={removingKey.name}
          onClose={() => setRemovingKey(null)}
          onConfirm={() => removeKey(removingKey.id)}
        />
      ) : null}
      {addingPasskey ? (
        <AddPasskeySheet
          onClose={() => setAddingPasskey(false)}
          onAdded={() => {
            setAddingPasskey(false);
            void loadSignIn();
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
      {updating && update?.available ? (
        <UpdateSheet
          available={update.available}
          notice={update.notice}
          managed={update.managed}
          onClose={() => setUpdating(false)}
        />
      ) : null}
    </>
  );
}
