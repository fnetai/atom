// AS11 to AS14 (the-asks.md): Waiting place (`/waiting`, `/waiting/<id>`).
// Waiting's pane narrower than 62.5 rem (a phone, a tablet; UX1): a stack sliding into `/waiting/<id>` and back (UX18).
// Its pane 62.5 rem or wider (`columns`, UX1, UX20): a master-detail split (`--inspector-width` list + `--readable` detail), each a pane.

import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { _nav, again, canGoBackTo, go, replacePath, replaceView, show, syncDocumentTitle, up } from "../address";
import { api } from "../api";
import { isAnswerGuarded, noteAnswerGiven, resetAnswerGuard, useCardGuard, useGlobalAnswerGuard, useListShiftGuard } from "../answer-guard";
import { askAttribution } from "../when-fully";
import {
  activeAsk,
  activeAskGone,
  answerError,
  asksError,
  asksList,
  asksNext,
  isHeldCall,
  loadAsks,
  waitingId,
  waitingKey,
  type AskAnswer,
  type AskForm,
  type AskIssue,
  type AskProperty,
  type FlowAskItem,
  type HeldCallItem,
  type WaitingItem,
} from "../asks";
import { clearAskDraft, getAskDraft, loadMoreAsks, removeAgentCallsLocal, removeAskLocal, setAskDraft } from "../asks-more";
import { announce, plainShown } from "../announce";
import { agentShown } from "../../shared/agent-shown";
import { heldCallSentenceParts, waitingTitle } from "../held-copy";
import { isFolder } from "../kinds";
import { lazyPart } from "../lazy-part";
import { focusViewTitle, nextSurvivingId } from "../live";
import { nameOf } from "../names";
import { remoteSignOut } from "../session";
import { me, notice, openFind, seeking } from "../state";
import {
  Banner,
  Button,
  IconButton,
  List,
  LiveBanner,
  Section,
  TopBar,
  Waiting as Spinner,
  WaitingIcon,
} from "../ui/components";
import actionMenuCss from "../ui/action-menu.css" with { type: "file" };
import { DotsIcon } from "../ui/icons";
import sheetCss from "../ui/sheet.css" with { type: "file" };
import textDiffCss from "../ui/text-diff.css" with { type: "file" };
import { AgentIcon } from "../ui/agent-icon";
import { Row } from "../ui/row";
import { EmptyView } from "../ui/empty-view";
import { Field } from "../ui/field";
import { PickerField, RadioGroup, Toggle, type ChoiceOption } from "../ui/form-controls";
import { sideBar } from "../ui/layout";
import { ListDetail, type ListDetailEntry } from "../ui/list-detail";
import { WAITING_WORDS } from "../waiting-words";
import { askRowTime, saidUntilFully, saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { askIssueSentence } from "../ask-words";
import { ASK_ANSWER_SENT, ASK_GONE_OPEN, said } from "../words";
import { heldSub } from "./ask-row";
import type { OutcomeNotice } from "./held-detail";

const LazyHeldDetail = lazyPart<{
  item: HeldCallItem;
  split: boolean;
  listRef: { current: HTMLElement | null };
  hasOtherWaiting?: boolean;
  onNextRequest?: () => void;
  onOutcome?: (outcome: OutcomeNotice) => void;
}>({
  load: () => import("./held-detail").then(m => m.HeldDetail),
  styles: [textDiffCss],
  waiting: <Spinner />,
});

const LazyWaitingStopMenu = lazyPart<import("./waiting-stop").WaitingStopMenuProps>({
  load: () => import("./waiting-stop").then(m => m.WaitingStopMenu),
  styles: [actionMenuCss, sheetCss],
  mode: "quiet",
});

const pad2 = (n: number) => String(n).padStart(2, "0");
const pad4 = (n: number) => String(n).padStart(4, "0");

/** Creates a null-prototype dictionary so untrusted field names like `toString` never collide with `Object.prototype`. */
function blankMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** Formats a local Date into `YYYY-MM-DDTHH:MM` for `<input type="datetime-local">`. */
function isoToLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad4(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Converts `<input type="datetime-local">` value (`YYYY-MM-DDTHH:MM[:SS]`) to RFC 3339 with local offset. */
function localInputToRfc3339(raw: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw.trim());
  if (m === null) return raw;
  const [, y, mo, day, h, mi, s = "00"] = m;
  const d = new Date(0);
  d.setFullYear(Number(y), Number(mo) - 1, Number(day));
  d.setHours(Number(h), Number(mi), Number(s), 0);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${pad4(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** Local timezone caption for `date-time` fields (AS13). */
function localTimezoneCaption(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz ? `Your local time (${tz})` : "Your local time";
  } catch {
    return "Your local time";
  }
}

/** Range hint for numeric fields (AS13). */
function numberHint({ type, minimum: lo, maximum: hi }: AskProperty): string | undefined {
  const whole = type === "integer";
  const p = whole ? "Whole number" : "";
  if (lo !== undefined && hi !== undefined) return whole ? `${p} from ${lo} to ${hi}` : `Between ${lo} and ${hi}`;
  if (lo !== undefined) return whole ? `${p}, at least ${lo}` : `At least ${lo}`;
  if (hi !== undefined) return whole ? `${p}, at most ${hi}` : `At most ${hi}`;
  return whole ? p : undefined;
}

/** Choice options for `enum` / `oneOf` properties with BiDi isolation (AS13, MK13). */
function choiceOptions(prop: AskProperty): ChoiceOption[] | null {
  if (prop.oneOf !== undefined) {
    return prop.oneOf.map(o => ({ value: o.const, label: <bdi dir="auto">{plainShown(o.title)}</bdi> }));
  }
  if (prop.enum !== undefined) {
    return prop.enum.map((val, i) => ({ value: val, label: <bdi dir="auto">{plainShown(prop.enumNames?.[i] ?? val)}</bdi> }));
  }
  return null;
}

/** Initializes form state once from draft (if present) or `default` values (AS13). */
function initialValues(runId: string, leg: number, form?: AskForm): Record<string, unknown> {
  const init = blankMap<unknown>();
  const saved = getAskDraft(runId, leg);
  if (saved !== undefined) {
    for (const [k, v] of Object.entries(saved)) init[k] = v;
    return init;
  }
  if (!form) return init;
  for (const [key, prop] of Object.entries(form.properties)) {
    if (prop.type === "boolean") {
      init[key] = prop.default === true;
    } else if (prop.default !== undefined) {
      init[key] = prop.type === "string" && prop.format === "date-time" ? isoToLocalInput(String(prop.default)) : String(prop.default);
    }
  }
  return init;
}

/** Builds the `data` payload from form inputs without coercing bad numbers or injecting blank optionals (AS13). */
function buildPayload(form: AskForm, values: Record<string, unknown>): Record<string, unknown> {
  const data = blankMap<unknown>();
  for (const [key, prop] of Object.entries(form.properties)) {
    const raw = Object.hasOwn(values, key) ? values[key] : undefined;
    if (prop.type === "boolean") {
      data[key] = raw === true;
      continue;
    }
    if (raw === undefined || raw === null) continue;
    const text = String(raw);
    if (text === "") continue;
    if (prop.type === "number" || prop.type === "integer") {
      const trimmed = text.trim();
      if (trimmed === "") continue;
      // Strict numeric literal check: unparseable non-empty input stays a string so server answers `422 type`.
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isFinite(n)) {
          data[key] = Object.is(n, -0) ? 0 : n;
          continue;
        }
      }
      data[key] = text;
      continue;
    }
    if (prop.format === "date-time") {
      data[key] = localInputToRfc3339(text);
      continue;
    }
    data[key] = text;
  }
  return data;
}

/** Display label of an answer button (AS13). */
function answerLabel(ans: AskAnswer, total: number, hasForm: boolean): string {
  if (ans.label) return ans.label;
  if (total === 1 && hasForm) return "Submit";
  return asWords(ans.name);
}

/** AS13, AS14: the ask detail & form view, rendered inside stack or desktop split pane. */
function AskDetail({
  ask,
  split,
  listRef,
  hasOtherWaiting = false,
  onNextRequest,
  onOutcome,
}: {
  ask: FlowAskItem;
  split: boolean;
  listRef: { current: HTMLElement | null };
  hasOtherWaiting?: boolean;
  onNextRequest?: () => void;
  onOutcome?: (outcome: OutcomeNotice) => void;
}) {
  const runId = ask.run.id;
  const leg = ask.leg;
  const globalGuarded = useGlobalAnswerGuard();
  const { cardGuarded, isCardGuarded } = useCardGuard(`${runId}:${leg}`, true);
  const answerPaused = globalGuarded || cardGuarded;
  const [values, setValues] = useState<Record<string, unknown>>(() => initialValues(runId, leg, ask.form));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>(() => blankMap<string>());
  const [topError, setTopError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const goneBannerRef = useRef<HTMLDivElement>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const gone = activeAskGone.value;
  const locked = submitting !== null || gone;
  const requiredSet = new Set(ask.form?.required ?? []);

  // Keep focus on the gone banner when the open ask disappears live (never ringing another row).
  useEffect(() => {
    if (!gone) return;
    const cur = document.activeElement;
    if (!cur || cur === document.body || cur === document.documentElement || cur.classList.contains("top-bar-title") || listRef.current?.contains(cur)) {
      goneBannerRef.current?.focus({ preventScroll: true });
    }
  }, [gone]);

  const updateValue = (key: string, nextVal: unknown) => {
    setValues(prev => {
      const next = blankMap<unknown>();
      for (const [k, v] of Object.entries(prev)) next[k] = v;
      if (nextVal === undefined) delete next[key];
      else next[key] = nextVal;
      setAskDraft(runId, leg, next);
      return next;
    });
    setFieldErrors(prev => {
      if (!Object.hasOwn(prev, key)) return prev;
      const copy = blankMap<string>();
      for (const [k, v] of Object.entries(prev)) {
        if (k !== key) copy[k] = v;
      }
      return copy;
    });
  };

  const closeWaitingGone = () => {
    activeAsk.value = null;
    activeAskGone.value = false;
    replacePath("/waiting", true);
    syncDocumentTitle();
    if (!split) void show({ place: "waiting", id: null }, {}, true);
  };

  const leaveAfterSubmit = (nextKey: string | null, ans: AskAnswer) => {
    const label = plainShown(answerLabel(ans, ask.answers.length, ask.form !== undefined));
    const title = `You answered “${label}”.`;
    const say = ask.say.trim();
    const detail = say ? plainShown(say) : undefined;
    if (split) {
      activeAsk.value = null;
      activeAskGone.value = false;
      onOutcome?.({ title, detail, nextKey });
      replacePath("/waiting", true);
      syncDocumentTitle();
      return;
    }
    const from = (history.state as { from?: string } | null)?.from;
    _nav.setPendingLiveNotice(detail ? `${title} ${detail}` : title);
    if ((from === "/" && canGoBackTo("/")) || (from === "/waiting" && canGoBackTo("/waiting"))) history.back();
    else closeWaitingGone();
  };

  const dismissGone = () => {
    clearAskDraft(runId, leg);
    if (!split && canGoBackTo("/waiting")) {
      activeAsk.value = null;
      activeAskGone.value = false;
      history.back();
      return;
    }
    closeWaitingGone();
  };

  const submitAnswer = async (ans: AskAnswer) => {
    if (submittingRef.current || locked || isAnswerGuarded() || isCardGuarded()) return;
    noteAnswerGiven();
    submittingRef.current = true;
    const who = me.value?.id;
    setTopError(null);
    if (!ans.form) setFieldErrors(blankMap<string>());
    setSubmitting(ans.name);

    const body: { name: string; data?: Record<string, unknown> } = { name: ans.name };
    if (ans.form && ask.form) {
      body.data = buildPayload(ask.form, values);
    }

    // Compute next surviving row BEFORE removing this ask from `asksList`.
    const myKey = waitingKey(ask);
    const keysBefore = (asksList.value ?? []).map(waitingKey);
    const nextKey = nextSurvivingId(myKey, keysBefore, keysBefore.filter(k => k !== myKey));

    const res = await api<{ run?: { id: string }; leg?: number; error?: string; issues?: AskIssue[] }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/answer`,
      { method: "POST", body },
    );

    submittingRef.current = false;
    if (!who || me.value?.id !== who) return;

    const currentOpen = activeAsk.value;
    const stillOpen =
      mountedRef.current &&
      (currentOpen === null || (!isHeldCall(currentOpen) && currentOpen.run.id === runId && currentOpen.leg === leg));

    if (res.status === 202 || res.ok) {
      noteAnswerGiven();
      if (mountedRef.current) setSubmitting(null);
      removeAskLocal(runId, leg, true);
      announce(ASK_ANSWER_SENT);
      if (stillOpen) leaveAfterSubmit(nextKey, ans);
      return;
    }

    if (res.status === 401) {
      remoteSignOut();
      return;
    }

    if (res.status === 404 || res.status === 409) {
      noteAnswerGiven();
      // AS13, AS14: clear draft from `drafts` Map immediately while keeping visible typed `values` intact on screen.
      removeAskLocal(runId, leg, true);
      if (stillOpen) {
        setSubmitting(null);
        activeAskGone.value = true;
      }
      return;
    }

    if (!stillOpen) return;
    setSubmitting(null);

    if (res.status === 422 && res.data?.issues && Array.isArray(res.data.issues)) {
      resetAnswerGuard();
      const nextErrors = blankMap<string>();
      let formLevel: string | null = null;
      const props = ask.form?.properties;
      for (const issue of res.data.issues) {
        if (issue.path === "") {
          formLevel ??= askIssueSentence(issue.code);
        } else if (props && Object.hasOwn(props, issue.path) && !Object.hasOwn(nextErrors, issue.path)) {
          nextErrors[issue.path] = askIssueSentence(issue.code, props[issue.path]);
        }
      }
      // Focus the visually first invalid control in property declaration order.
      let firstInvalidKey: string | null = null;
      if (props) {
        for (const key of Object.keys(props)) {
          if (Object.hasOwn(nextErrors, key)) {
            firstInvalidKey = key;
            break;
          }
        }
      }
      if (firstInvalidKey === null && formLevel === null) {
        formLevel = said(answerError(res));
      }
      setFieldErrors(nextErrors);
      setTopError(formLevel);
      if (firstInvalidKey !== null) {
        const keyToFocus = firstInvalidKey;
        setTimeout(() => {
          const el =
            formRef.current?.querySelector<HTMLElement>(`#${CSS.escape(`ask-field-${keyToFocus}`)}`) ??
            formRef.current?.querySelector<HTMLElement>(`#${CSS.escape(`ask-field-${keyToFocus}-none`)}`) ??
            formRef.current?.querySelector<HTMLElement>(`#${CSS.escape(`ask-field-${keyToFocus}-0`)}`);
          el?.focus();
        });
      }
      return;
    }

    resetAnswerGuard();
    setTopError(said(answerError(res)));
  };

  const onFormSubmit = (event: Event) => {
    event.preventDefault();
    // AS13: Enter inside a text field submits ONLY when there is a single answer; never when 2+ answers exist.
    if (ask.answers.length === 1) {
      void submitAnswer(ask.answers[0]!);
    }
  };

  const count = ask.answers.length;
  const actionsClass = count >= 4 ? "ask-actions many" : count >= 2 ? "ask-actions few" : "ask-actions single";
  const goneAction = split
    ? hasOtherWaiting && onNextRequest
      ? { label: WAITING_WORDS.nextRequest, onClick: onNextRequest }
      : undefined
    : { label: "Back to Waiting", onClick: dismissGone };

  return (
    <div class="ask-detail">
      {gone ? (
        <div class="gone-banner-focus" ref={goneBannerRef} tabIndex={-1}>
          <Banner tone="info" action={goneAction}>
            {ASK_GONE_OPEN}
          </Banner>
        </div>
      ) : null}

      {ask.about ? (
            <Section id="ask-about-heading" title="About">
              <List labelledby="ask-about-heading" inset>
                <Row
                  title={<bdi dir="auto">{plainShown(nameOf(ask.about))}</bdi>}
                  detail={isFolder(ask.about) ? "Folder" : "Document"}
                  kind={isFolder(ask.about) ? "folder" : "document"}
                  chevron
                  onClick={() => go({ place: "atoms", id: ask.about!.id }, {}, true, !split ? "down" : null)}
                />
              </List>
            </Section>
          ) : null}

          <form class="ask-form" ref={formRef} noValidate onSubmit={onFormSubmit}>
            {ask.form
              ? Object.entries(ask.form.properties).map(([key, prop]) => {
                  const fieldId = `ask-field-${key}`;
                  const required = requiredSet.has(key);
                  const labelText = plainShown(prop.title ?? asWords(key));
                  const labelNode = <bdi dir="auto">{labelText}</bdi>;
                  const descNode = prop.description ? <bdi dir="auto">{plainShown(prop.description)}</bdi> : undefined;
                  const error = Object.hasOwn(fieldErrors, key) ? fieldErrors[key] : undefined;
                  const val = Object.hasOwn(values, key) ? values[key] : undefined;

                  if (prop.type === "boolean") {
                    return (
                      <Toggle
                        key={key}
                        id={fieldId}
                        label={labelNode}
                        description={descNode}
                        checked={val === true}
                        disabled={locked}
                        error={error}
                        onChange={next => updateValue(key, next)}
                      />
                    );
                  }

                  const options = choiceOptions(prop);
                  if (options !== null) {
                    const current = typeof val === "string" ? val : undefined;
                    if (options.length <= 5) {
                      return (
                        <RadioGroup
                          key={key}
                          id={fieldId}
                          name={`ask-${runId}-${key}`}
                          label={labelNode}
                          description={descNode}
                          optional={!required}
                          options={options}
                          value={current}
                          disabled={locked}
                          error={error}
                          onChange={next => updateValue(key, next)}
                        />
                      );
                    }
                    return (
                      <PickerField
                        key={key}
                        id={fieldId}
                        label={labelNode}
                        sheetTitle={labelText}
                        description={descNode}
                        optional={!required}
                        options={options}
                        value={current}
                        disabled={locked}
                        error={error}
                        onChange={next => updateValue(key, next)}
                      />
                    );
                  }

                  if (prop.type === "number" || prop.type === "integer") {
                    const nonNeg = prop.minimum !== undefined && prop.minimum >= 0;
                    return (
                      <Field
                        key={key}
                        id={fieldId}
                        label={labelNode}
                        description={descNode}
                        optional={!required}
                        hint={numberHint(prop)}
                        type="text"
                        inputMode={nonNeg ? (prop.type === "integer" ? "numeric" : "decimal") : undefined}
                        aria-required={required ? "true" : undefined}
                        value={val === undefined ? "" : String(val)}
                        disabled={locked}
                        error={error}
                        onInput={e => updateValue(key, (e.target as HTMLInputElement).value)}
                      />
                    );
                  }

                  const inputType =
                    prop.format === "email"
                      ? "email"
                      : prop.format === "uri"
                        ? "url"
                        : prop.format === "date"
                          ? "date"
                          : prop.format === "date-time"
                            ? "datetime-local"
                            : "text";

                  return (
                    <Field
                      key={key}
                      id={fieldId}
                      label={labelNode}
                      description={descNode}
                      optional={!required}
                      hint={prop.format === "date-time" ? localTimezoneCaption() : undefined}
                      type={inputType as "text"}
                      aria-required={required ? "true" : undefined}
                      value={val === undefined ? "" : String(val)}
                      disabled={locked}
                      error={error}
                      onInput={e => updateValue(key, (e.target as HTMLInputElement).value)}
                    />
                  );
                })
              : null}

            {topError ? <Banner tone="failure">{topError}</Banner> : null}

            {gone ? null : (
              <div class={actionsClass}>
                {ask.answers.map((ans, index) => {
                  const kind = count >= 4 ? "plain" : index === 0 ? "primary" : "plain";
                  const isBusy = submitting === ans.name;
                  return (
                    <Button
                      key={ans.name}
                      type={count === 1 ? "submit" : "button"}
                      kind={kind}
                      disabled={locked && !isBusy}
                      ariaDisabled={answerPaused}
                      busy={isBusy}
                      onClick={count === 1 ? undefined : () => void submitAnswer(ans)}
                    >
                      <bdi dir="auto">{plainShown(answerLabel(ans, count, ask.form !== undefined))}</bdi>
                    </Button>
                  );
                })}
              </div>
            )}
          </form>
        </div>
  );
}

