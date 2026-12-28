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
import { asking, atomsBin, atomsOpen, chosenApp, closeFind, doorRoute, finding, me, notice, opened, openFind, place, sheetOpener, stopAllOpen, takeBeforeFind, told, unreached, updateDot, type PlaceId } from "../state";
import { ActivityIcon, AtomsIcon, Banner, Button, HomeIcon, Pane, PersonIcon, SideBar, SitesIcon, TabBar, TopBar, Waiting, WaitingIcon, type Place } from "../ui/components";
import { NETWORK_FAILED } from "../common-words";
import { lazyPart } from "../lazy-part";
import { chunkFailureMessage, classifyChunkFailure, reloadAfterUpdate, UPDATED_MESSAGE, updateReloadBusy, updateReloadError, updateReloadNeeded } from "../stale-build";
import { chooseRail, rail, sideBar } from "../ui/layout";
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
import atomsCss from "./atoms.css" with { type: "file" };
import atomsBinCss from "./atoms-bin.css" with { type: "file" };
import atomsMenuCss from "./atoms-menu.css" with { type: "file" };
import atomsViewsCss from "./atoms-views.css" with { type: "file" };
import changesCss from "./changes.css" with { type: "file" };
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

const SignIn = lazyView<ComponentProps<typeof import("./sign-in").SignIn>>(() => import("./sign-in").then(m => m.SignIn), [doorCss, fieldCss], "unreached");
const Welcome = lazyView<ComponentProps<typeof import("./welcome").Welcome>>(() => import("./welcome").then(m => m.Welcome), [doorCss, fieldCss], "unreached");
const Approve = lazyView(() => import("./approve").then(m => m.Approve), [doorCss, fieldCss, proofFieldsCss], "unreached");
const WaitingView = lazyView(() => import("./waiting").then(m => m.default), [sheetCss, fieldCss, keyValueCss, emptyViewCss, formControlsCss, partsCss, actionMenuCss, splitCss, listDetailCss, waitingCss, askRowCss]);
const Atoms = lazyView(
  () => import("./atoms").then(m => m.readyAtoms()),
  [sheetCss, crumbsCss, fieldCss, draftBarCss, keyValueCss, emptyViewCss, formControlsCss, partsCss, actionMenuCss, selectionBarCss, splitCss, undoToastCss, atomsCss, atomsViewsCss, atomsMenuCss, newFileSheetCss, atomsBinCss, appViewCss, inspectorCss, changesCss, proofFieldsCss],
);
const Sites = lazyView(() => import("./sites").then(m => m.Sites), [crumbsCss, actionMenuCss, emptyViewCss, splitCss, listDetailCss, sitesCss]);
const ActivityView = lazyView(() => import("./activity").then(m => m.default), [sheetCss, badgeCss, fieldCss, keyValueCss, emptyViewCss, formControlsCss, partsCss, splitCss, listDetailCss, activityCss, inspectorCss, agentsCss]);
const VaultView = lazyView(() => import("./vault").then(m => m.Vault), [sheetCss, badgeCss, crumbsCss, actionMenuCss, fieldCss, emptyViewCss, formControlsCss, splitCss, listDetailCss, vaultCss, proofFieldsCss]);
const You = lazyView(
  () => import("./you").then(m => m.You),
  [sheetCss, badgeCss, fieldCss, emptyViewCss, formControlsCss, partsCss, splitCss, listDetailCss, youCss, proofFieldsCss, agentsCss],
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
const SettingsView = lazyView(() => import("./settings").then(m => m.Settings), [sheetCss, fieldCss, emptyViewCss, formControlsCss, splitCss, listDetailCss, settingsCss, proofFieldsCss]);
const AppView = lazyView(() => import("./app-view").then(m => m.AppView), [draftBarCss, appViewCss]);
const Find = lazyView(() => import("./find").then(m => m.Find), [emptyViewCss, partsCss, findCss], "quiet");
/** SH13: the sheet that asks consent, only when an app asks it. */
const Consent = lazyView<ComponentProps<typeof import("./consent").Consent>>(() => import("./consent").then(m => m.Consent), [sheetCss, consentCss]);
/** AG11: global Stop all agents confirmation sheet, loaded only when opened. */
const StopAllAgents = lazyView(
  () => import("./stop-all-agents").then(m => m.StopAllAgentsSheet),
  [sheetCss],
  "quiet",
  () => {
    stopAllOpen.value = false;
    void classifyChunkFailure().then(k => {
      if (k !== "signed_out" && k !== "updated") notice.value = { text: chunkFailureMessage(k), tone: "failure" };
    });
  },
);

const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const go = (to: PlaceId) => () => {
  if (to !== "settings") chosenApp.value = null;
  goTo(
    to === "atoms"
      ? { place: "atoms", id: null }
      : to === "sites"
        ? { place: "sites", id: null }
        : to === "waiting"
          ? { place: "waiting", id: null }
          : to === "activity"
            ? { place: "activity", tab: "runs", id: null }
            : to === "vault"
              ? { place: "vault", name: null }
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

/** UX21: the side bar a rail, or whole again; the focus stays on the button, its name now the other. */
function toggleRail(): void {
  chooseRail(!rail.value);
}

export function Shell() {
  const signedIn = me.value !== null;
  // SC6: ⌘K on macOS, Ctrl+K elsewhere, opens the search box from anywhere in the shell.
  useLayoutEffect(() => {
    if (!signedIn) return;
    const onKey = (event: KeyboardEvent) => {
      const mac = isMac();
      const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      if (asking.value !== null) return;
      event.preventDefault();
      openFind();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [signedIn]);
  // UX21: ⌃⌘S where the browser says it is on Apple's systems makes the side bar a rail and whole
  // again (macOS's own Hide Sidebar); no key elsewhere; none while a sheet or ⌘K is open.
  useLayoutEffect(() => {
    if (!signedIn) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isMac() || !event.ctrlKey || !event.metaKey || event.altKey || event.shiftKey || !isS(event)) return;
      if (!sideBar.value || focusShown.value || asking.value !== null || finding.value || document.querySelector("dialog[open]") !== null) return;
      event.preventDefault();
      toggleRail();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [signedIn]);
  // FL2: ⌘⇧. on Apple platforms toggles "Show system atoms" (lazy-imported so Home chunk stays lean, SH4).
  useLayoutEffect(() => {
    if (!signedIn) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isMac() || !event.metaKey || !event.shiftKey || event.ctrlKey || event.altKey || !isPeriod(event)) return;
      if (asking.value !== null || finding.value || document.querySelector("dialog[open]") !== null) return;
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      event.preventDefault();
      void import("../prefs").then(m => m.toggleShowSystemAtoms());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [signedIn]);
  // UX20: the keys that scroll scroll the view's main pane where the focus is on its title or on nothing.
  useLayoutEffect(() => (signedIn ? scrollKeys() : undefined), [signedIn]);
  // DI9: administrators see a quiet dot on Settings whenever a verified update waits (zero requests for non-admins, zero extra bundle in Home).
  const adminId = me.value?.admin === true ? me.value.id : null;
  useEffect(() => {
    if (adminId === null) {
      updateDot.value = false;
      return;
    }
    const ctrl = new AbortController();
    void api<{ available?: unknown }>("/api/v1/system/update", { passive: true, signal: ctrl.signal }).then(res => {
      if (ctrl.signal.aborted || me.value?.id !== adminId) return;
      updateDot.value = res.ok && res.data !== null && res.data.available !== null && res.data.available !== undefined;
    });
    return () => ctrl.abort();
  }, [adminId]);
  // UX5: until Atom has said who is signed in, neither the way to sign in nor a view: waiting, after
  // 100 ms; and where Atom cannot be reached, that, with a way to try again.
  if (!told.value)
    return unreached.value ? (
      <main class="unreached">
        <Banner tone="failure" action={{ label: "Try again", onClick: () => void start() }}>
          {NETWORK_FAILED}
        </Banner>
      </main>
    ) : (
      <Waiting />
    );
  if (me.value === null) {
    if (doorRoute.value === "welcome") return <Welcome signedIn={start} />;
    return <SignIn signedIn={start} />;
  }
  if (doorRoute.value === "approve") return <Approve />;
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
  const sheetModal = modal || stopAllOpen.value;
  const prevModal = useRef(false);
  // Capture the opener synchronously during render BEFORE Preact commits `inert={true}` to `.shell`.
  if (sheetModal !== prevModal.current) {
    prevModal.current = sheetModal;
    sheetOpener.current = sheetModal && typeof document !== "undefined" ? document.activeElement : null;
  }
  return (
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
            you={{ name: me.value.name, current: place.value === "you" && opened.value === null, onClick: go("you") }}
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
      {/* MK9: what the shell says to a reader of the screen of a change it made. */}
      <div class="visually-hidden shell-said" role="status" aria-live="polite">
        {announced.value === null ? null : <span key={announced.value.seq}>{announced.value.text}</span>}
      </div>
    </>
  );
}
