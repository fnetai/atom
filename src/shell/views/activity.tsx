// AC8 to AC12 (the-activity.md): Activity place (`/activity`, `/activity/runs/<id>`,
// `/activity/triggers`, `/activity/triggers/<id>`, `/activity/processes`).
// Lazily loaded so Home stays within SH4's 150 KiB budget.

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
import { canGoBackTo, go, refocusPending, replacePath, syncDocumentTitle, up } from "../address";
import { plainShown } from "../announce";
import { lazyPart } from "../lazy-part";
import { focusViewTitle, onLiveNotice, onLiveReconnect, scheduleRefresh, useListFocus } from "../live";
import { putBack } from "../panes-back";
import { activity, activityTitle, me, notice, openFind, scrollTo, tries, type ActivityTab } from "../state";
import {
  AlertIcon,
  Banner,
  Button,
  IconButton,
  List,
  LiveBanner,
  Pane,
  Section,
  TopBar,
  Waiting as Spinner,
} from "../ui/components";
import { Empty, EmptyView } from "../ui/empty-view";
import { columns, sideBar } from "../ui/layout";
import { Row } from "../ui/row";
import { ListSplit } from "../ui/split";
import { SegmentedControl, type SegmentOption } from "../ui/segmented";
import { Sheet } from "../ui/sheet";
import { saidWhen } from "../when";
import { saidUntilFully } from "../when-fully";
import { BoltIcon, ClockIcon, StatusIcon, triggerBackFromState } from "./activity-shared";

function FilterIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 6h16M7 12h10M10 18h4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

/** AC10: single run row (semantic icon, sanitized title, plain-English state + time, chevron). */
function RunRow({ item, active, onClick }: { item: ActivityRunItem; active?: boolean; onClick: () => void }) {
  const info = runStateInfo(item.state);
  const when = runRowTime(item);
  return (
    <Row
      liveId={item.run.id}
      icon={<StatusIcon kind={info.icon} tone={info.tone} />}
      title={<bdi dir="auto">{plainShown(runTitle(item))}</bdi>}
      detail={when ? `${info.label} · ${when}` : info.label}
      state={active ? "focus" : undefined}
      chevron
      onClick={onClick}
    />
  );
}

/** AC11: single trigger row (schedule/change/invalid icon, sanitized name, single metadata line, chevron). */
function TriggerRow({ item, active, onClick }: { item: ActivityTriggerItem; active?: boolean; onClick: () => void }) {
  const icon =
    item.kind === "invalid" ? (
      <span class="act-icon-wrap act-tone-danger" aria-hidden="true">
        <AlertIcon />
      </span>
    ) : item.kind === "change" ? (
      <BoltIcon muted={item.off} />
    ) : (
      <ClockIcon muted={item.off} />
    );

  let detail: string;
  if (item.kind === "invalid") {
    detail = "Trigger setting cannot be used";
  } else {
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
    detail = `${how} · ${outcome}`;
  }

  return (
    <Row
      liveId={item.trigger.id}
      icon={icon}
      title={<bdi dir="auto">{plainShown(item.trigger.name)}</bdi>}
      detail={detail}
      state={active ? "focus" : undefined}
      chevron
      onClick={onClick}
    />
  );
}

