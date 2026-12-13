// The frame of the shell once someone signed in: the places on the side (Home, Files), who
// signed in and the way out, and the main area a place draws in.

import mark from "../../../assets/atom-mark.svg";
import { h } from "../jsx";
import { redraw, state } from "../state";
import "./places.css";

const initials = (name: string | undefined): string =>
  String(name ?? "?")
    .replace(/@.*/, "")
    .split(/[ ._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0]!.toUpperCase())
    .join("") || "?";

/** The side and the main area; `main` is given the element a place draws in. */
export function Places({ signOut, main }: { signOut: () => void; main: (area: HTMLElement) => void }): Node {
  const go = (view: "home" | "files") => () => {
    state.view = view;
    state.open = null;
    redraw();
  };
  const place = (view: "home" | "files", label: string) => (
    <button className="place" aria-current={state.view === view ? "page" : null} onClick={go(view)}>
      {label}
    </button>
  );
  return (
    <div className="shell">
      <nav className="side" aria-label="Places">
        <div className="brand">
          <img src={mark} alt="" />
          Atom
        </div>
        <div className="group">
          <h2>Places</h2>
          {place("home", "Home")}
          {place("files", "Files")}
        </div>
        <div className="me">
          <span className="avatar" aria-hidden="true">
            {initials(state.me?.name)}
          </span>
          <span>{state.me?.name ?? ""}</span>
          <button className="quiet" onClick={signOut}>
            Sign out
          </button>
        </div>
      </nav>
      <div className="main" ref={main} />
    </div>
  );
}
