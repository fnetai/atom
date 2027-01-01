// AC8 to AC12 (the-activity.md): Activity place (`/activity`, `/activity/runs/<id>`,
// `/activity/triggers`, `/activity/triggers/<id>`, `/activity/processes`).
// Lazily loaded so Home stays within SH4's 150 KiB budget.

import { signal } from "@preact/signals";
import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  activeAgentActivity,
  activeAgentActivityError,
  activeAgentActivityLoading,
  activityAgentsList,
  activeRun,
  activeRunError,
  activeRunLoading,
  activeTrigger,
  activeTriggerError,
  activeTriggerLoading,
  cancelAgentDetailLoad,
  cancelProcessesLoad,
  cancelRunDetailLoad,
  cancelTriggerDetailLoad,
  canSeeAgents,
  canSeeProcesses,
  loadActivityAgentDetail,
  loadActivityAgents,
  loadMoreRuns,
  loadMoreTriggers,
  loadProcesses,
  loadRunDetail,
  loadRuns,
  loadTriggerDetail,
  loadTriggers,
  nonAdminNoTriggers,
  processesData,
  processesError,
  refreshVisibleActivityPassive,
  runsError,
  runsFilter,
  runsList,
  runsNext,
  triggersError,
  triggersList,
  triggersNext,
  type ActivityRunItem,
  type ActivityTriggerItem,
  type RunsFilter,
} from "../activity-data";
import {
  durationSummary,
  effectiveFiringInfo,
  filterWords,
  isRunActive,
  processSourceHeadline,
  runRowTime,
  runStateInfo,
  runTitle,
  scheduleSummary,
} from "../activity-words";
import { canGoBackTo, go, refocusPending, replacePath, replaceView, syncDocumentTitle, up } from "../address";
import { announce, plainShown } from "../announce";
import { lazyPart } from "../lazy-part";
import { focusViewTitle, onLiveNotice, onLiveReconnect, scheduleRefresh, useListFocus } from "../live";
import { putBack } from "../panes-back";
import { chunkFailureMessage, classifyChunkFailure } from "../stale-build";
import { activity, activityTitle, me, notice, openFind, scrollTo, tries, type ActivityTab } from "../state";
import {
  AlertIcon,
  Banner,
  Button,
  IconButton,
  LiveBanner,
  Pane,
  Section,
  TopBar,
  Waiting as Spinner,
} from "../ui/components";
import { Empty, EmptyView } from "../ui/empty-view";
import { sideBar } from "../ui/layout";
import { ListDetail, type ListDetailEntry, type ListDetailSection } from "../ui/list-detail";
import { SegmentedControl, type SegmentOption } from "../ui/segmented";
import { saidWhen } from "../when";
import { saidUntilFully, saidWhenInSentence } from "../when-fully";
import { BoltIcon, ClockIcon, StatusIcon, triggerBackFromState } from "./activity-shared";

function FilterIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 6h16M7 12h10M10 18h4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

function triggerStateLine(item: ActivityTriggerItem): string {
  if (item.kind === "invalid") return "Trigger setting cannot be used";
  const how = item.kind === "change" ? "On change" : item.schedule ? scheduleSummary(item.schedule) : "Scheduled";
  let outcome: string;
  if (item.off) {
    outcome = "Paused";
  } else if (item.last !== null) {
    const info = effectiveFiringInfo(item.last);
    const when = saidWhen(item.last.began);
    outcome = when ? `${info.label} ${when}` : info.label;
  } else {
    outcome = "Hasn’t run yet";
  }
  return `${how} · ${outcome}`;
}

function triggerRowIcon(item: ActivityTriggerItem) {
  return item.kind === "invalid" ? (
    <span class="act-icon-wrap act-tone-danger" aria-hidden="true">
      <AlertIcon />
    </span>
  ) : item.kind === "change" ? (
    <BoltIcon muted={item.off} />
  ) : (
    <ClockIcon muted={item.off} />
  );
}

