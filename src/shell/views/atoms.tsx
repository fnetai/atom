// Atoms: the atoms one may see, from the roots down (UX1). On a phone, one atom's children at a
// time, as a stack with a way back; an atom with nothing below it, or the one whose ⓘ was
// pressed, shows its inspector. On a wide screen, the way as columns, as Finder walks a folder,
// with the inspector of the last atom beside them.

import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { again, closeStep, go, up } from "../address";
import { api } from "../api";
import { inspecting, notice, scrollTo, seeking, way, type AtomSeen } from "../state";
import { Banner, Empty, IconButton, InfoIcon, List, Row, TopBar, Waiting } from "../ui/components";
import { columns } from "../ui/layout";
import { said } from "../words";
import { Inspector } from "./inspector";
import "./atoms.css";

type Listed = { atoms: AtomSeen[] } | { failed: string } | null;

/** The atoms below `parent` (the roots where null), as they come: never another parent's, while its own are asked. */
function useChildren(parent: string | null): Listed {
  const [listed, setListed] = useState<{ of: string | null; listed: Listed }>({ of: parent, listed: null });
  useEffect(() => {
    setListed({ of: parent, listed: null });
    let gone = false;
    const path = parent === null ? "/api/v1/roots" : `/api/v1/atoms/${encodeURIComponent(parent)}/children`;
    void api(path).then(answer => {
      if (!gone) setListed({ of: parent, listed: answer.ok ? { atoms: (answer.data as { atoms: AtomSeen[] }).atoms } : { failed: said(answer.data?.error) } });
    });
    return () => {
      gone = true;
    };
  }, [parent]);
  return listed.of === parent ? listed.listed : null;
}

/**
 * Chooses `atom` at `depth` of the way: what was after it goes, and its address is gone to
 * (SC1). In a column the focus stays on the row chosen; a stack's view is replaced (UX4).
 */
function choose(depth: number, atom: AtomSeen, focus: boolean): void {
  way.value = [...way.value.slice(0, depth), atom];
  go({ place: "atoms", id: atom.id }, {}, focus);
}

export function Atoms() {
  if (seeking.value)
    return (
      <>
        <TopBar title="Atoms" />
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

/** The way as crumbs: each a way to its atom; a long way keeps its end in view, and a crumb out of sight takes no focus. */
function Crumbs({ path }: { path: AtomSeen[] }) {
  const crumbs = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const bar = crumbs.current;
    if (!bar) return;
    const left = bar.getBoundingClientRect().left;
    for (const crumb of bar.querySelectorAll<HTMLElement>(".crumb")) crumb.inert = crumb.getBoundingClientRect().left < left - 0.5;
    bar.classList.toggle("cut", bar.querySelector(".crumb")!.getBoundingClientRect().left < left - 0.5);
  });
  return (
    <span class="crumbs" ref={crumbs}>
      <button type="button" class="crumb" onClick={() => go({ place: "atoms", id: null })}>
        Atoms
      </button>
      {path.map((atom, i) => (
        <Fragment key={atom.id}>
          <span class="crumb-gap" aria-hidden="true">
            {" › "}
          </span>
          <button type="button" class="crumb" aria-current={i === path.length - 1 ? "location" : undefined} onClick={() => go({ place: "atoms", id: atom.id })}>
            {atom.name}
          </button>
        </Fragment>
      ))}
    </span>
  );
}

/** A wide screen: a column for each atom on the way, and the inspector of the last. */
function Columns() {
  const path = way.value;
  const last = path.at(-1);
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
          <Column parent={null} depth={0} />
          {path.map((atom, i) => (
            <Column key={atom.id} parent={atom.id} depth={i + 1} />
          ))}
        </div>
        <aside class="inspector-pane" aria-label="Inspector">
          {last === undefined ? <Empty>Choose an atom to see it here.</Empty> : <Inspector key={last.id} atom={last} />}
        </aside>
      </div>
    </>
  );
}

function Column({ parent, depth }: { parent: string | null; depth: number }) {
  const listed = useChildren(parent);
  const chosen = way.value[depth];
  const last = depth === way.value.length - 1;
  // The atom chosen last with nothing below it is seen in the inspector beside: no empty column between.
  if (depth === way.value.length && listed !== null && "atoms" in listed && listed.atoms.length === 0) return null;
  return (
    <div class="column">
      <Children listed={listed} label={parent === null ? "Atoms" : (way.value[depth - 1]?.name ?? "")} render={atom => <Row key={atom.id} title={atom.name} detail={atom.type} chevron state={chosen?.id === atom.id ? (last ? "focus" : "on") : undefined} onClick={() => choose(depth, atom, false)} />} />
    </div>
  );
}

/** A phone: one atom at a time, its children or its inspector, with the way back. */
function Stack() {
  const path = way.value;
  const here = path.at(-1);
  const listed = useChildren(here?.id ?? null);
  // The inspector over what is below an atom goes back to that atom's list; else, up a level.
  const overList = inspecting.value && listed !== null && "atoms" in listed && listed.atoms.length > 0;
  const back =
    here === undefined
      ? undefined
      : {
          label: overList ? here.name : (path.at(-2)?.name ?? "Atoms"),
          onClick: () => (overList ? closeStep() : up({ place: "atoms", id: path.at(-2)?.id ?? null })),
        };
  // An atom with nothing below it is seen by its inspector.
  const showInspector = here !== undefined && (inspecting.value || (listed !== null && "atoms" in listed && listed.atoms.length === 0));
  useScrollKept(listed, showInspector);
  return (
    <>
      <TopBar
        title={here?.name ?? "Atoms"}
        back={back}
        actions={
          here !== undefined && !showInspector ? (
            <IconButton label={`About ${here.name}`} onClick={() => go({ place: "atoms", id: here.id }, { about: true })}>
              <InfoIcon />
            </IconButton>
          ) : null
        }
      />
      <Notice />
      <div class="atoms-stack">
        {showInspector ? <Inspector key={here.id} atom={here} /> : <Children listed={listed} label={here?.name ?? "Atoms"} render={atom => <Row key={atom.id} title={atom.name} detail={atom.type} chevron onClick={() => choose(path.length, atom, true)} />} />}
      </div>
    </>
  );
}

function Children({ listed, label, render }: { listed: Listed; label: string; render: (atom: AtomSeen) => ComponentChildren }) {
  if (listed === null) return <Waiting />;
  // Where the banner above says Atom cannot be reached, a list that could not be asked says nothing more.
  if ("failed" in listed) return notice.value?.tone === "failure" ? null : <Empty>{listed.failed}</Empty>;
  if (listed.atoms.length === 0) return <Empty>Nothing is here.</Empty>;
  return <List label={label}>{listed.atoms.map(render)}</List>;
}