type WaitingListEntry =
  | { kind: "item"; item: WaitingItem }
  | { kind: "group"; agent: { id: string; name: string }; items: HeldCallItem[] };

/** AG14 ("What people see"): > 3 waiting requests from one agent collapse into one group row with Don't Allow All. */
function groupWaitingItems(list: readonly WaitingItem[]): WaitingListEntry[] {
  const byAgent = new Map<string, HeldCallItem[]>();
  for (const item of list) {
    if (!isHeldCall(item)) continue;
    let bucket = byAgent.get(item.agent.id);
    if (bucket === undefined) {
      bucket = [];
      byAgent.set(item.agent.id, bucket);
    }
    bucket.push(item);
  }
  const emittedGroups = new Set<string>();
  const entries: WaitingListEntry[] = [];
  for (const item of list) {
    if (isHeldCall(item)) {
      const bucket = byAgent.get(item.agent.id)!;
      if (bucket.length > 3) {
        if (!emittedGroups.has(item.agent.id)) {
          emittedGroups.add(item.agent.id);
          entries.push({ kind: "group", agent: item.agent, items: bucket });
        }
        continue;
      }
    }
    entries.push({ kind: "item", item });
  }
  return entries;
}

/** AG15: dismissed once per tab session when the user clicks "Not now" or "OK" on the Waiting notification banner. */
let notifPromptDismissed = false;

