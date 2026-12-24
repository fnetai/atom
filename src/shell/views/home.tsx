// Part 6b (UX1, UX12, AS11, AG14, SH4): Home — today's date, New note & Connect an agent,
// Waiting for you (up to 3, inline Allow/Don't Allow for held calls only), Carry on (up to 6,
// unsaved drafts winning), While you were away (up to 5 agent groups in a right column on wide
// screens), and a lazily loaded First day welcome when everything is brand new.

import type { ComponentType } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { announce, plainShown } from "../announce";
import { api } from "../api";
import {
  asksList,
  askRowTime,
  homeWaitingHint,
  isHeldCall,
  submitHeldCallAnswer,
  waitingId,
  waitingKey as itemKey,
  type HeldCallItem,
  type WaitingItem,
} from "../asks";
import { NETWORK_FAILED, SESSION_ENDED } from "../common-words";
import { HELD_DELETE_CONSEQUENCE, HELD_DONT_ALLOW, heldAtomLabel, heldCallPrimaryLabel, heldCallSentenceParts, heldCallSubline } from "../held-copy";
import { DIRECTORY, isFolder } from "../kinds";
import { onLiveNotice, onLiveReconnect, scheduleRefresh, useListFocus } from "../live";
import { MY_ATOMS } from "../names";
import { remoteSignOut } from "../session";
import { me, openFind, pendingOpenMode, type AtomSeen } from "../state";
import { AgentIcon, Banner, Button, Chevron, DocumentIcon, FolderIcon, IconButton, List, LiveBanner, Pane, SearchIcon, Section, TopBar, Waiting } from "../ui/components";
import { ensureCss } from "../ui/css";
import { columns, sideBar } from "../ui/layout";
import { locale, saidWhen } from "../when";
import { AskRow } from "./ask-row";
import type { RecoveryMark } from "./recovery-banners";
import agentsCss from "./agents.css" with { type: "file" };
import atomsMenuCss from "./atoms-menu.css" with { type: "file" };
import homeFirstCss from "./home-first.css" with { type: "file" };
import proofFieldsCss from "./proof-fields.css" with { type: "file" };
import "./home.css";

interface HomeCarryOnItem {
  id: string;
  name: string;
  type: string;
  kind: "draft" | "opened";
  at: string;
}

interface HomeAwayAtom {
  id: string;
  name: string;
  type: string;
}

interface HomeAwayGroup {
  agent: { id: string; name: string };
  verb: "created" | "changed" | "moved";
  at: string;
  count: number;
  sample: HomeAwayAtom[];
}

interface HomePayload {
  waiting: { asks: WaitingItem[]; more: boolean; count?: number; count_more?: boolean; error?: string };
  carry_on: { items: HomeCarryOnItem[]; more: boolean; error?: string };
  away: { groups: HomeAwayGroup[]; more: boolean; error?: string };
  start: { can_create: boolean; has_agent: boolean };
  first_day: boolean;
}

type PartStatus = "loading" | "loaded" | "failed";

interface WaitingPartState {
  status: PartStatus;
  asks: WaitingItem[];
  more: boolean;
  error: string | null;
}

interface CarryOnPartState {
  status: PartStatus;
  items: HomeCarryOnItem[];
  more: boolean;
  error: string | null;
}

interface AwayPartState {
  status: PartStatus;
  groups: HomeAwayGroup[];
  more: boolean;
  error: string | null;
}

interface SettledRow {
  text: string;
  tone: "info" | "failure";
  minHeightRem: number;
  sticky: boolean;
}

type HomePartName = "waiting" | "carry_on" | "away";

/** Delay before removing a cleanly answered inline row so a fast double-tap cannot hit the next row's button (H7). */
const INLINE_SETTLE_MS = 650;

/** Today's date formatted in the shell's English locale with the browser's regional order. */
export function todayTitle(now = new Date()): string {
  return new Intl.DateTimeFormat(locale(), { weekday: "long", day: "numeric", month: "long" }).format(now);
}

/** Local start of yesterday in epoch ms, used for `GET /api/v1/me/home?since=`. */
function localSinceMs(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
}

