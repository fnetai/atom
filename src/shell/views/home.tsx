// Part 6b (UX1, UX12, AS11, AG14, SH4): Home — today's date, New note & Connect an agent,
// Waiting for you (lazy), Carry on (up to 6, unsaved drafts winning), While you were away (lazy),
// and a lazily loaded First day welcome when everything is brand new.

import type { ComponentType } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { plainShown } from "../announce";
import { api } from "../api";
import { asksList, homeWaitingHint, waitingId, waitingKey as itemKey, type WaitingItem } from "../asks";
import { NETWORK_FAILED } from "../common-words";
import { isFolder } from "../kinds";
import { onLiveNotice, onLiveReconnect, scheduleRefresh, useListFocus } from "../live";
import { remoteSignOut } from "../session";
import { me, openFind, pendingOpenMode } from "../state";
import { Banner, Button, Chevron, DocumentIcon, FolderIcon, IconButton, List, LiveBanner, Pane, SearchIcon, Section, TopBar, Waiting } from "../ui/components";
import { ensureCss } from "../ui/css";
import { sideBar } from "../ui/layout";
import { locale, saidWhen } from "../when";
import type { HomeAwayGroup, HomeAwayPart } from "./home-away";
import type { HomeWaitingPart } from "./home-waiting";
import type { RecoveryMark } from "./recovery-banners";
import askRowCss from "./ask-row.css" with { type: "file" };
import homeAwayCss from "./home-away.css" with { type: "file" };
import homeFirstCss from "./home-first.css" with { type: "file" };
import homeWaitingCss from "./home-waiting.css" with { type: "file" };
import "./home.css";

interface HomeCarryOnItem {
  id: string;
  name: string;
  type: string;
  kind: "draft" | "opened";
  at: string;
}

interface HomePayload {
  waiting: { asks: WaitingItem[]; more: boolean; count?: number; count_more?: boolean; error?: string };
  carry_on: { items: HomeCarryOnItem[]; more: boolean; error?: string };
  away: { groups: HomeAwayGroup[]; more: boolean; error?: string };
  start: { can_create: boolean; has_agent: boolean };
  first_day: boolean;
}

type PartStatus = "loading" | "loaded" | "failed";
type HomePartName = "waiting" | "carry_on" | "away";

interface CarryOnPartState {
  status: PartStatus;
  items: HomeCarryOnItem[];
  more: boolean;
  error: string | null;
}

/** Today's date formatted in the shell's English locale with the browser's regional order. */
export function todayTitle(now = new Date()): string {
  return new Intl.DateTimeFormat(locale(), { weekday: "long", day: "numeric", month: "long" }).format(now);
}

/** Local start of yesterday in epoch ms, used for `GET /api/v1/me/home?since=`. */
function localSinceMs(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
}

const iso = (s: string) => <bdi dir="auto">{plainShown(s)}</bdi>;

type FirstDayComp = typeof import("./home-first").HomeFirstDay;
type WaitingComp = typeof import("./home-waiting").HomeWaitingSection;
type AwayComp = typeof import("./home-away").HomeAwaySection;
type SheetsComp = typeof import("./home-sheets").HomeSheets;

let cachedFirstDay: FirstDayComp | null = null;
let cachedWaiting: WaitingComp | null = null;
let cachedAway: AwayComp | null = null;
let cachedSheets: SheetsComp | null = null;