/** AC8 to AC12: Activity place view. */
export default function ActivityView() {
  const { tab, id: openId } = activity.value;
  const filter = runsFilter.value;
  const wide = sideBar.value;
  const split = columns.value;
  const banner = notice.value;
  const retryCount = tries.value;

  const listRef = useRef<HTMLDivElement>(null);
  const prevRetryRef = useRef(retryCount);
  const [filterOpen, setFilterOpen] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // Cancel any in-flight detail/process requests when leaving Activity altogether.
  useEffect(() => {
    return () => {
      cancelRunDetailLoad();
      cancelTriggerDetailLoad();
      cancelProcessesLoad();
      cancelAgentDetailLoad();
    };
  }, []);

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

  // Fetch open run/trigger/agent detail whenever `tab` or `openId` changes.
  useEffect(() => {
    if (tab === "runs") void LazyRunDetail.preload();
    if (tab === "runs" && openId !== null) {
      if (activeRun.value?.run.id !== openId) activeRun.value = null;
      void loadRunDetail(openId);
    } else {
      cancelRunDetailLoad();
      activeRun.value = null;
      activeRunError.value = null;
      activeRunLoading.value = false;
    }
    if (tab === "triggers") void LazyTriggerDetail.preload();
    if (tab === "triggers" && openId !== null) {
      if (activeTrigger.value?.trigger.id !== openId) activeTrigger.value = null;
      void loadTriggerDetail(openId);
    } else {
      cancelTriggerDetailLoad();
      activeTrigger.value = null;
      activeTriggerError.value = null;
      activeTriggerLoading.value = false;
    }
    if (tab === "agents" && openId !== null) {
      if (activeAgentActivity.value?.agent.id !== openId) activeAgentActivity.value = null;
      void loadActivityAgentDetail(openId);
    } else {
      cancelAgentDetailLoad();
      activeAgentActivity.value = null;
      activeAgentActivityError.value = null;
      activeAgentActivityLoading.value = false;
    }
  }, [tab, openId, retryCount]);

  // UX5, UX20: restore saved per-pane / page scroll positions on Back once the visible list has rendered.
  const listSettled =
    tab === "runs"
      ? runsList.value !== null
      : tab === "triggers"
        ? triggersList.value !== null
        : tab === "agents"
          ? activityAgentsList.value !== null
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

  const selectSegment = (next: ActivityTab) => {
    if (next === tab) return;
    go({ place: "activity", tab: next, id: null }, {}, false);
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

  // Stack detail views (pane narrower than 62.5 rem, scope bar omitted per AC9).
  if (!split && tab === "runs" && openId !== null) {
    if (activeRun.value !== null && activeRun.value.run.id === openId) {
      return (
        <div class="activity-view">
          <LazyRunDetail key={openId} run={activeRun.value} split={false} />
        </div>
      );
    }
    const triggerBack = triggerBackFromState(false);
    const backLabel = triggerBack ?? "Activity";
    return (
      <div class="activity-view">
        <TopBar
          title="Activity"
          heading={activeRunError.value !== null}
          back={{
            label: backLabel,
            onClick: () => {
              if (triggerBack !== null) history.back();
              else up({ place: "activity", tab: "runs", id: null }, true);
            },
          }}
          search={!wide ? openFind : undefined}
        />
        <Pane id={`activity:run:${openId}`} label="Activity" main print>
          {activeRunError.value ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadRunDetail(openId) }}>
              {activeRunError.value}
            </Banner>
          ) : (
            <Spinner />
          )}
        </Pane>
      </div>
    );
  }

  if (!split && tab === "triggers" && openId !== null) {
    if (activeTrigger.value !== null && activeTrigger.value.trigger.id === openId) {
      return (
        <div class="activity-view">
          <LazyTriggerDetail key={openId} item={activeTrigger.value} split={false} />
        </div>
      );
    }
    return (
      <div class="activity-view">
        <TopBar
          title="Triggers"
          heading={activeTriggerError.value !== null}
          back={{ label: "Triggers", onClick: () => up({ place: "activity", tab: "triggers", id: null }, true) }}
          search={!wide ? openFind : undefined}
        />
        <Pane id={`activity:trigger:${openId}`} label="Triggers" main print>
          {activeTriggerError.value ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadTriggerDetail(openId) }}>
              {activeTriggerError.value}
            </Banner>
          ) : (
            <Spinner />
          )}
        </Pane>
      </div>
    );
  }

  if (!split && tab === "agents" && openId !== null) {
    return (
      <div class="activity-view">
        <TopBar
          title="Agents"
          heading={activeAgentActivityError.value !== null}
          back={{ label: "Agents", onClick: () => up({ place: "activity", tab: "agents", id: null }, true) }}
          search={!wide ? openFind : undefined}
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
      <Button kind="quiet" label={fWords.aria} onClick={() => setFilterOpen(true)}>
        Filter
      </Button>
    ) : (
      <IconButton label={fWords.aria} onClick={() => setFilterOpen(true)}>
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

  const header = (
    <div class="activity-sticky">
      <TopBar title="Activity" lead={split} back={phoneTopBack} actions={filterControl} search={!wide ? openFind : undefined} />
      {showScopeBar ? (
        <div class={split ? "activity-scope lead" : "activity-scope"}>
          <SegmentedControl label="Activity sections" options={segments} value={tab} onChange={selectSegment} />
        </div>
      ) : null}
    </div>
  );

  // Render Runs segment body.
  const renderRunsContent = () => {
    const list = runsList.value;
    const err = runsError.value;
    const next = runsNext.value;
    const open = activeRun.value !== null && activeRun.value.run.id === openId ? activeRun.value : null;

    const filterBar =
      filter !== "all" ? (
        <div class="activity-filter-bar">
          <span>{fWords.bar}</span>
          <button type="button" class="section-action" onClick={() => applyFilter("all")}>
            Show all
          </button>
        </div>
      ) : null;

    const renderListItems = (inset: boolean) => {
      const items = list!;
      if (filter === "all") {
        const activeItems = items.filter(r => isRunActive(r.state));
        const recentItems = items.filter(r => !isRunActive(r.state));
        return (
          <>
            {activeItems.length > 0 ? (
              <Section id="runs-in-progress" title="In progress">
                <List labelledby="runs-in-progress" inset={inset}>
                  {activeItems.map(item => (
                    <RunRow
                      key={item.run.id}
                      item={item}
                      active={split && openId === item.run.id}
                      onClick={() => go({ place: "activity", tab: "runs", id: item.run.id }, {}, !split, !split ? "down" : null)}
                    />
                  ))}
                </List>
              </Section>
            ) : null}
            {recentItems.length > 0 ? (
              <Section id="runs-recent" title="Recent">
                <List labelledby="runs-recent" inset={inset}>
                  {recentItems.map(item => (
                    <RunRow
                      key={item.run.id}
                      item={item}
                      active={split && openId === item.run.id}
                      onClick={() => go({ place: "activity", tab: "runs", id: item.run.id }, {}, !split, !split ? "down" : null)}
                    />
                  ))}
                </List>
              </Section>
            ) : null}
          </>
        );
      }
      return (
        <>
          {filterBar}
          <List label="Runs" inset={inset}>
            {items.map(item => (
              <RunRow
                key={item.run.id}
                item={item}
                active={split && openId === item.run.id}
                onClick={() => go({ place: "activity", tab: "runs", id: item.run.id }, {}, !split, !split ? "down" : null)}
              />
            ))}
          </List>
        </>
      );
    };

    const loadMoreBlock =
      next !== null ? (
        <div class="activity-more">
          {moreError ? <Banner tone="failure">{moreError}</Banner> : null}
          <Button kind="plain" busy={loadingMore} onClick={() => void handleLoadMoreRuns()}>
            Load more
          </Button>
        </div>
      ) : null;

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

    if (split) {
      const bothFailed = list === null && err !== null && open === null && activeRunError.value !== null;
      const emptyWhole = list !== null && list.length === 0 && openId === null;
      return (
        <>
          <LiveBanner />
          {banner ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
          {bothFailed ? (
            <Pane id="activity:runs" label="Runs" main print>
              <div class="activity-stack">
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
              </div>
            </Pane>
          ) : list === null && err === null && openId === null ? (
            <Spinner />
          ) : list === null && err !== null && openId === null ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadRuns(filter) }}>
              {err}
            </Banner>
          ) : emptyWhole ? (
            <Pane id="activity:runs" label="Runs" main print>
              {emptyView}
            </Pane>
          ) : (
            <ListSplit
              controlsId="activity:runs:list"
              class="activity-split"
              print={open === null}
              pane={
                <Pane id="activity:runs:list" label="Runs" main print={open === null} class="activity-list-pane" paneRef={listRef}>
                  {list === null && err === null ? (
                    <Spinner />
                  ) : list === null && err !== null ? (
                    <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadRuns(filter) }}>
                      {err}
                    </Banner>
                  ) : list!.length === 0 ? (
                    <>
                      {filterBar}
                      <Empty>No runs match this filter.</Empty>
                    </>
                  ) : (
                    renderListItems(false)
                  )}
                  {loadMoreBlock}
                </Pane>
              }
            >
              <Pane id="activity:runs:detail" label={open ? plainShown(runTitle(open)) : "Run details"} print={open !== null} class="activity-detail-pane">
                {open ? (
                  <LazyRunDetail key={open.run.id} run={open} split />
                ) : activeRunLoading.value ? (
                  <Spinner />
                ) : activeRunError.value ? (
                  <div class="activity-detail">
                    <Banner tone="failure" action={{ label: "Try again", onClick: () => openId && void loadRunDetail(openId) }}>
                      {activeRunError.value}
                    </Banner>
                  </div>
                ) : (
                  <EmptyView sign="activity" title="Nothing chosen">
                    Choose a run to inspect it here.
                  </EmptyView>
                )}
              </Pane>
            </ListSplit>
          )}
        </>
      );
    }

    return (
      <Pane id="activity:runs" label="Runs" main print>
        <LiveBanner />
        {banner ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
        {list === null && err === null ? (
          <Spinner />
        ) : list === null && err !== null ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadRuns(filter) }}>
            {err}
          </Banner>
        ) : list!.length === 0 ? (
          emptyView
        ) : (
          <div class="activity-stack" ref={listRef}>
            {renderListItems(true)}
            {loadMoreBlock}
          </div>
        )}
      </Pane>
    );
  };

  // Render Triggers segment body.
  const renderTriggersContent = () => {
    const list = triggersList.value;
    const err = triggersError.value;
    const next = triggersNext.value;
    const open = activeTrigger.value !== null && activeTrigger.value.trigger.id === openId ? activeTrigger.value : null;

    const loadMoreBlock =
      next !== null ? (
        <div class="activity-more">
          {moreError ? <Banner tone="failure">{moreError}</Banner> : null}
          <Button kind="plain" busy={loadingMore} onClick={() => void handleLoadMoreTriggers()}>
            Load more
          </Button>
        </div>
      ) : null;

    const emptyView = (
      <EmptyView sign="activity" title="No triggers">
        Scheduled and change triggers you can see will appear here.
      </EmptyView>
    );

    if (split) {
      const bothFailed = list === null && err !== null && open === null && activeTriggerError.value !== null;
      const emptyWhole = list !== null && list.length === 0 && openId === null;
      return (
        <>
          <LiveBanner />
          {banner ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
          {bothFailed ? (
            <Pane id="activity:triggers" label="Triggers" main print>
              <div class="activity-stack">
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
              </div>
            </Pane>
          ) : list === null && err === null && openId === null ? (
            <Spinner />
          ) : list === null && err !== null && openId === null ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadTriggers() }}>
              {err}
            </Banner>
          ) : emptyWhole ? (
            <Pane id="activity:triggers" label="Triggers" main print>
              {emptyView}
            </Pane>
          ) : (
            <ListSplit
              controlsId="activity:triggers:list"
              class="activity-split"
              print={open === null}
              pane={
                <Pane id="activity:triggers:list" label="Triggers" main print={open === null} class="activity-list-pane" paneRef={listRef}>
                  {list === null && err === null ? (
                    <Spinner />
                  ) : list === null && err !== null ? (
                    <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadTriggers() }}>
                      {err}
                    </Banner>
                  ) : list!.length === 0 ? (
                    <Empty>No triggers.</Empty>
                  ) : (
                    <List label="Triggers">
                      {list!.map(item => (
                        <TriggerRow
                          key={item.trigger.id}
                          item={item}
                          active={openId === item.trigger.id}
                          onClick={() => go({ place: "activity", tab: "triggers", id: item.trigger.id }, {}, false)}
                        />
                      ))}
                    </List>
                  )}
                  {loadMoreBlock}
                </Pane>
              }
            >
              <Pane id="activity:triggers:detail" label={open ? plainShown(open.trigger.name) : "Trigger details"} print={open !== null} class="activity-detail-pane">
                {open ? (
                  <LazyTriggerDetail key={open.trigger.id} item={open} split />
                ) : activeTriggerLoading.value ? (
                  <Spinner />
                ) : activeTriggerError.value ? (
                  <div class="activity-detail">
                    <Banner tone="failure" action={{ label: "Try again", onClick: () => openId && void loadTriggerDetail(openId) }}>
                      {activeTriggerError.value}
                    </Banner>
                  </div>
                ) : (
                  <EmptyView sign="activity" title="Nothing chosen">
                    Choose a trigger to inspect it here.
                  </EmptyView>
                )}
              </Pane>
            </ListSplit>
          )}
        </>
      );
    }

    return (
      <Pane id="activity:triggers" label="Triggers" main print>
        <LiveBanner />
        {banner ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
        {list === null && err === null ? (
          <Spinner />
        ) : list === null && err !== null ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadTriggers() }}>
            {err}
          </Banner>
        ) : list!.length === 0 ? (
          emptyView
        ) : (
          <div class="activity-stack" ref={listRef}>
            <List label="Triggers" inset>
              {list!.map(item => (
                <TriggerRow
                  key={item.trigger.id}
                  item={item}
                  onClick={() => go({ place: "activity", tab: "triggers", id: item.trigger.id }, {}, true, "down")}
                />
              ))}
            </List>
            {loadMoreBlock}
          </div>
        )}
      </Pane>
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
            ? <LazyActivityAgents split={split} openId={openId} listRef={listRef} />
            : tab === "processes"
              ? renderProcessesContent()
              : renderRunsContent()}
      </div>
      {filterOpen ? (
        <Sheet title="Show runs" shown cancel="Cancel" onClose={() => setFilterOpen(false)}>
          <List label="Show runs" inset>
            <Row title="All runs" checked={filter === "all"} onClick={() => applyFilter("all")} />
            <Row title="Active" checked={filter === "active"} onClick={() => applyFilter("active")} />
            <Row title="Problems" checked={filter === "problems"} onClick={() => applyFilter("problems")} />
          </List>
        </Sheet>
      ) : null}
    </div>
  );
}

