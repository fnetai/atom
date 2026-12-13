// The inspector: what the atom is, its fields, its source, and the apps it opens in (SH12).

import { api } from "../api";
import { Fragment, h } from "../jsx";
import { type App, type AtomSeen } from "../state";
import { openIn } from "./open";
import "./inspector.css";

export function Inspector({ atom }: { atom: AtomSeen }): Node {
  let tab: "Form" | "Source" = "Form";
  let tabs!: HTMLElement, body!: HTMLElement, open!: HTMLElement;
  const draw = () => {
    tabs.replaceChildren(
      ...(["Form", "Source"] as const).map(name => (
        <button
          role="tab"
          aria-selected={String(name === tab)}
          onClick={() => {
            tab = name;
            draw();
          }}
        >
          {name}
        </button>
      )),
    );
    body.replaceChildren(
      tab === "Source" ? (
        <pre className="source">{JSON.stringify(atom.doc, null, 2)}</pre>
      ) : (
        <>
          {Object.entries(atom.doc ?? {})
            .filter(([, value]) => value === null || typeof value !== "object")
            .map(([key, value]) => (
              <label className="field">
                <span>{key}</span>
                <input value={String(value)} readonly />
              </label>
            ))}
        </>
      ),
    );
  };
  const view = (
    <>
      <h1>{atom.name}</h1>
      <div className="meta">
        <span className="chip">{atom.type}</span>
        <span>{`Changed ${atom.updated_at === undefined ? "" : new Date(atom.updated_at).toLocaleString()}`}</span>
      </div>
      <div className="open" ref={(node: HTMLElement) => (open = node)} />
      <div className="tabs" role="tablist" ref={(node: HTMLElement) => (tabs = node)} />
      <div ref={(node: HTMLElement) => (body = node)} />
    </>
  );
  draw();
  void api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`).then(apps => {
    const found = apps.ok ? apps.data!.apps : [];
    const [first, ...others] = found;
    if (first === undefined) return;
    open.append(
      <button className="button" onClick={() => openIn(first, atom)}>
        {`Open in ${first.name}`}
      </button>,
    );
    if (others.length > 0)
      open.append(
        <select aria-label="Open with" onChange={(event: Event) => openIn(others[Number((event.target as HTMLSelectElement).value)]!, atom)}>
          <option value="">Open with…</option>
          {others.map((app, i) => (
            <option value={String(i)}>{app.name}</option>
          ))}
        </select>,
      );
  });
  return view;
}
