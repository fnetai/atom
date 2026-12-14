// Home: the apps there are, for who signed in (SH7).

import { useEffect, useState } from "preact/hooks";
import { go } from "../address";
import { api } from "../api";
import { me, type App } from "../state";
import { Empty, TopBar, Waiting } from "../ui/components";
import "./home.css";

export function Home() {
  const [apps, setApps] = useState<App[] | null>(null);
  useEffect(() => {
    void api<{ apps: App[] }>("/api/v1/apps").then(listed => setApps(listed.ok ? listed.data!.apps : []));
  }, []);
  return (
    <>
      <TopBar title="Home" />
      <div class="home">
        <h2 class="home-greeting">{`${me.value?.name ?? ""}’s Atom`}</h2>
        <section aria-labelledby="apps-title">
          <h3 id="apps-title" class="section-title">
            Apps
          </h3>
          {apps === null ? (
            <Waiting />
          ) : apps.length === 0 ? (
            <Empty>No app opens atoms yet. An atom opens in its inspector.</Empty>
          ) : (
            <div class="apps">
              {apps.map(app => (
                <button key={app.id} class="app" type="button" title={`${app.scope}/${app.name} ${app.version}`} onClick={() => go({ place: "atoms", id: null })}>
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