const iso = (s: string) => <bdi dir="auto">{plainShown(s)}</bdi>;

function heldSub(a: HeldCallItem, d?: string | null) {
  const t = a.touch;
  if (a.action === "move" && t.to) return <>to “{iso(heldAtomLabel(t.to, d))}”</>;
  if (a.action === "create" && t.parent) return <>in “{iso(heldAtomLabel(t.parent, d))}”</>;
  const s = heldCallSubline(a, d);
  return s ? iso(s) : null;
}

function awaySentence(group: HomeAwayGroup) {
  const who = iso(group.agent.name);
  const s = group.sample;
  if (group.count === 1 && s[0] !== undefined) {
    return (
      <>
        {who} {group.verb} “{iso(s[0].name)}”
      </>
    );
  }
  if (group.count === 2 && s[0] !== undefined && s[1] !== undefined) {
    return (
      <>
        {who} {group.verb} “{iso(s[0].name)}” and “{iso(s[1].name)}”
      </>
    );
  }
  return (
    <>
      {who} {group.verb} {group.count.toLocaleString("en")} atoms
    </>
  );
}

function awaySampleText(group: HomeAwayGroup) {
  if (group.count <= 2 || group.sample.length === 0) return null;
  const shown = group.sample.slice(0, 2);
  const rest = Math.max(0, group.count - shown.length);
  return (
    <>
      {shown.map((a, idx) => (
        <>
          {idx > 0 ? ", " : null}“{iso(a.name)}”
        </>
      ))}
      {rest > 0 ? `, and ${rest.toLocaleString("en")} more` : null}
    </>
  );
}

type FirstDayComp = ComponentType<{
  name: string | undefined;
  canCreate: boolean;
  onWriteNote: () => void;
  onConnectAgent: () => void;
  onAllActivity: () => void;
}>;
type NewFileComp = ComponentType<{
  folder: AtomSeen;
  onClose: () => void;
  onCreated: (atom: AtomSeen) => void;
}>;
type AgentSheetsMod = typeof import("./agent-sheets");

let cachedFirstDay: FirstDayComp | null = null;
let cachedNewFile: NewFileComp | null = null;
let cachedAgentSheets: AgentSheetsMod | null = null;

