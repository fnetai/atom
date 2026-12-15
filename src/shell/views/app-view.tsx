// SH8, SH11, SH17: the app in a frame of no origin, under a band that says whose it is, with
// the way back (UX1); the props go once, over the frame page's own port. Where Atoms is a
// stack, the band's ⓘ shows the atom's inspector as a step of the history (UX13).

import { useEffect, useRef } from "preact/hooks";
import { closeStep, go } from "../address";
import { nameOf } from "../names";
import { openFind, way, type Opened } from "../state";
import { IconButton, InfoIcon, TopBar } from "../ui/components";
import { columns } from "../ui/layout";
import { asWords } from "../wording";
import "./app-view.css";

export function AppView({ opened: open }: { opened: Opened }) {
  const { app, atom, frame, token } = open;
  // Its way back is named for where it goes: the list it was opened from (UX13), else the atom.
  const from = (history.state as { from?: string } | null)?.from;
  const list = from !== undefined && from !== location.pathname ? way.value.at(-2) : undefined;
  const iframe = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const ready = (event: MessageEvent) => {
      if (event.source !== iframe.current?.contentWindow || event.origin !== "null" || event.data?.atom !== "frame" || event.ports.length !== 1) return;
      window.removeEventListener("message", ready);
      const [port] = event.ports;
      // The port is closed once the frame page says it took the props: closed at once, a browser may drop what was sent on it.
      port!.onmessage = () => port!.close();
      port!.postMessage({ atom: { id: atom.id, type: atom.type }, token, api: location.origin });
    };
    window.addEventListener("message", ready);
    // The frame is given its address once the shell listens: it may say it is ready at once.
    if (iframe.current) iframe.current.src = frame;
    // However the view is left: Close, a place, signing out.
    return () => window.removeEventListener("message", ready);
  }, [frame]);
  return (
    <div class="app-view">
      <TopBar
        title={
          <span class="band-title">
            {app.icon ? <img src={app.icon} alt="" class="band-icon" /> : null}
            {asWords(app.name)}
          </span>
        }
        back={{ label: list ? nameOf(list) : atom.name, onClick: closeStep }}
        actions={
          columns.value ? null : (
            <IconButton label={`About ${nameOf(atom)}`} onClick={() => go({ place: "atoms", id: atom.id }, { about: true, over: asWords(app.name) })}>
              <InfoIcon />
            </IconButton>
          )
        }
        search={openFind}
      />
      <p class="band-note">{`${app.scope} ${app.version} · in “${atom.name}” · Atom never asks you to sign in inside an app`}</p>
      <iframe ref={iframe} class="app-frame" sandbox="allow-scripts allow-downloads" title={`${asWords(app.name)}: ${atom.name}`} referrerpolicy="no-referrer" />
    </div>
  );
}
