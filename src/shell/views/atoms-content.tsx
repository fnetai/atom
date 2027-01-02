// UX1, UX13, SH8, SH17: shared reading and editing surface for Explorer and Open.
// Mounts the single `.app-frame-box` through `frame-host.ts` (never creating iframes here),
// shows the shell's own bar (tree toggle or Back, Previous/Next, title, Changed/By, draft notice,
// Edit/Done), and renders the Information panel for folders or types with no app.

import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  changedWhileReading,
  contentState,
  currentFolderAtoms,
  deletedWhileEditing,
  draftIds,
  ensureFolderLoaded,
  foldersVersion,
  leaveOpenSurface,
  openContentMode,
  retryFailedContent,
  scheduleExplorerContent,
  selectAtom,
  siblingNavOf,
  staleRefreshingIds,
} from "../atoms-store";
import { plainShown } from "../changing";
import { VIEW_GONE } from "../common-words";
import { clearAppsTypeCache, detachBox, mountOpened, openIn, requestFocusEditFrame } from "../opening-load";
import { isFolder } from "../kinds";
import { canApplyLateFocus } from "../late-focus";
import { focusViewTitle } from "../live";
import { changedByOf } from "../changed-by";
import { nameOf } from "../names";
import { chosenAtom, frameLeft, opened, way, type AtomSeen } from "../state";
import { Banner, Button, Chevron, Pane, Waiting } from "../ui/components";
import { ChevronDownIcon, ChevronUpIcon } from "../ui/icons";
import { Empty } from "../ui/empty-view";
import { DraftBar } from "../ui/draft-bar";
import { SupersededStrip } from "../superseded";
import { Split } from "../ui/split";
import { asWords } from "../wording";
import { saidWhen } from "../when";
import { ActionsWaitingOverlay, AtomsBanners, AtomsBar, AtomsInfoPanel, isInfoPanelOpen, useNewFolder, type AtomsBarEditAction } from "./atoms-chrome";
import { Inspector } from "./inspector";

export interface ContentBarMeta {
  when: string;
  by: string;
  byAgent?: boolean;
  byHiddenAgent?: boolean;
  byTitle?: string;
  label: string;
}

export interface ContentBarController {
  open: typeof opened.value;
  left: boolean;
  isBuiltin: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  failure: string;
  setFailure: (msg: string) => void;
  meta: ContentBarMeta | null;
  editAction: AtomsBarEditAction | null;
  startEdit: () => Promise<void>;
  finishEdit: () => Promise<void>;
  openAgain: () => Promise<void>;
}

