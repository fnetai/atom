// AG13: Activity › Agents (`/activity/agents` and `/activity/agents/<id>`).
// Lazily loaded by `activity.tsx` only when the Agents segment is opened (SH4).

import { nameOrUntitled } from "../../shared/shown";
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  activeAgentActivity,
  activeAgentActivityError,
  activeAgentActivityLoading,
  activityAgentsError,
  activityAgentsList,
  activityAgentsTrailUsage,
  loadActivityAgentDetail,
  loadActivityAgents,
  loadMoreActivityAgentChanges,
  refreshVisibleActivityPassive,
  type ActivityAgentChange,
  type ActivityAgentDetail,
  type ActivityAgentHeldCall,
  type ActivityAgentSummary,
} from "../activity-data";
import { go, refocusPending, replaceView, up } from "../address";
import { announce, asShown, plainShown } from "../announce";
import {
  AGENT_WORDS,
  changeVerb,
  heldOutcomeLabel,
} from "../agent-words";
import { bumpAgentsChanged, putBackAgentChange, stopAnyAgentAsAdmin, stopMyAgent } from "../agents-data";
import { signOutIfSessionEnded } from "../session-end";
import { loadAsks } from "../asks";
import { personLabelOf } from "../changed-by";
import { scheduleRefresh } from "../live";
import { putBack } from "../panes-back";
import { activity, me, notice, scrollTo } from "../state";
import { Badge } from "../ui/badge";
import { Banner, Button, List, Section, Waiting as Spinner } from "../ui/components";
import { AgentIcon } from "../ui/agent-icon";
import { Row } from "../ui/row";
import { Empty, EmptyView } from "../ui/empty-view";
import { ListDetail, type ListDetailEntry } from "../ui/list-detail";
import { Sheet } from "../ui/sheet";
import { locale, saidWhen } from "../when";
import { saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { said } from "../words";

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

function agentListDetail(agent: ActivityAgentSummary): string {
  const parts: string[] = [];
  if (!agent.is_owner && agent.owner.name) parts.push(asShown(personLabelOf(agent.owner.name)));
  if (agent.stopped !== null) parts.push(AGENT_WORDS.statusStopped);
  else if (agent.waiting_count > 0) parts.push(`${agent.waiting_count} waiting`);
  else if (agent.used) parts.push(saidWhen(agent.used));
  else parts.push(AGENT_WORDS.neverUsed);
  parts.push(agent.changes_30d === 1 ? "1 change" : `${agent.changes_30d} changes`);
  parts.push(AGENT_WORDS.aboutReadsShort(agent.reads_30d));
  return parts.join(" · ");
}

function heldActionHeadline(hc: ActivityAgentHeldCall): ComponentChildren {
  const touch = hc.touch as Record<string, unknown> | undefined;
  const atomObj = (touch?.atom ?? hc.atom ?? null) as { name?: string } | null;
  const atomLabel =
    atomObj && typeof atomObj.name === "string" ? (
      <>
        “<bdi dir="auto">{plainShown(nameOrUntitled(atomObj.name))}</bdi>”
      </>
    ) : (
      AGENT_WORDS.unreadableAtom
    );
  if (hc.action === "delete") return <>Delete {atomLabel}</>;
  if (hc.action === "move") return <>Move {atomLabel}</>;
  if (hc.action === "update") return <>Change {atomLabel}</>;
  if (hc.action === "create") {
    if (typeof touch?.name === "string") {
      return (
        <>
          Create “<bdi dir="auto">{plainShown(nameOrUntitled(touch.name))}</bdi>”
        </>
      );
    }
    return <>Create in {atomLabel}</>;
  }
  if (hc.action === "run") {
    const flow = typeof touch?.flow === "string" ? plainShown(touch.flow) : null;
    return flow ? (
      <>
        Run <bdi dir="auto">{flow}</bdi>
      </>
    ) : (
      "Run a flow"
    );
  }
  return "Send a message to a flow";
}

function AgentChangeRow({
  change,
  isOwner,
  busyId,
  onPutBack,
}: {
  change: ActivityAgentChange;
  isOwner: boolean;
  busyId: string | null;
  onPutBack: (changeId: string) => void;
}) {
  const verb = changeVerb(change.kind);
  const atom = change.atom;
  const timeText = saidWhenFully(change.at);

  return (
    <li class="agent-change-item" data-change-id={change.id}>
      <div class="agent-change-top">
        <div class="agent-change-main">
          <div class="agent-change-title">
            {verb}{" "}
            {atom !== null ? (
              atom.openable ? (
                <button
                  type="button"
                  class="agent-atom-link"
                  onClick={() => go({ place: "atoms", id: atom.id })}
                >
                  <bdi dir="auto">{plainShown(nameOrUntitled(atom.name))}</bdi>
                </button>
              ) : (
                <bdi dir="auto">{plainShown(nameOrUntitled(atom.name))}</bdi>
              )
            ) : (
              <span>{AGENT_WORDS.unreadableAtom}</span>
            )}
            {change.kind === "removed" && change.count !== undefined && change.count > 1 ? ` (${change.count} atoms)` : null}
            {change.kind === "moved" && change.from_parent && typeof change.from_parent.name === "string" ? (
              <>
                {" "}from “<bdi dir="auto">{plainShown(nameOrUntitled(change.from_parent.name))}</bdi>”
              </>
            ) : null}
          </div>
          <p class="agent-meta">
            {timeText}
            {change.allowed_by_owner ? ` · ${isOwner ? AGENT_WORDS.allowedByYou : AGENT_WORDS.allowedByOwner}` : ""}
          </p>
        </div>
        {isOwner && change.can_put_back ? (
          <Button
            kind="plain"
            busy={busyId === change.id}
            disabled={busyId !== null && busyId !== change.id}
            onClick={() => onPutBack(change.id)}
          >
            {AGENT_WORDS.putBack}
          </Button>
        ) : null}
      </div>

      {isOwner && change.fields && change.fields.length > 0 ? (
        <div class="agent-diff-list" aria-label="Changed fields">
          {change.fields.map(f => (
            <div key={f.key} class="agent-diff-row">
              <span class="agent-diff-key">
                <bdi dir="auto">{plainShown(asWords(f.key))}</bdi>:
              </span>
              {f.before !== undefined ? (
                <span class="agent-diff-before">
                  <bdi dir="auto">{plainShown(f.before)}</bdi>
                </span>
              ) : null}
              {f.before !== undefined && f.after !== undefined ? <span aria-hidden="true">→</span> : null}
              {f.after !== undefined ? (
                <span class="agent-diff-after">
                  <bdi dir="auto">{plainShown(f.after)}</bdi>
                </span>
              ) : null}
            </div>
          ))}
          {change.fields_more ? <span class="agent-meta">and more</span> : null}
        </div>
      ) : null}
    </li>
  );
}

function AgentActivityDetailBody({
  detail,
  split,
}: {
  detail: ActivityAgentDetail;
  split: boolean;
}) {
  const { agent, changes, changes_next, held_calls, trail_usage } = detail;
  const [putBackBusy, setPutBackBusy] = useState<string | null>(null);
  const [putBackNotice, setPutBackNotice] = useState<{ tone: "info" | "failure"; text: string } | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreErr, setMoreErr] = useState<string | null>(null);
  const [stopOpen, setStopOpen] = useState(false);
  const [stopBusy, setStopBusy] = useState(false);
  const [stopErr, setStopErr] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!split) refocusPending();
  }, [split, agent.id]);

  const handlePutBack = async (changeId: string) => {
    const who = me.value?.id;
    if (!who) return;
    setPutBackBusy(changeId);
    setPutBackNotice(null);
    const res = await putBackAgentChange(agent.id, changeId);
    if (!mountedRef.current || me.value?.id !== who) return;
    setPutBackBusy(null);
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (res.ok) {
      announce(AGENT_WORDS.putBackDone);
      setPutBackNotice({ tone: "info", text: AGENT_WORDS.putBackDone });
      scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, "agents", agent.id));
      return;
    }
    const code = res.status === 0 ? "network.failed" : res.data?.error;
    if (res.status === 409 && code === "atom.changed") {
      setPutBackNotice({ tone: "info", text: AGENT_WORDS.putBackChanged });
      scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, "agents", agent.id));
      return;
    }
    setPutBackNotice({ tone: "failure", text: said(code) });
  };

  const handleLoadMore = async () => {
    const who = me.value?.id;
    if (!who) return;
    setMoreBusy(true);
    setMoreErr(null);
    const err = await loadMoreActivityAgentChanges(agent.id);
    if (!mountedRef.current || me.value?.id !== who) return;
    setMoreBusy(false);
    if (err) setMoreErr(err);
  };

  const handleStop = async () => {
    const who = me.value?.id;
    if (stopBusy || !who) return;
    setStopBusy(true);
    setStopErr(null);
    const res = agent.is_owner ? await stopMyAgent(agent.id) : await stopAnyAgentAsAdmin(agent.id);
    if (!mountedRef.current || me.value?.id !== who) return;
    setStopBusy(false);
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (!res.ok) {
      setStopErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    setStopOpen(false);
    announce(AGENT_WORDS.stopOneDone(plainShown(agent.name)));
    bumpAgentsChanged();
    void loadAsks();
    scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, "agents", agent.id));
    setTimeout(() => {
      document.querySelector<HTMLElement>(".activity-detail-pane .ld-detail-title")?.focus({ preventScroll: true });
    });
  };

  const isStopped = agent.stopped !== null;

  return (
    <>
      {trail_usage?.full ? <Banner tone="info">{AGENT_WORDS.trailFullBanner}</Banner> : null}
      {putBackNotice ? <Banner tone={putBackNotice.tone}>{putBackNotice.text}</Banner> : null}

      <div class="ld-actions">
        {agent.is_owner ? (
          <Button kind="plain" onClick={() => go({ place: "you", agent: agent.id })}>
            {AGENT_WORDS.manageInYou}
          </Button>
        ) : null}
        {!isStopped ? (
          <Button
            kind="plain"
            onClick={() => {
              setStopErr(null);
              setStopOpen(true);
            }}
          >
            Stop <bdi dir="auto">{plainShown(agent.name)}</bdi>…
          </Button>
        ) : null}
      </div>

      <Section id="activity-agent-changes" title={AGENT_WORDS.changesHeading}>
        {changes.length === 0 ? (
          <Empty>{AGENT_WORDS.noChanges}</Empty>
        ) : (
          <ul class="list inset" aria-labelledby="activity-agent-changes">
            {changes.map(ch => (
              <AgentChangeRow
                key={ch.id}
                change={ch}
                isOwner={agent.is_owner}
                busyId={putBackBusy}
                onPutBack={id => void handlePutBack(id)}
              />
            ))}
          </ul>
        )}
        {changes_next !== null ? (
          <div class="activity-more">
            {moreErr ? <Banner tone="failure">{moreErr}</Banner> : null}
            <Button kind="plain" busy={moreBusy} onClick={() => void handleLoadMore()}>
              Load more
            </Button>
          </div>
        ) : null}
      </Section>

      <Section id="activity-agent-requests" title={AGENT_WORDS.requestsHeading}>
        {held_calls.length === 0 ? (
          <Empty>{AGENT_WORDS.noRequests}</Empty>
        ) : (
          <List labelledby="activity-agent-requests" inset>
            {held_calls.map(hc => {
              const title = heldActionHeadline(hc);
              const outcome = heldOutcomeLabel(hc.state, hc.outcome, agent.is_owner);
              const detailText = `${outcome} · ${saidWhen(hc.ended_at ?? hc.held_at)}`;
              const openable = agent.is_owner && hc.state === "waiting";
              return openable ? (
                <Row
                  key={hc.id}
                  title={title}
                  detail={detailText}
                  chevron
                  onClick={() => go({ place: "waiting", id: hc.id })}
                />
              ) : (
                <li key={hc.id} class="agent-change-item" data-request-id={hc.id}>
                  <span class="agent-change-title">{title}</span>
                  <span class="agent-meta">{detailText}</span>
                </li>
              );
            })}
          </List>
        )}
      </Section>

      {stopOpen ? (
        <Sheet
          title={
            <>
              Stop “<bdi dir="auto">{plainShown(agent.name)}</bdi>”?
            </>
          }
          label={AGENT_WORDS.stopOneTitle(plainShown(agent.name))}
          cancel="Cancel"
          primary={{ label: AGENT_WORDS.stopOneConfirm, danger: true, busy: stopBusy, onClick: () => void handleStop() }}
          onClose={() => setStopOpen(false)}
        >
          <p class="sheet-words">{AGENT_WORDS.stopOneBody}</p>
          {stopErr ? <Banner tone="failure">{stopErr}</Banner> : null}
        </Sheet>
      ) : null}
    </>
  );
}