export function Home() {
  const waitingRef = useRef<HTMLDivElement>(null);
  const carryRef = useRef<HTMLDivElement>(null);
  const awayRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const prevWaitingHeight = useRef<number | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const inlineBusyRef = useRef(false);

  // H9: never reorder or drop rows while a pointer or finger is down; buffer passive refreshes until pointerup.
  const pointerDownRef = useRef(false);
  const pendingPayloadRef = useRef<HomePayload | null>(null);
  const settledTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const [waitingPart, setWaitingPart] = useState<WaitingPartState>({ status: "loading", asks: [], more: false, error: null });
  const [carryOnPart, setCarryOnPart] = useState<CarryOnPartState>({ status: "loading", items: [], more: false, error: null });
  const [awayPart, setAwayPart] = useState<AwayPartState>({ status: "loading", groups: [], more: false, error: null });
  const [startInfo, setStartInfo] = useState<{ can_create: boolean; has_agent: boolean }>({ can_create: false, has_agent: false });
  const [firstDay, setFirstDay] = useState(false);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);

  const [inlineBusy, setInlineBusy] = useState<{ id: string; choice: "allow" | "refuse" } | null>(null);
  const [waitingInlineErr, setWaitingInlineErr] = useState<string | null>(null);
  const [settledRows, setSettledRows] = useState<Record<string, SettledRow>>({});
  const settledRowsRef = useRef<Record<string, SettledRow>>({});
  settledRowsRef.current = settledRows;

  const [FirstDayView, setFirstDayView] = useState<FirstDayComp | null>(() => cachedFirstDay);
  const [newNoteOpen, setNewNoteOpen] = useState(false);
  const [NewFileView, setNewFileView] = useState<NewFileComp | null>(() => cachedNewFile);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [agentSheets, setAgentSheets] = useState<AgentSheetsMod | null>(() => cachedAgentSheets);
  const [revealedKey, setRevealedKey] = useState<{ name: string; token: string } | null>(null);
  const [sheetErr, setSheetErr] = useState<string | null>(null);

  const [recState, setRecState] = useState<{
    items: RecoveryMark[];
    platform: string | null;
    local: boolean;
    Comp: ComponentType<{ recoveries: RecoveryMark[]; platform: string | null; local: boolean; onRemove: (id: string) => void }> | null;
  }>({ items: [], platform: null, local: true, Comp: null });
  const [scrolled, setScrolled] = useState(false);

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
      const settled = settledRowsRef.current;
      setWaitingPart(prev => {
        // Keep any currently settling/sticky row in place until dismissed or its settle timer finishes (H7).
        const activeSettledIds = Object.keys(settled);
        if (activeSettledIds.length === 0) {
          return { status: "loaded", asks: d.waiting.asks, more: d.waiting.more, error: null };
        }
        const incomingIds = new Set(d.waiting.asks.map(waitingId));
        const kept = prev.asks.filter(a => activeSettledIds.includes(waitingId(a)) && !incomingIds.has(waitingId(a)));
        const merged = [...kept, ...d.waiting.asks];
        return { status: "loaded", asks: merged, more: d.waiting.more, error: null };
      });
      if (asksList.value === null) {
        const badgeCount = typeof d.waiting.count === "number" ? d.waiting.count : d.waiting.asks.length;
        const badgeMore = d.waiting.count_more === true;
        homeWaitingHint.value = { count: badgeCount, more: badgeMore };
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
    const onPointerDown = () => {
      pointerDownRef.current = true;
    };
    const onPointerUp = () => {
      if (!pointerDownRef.current) return;
      pointerDownRef.current = false;
      // Defer flush to a macrotask so any click dispatched after pointerup hits the exact row tapped (H9).
      setTimeout(() => flushPendingPayload(), 0);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      for (const timer of settledTimersRef.current.values()) clearTimeout(timer);
      settledTimersRef.current.clear();
    };
  }, [flushPendingPayload]);

  const fetchHome = useCallback(async (passive: boolean, retryOnly?: HomePartName) => {
    const who = me.value?.id;
    if (!who) return;
    if (!passive && retryOnly === undefined) {
      setHomeError(null);
    }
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
      if (retryOnly === "waiting") {
        setWaitingPart(prev => ({ ...prev, status: "failed", error: msg }));
      } else if (retryOnly === "carry_on") {
        setCarryOnPart(prev => ({ ...prev, status: "failed", error: msg }));
      } else if (retryOnly === "away") {
        setAwayPart(prev => ({ ...prev, status: "failed", error: msg }));
      } else if (!loadedOnce) {
        setHomeError(msg);
      }
      return;
    }

    if (passive && pointerDownRef.current) {
      // H9: hold passive updates while a pointer/finger is pressed so rows never move under it.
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

  // Lazy-load First day view + stylesheet only when first_day is true (zero bytes in steady-state Home).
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

  // On a phone the floating scrolled bar appears only once the large date heading scrolls out of view (H2).
  useEffect(() => {
    const title = titleRef.current;
    if (!title || typeof IntersectionObserver === "undefined") return;
    const watch = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    watch.observe(title);
    return () => watch.disconnect();
  }, []);

  const openNewNote = () => {
    if (directory === null) return;
    setSheetErr(null);
    setNewNoteOpen(true);
    if (cachedNewFile !== null) {
      if (NewFileView === null) setNewFileView(() => cachedNewFile);
      return;
    }
    void Promise.all([import("./new-file-sheet"), ensureCss(atomsMenuCss)]).then(
      ([mod]) => {
        cachedNewFile = mod.NewFileSheet;
        if (mountedRef.current) setNewFileView(() => mod.NewFileSheet);
      },
      () => {
        if (mountedRef.current) {
          setNewNoteOpen(false);
          setSheetErr(NETWORK_FAILED);
        }
      },
    );
  };

  const openConnectAgent = () => {
    setSheetErr(null);
    setCreatingAgent(true);
    if (cachedAgentSheets !== null) {
      if (agentSheets === null) setAgentSheets(cachedAgentSheets);
      return;
    }
    void Promise.all([import("./agent-sheets"), ensureCss(agentsCss, proofFieldsCss)]).then(
      ([mod]) => {
        cachedAgentSheets = mod;
        if (mountedRef.current) setAgentSheets(mod);
      },
      () => {
        if (mountedRef.current) {
          setCreatingAgent(false);
          setSheetErr(NETWORK_FAILED);
        }
      },
    );
  };

  const dismissSettledRow = useCallback((id: string) => {
    const prevTimer = settledTimersRef.current.get(id);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      settledTimersRef.current.delete(id);
    }
    setSettledRows(prev => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setWaitingPart(prev => ({
      ...prev,
      asks: prev.asks.filter(a => waitingId(a) !== id),
    }));
    scheduleRefresh("home", () => fetchHome(true));
  }, [fetchHome]);

  const settleRowInPlace = useCallback((id: string, text: string, tone: "info" | "failure", sticky: boolean) => {
    const rowEl = waitingRef.current?.querySelector<HTMLElement>(`[data-held-row="${CSS.escape(id)}"]`);
    const rootFontSize = typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 : 16;
    const minHeightRem = rowEl ? Number((rowEl.offsetHeight / rootFontSize).toFixed(3)) : 0;
    setSettledRows(prev => ({
      ...prev,
      [id]: { text, tone, minHeightRem, sticky },
    }));
    if (!sticky) {
      const existing = settledTimersRef.current.get(id);
      if (existing !== undefined) clearTimeout(existing);
      const timer = setTimeout(() => {
        settledTimersRef.current.delete(id);
        if (!mountedRef.current) return;
        const finishRemove = () => {
          if (!mountedRef.current) return;
          if (pointerDownRef.current) {
            // H9: wait until finger/pointer is released before collapsing the settled slot.
            const waitRelease = () => {
              window.removeEventListener("pointerup", waitRelease, true);
              window.removeEventListener("pointercancel", waitRelease, true);
              setTimeout(() => finishRemove(), 0);
            };
            window.addEventListener("pointerup", waitRelease, true);
            window.addEventListener("pointercancel", waitRelease, true);
            return;
          }
          dismissSettledRow(id);
        };
        finishRemove();
      }, INLINE_SETTLE_MS);
      settledTimersRef.current.set(id, timer);
    }
  }, [dismissSettledRow]);

  const handleInlineHeldAction = async (item: HeldCallItem, choice: "allow" | "refuse") => {
    if (inlineBusyRef.current) return;
    if (item.id in settledRowsRef.current) return;
    if (choice === "allow" && item.needs_proof) {
      // Proof-required deletes open the Waiting detail screen for passkey/password confirmation (H7).
      go({ place: "waiting", id: item.id }, {}, true, !columns.value ? "down" : null);
      return;
    }
    inlineBusyRef.current = true;
    setWaitingInlineErr(null);
    setInlineBusy({ id: item.id, choice });
    try {
      const outcome = await submitHeldCallAnswer(item.id, choice);
      if (!mountedRef.current || outcome === null) return;

      if (outcome.kind === "allowed") {
        settleRowInPlace(item.id, "Allowed.", "info", false);
        announce("Allowed.");
        scheduleRefresh("home", () => fetchHome(true));
        return;
      }
      if (outcome.kind === "refused") {
        settleRowInPlace(item.id, "You didn’t allow it.", "info", false);
        announce("You didn’t allow it.");
        scheduleRefresh("home", () => fetchHome(true));
        return;
      }
      if (outcome.kind === "session_ended") {
        remoteSignOut();
        return;
      }
      if (outcome.kind === "needs_proof") {
        go({ place: "waiting", id: item.id }, {}, true, !columns.value ? "down" : null);
        return;
      }
      if (outcome.kind === "gone") {
        // H7: answered elsewhere meanwhile — keep the row's slot calmly in place without jumping under the finger.
        settleRowInPlace(item.id, "This request is no longer waiting.", "info", true);
        announce("This request is no longer waiting.");
        scheduleRefresh("home", () => fetchHome(true));
        return;
      }
      const { said } = await import("../words");
      if (!mountedRef.current) return;
      if (outcome.kind === "stale") {
        const msg = said("held_call.stale");
        settleRowInPlace(item.id, msg, "info", true);
        announce(msg);
        scheduleRefresh("home", () => fetchHome(true));
        return;
      }
      if (outcome.kind === "failed") {
        const msg = said(outcome.failure);
        settleRowInPlace(item.id, msg, "failure", true);
        announce(msg);
        scheduleRefresh("home", () => fetchHome(true));
        return;
      }
      setWaitingInlineErr(outcome.code === "network.failed" ? NETWORK_FAILED : outcome.code === "session.ended" ? SESSION_ENDED : said(outcome.code));
    } finally {
      inlineBusyRef.current = false;
      if (mountedRef.current) setInlineBusy(null);
    }
  };

  const title = todayTitle();
  const wide = sideBar.value;
  const ready = loadedOnce || homeError !== null;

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
  }, [ready, waitingSig, waitingPart.more, waitingPart.status, waitingInlineErr]);

  const myDirAtom: AtomSeen | null = directory !== null ? { id: directory, name: MY_ATOMS, type: DIRECTORY } : null;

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
                  <Button kind="primary" onClick={openNewNote}>
                    New note
                  </Button>
                ) : null}
                <Button kind="plain" onClick={openConnectAgent}>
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
                onWriteNote={openNewNote}
                onConnectAgent={openConnectAgent}
                onAllActivity={() => go({ place: "activity", tab: "runs", id: null })}
              />
            ) : (
              <Waiting />
            )
          ) : (
            <div class="home-columns">
              <div class="home-main">
                <div ref={waitingRef} data-home-part="waiting">
                  {showWaiting ? (
                    <Section
                      id="waiting-heading"
                      title="Waiting for you"
                      action={waitingPart.more ? { label: "See all", onClick: () => go({ place: "waiting", id: null }) } : undefined}
                    >
                      {waitingInlineErr ? <Banner tone="failure">{waitingInlineErr}</Banner> : null}
                      {waitingPart.status === "failed" ? (
                        <Banner tone="failure" action={{ label: "Try again", onClick: () => void fetchHome(false, "waiting") }}>
                          {waitingPart.error ?? NETWORK_FAILED}
                        </Banner>
                      ) : (
                        <List labelledby="waiting-heading" inset>
                          {waitingPart.asks.map(ask => {
                            const id = waitingId(ask);
                            if (!isHeldCall(ask)) {
                              return (
                                <AskRow
                                  key={id}
                                  ask={ask}
                                  onClick={() => go({ place: "waiting", id }, {}, true, !columns.value ? "down" : null)}
                                />
                              );
                            }
                            const settled = settledRows[ask.id];
                            if (settled !== undefined) {
                              return (
                                <li
                                  class="home-held-item"
                                  key={id}
                                  data-held-row={ask.id}
                                  data-held-settled="1"
                                  style={settled.minHeightRem > 0 ? { minHeight: `${settled.minHeightRem}rem` } : undefined}
                                >
                                  <div class={settled.tone === "failure" ? "home-held-settled failure" : "home-held-settled"} role="status">
                                    <p class="home-held-settled-text">{settled.text}</p>
                                    {settled.sticky ? (
                                      <Button kind="quiet" onClick={() => dismissSettledRow(ask.id)}>
                                        Dismiss
                                      </Button>
                                    ) : null}
                                  </div>
                                </li>
                              );
                            }
                            const p = heldCallSentenceParts(ask, directory);
                            const sub = heldSub(ask, directory);
                            const time = askRowTime({ asked_at: ask.held_at, until: ask.until });
                            const rowBusy = inlineBusy !== null && inlineBusy.id === ask.id;
                            return (
                              <li class="home-held-item" key={id} data-held-row={ask.id}>
                                <button
                                  class="row ask-row"
                                  type="button"
                                  data-live-id={id}
                                  onClick={() => go({ place: "waiting", id }, {}, true, !columns.value ? "down" : null)}
                                >
                                  <AgentIcon kind />
                                  <span class="row-text">
                                    <span class="ask-row-say">
                                      {iso(p.who)} {p.verb} {p.target !== undefined ? <>“{iso(p.target)}”</> : p.fallback}
                                    </span>
                                    <span class="row-detail">
                                      {sub}
                                      {sub && time ? " · " : ""}
                                      {time ? <span class="ask-row-time">{time}</span> : null}
                                    </span>
                                  </span>
                                  <Chevron />
                                </button>
                                {ask.action === "delete" ? <p class="home-held-consequence">{HELD_DELETE_CONSEQUENCE}</p> : null}
                                <div class="home-held-actions">
                                  <Button
                                    kind={ask.needs_proof ? "danger" : "primary"}
                                    busy={rowBusy && inlineBusy?.choice === "allow"}
                                    disabled={rowBusy && inlineBusy?.choice !== "allow"}
                                    onClick={() => void handleInlineHeldAction(ask, "allow")}
                                  >
                                    {heldCallPrimaryLabel(ask)}
                                  </Button>
                                  <Button
                                    kind="plain"
                                    busy={rowBusy && inlineBusy?.choice === "refuse"}
                                    disabled={rowBusy && inlineBusy?.choice !== "refuse"}
                                    onClick={() => void handleInlineHeldAction(ask, "refuse")}
                                  >
                                    {HELD_DONT_ALLOW}
                                  </Button>
                                </div>
                              </li>
                            );
                          })}
                        </List>
                      )}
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

              {showAway ? (
                <aside class="home-aside" ref={awayRef} data-home-part="away" aria-label="While you were away">
                  <Section
                    id="away-heading"
                    title="While you were away"
                    action={{ label: "All activity", onClick: () => go({ place: "activity", tab: "agents", id: null }) }}
                  >
                    {awayPart.status === "failed" ? (
                      <Banner tone="failure" action={{ label: "Try again", onClick: () => void fetchHome(false, "away") }}>
                        {awayPart.error ?? NETWORK_FAILED}
                      </Banner>
                    ) : (
                      <List labelledby="away-heading" inset>
                        {awayPart.groups.map((group, idx) => {
                          const samples = awaySampleText(group);
                          const when = saidWhen(group.at);
                          return (
                            <li class="row-item" key={`${group.agent.id}:${group.at}:${idx}`}>
                              <button
                                class="row home-away-row"
                                type="button"
                                data-live-id={`away:${group.agent.id}:${idx}`}
                                onClick={() => {
                                  if (group.count === 1 && group.sample[0] !== undefined) {
                                    go({ place: "atoms", id: group.sample[0].id });
                                  } else {
                                    go({ place: "activity", tab: "agents", id: null });
                                  }
                                }}
                              >
                                <AgentIcon kind />
                                <span class="row-text">
                                  <span class="home-away-say">{awaySentence(group)}</span>
                                  {samples !== null ? <span class="home-away-samples">{samples}</span> : null}
                                  {when ? <span class="home-away-time">{when}</span> : null}
                                </span>
                                <Chevron />
                              </button>
                            </li>
                          );
                        })}
                      </List>
                    )}
                  </Section>
                </aside>
              ) : null}
            </div>
          )}
        </div>
      </Pane>

      {newNoteOpen && myDirAtom !== null && NewFileView !== null ? (
        <NewFileView
          folder={myDirAtom}
          onClose={() => setNewNoteOpen(false)}
          onCreated={made => {
            pendingOpenMode.value = { id: made.id, mode: "edit" };
            go({ place: "atoms", id: made.id });
          }}
        />
      ) : null}

      {creatingAgent && agentSheets !== null ? (
        <agentSheets.CreateAgentSheet
          onClose={() => setCreatingAgent(false)}
          onCreated={created => {
            setCreatingAgent(false);
            if (created.key !== undefined) {
              setRevealedKey({ name: created.name, token: created.key.token });
            }
            void fetchHome(true);
          }}
        />
      ) : null}

      {revealedKey !== null && agentSheets !== null ? (
        <agentSheets.AgentKeyRevealSheet
          agentName={revealedKey.name}
          keyValue={revealedKey.token}
          onClose={() => setRevealedKey(null)}
        />
      ) : null}
    </>
  );
}