/** AC8 to AC12: Activity place view. */
export default function ActivityView() {
  const { tab, id: openId } = activity.value;
  const filter = runsFilter.value;
  const wide = sideBar.value;
  const banner = notice.value;
  const retryCount = tries.value;

  const listRef = useRef<HTMLDivElement>(null);
  const prevRetryRef = useRef(retryCount);
  const [filterOpen, setFilterOpen] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // Compute the effective open item so wide views auto-select the first row cleanly.
  const firstRunId = (() => {
    const list = runsList.value;
    if (!list || list.length === 0) return null;
    if (filter === "all") {
      const firstActive = list.find(r => isRunActive(r.state));
      return (firstActive ?? list[0]!).run.id;
    }
    return list[0]!.run.id;
  })();
  const firstTriggerId = triggersList.value?.[0]?.trigger.id ?? null;
  const firstAgentId = activityAgentsList.value?.[0]?.id ?? null;
  const effectiveOpenId =
    openId ?? (wide ? (tab === "runs" ? firstRunId : tab === "triggers" ? firstTriggerId : tab === "agents" ? firstAgentId : null) : null);

  // Cancel in-flight loads and clear revalidated Agents/Processes snapshots on leaving Activity
  // so demoted/revoked users never flash stale data and Back waits for the fresh list before restoring scroll (UX5).
  useEffect(() => {
    return () => {
      cancelRunDetailLoad();
      cancelTriggerDetailLoad();
      cancelProcessesLoad();
      cancelAgentDetailLoad();
      activityAgentsList.value = null;
      processesData.value = null;
    };
  }, []);

  // Clear Agents/Processes when leaving their tab so switching back waits for the fresh authorized list.
  useEffect(() => {
    return () => {
      if (tab === "agents") activityAgentsList.value = null;
      else if (tab === "processes") processesData.value = null;
    };
  }, [tab]);

  // Fetch active segment list on segment/filter/retry change; passively refresh when returning to an already-loaded segment.
  useEffect(() => {
    setMoreError(null);
    const forced = retryCount !== prevRetryRef.current;
    prevRetryRef.current = retryCount;
    const who = me.value?.id;
    if (tab === "runs") {
      if (forced || (runsList.value === null && runsError.value === null)) {
        void loadRuns(filter);
      } else if (who && runsList.value !== null) {
        scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, "runs", activity.value.id));
      }
    } else if (tab === "triggers") {
      if (forced || (triggersList.value === null && triggersError.value === null)) {
        void loadTriggers();
      } else if (who && triggersList.value !== null) {
        scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, "triggers", activity.value.id));
      }
    } else if (tab === "agents") {
      // Always revalidate authorization on entering Agents so revoked access redirects cleanly.
      void loadActivityAgents();
    } else if (tab === "processes") {
      // Always revalidate authorization on entering Processes so demoted admins never see stale cached snapshots.
      void loadProcesses();
    }
  }, [tab, filter, retryCount]);

  // Fetch open run/trigger/agent detail whenever `tab` or `effectiveOpenId` changes.
  useEffect(() => {
    const auto = openId === null;
    if (tab === "runs") void LazyRunDetail.preload();
    if (tab === "runs" && effectiveOpenId !== null) {
      if (activeRun.value?.run.id !== effectiveOpenId) activeRun.value = null;
      void loadRunDetail(effectiveOpenId, auto);
    } else {
      cancelRunDetailLoad();
      activeRun.value = null;
      activeRunError.value = null;
      activeRunLoading.value = false;
    }
    if (tab === "triggers") void LazyTriggerDetail.preload();
    if (tab === "triggers" && effectiveOpenId !== null) {
      if (activeTrigger.value?.trigger.id !== effectiveOpenId) activeTrigger.value = null;
      void loadTriggerDetail(effectiveOpenId, auto);
    } else {
      cancelTriggerDetailLoad();
      activeTrigger.value = null;
      activeTriggerError.value = null;
      activeTriggerLoading.value = false;
    }
    if (tab === "agents" && effectiveOpenId !== null) {
      if (activeAgentActivity.value?.agent.id !== effectiveOpenId) activeAgentActivity.value = null;
      void loadActivityAgentDetail(effectiveOpenId, auto);
    } else {
      cancelAgentDetailLoad();
      activeAgentActivity.value = null;
      activeAgentActivityError.value = null;
      activeAgentActivityLoading.value = false;
    }
  }, [tab, effectiveOpenId, retryCount]);

  // UX5, UX20: restore saved per-pane / page scroll positions on Back once the visible list has rendered.
  // Agents restores inside `ActivityAgentsPanel` once both its lazy chunk and fresh list are mounted.
  const listSettled =
    tab === "runs"
      ? runsList.value !== null
      : tab === "triggers"
        ? triggersList.value !== null
        : tab === "agents"
          ? false
          : processesData.value !== null;
  useLayoutEffect(() => {
    const saved = scrollTo.value;
    if (saved === null || !listSettled) return;
    putBack(saved);
    scrollTo.value = null;
  }, [tab, openId, listSettled]);

  // AC12: live watch notices + WebSocket open/reconnect passive refresh (scoped strictly while Activity is mounted).
  useEffect(() => {
    const triggerRefresh = () => {
      const who = me.value?.id;
      if (!who) return;
      scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, activity.value.tab, activity.value.id));
    };
    const unsubNotice = onLiveNotice(ev => {
      if (ev.kind === "reset" || ev.activity === true) triggerRefresh();
    });
    const unsubReconnect = onLiveReconnect(() => triggerRefresh());
    return () => {
      unsubNotice();
      unsubReconnect();
    };
  }, []);

  // LV6: recover focus inside active list using the exact rendered DOM order (In progress above Recent on All runs).
  const listIds =
    tab === "runs"
      ? runsList.value === null
        ? []
        : filter === "all"
          ? [...runsList.value.filter(r => isRunActive(r.state)), ...runsList.value.filter(r => !isRunActive(r.state))].map(r => r.run.id)
          : runsList.value.map(r => r.run.id)
      : tab === "triggers"
        ? (triggersList.value ?? []).map(t => t.trigger.id)
        : tab === "agents"
          ? (activityAgentsList.value ?? []).map(a => `agent:${a.id}`)
          : [];
  useListFocus(listRef, listIds);

  // Prefetch the Filter sheet chunk after first paint so pressing Filter finds it ready (SH4).
  useEffect(() => {
    const id = requestAnimationFrame(() => void LazyFilterSheet.preload());
    return () => cancelAnimationFrame(id);
  }, []);

  // Wire Filter sheet chunk-failure reporting while Activity is mounted (SH22).
  useEffect(() => {
    let mounted = true;
    failFilterSheet = () => {
      if (!mounted) return;
      setFilterOpen(false);
      void classifyChunkFailure().then(kind => {
        if (!mounted || kind === "signed_out" || kind === "updated") return;
        const text = chunkFailureMessage(kind);
        notice.value = { text, tone: "failure" };
        announce(text);
      });
    };
    return () => {
      mounted = false;
      failFilterSheet = null;
    };
  }, []);

  const selectSegment = (next: ActivityTab) => {
    if (next === tab) return;
    setFilterOpen(false);
    go({ place: "activity", tab: next, id: null }, {}, false);
  };

  const openFilter = () => {
    if (notice.value?.tone === "failure") notice.value = null;
    setFilterOpen(true);
  };

  const applyFilter = (next: RunsFilter) => {
    setFilterOpen(false);
    if (next === runsFilter.value) return;
    runsFilter.value = next;
    void loadRuns(next);
  };

  const handleLoadMoreRuns = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    const err = await loadMoreRuns();
    setLoadingMore(false);
    setMoreError(err);
  };

  const handleLoadMoreTriggers = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    const err = await loadMoreTriggers();
    setLoadingMore(false);
    setMoreError(err);
  };

  const wholeEmptyNonAdmin =
    canSeeProcesses.value === false &&
    canSeeAgents.value !== true &&
    tab === "runs" &&
    filter === "all" &&
    runsList.value !== null &&
    runsList.value.length === 0 &&
    nonAdminNoTriggers.value === true &&
    openId === null;

  // On a phone an agent's one bar is drawn here, so that it stands while the part under it loads; that part draws none.
  if (!wide && tab === "agents" && openId !== null) {
    return (
      <div class="activity-view">
        <TopBar
          title={activeAgentActivity.value !== null ? "" : "Agents"}
          heading={!agentsPanelLoaded.value}
          back={{ label: "Agents", onClick: () => up({ place: "activity", tab: "agents", id: null }, true) }}
          search={openFind}
        />
        <LazyActivityAgents split={false} openId={openId} listRef={listRef} />
      </div>
    );
  }

  const segments: SegmentOption<ActivityTab>[] = [
    { id: "runs", label: "Runs", tabId: "activity-tab-runs", panelId: "activity-panel-runs" },
    { id: "triggers", label: "Triggers", tabId: "activity-tab-triggers", panelId: "activity-panel-triggers" },
    ...(canSeeAgents.value === true ? [{ id: "agents" as const, label: "Agents", tabId: "activity-tab-agents", panelId: "activity-panel-agents" }] : []),
    ...(canSeeProcesses.value === true ? [{ id: "processes" as const, label: "Processes", tabId: "activity-tab-processes", panelId: "activity-panel-processes" }] : []),
  ];

  // AC9, AG13: omit scope bar on non-admin whole-Activity empty (when user has no agents either) and while initial check is still settling.
  const settlingNonAdminEmpty =
    canSeeProcesses.value === false && canSeeAgents.value !== true && tab === "runs" && filter === "all" && runsList.value === null && nonAdminNoTriggers.value === null;
  const showScopeBar = (canSeeProcesses.value !== null || canSeeAgents.value === true) && !wholeEmptyNonAdmin && !settlingNonAdminEmpty;
  // AC10: Filter button appears ONLY on Runs list (not Triggers, Processes, pushed details, or non-admin whole-Activity empty).
  const showFilterAction = tab === "runs" && showScopeBar;
  const fWords = filterWords(filter);

  const filterControl = showFilterAction ? (
    wide ? (
      <Button kind="quiet" label={fWords.aria} onClick={openFilter}>
        Filter
      </Button>
    ) : (
      <IconButton label={fWords.aria} onClick={openFilter}>
        <FilterIcon />
      </IconButton>
    )
  ) : undefined;

  // Part 6b (UX1): Activity left the phone TabBar; provide a top-left way back ("Home" when opened from Home, else "You").
  const enteredFromHomeRef = useRef<boolean>(canGoBackTo("/"));
  const phoneTopBack = !wide
    ? enteredFromHomeRef.current
      ? {
          label: "Home",
          onClick: () => {
            if (canGoBackTo("/")) up({ place: "home" }, true);
            else go({ place: "home" }, {}, true, "up");
          },
        }
      : {
          label: "You",
          onClick: () => {
            if (canGoBackTo("/you")) up({ place: "you", entry: null }, true);
            else go({ place: "you", entry: null }, {}, true, "up");
          },
        }
    : undefined;

  const showPhoneDetail = !wide && openId !== null && tab !== "processes";
  const header = showPhoneDetail ? null : (
    <div class="activity-sticky">
      <TopBar title="Activity" lead={wide} back={phoneTopBack} actions={filterControl} search={!wide ? openFind : undefined} />
      {showScopeBar ? (
        <div class={wide ? "activity-scope lead" : "activity-scope"}>
          <SegmentedControl label="Activity sections" options={segments} value={tab} onChange={selectSegment} fill={!wide} />
        </div>
      ) : null}
    </div>
  );

  // Render Runs segment body using shared ListDetail.
  const renderRunsContent = () => {
    const list = runsList.value;
    const err = runsError.value;
    const next = runsNext.value;
    const activeId = effectiveOpenId;
    const open = activeId !== null && activeRun.value !== null && activeRun.value.run.id === activeId ? activeRun.value : null;

    const filterBar =
      filter !== "all" ? (
        <div class="activity-filter-bar">
          <span>{fWords.bar}</span>
          <button type="button" class="section-action" onClick={() => applyFilter("all")}>
            Show all
          </button>
        </div>
      ) : null;

    const renderRunDetailBody = (id: string) => {
      if (open !== null && open.run.id === id) return <LazyRunDetail key={id} run={open} split={wide} />;
      if (activeRunLoading.value) return <Spinner />;
      if (activeRunError.value) {
        return (
          <div class="activity-detail">
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadRunDetail(id) }}>
              {activeRunError.value}
            </Banner>
          </div>
        );
      }
      return <Spinner />;
    };

    const toRunEntry = (item: ActivityRunItem): ListDetailEntry<string> => {
      const info = runStateInfo(item.state);
      const when = runRowTime(item);
      const titleStr = plainShown(runTitle(item));
      return {
        id: item.run.id,
        liveId: item.run.id,
        icon: <StatusIcon kind={info.icon} tone={info.tone} />,
        title: titleStr,
        titleContent: <bdi dir="auto">{titleStr}</bdi>,
        stateLine: when ? `${info.label} · ${when}` : info.label,
        renderDetail: () => renderRunDetailBody(item.run.id),
      };
    };

    const sections: ListDetailSection<string>[] | undefined =
      list !== null && filter === "all" && list.length > 0
        ? [
            ...(list.some(r => isRunActive(r.state))
              ? [{ id: "in-progress", title: "In progress", entries: list.filter(r => isRunActive(r.state)).map(toRunEntry) }]
              : []),
            ...(list.some(r => !isRunActive(r.state))
              ? [{ id: "recent", title: "Recent", entries: list.filter(r => !isRunActive(r.state)).map(toRunEntry) }]
              : []),
          ]
        : undefined;

    const flatEntries: ListDetailEntry<string>[] = list !== null && filter !== "all" ? list.map(toRunEntry) : [];
    const inList = activeId !== null && (list?.some(r => r.run.id === activeId) ?? false);
    const activeEntry: ListDetailEntry<string> | null =
      activeId !== null && !inList
        ? {
            id: activeId,
            liveId: activeId,
            title: open !== null ? plainShown(runTitle(open)) : "Run",
            titleContent: open !== null ? <bdi dir="auto">{plainShown(runTitle(open))}</bdi> : "Run",
            renderDetail: () => renderRunDetailBody(activeId),
          }
        : null;

    const loadMoreBlock =
      next !== null ? (
        <>
          {moreError ? <Banner tone="failure">{moreError}</Banner> : null}
          <Button kind="plain" busy={loadingMore} onClick={() => void handleLoadMoreRuns()}>
            Load more
          </Button>
        </>
      ) : undefined;

    const emptyView = wholeEmptyNonAdmin ? (
      <EmptyView sign="activity" title="No activity yet">
        Runs and triggers you can see will appear here.
      </EmptyView>
    ) : filter === "active" ? (
      <EmptyView sign="activity" title="Nothing is running right now" action={{ label: "Show all runs", onClick: () => applyFilter("all") }}>
        Active and waiting runs will appear here.
      </EmptyView>
    ) : filter === "problems" ? (
      <EmptyView sign="activity" title="No recent problems" action={{ label: "Show all runs", onClick: () => applyFilter("all") }}>
        Runs that failed, timed out, or stopped will appear here.
      </EmptyView>
    ) : (
      <EmptyView sign="activity" title="No runs yet">
        Runs that wait or continue in the background will appear here.
      </EmptyView>
    );

    const bothFailed = list === null && err !== null && open === null && activeRunError.value !== null;
    const wholeState = bothFailed ? (
      <Banner
        tone="failure"
        action={{
          label: "Try again",
          onClick: () => {
            void loadRuns(filter);
            if (openId) void loadRunDetail(openId);
          },
        }}
      >
        {activeRunError.value}
      </Banner>
    ) : list === null && err === null && openId === null ? (
      <Spinner />
    ) : list === null && err !== null && openId === null ? (
      <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadRuns(filter) }}>
        {err}
      </Banner>
    ) : undefined;

    const listEmptyNode =
      list === null && err === null ? (
        <Spinner />
      ) : list === null && err !== null ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadRuns(filter) }}>
          {err}
        </Banner>
      ) : (
        <Empty>No runs match this filter.</Empty>
      );

    return (
      <>
        <LiveBanner />
        <ListDetail
          placeId="activity:runs"
          placeTitle="Runs"
          topBar={null}
          noLiveBanner
          phoneTitleInBody
          sections={sections}
          entries={sections === undefined ? flatEntries : undefined}
          activeEntry={activeEntry}
          selectedId={activeId}
          onSelect={(id, replace) => {
            if (replace) replaceView({ place: "activity", tab: "runs", id }, {}, false);
            else go({ place: "activity", tab: "runs", id }, {}, !wide, !wide ? "down" : null);
          }}
          onBackToList={() => {
            const tb = triggerBackFromState(false);
            if (tb !== null) history.back();
            else up({ place: "activity", tab: "runs", id: null }, true);
          }}
          phoneDetailTopBar={() => {
            const tb = triggerBackFromState(false);
            return (
              <TopBar
                title={open !== null ? "" : "Activity"}
                heading={open === null && activeRunError.value !== null}
                back={{
                  label: tb ?? "Activity",
                  onClick: () => {
                    if (tb !== null) history.back();
                    else up({ place: "activity", tab: "runs", id: null }, true);
                  },
                }}
                search={openFind}
              />
            );
          }}
          listBar={filterBar ?? undefined}
          listFooter={loadMoreBlock}
          listEmpty={listEmptyNode}
          empty={emptyView}
          wholeState={wholeState}
          topBanner={banner ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
          renderHead={entry => {
            const runItem = open !== null && open.run.id === entry.id ? open : list?.find(r => r.run.id === entry.id);
            if (!runItem) return null;
            const info = runStateInfo(runItem.state);
            return (
              <>
                <p class={`activity-status-line act-tone-${info.tone}`}>
                  <StatusIcon kind={info.icon} tone={info.tone} />
                  <span>{info.label}</span>
                </p>
                <p class="activity-timing">
                  Started {saidWhenInSentence(runItem.began)}
                  {runItem.over ? ` · Ended ${saidWhenInSentence(runItem.over)}` : ` · Updated ${saidWhenInSentence(runItem.updated)}`}
                </p>
              </>
            );
          }}
          listPaneRef={listRef}
          listPaneClass="activity-list-pane"
          detailPaneClass="activity-detail-pane"
          splitClass="activity-split"
        />
      </>
    );
  };

  // Render Triggers segment body using shared ListDetail.
  const renderTriggersContent = () => {
    const list = triggersList.value;
    const err = triggersError.value;
    const next = triggersNext.value;
    const activeId = effectiveOpenId;
    const open = activeId !== null && activeTrigger.value !== null && activeTrigger.value.trigger.id === activeId ? activeTrigger.value : null;

    const renderTriggerDetailBody = (id: string) => {
      if (open !== null && open.trigger.id === id) return <LazyTriggerDetail key={id} item={open} split={wide} />;
      if (activeTriggerLoading.value) return <Spinner />;
      if (activeTriggerError.value) {
        return (
          <div class="activity-detail">
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadTriggerDetail(id) }}>
              {activeTriggerError.value}
            </Banner>
          </div>
        );
      }
      return <Spinner />;
    };

    const toTriggerEntry = (item: ActivityTriggerItem): ListDetailEntry<string> => ({
      id: item.trigger.id,
      liveId: item.trigger.id,
      icon: triggerRowIcon(item),
      title: plainShown(item.trigger.name),
      titleContent: <bdi dir="auto">{plainShown(item.trigger.name)}</bdi>,
      stateLine: triggerStateLine(item),
      renderDetail: () => renderTriggerDetailBody(item.trigger.id),
    });

    const ldEntries: ListDetailEntry<string>[] = (list ?? []).map(toTriggerEntry);
    const inList = activeId !== null && (list?.some(t => t.trigger.id === activeId) ?? false);
    const activeEntry: ListDetailEntry<string> | null =
      activeId !== null && !inList
        ? {
            id: activeId,
            liveId: activeId,
            title: open !== null ? plainShown(open.trigger.name) : "Trigger",
            titleContent: open !== null ? <bdi dir="auto">{plainShown(open.trigger.name)}</bdi> : "Trigger",
            renderDetail: () => renderTriggerDetailBody(activeId),
          }
        : null;

    const loadMoreBlock =
      next !== null ? (
        <>
          {moreError ? <Banner tone="failure">{moreError}</Banner> : null}
          <Button kind="plain" busy={loadingMore} onClick={() => void handleLoadMoreTriggers()}>
            Load more
          </Button>
        </>
      ) : undefined;

    const emptyView = (
      <EmptyView sign="activity" title="No triggers">
        Scheduled and change triggers you can see will appear here.
      </EmptyView>
    );

    const bothFailed = list === null && err !== null && open === null && activeTriggerError.value !== null;
    const wholeState = bothFailed ? (
      <Banner
        tone="failure"
        action={{
          label: "Try again",
          onClick: () => {
            void loadTriggers();
            if (openId) void loadTriggerDetail(openId);
          },
        }}
      >
        {activeTriggerError.value}
      </Banner>
    ) : list === null && err === null && openId === null ? (
      <Spinner />
    ) : list === null && err !== null && openId === null ? (
      <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadTriggers() }}>
        {err}
      </Banner>
    ) : undefined;

    const listEmptyNode =
      list === null && err === null ? (
        <Spinner />
      ) : list === null && err !== null ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadTriggers() }}>
          {err}
        </Banner>
      ) : (
        <Empty>No triggers.</Empty>
      );

    return (
      <>
        <LiveBanner />
        <ListDetail
          placeId="activity:triggers"
          placeTitle="Triggers"
          topBar={null}
          noLiveBanner
          phoneTitleInBody
          entries={ldEntries}
          activeEntry={activeEntry}
          selectedId={activeId}
          onSelect={(id, replace) => {
            if (replace) replaceView({ place: "activity", tab: "triggers", id }, {}, false);
            else go({ place: "activity", tab: "triggers", id }, {}, !wide, !wide ? "down" : null);
          }}
          onBackToList={() => up({ place: "activity", tab: "triggers", id: null }, true)}
          phoneDetailTopBar={() => (
            <TopBar
              title={open !== null ? "" : "Triggers"}
              heading={open === null && activeTriggerError.value !== null}
              back={{ label: "Triggers", onClick: () => up({ place: "activity", tab: "triggers", id: null }, true) }}
              search={openFind}
            />
          )}
          listFooter={loadMoreBlock}
          listEmpty={listEmptyNode}
          empty={emptyView}
          wholeState={wholeState}
          topBanner={banner ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
          renderHead={entry => {
            const trigItem = open !== null && open.trigger.id === entry.id ? open : list?.find(t => t.trigger.id === entry.id);
            if (!trigItem) return null;
            const statusLabel = trigItem.kind === "invalid" ? "Cannot be used" : trigItem.off ? "Paused" : "On";
            return (
              <p class={`activity-status-line ${trigItem.kind === "invalid" ? "act-tone-danger" : trigItem.off ? "act-tone-soft" : "act-tone-accent"}`}>
                {triggerRowIcon(trigItem)}
                <span>{statusLabel}</span>
              </p>
            );
          }}
          listPaneRef={listRef}
          listPaneClass="activity-list-pane"
          detailPaneClass="activity-detail-pane"
          splitClass="activity-split"
        />
      </>
    );
  };

  // Render Processes segment body (AC11: single readable pane, non-interactive static list items).
  const renderProcessesContent = () => {
    const snap = processesData.value;
    const err = processesError.value;
    return (
      <Pane id="activity:processes" label="Processes" main print>
        <LiveBanner />
        {banner ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
        {snap === null && err === null ? (
          <Spinner />
        ) : snap === null && err !== null ? (
          <div class="activity-stack">
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadProcesses() }}>
              {err}
            </Banner>
          </div>
        ) : snap!.processes.length === 0 && snap!.held.length === 0 ? (
          <EmptyView sign="activity" title="No flow processes running">
            avioos starts a process when a flow runs and stops it when idle.
          </EmptyView>
        ) : (
          <div class="activity-stack">
            <Section id="processes-heading" title="On this avioos">
              <ul class="list inset" aria-labelledby="processes-heading">
                {snap!.processes.map((proc, index) => {
                  const head = processSourceHeadline(proc.sources, proc.file);
                  const stateLabel = proc.state === "loading" ? "Starting" : proc.running > 0 || proc.waiting > 0 ? "Running" : "Idle";
                  return (
                    <li key={`proc-${index}-${proc.file}`} class="row-item process-row">
                      <span class="row-text">
                        <span class="row-title">
                          {head.entry !== undefined ? (
                            <>
                              <bdi dir="auto">{head.entry}</bdi> <bdi dir="auto">{head.version}</bdi>
                              {head.extra !== undefined ? ` + ${head.extra} more` : null}
                            </>
                          ) : (
                            "Removed package"
                          )}
                        </span>
                        <span class="row-detail">
                          {stateLabel}
                          {head.removedFile !== undefined ? (
                            <>
                              {" · "}
                              <bdi dir="auto">{head.removedFile}</bdi>
                            </>
                          ) : null}
                          {proc.idle_ends && proc.state === "ready" && proc.running === 0 && proc.waiting === 0
                            ? ` · Stops ${saidUntilFully(proc.idle_ends)} if unused`
                            : null}
                        </span>
                      </span>
                      <span class="process-meta">{`${proc.running} / ${snap!.limits.runs_per_process} active`}</span>
                    </li>
                  );
                })}
                {snap!.held.map((held, index) => {
                  const head = processSourceHeadline(held.sources, held.file);
                  return (
                    <li key={`held-${index}-${held.file}`} class="row-item process-row">
                      <span class="row-text">
                        <span class="row-title">
                          {head.entry !== undefined ? (
                            <>
                              <bdi dir="auto">{head.entry}</bdi> <bdi dir="auto">{head.version}</bdi>
                              {head.extra !== undefined ? ` + ${head.extra} more` : null}
                            </>
                          ) : (
                            "Removed package"
                          )}
                        </span>
                        <span class="row-detail act-tone-danger">
                          Paused after error
                          {head.removedFile !== undefined ? (
                            <>
                              {" · "}
                              <bdi dir="auto">{head.removedFile}</bdi>
                            </>
                          ) : null}
                          {` · Until ${saidUntilFully(held.until)}`}
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </Section>
          </div>
        )}
      </Pane>
    );
  };

  return (
    <div class="activity-view">
      {header}
      <div
        id={`activity-panel-${tab}`}
        class="activity-panel"
        role={showScopeBar ? "tabpanel" : undefined}
        aria-labelledby={showScopeBar ? `activity-tab-${tab}` : undefined}
      >
        {tab === "triggers"
          ? renderTriggersContent()
          : tab === "agents"
            ? <LazyActivityAgents split={wide} openId={effectiveOpenId} listRef={listRef} />
            : tab === "processes"
              ? renderProcessesContent()
              : renderRunsContent()}
      </div>
      {filterOpen && tab === "runs" ? (
        <LazyFilterSheet filter={filter} onApply={applyFilter} onClose={() => setFilterOpen(false)} />
      ) : null}
    </div>
  );
}

type FilterSheetProps = { filter: RunsFilter; onApply: (next: RunsFilter) => void; onClose: () => void };
let failFilterSheet: (() => void) | null = null;
const LazyFilterSheet = lazyPart<FilterSheetProps>({
  load: () => import("./activity-filter-sheet").then(m => m.ActivityFilterSheet),
  mode: "quiet",
  onFail: () => failFilterSheet?.(),
});

const agentsPanelLoaded = signal(false);
type AgentsPanelProps = { split: boolean; openId: string | null; listRef: RefObject<HTMLDivElement | null> };
const LazyActivityAgents = lazyPart<AgentsPanelProps>({
  load: () =>
    import("./activity-agents").then(m => {
      agentsPanelLoaded.value = true;
      return m.ActivityAgentsPanel;
    }),
  waiting: <Spinner />,
  frame: (content, { split }) =>
    split ? (
      content
    ) : (
      <Pane id="activity:agents" label="Agents" main print>
        {content}
      </Pane>
    ),
});

type RunDetailProps = { run: ActivityRunItem; split: boolean };
const LazyRunDetail = lazyPart<RunDetailProps>({
  load: () => import("./activity-run-detail").then(m => m.RunDetail),
  waiting: <Spinner />,
});

type TriggerDetailProps = { item: ActivityTriggerItem; split: boolean };
const LazyTriggerDetail = lazyPart<TriggerDetailProps>({
  load: () => import("./activity-trigger-detail").then(m => m.TriggerDetail),
  waiting: <Spinner />,
});
