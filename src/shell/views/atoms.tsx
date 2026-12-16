// Atoms: the atoms one may see (UX1), from Atoms' first level (UX9: My Atoms, the other roots,
// System), or from My Atoms where that is all. Where Atoms' pane is narrower than 62.5 rem, one
// atom at a time, as a stack with a way back: a folder's list (empty, it says so), and its inspector when
// its ⓘ is pressed (UX11); a document opened in its first app when pressed, else at its
// inspector, with what is inside it a step away (UX13). Wider, the way as columns, as Finder
// walks a folder, with the inspector of the last atom beside them. A row says what a person
// reads (UX10), and an atom is called as UX9 says (names.ts). A folder is made where MK1 to MK3
// let it: in a stack from its More, in columns from the top bar, in an empty folder from its view;
// a change the shell made is drawn from its answer at once (MK9).

import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { again, closeStep, go, up } from "../address";
import { leaveEmptyDocumentList } from "../address-routes";
import { api } from "../api";
import { asShown, focusRow, listedOf, makeableIn, marked, onChange, changedList, sheetOpen, useHeld } from "../changing";
import { levels, mineOnly } from "../first-level";
import { isFolder } from "../kinds";
import { focusViewTitle, onLiveNotice, scheduleRefresh, useListFocus } from "../live";
import { MY_ATOMS, nameOf } from "../names";
import { openIn } from "../opening";
import { Crumbs, type Crumb } from "../ui/crumbs";
import { putBack, putBackPane, scrolled } from "../panes";
import { inspecting, looking, me, place, notice, openFind, scrollTo, seeking, tries, way, type App, type AtomSeen } from "../state";
import { Banner, Button, Empty, IconButton, InfoIcon, List, LiveBanner, Pane, Row, Section, TopBar, Waiting } from "../ui/components";
import { EmptyView } from "../ui/empty-view";
import { MoreIcon, VaultIcon } from "../ui/icons";
import { columns, sideBar } from "../ui/layout";
import { said } from "../words";
import { AtomRow } from "./atom-row";
import { MovedBanner, MoreSheet, NewFolderSheet } from "./changes";
import { Inspector, type Inside } from "./inspector";

type Listed = { atoms: AtomSeen[]; next: string | null } | { failed: string } | null;

/** The atoms below `parent`, as they come: never another parent's, while its own are asked. Null: none asked (the first level). */
function useChildren(parent: string | null): Listed {
  const [listed, setListed] = useState<{ of: string | null; listed: Listed }>({ of: parent, listed: null });
  const attempt = tries.value;
  useEffect(() => {
    setListed({ of: parent, listed: null });
    if (parent === null) return;
    let gone = false;
    void api(`/api/v1/atoms/${encodeURIComponent(parent)}/children`).then(answer => {
      if (!gone) setListed({ of: parent, listed: answer.ok ? (answer.data as { atoms: AtomSeen[]; next: string | null }) : { failed: said(answer.data?.error) } });
    });
    // LV6: quietly refresh in place on live notices (never flashing Waiting or wiping on failure).
    const unsub = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !(ev.atoms?.includes(parent) ?? false)) return;
      scheduleRefresh(`children:${parent}`, async () => {
        if (gone) return;
        const answer = await api<{ atoms: AtomSeen[]; next: string | null }>(`/api/v1/atoms/${encodeURIComponent(parent)}/children`, { passive: true });
        if (gone || !answer.ok || answer.data === null) return;
        setListed(prev => (prev.of === parent ? { of: parent, listed: answer.data! } : prev));
      });
    });
    // MK9: a change the shell made is drawn from its answer, at once.
    const untell = onChange(change => {
      setListed(prev => {
        if (prev.of !== parent || prev.listed === null || !("atoms" in prev.listed)) return prev;
        const atoms = changedList(parent, prev.listed.atoms, change);
        return atoms === null ? prev : { of: parent, listed: { ...prev.listed, atoms } };
      });
    });
    return () => {
      gone = true;
      unsub();
      untell();
    };
  }, [parent, attempt]);
  const shown = listed.of === parent ? listed.listed : null;
  if (parent !== null && shown !== null && "atoms" in shown) listedOf.set(parent, shown.atoms);
  return shown;
}


/**
 * MK1 to MK3: New folder in the folder at the end of `path`, where it may be made and `atom.create`
 * is held there: whether it is offered, how it is opened, and its sheet. Made, in columns it is
 * chosen as a press chooses it; in a stack its row is in view, marked and focused.
 */
