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
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { again, closeStep, go, up } from "../address";
import { leaveEmptyDocumentList } from "../address-routes";
import { onSignOutClean } from "../announce";
import { api } from "../api";
import { asShown, focusRow, listedOf, makeableIn, marked, onChange, changedList, plainShown, sheetOpen, useHeld } from "../changing";
import { levels, mineOnly } from "../first-level";
import { isFolder, isProtectedFolder, protectedAppOf, protectedUrnOf, type ProtectedApp } from "../kinds";
import { focusViewTitle, onLiveNotice, scheduleRefresh, useListFocus } from "../live";
import { MY_ATOMS, nameOf } from "../names";
import { openIn } from "../opening";
import { setShowSystemAtoms, showSystemAtoms } from "../prefs";
import {
  canOpenProtectedApp,
  openProtectedApp,
  openProtectedItem,
  protectedEmptyText,
  protectedItemKind,
  protectedOpenLabel,
  useProtectedChildren,
  type ProtectedListed,
} from "../protected";
import { Crumbs, type Crumb } from "../ui/crumbs";
import { putBack, putBackPane, scrolled } from "../panes";
import { inspecting, looking, me, place, notice, openFind, scrollTo, seeking, tries, way, type App, type AtomSeen } from "../state";
import { Banner, Button, Empty, IconButton, InfoIcon, List, LiveBanner, Pane, Row, Section, TopBar, Waiting } from "../ui/components";
import { EmptyView } from "../ui/empty-view";
import { MoreIcon, VaultIcon } from "../ui/icons";
import { columns, sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidWhen } from "../when";
import { said } from "../words";
import { AtomRow } from "./atom-row";
import { MovedBanner, MoreSheet, NewFolderSheet } from "./changes";
import { Inspector, type Inside } from "./inspector";
import { UpdateSheet, useSystemUpdate } from "../update-data";

/** LV6: paginated lists re-read up to the pages already loaded, capped at 5 pages. */
const MAX_REFRESH_PAGES = 5;

type Listed =
  | { atoms: AtomSeen[]; next: string | null; loadingMore: boolean; moreError: string | null }
  | { failed: string }
  | null;

type ChildrenPage = { atoms: AtomSeen[]; next: string | null; error?: string };

