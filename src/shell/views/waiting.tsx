// AS11 to AS14 (the-asks.md): Waiting place (`/waiting`, `/waiting/<id>`).
// Waiting's pane narrower than 62.5 rem (a phone, a tablet; UX1): a stack sliding into `/waiting/<id>` and back (UX18).
// Its pane 62.5 rem or wider (`columns`, UX1, UX20): a master-detail split (`--inspector-width` list + `--readable` detail), each a pane.

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { again, canGoBackTo, go, replacePath, show, syncDocumentTitle, up } from "../address";
import { api } from "../api";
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
import { waitingTitle } from "../held-copy";
import { isFolder } from "../kinds";
import { focusViewTitle, nextSurvivingId, useListFocus } from "../live";
import { nameOf } from "../names";
import { remoteSignOut } from "../session";
import { me, notice, openFind, seeking } from "../state";
import {
  Banner,
  Button,
  List,
  LiveBanner,
  Pane,
  Section,
  TopBar,
  Waiting as Spinner,
} from "../ui/components";
import { AgentIcon } from "../ui/agent-icon";
import { Row } from "../ui/row";
import { Empty, EmptyView } from "../ui/empty-view";
import { Field } from "../ui/field";
import { PickerField, RadioGroup, Toggle, type ChoiceOption } from "../ui/form-controls";
import { columns, sideBar } from "../ui/layout";
import { DetailPane } from "../ui/detail-pane";
import { ListSplit } from "../ui/split";
import { WAITING_WORDS } from "../waiting-words";
import { saidUntilFully, saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { askIssueSentence } from "../ask-words";
import { ASK_ANSWER_SENT, ASK_GONE_OPEN, said } from "../words";
import { AskRow } from "./ask-row";
import type { HeldDetail as HeldDetailType } from "./held-detail";

let cachedHeldDetail: typeof HeldDetailType | null = null;

function LazyHeldDetail(props: { item: HeldCallItem; split: boolean; listRef: { current: HTMLElement | null } }) {
  const [Comp, setComp] = useState<typeof HeldDetailType | null>(() => cachedHeldDetail);
  useEffect(() => {
    if (Comp !== null) return;
    let gone = false;
    void import("./held-detail").then(m => {
      cachedHeldDetail = m.HeldDetail;
      if (!gone) setComp(() => m.HeldDetail);
    });
    return () => {
      gone = true;
    };
  }, [Comp === null]);
  return Comp !== null ? <Comp {...props} /> : <Spinner />;
}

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
function numberHint(prop: AskProperty): string | undefined {
  const whole = prop.type === "integer";
  if (prop.minimum !== undefined && prop.maximum !== undefined) {
    return whole ? `Whole number from ${prop.minimum} to ${prop.maximum}` : `Between ${prop.minimum} and ${prop.maximum}`;
  }
  if (prop.minimum !== undefined) return whole ? `Whole number, at least ${prop.minimum}` : `At least ${prop.minimum}`;
  if (prop.maximum !== undefined) return whole ? `Whole number, at most ${prop.maximum}` : `At most ${prop.maximum}`;
  return whole ? "Whole number" : undefined;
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
function AskDetail({ ask, split, listRef }: { ask: FlowAskItem; split: boolean; listRef: { current: HTMLElement | null } }) {
  const runId = ask.run.id;
  const leg = ask.leg;
  const [values, setValues] = useState<Record<string, unknown>>(() => initialValues(runId, leg, ask.form));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>(() => blankMap<string>());
  const [topError, setTopError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // On stack layouts (the pane narrower than 62.5 rem), keep TopBar quiet until `say` scrolls out of view (AS13, UX12).
  useEffect(() => {
    if (split) return;
    const el = titleRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    obs.observe(el);
    return () => obs.disconnect();
  }, [split, runId]);

  const gone = activeAskGone.value;
  const locked = submitting !== null || gone;
  const requiredSet = new Set(ask.form?.required ?? []);
  const backFromHome = !split && (history.state as { from?: string } | null)?.from === "/" && canGoBackTo("/");
  const wide = sideBar.value;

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

  const leaveAfterSubmit = (nextFocusId: string | null) => {
    if (split) {
      activeAsk.value = null;
      activeAskGone.value = false;
      replacePath("/waiting", true);
      syncDocumentTitle();
      setTimeout(() => {
        if (nextFocusId !== null) {
          const btn = listRef.current?.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(nextFocusId)}"]`);
          if (btn) {
            btn.focus();
            return;
          }
        }
        const emptyTitle = document.querySelector<HTMLElement>(".waiting-view .empty-title");
        if (emptyTitle) {
          emptyTitle.focus({ preventScroll: true });
          return;
        }
        focusViewTitle();
      });
      return;
    }
    const from = (history.state as { from?: string } | null)?.from;
    if ((from === "/" && canGoBackTo("/")) || (from === "/waiting" && canGoBackTo("/waiting"))) {
      history.back();
    } else {
      activeAsk.value = null;
      activeAskGone.value = false;
      replacePath("/waiting", true);
      void show({ place: "waiting", id: null }, {}, true);
    }
  };

  const dismissGone = () => {
    clearAskDraft(runId, leg);
    activeAsk.value = null;
    activeAskGone.value = false;
    if (split) {
      replacePath("/waiting", true);
      syncDocumentTitle();
      focusViewTitle();
      return;
    }
    if (canGoBackTo("/waiting")) {
      history.back();
      return;
    }
    replacePath("/waiting", true);
    syncDocumentTitle();
    void show({ place: "waiting", id: null }, {}, true);
  };

  const submitAnswer = async (ans: AskAnswer) => {
    if (submittingRef.current || locked) return;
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
    const idsBefore = (asksList.value ?? []).map(waitingId);
    const nextFocusId = nextSurvivingId(runId, idsBefore, idsBefore.filter(id => id !== runId));

    const res = await api<{ run?: { id: string }; leg?: number; error?: string; issues?: AskIssue[] }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/answer`,
      { method: "POST", body },
    );

    submittingRef.current = false;
    if (!who || me.value?.id !== who) return;

    const currentOpen = activeAsk.value;
    const stillOpen = mountedRef.current && currentOpen !== null && !isHeldCall(currentOpen) && currentOpen.run.id === runId && currentOpen.leg === leg;

    if (res.status === 202 || res.ok) {
      if (mountedRef.current) setSubmitting(null);
      removeAskLocal(runId, leg, true);
      announce(ASK_ANSWER_SENT);
      if (stillOpen) leaveAfterSubmit(nextFocusId);
      return;
    }

    if (res.status === 401) {
      remoteSignOut();
      return;
    }

    if (res.status === 404 || res.status === 409) {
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

    setTopError(said(answerError(res)));
  };

  const onFormSubmit = (event: Event) => {
    event.preventDefault();
    // AS13: Enter inside a text field submits ONLY when there is a single answer; never when 2+ answers exist.
    if (ask.answers.length === 1) {
      void submitAnswer(ask.answers[0]!);
    }
  };

  const goBackStack = () => {
    if (backFromHome || ((history.state as { from?: string } | null)?.from === "/waiting" && canGoBackTo("/waiting"))) {
      history.back();
    } else {
      up({ place: "waiting", id: null });
    }
  };

  const count = ask.answers.length;
  const actionsClass = count >= 4 ? "ask-actions many" : count >= 2 ? "ask-actions few" : "ask-actions single";
  const untilText = ask.until ? saidUntilFully(ask.until) : "";

  return (
    <>
      {!split ? (
        <TopBar
          title={scrolled ? <bdi dir="auto">{plainShown(ask.say)}</bdi> : ""}
          heading={false}
          quiet={!scrolled}
          back={{ label: backFromHome ? "Home" : "Waiting", onClick: goBackStack }}
          search={!wide ? openFind : undefined}
        />
      ) : null}
      <DetailPane split={split} id={`waiting:${runId}`} label={plainShown(ask.say)}>
        <div class="ask-detail">
          {!split ? <LiveBanner /> : null}
          {gone ? (
            <Banner tone="info" action={{ label: "Back to Waiting", onClick: dismissGone }}>
              {ASK_GONE_OPEN}
            </Banner>
          ) : null}
          <div class="ask-header">
            <p class="ask-from">
              <bdi dir="auto">{plainShown(askAttribution(ask.from))}</bdi>
            </p>
            <p class="ask-timing">
              Asked {saidWhenFully(ask.asked_at)}
              {untilText ? ` · Ends ${untilText}` : ""}
            </p>
            {split ? (
              <h2 class="ask-title" tabindex={-1} ref={titleRef}>
                <bdi dir="auto">{plainShown(ask.say)}</bdi>
              </h2>
            ) : (
              <h1 class="ask-title" tabindex={-1} ref={titleRef}>
                <bdi dir="auto">{plainShown(ask.say)}</bdi>
              </h1>
            )}
          </div>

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
                    busy={isBusy}
                    onClick={count === 1 ? undefined : () => void submitAnswer(ans)}
                  >
                    <bdi dir="auto">{plainShown(answerLabel(ans, count, ask.form !== undefined))}</bdi>
                  </Button>
                );
              })}
            </div>
          </form>
        </div>
      </DetailPane>
    </>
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
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [refusingAgent, setRefusingAgent] = useState<string | null>(null);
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
  const split = columns.value;
  const banner = notice.value;
  const hasWaiting = list !== null && list.length > 0;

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

  const notifBanner = notifError ? (
    <div ref={notifWrapRef}>
      <Banner
        tone="failure"
        action={{ label: WAITING_WORDS.notifyTryAgain, onClick: () => void handleTurnOnNotifications() }}
        secondAction={{
          label: WAITING_WORDS.notifyNotNow,
          onClick: dismissNotifBanner,
        }}
      >
        {notifError}
      </Banner>
    </div>
  ) : showNotifPrompt ? (
    <div ref={notifWrapRef}>
      <Banner
        tone="info"
        action={{ label: WAITING_WORDS.notifyTurnOn, onClick: () => void handleTurnOnNotifications() }}
        secondAction={{
          label: WAITING_WORDS.notifyNotNow,
          onClick: dismissNotifBanner,
        }}
      >
        {WAITING_WORDS.notifyPrompt}
      </Banner>
    </div>
  ) : showNotifOff ? (
    <div ref={notifWrapRef}>
      <Banner
        tone="info"
        action={{ label: WAITING_WORDS.notifyManageInSettings, onClick: () => go({ place: "settings", entry: "notifications" }) }}
        secondAction={{
          label: WAITING_WORDS.notifyOk,
          onClick: dismissNotifBanner,
        }}
      >
        {WAITING_WORDS.notifyOff}
      </Banner>
    </div>
  ) : showNotifDenied ? (
    <div ref={notifWrapRef}>
      <Banner
        tone="info"
        action={{
          label: WAITING_WORDS.notifyOk,
          onClick: dismissNotifBanner,
        }}
      >
        {WAITING_WORDS.notifyDenied}
      </Banner>
    </div>
  ) : null;

  const entries = list !== null ? groupWaitingItems(list) : [];
  const focusIds = entries.flatMap(e =>
    e.kind === "item"
      ? [waitingId(e.item)]
      : [`group:${e.agent.id}`, ...(expandedGroups[e.agent.id] ? e.items.map(i => i.id) : [])],
  );

  // LV6: recover focus inside the list when a focused row disappears live.
  useListFocus(listRef, focusIds);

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
    if (refusingAgent !== null) return;
    setRefusingAgent(agent.id);
    const who = me.value?.id;
    const res = await api<{ refused: number }>(`/api/v1/me/agents/${encodeURIComponent(agent.id)}/refuse-waiting`, { method: "POST" });
    setRefusingAgent(null);
    if (!who || me.value?.id !== who) return;

    if (res.ok) {
      removeAgentCallsLocal(agent.id);
      if (activeAsk.value !== null && isHeldCall(activeAsk.value) && activeAsk.value.agent.id === agent.id) {
        activeAskGone.value = true;
      }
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
      removeAgentCallsLocal(agent.id);
      if (activeAsk.value !== null && isHeldCall(activeAsk.value) && activeAsk.value.agent.id === agent.id) {
        activeAskGone.value = true;
      } else {
        notice.value = { text: WAITING_WORDS.requestGone, tone: "info" };
      }
      return;
    }
    notice.value = { text: said(answerError(res)), tone: "failure" };
  };

  const renderEntries = (asSplit: boolean) =>
    entries.map(entry => {
      if (entry.kind === "item") {
        const id = waitingId(entry.item);
        return (
          <AskRow
            key={id}
            ask={entry.item}
            state={asSplit && open !== null && waitingId(open) === id ? "focus" : undefined}
            onClick={() => go({ place: "waiting", id }, {}, !asSplit, asSplit ? null : "down")}
          />
        );
      }
      const isExpanded = Boolean(expandedGroups[entry.agent.id]);
      const isRefusing = refusingAgent === entry.agent.id;
      return (
        <li class="row-item held-group-item" key={`group:${entry.agent.id}`}>
          <div class="held-group-bar">
            <button
              class="row ask-row held-group-toggle"
              type="button"
              data-live-id={`group:${entry.agent.id}`}
              aria-expanded={isExpanded ? "true" : "false"}
              onClick={() => toggleGroup(entry.agent.id)}
            >
              <AgentIcon kind />
              <span class="row-text">
                <span class="ask-row-say">
                  <bdi dir="auto">{plainShown(entry.agent.name)}</bdi> · {WAITING_WORDS.waitingCount(entry.items.length)}
                </span>
                <span class="row-detail">{isExpanded ? WAITING_WORDS.hideRequests : WAITING_WORDS.showRequests}</span>
              </span>
            </button>
            <div class="held-group-action">
              <Button
                kind="plain"
                busy={isRefusing}
                disabled={refusingAgent !== null && !isRefusing}
                label={`Don’t allow all requests from ${plainShown(entry.agent.name)}`}
                onClick={() => void handleRefuseAll(entry.agent, entry.items.length)}
              >
                {WAITING_WORDS.dontAllowAll}
              </Button>
            </div>
          </div>
          {isExpanded ? (
            <ul class="list held-group-children" aria-label={plainShown(entry.agent.name)}>
              {entry.items.map(child => (
                <AskRow
                  key={child.id}
                  ask={child}
                  state={asSplit && open !== null && waitingId(open) === child.id ? "focus" : undefined}
                  onClick={() => go({ place: "waiting", id: child.id }, {}, !asSplit, asSplit ? null : "down")}
                />
              ))}
            </ul>
          ) : null}
        </li>
      );
    });

  // Stack detail view (the pane narrower than 62.5 rem) when an ask or agent request is open.
  if (!split && open !== null) {
    return (
      <div class="waiting-view">
        {isHeldCall(open) ? (
          <LazyHeldDetail key={waitingKey(open)} item={open} split={false} listRef={listRef} />
        ) : (
          <AskDetail key={waitingKey(open)} ask={open} split={false} listRef={listRef} />
        )}
      </div>
    );
  }

  // Stack offline deep-link failure view (`SC2`: keeps `/waiting/<id>` with "Try again").
  if (!split && open === null && banner?.tone === "failure") {
    return (
      <div class="waiting-view">
        <TopBar
          title="Waiting"
          back={{ label: "Waiting", onClick: () => go({ place: "waiting", id: null }) }}
          search={!wide ? openFind : undefined}
        />
        <Banner tone="failure" action={{ label: "Try again", onClick: () => void again() }}>
          {banner.text}
        </Banner>
      </div>
    );
  }

  // Stack seeking deep link spinner.
  if (!split && seeking.value) {
    return (
      <div class="waiting-view">
        <TopBar title="Waiting" search={!wide ? openFind : undefined} />
        <Spinner />
      </div>
    );
  }

  // The split (the pane 62.5 rem or wider).
  if (split) {
    const linkFailed = banner?.tone === "failure" && open === null;
    const empty = !linkFailed && list !== null && list.length === 0 && open === null && !seeking.value;
    return (
      <div class="waiting-view">
        <TopBar title="Waiting" lead />
        <LiveBanner />
        {notifBanner}
        {banner ? (
          <Banner tone={banner.tone} action={banner.tone === "failure" ? { label: "Try again", onClick: () => void again() } : undefined}>
            {banner.text}
          </Banner>
        ) : null}
        {linkFailed ? null : list === null && err === null && open === null ? (
          <Spinner />
        ) : list === null && err !== null && open === null ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadAsks() }}>
            {err}
          </Banner>
        ) : empty ? (
          <EmptyView sign="waiting" title={WAITING_WORDS.emptyTitle}>
            {WAITING_WORDS.emptySubtitle}
          </EmptyView>
        ) : (
          <ListSplit
            controlsId="waiting:list"
            class="waiting-split"
            print={open === null}
            nameSelector=".ask-row-say"
            nameLines={2}
            pane={
              <Pane id="waiting:list" label="Waiting" main print={open === null} class="waiting-list-pane" paneRef={listRef}>
                {list === null && err === null ? (
                  <Spinner />
                ) : list === null && err !== null ? (
                  <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadAsks() }}>
                    {err}
                  </Banner>
                ) : list !== null && list.length > 0 ? (
                  <List label="Waiting">{renderEntries(true)}</List>
                ) : (
                  <Empty>Nothing else is waiting.</Empty>
                )}
                {next !== null ? (
                  <div class="waiting-more">
                    {moreError ? <Banner tone="failure">{moreError}</Banner> : null}
                    <Button kind="plain" busy={loadingMore} onClick={() => void handleLoadMore()}>
                      Load more
                    </Button>
                  </div>
                ) : null}
              </Pane>
            }
          >
            <Pane id="waiting:detail" label={open !== null ? plainShown(waitingTitle(open, me.value?.directory)) : "Nothing chosen"} print={open !== null} class="waiting-detail-pane">
              {open !== null ? (
                isHeldCall(open) ? (
                  <LazyHeldDetail key={waitingKey(open)} item={open} split listRef={listRef} />
                ) : (
                  <AskDetail key={waitingKey(open)} ask={open} split listRef={listRef} />
                )
              ) : seeking.value ? (
                <Spinner />
              ) : (
                <EmptyView sign="waiting" title="Nothing chosen">
                  Choose an item to read and answer it here.
                </EmptyView>
              )}
            </Pane>
          </ListSplit>
        )}
      </div>
    );
  }

  // Stack list view (the pane narrower than 62.5 rem).
  return (
    <div class="waiting-view">
      <TopBar title="Waiting" search={!wide ? openFind : undefined} />
      <Pane id="waiting" label="Waiting" main print>
        <LiveBanner />
        {notifBanner}
        {banner ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
        {list === null && err === null ? (
          <Spinner />
        ) : list === null && err !== null ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadAsks() }}>
            {err}
          </Banner>
        ) : list!.length === 0 ? (
          <EmptyView sign="waiting" title={WAITING_WORDS.emptyTitle}>
            {WAITING_WORDS.emptySubtitle}
          </EmptyView>
        ) : (
          <div class="waiting-stack-list" ref={listRef}>
            <List label="Waiting" inset>
              {renderEntries(false)}
            </List>
            {next !== null ? (
              <div class="waiting-more">
                {moreError ? <Banner tone="failure">{moreError}</Banner> : null}
                <Button kind="plain" busy={loadingMore} onClick={() => void handleLoadMore()}>
                  Load more
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </Pane>
    </div>
  );
}
