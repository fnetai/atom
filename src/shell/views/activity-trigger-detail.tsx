// AC11: Lazy Trigger detail view extracted from `activity.tsx` so Activity stays within SH4's 96 KiB route budget.

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  activeTrigger,
  refreshVisibleActivityPassive,
  removeTriggerLocal,
  removeTriggerRequest,
  setTriggerPaused,
  type ActivityTriggerItem,
} from "../activity-data";
import { durationSummary, effectiveFiringInfo, scheduleSummary, whySentence } from "../activity-words";
import { go, refocusPending, replacePath, syncDocumentTitle, up } from "../address";
import { stepUpFromGone } from "../address-routes";
import { announce, asShown, plainShown } from "../announce";
import { focusViewTitle, scheduleRefresh } from "../live";
import { activity, activityTitle, me, notice, openFind } from "../state";
import { AlertIcon, Banner, List, LiveBanner, Section, TopBar } from "../ui/components";
import { Row } from "../ui/row";
import { DetailPane } from "../ui/detail-pane";
import { KeyValue } from "../ui/key-value";
import { sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidUntilFully, saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { VIEW_GONE } from "../words";
import { BoltIcon, ClockIcon, isolatedJoin, StatusIcon } from "./activity-shared";

/** AC11: Trigger detail view with schedule/watch metadata, recent runs, pause/resume, and remove controls. */
export function TriggerDetail({ item, split }: { item: ActivityTriggerItem; split: boolean }) {
  const [scrolled, setScrolled] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [pauseError, setPauseError] = useState<string | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removeRetryable, setRemoveRetryable] = useState(true);
  const [removeForbidden, setRemoveForbidden] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const mountedRef = useRef(true);
  const pauseBusyRef = useRef(false);
  const removeBusyRef = useRef(false);
  const triggerId = item.trigger.id;
  const name = item.trigger.name;
  const wide = sideBar.value;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!split) refocusPending();
  }, [split, triggerId]);

  useEffect(() => {
    if (split) return;
    const el = titleRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    obs.observe(el);
    return () => obs.disconnect();
  }, [split, triggerId]);

  // AC11, MK10: when 403 removes primary button, move focus cleanly to the "OK" dismiss button.
  useEffect(() => {
    if (!removeOpen || !removeForbidden) return;
    setTimeout(() => {
      document.querySelector<HTMLElement>("dialog[open] .sheet-cancel")?.focus();
    });
  }, [removeOpen, removeForbidden]);

  const handleTogglePause = async () => {
    if (pauseBusyRef.current) return;
    const nextOff = !item.off;
    pauseBusyRef.current = true;
    setPauseBusy(true);
    setPauseError(null);
    const who = me.value?.id;
    const outcome = await setTriggerPaused(triggerId, nextOff);
    pauseBusyRef.current = false;
    if (!mountedRef.current || !who || me.value?.id !== who) return;
    setPauseBusy(false);

    if (outcome.kind === "signed_out" || outcome.kind === "stale") return;
    if (outcome.kind === "saved") {
      announce(outcome.off ? "Trigger paused." : "Trigger resumed.");
      scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, activity.value.tab, activity.value.id));
      return;
    }
    if (outcome.kind === "gone") {
      activeTrigger.value = null;
      removeTriggerLocal(triggerId);
      stepUpFromGone({ place: "activity", tab: "triggers", id: null }, `/activity/triggers/${encodeURIComponent(triggerId)}`, VIEW_GONE);
      return;
    }
    if (outcome.kind === "forbidden") {
      setPauseError("You may not change this trigger.");
      scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, activity.value.tab, activity.value.id));
      return;
    }
    setPauseError(outcome.text);
  };

  const openRemove = () => {
    setRemoveError(null);
    setRemoveRetryable(true);
    setRemoveForbidden(false);
    setRemoveOpen(true);
  };

  const closeRemove = () => {
    if (removeBusyRef.current) return;
    setRemoveOpen(false);
    setRemoveError(null);
    setRemoveForbidden(false);
  };

  const handleRemove = async () => {
    if (removeBusyRef.current) return;
    removeBusyRef.current = true;
    setRemoveBusy(true);
    setRemoveError(null);
    const who = me.value?.id;
    const outcome = await removeTriggerRequest(triggerId);
    removeBusyRef.current = false;
    if (!mountedRef.current || !who || me.value?.id !== who) return;
    setRemoveBusy(false);

    if (outcome.kind === "signed_out" || outcome.kind === "stale") return;
    if (outcome.kind === "removed") {
      setRemoveOpen(false);
      activeTrigger.value = null;
      removeTriggerLocal(triggerId);
      activity.value = { tab: "triggers", id: null };
      activityTitle.value = null;
      replacePath("/activity/triggers", true);
      syncDocumentTitle();
      announce("Trigger removed.");
      focusViewTitle();
      scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, "triggers", null));
      return;
    }
    if (outcome.kind === "gone") {
      setRemoveOpen(false);
      activeTrigger.value = null;
      removeTriggerLocal(triggerId);
      stepUpFromGone({ place: "activity", tab: "triggers", id: null }, `/activity/triggers/${encodeURIComponent(triggerId)}`, VIEW_GONE);
      return;
    }
    if (outcome.kind === "forbidden") {
      setRemoveForbidden(true);
      setRemoveError("You may not remove this trigger.");
      return;
    }
    setRemoveRetryable(outcome.retryable);
    setRemoveError(outcome.text);
  };

  const statusLabel = item.kind === "invalid" ? "Cannot be used" : item.off ? "Paused" : "On";
  const last = item.last;
  const lastInfo = last ? effectiveFiringInfo(last) : null;
  const lastWhy = last ? whySentence(last.why) : null;
  const recent = item.recent ?? [];

  const hasWatches =
    item.kind === "change" &&
    item.on !== undefined &&
    (item.on.place !== undefined || item.on.kinds.length > 0 || (item.on.types !== undefined && item.on.types.length > 0));

  const watchNodes: ComponentChildren[] = [];
  if (item.on?.place) {
    watchNodes.push(<bdi dir="auto">{plainShown(item.on.place.name)}</bdi>);
  }
  if (item.on?.kinds && item.on.kinds.length > 0) {
    watchNodes.push(isolatedJoin(item.on.kinds.map(k => plainShown(asWords(k)))));
  }
  if (item.on?.types && item.on.types.length > 0) {
    watchNodes.push(isolatedJoin(item.on.types.map(t => plainShown(t))));
  }

  return (
    <>
      {!split ? (
        <TopBar
          title={scrolled ? <bdi dir="auto">{plainShown(name)}</bdi> : ""}
          heading={false}
          quiet={!scrolled}
          back={{ label: "Triggers", onClick: () => up({ place: "activity", tab: "triggers", id: null }, true) }}
          search={!wide ? openFind : undefined}
        />
      ) : null}
      <DetailPane split={split} id={`activity:trigger:${triggerId}`} label={plainShown(name)}>
        <div class="activity-detail">
          {!split ? <LiveBanner /> : null}
          {!split && notice.value ? <Banner tone={notice.value.tone}>{notice.value.text}</Banner> : null}
          <div class="activity-head">
            <p class={`activity-status-line ${item.kind === "invalid" ? "act-tone-danger" : item.off ? "act-tone-soft" : "act-tone-accent"}`}>
              {item.kind === "invalid" ? (
                <span class="act-icon-wrap act-tone-danger" aria-hidden="true">
                  <AlertIcon />
                </span>
              ) : item.kind === "change" ? (
                <BoltIcon muted={item.off} />
              ) : (
                <ClockIcon muted={item.off} />
              )}
              <span>{statusLabel}</span>
            </p>
            {split ? (
              <h2 class="activity-title" tabindex={-1} ref={titleRef}>
                <bdi dir="auto">{plainShown(name)}</bdi>
              </h2>
            ) : (
              <h1 class="activity-title" tabindex={-1} ref={titleRef}>
                <bdi dir="auto">{plainShown(name)}</bdi>
              </h1>
            )}
          </div>

          {last?.missed === true ? <Banner tone="info">Some earlier changes may have been missed.</Banner> : null}

          <KeyValue
            look="rows"
            entries={[
              { key: "status", label: "Status", value: <>{statusLabel}</> },
              item.runs ? { key: "flow", label: "Flow", value: <bdi dir="auto">{plainShown(item.runs.flow)}</bdi> } : null,
              item.runs ? { key: "entry", label: "Package", value: <bdi dir="auto">{plainShown(item.runs.entry)}</bdi> } : null,
              item.runs
                ? {
                    key: "version",
                    label: "Version",
                    value: item.runs.version.trim() === "*" ? <>Latest</> : <bdi dir="auto">{plainShown(item.runs.version)}</bdi>,
                  }
                : null,
              item.kind === "time" && item.schedule ? { key: "schedule", label: "Schedule", value: <>{scheduleSummary(item.schedule)}</> } : null,
              hasWatches
                ? {
                    key: "watches",
                    label: "Watches",
                    under: true,
                    value: (
                      <>
                        {watchNodes.map((node, idx) => (
                          <>
                            {idx > 0 ? " · " : null}
                            {node}
                          </>
                        ))}
                      </>
                    ),
                  }
                : null,
              item.kind === "time" && (item.next !== null || !item.off)
                ? { key: "next", label: "Next run", value: <>{item.next !== null ? saidUntilFully(item.next) : "Not scheduled"}</> }
                : null,
              {
                key: "last",
                label: "Last run",
                under: Boolean(last),
                value:
                  last && lastInfo ? (
                    <>
                      {lastInfo.label}
                      {last.took !== null && last.came !== "waiting" ? ` · ${durationSummary(last.took)}` : null}
                      {` · ${saidWhenFully(last.began)}`}
                      {last.count !== undefined ? ` · ${last.count === 1 ? "1 change" : `${last.count} changes`}` : ""}
                    </>
                  ) : (
                    <>Hasn’t run yet</>
                  ),
              },
              lastWhy !== null || (last?.came === "refused" && (last.status !== undefined || last.name !== undefined))
                ? {
                    key: "reason",
                    label: "Reason",
                    under: true,
                    value:
                      lastWhy !== null ? (
                        <>{lastWhy}</>
                      ) : (
                        <>
                          {last!.status !== undefined ? `HTTP ${last!.status}` : null}
                          {last!.status !== undefined && last!.name ? " · " : null}
                          {last!.name ? <bdi dir="auto">{plainShown(last!.name)}</bdi> : null}
                        </>
                      ),
                  }
                : null,
            ]}
          />

          {pauseError ? <Banner tone="failure">{pauseError}</Banner> : null}

          {item.can_edit === true ? (
            <List label="Trigger actions" inset>
              <Row
                action="accent"
                title={item.off ? "Resume trigger" : "Pause trigger"}
                waiting={pauseBusy}
                disabled={pauseBusy}
                onClick={() => void handleTogglePause()}
              />
            </List>
          ) : null}

          {last?.came === "waiting" && last.run ? (
            <List label="Trigger run" inset>
              <Row
                title="Open run"
                chevron
                onClick={() => go({ place: "activity", tab: "runs", id: last.run! }, { over: plainShown(name) }, true, !split ? "down" : null)}
              />
            </List>
          ) : null}

          {recent.length > 0 ? (
            <Section id="trigger-recent" title="Recent runs">
              <List labelledby="trigger-recent" inset>
                {recent.map((entry, idx) => {
                  const rInfo = effectiveFiringInfo(entry);
                  const parts: string[] = [];
                  if (entry.took !== null && entry.came !== "waiting") parts.push(durationSummary(entry.took));
                  parts.push(saidWhenFully(entry.began));
                  if (entry.count !== undefined) parts.push(entry.count === 1 ? "1 change" : `${entry.count} changes`);
                  const detail = parts.join(" · ");
                  const key = `${entry.began}-${entry.run ?? idx}`;
                  if (entry.came === "waiting" && entry.run) {
                    return (
                      <Row
                        key={key}
                        icon={<StatusIcon kind={rInfo.icon} tone={rInfo.tone} />}
                        title={rInfo.label}
                        detail={detail}
                        chevron
                        onClick={() => go({ place: "activity", tab: "runs", id: entry.run! }, { over: plainShown(name) }, true, !split ? "down" : null)}
                      />
                    );
                  }
                  return (
                    <li key={key} class="row-item trigger-recent-row">
                      <StatusIcon kind={rInfo.icon} tone={rInfo.tone} />
                      <span class="row-text">
                        <span class="row-title">{rInfo.label}</span>
                        <span class="row-detail">{detail}</span>
                      </span>
                    </li>
                  );
                })}
              </List>
            </Section>
          ) : null}

          {item.trigger.openable ? (
            <List label="Trigger in Atoms" inset>
              <Row title="Open trigger in Atoms" chevron onClick={() => go({ place: "atoms", id: triggerId }, {}, true, !split ? "down" : null)} />
            </List>
          ) : null}

          {item.can_delete === true ? (
            <List label="Remove trigger" inset>
              <Row action="danger" title="Remove trigger" onClick={openRemove} />
            </List>
          ) : null}
        </div>
      </DetailPane>

      {removeOpen ? (
        <Sheet
          title={`Remove “${asShown(name)}”?`}
          label={`Remove ${plainShown(name)}?`}
          shown
          focus="cancel"
          cancel={removeForbidden ? "OK" : "Keep trigger"}
          primary={
            removeForbidden
              ? undefined
              : {
                  label: removeError && removeRetryable ? "Try again" : "Remove trigger",
                  danger: true,
                  busy: removeBusy,
                  onClick: () => void handleRemove(),
                }
          }
          note={
            removeError ? (
              <p class="sheet-line failure" role="alert">
                {removeError}
              </p>
            ) : undefined
          }
          onClose={closeRemove}
        >
          <p class="sheet-words">
            This trigger will stop running and be removed permanently. Any runs already in progress will stop. You can’t undo this.
          </p>
        </Sheet>
      ) : null}
    </>
  );
}
