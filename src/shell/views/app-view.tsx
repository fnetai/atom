// SH8, SH11, SH17: the app in a frame of no origin, with a band around it saying whose it is;
// the props go once, over the frame page's own port.

import { h } from "../jsx";
import { onLeave, redraw, state, type Opened } from "../state";
import "./app-view.css";

export function AppView({ opened }: { opened: Opened }): Node {
  const { app, atom, frame, token } = opened;
  let iframe!: HTMLIFrameElement;
  const ready = (event: MessageEvent) => {
    if (event.source !== iframe.contentWindow || event.origin !== "null" || event.data?.atom !== "frame" || event.ports.length !== 1) return;
    window.removeEventListener("message", ready);
    const [port] = event.ports;
    // The port is closed once the frame page says it took the props: closed at once, a browser may drop what was sent on it.
    port!.onmessage = () => port!.close();
    port!.postMessage({ atom: { id: atom.id, type: atom.type }, token, api: location.origin });
  };
  window.addEventListener("message", ready);
  // Left by Close, by a place, or by signing out: the listener goes with the view.
  onLeave(() => window.removeEventListener("message", ready));
  return (
    <div className="appview">
      <div className="band">
        {app.icon ? <img src={app.icon} alt="" width="20" height="20" /> : null}
        <strong>{app.name}</strong>
        <span>{`${app.scope} ${app.version} · in “${atom.name}” · Atom never asks you to sign in inside an app`}</span>
        <button
          className="button plain"
          onClick={() => {
            state.open = null;
            redraw();
          }}
        >
          Close
        </button>
      </div>
      <iframe sandbox="allow-scripts allow-downloads" src={frame} title={`${app.name}: ${atom.name}`} referrerpolicy="no-referrer" ref={(node: HTMLIFrameElement) => (iframe = node)} />
    </div>
  );
}
