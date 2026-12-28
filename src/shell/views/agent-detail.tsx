// AG4, AG5, AG11: `/you/agents/<id>` — one agent's page under You: what it can do in plain
// sentences, its keys, "What it did ›" into Activity, and Stop / Remove at the foot.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go, refocusPending, replacePath, syncDocumentTitle, up } from "../address";
import { announce, plainShown } from "../announce";
import { loadAsks } from "../asks";
import {
  AGENT_WORDS,
  describeHolds,
  isExpiringWithinDays,
} from "../agent-words";
import {
  bumpAgentsChanged,
  fetchMyAgent,
  myAgentsSeq,
  removeMyAgent,
  removeMyAgentKey,
  signOutIfSessionEnded,
  stopMyAgent,
  type AgentDetail as AgentDetailData,
} from "../agents-data";
import { focusViewTitle, onLiveNotice, onLiveReconnect, scheduleRefresh } from "../live";
import { me, notice, youAgent, youAgentTitle } from "../state";
import { Badge } from "../ui/badge";
import { Banner, Button, Chevron, List, Section, Waiting } from "../ui/components";
import { AgentIcon } from "../ui/agent-icon";
import { Row } from "../ui/row";
import { Empty } from "../ui/empty-view";
import { sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { locale, saidWhen } from "../when";
import { saidUntil } from "../when-fully";
import { permissionWords, said } from "../words";
import { AgentKeyRevealSheet, EditAgentSheet, ExtendAgentSheet, NewAgentKeySheet, StartAgentSheet } from "./agent-sheets";
import { RemoveKeySheet } from "./remove-key-sheet";

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

export function AgentDetailView({ id }: { id: string }) {
  const wide = sideBar.value;
  const seq = myAgentsSeq.value;
  const [agent, setAgent] = useState<AgentDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [removingKey, setRemovingKey] = useState<{ id: string; name: string } | null>(null);
  const [editing, setEditing] = useState(false);
  const [extending, setExtending] = useState(false);
  const [starting, setStarting] = useState(false);
  const [makingKey, setMakingKey] = useState(false);
  const [revealedKey, setRevealedKey] = useState<{ name: string; token: string } | null>(null);
  const [stopOpen, setStopOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const refreshGenRef = useRef(0);
  const prevSeqRef = useRef(seq);

  // Defense-in-depth on unmount or id transition: wipe revealedKey & open sheets synchronously.
  useLayoutEffect(() => {
    mountedRef.current = true;
    setRevealedKey(null);
    setEditing(false);
    setExtending(false);
    setStarting(false);
    setMakingKey(false);
    setRemovingKey(null);
    setStopOpen(false);
    setRemoveOpen(false);
    setActionErr(null);
    refreshGenRef.current++;
    return () => {
      mountedRef.current = false;
      refreshGenRef.current++;
    };
  }, [id]);

  const refresh = useCallback(
    async (passive: boolean) => {
      const who = me.value?.id;
      if (!who) return;
      const gen = ++refreshGenRef.current;
      const res = await fetchMyAgent(id, passive);
      if (!mountedRef.current || gen !== refreshGenRef.current || me.value?.id !== who || youAgent.value !== id) return;
      setLoading(false);
      if (res.status === 401) {
        await signOutIfSessionEnded(res.data?.error);
        return;
      }
      if (res.status === 404 || res.status === 403) {
        youAgent.value = null;
        youAgentTitle.value = null;
        replacePath("/you/agents", true);
        notice.value = { text: AGENT_WORDS.agentGone, tone: "info" };
        syncDocumentTitle();
        focusViewTitle();
        return;
      }
      if (!res.ok || res.data === null) {
        if (!passive) setError(said(res.status === 0 ? "network.failed" : res.data?.error));
        return;
      }
      setError(null);
      setAgent(res.data);
      youAgentTitle.value = plainShown(res.data.name);
      syncDocumentTitle();
    },
    [id],
  );

  useEffect(() => {
    setLoading(true);
    setError(null);
    setAgent(null);
    void refresh(false);
  }, [id, refresh]);

  useEffect(() => {
    if (agent === null) return;
    refocusPending();
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      active === document.documentElement ||
      active.classList.contains("top-bar-title")
    ) {
      document.querySelector<HTMLElement>(".agent-page .ld-detail-title")?.focus({ preventScroll: true });
    }
  }, [agent?.id]);

  useEffect(() => {
    if (seq === prevSeqRef.current) return;
    prevSeqRef.current = seq;
    scheduleRefresh(`you:agent:${id}`, () => refresh(true));
  }, [seq, id, refresh]);

  useEffect(() => {
    const unsubNotice = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !ev.activity) return;
      scheduleRefresh(`you:agent:${id}`, () => refresh(true));
    });
    const unsubReconnect = onLiveReconnect(reconnect => {
      if (reconnect) scheduleRefresh(`you:agent:${id}`, () => refresh(true));
    });
    return () => {
      unsubNotice();
      unsubReconnect();
    };
  }, [id, refresh]);

  const handleRemoveKey = async (keyId: string): Promise<string | null> => {
    const who = me.value?.id;
    if (!who) return null;
    const res = await removeMyAgentKey(id, keyId);
    if (!mountedRef.current || me.value?.id !== who || youAgent.value !== id) return null;
    if (res.status === 401) {
      const ended = await signOutIfSessionEnded(res.data?.error);
      if (!mountedRef.current || me.value?.id !== who || youAgent.value !== id) return null;
      return ended ? null : said(res.data?.error);
    }
    if (!res.ok) {
      return said(res.status === 0 ? "network.failed" : res.data?.error);
    }
    refreshGenRef.current++;
    setAgent(prev => (prev === null ? null : { ...prev, keys: prev.keys.filter(k => k.id !== keyId) }));
    bumpAgentsChanged();
    return null;
  };

  const handleStop = async () => {
    const who = me.value?.id;
    if (!agent || actionBusy || !who) return;
    setActionBusy(true);
    setActionErr(null);
    const res = await stopMyAgent(agent.id);
    if (!mountedRef.current || me.value?.id !== who || youAgent.value !== id) return;
    setActionBusy(false);
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (!res.ok) {
      setActionErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    refreshGenRef.current++;
    setStopOpen(false);
    announce(AGENT_WORDS.stopOneDone(plainShown(agent.name)));
    bumpAgentsChanged();
    void loadAsks();
  };

  const handleRemove = async () => {
    const who = me.value?.id;
    if (!agent || actionBusy || !who) return;
    setActionBusy(true);
    setActionErr(null);
    const res = await removeMyAgent(agent.id);
    if (!mountedRef.current || me.value?.id !== who || youAgent.value !== id) return;
    setActionBusy(false);
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (!res.ok) {
      setActionErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    refreshGenRef.current++;
    setRemoveOpen(false);
    announce(AGENT_WORDS.removeDone(plainShown(agent.name)));
    bumpAgentsChanged();
    void loadAsks();
    youAgent.value = null;
    youAgentTitle.value = null;
    up({ place: "you", entry: "agents", agent: null }, true);
  };

  const myDir = me.value?.directory ?? null;
  const scopeSentence =
    agent === null
      ? ""
      : agent.atoms === null
        ? AGENT_WORDS.scopeAll
        : myDir !== null && agent.atoms.length === 1 && agent.atoms[0] === myDir
          ? AGENT_WORDS.scopeMine
          : `${agent.atoms.length} chosen ${agent.atoms.length === 1 ? "place" : "places"}`;

  const stopped = agent !== null && agent.stopped !== null;
  const expiring = agent !== null && !stopped && isExpiringWithinDays(agent.until);
  const TitleTag = wide ? "h2" : "h1";

  const backToAgents = () => {
    const fromId = id;
    up({ place: "you", entry: "agents", agent: null }, true);
    setTimeout(() => {
      const target =
        document.querySelector<HTMLElement>(`.you-agent-item[data-agent-id="${CSS.escape(fromId)}"] .ld-link-row`) ??
        document.querySelector<HTMLElement>('.ld-list-pane [data-entry-id="agents"]');
      target?.focus({ preventScroll: true });
    });
  };

  const onAgentKeyDown = (ev: KeyboardEvent) => {
    if (!wide || ev.key !== "Escape") return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (document.querySelector("dialog[open]") !== null) return;
    const t = ev.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    ev.preventDefault();
    ev.stopPropagation();
    backToAgents();
  };

  return (
    <>
      <div class="agent-page" onKeyDown={onAgentKeyDown}>
        {wide ? (
          <div class="agent-back">
            <Button kind="quiet" onClick={backToAgents}>
              <Chevron left />
              <span>Who works for you</span>
            </Button>
          </div>
        ) : null}
          {loading ? (
            <Waiting />
          ) : error && agent === null ? (
            <>
              {!wide ? <h1 class="ld-detail-title" tabindex={-1}>Agent</h1> : null}
              <Banner tone="failure" action={{ label: "Try again", onClick: () => void refresh(false) }}>
                {error}
              </Banner>
            </>
          ) : agent !== null ? (
            <>
              {error ? <Banner tone="failure">{error}</Banner> : null}
              <div class="ld-detail-head">
                <div class="ld-detail-title-row">
                  <AgentIcon />
                  <TitleTag class="ld-detail-title" tabindex={-1}>
                    <bdi dir="auto">{plainShown(agent.name)}</bdi>
                  </TitleTag>
                  <Badge tone={stopped ? "quiet" : expiring ? "notice" : "strong"} padded class="agent-pill">
                    {stopped
                      ? AGENT_WORDS.statusStopped
                      : expiring
                        ? AGENT_WORDS.stopsWorkingSoon(saidUntil(agent.until))
                        : AGENT_WORDS.statusActive}
                  </Badge>
                </div>
                {agent.description ? (
                  <p class="agent-desc">
                    <bdi dir="auto">{plainShown(agent.description)}</bdi>
                  </p>
                ) : null}
                <p class="agent-meta">
                  {agent.used ? AGENT_WORDS.lastUsed(saidWhen(agent.used)) : AGENT_WORDS.neverUsed}
                  {" · "}
                  {AGENT_WORDS.worksUntil(formatDate(agent.until))}
                </p>
              </div>

              <Section
                id="agent-can-do"
                title={AGENT_WORDS.whatItCanDo}
                action={{ label: "Edit…", onClick: () => setEditing(true) }}
              >
                <div class="agent-card">
                  <ul class="agent-bullets">
                    {agent.permissions.map(p => (
                      <li key={p}>{permissionWords(p)}</li>
                    ))}
                  </ul>
                  <p class="agent-note">Where: {scopeSentence}.</p>
                  <p class="agent-sheet-heading">{AGENT_WORDS.asksYouFirst}</p>
                  <ul class="agent-bullets">
                    {describeHolds(agent.holds).map(line => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                  <div class="agent-actions-row">
                    {stopped ? (
                      <Button kind="primary" onClick={() => setStarting(true)}>
                        {AGENT_WORDS.startConfirm}
                      </Button>
                    ) : (
                      <Button kind="plain" onClick={() => setExtending(true)}>
                        {AGENT_WORDS.extendButton}
                      </Button>
                    )}
                  </div>
                </div>
              </Section>

              <Section
                id="agent-keys"
                title={AGENT_WORDS.keysHeading}
                action={!stopped ? { label: AGENT_WORDS.newKeyButton, onClick: () => setMakingKey(true) } : undefined}
              >
                {stopped ? (
                  <Empty>{AGENT_WORDS.noKeysStopped}</Empty>
                ) : agent.keys.length === 0 ? (
                  <Empty>{AGENT_WORDS.noKeys}</Empty>
                ) : (
                  <ul class="ld-card-list" aria-labelledby="agent-keys">
                    {agent.keys.map(k => (
                      <li class="ld-card" key={k.id}>
                        <div class="ld-card-text">
                          <span class="ld-card-title">
                            <bdi dir="auto">{plainShown(k.name)}</bdi>
                          </span>
                          <span class="ld-card-detail">
                            {k.used ? AGENT_WORDS.lastUsed(saidWhen(k.used)) : AGENT_WORDS.neverUsed}
                            {" · "}
                            {AGENT_WORDS.worksUntil(formatDate(k.ends))}
                          </span>
                        </div>
                        <Button kind="danger" label={`Remove key ${plainShown(k.name)}`} onClick={() => setRemovingKey({ id: k.id, name: k.name })}>
                          Remove
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              <Section id="agent-activity-link" title={AGENT_WORDS.whatItDid}>
                <List labelledby="agent-activity-link" inset>
                  <Row
                    title={AGENT_WORDS.openInActivity}
                    detail={AGENT_WORDS.whatItDidDetail}
                    chevron
                    onClick={() => go({ place: "activity", tab: "agents", id: agent.id })}
                  />
                </List>
              </Section>

              <div class="agent-foot-danger">
                {!stopped ? (
                  <Button
                    kind="danger"
                    onClick={() => {
                      setActionErr(null);
                      setStopOpen(true);
                    }}
                  >
                    Stop <bdi dir="auto">{plainShown(agent.name)}</bdi>…
                  </Button>
                ) : null}
                <Button
                  kind="danger"
                  onClick={() => {
                    setActionErr(null);
                    setRemoveOpen(true);
                  }}
                >
                  Remove <bdi dir="auto">{plainShown(agent.name)}</bdi>…
                </Button>
              </div>
            </>
          ) : null}
      </div>

      {editing && agent ? (
        <EditAgentSheet
          agent={agent}
          onClose={() => setEditing(false)}
          onSaved={updated => {
            refreshGenRef.current++;
            setEditing(false);
            setAgent(updated);
            youAgentTitle.value = plainShown(updated.name);
            syncDocumentTitle();
            bumpAgentsChanged();
          }}
        />
      ) : null}

      {extending && agent ? (
        <ExtendAgentSheet
          agent={agent}
          onClose={() => setExtending(false)}
          onExtended={updated => {
            refreshGenRef.current++;
            setExtending(false);
            setAgent(updated);
            bumpAgentsChanged();
          }}
        />
      ) : null}

      {starting && agent ? (
        <StartAgentSheet
          agent={agent}
          onClose={() => setStarting(false)}
          onStarted={() => {
            refreshGenRef.current++;
            setStarting(false);
            bumpAgentsChanged();
          }}
        />
      ) : null}

      {makingKey && agent ? (
        <NewAgentKeySheet
          agent={agent}
          onClose={() => setMakingKey(false)}
          onMinted={minted => {
            refreshGenRef.current++;
            setMakingKey(false);
            const { token, ...summary } = minted;
            setAgent(prev => (prev === null ? null : { ...prev, keys: [...prev.keys, summary] }));
            setRevealedKey({ name: agent.name, token });
            bumpAgentsChanged();
          }}
        />
      ) : null}

      {revealedKey ? (
        <AgentKeyRevealSheet
          agentName={revealedKey.name}
          keyValue={revealedKey.token}
          onClose={() => setRevealedKey(null)}
        />
      ) : null}

      {removingKey && agent ? (
        <RemoveKeySheet
          keyName={removingKey.name}
          onClose={() => setRemovingKey(null)}
          onConfirm={() => handleRemoveKey(removingKey.id)}
        />
      ) : null}

      {stopOpen && agent ? (
        <Sheet
          title={
            <>
              Stop “<bdi dir="auto">{plainShown(agent.name)}</bdi>”?
            </>
          }
          label={AGENT_WORDS.stopOneTitle(plainShown(agent.name))}
          cancel="Cancel"
          primary={{ label: AGENT_WORDS.stopOneConfirm, danger: true, busy: actionBusy, onClick: () => void handleStop() }}
          onClose={() => setStopOpen(false)}
        >
          <p class="sheet-words">{AGENT_WORDS.stopOneBody}</p>
          {actionErr ? <Banner tone="failure">{actionErr}</Banner> : null}
        </Sheet>
      ) : null}

      {removeOpen && agent ? (
        <Sheet
          title={
            <>
              Remove “<bdi dir="auto">{plainShown(agent.name)}</bdi>”?
            </>
          }
          label={AGENT_WORDS.removeTitle(plainShown(agent.name))}
          cancel="Cancel"
          primary={{ label: AGENT_WORDS.removeConfirm, danger: true, busy: actionBusy, onClick: () => void handleRemove() }}
          onClose={() => setRemoveOpen(false)}
        >
          <p class="sheet-words">{AGENT_WORDS.removeBody}</p>
          {actionErr ? <Banner tone="failure">{actionErr}</Banner> : null}
        </Sheet>
      ) : null}
    </>
  );
}