/** An agent's head: it stands from the first moment (UX4), and what is known of the agent comes into it. */
function AgentActivityHead({
  agent,
  name,
  split,
}: {
  agent: ActivityAgentDetail["agent"] | null;
  name: string;
  split: boolean;
}) {
  const TitleTag = split ? "h2" : "h1";
  const showOwner = agent !== null && !agent.is_owner && agent.owner.name;
  return (
    <div class="ld-detail-head">
      <div class="ld-detail-title-row">
        <AgentIcon />
        <TitleTag class="ld-detail-title" tabIndex={-1}>
          <bdi dir="auto">{name}</bdi>
        </TitleTag>
        {agent !== null ? (
          <Badge tone={agent.stopped !== null ? "quiet" : "strong"} padded class="agent-pill">
            {agent.stopped !== null ? AGENT_WORDS.statusStopped : AGENT_WORDS.statusActive}
          </Badge>
        ) : null}
      </div>
      {agent !== null ? (
        <>
          <p class="activity-timing">
            {showOwner ? (
              <>
                Owner: <bdi dir="auto">{plainShown(personLabelOf(agent.owner.name!))}</bdi>
                {" · "}
              </>
            ) : null}
            {agent.used ? AGENT_WORDS.lastUsed(saidWhen(agent.used)) : AGENT_WORDS.neverUsed}
            {agent.until ? ` · ${AGENT_WORDS.worksUntil(formatDate(agent.until))}` : ""}
          </p>
          <p class="activity-timing agent-reads-line">{AGENT_WORDS.aboutReads(agent.reads_30d)}</p>
        </>
      ) : null}
    </div>
  );
}

