// Files: a column for each atom on the way, as Finder walks a folder, and the inspector of the
// last one chosen.

import { api } from "../api";
import { Fragment, h } from "../jsx";
import { redraw, state, type AtomSeen } from "../state";
import { Inspector } from "./inspector";
import "./files.css";

export function Files(): Node {
  let columns!: HTMLElement, inspector!: HTMLElement;
  const view = (
    <>
      <header className="bar">
        <ol className="crumbs" aria-label="Where you are">
          <li>Files</li>
          {state.path.map(atom => (
            <li>{atom.name}</li>
          ))}
        </ol>
      </header>
      <div className="work">
        <div className="columns" ref={(node: HTMLElement) => (columns = node)} />
        <aside className="inspector" aria-label="Inspector" ref={(node: HTMLElement) => (inspector = node)} />
      </div>
    </>
  );
  void fill(columns, inspector);
  return view;
}

async function fill(columns: HTMLElement, inspector: HTMLElement): Promise<void> {
  const path = state.path;
  const lists = await Promise.all([api<{ atoms: AtomSeen[] }>("/api/v1/roots"), ...path.map(atom => api<{ atoms: AtomSeen[] }>(`/api/v1/atoms/${encodeURIComponent(atom.id)}/children`))]);
  lists.forEach((list, depth) => columns.append(<Column atoms={list.ok ? list.data!.atoms : []} depth={depth} />));
  const selected = path.at(-1);
  inspector.append(selected === undefined ? <p className="empty">Choose something to see it here.</p> : <Inspector atom={selected} />);
}

function Column({ atoms, depth }: { atoms: AtomSeen[]; depth: number }): Node {
  const chosen = state.path[depth];
  const last = depth === state.path.length - 1;
  return (
    <div className="column" role="list">
      {atoms.map(atom => (
        <button
          className={`item${chosen?.id === atom.id ? (last ? " focus" : " on") : ""}`}
          onClick={() => {
            state.path = [...state.path.slice(0, depth), atom];
            redraw();
          }}
        >
          <span className="name">{atom.name}</span>
          <span className="kind">{atom.type}</span>
        </button>
      ))}
    </div>
  );
}
