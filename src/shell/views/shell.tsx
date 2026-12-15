// UX1: the shell's frame once someone signed in. A wide screen holds the places in a side bar;
// a phone shows one view at a time with the places in a bar at the bottom. The view shown is
// the app that is open, else the place chosen.

import { announced } from "../announce";
import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import type { ComponentType } from "preact";
import mark from "../../../assets/atom-mark.svg";
import { go as goTo, refocusPending } from "../address";
import { askBadge } from "../asks";
import { signOut, start } from "../session";
import { asking, chosenApp, closeFind, finding, me, opened, openFind, place, takeBeforeFind, told, unreached, type PlaceId } from "../state";
import { Avatar, AtomsIcon, Banner, Button, HomeIcon, PersonIcon, SideBar, SitesIcon, TabBar, Waiting, WaitingIcon, type Place } from "../ui/components";
import { said } from "../words";
import { sideBar } from "../ui/layout";
import { Consent } from "./consent";
import { Home } from "./home";
import { SignIn } from "./sign-in";
import "./app-view.css";
import "./ask-row.css";
import "./atoms.css";
import "./changes.css";
import "./consent.css";
import "./find.css";
import "./inspector.css";
import "./shell.css";
import "./sites.css";
import "./waiting.css";
import "./you.css";

/** SH4: lazy-loads non-Home views on demand so what Home needs stays comfortably within 150 KiB. */
function lazyView<P extends object = Record<string, never>>(load: () => Promise<ComponentType<P>>, quiet = false): ComponentType<P> {
  let cached: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  return function LazyView(props: P) {
    const [Comp, setComp] = useState<ComponentType<P> | null>(() => cached);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (cached !== null) {
        if (Comp === null) setComp(() => cached);
        return;
      }
      setFailed(false);
      pending ??= load()
        .then(comp => {
          cached = comp;
          return cached;
        })
        .catch(err => {
          pending = null;
          throw err;
        });
      let gone = false;
      void pending.then(
        loaded => {
          if (!gone) setComp(() => loaded);
        },
        () => {
          if (gone) return;
          if (quiet) {
            closeFind();
            const before = takeBeforeFind();
            setTimeout(() => {
              if (before !== null && before.isConnected) before.focus();
            });
          } else {
            setFailed(true);
          }
        },
      );
      return () => {
        gone = true;
      };
    }, [attempt]);
    useEffect(() => {
      if (Comp !== null && !quiet) refocusPending();
    }, [Comp]);
    if (Comp !== null) return <Comp {...props} />;
    if (quiet) return null;
    if (failed) {
      return (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => setAttempt(a => a + 1) }}>
          {said("network.failed")}
        </Banner>
      );
    }
    return <Waiting />;
  };
}

const WaitingView = lazyView(() => import("./waiting").then(m => m.default));
const Atoms = lazyView(() => import("./atoms").then(m => m.Atoms));
const Sites = lazyView(() => import("./sites").then(m => m.Sites));
const You = lazyView(() => import("./you").then(m => m.You));
const AppView = lazyView(() => import("./app-view").then(m => m.AppView));
const Find = lazyView(() => import("./find").then(m => m.Find), true);

const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const go = (to: PlaceId) => () => {
  if (to === "home") chosenApp.value = null;
  goTo(
    to === "atoms"
      ? { place: "atoms", id: null }
      : to === "sites"
        ? { place: "sites", id: null }
        : to === "waiting"
          ? { place: "waiting", id: null }
          : { place: to },
  );
};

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
  // UX5: until Atom has said who is signed in, neither the way to sign in nor a view: waiting, after
  // 100 ms; and where Atom cannot be reached, that, with a way to try again.
  if (!told.value)
    return unreached.value ? (
      <main class="unreached">
        <Banner tone="failure" action={{ label: "Try again", onClick: () => void start() }}>
          {said("network.failed")}
        </Banner>
      </main>
    ) : (
      <Waiting />
    );
  if (me.value === null) return <SignIn signedIn={start} />;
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
    { id: "atoms", label: "Atoms", icon: <AtomsIcon />, current: place.value === "atoms" || opened.value !== null, onClick: go("atoms") },
    { id: "sites", label: "Sites", icon: <SitesIcon />, current: place.value === "sites" && opened.value === null, onClick: go("sites") },
  ];
  if (!wide) places.push({ id: "you", label: "You", icon: <PersonIcon />, current: place.value === "you", onClick: go("you") });
  const view =
    opened.value !== null ? (
      <AppView opened={opened.value} />
    ) : place.value === "waiting" ? (
      <WaitingView />
    ) : place.value === "atoms" ? (
      <Atoms />
    ) : place.value === "sites" ? (
      <Sites />
    ) : place.value === "you" && !wide ? (
      <You />
    ) : (
      <Home />
    );
  const modal = asking.value !== null || finding.value;
  return (
    <>
      <div class={wide ? "shell wide" : "shell narrow"} inert={modal}>
        {wide ? (
          <SideBar
            brand={
              <>
                <img src={mark} alt="" />
                Atom
              </>
            }
            search={{ label: "Search", shortcut, onClick: openFind }}
            places={places}
            foot={
              <>
                <Avatar name={me.value.name} />
                <span class="who">{me.value.name}</span>
                <Button kind="quiet" onClick={() => void signOut()}>
                  Sign out
                </Button>
              </>
            }
          />
        ) : null}
        <main class="main">{view}</main>
        {wide ? null : <TabBar places={places} />}
      </div>
      {asking.value !== null ? <Consent {...asking.value} /> : null}
      {finding.value ? <Find /> : null}
      {/* MK9: what the shell says to a reader of the screen of a change it made. */}
      <div class="visually-hidden" role="status" aria-live="polite">
        {announced.value === null ? null : <span key={announced.value.seq}>{announced.value.text}</span>}
      </div>
    </>
  );
}
