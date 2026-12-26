// AC8 to AC12 (the-activity.md): Activity place (`/activity`, `/activity/runs/<id>`,
// `/activity/triggers`, `/activity/triggers/<id>`, `/activity/processes`).
// Lazily loaded so Home stays within SH4's 150 KiB budget.

import type { ComponentChildren, ComponentType, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  activeAgentActivity,
  activeAgentActivityError,
  activeAgentActivityLoading,
  activityAgentsList,
  applyCancelledLocal,
  activeRun,
  activeRunError,
  activeRunLoading,
  activeTrigger,
  activeTriggerError,
  activeTriggerLoading,
  cancelAgentDetailLoad,
  cancelProcessesLoad,
  cancelRunDetailLoad,
  cancelRunRequest,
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
  markRunEndedLocal,
  nonAdminNoTriggers,
  processesData,
  processesError,
  refreshVisibleActivityPassive,
  removeRunLocal,
  removeTriggerLocal,
  removeTriggerRequest,
  runsError,
  runsFilter,
  runsList,
  runsNext,
  setOnRunEndedLive,
  setTriggerPaused,
  triggersError,
  triggersList,
  triggersNext,
  type ActivityPayloadPreview,
  type ActivityRunInput,
  type ActivityRunItem,
  type ActivityRunResult,
  type ActivityTriggerItem,
  type RunsFilter,
} from "../activity-data";
import {
  durationSummary,
  effectiveFiringInfo,
  filterWords,
  isRunActive,
  processSourceHeadline,
  RUN_ALREADY_ENDED,
  RUN_CANCELLED_ANNOUNCEMENT,
  runRowTime,
  runStateInfo,
  runTitle,
  scheduleSummary,
  stepSummary,
  whySentence,
  type StatusIconKind,
  type Tone,
} from "../activity-words";
import { escapeWireJson } from "../../shared/shown";
import { canGoBackTo, go, refocusPending, replacePath, syncDocumentTitle, up } from "../address";
import { stepUpFromGone } from "../address-routes";
import { announce, asShown, plainShown } from "../announce";
import { NETWORK_FAILED } from "../common-words";
import { focusViewTitle, onLiveNotice, onLiveReconnect, scheduleRefresh, useListFocus } from "../live";
import { putBack } from "../panes-back";
import { activity, activityTitle, me, notice, openFind, scrollTo, tries, type ActivityTab } from "../state";
import {
  AlertIcon,
  Banner,
  Button,
  Chevron,
  Empty,
  IconButton,
  List,
  LiveBanner,
  Pane,
  Row,
  Section,
  TopBar,
  Waiting as Spinner,
  WaitingIcon,
} from "../ui/components";
import { EmptyView } from "../ui/empty-view";
import { columns, sideBar } from "../ui/layout";
import { SegmentedControl, type SegmentOption } from "../ui/segmented";
import { Sheet } from "../ui/sheet";
import { saidWhen } from "../when";
import { saidUntilFully, saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { VIEW_GONE } from "../words";

function FilterIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 6h16M7 12h10M10 18h4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </svg>
  );
}

function ClockIcon({ muted }: { muted?: boolean }) {
  return (
    <svg class={muted ? "icon act-tone-soft" : "icon act-tone-accent"} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M12 7.5v4.5l3 2" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function BoltIcon({ muted }: { muted?: boolean }) {
  return (
    <svg class={muted ? "icon act-tone-soft" : "icon act-tone-accent"} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M13 3.5L6.5 13h5l-1 7.5L17.5 11h-5z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
    </svg>
  );
}

function StatusIcon({ kind, tone }: { kind: StatusIconKind; tone: Tone }) {
  const cls = `icon act-tone-${tone}`;
  if (kind === "problem") {
    return (
      <span class={`act-icon-wrap act-tone-${tone}`} aria-hidden="true">
        <AlertIcon />
      </span>
    );
  }
  if (kind === "waiting") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
        <path d="M12 7.5v4.5l3 1.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (kind === "finished") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
        <path d="M8.5 12.5l2.5 2.5 4.5-5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (kind === "cancelled") {
    return (
      <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
        <path d="M9 9l6 6M15 9l-6 6" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      </svg>
    );
  }
  return (
    <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M10 8.5l5.5 3.5-5.5 3.5z" fill="currentColor" />
    </svg>
  );
}