export function Home() {
  const waitingRef = useRef<HTMLDivElement>(null);
  const carryRef = useRef<HTMLDivElement>(null);
  const awayRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const prevWaitingHeight = useRef<number | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  // H9: never reorder or drop rows while a pointer or finger is down; buffer passive refreshes until pointerup.
  const pointerDownRef = useRef(false);
  const pendingPayloadRef = useRef<HomePayload | null>(null);

  const [waitingPart, setWaitingPart] = useState<HomeWaitingPart>({ status: "loading", asks: [], more: false, error: null });
  const [carryOnPart, setCarryOnPart] = useState<CarryOnPartState>({ status: "loading", items: [], more: false, error: null });
  const [awayPart, setAwayPart] = useState<HomeAwayPart>({ status: "loading", groups: [], more: false, error: null });
  const [startInfo, setStartInfo] = useState<{ can_create: boolean; has_agent: boolean }>({ can_create: false, has_agent: false });
  const [firstDay, setFirstDay] = useState(false);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [sheet, setSheet] = useState<"note" | "agent" | null>(null);
  const [sheetErr, setSheetErr] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);

  const [FirstDayView, setFirstDayView] = useState<FirstDayComp | null>(() => cachedFirstDay);
  const [WaitingView, setWaitingView] = useState<WaitingComp | null>(() => cachedWaiting);
  const [AwayView, setAwayView] = useState<AwayComp | null>(() => cachedAway);
  const [SheetsView, setSheetsView] = useState<SheetsComp | null>(() => cachedSheets);

  const [recState, setRecState] = useState<{
    items: RecoveryMark[];
    platform: string | null;
    local: boolean;
    Comp: ComponentType<{ recoveries: RecoveryMark[]; platform: string | null; local: boolean; onRemove: (id: string) => void }> | null;
  }>({ items: [], platform: null, local: true, Comp: null });

  const user = me.value;
  const directory = user?.directory ?? null;

  const applyHomePayload = useCallback((d: HomePayload) => {
    setHomeError(null);
    setLoadedOnce(true);
    setStartInfo(d.start);
    setFirstDay(Boolean(d.first_day));

    if (d.waiting.error) {
      setWaitingPart({ status: "failed", asks: [], more: false, error: d.waiting.error });
    } else {
      setWaitingPart({ status: "loaded", asks: d.waiting.asks, more: d.waiting.more, error: null });
      if (asksList.value === null) {
        const badgeCount = typeof d.waiting.count === "number" ? d.waiting.count : d.waiting.asks.length;
        homeWaitingHint.value = { count: badgeCount, more: d.waiting.count_more === true };
      }
    }

    if (d.carry_on.error) {
      setCarryOnPart({ status: "failed", items: [], more: false, error: d.carry_on.error });
    } else {
      setCarryOnPart({ status: "loaded", items: d.carry_on.items, more: d.carry_on.more, error: null });
    }

    if (d.away.error) {
      setAwayPart({ status: "failed", groups: [], more: false, error: d.away.error });
    } else {
      setAwayPart({ status: "loaded", groups: d.away.groups, more: d.away.more, error: null });
    }
  }, []);

  const flushPendingPayload = useCallback(() => {
    if (!mountedRef.current || pointerDownRef.current) return;
    const pending = pendingPayloadRef.current;
    if (pending === null) return;
    pendingPayloadRef.current = null;
    applyHomePayload(pending);
  }, [applyHomePayload]);

  useEffect(() => {
    mountedRef.current = true;
    const onDown = () => {
      pointerDownRef.current = true;
    };
    const onUp = () => {
      if (!pointerDownRef.current) return;
      pointerDownRef.current = false;
      // Defer flush to a macrotask so any click dispatched after pointerup hits the exact row tapped (H9).
      setTimeout(() => flushPendingPayload(), 0);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };
  }, [flushPendingPayload]);

  const fetchHome = useCallback(async (passive: boolean, retryOnly?: HomePartName) => {
    const who = me.value?.id;
    if (!who) return;
    if (!passive && retryOnly === undefined) setHomeError(null);
    const res = await api<HomePayload>(`/api/v1/me/home?since=${localSinceMs()}`, passive ? { passive: true } : {});
    if (!mountedRef.current || me.value?.id !== who) return;
    if (!res.ok || res.data === null) {
      if (passive) return;
      const code = res.status === 0 ? "network.failed" : (res.data as { error?: string } | null)?.error;
      let msg: string;
      if (code === "network.failed") msg = NETWORK_FAILED;
      else if (code === "session.ended" || code === "session.unknown") {
        remoteSignOut();
        return;
      } else {
        const { said } = await import("../words");
        if (!mountedRef.current || me.value?.id !== who) return;
        msg = said(code);
      }
      if (retryOnly === "waiting") setWaitingPart(prev => ({ ...prev, status: "failed", error: msg }));
      else if (retryOnly === "carry_on") setCarryOnPart(prev => ({ ...prev, status: "failed", error: msg }));
      else if (retryOnly === "away") setAwayPart(prev => ({ ...prev, status: "failed", error: msg }));
      else if (!loadedOnce) setHomeError(msg);
      return;
    }

    if (passive && pointerDownRef.current) {
      pendingPayloadRef.current = res.data;
      return;
    }
    pendingPayloadRef.current = null;
    applyHomePayload(res.data);
  }, [applyHomePayload, loadedOnce]);

  useEffect(() => {
    const who = me.value?.id ?? null;
    let gone = false;
    void fetchHome(false);

    if (me.value?.recoveries === true) {
      void api<{ recoveries: RecoveryMark[]; platform?: string; local?: boolean }>("/api/v1/me/recoveries").then(res => {
        if (gone || me.value === null || me.value.id !== who) return;
        if (res.ok && res.data && Array.isArray(res.data.recoveries) && res.data.recoveries.length > 0) {
          const items = res.data.recoveries;
          const platform = res.data.platform ?? null;
          const local = res.data.local ?? true;
          void import("./recovery-banners").then(m => {
            if (gone || me.value === null || me.value.id !== who) return;
            setRecState({ items, platform, local, Comp: m.RecoveryBanners });
          });
        } else {
          setRecState(prev => (prev.items.length > 0 ? { items: [], platform: null, local: true, Comp: prev.Comp } : prev));
        }
      });
    } else {
      setRecState(prev => (prev.items.length > 0 ? { items: [], platform: null, local: true, Comp: prev.Comp } : prev));
    }

    const unsubNotice = onLiveNotice(ev => {
      const relevant =
        ev.kind === "reset" ||
        Boolean(ev.asks) ||
        Boolean(ev.activity) ||
        (directory !== null && (ev.atoms?.includes(directory) ?? false));
      if (!relevant) return;
      scheduleRefresh("home", () => fetchHome(true));
    });
    const unsubReconnect = onLiveReconnect(reconnect => {
      if (!reconnect) return;
      scheduleRefresh("home", () => fetchHome(true));
    });
    return () => {
      gone = true;
      unsubNotice();
      unsubReconnect();
    };
  }, [directory]);

  const showFirstDay =
    loadedOnce &&
    firstDay &&
    waitingPart.status === "loaded" &&
    waitingPart.asks.length === 0 &&
    carryOnPart.status === "loaded" &&
    carryOnPart.items.length === 0 &&
    awayPart.status === "loaded" &&
    awayPart.groups.length === 0;

  const showWaiting = !showFirstDay && (waitingPart.status === "failed" || waitingPart.asks.length > 0);
  const showCarryOn = !showFirstDay && (carryOnPart.status === "failed" || carryOnPart.items.length > 0);
  const showAway = !showFirstDay && (awayPart.status === "failed" || awayPart.groups.length > 0);
  const showEmptyDay = loadedOnce && homeError === null && !showFirstDay && !showWaiting && !showCarryOn && !showAway;

  // Lazy-load section views only when needed (SH4: keeps Home entry <= 150 KiB in compiled binary).
  useEffect(() => {
    if (!firstDay || cachedFirstDay !== null) return;
    let gone = false;
    void Promise.all([import("./home-first"), ensureCss(homeFirstCss)]).then(([m]) => {
      cachedFirstDay = m.HomeFirstDay;
      if (!gone && mountedRef.current) setFirstDayView(() => m.HomeFirstDay);
    });
    return () => {
      gone = true;
    };
  }, [firstDay]);

  useEffect(() => {
    if (!showWaiting || cachedWaiting !== null) return;
    let gone = false;
    void Promise.all([import("./home-waiting"), ensureCss(homeWaitingCss, askRowCss)]).then(([m]) => {
      cachedWaiting = m.HomeWaitingSection;
      if (!gone && mountedRef.current) setWaitingView(() => m.HomeWaitingSection);
    });
    return () => {
      gone = true;
    };
  }, [showWaiting]);

  useEffect(() => {
    if (!showAway || cachedAway !== null) return;
    let gone = false;
    void Promise.all([import("./home-away"), ensureCss(homeAwayCss)]).then(([m]) => {
      cachedAway = m.HomeAwaySection;
      if (!gone && mountedRef.current) setAwayView(() => m.HomeAwaySection);
    });
    return () => {
      gone = true;
    };
  }, [showAway]);

  const openSheet = (kind: "note" | "agent") => {
    if (kind === "note" && directory === null) return;
    setSheetErr(null);
    setSheet(kind);
    if (cachedSheets !== null) {
      if (SheetsView === null) setSheetsView(() => cachedSheets);
      return;
    }
    void import("./home-sheets").then(
      m => {
        cachedSheets = m.HomeSheets;
        if (mountedRef.current) setSheetsView(() => m.HomeSheets);
      },
      () => {
        if (mountedRef.current) {
          setSheet(null);
          setSheetErr(NETWORK_FAILED);
        }
      },
    );
  };

  // On a phone the floating scrolled bar appears only once the large date heading scrolls out of view (H2).
  useEffect(() => {
    const title = titleRef.current;
    if (!title || typeof IntersectionObserver === "undefined") return;
    const watch = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    watch.observe(title);
    return () => watch.disconnect();
  }, []);

  const title = todayTitle();
  const wide = sideBar.value;
  const ready = loadedOnce || homeError !== null;

  // LV6: recover focus independently within each Home section.
  useListFocus(waitingRef, waitingPart.asks.map(waitingId));
  useListFocus(carryRef, carryOnPart.items.map(i => `carry:${i.id}`));
  useListFocus(awayRef, awayPart.groups.map((g, idx) => `away:${g.agent.id}:${idx}`));

  const waitingSig = waitingPart.asks.map(a => itemKey(a)).join("\0");
  // AS14: anchor scroll across height changes of "Waiting for you" while scrolled down on Home.
  useLayoutEffect(() => {
    if (!ready) {
      prevWaitingHeight.current = null;
      return;
    }
    const h = waitingRef.current?.offsetHeight ?? 0;
    const prev = prevWaitingHeight.current;
    prevWaitingHeight.current = h;
    const pane = sideBar.value ? paneRef.current : null;
    if (prev !== null && prev !== h && (pane ? pane.scrollTop : window.scrollY) > 0) {
      if (pane) pane.scrollBy(0, h - prev);
      else window.scrollBy(0, h - prev);
    }
  }, [ready, waitingSig, waitingPart.more, waitingPart.status, WaitingView !== null]);

  const dropWaitingLocal = useCallback((id: string) => {
    setWaitingPart(prev => ({ ...prev, asks: prev.asks.filter(a => waitingId(a) !== id) }));
  }, []);

  return (
    <>
      {!wide && scrolled ? (
        <div class="home-phone-bar">
          <TopBar
            title={title}
            heading={false}
            actions={
              <IconButton label="Search" onClick={openFind}>
                <SearchIcon />
              </IconButton>
            }
          />
        </div>
      ) : null}
      <Pane id="home" label={title} main print paneRef={paneRef}>
        <div class={showAway ? "home has-away" : "home"}>
          <LiveBanner />
          <header class="home-head">
            <div class="home-title-row">
              <h1 class="home-title" tabindex={-1} ref={titleRef}>
                {title}
              </h1>
              {!wide ? (
                <IconButton label="Search" onClick={openFind}>
                  <SearchIcon />
                </IconButton>
              ) : null}
            </div>
            {loadedOnce && !showFirstDay ? (
              <div class="home-actions">
                {startInfo.can_create && directory !== null ? (
                  <Button kind="primary" onClick={() => openSheet("note")}>
                    New note
                  </Button>
                ) : null}
                <Button kind="plain" onClick={() => openSheet("agent")}>
                  Connect an agent
                </Button>
              </div>
            ) : null}
          </header>

          {recState.Comp !== null && recState.items.length > 0 ? (
            <recState.Comp
              recoveries={recState.items}
              platform={recState.platform}
              local={recState.local}
              onRemove={id => setRecState(prev => ({ ...prev, items: prev.items.filter(item => item.id !== id) }))}
            />
          ) : null}

          {sheetErr ? <Banner tone="failure">{sheetErr}</Banner> : null}

          {!ready ? (
            <Waiting />
          ) : homeError !== null ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void fetchHome(false) }}>
              {homeError}
            </Banner>
          ) : showFirstDay ? (
            FirstDayView ? (
              <FirstDayView
                name={user?.name}
                canCreate={startInfo.can_create && directory !== null}
                onWriteNote={() => openSheet("note")}
                onConnectAgent={() => openSheet("agent")}
                onAllActivity={() => go({ place: "activity", tab: "runs", id: null })}
              />
            ) : (
              <Waiting />
            )
          ) : (
            <div class="home-columns">
              <div class="home-main">
                <div ref={waitingRef} data-home-part="waiting">
                  {WaitingView !== null ? (
                    <WaitingView
                      part={waitingPart}
                      directory={directory}
                      waitingRef={waitingRef}
                      pointerDownRef={pointerDownRef}
                      onRetry={() => void fetchHome(false, "waiting")}
                      onRefresh={() => scheduleRefresh("home", () => fetchHome(true))}
                      onDropLocal={dropWaitingLocal}
                    />
                  ) : null}
                </div>

                {showCarryOn ? (
                  <div ref={carryRef} data-home-part="carry-on">
                    <Section
                      id="carry-on-heading"
                      title="Carry on"
                      action={carryOnPart.more && directory !== null ? { label: "See all", onClick: () => go({ place: "atoms", id: directory }) } : undefined}
                    >
                      {carryOnPart.status === "failed" ? (
                        <Banner tone="failure" action={{ label: "Try again", onClick: () => void fetchHome(false, "carry_on") }}>
                          {carryOnPart.error ?? NETWORK_FAILED}
                        </Banner>
                      ) : (
                        <List labelledby="carry-on-heading" inset>
                          {carryOnPart.items.map(item => {
                            const folder = isFolder({ id: item.id, name: item.name, type: item.type });
                            const when = saidWhen(item.at);
                            return (
                              <li class="row-item" key={item.id}>
                                <button
                                  class="row"
                                  type="button"
                                  data-live-id={`carry:${item.id}`}
                                  data-carry-id={item.id}
                                  onClick={() => {
                                    if (item.kind === "draft") {
                                      pendingOpenMode.value = { id: item.id, mode: "edit" };
                                    }
                                    go({ place: "atoms", id: item.id });
                                  }}
                                >
                                  {folder ? <FolderIcon /> : <DocumentIcon />}
                                  <span class="row-text">
                                    <span class="row-title">{iso(item.name)}</span>
                                    <span class="row-detail">
                                      {item.kind === "draft" ? (
                                        <>
                                          <span class="home-draft-mark">Unsaved draft</span>
                                          {when ? ` · ${when}` : null}
                                        </>
                                      ) : (
                                        `Opened${when ? ` ${when}` : ""}`
                                      )}
                                    </span>
                                  </span>
                                  <Chevron />
                                </button>
                              </li>
                            );
                          })}
                        </List>
                      )}
                    </Section>
                  </div>
                ) : null}

                {showEmptyDay ? (
                  <div class="home-empty-day">
                    <p class="home-empty-day-text">Nothing waiting or open yet today.</p>
                    <div class="home-foot">
                      {directory !== null ? (
                        <Button kind="plain" onClick={() => go({ place: "atoms", id: directory })}>
                          Open My Atoms
                        </Button>
                      ) : null}
                      <Button kind="quiet" onClick={() => go({ place: "activity", tab: "runs", id: null })}>
                        All activity
                      </Button>
                    </div>
                  </div>
                ) : !showAway ? (
                  <div class="home-foot">
                    <Button kind="quiet" onClick={() => go({ place: "activity", tab: "runs", id: null })}>
                      All activity
                    </Button>
                  </div>
                ) : null}
              </div>

              {showAway && AwayView !== null ? (
                <AwayView
                  part={awayPart}
                  awayRef={awayRef}
                  onRetry={() => void fetchHome(false, "away")}
                />
              ) : null}
            </div>
          )}
        </div>
      </Pane>

      {sheet !== null && SheetsView !== null ? (
        <SheetsView
          kind={sheet}
          directory={directory}
          onClose={() => setSheet(null)}
          onError={setSheetErr}
          onAgentCreated={() => void fetchHome(true)}
        />
      ) : null}
    </>
  );
}