function useNewFolder(path: readonly AtomSeen[]) {
  const folder = path.at(-1);
  const makeable = makeableIn(path);
  const held = useHeld(makeable ? folder?.id : undefined, ["atom.create"]);
  const open = folder !== undefined && sheetOpen.value?.sheet === "new" && sheetOpen.value.of === folder.id;
  const setOpen = (yes: boolean) => (sheetOpen.value = yes && folder !== undefined ? { sheet: "new", of: folder.id } : null);
  const may = makeable && held["atom.create"] === true;
  const sheet =
    open && folder !== undefined ? (
      <NewFolderSheet
        folder={folder}
        onClose={() => setOpen(false)}
        done={made => {
          if (columns.value) {
            choose(path.length, made, false);
            focusRow(made.id);
          } else {
            marked.value = made.id;
            focusRow(made.id);
          }
        }}
      />
    ) : null;
  return { may, open: () => setOpen(true), sheet };
}

/**
 * LV6: focuses the chosen row in the preceding column when an empty or unmounted column loses focus,
 * else the view title. Resolves by column index so it still works when a document's last child
 * unmounts its own `<div class="column">` (UX11).
 */
function focusPreviousColumn(colEl: HTMLElement | null, depth: number): void {
  const prev =
    (colEl?.previousElementSibling as HTMLElement | null) ??
    document.querySelectorAll<HTMLElement>(".columns .column")[(mineOnly.value ? 0 : 1) + depth - 2] ??
    null;
  const chosen = prev?.querySelector<HTMLElement>(".row.focus, .row.on, [aria-current='true']");
  if (chosen) chosen.focus({ preventScroll: true });
  else focusViewTitle();
}

/**
 * Chooses `atom` at `depth` of the way: what was after it goes, and its address is gone to
 * (SC1). In a column the focus stays on the row chosen; a stack's view is replaced (UX4), and
 * goes down it (UX18).
 */
