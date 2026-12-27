// Part 6b (UX1, UX12, AS11, AG14, SH4, LV6): Home — today's date, New note & Connect an agent,
// Waiting for you (lazy), Carry on (up to 6, unsaved drafts winning), While you were away (lazy),
// and a lazily loaded First day welcome when everything is brand new.

import type { ComponentType } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { isAnswerGuarded } from "../answer-guard-core";
import { plainShown } from "../announce";
import { api } from "../api";
import { asksList, homeWaitingHint, waitingId, waitingKey as itemKey, type WaitingItem } from "../asks";
import { NETWORK_FAILED } from "../common-words";
import { chunkFailureMessage, classifyChunkFailure, type ChunkFailureKind } from "../stale-build";
import { onLiveNotice, onLiveReconnect, scheduleRefresh, useListFocus } from "../live";
import { remoteSignOut } from "../session";
import { homeWatchedAtomIds, me, notice, openFind, pendingOpenMode } from "../state";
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
  waiting: { asks: WaitingItem[]; more: boolean; count?: number; count_more?: boolean };
  carry_on: { items: HomeCarryOnItem[]; more: boolean };
  away: { groups: HomeAwayGroup[]; more: boolean };
  start: { can_create: boolean; has_agent: boolean };
  first_day: boolean;
}

interface CarryOnPartState {
  items: HomeCarryOnItem[];
  more: boolean;
}

/** Today's date formatted in the shell's English locale with the browser's regional order. */
export function todayTitle(now = new Date()): string {
  return new Intl.DateTimeFormat(locale(), { weekday: "long", day: "numeric", month: "long" }).format(now);
}

/** Local start of yesterday in epoch ms, used for `GET /api/v1/me/home?since=`. */
function localSinceMs(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
}

const FOLDER_TYPES = new Set(["atom.folder", "atom.user.directory", "gateway", "registry", "triggers", "vault", "agents", "held", "runs"]);

const iso = (s: string) => <bdi dir="auto">{plainShown(s)}</bdi>;

type FirstDayComp = typeof import("./home-first").HomeFirstDay;
type WaitingComp = typeof import("./home-waiting").HomeWaitingSection;
type AwayComp = typeof import("./home-away").HomeAwaySection;
type SheetsComp = typeof import("./home-sheets").HomeSheets;

let cachedFirstDay: FirstDayComp | null = null;
let cachedWaiting: WaitingComp | null = null;
let cachedAway: AwayComp | null = null;
let cachedSheets: SheetsComp | null = null;

function useLazyPart<T>(need: boolean, initial: T | null, load: () => Promise<T>): [T | null, ChunkFailureKind | null, () => void] {
  const [view, setView] = useState<T | null>(() => initial);
  const [failKind, setFailKind] = useState<ChunkFailureKind | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!need || view !== null) return;
    let gone = false;
    setFailKind(null);
    void load().then(
      comp => {
        if (!gone) setView(() => comp);
      },
      () => {
        if (gone) return;
        void classifyChunkFailure().then(kind => {
          if (!gone && kind !== "signed_out") setFailKind(kind);
        });
      },
    );
    return () => {
      gone = true;
    };
  }, [need, view, tries]);
  return [view, failKind, () => setTries(n => n + 1)];
}