/** Shared open-mode bar state so Explorer and Open render changed/by and Edit/Done inside the single top bar. */
export function useContentBar(atom: AtomSeen | null): ContentBarController {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const open = opened.value !== null && opened.value.embedded === true && atom !== null && opened.value.atom.id === atom.id ? opened.value : null;
  const left = open !== null && frameLeft.value === open.frame;
  const isBuiltin = open?.builtin === true;

  useEffect(() => {
    setFailure("");
    setBusy(false);
  }, [atom?.id, open?.frame]);

  const startEdit = async () => {
    if (atom === null || open === null) return;
    setBusy(true);
    setFailure("");
    requestFocusEditFrame(atom.id);
    const err = await openContentMode(atom, "edit", open.app);
    setBusy(false);
    if (err) setFailure(err);
  };

  const finishEdit = async () => {
    if (atom === null || open === null) return;
    setBusy(true);
    setFailure("");
    const err = await openContentMode(atom, "read", open.app);
    setBusy(false);
    if (err) {
      setFailure(err);
      return;
    }
    let tries = 0;
    const focusEdit = () => {
      const btn = document.querySelector<HTMLButtonElement>('.atoms-bar-actions .explorer-action-btn[data-edit-action="edit"]:not(:disabled)');
      if (btn !== null) {
        btn.focus({ preventScroll: true });
        return;
      }
      if (++tries < 12) requestAnimationFrame(focusEdit);
    };
    requestAnimationFrame(focusEdit);
  };

  const openAgain = async () => {
    if (atom === null || open === null) return;
    setBusy(true);
    setFailure("");
    if (open.mode === "edit") requestFocusEditFrame(atom.id);
    const err = await openContentMode(atom, open.mode ?? "read", open.app);
    setBusy(false);
    if (err) setFailure(err);
  };

  const whenText = atom?.updated_at ? saidWhen(atom.updated_at) : "";
  const whenSpoken =
    whenText === ""
      ? ""
      : /^\d{1,2}:\d{2}/.test(whenText)
        ? `today at ${whenText}`
        : whenText === "Yesterday"
          ? "yesterday"
          : whenText;
  const rawBy = atom !== null ? changedByOf(atom.updated_by, atom.updated_via) : null;
  const byText = rawBy !== null && !rawBy.isYou ? plainShown(rawBy.short) : "";
  const byAgent = rawBy?.isAgent === true;
  const byHiddenAgent = rawBy?.hiddenAgent === true;
  const byTitle = rawBy?.byTitle;
  const bySpoken =
    rawBy === null || rawBy.isYou || byText === ""
      ? ""
      : rawBy.pending
        ? byText
        : rawBy.infoAnAgent
          ? `${plainShown(rawBy.infoName)}, an agent`
          : rawBy.infoOwnersAgent
            ? `${plainShown(rawBy.infoName)}'s agent`
            : byText;
  const metaLabel =
    atom !== null && !isFolder(atom)
      ? whenSpoken && bySpoken
        ? `Changed ${whenSpoken}, by ${bySpoken}`
        : whenSpoken
          ? `Changed ${whenSpoken}`
          : bySpoken
            ? `Changed by ${bySpoken}`
            : ""
      : "";
  const meta: ContentBarMeta | null =
    atom !== null && !isFolder(atom) && (whenText !== "" || byText !== "")
      ? { when: whenText, by: byText, ...(byAgent ? { byAgent: true } : {}), ...(byHiddenAgent ? { byHiddenAgent: true } : {}), ...(byTitle ? { byTitle } : {}), label: metaLabel }
      : null;
  const hasDraft = open !== null && open.mode === "read" && open.draft !== null && open.draft !== undefined && !left;
  const showEdit = open !== null && open.mode === "read" && open.can_edit === true && !left;
  const showDone = open !== null && open.mode === "edit" && open.app.grants.includes("atom.get") && !left;
  const state = contentState.value;
  const stateOf = "atomId" in state ? state.atomId : "atom" in state ? state.atom.id : null;
  const awaited = open === null && atom !== null && !isFolder(atom) && (stateOf !== atom.id || state.kind === "waiting");
  const editAction: AtomsBarEditAction | null = showEdit
    ? { mode: "edit", label: hasDraft ? "Continue draft" : "Edit", disabled: busy, onClick: () => void startEdit() }
    : showDone
      ? { mode: "done", disabled: busy, onClick: () => void finishEdit() }
      : awaited
        ? { mode: "held", label: draftIds.value.has(atom.id) ? "Continue draft" : "Edit", onClick: () => {} }
        : null;

  return { open, left, isBuiltin, busy, setBusy, failure, setFailure, meta, editAction, startEdit, finishEdit, openAgain };
}

export interface AtomsContentProps {
  atom: AtomSeen | null;
  atomPath: readonly AtomSeen[];
  prev: AtomSeen | null;
  next: AtomSeen | null;
  onStep?: (target: AtomSeen) => void;
  /** True when opened from Columns/List/Tiles/direct link (tree hidden, Back leads to folder). */
  openSurface: boolean;
  /** Shared bar controller owned by the parent view so Edit/Done and meta sit in the single top bar. */
  bar?: ContentBarController;
  /** Optional body rendered when a folder is chosen (e.g. List-style rows inside Explorer). */
  folderContent?: ComponentChildren;
}

