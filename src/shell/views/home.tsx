// Home: what a person comes back for (UX12): its title, then "In My Atoms", then the apps there
// are (SH7). An app pressed says what to do next, in a sheet; an app without an icon shows its
// letter on a tile.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { api } from "../api";
import { isFolder } from "../kinds";
import { onLiveNotice, scheduleRefresh, useListFocus } from "../live";
import { apps, chosenApp, me, openFind, type App, type AtomSeen } from "../state";
import { Empty, List, LiveBanner, Section, Sheet, TopBar, Waiting } from "../ui/components";
import { sideBar } from "../ui/layout";
import { asWords } from "../wording";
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
  const mineRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [mine, setMine] = useState<{ shown: AtomSeen[]; more: boolean } | null>(null);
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
      void api<{ atoms: AtomSeen[]; next?: string | null }>(`/api/v1/atoms/${encodeURIComponent(directory)}/children`).then(listed => {
        if (gone || me.value === null || me.value.id !== who) return;
        const atoms = listed.ok && listed.data ? listed.data.atoms : [];
        const next = listed.ok && listed.data ? (listed.data as { next?: string | null }).next : null;
        setMine({ shown: chosenOf(atoms), more: atoms.length > SHOWN || (next !== null && next !== undefined) });
      });
    // LV6, LV7: quietly refresh "In My Atoms" in place when the user's directory changes.
    const unsub =
      directory === null
        ? undefined
        : onLiveNotice(ev => {
            if (ev.kind !== "reset" && !(ev.atoms?.includes(directory) ?? false)) return;
            scheduleRefresh("home:mine", async () => {
              if (gone || me.value === null || me.value.id !== who) return;
              const listed = await api<{ atoms: AtomSeen[]; next?: string | null }>(`/api/v1/atoms/${encodeURIComponent(directory)}/children`, { passive: true });
              if (gone || me.value === null || me.value.id !== who || !listed.ok || !listed.data) return;
              const atoms = listed.data.atoms;
              const next = listed.data.next;
              setMine({ shown: chosenOf(atoms), more: atoms.length > SHOWN || (next !== null && next !== undefined) });
            });
          });
    return () => {
      gone = true;
      unsub?.();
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
  // Close the app guidance sheet if its app was removed live.
  useEffect(() => {
    if (asked !== null && known !== null && !known.some(a => a.id === asked.id)) ask(null);
  }, [asked, known]);
  // LV6: recover focus independently within each Home section (never jumping across sections or to document.body).
  useListFocus(mineRef, mine?.shown.map(a => a.id) ?? []);
  useListFocus(listRef, known?.map(a => `app:${a.id}`) ?? []);
  // SC7: Enter on an app in ⌘K shows Home with that app focused and in view (also on repeat selection).
  useLayoutEffect(() => {
    if (chosen === null || known === null) return;
    const button = listRef.current?.querySelector<HTMLButtonElement>(`button[data-app="${CSS.escape(chosen.id)}"]`);
    if (button) {
      button.scrollIntoView({ block: "nearest" });
      button.focus();
    }
  }, [chosen?.id, chosen?.seq, known, mine !== null]);
  const title = titleOf(me.value?.name);
  const wide = sideBar.value;
  // UX5: one waiting for the view, until what it shows has come.
  const ready = known !== null && (directory === null || mine !== null);
  return (
    <>
      {/* UX12: on a wide screen no top bar above Home's title; on a phone a quiet one until something scrolls under it. */}
      {wide ? null : <TopBar title={scrolled ? title : ""} search={openFind} quiet={!scrolled} />}
      <div class="home">
        <LiveBanner />
        <h1 class="home-title" tabindex={-1} ref={titleRef}>
          {title}
        </h1>
        {!ready ? (
          <Waiting />
        ) : (
          <>
            {directory === null || mine === null ? null : (
              <div ref={mineRef}>
                <Section id="mine-heading" title="In My Atoms" action={mine.more ? { label: "See all", onClick: () => go({ place: "atoms", id: directory }) } : undefined}>
                  {mine.shown.length === 0 ? (
                    <Empty>Nothing is in My Atoms yet.</Empty>
                  ) : (
                    <List labelledby="mine-heading" inset>
                      {mine.shown.map(atom => (
                        <AtomRow key={atom.id} atom={atom} onClick={() => go({ place: "atoms", id: atom.id })} />
                      ))}
                    </List>
                  )}
                </Section>
              </div>
            )}
            <Section id="apps-heading" title="Apps">
              {known!.length === 0 ? (
                <Empty>No apps yet. Apps your administrator adds will be here.</Empty>
              ) : (
                <div class="apps" ref={listRef}>
                  {known!.map(app => (
                    <button
                      key={app.id}
                      data-app={app.id}
                      data-live-id={`app:${app.id}`}
                      class={chosen?.id === app.id ? "app chosen" : "app"}
                      type="button"
                      aria-current={chosen?.id === app.id ? "true" : undefined}
                      title={`${app.scope}/${app.name} ${app.version}`}
                      aria-label={asWords(app.name)}
                      onClick={() => {
                        chosenApp.value = null;
                        ask(app);
                      }}
                    >
                      <Tile app={app} />
                      <span class="app-name">{asWords(app.name)}</span>
                    </button>
                  ))}
                </div>
              )}
            </Section>
          </>
        )}
      </div>
      {asked ? (
        <Sheet
          title={asWords(asked.name)}
          shown
          cancel="Cancel"
          primary={{
            label: directory === null ? "Go to Atoms" : "Go to My Atoms",
            onClick: () => {
              ask(null);
              go({ place: "atoms", id: directory });
            },
          }}
          onClose={() => ask(null)}
        >
          <p class="app-next">{`Choose an atom in Atoms, then Open in ${asWords(asked.name)}.`}</p>
        </Sheet>
      ) : null}
    </>
  );
}
