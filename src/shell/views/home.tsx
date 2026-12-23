// Home: what a person comes back for (UX12): its title, then "In My Atoms", then the apps there
// are (SH7). An app pressed says what to do next, in a sheet; an app without an icon shows its
// letter on a tile.

import type { ComponentType } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { api } from "../api";
import { asksError, asksList, asksNext, loadAsks, waitingId, waitingKey as itemKey } from "../asks";
import { isFolder } from "../kinds";
import { onLiveNotice, scheduleRefresh, useListFocus } from "../live";
import { apps, chosenApp, me, openFind, type App, type AtomSeen } from "../state";
import { Avatar, Banner, Empty, IconButton, List, LiveBanner, Pane, SearchIcon, Section, TopBar, Waiting } from "../ui/components";
import { columns, sideBar } from "../ui/layout";
import { asWords } from "../wording";
import { NETWORK_FAILED } from "../common-words";
import { AskRow } from "./ask-row";
import { AtomRow } from "./atom-row";
import type { RecoveryMark } from "./recovery-banners";
import "./home.css";

/** How many of one's atoms Home shows. */
const SHOWN = 6;
/** AS11: how many waiting asks Home shows before "See all". */
const ASKS_SHOWN = 3;

/** Home's title: the name one signs in with up to any `@`, then "’s avioos". */
export const titleOf = (name: string | undefined): string => `${(name ?? "").replace(/@.*/, "")}’s avioos`;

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
  const waitingRef = useRef<HTMLDivElement>(null);
  const mineRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const prevWaitingHeight = useRef<number | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const [mine, setMine] = useState<{ shown: AtomSeen[]; more: boolean } | null>(null);
  const [recState, setRecState] = useState<{
    items: RecoveryMark[];
    platform: string | null;
    local: boolean;
    Comp: ComponentType<{ recoveries: RecoveryMark[]; platform: string | null; local: boolean; onRemove: (id: string) => void }> | null;
  }>({ items: [], platform: null, local: true, Comp: null });
  const [asked, ask] = useState<App | null>(null);
  const [sheetFailed, setSheetFailed] = useState<App | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const directory = me.value?.directory ?? null;
  useEffect(() => {
    const who = me.value?.id ?? null;
    let gone = false;
    if (asksList.value === null && asksError.value === null) void loadAsks();
    if (me.value?.recoveries === true) {
      void api<{ recoveries: RecoveryMark[]; platform?: string; local?: boolean }>("/api/v1/me/recoveries").then(res => {
        if (gone || me.value === null || me.value.id !== who) return;
        if (res.ok && res.data && Array.isArray(res.data.recoveries) && res.data.recoveries.length > 0) {
          const items = res.data.recoveries;
          const platform = res.data.platform ?? null;
          const local = res.data.local ?? true;
          void import("./recovery-banners").then(m => {
            if (gone || me.value === null || me.value.id !== who) return;
            setRecState({ items, platform, local, Comp: m.RecoveryBanners });
          });
        } else {
          setRecState(prev => (prev.items.length > 0 ? { items: [], platform: null, local: true, Comp: prev.Comp } : prev));
        }
      });
    } else {
      setRecState(prev => (prev.items.length > 0 ? { items: [], platform: null, local: true, Comp: prev.Comp } : prev));
    }
    void api<{ apps: App[] }>("/api/v1/apps").then(listed => {
      if (gone || me.value === null || me.value.id !== who) return;
      apps.value = listed.ok && listed.data ? listed.data.apps : [];
    });
    if (directory !== null)
      void api<{ atoms: AtomSeen[]; next?: string | null }>(`/api/v1/atoms/${encodeURIComponent(directory)}/children?fields=light`).then(listed => {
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
              const listed = await api<{ atoms: AtomSeen[]; next?: string | null }>(`/api/v1/atoms/${encodeURIComponent(directory)}/children?fields=light`, { passive: true });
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
  const waitingAll = asksList.value;
  const waitingErr = asksError.value;
  const waitingShown = waitingAll ? waitingAll.slice(0, ASKS_SHOWN) : [];
  const waitingMore = (waitingAll?.length ?? 0) > ASKS_SHOWN || asksNext.value !== null;
  // Close the app guidance sheet if its app was removed live.
  useEffect(() => {
    if (asked !== null && known !== null && !known.some(a => a.id === asked.id)) ask(null);
  }, [asked, known]);
  // LV6: recover focus independently within each Home section (never jumping across sections or to document.body).
  useListFocus(waitingRef, waitingShown.map(waitingId));
  useListFocus(mineRef, mine?.shown.map(a => a.id) ?? []);
  useListFocus(listRef, known?.map(a => `app:${a.id}`) ?? []);
  const title = titleOf(me.value?.name);
  const wide = sideBar.value;
  // UX5, UX12, AS11: one waiting gate for Home (awaits `/me/asks` too so "Waiting for you" never shifts "In My Atoms").
  const asksSettled = waitingAll !== null || waitingErr !== null;
  const ready = known !== null && asksSettled && (directory === null || mine !== null);
  const waitingKey = waitingShown.map(a => itemKey(a)).join("\0");
  // AS14: anchor scroll across height changes of "Waiting for you" while the person is scrolled down on Home.
  useLayoutEffect(() => {
    if (!ready) {
      prevWaitingHeight.current = null;
      return;
    }
    const h = waitingRef.current?.offsetHeight ?? 0;
    const prev = prevWaitingHeight.current;
    prevWaitingHeight.current = h;
    // UX20: against Home's pane where it scrolls on its own (a wide screen), else the page's.
    const pane = sideBar.value ? paneRef.current : null;
    if (prev !== null && prev !== h && (pane ? pane.scrollTop : window.scrollY) > 0) {
      if (pane) pane.scrollBy(0, h - prev);
      else window.scrollBy(0, h - prev);
    }
  }, [ready, waitingKey, waitingMore, waitingErr]);
  // SC7: Enter on an app in ⌘K shows Home with that app focused and in view (also on repeat selection).
  useLayoutEffect(() => {
    if (chosen === null || known === null) return;
    const button = listRef.current?.querySelector<HTMLButtonElement>(`button[data-app="${CSS.escape(chosen.id)}"]`);
    if (button) {
      button.scrollIntoView({ block: "nearest" });
      button.focus();
    }
  }, [chosen?.id, chosen?.seq, known, mine !== null, asksSettled]);
  return (
    <>
      {/* UX12, AC8: on a wide screen no top bar above Home's title; on a phone a quiet one with [Search] [Avatar] -> /you. */}
      {wide ? null : (
        <TopBar
          title={scrolled ? title : ""}
          heading={false}
          quiet={!scrolled}
          actions={
            <>
              <IconButton label="Search" onClick={openFind}>
                <SearchIcon />
              </IconButton>
              <IconButton label={me.value?.name ? `You, ${me.value.name}` : "You"} onClick={() => go({ place: "you" }, {}, true, "down")}>
                <Avatar name={me.value?.name} compact />
              </IconButton>
            </>
          }
        />
      )}
      <Pane id="home" label={title} main print paneRef={paneRef}>
        <div class="home">
          <LiveBanner />
          <h1 class="home-title" tabindex={-1} ref={titleRef}>
            {title}
          </h1>
          {recState.Comp !== null && recState.items.length > 0 ? (
            <recState.Comp
              recoveries={recState.items}
              platform={recState.platform}
              local={recState.local}
              onRemove={id => setRecState(prev => ({ ...prev, items: prev.items.filter(item => item.id !== id) }))}
            />
          ) : null}
          {!ready ? (
            <Waiting />
          ) : (
            <>
              <div ref={waitingRef}>
                {waitingShown.length > 0 ? (
                  <Section
                    id="waiting-heading"
                    title="Waiting for you"
                    action={waitingMore ? { label: "See all", onClick: () => go({ place: "waiting", id: null }) } : undefined}
                  >
                    <List labelledby="waiting-heading" inset>
                      {waitingShown.map(ask => {
                        const id = waitingId(ask);
                        return (
                          <AskRow
                            key={id}
                            ask={ask}
                            onClick={() => go({ place: "waiting", id }, {}, true, !columns.value ? "down" : null)}
                          />
                        );
                      })}
                    </List>
                  </Section>
                ) : waitingErr !== null ? (
                  <Section id="waiting-heading" title="Waiting for you">
                    <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadAsks() }}>
                      {waitingErr}
                    </Banner>
                  </Section>
                ) : null}
              </div>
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
                {sheetFailed ? (
                  <Banner
                    tone="failure"
                    action={{
                      label: "Try again",
                      onClick: () => {
                        const retry = sheetFailed;
                        setSheetFailed(null);
                        ask(retry);
                      },
                    }}
                  >
                    {NETWORK_FAILED}
                  </Banner>
                ) : null}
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
                          setSheetFailed(null);
                          ask(app);
                        }}
                      >
                        <Tile app={app} />
                        <span class="app-name">{asWords(app.name)}</span>
                      </button>
                    ))}
                  </div>
                )}
                {asked ? (
                  <LazyAppSheet
                    app={asked}
                    directory={directory}
                    onClose={() => ask(null)}
                    onFail={() => {
                      const failed = asked;
                      ask(null);
                      setSheetFailed(failed);
                    }}
                  />
                ) : null}
              </Section>
            </>
          )}
        </div>
      </Pane>
    </>
  );
}

type AppSheetProps = { app: App; directory: string | null; onClose: () => void };
let cachedAppSheet: ComponentType<AppSheetProps> | null = null;
function LazyAppSheet({ onFail, ...props }: AppSheetProps & { onFail: () => void }) {
  const [Comp, setComp] = useState<ComponentType<AppSheetProps> | null>(() => cachedAppSheet);
  useEffect(() => {
    if (cachedAppSheet !== null) return;
    let gone = false;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        gone = true;
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    void import("./home-app-sheet").then(
      m => {
        cachedAppSheet = m.HomeAppSheet;
        if (!gone) setComp(() => m.HomeAppSheet);
      },
      () => {
        if (!gone) onFail();
      },
    );
    return () => {
      gone = true;
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  return Comp ? <Comp {...props} /> : <Waiting />;
}
