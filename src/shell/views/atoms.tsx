// Atoms: the atoms one may see (UX1), from Atoms' first level (UX9: My Atoms, the other roots,
// System), or from My Atoms where that is all. On a phone, one atom at a time, as a stack with a
// way back: a folder's list (empty, it says so), another atom's list where it holds atoms, else
// its inspector, and the inspector when its ⓘ is pressed (UX11). On a wide screen, the way as
// columns, as Finder walks a folder, with the inspector of the last atom beside them. A row says
// what a person reads (UX10), and an atom is called as UX9 says (names.ts).

import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { again, closeStep, go, up } from "../address";
import { api } from "../api";
import { levels, mineOnly } from "../first-level";
import { isFolder } from "../kinds";
import { MY_ATOMS, nameOf } from "../names";
import { inspecting, me, notice, openFind, scrollTo, seeking, tries, way, type AtomSeen } from "../state";
import { Banner, Empty, IconButton, InfoIcon, List, Row, TopBar, Waiting } from "../ui/components";
import { columns, sideBar } from "../ui/layout";
import { saidWhen } from "../when";
import { said } from "../words";
import { Inspector } from "./inspector";
import "./atoms.css";

type Listed = { atoms: AtomSeen[] } | { failed: string } | null;

/** The atoms below `parent`, as they come: never another parent's, while its own are asked. Null: none asked (the first level). */
function useChildren(parent: string | null): Listed {
  const [listed, setListed] = useState<{ of: string | null; listed: Listed }>({ of: parent, listed: null });
  const attempt = tries.value;
  useEffect(() => {
    setListed({ of: parent, listed: null });
    if (parent === null) return;
    let gone = false;
    void api(`/api/v1/atoms/${encodeURIComponent(parent)}/children`).then(answer => {
      if (!gone) setListed({ of: parent, listed: answer.ok ? { atoms: (answer.data as { atoms: AtomSeen[] }).atoms } : { failed: said(answer.data?.error) } });
    });
    return () => {
      gone = true;
    };
  }, [parent, attempt]);
  return listed.of === parent ? listed.listed : null;
}

/**
 * Chooses `atom` at `depth` of the way: what was after it goes, and its address is gone to
 * (SC1). In a column the focus stays on the row chosen; a stack's view is replaced (UX4).
 */
function choose(depth: number, atom: AtomSeen, focus: boolean): void {
  // One's own directory, wherever it is chosen (under System's user.directories too), is My Atoms: its way starts at it.
  way.value = atom.id === me.value?.directory ? [atom] : [...way.value.slice(0, depth), atom];
  go({ place: "atoms", id: atom.id }, {}, focus);
}

export function Atoms() {
  if (seeking.value)
    return (
      <>
        <TopBar title="Atoms" search={sideBar.value ? undefined : openFind} />
        <Waiting />
      </>
    );
  return columns.value ? <Columns /> : <Stack />;
}

/** SC2: what a link led to and is not there is said above the roots; so is Atom out of reach. */
function Notice() {
  if (notice.value === null) return null;
  return (
    <Banner tone={notice.value.tone} action={notice.value.tone === "failure" ? { label: "Try again", onClick: () => void again() } : undefined}>
      {notice.value.text}
    </Banner>
  );
}

/** UX5: once a list is there, the page goes back to where it was scrolled when it was left. */
function useScrollKept(listed: Listed, shown: unknown): void {
  // Before the list is painted: no jump is seen. Again where the list comes back from over it (the inspector).
  useLayoutEffect(() => {
    if (listed === null || scrollTo.value === null) return;
    window.scrollTo(0, scrollTo.value);
    scrollTo.value = null;
  }, [listed, shown]);
}

/** UX10: an atom's row: the sign of its kind, what the shell calls it, and when it changed where it is no folder. */
function AtomRow({ atom, parent, state, onClick }: { atom: AtomSeen; parent?: AtomSeen; state?: "on" | "focus"; onClick: () => void }) {
  const folder = isFolder(atom);
  // A row knows its parent: directly under user.directories, an atom.user.directory is a person's.
  const under = parent === undefined ? undefined : parent.urn === "userdirs";
  return <Row title={nameOf(atom, under)} kind={folder ? "folder" : "document"} detail={folder || atom.updated_at === undefined ? undefined : saidWhen(atom.updated_at)} chevron={folder} state={state} onClick={onClick} />;
}

