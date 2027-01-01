// UX1, UX20, UX21: the shell's frame once someone signed in. A wide screen holds the places in a
// side bar, whole or a rail, beside the view, the frame the height of the window and each pane
// scrolling on its own; a phone shows one view at a time with the places in a bar at the bottom,
// the page scrolling as one. The view shown is the app that is open, else the place chosen.

import { announced } from "../announce";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { ComponentChildren, ComponentProps, ComponentType } from "preact";
import mark from "../../../assets/atom-mark.svg";
import { go as goTo, refocusPending } from "../address";
import { api } from "../api";
import { askBadge } from "../asks";
import { focusHead, focusLoading, focusShown } from "../focus";
import { signOut, start } from "../session";
import { asking, atomsBin, atomsOpen, chosenApp, closeFind, commandSheet, doorRoute, finding, me, meaningNoticePending, notice, opened, openFind, place, sheetOpener, stopAllOpen, takeBeforeFind, told, unreached, updateDot, type PlaceId } from "../state";
import { ActivityIcon, AtomsIcon, Banner, Button, HomeIcon, Pane, PersonIcon, SideBar, SitesIcon, TabBar, TopBar, Waiting, WaitingIcon, type Place } from "../ui/components";
import { NETWORK_FAILED } from "../common-words";
import { visibleChars } from "../../shared/shown";
import { lazyPart } from "../lazy-part";
import { chunkFailureMessage, classifyChunkFailure, reloadAfterUpdate, UPDATED_MESSAGE, updateReloadBusy, updateReloadError, updateReloadNeeded } from "../stale-build";
import { rail, sideBar, toggleRail } from "../ui/layout";
import { scrollKeys } from "../panes";
import { Home } from "./home";
import "./shell.css";
import askRowCss from "./ask-row.css" with { type: "file" };
import actionMenuCss from "../ui/action-menu.css" with { type: "file" };
import badgeCss from "../ui/badge.css" with { type: "file" };
import crumbsCss from "../ui/crumbs.css" with { type: "file" };
import doorCss from "../ui/door.css" with { type: "file" };
import draftBarCss from "../ui/draft-bar.css" with { type: "file" };
import emptyViewCss from "../ui/empty-view.css" with { type: "file" };
import fieldCss from "../ui/field.css" with { type: "file" };
import formControlsCss from "../ui/form-controls.css" with { type: "file" };
import keyValueCss from "../ui/key-value.css" with { type: "file" };
import listDetailCss from "../ui/list-detail.css" with { type: "file" };
import partsCss from "../ui/parts.css" with { type: "file" };
import selectionBarCss from "../ui/selection-bar.css" with { type: "file" };
import sheetCss from "../ui/sheet.css" with { type: "file" };
import splitCss from "../ui/split.css" with { type: "file" };
import undoToastCss from "../ui/undo-toast.css" with { type: "file" };
import activityCss from "./activity.css" with { type: "file" };
import agentsCss from "./agents.css" with { type: "file" };
import appViewCss from "./app-view.css" with { type: "file" };
import consentCss from "./consent.css" with { type: "file" };
import findCss from "./find.css" with { type: "file" };
import inspectorCss from "./inspector.css" with { type: "file" };
import newFileSheetCss from "./new-file-sheet.css" with { type: "file" };
import proofFieldsCss from "./proof-fields.css" with { type: "file" };
import settingsCss from "./settings.css" with { type: "file" };
import sitesCss from "./sites.css" with { type: "file" };
import vaultCss from "./vault.css" with { type: "file" };
import waitingCss from "./waiting.css" with { type: "file" };
import youCss from "./you.css" with { type: "file" };

/** SH4: lazy-loads non-Home views and their stylesheets in parallel before mount (zero FOUC, Home well under 150 KiB). */
function lazyView<P extends object = Record<string, never>>(
  load: () => Promise<ComponentType<P>>,
  styles: readonly string[],
  mode?: "quiet" | "unreached",
  onFail?: () => void,
  frame?: (content: ComponentChildren, props: P, state: "waiting" | "slow" | "failed") => ComponentChildren,
): ComponentType<P> {
  return lazyPart({
    load,
    styles,
    mode,
    onFail,
    frame,
    onQuietFail: () => {
      closeFind();
      const before = takeBeforeFind();
      setTimeout(() => {
        if (before !== null && before.isConnected) before.focus();
      });
    },
    onReady: refocusPending,
  });
}

