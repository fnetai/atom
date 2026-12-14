// Atoms: the atoms one may see, from the roots down (UX1). On a phone, one atom's children at a
// time, as a stack with a way back; an atom with nothing below it, or the one whose ⓘ was
// pressed, shows its inspector. On a wide screen, the way as columns, as Finder walks a folder,
// with the inspector of the last atom beside them.

import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { closeStep, go } from "../address";
import { api } from "../api";
import { inspecting, notice, seeking, way, type AtomSeen } from "../state";
import { Empty, IconButton, InfoIcon, List, Row, TopBar, Waiting } from "../ui/components";
import { columns } from "../ui/layout";
import { said } from "../words";
import { Inspector } from "./inspector";
import "./atoms.css";

type Listed = { atoms: AtomSeen[] } | { failed: string } | null;

/** The atoms below `parent` (the roots where null), as they come. */
function useChildren(parent: string | null): Listed {
  const [listed, setListed] = useState<Listed>(null);
  useEffect(() => {
    setListed(null);
    let gone = false;
    const path = parent === null ? "/api/v1/roots" : `/api/v1/atoms/${encodeURIComponent(parent)}/children`;
    void api(path).then(answer => {
      if (!gone) setListed(answer.ok ? { atoms: (answer.data as { atoms: AtomSeen[] }).atoms } : { failed: said(answer.data?.error) });
    });
    return () => {
      gone = true;
    };
  }, [parent]);
  return listed;
}

/** Chooses `atom` at `depth` of the way: what was after it goes, and its address is gone to (SC1). */
function choose(depth: number, atom: AtomSeen): void {
  way.value = [...way.value.slice(0, depth), atom];
  go({ place: "atoms", id: atom.id });
}

export function Atoms() {
  if (seeking.value) return <Waiting />;
  return columns.value ? <Columns /> : <Stack />;
}

/** SC2: what a link led to and is not there is said above the roots. */
function Notice() {
  return notice.value === null ? null : (
    <p class="atoms-notice" role="status">
      {notice.value}
    </p>
  );
}

/** A wide screen: a column for each atom on the way, and the inspector of the last. */
function Columns() {
  const path = way.value;
  const last = path.at(-1);
  return (
    <>
      <TopBar title={<span class="crumbs">{["Atoms", ...path.map(atom => atom.name)].join(" › ")}</span>} />
      <Notice />
      <div class="atoms-columns">
        <div class="columns">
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
  return (
    <div class="column">
      <Children listed={listed} label={parent === null ? "Atoms" : (way.value[depth - 1]?.name ?? "")} render={atom => <Row key={atom.id} title={atom.name} detail={atom.type} chevron state={chosen?.id === atom.id ? (last ? "focus" : "on") : undefined} onClick={() => choose(depth, atom)} />} />
    </div>
  );
}

/** A phone: one atom at a time, its children or its inspector, with the way back. */
function Stack() {
  const path = way.value;
  const here = path.at(-1);
  const listed = useChildren(here?.id ?? null);
  const back =
    here === undefined
      ? undefined
      : {
          label: path.at(-2)?.name ?? "Atoms",
          onClick: () => {
            if (inspecting.value && listed !== null && "atoms" in listed && listed.atoms.length > 0) closeStep();
            else go({ place: "atoms", id: path.at(-2)?.id ?? null });
          },
        };
  // An atom with nothing below it is seen by its inspector.
  const showInspector = here !== undefined && (inspecting.value || (listed !== null && "atoms" in listed && listed.atoms.length === 0));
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
        {showInspector ? <Inspector key={here.id} atom={here} /> : <Children listed={listed} label={here?.name ?? "Atoms"} render={atom => <Row key={atom.id} title={atom.name} detail={atom.type} chevron onClick={() => choose(path.length, atom)} />} />}
      </div>
    </>
  );
}

function Children({ listed, label, render }: { listed: Listed; label: string; render: (atom: AtomSeen) => ComponentChildren }) {
  if (listed === null) return <Waiting />;
  if ("failed" in listed) return <Empty>{listed.failed}</Empty>;
  if (listed.atoms.length === 0) return <Empty>Nothing is here.</Empty>;
  return <List label={label}>{listed.atoms.map(render)}</List>;
}