export function ActivityAgentsPanel({
  split,
  openId,
  listRef,
}: {
  split: boolean;
  openId: string | null;
  listRef: RefObject<HTMLDivElement | null>;
}) {
  const list = activityAgentsList.value;
  const err = activityAgentsError.value;
  const usage = activityAgentsTrailUsage.value;
  const open = activeAgentActivity.value;
  const openLoading = activeAgentActivityLoading.value;
  const openErr = activeAgentActivityError.value;
  const noticeVal = notice.value;

  // UX5, UX20: restore Agents scroll once both this lazy panel and its shown content are mounted.
  // Depend on the raw route id (`activity.value.id`), not `openId`, because wide `/activity/agents`
  // already selects the first agent as `openId` before clicking it.
  const routeId = activity.value.id;
  const listSettled = split || openId === null ? list !== null : open?.agent.id === openId;
  useLayoutEffect(() => {
    const saved = scrollTo.value;
    if (saved === null || !listSettled) return;
    putBack(saved);
    scrollTo.value = null;
  }, [split, routeId, listSettled]);

  const topBannerNode = (
    <>
      {noticeVal ? <Banner tone={noticeVal.tone}>{noticeVal.text}</Banner> : null}
      {usage?.full ? <Banner tone="info">{AGENT_WORDS.trailFullBanner}</Banner> : null}
    </>
  );

  const renderAgentDetail = (id: string) => {
    const shown = open?.agent.id === id ? open : null;
    const listed = list?.find(a => a.id === id)?.name;
    return (
      <div class="activity-detail">
        <AgentActivityHead agent={shown?.agent ?? null} name={plainShown(shown?.agent.name ?? listed ?? "Agent")} split={split} />
        {shown !== null ? (
          <AgentActivityDetailBody key={id} detail={shown} split={split} />
        ) : openErr && !openLoading ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadActivityAgentDetail(id) }}>
            {openErr}
          </Banner>
        ) : (
          <Spinner />
        )}
      </div>
    );
  };

  const toEntry = (ag: ActivityAgentSummary): ListDetailEntry<string> => ({
    id: ag.id,
    liveId: `agent:${ag.id}`,
    icon: <AgentIcon />,
    title: plainShown(ag.name),
    titleContent: <bdi dir="auto">{plainShown(ag.name)}</bdi>,
    stateLine: agentListDetail(ag),
    ownDetailHead: true,
    renderDetail: () => renderAgentDetail(ag.id),
  });

  const ldEntries: ListDetailEntry<string>[] = (list ?? []).map(toEntry);
  const inList = openId !== null && (list?.some(a => a.id === openId) ?? false);
  const activeEntry: ListDetailEntry<string> | null =
    openId !== null && !inList
      ? {
          id: openId,
          liveId: `agent:${openId}`,
          icon: <AgentIcon />,
          title: open?.agent.id === openId ? plainShown(open.agent.name) : "Agent",
          titleContent: open?.agent.id === openId ? <bdi dir="auto">{plainShown(open.agent.name)}</bdi> : "Agent",
          ownDetailHead: true,
          renderDetail: () => renderAgentDetail(openId),
        }
      : null;

  const wholeState =
    err && openId === null ? (
      <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadActivityAgents() }}>
        {err}
      </Banner>
    ) : list === null && openId === null ? (
      <Spinner />
    ) : undefined;

  return (
    <ListDetail
      placeId="activity:agents"
      placeTitle="Agents"
      topBar={null}
      noLiveBanner
      phoneTitleInBody
      entries={ldEntries}
      activeEntry={activeEntry}
      selectedId={openId}
      onSelect={(id, replace) => {
        if (replace) replaceView({ place: "activity", tab: "agents", id }, {}, false);
        else go({ place: "activity", tab: "agents", id }, {}, !split, !split ? "down" : null);
      }}
      onBackToList={() => up({ place: "activity", tab: "agents", id: null }, true)}
      phoneDetailTopBar={() => null}
      topBanner={topBannerNode}
      wholeState={wholeState}
      empty={
        <EmptyView sign="activity" title="No agents yet">
          Agents you create, and agents in avioos, will appear here.
        </EmptyView>
      }
      listPaneRef={listRef}
      listPaneClass="activity-list-pane"
      detailPaneClass="activity-detail-pane"
      splitClass="activity-split"
    />
  );
}