const ldCss = [sheetCss, fieldCss, emptyViewCss, formControlsCss, partsCss, splitCss, listDetailCss];
const SignIn = lazyView<ComponentProps<typeof import("./sign-in").SignIn>>(() => import("./sign-in").then(m => m.SignIn), [doorCss, fieldCss], "unreached");
const Welcome = lazyView<ComponentProps<typeof import("./welcome").Welcome>>(() => import("./welcome").then(m => m.Welcome), [doorCss, fieldCss], "unreached");
const Approve = lazyView(() => import("./approve").then(m => m.Approve), [doorCss, fieldCss, proofFieldsCss], "unreached");
const WaitingView = lazyView(() => import("./waiting").then(m => m.default), [...ldCss, keyValueCss, actionMenuCss, waitingCss, askRowCss]);
const Atoms = lazyView(
  () => import("./atoms").then(m => m.readyAtoms()),
  [...ldCss, crumbsCss, draftBarCss, keyValueCss, actionMenuCss, selectionBarCss, undoToastCss, newFileSheetCss, appViewCss, inspectorCss, proofFieldsCss],
);
const Sites = lazyView(() => import("./sites").then(m => m.Sites), [crumbsCss, partsCss, actionMenuCss, emptyViewCss, splitCss, listDetailCss, sitesCss]);
const ActivityView = lazyView(() => import("./activity").then(m => m.default), [...ldCss, badgeCss, keyValueCss, activityCss, inspectorCss, agentsCss]);
const VaultView = lazyView(() => import("./vault").then(m => m.Vault), [...ldCss, badgeCss, crumbsCss, actionMenuCss, vaultCss, proofFieldsCss]);
const You = lazyView(
  () => import("./you").then(m => m.You),
  [...ldCss, badgeCss, actionMenuCss, doorCss, youCss, proofFieldsCss, agentsCss],
  undefined,
  undefined,
  (content, _props, state) => (
    <>
      <TopBar title="You" lead place={!sideBar.value} search={sideBar.value ? undefined : openFind} />
      <Pane id="you-loading" label="You" main>
        {content}
        {state !== "waiting" ? (
          <div class="you-sign-out-fallback">
            <Button kind="plain" onClick={() => void signOut()}>
              Sign out
            </Button>
          </div>
        ) : null}
      </Pane>
    </>
  ),
);
const SettingsView = lazyView(() => import("./settings").then(m => m.Settings), [...ldCss, settingsCss, proofFieldsCss]);
const AppView = lazyView(() => import("./app-view").then(m => m.AppView), [draftBarCss, appViewCss, sheetCss, undoToastCss]);
const Find = lazyView(() => import("./find").then(m => m.Find), [emptyViewCss, partsCss, actionMenuCss, findCss], "quiet");
/** SH13: the sheet that asks consent, only when an app asks it. */
const Consent = lazyView<ComponentProps<typeof import("./consent").Consent>>(() => import("./consent").then(m => m.Consent), [sheetCss, consentCss]);
const chunkNotice = (clear: () => void) => () => {
  clear();
  void classifyChunkFailure().then(k => {
    if (k !== "signed_out" && k !== "updated") notice.value = { text: chunkFailureMessage(k), tone: "failure" };
  });
};
/** AG11: global Stop all agents confirmation sheet, loaded only when opened. */
const StopAllAgents = lazyView(
  () => import("./stop-all-agents").then(m => m.StopAllAgentsSheet),
  [sheetCss],
  "quiet",
  chunkNotice(() => {
    stopAllOpen.value = false;
  }),
);
/** SC7: lazy command-opened "New note" / "Connect an agent" sheet (0 extra bytes in Home). */
const CommandSheetView = lazyView(
  () => import("./home-sheets").then(m => m.CommandSheet),
  [sheetCss, fieldCss, formControlsCss, partsCss, newFileSheetCss],
  "quiet",
  chunkNotice(() => {
    commandSheet.value = null;
  }),
);
/** SM11: shell-wide one-time outside-service notice banner, loaded only when pending. */
const MeaningNotice = lazyView(() => import("./meaning-notice").then(m => m.MeaningNotice), [], "quiet");

const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const go = (to: PlaceId) => () => {
  if (to !== "settings") chosenApp.value = null;
  goTo(
    to === "atoms" || to === "sites" || to === "waiting"
      ? { place: to, id: null }
      : to === "activity"
        ? { place: to, tab: "runs", id: null }
        : to === "vault"
          ? { place: to, name: null }
          : { place: to },
  );
};

/** UX21: the key S: the letter where the layout gives a Latin one (Dvorak and Colemak keep S), else the key where QWERTY has it. */
function isS(event: KeyboardEvent): boolean {
  return /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === "s" : event.code === "KeyS";
}

/** FL2: layout-safe `.` key match for `⌘⇧.` (US QWERTY emits `">"` with Shift, code `"Period"`). */
function isPeriod(event: KeyboardEvent): boolean {
  return event.key === "." || event.key === ">" || event.code === "Period";
}

