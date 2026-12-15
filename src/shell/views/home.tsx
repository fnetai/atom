// Home: what a person comes back for (UX12): its title, then "In My Atoms", then the apps there
// are (SH7). An app pressed says what to do next, in a sheet; an app without an icon shows its
// letter on a tile.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { api } from "../api";
import { isFolder } from "../kinds";
import { apps, chosenApp, me, openFind, type App, type AtomSeen } from "../state";
import { Button, Empty, List, Section, Sheet, TopBar, Waiting } from "../ui/components";
import { sideBar } from "../ui/layout";
import { AtomRow } from "./atom-row";
import "./home.css";

/** How many of one's atoms Home shows. */
const SHOWN = 6;

/** Home's title: the name one signs in with up to any `@`, then "’s Atom". */
export const titleOf = (name: string | undefined): string => `${(name ?? "").replace(/@.*/, "")}’s Atom`;

/**
 * UX12: "In My Atoms": of the first page of one's directory, those that are not folders first,
 * changed last (then by name, in the store's order), then folders in the store's order.
 */
export function chosenOf(atoms: AtomSeen[]): AtomSeen[] {
  const order = (a: AtomSeen, b: AtomSeen) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const documents = atoms.filter(atom => !isFolder(atom) && atom.updated_at !== undefined);
  documents.sort((a, b) => (a.updated_at! < b.updated_at! ? 1 : a.updated_at! > b.updated_at! ? -1 : order(a, b)));
  const folders = atoms.filter(atom => isFolder(atom) && atom.updated_at !== undefined);
  return [...documents, ...folders].slice(0, SHOWN);
}

/** The first letter of an app's name, in capitals as the shell's language gives it. */
const letterOf = (name: string): string => {
  const first = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(name)][0]?.segment ?? "?";
  return first.toLocaleUpperCase("en");
};

/** An app's tile: its icon, or its letter on a tint where it has none or it does not load. */
function Tile({ app }: { app: App }) {
  const [failed, fail] = useState(false);
  if (app.icon && !failed) return <img src={app.icon} alt="" onError={() => fail(true)} />;
  return (
    <span class="tile letter" aria-hidden="true">
      {letterOf(app.name)}
    </span>
  );
}

export function Home() {
  const listRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [mine, setMine] = useState<AtomSeen[] | null>(null);
  const [asked, ask] = useState<App | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const directory = me.value?.directory ?? null;
  useEffect(() => {
    const who = me.value?.id ?? null;
    let gone = false;
    void api<{ apps: App[] }>("/api/v1/apps").then(listed => {
      if (gone || me.value === null || me.value.id !== who) return;
      apps.value = listed.ok && listed.data ? listed.data.apps : [];
    });
    if (directory !== null)
      void api<{ atoms: AtomSeen[] }>(`/api/v1/atoms/${encodeURIComponent(directory)}/children`).then(listed => {
        if (gone || me.value === null || me.value.id !== who) return;
        setMine(listed.ok && listed.data ? chosenOf(listed.data.atoms) : []);
      });
    return () => {
      gone = true;
    };
  }, [directory]);
  // On a phone the top bar says the title only once the large one has scrolled under it.
  useEffect(() => {
    const title = titleRef.current;
    if (!title || typeof IntersectionObserver === "undefined") return;
    const watch = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    watch.observe(title);
    return () => watch.disconnect();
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
  const title = titleOf(me.value?.name);
  return (
    <>
      <TopBar title={!sideBar.value && scrolled ? title : ""} search={sideBar.value ? undefined : openFind} />
      <div class="home">
        <h1 class="home-title" tabindex={-1} ref={titleRef}>
          {title}
        </h1>
        {directory === null ? null : (
          <Section id="mine-heading" title="In My Atoms">
            {mine === null ? (
              <Waiting />
            ) : mine.length === 0 ? (
              <Empty>Nothing is in My Atoms yet.</Empty>
            ) : (
              <div class="inset">
                <List labelledby="mine-heading">
                  {mine.map(atom => (
                    <AtomRow key={atom.id} atom={atom} onClick={() => go({ place: "atoms", id: atom.id })} />
                  ))}
                </List>
              </div>
            )}
            <div class="home-more">
              <Button kind="plain" onClick={() => go({ place: "atoms", id: directory })}>
                All of My Atoms
              </Button>
            </div>
          </Section>
        )}
        <Section id="apps-heading" title="Apps">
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
                  aria-label={app.name}
                  onClick={() => {
                    chosenApp.value = null;
                    ask(app);
                  }}
                >
                  <Tile app={app} />
                  <span class="app-name">{app.name}</span>
                </button>
              ))}
            </div>
          )}
        </Section>
      </div>
      {asked ? (
        <Sheet title={asked.name} shown cancel="Cancel" onClose={() => ask(null)}>
          <p class="app-next">{`${asked.name} opens your atoms. Choose one in Atoms, then Open in ${asked.name}.`}</p>
          <Button
            onClick={() => {
              ask(null);
              go({ place: "atoms", id: directory });
            }}
          >
            {directory === null ? "Go to Atoms" : "Go to My Atoms"}
          </Button>
        </Sheet>
      ) : null}
    </>
  );
}