type AgentsPanelProps = { split: boolean; openId: string | null; listRef: RefObject<HTMLDivElement | null> };
const LazyActivityAgents = lazyPart<AgentsPanelProps>({
  load: () => import("./activity-agents").then(m => m.ActivityAgentsPanel),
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
  frame: (content, { run, split }) => {
    if (split) return content;
    const tb = triggerBackFromState(false);
    return (
      <>
        <TopBar
          title=""
          heading={false}
          quiet
          back={{
            label: tb ?? "Activity",
            onClick: () => {
              if (tb !== null) history.back();
              else up({ place: "activity", tab: "runs", id: null }, true);
            },
          }}
          search={!sideBar.value ? openFind : undefined}
        />
        <Pane id={`activity:run:${run.run.id}`} label="Activity" main print>
          {content}
        </Pane>
      </>
    );
  },
});

type TriggerDetailProps = { item: ActivityTriggerItem; split: boolean };
const LazyTriggerDetail = lazyPart<TriggerDetailProps>({
  load: () => import("./activity-trigger-detail").then(m => m.TriggerDetail),
  waiting: <Spinner />,
  frame: (content, { item, split }) =>
    split ? (
      content
    ) : (
      <>
        <TopBar
          title="Triggers"
          back={{ label: "Triggers", onClick: () => up({ place: "activity", tab: "triggers", id: null }, true) }}
          search={!sideBar.value ? openFind : undefined}
        />
        <Pane id={`activity:trigger:${item.trigger.id}`} label="Triggers" main print>
          {content}
        </Pane>
      </>
    ),
});