export function Home() {
  const waitingRef = useRef<HTMLDivElement>(null);
  const carryRef = useRef<HTMLDivElement>(null);
  const awayRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const prevWait = useRef<{ raw: number; total: number } | null>(null);
  const lastScrollRef = useRef<number | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const everReadyRef = useRef(false);

  // LV6: never reorder or drop rows while a pointer or finger is down; buffer passive refreshes until pointerup.
  const pointerDownRef = useRef(false);
  const pendingPayloadRef = useRef<HomePayload | null>(null);

  const [waitingPart, setWaitingPart] = useState<HomeWaitingPart>({ asks: [], more: false });
  const [carryOnPart, setCarryOnPart] = useState<CarryOnPartState>({ items: [], more: false });
  const [awayPart, setAwayPart] = useState<HomeAwayPart>({ groups: [], more: false });
  const [startInfo, setStartInfo] = useState<{ can_create: boolean; has_agent: boolean }>({ can_create: false, has_agent: true });
  const [firstDay, setFirstDay] = useState(false);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [sheet, setSheet] = useState<"note" | "agent" | null>(null);
  const [sheetErr, setSheetErr] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);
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

    setWaitingPart({ asks: d.waiting.asks, more: d.waiting.more });
    if (asksList.value === null) {
      const badgeCount = typeof d.waiting.count === "number" ? d.waiting.count : d.waiting.asks.length;
      homeWaitingHint.value = { count: badgeCount, more: d.waiting.count_more === true };
    }
    setCarryOnPart({ items: d.carry_on.items, more: d.carry_on.more });
    setAwayPart({ groups: d.away.groups, more: d.away.more });

    // Watch all atoms currently named on Home (<= 6 Carry on + <= 10 Away samples) so nested renames/Bin moves update live.
    const named: string[] = [];
    for (const item of d.carry_on.items) {
      if (!named.includes(item.id)) named.push(item.id);
    }
    for (const group of d.away.groups) {
      for (const a of group.sample) {
        if (!named.includes(a.id)) named.push(a.id);
      }
    }
    const prevWatched = homeWatchedAtomIds.value;
    if (named.length !== prevWatched.length || named.some((id, i) => prevWatched[i] !== id)) {
      homeWatchedAtomIds.value = named;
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
      // Defer flush to a macrotask so any click dispatched after pointerup hits the exact row tapped (LV6).
      setTimeout(() => flushPendingPayload(), 0);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    return () => {
      mountedRef.current = false;
      homeWatchedAtomIds.value = [];
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };
  }, [flushPendingPayload]);

  const fetchHome = useCallback(async (passive: boolean) => {
    const who = me.value?.id;
    if (!who) return;
    if (!passive) setHomeError(null);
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
      if (!loadedOnce) setHomeError(msg);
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

    const clearRec = () => setRecState(prev => (prev.items.length > 0 ? { items: [], platform: null, local: true, Comp: prev.Comp } : prev));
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
        } else clearRec();
      });
    } else clearRec();

    const unsubNotice = onLiveNotice(ev => {
      if (ev.kind === "reset") {
        scheduleRefresh("home", () => fetchHome(true));
        return;
      }
      const watched = homeWatchedAtomIds.value;
      const atomHit =
        ev.atoms !== undefined &&
        ev.atoms.some(id => (directory !== null && id === directory) || watched.includes(id));
      const relevant = Boolean(ev.asks) || Boolean(ev.activity) || atomHit;
      if (!relevant) return;
      scheduleRefresh("home", () => fetchHome(true));
    });
    const unsubReconnect = onLiveReconnect(reconnect => {
      if (!reconnect) return;
      scheduleRefresh("home", () => fetchHome(true));
    });
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        scheduleRefresh("home", () => fetchHome(true));
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      gone = true;
      unsubNotice();
      unsubReconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [directory]);

  const showFirstDay =
    loadedOnce &&
    firstDay &&
    waitingPart.asks.length === 0 &&
    carryOnPart.items.length === 0 &&
    awayPart.groups.length === 0;

  const showWaiting = !showFirstDay && waitingPart.asks.length > 0;
  const showCarryOn = !showFirstDay && carryOnPart.items.length > 0;
  const showAway = !showFirstDay && awayPart.groups.length > 0;
  const showEmptyDay = loadedOnce && homeError === null && !showFirstDay && !showWaiting && !showCarryOn && !showAway;

  // Lazy-load section views only when needed (SH4: keeps Home entry <= 150 KiB in compiled binary).
  const [FirstDayView, firstDayFailed, retryFirstDay] = useLazyPart(firstDay, cachedFirstDay, () =>
    Promise.all([import("./home-first"), ensureCss(homeFirstCss)]).then(([m]) => (cachedFirstDay = m.HomeFirstDay)),
  );
  const [WaitingView, waitingFailed, retryWaiting] = useLazyPart(showWaiting, cachedWaiting, () =>
    Promise.all([import("./home-waiting"), ensureCss(homeWaitingCss, askRowCss)]).then(([m]) => (cachedWaiting = m.HomeWaitingSection)),
  );
  const [AwayView, awayFailed, retryAway] = useLazyPart(showAway, cachedAway, () =>
    Promise.all([import("./home-away"), ensureCss(homeAwayCss)]).then(([m]) => (cachedAway = m.HomeAwaySection)),
  );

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
        void classifyChunkFailure().then(k => {
          if (!mountedRef.current) return;
          setSheet(null);
          if (k !== "signed_out" && k !== "updated") setSheetErr(chunkFailureMessage(k));
        });
      },
    );
  };

  // On a phone the floating scrolled bar appears only once the large date heading scrolls out of view (UX12).
  useEffect(() => {
    const title = titleRef.current;
    if (!title || typeof IntersectionObserver === "undefined") return;
    const watch = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    watch.observe(title);
    return () => watch.disconnect();
  }, []);

  const title = todayTitle();
  const wide = sideBar.value;
  // Wait for every lazy section the first payload needs (or its load failure) so Carry on never jumps on first paint,
  // then latch ready so live arrivals on a scrolled Home anchor smoothly without unmounting the page (AS14).
  const partsReady =
    homeError !== null ||
    (loadedOnce &&
      (showFirstDay
        ? FirstDayView !== null || firstDayFailed !== null
        : (!showWaiting || WaitingView !== null || waitingFailed !== null) && (!showAway || AwayView !== null || awayFailed !== null)));
  if (partsReady) everReadyRef.current = true;
  const ready = everReadyRef.current || partsReady;

  const openActivity = (tab: "runs" | "agents") => go({ place: "activity", tab, id: null }, {}, true, !wide ? "down" : null);
  const failBanner = (kind: ChunkFailureKind, onClick: () => void) => (
    <Banner tone="failure" action={{ label: "Try again", onClick }}>
      {chunkFailureMessage(kind)}
    </Banner>
  );

  // LV6: recover focus independently within each Home section.
  useListFocus(waitingRef, waitingPart.asks.map(waitingId));
  useListFocus(carryRef, carryOnPart.items.map(i => `carry:${i.id}`));
  useListFocus(awayRef, awayPart.groups.map((g, idx) => `away:${g.agent.id}:${idx}`));

  const waitingSig = waitingPart.asks.map(a => itemKey(a)).join("\0");
  // Track the person's scroll position so a browser clamp on shrink is not applied a second time.
  // Cleared on unmount, wide/narrow switch, or while `!ready`; zero timers or pending state.
  useEffect(() => {
    if (!ready) {
      lastScrollRef.current = null;
      return;
    }
    const pane = wide ? paneRef.current : null;
    const target: EventTarget = pane ?? window;
    const read = () => (pane ? pane.scrollTop : window.scrollY);
    lastScrollRef.current = read();
    const onScroll = () => {
      lastScrollRef.current = read();
    };
    target.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      target.removeEventListener("scroll", onScroll);
      lastScrollRef.current = null;
    };
  }, [ready, wide]);
  const hasNext = showCarryOn || showEmptyDay || !showAway;
  // AS14: anchor scroll only when Waiting above the viewport changes height, never double-pulling after browser clamp.
  useLayoutEffect(() => {
    if (!ready) {
      prevWait.current = null;
      return;
    }
    const el = waitingRef.current;
    const raw = el?.offsetHeight ?? 0;
    const total = raw > 0 && hasNext && el?.parentElement ? raw + (parseFloat(getComputedStyle(el.parentElement).rowGap) || 0) : raw;
    const prev = prevWait.current;
    prevWait.current = { raw, total };
    if (prev === null || prev.raw === raw || prev.total === total || el === null) return;
    const pane = sideBar.value ? paneRef.current : null;
    const cur = pane ? pane.scrollTop : window.scrollY;
    const maxNow = pane ? pane.scrollHeight - pane.clientHeight : document.documentElement.scrollHeight - window.innerHeight;
    const last = lastScrollRef.current;
    const base = last !== null && cur >= maxNow - 1 && last > maxNow ? last : cur;
    if (base <= 0) return;
    const next = Math.max(0, Math.min(maxNow, base + (total - prev.total)));
    if (pane) pane.scrollTop = next;
    else window.scrollTo(0, next);
    lastScrollRef.current = pane ? pane.scrollTop : window.scrollY;
  }, [ready, waitingSig, waitingPart.more, WaitingView !== null, waitingFailed, hasNext]);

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
            {ready && homeError === null && !showFirstDay && ((startInfo.can_create && directory !== null) || !startInfo.has_agent) ? (
              <div class="home-actions">
                {startInfo.can_create && directory !== null ? (
                  <Button kind="primary" onClick={() => openSheet("note")}>
                    New note
                  </Button>
                ) : null}
                {!startInfo.has_agent ? (
                  <Button kind="plain" onClick={() => openSheet("agent")}>
                    Connect an agent
                  </Button>
                ) : null}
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

          {notice.value && (n => <Banner tone={n.tone}>{n.text}</Banner>)(notice.value)}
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
                onAllActivity={() => openActivity("runs")}
              />
            ) : firstDayFailed === "updated" ? null : failBanner(firstDayFailed!, retryFirstDay)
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
                      onRefresh={() => scheduleRefresh("home", () => fetchHome(true))}
                      onDropLocal={dropWaitingLocal}
                    />
                  ) : showWaiting && waitingFailed !== null && waitingFailed !== "updated" ? (
                    <Section
                      id="waiting-heading"
                      title="Waiting for you"
                      action={waitingPart.more ? { label: "See all", onClick: () => go({ place: "waiting", id: null }) } : undefined}
                    >
                      {failBanner(waitingFailed, retryWaiting)}
                    </Section>
                  ) : null}
                </div>

                {showCarryOn ? (
                  <div ref={carryRef} data-home-part="carry-on">
                    <Section
                      id="carry-on-heading"
                      title="Carry on"
                      action={carryOnPart.more && directory !== null ? { label: "See all", onClick: () => go({ place: "atoms", id: directory }) } : undefined}
                    >
                      <List labelledby="carry-on-heading" inset>
                        {carryOnPart.items.map(item => {
                          const folder = FOLDER_TYPES.has(item.type) || item.type.endsWith(".folder");
                          const when = saidWhen(item.at);
                          return (
                            <li class="row-item" key={item.id}>
                              <button
                                class="row"
                                type="button"
                                data-live-id={`carry:${item.id}`}
                                data-carry-id={item.id}
                                onClick={() => {
                                  if (isAnswerGuarded()) return;
                                  if (item.kind === "draft") {
                                    pendingOpenMode.value = { id: item.id, mode: "edit", caret: "end", origin: document.activeElement };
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
                      <Button kind="quiet" onClick={() => openActivity("runs")}>
                        All activity
                      </Button>
                    </div>
                  </div>
                ) : !showAway ? (
                  <div class="home-foot">
                    <Button kind="quiet" onClick={() => openActivity("runs")}>
                      All activity
                    </Button>
                  </div>
                ) : null}
              </div>

              {showAway ? (
                AwayView !== null ? (
                  <AwayView part={awayPart} awayRef={awayRef} />
                ) : awayFailed !== null && awayFailed !== "updated" ? (
                  <aside class="home-aside" ref={awayRef} data-home-part="away" aria-label="While you were away">
                    <Section
                      id="away-heading"
                      title="While you were away"
                      action={{ label: "All activity", onClick: () => openActivity("agents") }}
                    >
                      {failBanner(awayFailed, retryAway)}
                    </Section>
                  </aside>
                ) : null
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