/** H14: code-point order matching the store's own ordering of children. */
const byAtomOrder = (a: AtomSeen, b: AtomSeen): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The atoms below `parent`, a page at a time (H14, H15): never another parent's, while its own are asked. Null: none asked (the first level). */
function useChildren(
  parent: string | null,
  paneRef: RefObject<HTMLDivElement | null>,
  onEmptyFocus?: () => void,
): { listed: Listed; loadMore: () => Promise<void> } {
  const [state, setState] = useState<{ of: string | null; listed: Listed }>({ of: parent, listed: null });
  const stateRef = useRef(state);
  stateRef.current = state;
  const pagesRef = useRef(1);
  const loadingMoreRef = useRef(false);
  const loadMoreSeqRef = useRef(0);
  const genRef = useRef(0);
  const emptyFocusRef = useRef(onEmptyFocus);
  emptyFocusRef.current = onEmptyFocus;
  const attempt = tries.value;
  useEffect(() => {
    const gen = ++genRef.current;
    pagesRef.current = 1;
    loadingMoreRef.current = false;
    loadMoreSeqRef.current++;
    setState({ of: parent, listed: null });
    if (parent === null) return;
    let gone = false;
    void api<ChildrenPage>(`/api/v1/atoms/${encodeURIComponent(parent)}/children`).then(answer => {
      if (gone || genRef.current !== gen) return;
      setState({
        of: parent,
        listed:
          answer.ok && answer.data !== null
            ? { atoms: answer.data.atoms, next: answer.data.next, loadingMore: false, moreError: null }
            : { failed: said(answer.data?.error) },
      });
    });
    // LV6: quietly refresh in place on live notices up to the pages already loaded (at most 5 pages, never flashing Waiting or wiping on failure).
    const unsub = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !(ev.atoms?.includes(parent) ?? false)) return;
      scheduleRefresh(`children:${parent}`, async () => {
        if (gone || genRef.current !== gen || loadingMoreRef.current) return;
        const seq = loadMoreSeqRef.current;
        const targetPages = Math.max(1, Math.min(MAX_REFRESH_PAGES, pagesRef.current));
        const collected: AtomSeen[] = [];
        const seen = new Set<string>();
        let cursor: string | null = null;
        let nextCursor: string | null = null;
        let pagesRead = 0;
        for (let page = 0; page < targetPages; page++) {
          const url: string =
            cursor === null
              ? `/api/v1/atoms/${encodeURIComponent(parent)}/children`
              : `/api/v1/atoms/${encodeURIComponent(parent)}/children?after=${encodeURIComponent(cursor)}`;
          const answer = await api<ChildrenPage>(url, { passive: true });
          if (gone || genRef.current !== gen || !answer.ok || answer.data === null) return;
          pagesRead++;
          for (const item of answer.data.atoms) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              collected.push(item);
            }
          }
          nextCursor = answer.data.next;
          if (nextCursor === null) break;
          cursor = nextCursor;
        }
        if (gone || genRef.current !== gen || loadingMoreRef.current || loadMoreSeqRef.current !== seq) return;
        pagesRef.current = Math.max(1, pagesRead);
        // UX4: if a live refresh collapses `next` to null while keyboard focus is on this pane's "Load more", recover focus cleanly.
        const container = paneRef.current;
        const focusedMore =
          nextCursor === null &&
          container !== null &&
          document.activeElement instanceof HTMLElement &&
          container.querySelector(".atoms-more")?.contains(document.activeElement) === true;
        setState(prev =>
          prev.of === parent
            ? {
                of: parent,
                listed: {
                  atoms: collected,
                  next: nextCursor,
                  loadingMore: false,
                  moreError: null,
                },
              }
            : prev,
        );
        if (focusedMore && container !== null) {
          setTimeout(() => {
            if (genRef.current !== gen || !container.isConnected) return;
            const target = [...container.querySelectorAll<HTMLElement>("[data-live-id]")].at(-1) ?? null;
            if (target !== null && target.isConnected) target.focus({ preventScroll: true });
            else emptyFocusRef.current?.();
          });
        }
      });
    });
    // MK9: a change the shell made is drawn from its answer, at once.
    const untell = onChange(change => {
      setState(prev => {
        if (prev.of !== parent || prev.listed === null || !("atoms" in prev.listed)) return prev;
        const atoms = changedList(parent, prev.listed.atoms, change);
        return atoms === null ? prev : { of: parent, listed: { ...prev.listed, atoms } };
      });
    });
    return () => {
      gone = true;
      genRef.current++;
      unsub();
      untell();
    };
  }, [parent, attempt]);

  const loadMore = async () => {
    if (parent === null || loadingMoreRef.current) return;
    const cur = stateRef.current;
    if (cur.of !== parent || cur.listed === null || !("atoms" in cur.listed) || cur.listed.next === null) return;
    const cursor = cur.listed.next;
    const gen = genRef.current;
    loadingMoreRef.current = true;
    loadMoreSeqRef.current++;
    setState(prev =>
      prev.of === parent && prev.listed !== null && "atoms" in prev.listed
        ? { of: parent, listed: { ...prev.listed, loadingMore: true, moreError: null } }
        : prev,
    );
    const answer = await api<ChildrenPage>(
      `/api/v1/atoms/${encodeURIComponent(parent)}/children?after=${encodeURIComponent(cursor)}`,
    );
    if (genRef.current !== gen) return;
    loadingMoreRef.current = false;
    if (!answer.ok || answer.data === null) {
      setState(prev =>
        prev.of === parent && prev.listed !== null && "atoms" in prev.listed
          ? { of: parent, listed: { ...prev.listed, loadingMore: false, moreError: said(answer.data?.error) } }
          : prev,
      );
      return;
    }
    // UX4: check focus *after* the request so a slow fetch never steals focus if the user moved elsewhere (e.g. another column or ⌘K).
    const container = paneRef.current;
    const focusStillOnMore =
      container !== null &&
      document.activeElement instanceof HTMLElement &&
      container.querySelector(".atoms-more")?.contains(document.activeElement) === true;
    const incoming = answer.data.atoms;
    const nextCursor = answer.data.next;
    let firstAddedId: string | null = null;
    pagesRef.current = Math.min(MAX_REFRESH_PAGES, pagesRef.current + 1);
    loadMoreSeqRef.current++;
    setState(prev => {
      if (prev.of !== parent || prev.listed === null || !("atoms" in prev.listed)) return prev;
      const seen = new Set(prev.listed.atoms.map(a => a.id));
      const added = incoming.filter(a => !seen.has(a.id));
      firstAddedId = added[0]?.id ?? null;
      return {
        of: parent,
        listed: {
          atoms: [...prev.listed.atoms, ...added].sort(byAtomOrder),
          next: nextCursor,
          loadingMore: false,
          moreError: null,
        },
      };
    });
    // UX4: when the last page finishes and "Load more" unmounts, keep keyboard focus inside the list (or fallback) rather than body.
    if (focusStillOnMore && nextCursor === null && container !== null) {
      setTimeout(() => {
        if (genRef.current !== gen || !container.isConnected) return;
        const target =
          (firstAddedId !== null ? container.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(firstAddedId)}"]`) : null) ??
          [...container.querySelectorAll<HTMLElement>("[data-live-id]")].at(-1) ??
          null;
        if (target !== null && target.isConnected) target.focus({ preventScroll: true });
        else emptyFocusRef.current?.();
      });
    }
  };

  const shown = state.of === parent ? state.listed : null;
  if (parent !== null && shown !== null && "atoms" in shown) listedOf.set(parent, shown.atoms);
  return { listed: shown, loadMore };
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
 * Pending ArrowRight into a newly chosen folder's column: once that column renders its rows,
 * if keyboard focus is still on the folder row that triggered it, move focus into its first row.
 */