/**
 * UX9: Atoms' first level: My Atoms, then the other roots one may list, then, under "System",
 * the roots of the seed; a group with nothing in it is not drawn; with nothing at all, it says so.
 */
function FirstLevel({ chosen, onChoose }: { chosen?: AtomSeen; onChoose: (atom: AtomSeen) => void }) {
  const at = levels.value;
  if (at === null) return <Waiting />;
  if (at.mine === null && at.others.length === 0 && at.system.length === 0) return <Empty>You have no atoms here yet.</Empty>;
  const row = (atom: AtomSeen) => <AtomRow key={atom.id} atom={atom} state={chosen?.id === atom.id ? (way.value.length === 1 ? "focus" : "on") : undefined} onClick={() => onChoose(atom)} />;
  return (
    <div class="first-level">
      {at.mine ? <List label={MY_ATOMS}>{[row(at.mine)]}</List> : null}
      {at.others.length > 0 ? <List label="Other atoms">{at.others.map(row)}</List> : null}
      {at.system.length > 0 ? (
        <section aria-labelledby="system-heading">
          <h2 id="system-heading" class="list-heading">
            System
          </h2>
          <List label="System">{at.system.map(row)}</List>
        </section>
      ) : null}
    </div>
  );
}

/** What a folder says empty: My Atoms its own words (UX11). */
const emptyOf = (atom: AtomSeen | undefined): string => (atom !== undefined && atom.id === me.value?.directory ? "Nothing is in My Atoms yet. What you and your apps keep in Atom will be here." : "This folder is empty.");

/** The way as crumbs: each a way to its atom; a long way keeps its end in view, and a crumb out of sight takes no focus. */
function Crumbs({ path }: { path: AtomSeen[] }) {
  const crumbs = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const bar = crumbs.current;
    if (!bar) return;
    const left = bar.getBoundingClientRect().left;
    for (const crumb of bar.querySelectorAll<HTMLElement>(".crumb")) crumb.inert = crumb.getBoundingClientRect().left < left - 0.5;
    const first = bar.querySelector(".crumb");
    bar.classList.toggle("cut", first !== null && first.getBoundingClientRect().left < left - 0.5);
  });
  // Where My Atoms is all, the way starts at it: there is no first level above it.
  const top = mineOnly.value;
  return (
    <span class="crumbs" ref={crumbs}>
      {top ? null : (
        <button type="button" class="crumb" onClick={() => go({ place: "atoms", id: null })}>
          Atoms
        </button>
      )}
      {path.map((atom, i) => (
        <Fragment key={atom.id}>
          {top && i === 0 ? null : (
            <span class="crumb-gap" aria-hidden="true">
              {" › "}
            </span>
          )}
          <button type="button" class="crumb" aria-current={i === path.length - 1 ? "location" : undefined} onClick={() => go({ place: "atoms", id: atom.id })}>
            {nameOf(atom)}
          </button>
        </Fragment>
      ))}
    </span>
  );
}

