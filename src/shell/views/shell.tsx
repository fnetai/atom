// UX1: the shell's frame once someone signed in. A wide screen holds the places in a side bar;
// a phone shows one view at a time with the places in a bar at the bottom. The view shown is
// the app that is open, else the place chosen.

import mark from "../../../assets/atom-mark.svg";
import { go as goTo } from "../address";
import { signOut, start } from "../session";
import { asking, me, opened, place, type PlaceId } from "../state";
import { Avatar, AtomsIcon, Button, HomeIcon, PersonIcon, SideBar, SitesIcon, TabBar, type Place } from "../ui/components";
import { sideBar } from "../ui/layout";
import { AppView } from "./app-view";
import { Atoms } from "./atoms";
import { Consent } from "./consent";
import { Home } from "./home";
import { SignIn } from "./sign-in";
import { Sites } from "./sites";
import { You } from "./you";
import "./shell.css";

const go = (to: PlaceId) => () => goTo(to === "atoms" ? { place: "atoms", id: null } : to === "sites" ? { place: "sites", id: null } : { place: to });

export function Shell() {
  if (me.value === null) return <SignIn signedIn={start} />;
  const wide = sideBar.value;
  const places: Place[] = [
    { id: "home", label: "Home", icon: <HomeIcon />, current: place.value === "home" && opened.value === null, onClick: go("home") },
    { id: "atoms", label: "Atoms", icon: <AtomsIcon />, current: place.value === "atoms" || opened.value !== null, onClick: go("atoms") },
    { id: "sites", label: "Sites", icon: <SitesIcon />, current: place.value === "sites" && opened.value === null, onClick: go("sites") },
  ];
  if (!wide) places.push({ id: "you", label: "You", icon: <PersonIcon />, current: place.value === "you", onClick: go("you") });
  const view =
    opened.value !== null ? (
      <AppView opened={opened.value} />
    ) : place.value === "atoms" ? (
      <Atoms />
    ) : place.value === "sites" ? (
      <Sites />
    ) : place.value === "you" && !wide ? (
      <You />
    ) : (
      <Home />
    );
  return (
    <div class={wide ? "shell wide" : "shell narrow"}>
      {wide ? (
        <SideBar
          brand={
            <>
              <img src={mark} alt="" />
              Atom
            </>
          }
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
      {asking.value !== null ? <Consent {...asking.value} /> : null}
    </div>
  );
}