function DetailPane({ split, id, label, children }: { split: boolean; id: string; label: string; children: ComponentChildren }) {
  return split ? (
    <>{children}</>
  ) : (
    <Pane key={id} id={id} label={label} main print>
      {children}
    </Pane>
  );
}

/** Joins untrusted strings where each item is isolated individually in `<bdi dir="auto">` (MK13). */
function isolatedJoin(items: readonly string[], sep = ", "): ComponentChildren {
  return items.map((text, idx) => (
    <>
      {idx > 0 ? sep : null}
      <bdi dir="auto">{text}</bdi>
    </>
  ));
}

/** Reads sanitized Trigger back label from `history.state.over` when pushed from Trigger detail. */
function triggerBackFromState(split: boolean): string | null {
  if (split) return null;
  const stepState = history.state as { from?: string; over?: string } | null;
  if (
    typeof stepState?.from === "string" &&
    stepState.from.startsWith("/activity/triggers/") &&
    typeof stepState.over === "string" &&
    stepState.over !== "" &&
    canGoBackTo(stepState.from)
  ) {
    return plainShown(stepState.over);
  }
  return null;
}

/** AC10: Run detail view with Waiting handoff and cooperative Cancel run confirmation sheet. */
function formatPayloadJson(value: unknown): string {
  const raw = JSON.stringify(value, null, 2) ?? "null";
  return escapeWireJson(raw).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function isEmptyInputPreview(preview?: ActivityPayloadPreview): boolean {
  if (preview === undefined) return true;
  if (preview.truncated === true || preview.redacted === true) return false;
  if (preview.value === undefined) return true;
  if (typeof preview.value === "object" && preview.value !== null && !Array.isArray(preview.value)) {
    return Object.keys(preview.value).length === 0;
  }
  return false;
}

function payloadNoteText(preview: Pick<ActivityPayloadPreview, "truncated" | "redacted">): string | null {
  if (preview.truncated && preview.redacted) return "Showing a shortened preview. Sensitive fields hidden.";
  if (preview.truncated) return "Showing a shortened preview.";
  if (preview.redacted) return "Sensitive fields hidden.";
  return null;
}

function runChangeVerb(kind: string): ComponentChildren {
  if (kind === "created") return "Created";
  if (kind === "updated") return "Changed";
  if (kind === "moved") return "Moved";
  if (kind === "removed" || kind === "deleted") return "Deleted";
  return <bdi dir="auto">{plainShown(asWords(kind))}</bdi>;
}

function PayloadPreviewBlock({ preview, label }: { preview: ActivityPayloadPreview; label: string }) {
  const note = payloadNoteText(preview);
  return (
    <>
      <pre class="run-payload-code" dir="ltr" tabIndex={0} aria-label={label}>
        {formatPayloadJson(preview.value)}
      </pre>
      {note ? <p class="run-payload-note">{note}</p> : null}
    </>
  );
}

function RunInputSection({ input, split }: { input: ActivityRunInput; split: boolean }) {
  const hasRequest = input.request !== undefined;
  const hasQuery = hasRequest && !isEmptyInputPreview(input.request!.query);
  const hasTrigger = input.trigger !== undefined;
  const hasParams = !isEmptyInputPreview(input.params);
  const hasMessage = input.message !== undefined;
  if (!(hasRequest || hasTrigger || hasParams || hasMessage)) return null;

  const SectionHeading = split ? "h3" : "h2";
  const req = input.request;
  const trig = input.trigger;
  const msg = input.message;

  return (
    <section class="section" aria-labelledby="activity-run-input">
      <div class="section-head">
        <SectionHeading id="activity-run-input" class="section-heading">
          Input
        </SectionHeading>
      </div>
      <div class="run-payload-card">
        {req ? (
          <>
            <div class="run-payload-row">
              <div class="run-payload-row-head">
                <p class="run-payload-label">Request</p>
                <span class="run-payload-mono-line" dir="ltr">
                  <bdi dir="auto">{plainShown(req.method)}</bdi>{" "}
                  <bdi dir="auto">{plainShown(req.path)}</bdi>
                </span>
              </div>
            </div>
            {hasQuery ? (
              <div class="run-payload-block">
                <p class="run-payload-label">Query</p>
                <PayloadPreviewBlock preview={req.query!} label="Query JSON" />
              </div>
            ) : null}
          </>
        ) : null}

        {trig ? (
          trig.kind === "time" ? (
            <div class="run-payload-row">
              <div class="run-payload-row-head">
                <p class="run-payload-label">Scheduled for</p>
                <p class="run-payload-value">
                  {Number.isNaN(Date.parse(trig.due)) ? <bdi dir="auto">{plainShown(trig.due)}</bdi> : saidWhenFully(trig.due)}
                </p>
              </div>
            </div>
          ) : (
            <div class="run-payload-block">
              <div class="run-payload-row-head">
                <p class="run-payload-label">Changes</p>
                <p class="run-payload-value">{trig.count === 1 ? "1 change" : `${trig.count} changes`}</p>
              </div>
              {trig.missed ? <p class="run-payload-note">Some earlier changes may have been missed.</p> : null}
              {trig.changes && trig.changes.length > 0 ? (
                <ul class="run-change-list" aria-label="Trigger changes">
                  {trig.changes.map((ch, idx) => (
                    <li key={`${idx}-${ch.at}-${ch.atom?.id ?? ""}`} class="run-change-item">
                      <span>
                        {runChangeVerb(ch.kind)}{" "}
                        {ch.atom ? <bdi dir="auto">{plainShown(ch.atom.name)}</bdi> : "an atom you can’t see"}
                      </span>
                      <span class="run-change-time">
                        {Number.isNaN(Date.parse(ch.at)) ? <bdi dir="auto">{plainShown(ch.at)}</bdi> : saidWhenFully(ch.at)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {trig.truncated || (trig.changes && trig.count > trig.changes.length) ? (
                <p class="run-payload-note">Showing a shortened preview.</p>
              ) : null}
            </div>
          )
        ) : null}

        {hasParams ? (
          <div class="run-payload-block">
            <p class="run-payload-label">Parameters</p>
            <PayloadPreviewBlock preview={input.params!} label="Parameters JSON" />
          </div>
        ) : null}

        {msg ? (
          <div class="run-payload-block">
            <div class="run-payload-row-head">
              <p class="run-payload-label">Message</p>
              <p class="run-payload-value">
                <bdi dir="auto">{plainShown(msg.name)}</bdi>
                {" · "}
                <span class="run-change-time">
                  {Number.isNaN(Date.parse(msg.at)) ? <bdi dir="auto">{plainShown(msg.at)}</bdi> : saidWhenFully(msg.at)}
                </span>
              </p>
            </div>
            {!isEmptyInputPreview(msg.data) ? <PayloadPreviewBlock preview={msg.data!} label="Message data JSON" /> : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function RunResultSection({ result, split }: { result: ActivityRunResult; split: boolean }) {
  const SectionHeading = split ? "h3" : "h2";
  return (
    <section class="section" aria-labelledby="activity-run-result">
      <div class="section-head">
        <SectionHeading id="activity-run-result" class="section-heading">
          Result
        </SectionHeading>
      </div>
      <div class="run-payload-card">
        {"empty" in result ? (
          <p class="run-payload-empty">Returned nothing.</p>
        ) : (
          <div class="run-payload-block">
            <PayloadPreviewBlock preview={result} label="Result JSON" />
          </div>
        )}
      </div>
    </section>
  );
}

function RunDetail({ run, split }: { run: ActivityRunItem; split: boolean }) {
  const [scrolled, setScrolled] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelRetryable, setCancelRetryable] = useState(true);
  const [cancelForbidden, setCancelForbidden] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  const runId = run.run.id;
  const title = runTitle(run);
  const info = runStateInfo(run.state);
  const wide = sideBar.value;

  useEffect(() => {
    mountedRef.current = true;
    // UX4, AC10: focus the mounted stack `<h1 class="activity-title">` once async detail finishes loading.
    if (!split) refocusPending();
    return () => {
      mountedRef.current = false;
    };
  }, [split, runId]);

  // Stack quiet TopBar switches to non-heading <span> once heading scrolls out of view (AC10, UX12).
  useEffect(() => {
    if (split) return;
    const el = titleRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    obs.observe(el);
    return () => obs.disconnect();
  }, [split, runId]);

  // AC12, MK11: close Cancel sheet calmly if the run ends live while POST /cancel is NOT in flight.
  useEffect(() => {
    if (!cancelOpen) {
      setOnRunEndedLive(null);
      return;
    }
    setOnRunEndedLive(endedId => {
      if (endedId !== runId || busyRef.current) return;
      setCancelOpen(false);
      setCancelError(null);
      setCancelForbidden(false);
      notice.value = { text: RUN_ALREADY_ENDED, tone: "info" };
      setTimeout(() => titleRef.current?.focus({ preventScroll: true }));
    });
    return () => setOnRunEndedLive(null);
  }, [cancelOpen, runId]);

  // AC10, MK10: when 403 removes primary button, move focus cleanly to the "OK" dismiss button.
  useEffect(() => {
    if (!cancelOpen || !cancelForbidden) return;
    setTimeout(() => {
      document.querySelector<HTMLElement>("dialog[open] .sheet-cancel")?.focus();
    });
  }, [cancelOpen, cancelForbidden]);

  const openCancel = () => {
    setCancelError(null);
    setCancelRetryable(true);
    setCancelForbidden(false);
    setCancelOpen(true);
  };

  const closeCancel = () => {
    if (busyRef.current) return;
    setCancelOpen(false);
    setCancelError(null);
    setCancelForbidden(false);
  };

  const handleCancel = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setCancelBusy(true);
    setCancelError(null);
    const who = me.value?.id;
    const outcome = await cancelRunRequest(runId);
    busyRef.current = false;
    if (!mountedRef.current || !who || me.value?.id !== who) return;
    setCancelBusy(false);

    if (outcome.kind === "signed_out" || outcome.kind === "stale") return;

    if (outcome.kind === "cancelled") {
      // AC10, MK9: update run state immediately before unmounting sheet so "Cancel run" is gone and focus lands on heading.
      applyCancelledLocal(runId, outcome.over);
      setCancelOpen(false);
      announce(RUN_CANCELLED_ANNOUNCEMENT);
      setTimeout(() => titleRef.current?.focus({ preventScroll: true }));
      scheduleRefresh("activity", () => refreshVisibleActivityPassive(who, activity.value.tab, activity.value.id));
      return;
    }

    if (outcome.kind === "already_over") {
      markRunEndedLocal(runId);
      setCancelOpen(false);
      notice.value = { text: RUN_ALREADY_ENDED, tone: "info" };
      setTimeout(() => titleRef.current?.focus({ preventScroll: true }));
      void refreshVisibleActivityPassive(who, activity.value.tab, activity.value.id);
      return;
    }

    if (outcome.kind === "gone") {
      setCancelOpen(false);
      activeRun.value = null;
      removeRunLocal(runId);
      stepUpFromGone({ place: "activity", tab: "runs", id: null }, `/activity/runs/${encodeURIComponent(runId)}`, VIEW_GONE);
      return;
    }

    if (outcome.kind === "forbidden") {
      setCancelForbidden(true);
      setCancelError("You may not cancel this run.");
      return;
    }

    setCancelRetryable(outcome.retryable);
    setCancelError(outcome.text);
  };

  const triggerBack = triggerBackFromState(split);

  const goBack = () => {
    if (triggerBack !== null) {
      history.back();
      return;
    }
    up({ place: "activity", tab: "runs", id: null }, !split);
  };

  const whyText = whySentence(run.why);
  const waitUntil = run.state === "waiting" ? (run.waits?.until ?? run.until) : undefined;
  const waitForList = run.state === "waiting" && run.waits?.for && run.waits.for.length > 0 ? run.waits.for.map(n => plainShown(asWords(n))) : null;

  return (
    <>
      {!split ? (
        <TopBar
          title={scrolled ? <bdi dir="auto">{plainShown(title)}</bdi> : ""}
          heading={false}
          quiet={!scrolled}
          back={{ label: triggerBack ?? "Activity", onClick: goBack }}
          search={!wide ? openFind : undefined}
        />
      ) : null}
      <DetailPane split={split} id={`activity:run:${runId}`} label={plainShown(title)}>
        <div class="activity-detail">
          {!split ? <LiveBanner /> : null}
          {!split && notice.value ? <Banner tone={notice.value.tone}>{notice.value.text}</Banner> : null}
          <div class="activity-head">
            <p class={`activity-status-line act-tone-${info.tone}`}>
              <StatusIcon kind={info.icon} tone={info.tone} />
              <span>{info.label}</span>
            </p>
            <p class="activity-timing">
              Started {saidWhenFully(run.began)}
              {run.over ? ` · Ended ${saidWhenFully(run.over)}` : ` · Updated ${saidWhenFully(run.updated)}`}
            </p>
            {split ? (
              <h2 class="activity-title" tabindex={-1} ref={titleRef}>
                <bdi dir="auto">{plainShown(title)}</bdi>
              </h2>
            ) : (
              <h1 class="activity-title" tabindex={-1} ref={titleRef}>
                <bdi dir="auto">{plainShown(title)}</bdi>
              </h1>
            )}
          </div>

          {run.waiting_for_you === true ? (
            <List label="Waiting handoff" inset>
              <Row
                icon={<WaitingIcon kind />}
                title="Open in Waiting"
                detail="Waiting for your answer"
                chevron
                onClick={() => go({ place: "waiting", id: runId }, {}, true, !split ? "down" : null)}
              />
            </List>
          ) : null}

          <dl class="fields">
            <div class="field-row">
              <dt>Status</dt>
              <dd>{info.label}</dd>
            </div>
            {run.flow ? (
              <div class="field-row">
                <dt>Flow</dt>
                <dd>
                  <bdi dir="auto">{plainShown(run.flow)}</bdi>
                </dd>
              </div>
            ) : null}
            {run.entry ? (
              <div class="field-row">
                <dt>Package</dt>
                <dd>
                  <bdi dir="auto">{plainShown(run.entry)}</bdi>
                </dd>
              </div>
            ) : null}
            {run.version ? (
              <div class="field-row">
                <dt>Version</dt>
                <dd>
                  {run.version.trim() === "*" ? "Latest" : <bdi dir="auto">{plainShown(run.version)}</bdi>}
                </dd>
              </div>
            ) : null}
            {run.source.openable ? (
              <div class="field-row inside">
                <dt>
                  <button
                    type="button"
                    class="inside-open"
                    aria-describedby="activity-started-by-val"
                    onClick={() =>
                      run.source.how === "trigger"
                        ? go({ place: "activity", tab: "triggers", id: run.source.id }, {}, true, !split ? "down" : null)
                        : go({ place: "atoms", id: run.source.id }, {}, true, !split ? "down" : null)
                    }
                  >
                    Started by
                  </button>
                </dt>
                <dd id="activity-started-by-val">
                  <bdi dir="auto">{plainShown(run.source.name)}</bdi>
                  <Chevron />
                </dd>
              </div>
            ) : (
              <div class="field-row">
                <dt>Started by</dt>
                <dd>
                  <bdi dir="auto">{plainShown(run.source.name)}</bdi>
                </dd>
              </div>
            )}
            {run.leg > 1 || run.again > 0 ? (
              <div class="field-row">
                <dt>Step</dt>
                <dd>{stepSummary(run.leg, run.again)}</dd>
              </div>
            ) : null}
            {waitForList ? (
              <div class="field-row">
                <dt>Waiting for</dt>
                <dd>{isolatedJoin(waitForList)}</dd>
              </div>
            ) : null}
            {waitUntil ? (
              <div class="field-row">
                <dt>Wait ends</dt>
                <dd>{saidUntilFully(waitUntil)}</dd>
              </div>
            ) : null}
            {whyText !== null || (run.state === "refused" && (run.status !== undefined || run.name !== undefined)) ? (
              <div class="field-row under">
                <dt>Reason</dt>
                <dd>
                  {whyText !== null ? (
                    whyText
                  ) : (
                    <>
                      {run.status !== undefined ? `HTTP ${run.status}` : null}
                      {run.status !== undefined && run.name ? " · " : null}
                      {run.name ? <bdi dir="auto">{plainShown(run.name)}</bdi> : null}
                    </>
                  )}
                </dd>
              </div>
            ) : null}
          </dl>

          {run.input ? <RunInputSection input={run.input} split={split} /> : null}
          {run.result ? <RunResultSection result={run.result} split={split} /> : null}

          {run.can_cancel ? (
            <List label="Run actions" inset>
              <Row action="danger" title="Cancel run" onClick={openCancel} />
            </List>
          ) : null}
        </div>
      </DetailPane>

      {cancelOpen ? (
        <Sheet
          title={`Cancel “${asShown(title)}”?`}
          label={`Cancel ${plainShown(title)}?`}
          shown
          cancel={cancelForbidden ? "OK" : run.state === "waiting" ? "Keep waiting" : "Keep running"}
          primary={
            cancelForbidden
              ? undefined
              : {
                  label: cancelError && cancelRetryable ? "Try again" : "Cancel run",
                  danger: true,
                  busy: cancelBusy,
                  onClick: () => void handleCancel(),
                }
          }
          note={
            cancelError ? (
              <p class="sheet-line failure" role="alert">
                {cancelError}
              </p>
            ) : undefined
          }
          onClose={closeCancel}
        >
          <p class="sheet-words">
            {run.state === "waiting"
              ? "This run will stop and any pending approval or form will be removed. You can’t undo this."
              : "This run will be marked cancelled. Any work already running may finish before stopping. You can’t undo this."}
          </p>
        </Sheet>
      ) : null}
    </>
  );
}

/** AC11: Trigger detail view with schedule/watch metadata, recent runs, pause/resume, and remove controls. */
function TriggerDetail({ item, split }: { item: ActivityTriggerItem; split: boolean }) {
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

          <dl class="fields">
            <div class="field-row">
              <dt>Status</dt>
              <dd>{statusLabel}</dd>
            </div>
            {item.runs ? (
              <>
                <div class="field-row">
                  <dt>Flow</dt>
                  <dd>
                    <bdi dir="auto">{plainShown(item.runs.flow)}</bdi>
                  </dd>
                </div>
                <div class="field-row">
                  <dt>Package</dt>
                  <dd>
                    <bdi dir="auto">{plainShown(item.runs.entry)}</bdi>
                  </dd>
                </div>
                <div class="field-row">
                  <dt>Version</dt>
                  <dd>
                    {item.runs.version.trim() === "*" ? "Latest" : <bdi dir="auto">{plainShown(item.runs.version)}</bdi>}
                  </dd>
                </div>
              </>
            ) : null}
            {item.kind === "time" && item.schedule ? (
              <div class="field-row">
                <dt>Schedule</dt>
                <dd>{scheduleSummary(item.schedule)}</dd>
              </div>
            ) : null}
            {hasWatches ? (
              <div class="field-row under">
                <dt>Watches</dt>
                <dd>
                  {watchNodes.map((node, idx) => (
                    <>
                      {idx > 0 ? " · " : null}
                      {node}
                    </>
                  ))}
                </dd>
              </div>
            ) : null}
            {item.kind === "time" && (item.next !== null || !item.off) ? (
              <div class="field-row">
                <dt>Next run</dt>
                <dd>{item.next !== null ? saidUntilFully(item.next) : "Not scheduled"}</dd>
              </div>
            ) : null}
            <div class={last ? "field-row under" : "field-row"}>
              <dt>Last run</dt>
              <dd>
                {last && lastInfo ? (
                  <>
                    {lastInfo.label}
                    {last.took !== null && last.came !== "waiting" ? ` · ${durationSummary(last.took)}` : null}
                    {` · ${saidWhenFully(last.began)}`}
                    {last.count !== undefined ? ` · ${last.count === 1 ? "1 change" : `${last.count} changes`}` : ""}
                  </>
                ) : (
                  "Hasn’t run yet"
                )}
              </dd>
            </div>
            {lastWhy !== null || (last?.came === "refused" && (last.status !== undefined || last.name !== undefined)) ? (
              <div class="field-row under">
                <dt>Reason</dt>
                <dd>
                  {lastWhy !== null ? (
                    lastWhy
                  ) : (
                    <>
                      {last!.status !== undefined ? `HTTP ${last!.status}` : null}
                      {last!.status !== undefined && last!.name ? " · " : null}
                      {last!.name ? <bdi dir="auto">{plainShown(last!.name)}</bdi> : null}
                    </>
                  )}
                </dd>
              </div>
            ) : null}
          </dl>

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
    if (tab === "runs" && openId !== null) {
      if (activeRun.value?.run.id !== openId) activeRun.value = null;
      void loadRunDetail(openId);
    } else {
      cancelRunDetailLoad();
      activeRun.value = null;
      activeRunError.value = null;
      activeRunLoading.value = false;
    }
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
          <RunDetail key={openId} run={activeRun.value} split={false} />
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
          <TriggerDetail key={openId} item={activeTrigger.value} split={false} />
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
            <div class="activity-split">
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
              <Pane id="activity:runs:detail" label={open ? plainShown(runTitle(open)) : "Run details"} print={open !== null} class="activity-detail-pane">
                {open ? (
                  <RunDetail key={open.run.id} run={open} split />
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
            </div>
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
            <div class="activity-split">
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
              <Pane id="activity:triggers:detail" label={open ? plainShown(open.trigger.name) : "Trigger details"} print={open !== null} class="activity-detail-pane">
                {open ? (
                  <TriggerDetail key={open.trigger.id} item={open} split />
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
            </div>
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
let cachedAgentsPanel: ComponentType<AgentsPanelProps> | null = null;
function LazyActivityAgents(props: AgentsPanelProps) {
  const [Comp, setComp] = useState<ComponentType<AgentsPanelProps> | null>(() => cachedAgentsPanel);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (cachedAgentsPanel !== null) {
      if (Comp === null) setComp(() => cachedAgentsPanel);
      return;
    }
    setFailed(false);
    let gone = false;
    void import("./activity-agents").then(
      m => {
        cachedAgentsPanel = m.ActivityAgentsPanel;
        if (!gone) setComp(() => cachedAgentsPanel);
      },
      () => {
        if (!gone) setFailed(true);
      },
    );
    return () => {
      gone = true;
    };
  }, [attempt]);
  if (Comp !== null) return <Comp {...props} />;
  if (failed) {
    return (
      <Pane id="activity:agents" label="Agents" main print>
        <Banner tone="failure" action={{ label: "Try again", onClick: () => setAttempt(a => a + 1) }}>
          {NETWORK_FAILED}
        </Banner>
      </Pane>
    );
  }
  return <Spinner />;
}