interface WaitingNotifStatus {
  supported: boolean;
  enabled?: boolean;
  permission?: "allowed" | "not_asked" | "denied";
}

/** AS11 to AS14, AG14, AG15: Waiting view (`/waiting` and `/waiting/<id>`). */
export default function WaitingView() {
  const listRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  const hadListFocusRef = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [refusingAgent, setRefusingAgent] = useState<string | null>(null);
  const [stopTarget, setStopTarget] = useState<{ agent: { id: string; name: string }; itemId: string } | null>(null);
  const [stopMenuOpen, setStopMenuOpen] = useState(false);
  const [outcome, setOutcome] = useState<OutcomeNotice | null>(null);
  const globalGuarded = useGlobalAnswerGuard();
  const [notif, setNotif] = useState<WaitingNotifStatus | null>(null);
  const [notifDismissed, setNotifDismissed] = useState(() => notifPromptDismissed);
  const [notifBusy, setNotifBusy] = useState(false);
  const [notifError, setNotifError] = useState<string | null>(null);
  const notifCheckedRef = useRef(false);
  const notifWrapRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const list = asksList.value;
  const next = asksNext.value;
  const err = asksError.value;
  const open = activeAsk.value;
  const wide = sideBar.value;
  const banner = notice.value;
  const hasWaiting = list !== null && list.length > 0;
  const myDir = me.value?.directory;

  // Clear the post-answer outcome whenever a request opens (click, Back, Forward, or Cmd+K).
  useEffect(() => {
    if (open !== null) setOutcome(null);
  }, [open]);

  // Focus "Next request" (with its normal ring) or the empty title after a wide answer.
  useEffect(() => {
    if (!wide || outcome === null) return;
    const t = setTimeout(() => {
      if (nextBtnRef.current?.isConnected) {
        nextBtnRef.current.focus({ preventScroll: true });
        return;
      }
      const emptyTitle = document.querySelector<HTMLElement>(".waiting-view .empty-title");
      if (emptyTitle) {
        emptyTitle.focus({ preventScroll: true });
        return;
      }
      focusViewTitle();
    });
    return () => clearTimeout(t);
  }, [wide, outcome]);

  // Ignore a held Enter/Space so releasing the key that answered never opens the next request.
  useLayoutEffect(() => {
    const btn = nextBtnRef.current;
    if (!btn || outcome === null) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.repeat && (ev.key === "Enter" || ev.key === " ")) ev.preventDefault();
    };
    btn.addEventListener("keydown", onKey);
    return () => btn.removeEventListener("keydown", onKey);
  }, [outcome, list !== null && list.length > 0]);

  useEffect(() => {
    if (asksList.value === null && asksError.value === null) void loadAsks();
  }, []);

  // AG15: ask for macOS notification permission once, in context, when an item is waiting.
  useEffect(() => {
    if (!hasWaiting || notifDismissed || notifCheckedRef.current) return;
    notifCheckedRef.current = true;
    let gone = false;
    void api<WaitingNotifStatus>("/api/v1/system/notifications", { passive: true }).then(res => {
      if (!gone && res.ok && res.data) setNotif(res.data);
    });
    return () => {
      gone = true;
    };
  }, [hasWaiting, notifDismissed]);

  const recoverBannerFocus = () => {
    const wrap = notifWrapRef.current;
    const active = document.activeElement;
    if (wrap !== null && active !== null && wrap.contains(active)) {
      queueMicrotask(() => focusViewTitle());
    }
  };

  const handleTurnOnNotifications = async () => {
    if (notifBusy) return;
    const who = me.value?.id;
    setNotifBusy(true);
    const res = await api<WaitingNotifStatus & { request_failed?: boolean; error?: string }>("/api/v1/system/notifications", {
      method: "POST",
      body: { enabled: true },
    });
    if (!mountedRef.current || !who || me.value?.id !== who) return;
    setNotifBusy(false);
    if (!res.ok || !res.data) {
      setNotifError(said(res.data?.error));
      return;
    }
    setNotif(res.data);
    if (res.data.request_failed || res.data.permission === "not_asked") {
      setNotifError(WAITING_WORDS.notifyRequestFailed);
      return;
    }
    recoverBannerFocus();
    setNotifError(null);
    if (res.data.permission === "allowed") {
      announce(WAITING_WORDS.notifyEnabled);
    }
  };

  const dismissNotifBanner = () => {
    recoverBannerFocus();
    setNotifError(null);
    notifPromptDismissed = true;
    setNotifDismissed(true);
  };

  const showNotifPrompt =
    hasWaiting &&
    !notifDismissed &&
    notif?.supported === true &&
    notif.enabled === true &&
    notif.permission === "not_asked";

  const showNotifOff =
    hasWaiting &&
    !notifDismissed &&
    banner?.tone !== "failure" &&
    notif?.supported === true &&
    notif.enabled === false;

  const showNotifDenied =
    hasWaiting &&
    !notifDismissed &&
    banner?.tone !== "failure" &&
    notif?.supported === true &&
    notif.enabled === true &&
    notif.permission === "denied";

  const dismissAct = (label: string) => ({ label, onClick: dismissNotifBanner });
  const turnOnAct = (label: string) => ({ label, onClick: () => void handleTurnOnNotifications() });
  const notifCfg: { tone: "info" | "failure"; text: string; action: { label: string; onClick: () => void }; secondAction?: { label: string; onClick: () => void } } | null = notifError
    ? { tone: "failure", text: notifError, action: turnOnAct(WAITING_WORDS.notifyTryAgain), secondAction: dismissAct(WAITING_WORDS.notifyNotNow) }
    : showNotifPrompt
      ? { tone: "info", text: WAITING_WORDS.notifyPrompt, action: turnOnAct(WAITING_WORDS.notifyTurnOn), secondAction: dismissAct(WAITING_WORDS.notifyNotNow) }
      : showNotifOff
        ? { tone: "info", text: WAITING_WORDS.notifyOff, action: { label: WAITING_WORDS.notifyManageInSettings, onClick: () => go({ place: "settings", entry: "notifications" }) }, secondAction: dismissAct(WAITING_WORDS.notifyOk) }
        : showNotifDenied
          ? { tone: "info", text: WAITING_WORDS.notifyDenied, action: dismissAct(WAITING_WORDS.notifyOk) }
          : null;
  const notifBanner = notifCfg ? (
    <div ref={notifWrapRef}>
      <Banner tone={notifCfg.tone} action={notifCfg.action} secondAction={notifCfg.secondAction}>
        {notifCfg.text}
      </Banner>
    </div>
  ) : null;

  const entries = list !== null ? groupWaitingItems(list) : [];
  const listOrderSig = entries.map(e => (e.kind === "item" ? waitingKey(e.item) : `g:${e.agent.id}:${e.items.length}`)).join("\0");
  const { shifted: listShifted, isShifted } = useListShiftGuard(listOrderSig, list !== null);
  const groupRefusePaused = globalGuarded || listShifted;

  // Never move the ring onto another row when a focused list row disappears live.
  if (listRef.current !== null && typeof document !== "undefined") {
    const active = document.activeElement;
    if (active !== null && listRef.current.contains(active)) hadListFocusRef.current = true;
    else if (active !== null && active !== document.body && active.isConnected) hadListFocusRef.current = false;
  }
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (!hadListFocusRef.current || (active !== null && active !== document.body && active !== document.documentElement && active.isConnected)) return;
    hadListFocusRef.current = false;
    const goneEl = activeAsk.value !== null && activeAskGone.value ? document.querySelector<HTMLElement>(".waiting-detail-pane .gone-banner-focus, .waiting-view .gone-banner-focus") : null;
    if (goneEl) goneEl.focus({ preventScroll: true });
    else focusViewTitle();
  }, [listOrderSig]);

  const openKey = open !== null ? waitingKey(open) : null;
  const otherWaiting = (list ?? []).filter(a => waitingKey(a) !== openKey);
  const hasOtherWaiting = otherWaiting.length > 0;
  const remainingCount = list !== null ? list.length : 0;

  const openNextRequest = (preferredKey?: string | null) => {
    const items = asksList.value ?? [];
    const curKey = activeAsk.value !== null ? waitingKey(activeAsk.value) : null;
    const target =
      (preferredKey ? items.find(a => waitingKey(a) === preferredKey && waitingKey(a) !== curKey) : undefined) ??
      items.find(a => waitingKey(a) !== curKey);
    if (!target) {
      setOutcome(null);
      return;
    }
    setOutcome(null);
    activeAsk.value = target;
    activeAskGone.value = false;
    go({ place: "waiting", id: waitingId(target) }, {}, !wide, wide ? null : "down");
    if (wide) {
      setTimeout(() => document.querySelector<HTMLElement>(".waiting-detail-pane .ld-detail-title")?.focus({ preventScroll: true }));
    }
  };

  const handleLoadMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    const fail = await loadMoreAsks();
    setLoadingMore(false);
    setMoreError(fail);
  };

  const toggleGroup = (agentId: string) => {
    setExpandedGroups(prev => ({ ...prev, [agentId]: !prev[agentId] }));
  };

  const handleRefuseAll = async (agent: { id: string; name: string }, count: number) => {
    if (refusingAgent !== null || isAnswerGuarded() || isShifted()) return;
    noteAnswerGiven();
    setRefusingAgent(agent.id);
    const who = me.value?.id;
    const res = await api<{ refused: number }>(`/api/v1/me/agents/${encodeURIComponent(agent.id)}/refuse-waiting`, { method: "POST" });
    setRefusingAgent(null);
    if (!who || me.value?.id !== who) return;

    const finishAgentRemoval = (msg?: string) => {
      removeAgentCallsLocal(agent.id);
      if (activeAsk.value !== null && isHeldCall(activeAsk.value) && activeAsk.value.agent.id === agent.id) {
        activeAskGone.value = true;
      } else if (msg !== undefined) {
        notice.value = { text: msg, tone: "info" };
      }
    };
    if (res.ok) {
      noteAnswerGiven();
      finishAgentRemoval();
      const refused = res.data?.refused ?? count;
      announce(refused === 0 ? WAITING_WORDS.requestGone : WAITING_WORDS.requestRefusedAll(refused));
      return;
    }
    if (res.status === 401) {
      remoteSignOut();
      return;
    }
    // AG14: concurrent stop/removal in another tab -> remove locally and show calm info banner, no error toast.
    if (res.status === 404 || res.status === 410) {
      noteAnswerGiven();
      finishAgentRemoval(WAITING_WORDS.requestGone);
      return;
    }
    resetAnswerGuard();
    notice.value = { text: said(answerError(res)), tone: "failure" };
  };

  const toEntry = (item: WaitingItem): ListDetailEntry<string> => {
    const key = waitingKey(item);
    const liveId = waitingId(item);
    const held = isHeldCall(item);
    const titleStr = held ? agentShown(waitingTitle(item, myDir)) : plainShown(waitingTitle(item, myDir));
    const sub = held ? heldSub(item, myDir) : <bdi dir="auto">{plainShown(item.about ? nameOf(item.about) : askAttribution(item.from))}</bdi>;
    const time = askRowTime(held ? { asked_at: item.held_at, until: item.until } : item);
    const p = held ? heldCallSentenceParts(item, myDir) : null;
    const shownWho = p ? agentShown(p.who) : "";
    const actNode = p ? (
      <>
        {p.verb}{" "}
        {p.target !== undefined ? <>“<bdi dir="auto">{agentShown(p.target)}</bdi>”</> : p.fallback}
        {p.suffix ? ` ${p.suffix}` : ""}
      </>
    ) : null;
    return {
      id: key,
      liveId,
      rowClass: "ask-row",
      icon: held ? <AgentIcon kind /> : <WaitingIcon kind />,
      title: titleStr,
      titleContent: p ? (
        <span class="ask-row-say">
          <span class="held-row-who" title={shownWho}><bdi dir="auto">{shownWho}</bdi></span>{" "}
          <span class="held-row-act">{actNode}</span>
        </span>
      ) : (
        <bdi dir="auto">{plainShown((item as Exclude<WaitingItem, HeldCallItem>).say)}</bdi>
      ),
      detailTitleContent: p ? (
        <>
          <bdi dir="auto">{shownWho}</bdi> {actNode}
        </>
      ) : undefined,
      stateLine: (
        <span class="ask-row-meta">
          {sub ? <span class="ask-row-sub">{sub}</span> : null}
          {time ? <span class="ask-row-time">{time}</span> : null}
        </span>
      ),
      renderDetail: () => {
        const detailItem = open !== null && waitingKey(open) === waitingKey(item) ? open : item;
        const common = {
          key,
          split: wide,
          listRef,
          hasOtherWaiting,
          onNextRequest: () => openNextRequest(),
          onOutcome: setOutcome,
        };
        return isHeldCall(detailItem) ? <LazyHeldDetail {...common} item={detailItem} /> : <AskDetail {...common} ask={detailItem} />;
      },
    };
  };

  const ldEntries: ListDetailEntry<string>[] = entries.map(entry => {
    if (entry.kind === "item") return toEntry(entry.item);
    const isExpanded = Boolean(expandedGroups[entry.agent.id]);
    const isRefusing = refusingAgent === entry.agent.id;
    return {
      id: `group:${entry.agent.id}`,
      liveId: `group:${entry.agent.id}`,
      rowClass: "ask-row",
      icon: <AgentIcon kind />,
      title: `${agentShown(entry.agent.name)} · ${WAITING_WORDS.waitingCount(entry.items.length)}`,
      titleContent: (
        <>
          <bdi dir="auto">{agentShown(entry.agent.name)}</bdi> · {WAITING_WORDS.waitingCount(entry.items.length)}
        </>
      ),
      stateLine: isExpanded ? WAITING_WORDS.hideRequests : WAITING_WORDS.showRequests,
      expanded: isExpanded,
      onToggle: () => toggleGroup(entry.agent.id),
      groupLabel: agentShown(entry.agent.name),
      trailingAction: (
        <Button
          kind="plain"
          busy={isRefusing}
          disabled={refusingAgent !== null && !isRefusing}
          ariaDisabled={groupRefusePaused}
          label={`Don’t allow all requests from ${agentShown(entry.agent.name)}`}
          onClick={() => void handleRefuseAll(entry.agent, entry.items.length)}
        >
          {WAITING_WORDS.dontAllowAll}
        </Button>
      ),
      children: entry.items.map(toEntry),
      renderDetail: () => null,
    };
  });

  const itemByKey = new Map<string, WaitingItem>();
  if (list !== null) {
    for (const item of list) itemByKey.set(waitingKey(item), item);
  }
  if (open !== null) itemByKey.set(waitingKey(open), open);

  const selectedKey = open !== null ? waitingKey(open) : null;
  const activeEntry = open !== null && !(list?.some(a => waitingKey(a) === selectedKey)) ? toEntry(open) : null;

  const lowerWhen = (raw: string) => (raw.startsWith("Today ") || raw.startsWith("Yesterday ") ? `${raw[0]!.toLowerCase()}${raw.slice(1)}` : raw);
  const renderWaitingHead = (entry: ListDetailEntry<string>) => {
    const item = itemByKey.get(entry.id);
    if (!item) return null;
    if (isHeldCall(item)) {
      return (
        <>
          <p class="ask-from held-from">
            <AgentIcon />
            <bdi dir="auto">{agentShown(item.agent.name)}</bdi>
          </p>
          <p class="ask-timing">
            Asked {lowerWhen(saidWhenFully(item.held_at))} · Ends {saidUntilFully(item.until)}
          </p>
        </>
      );
    }
    const untilText = item.until ? saidUntilFully(item.until) : "";
    return (
      <>
        <p class="ask-from">
          <bdi dir="auto">{plainShown(askAttribution(item.from))}</bdi>
        </p>
        <p class="ask-timing">
          Asked {lowerWhen(saidWhenFully(item.asked_at))}
          {untilText ? ` · Ends ${untilText}` : ""}
        </p>
      </>
    );
  };

  // Sync URL and activeAsk when the user chooses a row (or moves with arrow keys on wide).
  const handleSelect = (key: string, replace?: boolean) => {
    if (key.startsWith("group:")) return;
    if (!replace && isAnswerGuarded()) return;
    setOutcome(null);
    const item = itemByKey.get(key);
    const routeId = item !== undefined ? waitingId(item) : key;
    if (item !== undefined) {
      activeAsk.value = item;
      activeAskGone.value = false;
    }
    if (replace) replaceView({ place: "waiting", id: routeId }, {}, false);
    else go({ place: "waiting", id: routeId }, {}, !wide, wide ? null : "down");
  };

  const backFromHome = !wide && (history.state as { from?: string } | null)?.from === "/" && canGoBackTo("/");
  const handleBackToList = () => {
    if (backFromHome || ((history.state as { from?: string } | null)?.from === "/waiting" && canGoBackTo("/waiting"))) {
      history.back();
    } else {
      up({ place: "waiting", id: null });
    }
  };

  const linkFailed = banner?.tone === "failure" && open === null;
  const wholeState = linkFailed ? null : list === null && err === null && open === null ? (
    <Spinner />
  ) : list === null && err !== null && open === null ? (
    <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadAsks() }}>
      {err}
    </Banner>
  ) : undefined;

  const topBannerNode = (
    <>
      {notifBanner}
      {banner ? (
        <Banner tone={banner.tone} action={banner.tone === "failure" ? { label: "Try again", onClick: () => void again() } : undefined}>
          {banner.text}
        </Banner>
      ) : null}
    </>
  );

  // Only pass topBanner when a banner actually exists so empty fragments don't create extra flex gap.
  const hasTopBanner = Boolean(notifBanner || banner);

  const loadMoreFooter =
    next !== null ? (
      <>
        {moreError ? <Banner tone="failure">{moreError}</Banner> : null}
        <Button kind="plain" busy={loadingMore} onClick={() => void handleLoadMore()}>
          Load more
        </Button>
      </>
    ) : undefined;

  const stopMenuTarget = open !== null && isHeldCall(open) ? open : null;
  const stopBarActions =
    stopMenuTarget !== null ? (
      <IconButton
        buttonRef={moreBtnRef}
        expanded={stopMenuOpen}
        haspopup="menu"
        label={`More actions for ${agentShown(stopMenuTarget.agent.name)}`}
        onClick={() => setStopMenuOpen(v => !v)}
      >
        <DotsIcon />
      </IconButton>
    ) : undefined;

  const outcomeView =
    outcome !== null ? (
      <EmptyView
        sign="waiting"
        title={outcome.title}
        action={
          remainingCount > 0
            ? { label: WAITING_WORDS.nextRequest, kind: "quiet", buttonRef: nextBtnRef, onClick: () => openNextRequest(outcome.nextKey) }
            : undefined
        }
      >
        {outcome.detail ? (
          <>
            <bdi dir="auto">{outcome.detail}</bdi>
            <br />
          </>
        ) : null}
        {remainingCount > 0 ? WAITING_WORDS.moreWaiting(remainingCount, next !== null) : WAITING_WORDS.nothingElseWaiting}
      </EmptyView>
    ) : null;

  return (
    <div class="waiting-view">
      <ListDetail
        placeId="waiting"
        placeTitle="Waiting"
        topBarActions={wide ? stopBarActions : undefined}
        entries={ldEntries}
        activeEntry={activeEntry}
        selectedId={selectedKey}
        onSelect={handleSelect}
        onBackToList={handleBackToList}
        phoneTitleInBody
        phoneDetailTopBar={() => (
          <TopBar
            title=""
            heading={false}
            quiet
            back={{ label: backFromHome ? "Home" : "Waiting", onClick: handleBackToList }}
            actions={stopBarActions}
            search={!wide ? openFind : undefined}
          />
        )}
        renderHead={renderWaitingHead}
        topBanner={hasTopBanner ? topBannerNode : undefined}
        wholeState={wholeState}
        empty={
          wide && outcomeView !== null ? (
            outcomeView
          ) : (
            <EmptyView sign="waiting" title={WAITING_WORDS.emptyTitle}>
              {WAITING_WORDS.emptySubtitle}
            </EmptyView>
          )
        }
        autoSelectFirst={false}
        detailEmpty={
          outcomeView ?? (
            <EmptyView sign="waiting" title={WAITING_WORDS.chooseTitle}>
              {WAITING_WORDS.chooseSubtitle}
            </EmptyView>
          )
        }
        listFooter={loadMoreFooter}
        listPaneRef={listRef}
        listPaneClass="waiting-list-pane"
        detailPaneClass="waiting-detail-pane"
        splitClass="waiting-split"
        nameLines={2}
        deferFocus={seeking.value}
      />
      {(stopMenuOpen && stopMenuTarget !== null) || stopTarget !== null ? (
        <LazyWaitingStopMenu
          agent={stopTarget !== null ? stopTarget.agent : stopMenuTarget!.agent}
          itemId={stopTarget !== null ? stopTarget.itemId : stopMenuTarget!.id}
          menuOpen={stopMenuOpen && stopMenuTarget !== null}
          sheetOpen={stopTarget !== null}
          anchorEl={moreBtnRef.current}
          wide={wide}
          listRef={listRef}
          backFromHome={backFromHome}
          onMenuClose={restore => {
            setStopMenuOpen(false);
            if (restore && moreBtnRef.current?.isConnected) moreBtnRef.current.focus({ preventScroll: true });
          }}
          onOpenSheet={() => {
            const t = stopMenuTarget!;
            setStopMenuOpen(false);
            setStopTarget({ agent: t.agent, itemId: t.id });
          }}
          onCloseSheet={() => setStopTarget(null)}
        />
      ) : null}
    </div>
  );
}
