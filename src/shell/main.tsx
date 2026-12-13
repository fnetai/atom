// The shell (SH1 to SH4, SH8 to SH13, SH17 of the-shell-and-its-apps.md): Atom's own page, a
// client of the API as any program is. This module starts it and says which view is drawn;
// each view is a module of its own under views/, with its stylesheet beside it.

import { api, keepGuard } from "./api";
import { h } from "./jsx";
import { drawWith, forget, redraw, state } from "./state";
import { AppView } from "./views/app-view";
import { Files } from "./views/files";
import { Home } from "./views/home";
import { Places } from "./views/places";
import { SignIn } from "./views/sign-in";
import "./base.css";

const root = document.getElementById("atom")!;

async function start(): Promise<void> {
  const me = await api("/api/v1/me");
  if (!me.ok || me.data.guest) return show(<SignIn signedIn={start} />);
  // Another user than the one drawn for: nothing of the one before is kept.
  if (state.me !== null && state.me.id !== me.data.user.id) forget();
  state.me = me.data.user;
  keepGuard(me.data.guard ?? null);
  redraw();
}

async function signOut(): Promise<void> {
  await api("/api/v1/sign-out", { method: "POST" });
  forget();
  keepGuard(null);
  show(<SignIn signedIn={start} />);
}

function draw(): void {
  show(<Places signOut={signOut} main={area => area.append(state.open !== null ? <AppView opened={state.open} /> : state.view === "files" ? <Files /> : <Home />)} />);
}

const show = (view: Node) => root.replaceChildren(view);

drawWith(draw);
void start();