/** A wide screen: the first level, a column for each atom on the way, and the inspector of the last. */
function Columns() {
  const path = way.value;
  const last = path.at(-1);
  const top = mineOnly.value;
  // UX1: the column of the atom chosen is in view, however deep its way.
  const columnsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const all = columnsRef.current?.querySelectorAll<HTMLElement>(".column");
    all?.[all.length - 1]?.scrollIntoView({ inline: "end", block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [last?.id]);
  return (
    <>
      <TopBar title={<Crumbs path={path} />} />
      <Notice />
      <div class="atoms-columns">
        <div class="columns" ref={columnsRef}>
          {top ? null : (
            <div class="column">
              <FirstLevel chosen={path[0]} onChoose={atom => choose(0, atom, false)} />
            </div>
          )}
          {path.map((atom, i) => (
            <Column key={atom.id} parent={atom} depth={i + 1} />
          ))}
        </div>
        <aside class="inspector-pane" aria-label="Inspector">
          {last === undefined ? <Empty>Choose an atom to see it here.</Empty> : <Inspector key={last.id} atom={last} />}
        </aside>
      </div>
    </>
  );
}

function Column({ parent, depth }: { parent: AtomSeen; depth: number }) {
  const listed = useChildren(parent.id);
  const chosen = way.value[depth];
  const last = depth === way.value.length - 1;
  // UX11: an atom other than a folder, chosen last with nothing below it, is the inspector beside: no column.
  if (depth === way.value.length && !isFolder(parent) && listed !== null && "atoms" in listed && listed.atoms.length === 0) return null;
  return (
    <div class="column">
      <Children listed={listed} label={nameOf(parent)} empty={emptyOf(parent)} render={atom => <AtomRow key={atom.id} atom={atom} parent={parent} state={chosen?.id === atom.id ? (last ? "focus" : "on") : undefined} onClick={() => choose(depth, atom, false)} />} />
    </div>
  );
}

/** A phone: the first level, or one atom at a time, its list or its inspector, with the way back. */
function Stack() {
  const path = way.value;
  const here = path.at(-1);
  const top = mineOnly.value;
  const listed = useChildren(here?.id ?? null);
  const holds = listed !== null && "atoms" in listed && listed.atoms.length > 0;
  // The inspector over a list goes back to that list; else, up a level. My Atoms, where it is all, has no way back.
  const overList = inspecting.value && here !== undefined && (holds || isFolder(here));
  const above = path.at(-2);
  const back =
    here === undefined || (top && path.length === 1)
      ? undefined
      : {
          label: overList ? nameOf(here) : above === undefined ? "Atoms" : nameOf(above),
          onClick: () => (overList ? closeStep() : up({ place: "atoms", id: above?.id ?? null })),
        };
  // UX11: an atom other than a folder with nothing below it is seen by its inspector.
  const showInspector = here !== undefined && (inspecting.value || (!isFolder(here) && listed !== null && "atoms" in listed && listed.atoms.length === 0));
  useScrollKept(listed, showInspector);
  const title = here === undefined ? "Atoms" : nameOf(here);
  return (
    <>
      <TopBar
        title={title}
        back={back}
        actions={
          here !== undefined && !showInspector ? (
            <IconButton label={`About ${title}`} onClick={() => go({ place: "atoms", id: here.id }, { about: true })}>
              <InfoIcon />
            </IconButton>
          ) : null
        }
        search={sideBar.value ? undefined : openFind}
      />
      <Notice />
      <div class="atoms-stack">
        {here === undefined ? (
          <FirstLevel onChoose={atom => choose(0, atom, true)} />
        ) : showInspector ? (
          <Inspector key={here.id} atom={here} />
        ) : (
          <Children listed={listed} label={title} empty={emptyOf(here)} render={atom => <AtomRow key={atom.id} atom={atom} parent={here} onClick={() => choose(path.length, atom, true)} />} />
        )}
      </div>
    </>
  );
}

function Children({ listed, label, empty, render }: { listed: Listed; label: string; empty: string; render: (atom: AtomSeen) => ComponentChildren }) {
  if (listed === null) return <Waiting />;
  // Where the banner above says Atom cannot be reached, a list that could not be asked says nothing more;
  // else Atom out of reach is said with a way to try again (UX5), another failure in its sentence.
  if ("failed" in listed) {
    if (notice.value?.tone === "failure") return null;
    return listed.failed === said("network.failed") ? (
      <Banner tone="failure" action={{ label: "Try again", onClick: () => void again() }}>
        {listed.failed}
      </Banner>
    ) : (
      <Empty>{listed.failed}</Empty>
    );
  }
  if (listed.atoms.length === 0) return <Empty>{empty}</Empty>;
  return <List label={label}>{listed.atoms.map(render)}</List>;
}
