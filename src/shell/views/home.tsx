// Home: the apps there are, for who signed in (SH7).

import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { go } from "../address";
import { api } from "../api";
import { apps, chosenApp, me, openFind, type App } from "../state";
import { Empty, TopBar, Waiting } from "../ui/components";
import { sideBar } from "../ui/layout";
import "./home.css";

export function Home() {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const who = me.value?.id ?? null;
    let gone = false;
    void api<{ apps: App[] }>("/api/v1/apps").then(listed => {
      if (gone || me.value === null || me.value.id !== who) return;
      apps.value = listed.ok && listed.data ? listed.data.apps : [];
    });
    return () => {
      gone = true;
    };
  }, []);
  const chosen = chosenApp.value;
  const known = apps.value;
  // SC7: Enter on an app in ⌘K shows Home with that app focused and in view (also on repeat selection).
  useLayoutEffect(() => {
    if (chosen === null || known === null) return;
    const button = listRef.current?.querySelector<HTMLButtonElement>(`button[data-app="${CSS.escape(chosen.id)}"]`);
    if (button) {
      button.scrollIntoView({ block: "nearest" });
      button.focus();
    }
  }, [chosen?.id, chosen?.seq, known]);
  return (
    <>
      <TopBar title="Home" search={sideBar.value ? undefined : openFind} />
      <div class="home">
        <h2 class="home-greeting">{`${me.value?.name ?? ""}’s Atom`}</h2>
        <section aria-labelledby="apps-title">
          <h3 id="apps-title" class="section-title">
            Apps
          </h3>
          {known === null ? (
            <Waiting />
          ) : known.length === 0 ? (
            <Empty>No app opens atoms yet. An atom opens in its inspector.</Empty>
          ) : (
            <div class="apps" ref={listRef}>
              {known.map(app => (
                <button
                  key={app.id}
                  data-app={app.id}
                  class={chosen?.id === app.id ? "app chosen" : "app"}
                  type="button"
                  aria-current={chosen?.id === app.id ? "true" : undefined}
                  title={`${app.scope}/${app.name} ${app.version}`}
                  onClick={() => {
                    chosenApp.value = null;
                    go({ place: "atoms", id: null });
                  }}
                >
                  {app.icon ? <img src={app.icon} alt="" /> : <span class="tile" aria-hidden="true" />}
                  <span class="app-name">{app.name}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