export function Shell() {
  const signedIn = me.value !== null;
  // SC6 (⌘K/Ctrl+K Find), UX21 (⌃⌘S rail toggle on Apple), and FL2 (⌘⇧. system atoms toggle on Apple).
  useLayoutEffect(() => {
    if (!signedIn) return;
    const onKey = (event: KeyboardEvent) => {
      const mac = isMac();
      if (mac && event.ctrlKey && event.metaKey && !event.altKey && !event.shiftKey && isS(event)) {
        if (!sideBar.value || focusShown.value || asking.value !== null || finding.value || document.querySelector("dialog[open]") !== null) return;
        event.preventDefault();
        toggleRail();
        return;
      }
      if (mac && event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey && isPeriod(event)) {
        if (asking.value !== null || finding.value || document.querySelector("dialog[open]") !== null) return;
        const target = event.target as HTMLElement | null;
        if (target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
        event.preventDefault();
        void import("../prefs").then(m => m.toggleShowSystemAtoms());
        return;
      }
      const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      if (asking.value !== null) return;
      event.preventDefault();
      openFind();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [signedIn]);
  // UX20: the keys that scroll scroll the view's main pane where the focus is on its title or on nothing.
  useLayoutEffect(() => (signedIn ? scrollKeys() : undefined), [signedIn]);
  // DI9 + SM11: check Settings update dot (admins only) and pending outside-service meaning notice (all signed-in users).
  const uid = me.value?.id ?? null;
  const isAdmin = me.value?.admin === true;
  useEffect(() => {
    if (uid === null) {
      updateDot.value = false;
      meaningNoticePending.value = false;
      return;
    }
    const ctrl = new AbortController();
    const check = <T,>(path: string, set: (d: T | null) => void) =>
      void api<T>(path, { passive: true, signal: ctrl.signal }).then(res => {
        if (!ctrl.signal.aborted && me.value?.id === uid) set(res.ok ? res.data : null);
      });
    if (isAdmin) check<{ available?: unknown }>("/api/v1/system/update", d => (updateDot.value = d?.available != null));
    else updateDot.value = false;
    check<{ notice_pending?: boolean }>("/api/v1/system/meaning", d => (meaningNoticePending.value = d?.notice_pending === true));
    return () => ctrl.abort();
  }, [uid, isAdmin]);
  const prevModal = useRef(false);
  const shellCapturedOpener = useRef<Element | null>(null);
  let screen: ComponentChildren;
  // UX5: until Atom has said who is signed in, neither the way to sign in nor a view: waiting, after
  // 100 ms; and where Atom cannot be reached, that, with a way to try again.
  if (!told.value) {
    screen = unreached.value ? (
      <main class="unreached">
        <Banner tone="failure" action={{ label: "Try again", onClick: () => void start() }}>
          {NETWORK_FAILED}
        </Banner>
      </main>
    ) : (
      <Waiting />
    );
  } else if (me.value === null) {
    screen = doorRoute.value === "welcome" ? <Welcome signedIn={start} /> : <SignIn signedIn={start} />;
  } else if (doorRoute.value === "approve") {
    return <Approve />;
  } else {
  const wide = sideBar.value;
  const shortcut = isMac() ? "⌘K" : "Ctrl K";
  const waitingNav = askBadge();
  const places: Place[] = [
    { id: "home", label: "Home", icon: <HomeIcon />, current: place.value === "home" && opened.value === null, onClick: go("home") },
    {
      id: "waiting",
      label: "Waiting",
      icon: <WaitingIcon />,
      current: place.value === "waiting" && opened.value === null,
      badge: waitingNav.badge,
      ariaLabel: waitingNav.ariaLabel,
      onClick: go("waiting"),
    },
    { id: "atoms", label: "Atoms", icon: <AtomsIcon />, current: place.value === "atoms" || place.value === "vault" || opened.value !== null, onClick: go("atoms") },
    { id: "sites", label: "Sites", icon: <SitesIcon />, current: place.value === "sites" && opened.value === null, onClick: go("sites") },
    { id: "activity", label: "Activity", icon: <ActivityIcon />, current: place.value === "activity" && opened.value === null, onClick: go("activity") },
  ];
  const phonePlaces: Place[] = [
    ...places.slice(0, 4),
    { id: "you", label: "You", icon: <PersonIcon />, current: (place.value === "you" || place.value === "settings" || place.value === "activity") && opened.value === null, onClick: go("you") },
  ];
  const railed = rail.value;
  const standaloneApp = opened.value !== null && opened.value.embedded !== true;
  // Keep .focus-on off until both FocusHead and focus.css are loaded (no unstyled desk or sidebar flash).
  const focusWanted = focusShown.value;
  const FocusHeadComp = focusHead.value;
  const inFocus = focusWanted && FocusHeadComp !== null;
  const loadingFocus = place.value === "atoms" && !atomsBin.value && (focusLoading.value || (focusWanted && FocusHeadComp === null));
  const view =
    standaloneApp ? (
      <AppView opened={opened.value!} />
    ) : place.value === "waiting" ? (
      <WaitingView />
    ) : place.value === "atoms" ? (
      <Atoms />
    ) : place.value === "sites" ? (
      <Sites />
    ) : place.value === "activity" ? (
      <ActivityView />
    ) : place.value === "vault" ? (
      <VaultView />
    ) : place.value === "you" ? (
      <You />
    ) : place.value === "settings" ? (
      <SettingsView />
    ) : (
      <Home />
    );
  const ask = asking.value;
  const modal = ask !== null || finding.value;
  const sheetModal = modal || stopAllOpen.value || commandSheet.value !== null;
  // Capture the opener synchronously during render BEFORE Preact commits `inert={true}` to `.shell`,
  // without overwriting or clearing an opener explicitly handed off (e.g. from a ⌘K command).
  if (sheetModal !== prevModal.current) {
    prevModal.current = sheetModal;
    if (sheetModal) {
      if (sheetOpener.current === null && typeof document !== "undefined") {
        shellCapturedOpener.current = document.activeElement;
        sheetOpener.current = shellCapturedOpener.current;
      } else {
        shellCapturedOpener.current = null;
      }
    } else if (sheetOpener.current === shellCapturedOpener.current) {
      sheetOpener.current = null;
      shellCapturedOpener.current = null;
    }
  }
  screen = (
    <>
      <div
        class={
          wide
            ? inFocus
              ? "shell wide focus"
              : loadingFocus
                ? "shell wide focus-wait"
                : railed
                  ? "shell wide rail"
                  : "shell wide"
            : inFocus
              ? "shell narrow focus"
              : "shell narrow"
        }
        inert={modal}
      >
        {wide && !inFocus && !loadingFocus ? (
          <SideBar
            key="side"
            brand={
              <>
                <img src={mark} alt="" />
                avioos
              </>
            }
            search={{ label: "Search", shortcut, onClick: openFind }}
            places={places}
            rail={railed}
            toggle={{ label: railed ? "Show side bar" : "Hide side bar", key: isMac() ? { shown: "⌃⌘S", aria: "Control+Meta+S" } : undefined, onClick: toggleRail }}
            settings={{ current: place.value === "settings" && opened.value === null, dot: updateDot.value, onClick: go("settings") }}
            you={{ name: visibleChars(me.value.name) === "" ? "You" : me.value.name, avatarName: me.value.name, current: place.value === "you" && opened.value === null, onClick: go("you") }}
          />
        ) : null}
        <main key="main" class="main">
          {updateReloadNeeded.value ? (
            <div key="update-banner" class="shell-update-banner" data-update-reload="1">
              <Banner
                tone={updateReloadError.value !== null ? "failure" : "info"}
                action={{ label: updateReloadBusy.value ? "Reloading…" : "Reload", onClick: () => void reloadAfterUpdate() }}
              >
                {updateReloadError.value ?? UPDATED_MESSAGE}
              </Banner>
            </div>
          ) : null}
          {meaningNoticePending.value ? <MeaningNotice /> : null}
          <div key="focus-desk" class={inFocus ? "focus-desk focus-on" : "focus-desk"} data-focus-active={inFocus ? "1" : undefined}>
            {inFocus && FocusHeadComp !== null ? <FocusHeadComp key="focus-head" /> : null}
            <div key="focus-sheet" class="focus-sheet" data-focus-sheet="">
              {view}
            </div>
          </div>
          <div key="frame-host" class="frame-host" data-frame-host="1" />
        </main>
        {wide || inFocus || loadingFocus || opened.value?.mode === "edit" || (place.value === "atoms" && atomsOpen.value) ? null : <TabBar key="tab" places={phonePlaces} />}
      </div>
      {ask !== null ? <Consent key={`${ask.app.id}:${ask.atom.id}`} {...ask} /> : null}
      {finding.value ? <Find /> : null}
      {stopAllOpen.value ? <StopAllAgents /> : null}
      {commandSheet.value !== null ? <CommandSheetView /> : null}
    </>
  );
  }
  return (
    <>
      {screen}
      {/* MK9: what the shell says to a reader of the screen of a change it made. */}
      <div class="visually-hidden shell-said" role="status" aria-live="polite">
        {announced.value === null ? null : <span key={announced.value.seq}>{announced.value.text}</span>}
      </div>
    </>
  );
}
