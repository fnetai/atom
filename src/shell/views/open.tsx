// SH10, SH13: opening an atom in an app; where consent is needed, it is asked in the shell,
// never in the app's frame.

import { api } from "../api";
import { h } from "../jsx";
import { redraw, state, type App, type AtomSeen } from "../state";
import "./open.css";

const IN_WORDS: Record<string, string> = {
  "atom.get": "read it",
  "atom.list": "list what it holds",
  "atom.create": "make atoms in it",
  "atom.edit": "change it",
  "atom.delete": "remove things in it",
};

export async function openIn(app: App, atom: AtomSeen, consent?: string): Promise<void> {
  const answer = await api(`/api/v1/apps/${encodeURIComponent(app.id)}/open`, { method: "POST", body: consent === undefined ? { atom: atom.id } : { atom: atom.id, consent } });
  if (answer.ok) {
    state.open = { app, atom, ...answer.data };
    return redraw();
  }
  if (answer.data?.error === "app.unconsented") document.body.append(<Consent app={app} atom={atom} parent={state.path.at(-2)} />);
}

/** The sheet that asks: for the atom, for its parent, or not at all. */
function Consent({ app, atom, parent }: { app: App; atom: AtomSeen; parent: AtomSeen | undefined }): Node {
  let sheet!: HTMLElement;
  const close = () => sheet.remove();
  const allow = (place: string) => () => {
    close();
    void openIn(app, atom, place);
  };
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="consent-title" ref={(node: HTMLElement) => (sheet = node)}>
      <div>
        <h2 id="consent-title">{`Let ${app.scope}/${app.name} ${app.version} into “${atom.name}”?`}</h2>
        <p>{`It may ${app.grants.map(grant => IN_WORDS[grant] ?? grant).join(", ")}, and reach what lies below it.`}</p>
        <div className="row">
          <button className="button plain" onClick={close}>
            Don’t allow
          </button>
          {parent ? (
            <button className="button plain" onClick={allow(parent.id)}>
              {`Allow in “${parent.name}”`}
            </button>
          ) : null}
          <button className="button" onClick={allow(atom.id)}>
            Allow
          </button>
        </div>
      </div>
    </div>
  );
}