function choose(depth: number, atom: AtomSeen, focus: boolean): void {
  marked.value = null;
  // One's own directory, wherever it is chosen (under System's user.directories too), is My Atoms: its way starts at it.
  const next = atom.id === me.value?.directory ? [atom] : [...way.value.slice(0, depth), atom];
  go({ place: "atoms", id: atom.id }, {}, focus, focus ? "down" : null, scrolled(), () => (way.value = next));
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

/** UX5, UX20: once a list is there, each pane goes back to where it was scrolled when it was left (the page, on a phone). */
function useScrollKept(listed: Listed, shown: unknown): void {
  // Before the list is painted: no jump is seen. Again where the list comes back from over it (the inspector).
  useLayoutEffect(() => {
    if (listed === null || scrollTo.value === null) return;
    putBack(scrollTo.value);
    scrollTo.value = null;
  }, [listed, shown]);
}

/**
 * UX9: Atoms' first level: My Atoms, then the other roots one may list, then, under "System",
 * the roots of the seed; a group with nothing in it is not drawn; with nothing at all, it says so.
 */
function FirstLevel({ chosen, onChoose }: { chosen?: AtomSeen; onChoose: (atom: AtomSeen) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const at = levels.value;
  const allIds = at === null ? [] : [...(at.mine ? [at.mine.id] : []), ...at.others.map(a => a.id), ...at.system.map(a => a.id), ...(at.vault ? ["system:vault"] : [])];
  useListFocus(ref, allIds, focusViewTitle);
  // UX5, UX20: in columns, its column goes back to where it was scrolled once the first level is there.
  useLayoutEffect(() => {
    if (at !== null) putBackPane(ref.current?.closest<HTMLElement>("[data-pane]") ?? null);
  }, [at !== null]);
  if (at === null) return <Waiting />;
  if (at.mine === null && at.others.length === 0 && at.system.length === 0 && !at.vault)
    return (
      <EmptyView title="No atoms yet" sign="atoms">
        Atoms you keep, and atoms shared with you, will be here.
      </EmptyView>
    );
  const row = (atom: AtomSeen) => <AtomRow key={atom.id} atom={atom} state={chosen?.id === atom.id ? (way.value.length === 1 ? "focus" : "on") : undefined} onClick={() => onChoose(atom)} />;
  const openVault = () => go({ place: "vault", name: null }, {}, true, !columns.value ? "down" : null, scrolled());
  return (
    <div class="first-level" ref={ref}>
      {at.mine ? <List label={MY_ATOMS}>{[row(at.mine)]}</List> : null}
      {at.others.length > 0 ? <List label="Other atoms">{at.others.map(row)}</List> : null}
      {at.system.length > 0 || at.vault ? (
        <Section id="system-heading" title="System">
          <List labelledby="system-heading">
            {at.system.map(row)}
            {at.vault ? <Row key="system:vault" icon={<VaultIcon />} title="Vault" detail="Secrets for flows" chevron liveId="system:vault" onClick={openVault} /> : null}
          </List>
        </Section>
      ) : null}
    </div>
  );
}

/**
 * UX15: what a folder says empty: a whole view (a stack, or My Atoms shown alone in columns) is
 * designed; a column says it in one line.
 */
function EmptyOf({ atom, whole, make }: { atom: AtomSeen | undefined; whole: boolean; make?: () => void }) {
  const mine = atom !== undefined && atom.id === me.value?.directory;
  if (!whole) return <Empty>{mine ? "Nothing is in My Atoms yet." : "This folder is empty."}</Empty>;
  // MK3: a whole empty view offers a folder, where one may be made.
  const action = make === undefined ? undefined : { label: "New folder", onClick: make };
  return mine ? (
    <EmptyView title="My Atoms is empty" action={action}>
      What you and your apps keep in Atom will be here.
    </EmptyView>
  ) : (
    <EmptyView title="This folder is empty" action={action} />
  );
}

/** UX22: the way as crumbs, from the leading edge: Atoms, then each atom on it; where My Atoms is all, the way starts at it. */
function crumbsOf(path: AtomSeen[]): Crumb[] {
  const steps: Crumb[] = path.map((atom, i) => ({ key: atom.id, label: nameOf(atom), current: i === path.length - 1, onClick: () => go({ place: "atoms", id: atom.id }) }));
  return mineOnly.value ? steps : [{ key: "atoms", label: "Atoms", onClick: () => go({ place: "atoms", id: null }) }, ...steps];
}

/** A wide screen: the first level, a column for each atom on the way, and the inspector of the last. */
function Columns() {
  const path = way.value;
  const last = path.at(-1);
  const top = mineOnly.value;
  // UX1, UX20, LV7: the column of the atom chosen is in view, however deep its way (including after
  // a live move deeper), with a whole column at the leading edge: the first from which the rest fit.
  const columnsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const columns = columnsRef.current;
    const all = columns === null ? [] : [...columns.querySelectorAll<HTMLElement>(":scope > .column")];
    const end = all.at(-1);
    if (columns === null || end === undefined) return;
    // Where each column starts and the last ends, along the columns (not the page).
    const origin = columns.getBoundingClientRect().left - columns.scrollLeft;
    const start = (column: HTMLElement) => column.getBoundingClientRect().left - origin;
    const reach = end.getBoundingClientRect().right - origin;
    const first = all.find(column => reach - start(column) <= columns.clientWidth) ?? end;
    columns.scrollTo({ left: Math.min(start(first), columns.scrollWidth - columns.clientWidth), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [last?.id, path.length]);
  // MK3: the folder whose list is last on the way: the folder chosen last, or the parent of the document chosen last.
  const listing = last !== undefined && !isFolder(last) ? path.slice(0, -1) : path;
  const making = useNewFolder(listing);
  return (
    <>
      <TopBar
        lead
        title={<Crumbs items={crumbsOf(path)} />}
        actions={
          making.may ? (
            <Button kind="quiet" onClick={making.open}>
              New folder
            </Button>
          ) : null
        }
      />
      <Notice />
      <MovedBanner />
      <LiveBanner />
      {making.sheet}
      <div class="atoms-columns">
        {/* UX20: the view's main pane is its last column. */}
        <div class="columns" ref={columnsRef} data-main="last">
          {top ? null : (
            <Pane id="column:top" label="Atoms" class="column">
              <FirstLevel chosen={path[0]} onChoose={atom => choose(0, atom, false)} />
            </Pane>
          )}
          {path.map((atom, i) => (
            <Column key={atom.id} parent={atom} depth={i + 1} make={making.may ? making.open : undefined} />
          ))}
        </div>
        <Pane id="inspector" as="aside" label="Inspector" print class="inspector-pane">
          {last === undefined ? <Empty>Choose an atom to see it here.</Empty> : <Inspector key={last.id} atom={last} />}
        </Pane>
      </div>
    </>
  );
}

function Column({ parent, depth, make }: { parent: AtomSeen; depth: number; make?: () => void }) {
  const colRef = useRef<HTMLDivElement>(null);
  const listed = useChildren(parent.id);
  // UX5, UX20: the column goes back to where it was scrolled once its list is there.
  useLayoutEffect(() => {
    if (listed !== null) putBackPane(colRef.current);
  }, [listed !== null]);
  const childIds = listed !== null && "atoms" in listed ? listed.atoms.map(a => a.id) : [];
  useListFocus(colRef, childIds, () => focusPreviousColumn(colRef.current, depth));
  const chosen = way.value[depth];
  const last = depth === way.value.length - 1;
  // UX11: an atom other than a folder, chosen last with nothing below it, is the inspector beside: no column.
  if (depth === way.value.length && !isFolder(parent) && listed !== null && "atoms" in listed && listed.atoms.length === 0) return null;
  // UX15: My Atoms shown alone, and empty, is drawn across the columns.
  const whole = mineOnly.value && depth === 1 && way.value.length === 1 && listed !== null && "atoms" in listed && listed.atoms.length === 0;
  return (
    <Pane id={`column:${parent.id}`} label={nameOf(parent)} class={whole ? "column whole" : "column"} paneRef={colRef}>
      <Children listed={listed} label={nameOf(parent)} empty={<EmptyOf atom={parent} whole={whole} make={whole ? make : undefined} />} render={atom => <AtomRow key={atom.id} atom={atom} parent={parent} state={chosen?.id === atom.id ? (last ? "focus" : "on") : undefined} onClick={() => choose(depth, atom, false)} />} />
    </Pane>
  );
}

/**
 * UX13: a document pressed in a stack's list opens in the first app that opens it (SH12), as a
 * step of the history at its address; one that no app opens is shown at its inspector.
 */
async function press(depth: number, atom: AtomSeen): Promise<void> {
  unopened.value = null;
  marked.value = null;
  if (isFolder(atom) || atom.doc === undefined) return choose(depth, atom, true);
  // The press is answered at once: the row is marked, and shows it waits where the answer is slow (UX5).
  pressed.value = { id: atom.id, slow: false };
  // The view the press was made in: where another is shown by the time the apps answer, the press is done with.
  const at = `${location.pathname} ${(history.state as { pos?: number } | null)?.pos}`;
  const slow = setTimeout(() => {
    if (pressed.value?.id === atom.id) pressed.value = { id: atom.id, slow: true };
  }, 100);
  try {
    const found = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
    const first = found.ok ? found.data!.apps[0] : undefined;
    // The way may have changed while the apps were asked: a press elsewhere is the one acted on.
    if (way.value.length !== depth || pressed.value?.id !== atom.id || place.value !== "atoms" || `${location.pathname} ${(history.state as { pos?: number } | null)?.pos}` !== at) return;
    const failed = first === undefined ? null : await openIn(first, atom);
    if (first !== undefined && failed === null) return;
    // No app opens it, or the app could not: its inspector, saying why where an app could not (UX6).
    choose(depth, atom, true);
    if (failed !== null) unopened.value = { id: atom.id, text: failed };
  } finally {
    clearTimeout(slow);
    if (pressed.value?.id === atom.id) pressed.value = null;
  }
}

/** The document pressed in a stack's list whose app is being asked for, and whether it is slow to come (UX13). */
const pressed = signal<{ id: string; slow: boolean } | null>(null);
/** A document pressed whose app could not open it, and the sentence that says why (UX6). */
const unopened = signal<{ id: string; text: string } | null>(null);

/** UX13: what is inside a document, from the first page of its list: a count, "or more" where the page says there are more. */
function insideOf(listed: Listed, open: () => void): Inside | undefined {
  if (listed === null || !("atoms" in listed)) return undefined;
  const count = listed.atoms.length;
  if (count === 0 && listed.next === null) return undefined;
  const said = count === 0 ? "" : listed.next !== null ? `${count} or more` : count === 1 ? "1 item" : `${count} items`;
  return { said, open };
}

/** Where Atoms' pane is narrower than 62.5 rem (UX1, UX13): the first level, or one atom at a time, its list or its inspector, with the way back. */
function Stack() {
  const stackRef = useRef<HTMLDivElement>(null);
  const path = way.value;
  const here = path.at(-1);
  const top = mineOnly.value;
  const listed = useChildren(here?.id ?? null);
  const folder = here !== undefined && isFolder(here);
  // UX11, UX13: a folder is its list, its inspector a step over it; a document is its inspector, the list inside it a step over it.
  const showInspector = here !== undefined && (folder ? inspecting.value : !looking.value);
  const childIds = here !== undefined && !showInspector && listed !== null && "atoms" in listed ? listed.atoms.map(a => a.id) : [];
  useListFocus(stackRef, childIds, focusViewTitle);
  // LV7: if a document's `{ inside: true }` list loses its last child, transition calmly to its inspector.
  useEffect(() => {
    if (here !== undefined && !folder && looking.value && listed !== null && "atoms" in listed && listed.atoms.length === 0 && listed.next === null) {
      leaveEmptyDocumentList(here);
    }
  }, [here?.id, folder, looking.value, listed]);
  const stepped = here !== undefined && (inspecting.value || looking.value);
  const step = history.state as { over?: string } | null;
  const above = path.at(-2);
  const back =
    here === undefined || (top && path.length === 1 && !stepped)
      ? undefined
      : stepped
        ? { label: step?.over ?? nameOf(here), onClick: closeStep }
        : { label: above === undefined ? "Atoms" : nameOf(above), onClick: () => up({ place: "atoms", id: above?.id ?? null }) };
  useScrollKept(listed, showInspector);
  // What an app could not do is said of the document it was pressed on, and of no other.
  useEffect(() => {
    if (unopened.value !== null && unopened.value.id !== here?.id) unopened.value = null;
  }, [here?.id]);
  const title = here === undefined ? "Atoms" : nameOf(here);
  // MK3: a folder's More holds New folder and About it (UX11): a phone's top bar keeps two controls at its end.
  const making = useNewFolder(folder ? path : []);
  const more = here !== undefined && sheetOpen.value?.sheet === "more" && sheetOpen.value.of === here.id;
  const showMore = (yes: boolean) => (sheetOpen.value = yes && here !== undefined ? { sheet: "more", of: here.id } : null);
  return (
    <>
      <TopBar
        title={title}
        back={back}
        actions={
          folder && !showInspector ? (
            making.may ? (
              <IconButton label={`More for “${asShown(title)}”`} onClick={() => showMore(true)}>
                <MoreIcon />
              </IconButton>
            ) : (
              // Where New folder is not offered, More would hold About alone: the ⓘ stays (UX11).
              <IconButton label={`About “${asShown(title)}”`} onClick={() => go({ place: "atoms", id: here!.id }, { about: true })}>
                <InfoIcon />
              </IconButton>
            )
          ) : null
        }
        search={sideBar.value ? undefined : openFind}
      />
      <Notice />
      <MovedBanner />
      <LiveBanner />
      {more && here !== undefined ? (
        <MoreSheet
          folder={here}
          makeable={making.may}
          onClose={() => showMore(false)}
          onNewFolder={() => {
            showMore(false);
            making.open();
          }}
          onAbout={() => {
            showMore(false);
            go({ place: "atoms", id: here.id }, { about: true });
          }}
        />
      ) : null}
      {making.sheet}
      <Pane key={`${here?.id ?? ""}:${showInspector ? "about" : "list"}`} id={`atoms:${here?.id ?? ""}:${showInspector ? "about" : "list"}`} label={title} main print class="atoms-stack" paneRef={stackRef}>
        {here === undefined ? (
          <FirstLevel onChoose={atom => choose(0, atom, true)} />
        ) : showInspector ? (
          <>
            {unopened.value?.id === here.id ? <Banner tone="failure">{unopened.value.text}</Banner> : null}
            <Inspector key={here.id} atom={here} stacked inside={folder ? undefined : insideOf(listed, () => go({ place: "atoms", id: here.id }, { inside: true }, true, "down"))} />
          </>
        ) : (
          <Children listed={listed} label={title} empty={<EmptyOf atom={here} whole make={making.may ? making.open : undefined} />} render={atom => <AtomRow key={atom.id} atom={atom} parent={here} state={pressed.value?.id === atom.id || marked.value === atom.id ? "on" : undefined} waiting={pressed.value?.id === atom.id && pressed.value.slow} onClick={() => void press(path.length, atom)} />} />
        )}
      </Pane>
    </>
  );
}

function Children({ listed, label, empty, render }: { listed: Listed; label: string; empty: ComponentChildren; render: (atom: AtomSeen) => ComponentChildren }) {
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
  if (listed.atoms.length === 0) return <>{empty}</>;
  return <List label={label}>{listed.atoms.map(render)}</List>;
}
