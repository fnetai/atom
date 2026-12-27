// AC10: Lazy Run detail view extracted from `activity.tsx` so Activity stays well within SH4's 96 KiB route budget.

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { escapeWireJson } from "../../shared/shown";
import {
  activeRun,
  applyCancelledLocal,
  cancelRunRequest,
  markRunEndedLocal,
  refreshVisibleActivityPassive,
  removeRunLocal,
  setOnRunEndedLive,
  type ActivityPayloadPreview,
  type ActivityRunInput,
  type ActivityRunItem,
  type ActivityRunResult,
} from "../activity-data";
import {
  RUN_ALREADY_ENDED,
  RUN_CANCELLED_ANNOUNCEMENT,
  runStateInfo,
  runTitle,
  stepSummary,
  whySentence,
} from "../activity-words";
import { go, refocusPending, up } from "../address";
import { stepUpFromGone } from "../address-routes";
import { announce, asShown, plainShown } from "../announce";
import { scheduleRefresh } from "../live";
import { activity, me, notice, openFind } from "../state";
import { Chevron, List, LiveBanner, Banner, TopBar, WaitingIcon } from "../ui/components";
import { DetailPane } from "../ui/detail-pane";
import { KeyValue } from "../ui/key-value";
import { sideBar } from "../ui/layout";
import { Row } from "../ui/row";
import { Sheet } from "../ui/sheet";
import { saidUntilFully, saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { VIEW_GONE } from "../words";
import { isolatedJoin, StatusIcon, triggerBackFromState } from "./activity-shared";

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

export function RunDetail({ run, split }: { run: ActivityRunItem; split: boolean }) {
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

          <KeyValue
            look="rows"
            entries={[
              { key: "status", label: "Status", value: <>{info.label}</> },
              run.flow ? { key: "flow", label: "Flow", value: <bdi dir="auto">{plainShown(run.flow)}</bdi> } : null,
              run.entry ? { key: "entry", label: "Package", value: <bdi dir="auto">{plainShown(run.entry)}</bdi> } : null,
              run.version
                ? {
                    key: "version",
                    label: "Version",
                    value: run.version.trim() === "*" ? <>Latest</> : <bdi dir="auto">{plainShown(run.version)}</bdi>,
                  }
                : null,
              run.source.openable
                ? {
                    key: "source",
                    inside: true,
                    valueId: "activity-started-by-val",
                    labelContent: (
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
                    ),
                    value: (
                      <>
                        <bdi dir="auto">{plainShown(run.source.name)}</bdi>
                        <Chevron />
                      </>
                    ),
                  }
                : {
                    key: "source",
                    label: "Started by",
                    value: <bdi dir="auto">{plainShown(run.source.name)}</bdi>,
                  },
              run.leg > 1 || run.again > 0 ? { key: "step", label: "Step", value: <>{stepSummary(run.leg, run.again)}</> } : null,
              waitForList ? { key: "waitFor", label: "Waiting for", value: <>{isolatedJoin(waitForList)}</> } : null,
              waitUntil ? { key: "waitUntil", label: "Wait ends", value: <>{saidUntilFully(waitUntil)}</> } : null,
              whyText !== null || (run.state === "refused" && (run.status !== undefined || run.name !== undefined))
                ? {
                    key: "reason",
                    label: "Reason",
                    under: true,
                    value:
                      whyText !== null ? (
                        <>{whyText}</>
                      ) : (
                        <>
                          {run.status !== undefined ? `HTTP ${run.status}` : null}
                          {run.status !== undefined && run.name ? " · " : null}
                          {run.name ? <bdi dir="auto">{plainShown(run.name)}</bdi> : null}
                        </>
                      ),
                  }
                : null,
            ]}
          />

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