export function AtomsContent({
  atom,
  atomPath,
  prev,
  next,
  onStep,
  openSurface,
  bar: barProp,
  folderContent,
}: AtomsContentProps) {
  const ownBar = useContentBar(barProp ? null : atom);
  const bar = barProp ?? ownBar;
  const { open, left, isBuiltin, busy, setBusy, failure, setFailure, startEdit, openAgain } = bar;
  const boxRef = useRef<HTMLDivElement>(null);
  const mountedBoxRef = useRef<HTMLDivElement | null>(null);

  const state = contentState.value;

  // PA7, UX4: when an unconsented Open with notice mounts and focus fell to body (e.g. from a row menu),
  // move focus to its button so the second press is keyboard-ready without stealing focus from Explorer arrows.
  const isUnconsented = atom !== null && state.kind === "unconsented" && state.atom.id === atom.id;
  useEffect(() => {
    if (!isUnconsented) return;
    setTimeout(() => {
      if (
        !canApplyLateFocus({
          fromStart: false,
          allowed: active =>
            active.closest(".explorer-back") !== null ||
            (openSurface && active.classList.contains("top-bar-title")),
        })
      ) {
        return;
      }
      document.querySelector<HTMLElement>(".explorer-unconsented button")?.focus({ preventScroll: true });
    });
  }, [isUnconsented, openSurface, atom?.id]);

  useLayoutEffect(() => {
    if (open === null || left || boxRef.current === null) {
      if (mountedBoxRef.current !== null) {
        detachBox(mountedBoxRef.current);
        mountedBoxRef.current = null;
      }
      return;
    }
    mountedBoxRef.current = boxRef.current;
    mountOpened(open, boxRef.current);
  }, [open?.frame, open?.mode, left, open !== null]);

  useEffect(() => {
    return () => {
      if (mountedBoxRef.current !== null) {
        detachBox(mountedBoxRef.current);
        mountedBoxRef.current = null;
      }
    };
  }, []);

  const stepTo = (target: AtomSeen | null) => {
    if (target === null) return;
    if (onStep !== undefined) onStep(target);
    else selectAtom(target, { immediate: true });
  };

  // Previous / Next remain available as Alt+ArrowUp / Alt+ArrowDown shortcuts on desktop/tablet.
  // Keep latest nav targets in a ref so a key arriving right after render never sees a stale closure.
  const navRef = useRef({ prev, next, stepTo });
  navRef.current = { prev, next, stepTo };
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || !ev.altKey || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
      if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
      if (document.querySelector("dialog[open]") !== null) return;
      const el = ev.target as HTMLElement | null;
      if (el !== null && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      const { prev: curPrev, next: curNext, stepTo: curStep } = navRef.current;
      const target = ev.key === "ArrowUp" ? curPrev : curNext;
      if (target === null) return;
      ev.preventDefault();
      curStep(target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const openUnconsented = async () => {
    if (state.kind !== "unconsented") return;
    setBusy(true);
    setFailure("");
    // Delegate to `openIn` which opens the standard Consent sheet; once accepted, reload embedded.
    const res = await openIn(state.app, state.atom, undefined, "read");
    setBusy(false);
    if (res.kind === "failed") {
      if (res.message !== VIEW_GONE) setFailure(res.message);
      clearAppsTypeCache();
      scheduleExplorerContent(state.atom, true);
    }
  };

  if (atom === null) {
    return (
      <div class="explorer-content">
        <Empty>Choose an atom to see it here.</Empty>
      </div>
    );
  }

  const folder = isFolder(atom);
  const showDraftNotice =
    open !== null && open.mode === "read" && open.draft !== null && open.draft !== undefined && open.can_edit !== true && !left;
  const showChangedNotice = open !== null && open.mode === "read" && changedWhileReading.value === atom.id && !left;

  return (
    <div class="explorer-content" data-print="" data-prev={prev ? "" : undefined} data-next={next ? "" : undefined}>
      {showDraftNotice ? (
        <DraftBar message="You have a draft that is not saved" />
      ) : null}
      {showChangedNotice ? (
        <DraftBar
          message="This file has changed"
          action={{ label: "Show", disabled: busy, onClick: () => void openContentMode(atom, "read") }}
        />
      ) : null}
      <SupersededStrip atomId={atom.id} active={open !== null && open.mode === "read" && !left && atom.type === "atom.file.markdown"} />
      {open !== null && !isBuiltin ? (
        <p class="band-note">
          {`${open.app.scope} ${open.app.version} · in “`}
          <bdi dir="auto">{plainShown(open.atom.name)}</bdi>
          {"” · avioos never asks you to sign in inside an app"}
        </p>
      ) : null}
      {deletedWhileEditing.value === atom.id ? (
        <Banner tone="failure">This file was deleted. Copy your text before leaving.</Banner>
      ) : null}
      {failure && failure !== VIEW_GONE && state.kind !== "failed" ? <Banner tone="failure">{failure}</Banner> : null}
      <div class="explorer-body">
        {state.kind === "waiting" ? <Waiting immediate /> : null}
        {open !== null ? (
          left ? (
            <div class="app-frame-left" role="status" hidden={state.kind === "waiting"}>
              <p class="app-frame-left-text">The app left its page.</p>
              <Button kind="plain" busy={busy} onClick={() => void openAgain()}>
                Open again
              </Button>
            </div>
          ) : (
            <div ref={boxRef} class="app-frame-box" hidden={state.kind === "waiting"} />
          )
        ) : state.kind === "waiting" ? null : state.kind === "unconsented" && state.atom.id === atom.id ? (
          <div class="explorer-unconsented" role="status">
            <p class="explorer-unconsented-text">{`${asWords(state.app.name)} opens “${plainShown(nameOf(state.atom))}”.`}</p>
            <Button kind="plain" busy={busy} onClick={() => void openUnconsented()}>
              {`Open with ${asWords(state.app.name)}`}
            </Button>
          </div>
        ) : state.kind === "failed" && state.atom.id === atom.id ? (
          way.value.at(-1)?.id !== undefined && staleRefreshingIds.value.has(way.value.at(-1)!.id) ? (
            <Waiting />
          ) : (
            <Pane id={`explorer:failed:${atom.id}`} label={nameOf(atom)} main print class="explorer-info-wrap">
              {state.message === VIEW_GONE ? (
                <Banner tone="info">{state.message}</Banner>
              ) : (
                <Banner tone="failure" action={{ label: "Try again", onClick: () => { setFailure(""); focusViewTitle(); retryFailedContent(atom); } }}>
                  {state.message}
                </Banner>
              )}
              <Inspector key={atom.id} atom={atom} path={atomPath} hideOpen hideTitle hideAppsFailure />
            </Pane>
          )
        ) : state.kind === "no-app" && state.atom.id === atom.id ? (
          <Pane id={`explorer:info:${atom.id}`} label={nameOf(atom)} main print class="explorer-info-wrap">
            <Inspector key={atom.id} atom={atom} path={atomPath} note="No app opens this type." hideOpen hideTitle />
          </Pane>
        ) : folder ? (
          folderContent ?? (
            <Pane id={`explorer:folder:${atom.id}`} label={nameOf(atom)} main print class="explorer-info-wrap">
              <Inspector key={atom.id} atom={atom} path={atomPath} hideTitle />
            </Pane>
          )
        ) : null}
      </div>
    </div>
  );
}

/** Desktop/Tablet Open surface: identical to Explorer's right pane with the tree put away. */
export function AtomsOpenSurface() {
  const path = way.value;
  const folder = path.at(-1) ?? null;
  const target = chosenAtom.value;
  void foldersVersion.value;

  useEffect(() => {
    if (folder !== null) void ensureFolderLoaded(folder.id);
  }, [folder?.id]);

  useEffect(() => {
    if (target !== null) scheduleExplorerContent(target, true);
  }, [target?.id]);

  const { atoms } = currentFolderAtoms();
  const fileSiblings = atoms.filter(a => !isFolder(a));
  const { prev, next } = siblingNavOf(fileSiblings.length > 0 ? fileSiblings : atoms);
  const making = useNewFolder(path);
  const targetPath = target !== null ? (path.at(-1)?.id === target.id ? path : [...path, target]) : path;
  const bar = useContentBar(target);
  const parentName = plainShown(folder !== null ? nameOf(folder) : "Atoms");

  const contentEl = (
    <AtomsContent
      atom={target}
      atomPath={targetPath}
      prev={prev}
      next={next}
      openSurface
      bar={bar}
    />
  );

  const backControl = (
    <>
      <button
        type="button"
        class="atoms-tool-btn explorer-back"
        onClick={leaveOpenSurface}
        aria-label={`Back to ${parentName}`}
        title={`Back to ${parentName}`}
      >
        <Chevron left />
      </button>
      <button
        type="button"
        class="atoms-tool-btn"
        aria-label="Previous"
        title="Previous"
        disabled={prev === null}
        onClick={() => prev && selectAtom(prev, { immediate: true })}
      >
        <ChevronUpIcon />
      </button>
      <button
        type="button"
        class="atoms-tool-btn"
        aria-label="Next"
        title="Next"
        disabled={next === null}
        onClick={() => next && selectAtom(next, { immediate: true })}
      >
        <ChevronDownIcon />
      </button>
    </>
  );

  return (
    <>
      <AtomsBar
        path={path}
        crumbsPath={targetPath}
        omitMoreWhenTight
        leadControls={backControl}
        meta={bar.meta}
        editAction={bar.editAction}
        canMake={making.may}
        newPending={making.pending}
        onMake={making.open}
      />
      <AtomsBanners waiting={false} />
      {making.sheet}
      <div class="atoms-explorer open-surface">
        <Split
          name="info"
          side="end"
          own="var(--info-width)"
          min="var(--info-min)"
          restMin="var(--content-min)"
          label="Width of Info"
          controlsId="atoms-info-pane"
          print
          pane={isInfoPanelOpen() ? <AtomsInfoPanel hideOpen /> : null}
        >
          {contentEl}
          <ActionsWaitingOverlay inline />
        </Split>
      </div>
    </>
  );
}
