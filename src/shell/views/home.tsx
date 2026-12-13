// Home: the apps there are, for who signed in (SH7).

import { api } from "../api";
import { h } from "../jsx";
import { redraw, state, type App } from "../state";
import "./home.css";

export function Home(): Node {
  let apps!: HTMLElement;
  const view = (
    <div className="home">
      <h1>{`${state.me?.name ?? ""}’s Atom`}</h1>
      <section>
        <h2 className="quiet">Apps</h2>
        <div className="apps" ref={(node: HTMLElement) => (apps = node)} />
      </section>
    </div>
  );
  void api<{ apps: App[] }>("/api/v1/apps").then(listed => {
    const all = listed.ok ? listed.data!.apps : [];
    if (all.length === 0) apps.append(<p className="empty">No app is let open atoms yet. An atom opens in the inspector.</p>);
    for (const app of all)
      apps.append(
        <button
          className="app"
          title={`${app.scope}/${app.name} ${app.version}`}
          onClick={() => {
            state.view = "files";
            redraw();
          }}
        >
          {app.icon ? <img src={app.icon} alt="" /> : <span className="tile" aria-hidden="true" />}
          <span>{app.name}</span>
        </button>,
      );
  });
  return view;
}