let pendingArrowInto: { targetId: string; fromId: string } | null = null;
onSignOutClean(() => {
  pendingArrowInto = null;
});

/**
 * UX4, UX20: roving tabindex and arrow-key navigation for Atoms row lists (Columns and Stack).
 * - Exactly one row per list carries `tabindex="0"` (the focused/roving row, else the chosen row,
 *   else the first); all others carry `tabindex="-1"` so Tab steps between columns rather than
 *   through every row.
 * - With a row focused, ArrowDown / ArrowUp / Home / End move focus within the list and scroll only
 *   as needed (`scrollIntoView({ block: "nearest" })`) rather than scrolling the column on its own.
 * - In Columns, ArrowLeft / ArrowRight (flipped in RTL) move between adjacent columns; ArrowLeft
 *   prefers the chosen parent row, ArrowRight prefers the child column's roving row or opens an
 *   unchosen folder (never leaving Atoms for Vault) and moves focus into its first child once loaded.
 * - When focus is on the view's title or on nothing, arrow keys are left to `scrollKeys()` (UX20).
 */
function useRowArrows(
  containerRef: RefObject<HTMLDivElement | null>,
  rowIds: readonly string[],
  chosenId: string | null,
  inColumns: boolean,
  enabled: boolean,
  scopeKey: string,
  canEnter = true,
): (id: string) => number {
  const [rovingId, setRovingId] = useState<string | null>(chosenId);

  useEffect(() => {
    setRovingId(chosenId);
  }, [scopeKey, chosenId]);

  const activeId =
    rovingId !== null && rowIds.includes(rovingId)
      ? rovingId
      : chosenId !== null && rowIds.includes(chosenId)
        ? chosenId
        : (rowIds[0] ?? null);

  const containerEl = enabled ? containerRef.current : null;
  useLayoutEffect(() => {
    const container = enabled ? containerRef.current : null;
    if (container === null) return;
    const onFocusIn = (event: FocusEvent) => {
      const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(".row[data-live-id]") ?? null;
      if (row !== null && container.contains(row) && row.dataset.liveId) {
        if (pendingArrowInto !== null && row.dataset.liveId !== pendingArrowInto.fromId) {
          pendingArrowInto = null;
        }
        setRovingId(row.dataset.liveId);
      } else if (pendingArrowInto !== null) {
        pendingArrowInto = null;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(".row[data-live-id]") ?? null;
      if (row === null || !container.contains(row)) return;

      const focusRowEl = (el: HTMLElement) => {
        if (el.dataset.liveId && container.contains(el)) setRovingId(el.dataset.liveId);
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
      };

      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        const rows = [...container.querySelectorAll<HTMLElement>(".row[data-live-id]")];
        const idx = rows.indexOf(row);
        if (idx === -1) return;
        event.preventDefault();
        pendingArrowInto = null;
        if (event.key === "ArrowDown" && idx < rows.length - 1) focusRowEl(rows[idx + 1]!);
        else if (event.key === "ArrowUp" && idx > 0) focusRowEl(rows[idx - 1]!);
        else if (event.key === "Home" && rows.length > 0) focusRowEl(rows[0]!);
        else if (event.key === "End" && rows.length > 0) focusRowEl(rows[rows.length - 1]!);
        return;
      }

      if (!inColumns) return;
      const rtl = getComputedStyle(container).direction === "rtl";
      const prevKey = rtl ? "ArrowRight" : "ArrowLeft";
      const nextKey = rtl ? "ArrowLeft" : "ArrowRight";

      if (event.key === prevKey) {
        event.preventDefault();
        pendingArrowInto = null;
        const col = container.closest<HTMLElement>(".column");
        const prevCol = col?.previousElementSibling as HTMLElement | null;
        // Prefer the chosen parent row in the preceding column before any grazed roving row.
        const target =
          prevCol?.querySelector<HTMLElement>(".row.focus, .row.on") ??
          prevCol?.querySelector<HTMLElement>('.row[tabindex="0"]') ??
          prevCol?.querySelector<HTMLElement>(".row[data-live-id]") ??
          null;
        if (target !== null) {
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
        return;
      }

      if (event.key === nextKey) {
        event.preventDefault();
        const col = container.closest<HTMLElement>(".column");
        const nextCol = col?.nextElementSibling as HTMLElement | null;
        const isChosen = row.classList.contains("focus") || row.classList.contains("on");
        const id = row.dataset.liveId;
        if (isChosen && nextCol !== null) {
          const target =
            nextCol.querySelector<HTMLElement>('.row[tabindex="0"]') ??
            nextCol.querySelector<HTMLElement>(".row.focus, .row.on") ??
            nextCol.querySelector<HTMLElement>(".row[data-live-id]") ??
            null;
          if (target !== null) {
            pendingArrowInto = null;
            target.focus({ preventScroll: true });
            target.scrollIntoView({ block: "nearest", inline: "nearest" });
          } else if (id && !id.startsWith("system:") && nextCol.querySelector(".waiting") !== null) {
            pendingArrowInto = { targetId: id, fromId: id };
          }
          return;
        }
        if (canEnter && !isChosen && row.querySelector(".chevron") !== null && id && !id.startsWith("system:")) {
          pendingArrowInto = { targetId: id, fromId: id };
          row.click();
        }
      }
    };
    container.addEventListener("focusin", onFocusIn);
    container.addEventListener("keydown", onKeyDown);
    return () => {
      container.removeEventListener("focusin", onFocusIn);
      container.removeEventListener("keydown", onKeyDown);
    };
  }, [inColumns, enabled, containerEl, rowIds.length > 0]);

  return (id: string) => (id === activeId ? 0 : -1);
}

/**
 * UX9: Atoms' first level: My Atoms, then the other roots one may list, then, under "System",
 * the roots of the seed; a group with nothing in it is not drawn; with nothing at all, it says so.
 */
function FirstLevel({ chosen, onChoose }: { chosen?: AtomSeen; onChoose: (atom: AtomSeen) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const at = levels.value;
  const showSystem = showSystemAtoms.value;
  const update = useSystemUpdate(showSystem && at?.vault === true);
  const [updateOpen, setUpdateOpen] = useState(false);
  const hasUpdate = showSystem && update !== null && update.available !== null;
  const hasTooOldNotice = showSystem && update?.notice === "system.too_old" && typeof update.message === "string";
  const hasSystemSection = showSystem && at !== null && (at.system.length > 0 || hasUpdate || hasTooOldNotice);
  const allIds =
    at === null
      ? []
      : [
          ...(at.mine ? [at.mine.id] : []),
          ...at.others.map(a => a.id),
          ...(showSystem ? at.system.map(a => a.id) : []),
          ...(hasUpdate ? ["system:update"] : []),
        ];
  useListFocus(ref, allIds, focusViewTitle);
  const tabIndexFor = useRowArrows(ref, allIds, chosen?.id ?? null, columns.value, allIds.length > 0, "first-level");
  // UX5, UX20: in columns, its column goes back to where it was scrolled once the first level is there.
  useLayoutEffect(() => {
    if (at !== null) putBackPane(ref.current?.closest<HTMLElement>("[data-pane]") ?? null);
  }, [at !== null]);
  if (at === null) return <Waiting />;
  if (at.mine === null && at.others.length === 0 && !hasSystemSection)
    return (
      <EmptyView title="No atoms yet" sign="atoms">
        Atoms you keep, and atoms shared with you, will be here.
      </EmptyView>
    );
  const row = (atom: AtomSeen) => (
    <AtomRow
      key={atom.id}
      atom={atom}
      state={chosen?.id === atom.id ? (way.value.length === 1 ? "focus" : "on") : undefined}
      tabIndex={tabIndexFor(atom.id)}
      onClick={() => onChoose(atom)}
    />
  );
  return (
    <div class="first-level" ref={ref}>
      {at.mine ? <List label={MY_ATOMS}>{[row(at.mine)]}</List> : null}
      {at.others.length > 0 ? <List label="Other atoms">{at.others.map(row)}</List> : null}
      {hasSystemSection ? (
        <Section id="system-heading" title="System">
          <List labelledby="system-heading">
            {at.system.map(row)}
            {hasUpdate && update.available ? (
              <Row
                key="system:update"
                icon={<InfoIcon />}
                title={`avioos ${update.available.version} is out`}
                detail={update.managed === "homebrew" ? "Run brew upgrade avioos, then avioos start" : "Update available"}
                chevron
                liveId="system:update"
                tabIndex={tabIndexFor("system:update")}
                onClick={() => setUpdateOpen(true)}
              />
            ) : null}
          </List>
          {hasTooOldNotice && update?.message ? <Banner tone="info">{update.message}</Banner> : null}
        </Section>
      ) : null}
      {updateOpen && update?.available ? (
        <UpdateSheet
          available={update.available}
          notice={update.notice}
          managed={update.managed}
          onClose={() => setUpdateOpen(false)}
        />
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
      What you and your apps keep in avioos will be here.
    </EmptyView>
  ) : (
    <EmptyView title="This folder is empty" action={action} />
  );
}

/** UX22, FL2: the way as crumbs, from the leading edge: Atoms, then each atom on it; where My Atoms is all, the way starts at it (keeping an Atoms escape back when deep-linked into a hidden system atom). */
function crumbsOf(path: AtomSeen[]): Crumb[] {
  const steps: Crumb[] = path.map((atom, i) => ({ key: atom.id, label: nameOf(atom), current: i === path.length - 1, onClick: () => go({ place: "atoms", id: atom.id }) }));
  const isMinePath = path.length > 0 && me.value?.directory !== null && me.value?.directory !== undefined && path[0]!.id === me.value.directory;
  return mineOnly.value && isMinePath
    ? steps
    : [{ key: "atoms", label: "Atoms", onClick: () => go({ place: "atoms", id: null }) }, ...steps];
}

/** FL2: Atoms view-options sheet for toggling hidden system atoms. */
function AtomsOptionsSheet({ onClose }: { onClose: () => void }) {
  const shown = showSystemAtoms.value;
  return (
    <Sheet title="Atoms options" cancel="Cancel" onClose={onClose}>
      <List label="Atoms options" inset>
        <Row
          title={shown ? "Hide system atoms" : "Show system atoms"}
          action="accent"
          onClick={() => {
            onClose();
            void setShowSystemAtoms(!shown);
          }}
        />
      </List>
    </Sheet>
  );
}

/** A wide screen: the first level, a column for each atom on the way, and the inspector of the last. */
function Columns() {
  const path = way.value;
  const last = path.at(-1);
  const top = mineOnly.value;
  const [optionsOpen, setOptionsOpen] = useState(false);
  useEffect(() => () => {
    pendingArrowInto = null;
  }, []);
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
  const lastProtectedApp = last !== undefined ? protectedAppOf(last, path.at(-2)) : null;
  const showOpenProtected = lastProtectedApp !== null && canOpenProtectedApp(lastProtectedApp);
  return (
    <>
      <TopBar
        lead
        title={<Crumbs items={crumbsOf(path)} />}
        actions={
          <>
            {showOpenProtected ? (
              <Button kind="quiet" onClick={() => openProtectedApp(lastProtectedApp, false)}>
                {protectedOpenLabel(lastProtectedApp)}
              </Button>
            ) : making.may ? (
              <Button kind="quiet" onClick={making.open}>
                New folder
              </Button>
            ) : null}
            <IconButton label="More" onClick={() => setOptionsOpen(true)}>
              <MoreIcon />
            </IconButton>
          </>
        }
      />
      <Notice />
      <MovedBanner />
      <LiveBanner />
      {making.sheet}
      {optionsOpen ? <AtomsOptionsSheet onClose={() => setOptionsOpen(false)} /> : null}
      <div class="atoms-columns">
        {/* UX20: the view's main pane is its last column. */}
        <div class="columns" ref={columnsRef} data-main="last">
          {top ? null : (
            <Pane id="column:top" label="Atoms" class="column">
              <FirstLevel chosen={path[0]} onChoose={atom => choose(0, atom, false)} />
            </Pane>
          )}
          {path.map((atom, i) => {
            const prev = i > 0 ? path[i - 1] : undefined;
            const pApp = protectedAppOf(atom, prev);
            if (pApp !== null) return <ProtectedColumn key={atom.id} parent={atom} app={pApp} depth={i + 1} />;
            // FL4: non-app secret folders render as locked detail in the Inspector with no empty column (UX11).
            if (isProtectedFolder(atom, prev)) return null;
            return <Column key={atom.id} parent={atom} depth={i + 1} make={making.may ? making.open : undefined} />;
          })}
        </div>
        <Pane id="inspector" as="aside" label="Inspector" print class="inspector-pane">
          {last === undefined ? <Empty>Choose an atom to see it here.</Empty> : <Inspector key={last.id} atom={last} />}
        </Pane>
      </div>
    </>
  );
}

/** FL4: locked column for `system/vault`, `system/agents`, or `system/held` backed by `GET /api/v1/protected/:id/children`. */
function ProtectedColumn({ parent, app, depth }: { parent: AtomSeen; app: ProtectedApp; depth: number }) {
  const colRef = useRef<HTMLDivElement>(null);
  const { listed, loadMore } = useProtectedChildren(parent.id, app, colRef, () => focusPreviousColumn(colRef.current, depth));
  useLayoutEffect(() => {
    if (listed !== null) putBackPane(colRef.current);
  }, [listed !== null]);
  const itemIds = listed !== null && "items" in listed ? listed.items.map(i => i.id) : [];
  useListFocus(colRef, itemIds, () => focusPreviousColumn(colRef.current, depth));
  // UX4: ArrowRight stays in Atoms on protected leaf rows (Enter/Space opens the dedicated app); ArrowLeft returns to `system`.
  const tabIndexFor = useRowArrows(colRef, itemIds, null, true, itemIds.length > 0, parent.id, false);
  useEffect(() => {
    if (pendingArrowInto === null || pendingArrowInto.targetId !== parent.id || listed === null) return;
    const pending = pendingArrowInto;
    pendingArrowInto = null;
    if (!("items" in listed) || listed.items.length === 0) return;
    const active = document.activeElement as HTMLElement | null;
    if (active?.dataset.liveId !== pending.fromId) return;
    const first = colRef.current?.querySelector<HTMLElement>(".row[data-live-id]") ?? null;
    if (first !== null) {
      first.focus({ preventScroll: true });
      first.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [parent.id, listed]);
  return (
    <Pane id={`column:${parent.id}`} label={nameOf(parent)} class="column" paneRef={colRef}>
      <ProtectedChildren
        listed={listed}
        label={nameOf(parent)}
        whole={false}
        showHeaderOpen={false}
        tabIndexFor={tabIndexFor}
        onMore={() => void loadMore()}
      />
    </Pane>
  );
}

function Column({ parent, depth, make }: { parent: AtomSeen; depth: number; make?: () => void }) {
  const colRef = useRef<HTMLDivElement>(null);
  const { listed, loadMore } = useChildren(parent.id, colRef, () => focusPreviousColumn(colRef.current, depth));
  // UX5, UX20: the column goes back to where it was scrolled once its list is there.
  useLayoutEffect(() => {
    if (listed !== null) putBackPane(colRef.current);
  }, [listed !== null]);
  const childIds = listed !== null && "atoms" in listed ? listed.atoms.map(a => a.id) : [];
  useListFocus(colRef, childIds, () => focusPreviousColumn(colRef.current, depth));
  const chosen = way.value[depth];
  const hidden = depth === way.value.length && !isFolder(parent) && listed !== null && "atoms" in listed && listed.atoms.length === 0 && listed.next === null;
  const tabIndexFor = useRowArrows(colRef, childIds, chosen?.id ?? null, true, !hidden && childIds.length > 0, parent.id);
  // UX4: if ArrowRight opened this folder's column, move focus into its first row once loaded (only if focus is still on the folder row).
  useEffect(() => {
    if (pendingArrowInto === null || pendingArrowInto.targetId !== parent.id || listed === null) return;
    const pending = pendingArrowInto;
    pendingArrowInto = null;
    if (!("atoms" in listed) || listed.atoms.length === 0) return;
    const active = document.activeElement as HTMLElement | null;
    if (active?.dataset.liveId !== pending.fromId) return;
    const first = colRef.current?.querySelector<HTMLElement>(".row[data-live-id]") ?? null;
    if (first !== null) {
      first.focus({ preventScroll: true });
      first.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [parent.id, listed]);
  const last = depth === way.value.length - 1;
  // UX11: an atom other than a folder, chosen last with nothing below it, is the inspector beside: no column.
  if (hidden) return null;
  // UX15: My Atoms shown alone, and empty, is drawn across the columns.
  const whole = mineOnly.value && depth === 1 && way.value.length === 1 && listed !== null && "atoms" in listed && listed.atoms.length === 0 && listed.next === null;
  return (
    <Pane id={`column:${parent.id}`} label={nameOf(parent)} class={whole ? "column whole" : "column"} paneRef={colRef}>
      <Children
        listed={listed}
        label={nameOf(parent)}
        empty={<EmptyOf atom={parent} whole={whole} make={whole ? make : undefined} />}
        onMore={() => void loadMore()}
        render={atom => (
          <AtomRow
            key={atom.id}
            atom={atom}
            parent={parent}
            state={chosen?.id === atom.id ? (last ? "focus" : "on") : undefined}
            tabIndex={tabIndexFor(atom.id)}
            onClick={() => choose(depth, atom, false)}
          />
        )}
      />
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
  if (isFolder(atom) || isProtectedFolder(atom, way.value.at(-1)) || atom.doc === undefined) return choose(depth, atom, true);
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
  const above = path.at(-2);
  const top = mineOnly.value;
  const pUrn = here !== undefined ? protectedUrnOf(here, above) : null;
  const pApp = here !== undefined ? protectedAppOf(here, above) : null;
  const { listed, loadMore } = useChildren(pUrn === null ? (here?.id ?? null) : null, stackRef, focusViewTitle);
  const protectedState = useProtectedChildren(pApp !== null ? here!.id : null, pApp, stackRef, focusViewTitle);
  const folder = here !== undefined && isFolder(here);
  // UX11, UX13, FL4: non-app protected folders show their locked inspector directly; app-backed
  // protected folders show their locked list (with inspector a step away via ⓘ); ordinary folders
  // show their list; documents show their inspector.
  const showInspector =
    here !== undefined && (pUrn !== null && pApp === null ? true : folder ? inspecting.value : !looking.value);
  const childIds =
    here !== undefined && !showInspector
      ? pApp !== null
        ? protectedState.listed !== null && "items" in protectedState.listed
          ? protectedState.listed.items.map(i => i.id)
          : []
        : listed !== null && "atoms" in listed
          ? listed.atoms.map(a => a.id)
          : []
      : [];
  useListFocus(stackRef, childIds, focusViewTitle);
  const stackTabIndexFor = useRowArrows(stackRef, childIds, marked.value, false, here !== undefined && !showInspector && childIds.length > 0, here?.id ?? "");
  // LV7: if a document's `{ inside: true }` list loses its last child, transition calmly to its inspector.
  useEffect(() => {
    if (here !== undefined && !folder && looking.value && listed !== null && "atoms" in listed && listed.atoms.length === 0 && listed.next === null) {
      leaveEmptyDocumentList(here);
    }
  }, [here?.id, folder, looking.value, listed]);
  const stepped = here !== undefined && (inspecting.value || looking.value);
  const step = history.state as { over?: string } | null;
  const isMinePath = path.length > 0 && me.value?.directory !== null && me.value?.directory !== undefined && path[0]!.id === me.value.directory;
  const isMineHere = here !== undefined && me.value?.directory !== null && me.value?.directory !== undefined && here.id === me.value.directory;
  const back =
    here === undefined || (top && isMinePath && path.length === 1 && !stepped)
      ? undefined
      : stepped
        ? { label: step?.over ?? nameOf(here), onClick: closeStep }
        : { label: above === undefined ? (top ? MY_ATOMS : "Atoms") : nameOf(above), onClick: () => up({ place: "atoms", id: above?.id ?? null }) };
  useScrollKept(pApp !== null ? (protectedState.listed !== null ? { atoms: [], next: null, loadingMore: false, moreError: null } : null) : listed, showInspector);
  // What an app could not do is said of the document it was pressed on, and of no other.
  useEffect(() => {
    if (unopened.value !== null && unopened.value.id !== here?.id) unopened.value = null;
  }, [here?.id]);
  const title = here === undefined ? "Atoms" : nameOf(here);
  // MK3, FL2: a folder's More holds New folder, About it (UX11), and (on My Atoms) Show/Hide system atoms;
  // on Atoms' first level, More holds Show/Hide system atoms. Keeps 2 controls max in phone top bar.
  const making = useNewFolder(folder ? path : []);
  const [rootMore, setRootMore] = useState(false);
  const more = here !== undefined && sheetOpen.value?.sheet === "more" && sheetOpen.value.of === here.id;
  const showMore = (yes: boolean) => (sheetOpen.value = yes && here !== undefined ? { sheet: "more", of: here.id } : null);
  return (
    <>
      <TopBar
        title={title}
        back={back}
        actions={
          here === undefined ? (
            <IconButton label="More" onClick={() => setRootMore(true)}>
              <MoreIcon />
            </IconButton>
          ) : folder && !showInspector ? (
            making.may || isMineHere ? (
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
      {rootMore && here === undefined ? <AtomsOptionsSheet onClose={() => setRootMore(false)} /> : null}
      {more && here !== undefined ? (
        <MoreSheet
          folder={here}
          makeable={making.may}
          systemToggle={
            isMineHere
              ? {
                  shown: showSystemAtoms.value,
                  onToggle: () => {
                    showMore(false);
                    void setShowSystemAtoms(!showSystemAtoms.value);
                  },
                }
              : undefined
          }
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
        ) : pApp !== null ? (
          <ProtectedChildren
            listed={protectedState.listed}
            label={title}
            whole
            showHeaderOpen
            tabIndexFor={stackTabIndexFor}
            onMore={() => void protectedState.loadMore()}
          />
        ) : (
          <Children
            listed={listed}
            label={title}
            empty={<EmptyOf atom={here} whole make={making.may ? making.open : undefined} />}
            onMore={() => void loadMore()}
            render={atom => (
              <AtomRow
                key={atom.id}
                atom={atom}
                parent={here}
                state={pressed.value?.id === atom.id || marked.value === atom.id ? "on" : undefined}
                waiting={pressed.value?.id === atom.id && pressed.value.slow}
                tabIndex={stackTabIndexFor(atom.id)}
                onClick={() => void press(path.length, atom)}
              />
            )}
          />
        )}
      </Pane>
    </>
  );
}

/** FL4, UX15: renders locked items, calm empty state (whole view in Stack, compact top-aligned block in Columns), or denied state. */
function ProtectedChildren({
  listed,
  label,
  whole,
  showHeaderOpen,
  tabIndexFor,
  onMore,
}: {
  listed: ProtectedListed;
  label: string;
  whole: boolean;
  showHeaderOpen: boolean;
  tabIndexFor: (id: string) => number | undefined;
  onMore: () => void;
}) {
  if (listed === null) return <Waiting />;
  if ("denied" in listed) {
    return whole ? (
      <EmptyView sign="vault" title="Protected by avioos" />
    ) : (
      <div class="protected-empty" role="status">
        <VaultIcon plain />
        <span>Protected by avioos</span>
      </div>
    );
  }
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
  const openApp = (empty = false) => openProtectedApp(listed.app, !columns.value, empty);
  if (listed.items.length === 0 && listed.next === null) {
    return whole ? (
      <EmptyView
        sign="vault"
        title={protectedEmptyText(listed.app)}
        action={{ label: protectedOpenLabel(listed.app), onClick: () => openApp(true) }}
      />
    ) : (
      <div class="protected-empty" role="status">
        <VaultIcon plain />
        <span>{protectedEmptyText(listed.app)}</span>
      </div>
    );
  }
  return (
    <>
      {showHeaderOpen ? (
        <div class="protected-head">
          <Button kind="plain" onClick={() => openApp(false)}>
            {protectedOpenLabel(listed.app)}
          </Button>
        </div>
      ) : null}
      {listed.items.length > 0 ? (
        <List label={label}>
          {listed.items.map(item => (
            <Row
              key={item.id}
              liveId={item.id}
              icon={<VaultIcon />}
              title={<bdi dir="auto">{plainShown(item.name)}</bdi>}
              detail={`${protectedItemKind(item)} · ${saidWhen(item.updated_at)}`}
              chevron
              tabIndex={tabIndexFor(item.id)}
              onClick={() => openProtectedItem(listed.app, item, !columns.value)}
            />
          ))}
        </List>
      ) : null}
      {listed.next !== null ? (
        <div class="atoms-more">
          {listed.items.length > 0 ? <p class="atoms-more-note">{listed.items.length} shown</p> : null}
          {listed.moreError ? <Banner tone="failure">{listed.moreError}</Banner> : null}
          <Button kind="plain" busy={listed.loadingMore} onClick={onMore}>
            Load more
          </Button>
        </div>
      ) : null}
    </>
  );
}

function Children({
  listed,
  label,
  empty,
  onMore,
  render,
}: {
  listed: Listed;
  label: string;
  empty: ComponentChildren;
  onMore: () => void;
  render: (atom: AtomSeen) => ComponentChildren;
}) {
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
  if (listed.atoms.length === 0 && listed.next === null) return <>{empty}</>;
  return (
    <>
      {listed.atoms.length > 0 ? <List label={label}>{listed.atoms.map(render)}</List> : null}
      {listed.next !== null ? (
        <div class="atoms-more">
          {listed.atoms.length > 0 ? <p class="atoms-more-note">{listed.atoms.length} shown</p> : null}
          {listed.moreError ? <Banner tone="failure">{listed.moreError}</Banner> : null}
          <Button kind="plain" busy={listed.loadingMore} onClick={onMore}>
            Load more
          </Button>
        </div>
      ) : null}
    </>
  );
}
