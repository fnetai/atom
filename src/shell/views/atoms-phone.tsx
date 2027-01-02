// UX1, UX3, UX10, UX13, SH8, SH17: Phone Atoms experience — always List (never writing
// `atoms_view`), plus PhoneRead with Previous / Edit / Next at the bottom and Info via ⓘ.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { again, closeStep, go, up } from "../address";
import {
  TOO_MANY_SORT_SENTENCE,
  changedWhileReading,
  contentState,
  currentFolderAtoms,
  deletedWhileEditing,
  draftIds,
  ensureFolderLoaded,
  enterFolder,
  foldersVersion,
  leaveOpenSurface,
  loadMoreFolder,
  openAtom,
  openContentMode,
  orderChangeSeq,
  retryFailedContent,
  scheduleExplorerContent,
  selectAtom,
  showTooManySortNotice,
  siblingNavOf,
} from "../atoms-store";
import { plainShown } from "../changing";
import { VIEW_GONE } from "../common-words";
import { clearAppsTypeCache, detachBox, mountOpened, openIn, requestFocusEditFrame } from "../opening-load";
import { levels, mineOnly } from "../first-level";
import { focusedAtomOn, focusShown } from "../focus";
import { runFocusAction } from "../focus-load";
import { canFocusFolder, iconKindOf, isFolder, isProtectedFolder, protectedAppOf } from "../kinds";
import { focusViewTitle } from "../live";
import { changedByOf } from "../changed-by";
import { MY_ATOMS, nameOf } from "../names";
import { putBackPane } from "../panes-back";
import { showSystemAtoms } from "../prefs";
import { useProtectedChildren } from "../protected";
import { atomsOpen, chosenAtom, chosenId, frameLeft, inspecting, me, notice, openFind, opened, way, type AtomSeen } from "../state";
import { AgentIcon } from "../ui/agent-icon";
import { Banner, Button, Chevron, IconButton, InfoIcon, Pane, Section, TopBar, Waiting } from "../ui/components";
import { Empty } from "../ui/empty-view";
import { DraftBar } from "../ui/draft-bar";
import { SupersededStrip } from "../superseded";
import {
  clearSelection,
  consumeLongPress,
  endLongPress,
  isMultiSelected,
  moveLongPress,
  openAtomMenu,
  openBinPlace,
  phoneSelectMode,
  selectedIds,
  startLongPress,
  toggleMultiSelect,
} from "../atoms-actions";
import { MoreButton } from "../ui/action-menu";
import { AtomKindIcon, BinIcon, DotsIcon, PlusIcon } from "../ui/icons";
import { VirtualList } from "../ui/virtual-list";
import { saidWhen } from "../when";
import { asWords } from "../wording";
import { said } from "../words";
import { AtomsBanners, AtomsOptionsSheet, EmptyMore, EmptyOf, MoreFooter, ProtectedChildren, activeFolderPath, useNewFolder } from "./atoms-chrome";
import { useSelectionTargets } from "./atoms-selection-bar";
import { Inspector } from "./inspector";

function LazyPhoneNewMenu(props: { onNewFile: () => void; onNewFolder: () => void; onClose: () => void }) {
  const [Comp, setComp] = useState<typeof import("./atoms-menu").NewItemMenu | null>(null);
  useEffect(() => {
    let gone = false;
    void import("./atoms-menu").then(m => {
      if (!gone) setComp(() => m.NewItemMenu);
    });
    return () => {
      gone = true;
    };
  }, []);
  return Comp !== null ? <Comp anchorEl={null} {...props} /> : null;
}

function PhoneRead({ atom, atomPath, siblings }: { atom: AtomSeen; atomPath: readonly AtomSeen[]; siblings: readonly AtomSeen[] }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const mountedBoxRef = useRef<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  const state = contentState.value;
  const open = opened.value !== null && opened.value.embedded === true && opened.value.atom.id === atom.id ? opened.value : null;
  const left = open !== null && frameLeft.value === open.frame;
  const isBuiltin = open?.builtin === true;
  const { prev, next } = siblingNavOf(siblings);

  useEffect(() => {
    setFailure("");
    setBusy(false);
    scheduleExplorerContent(atom, true);
  }, [atom.id]);

  useEffect(() => {
    setFailure("");
    setBusy(false);
  }, [open?.frame]);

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

  const startEdit = async () => {
    if (open === null) return;
    setBusy(true);
    setFailure("");
    requestFocusEditFrame(atom.id);
    const err = await openContentMode(atom, "edit", open.app);
    setBusy(false);
    if (err) setFailure(err);
  };

  const finishEdit = async () => {
    if (open === null) return;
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
      const btn = document.querySelector<HTMLButtonElement>(".phone-read-bar .button.primary:not(:disabled)");
      if (btn !== null) {
        btn.focus({ preventScroll: true });
        return;
      }
      if (++tries < 12) requestAnimationFrame(focusEdit);
    };
    requestAnimationFrame(focusEdit);
  };

  const openAgain = async () => {
    if (open === null) return;
    setBusy(true);
    setFailure("");
    if (open.mode === "edit") requestFocusEditFrame(atom.id);
    const err = await openContentMode(atom, open.mode ?? "read", open.app);
    setBusy(false);
    if (err) setFailure(err);
  };

  const openUnconsented = async () => {
    if (state.kind !== "unconsented") return;
    setBusy(true);
    setFailure("");
    const res = await openIn(state.app, state.atom, undefined, "read");
    setBusy(false);
    if (res.kind === "failed") {
      if (res.message !== VIEW_GONE) setFailure(res.message);
      clearAppsTypeCache();
      scheduleExplorerContent(state.atom, true);
    }
  };

  const stepTo = (target: AtomSeen | null) => {
    if (target === null) return;
    selectAtom(target, { immediate: true });
  };

  const parentName = plainShown(way.value.at(-1) ? nameOf(way.value.at(-1)!) : "Atoms");
  const editing = open?.mode === "edit" && !left;
  const showEdit = open !== null && open.mode === "read" && open.can_edit === true && !left;
  const showDone = editing && open.app.grants.includes("atom.get");
  const showDraftBanner = open !== null && open.mode === "read" && open.draft !== null && open.draft !== undefined && !left;
  const showChangedNotice = open !== null && open.mode === "read" && changedWhileReading.value === atom.id && !left;

  return (
    <div class="phone-read">
      <TopBar
        heading={!focusShown.value}
        title={<bdi dir="auto">{plainShown(nameOf(atom))}</bdi>}
        back={{ label: parentName, onClick: leaveOpenSurface }}
        actions={
          showDone ? (
            <Button kind="plain" busy={busy} onClick={() => void finishEdit()}>
              Done
            </Button>
          ) : (
            <IconButton
              label={`Info ${nameOf(atom)}`}
              onClick={() => go({ place: "atoms", id: way.value.at(-1)?.id ?? atom.id }, { about: true, chosen: atom.id, open: false, over: nameOf(atom) })}
            >
              <InfoIcon />
            </IconButton>
          )
        }
      />
      {showDraftBanner && open?.can_edit !== true ? (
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
      <AtomsBanners />
      {deletedWhileEditing.value === atom.id ? (
        <Banner tone="failure">This file was deleted. Copy your text before leaving.</Banner>
      ) : null}
      {failure && failure !== VIEW_GONE && state.kind !== "failed" ? <Banner tone="failure">{failure}</Banner> : null}
      <div class="phone-read-body">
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
          <Pane id={`phone:failed:${atom.id}`} label={nameOf(atom)} main print class="atoms-stack">
            {state.message === VIEW_GONE ? (
              <Banner tone="info">{state.message}</Banner>
            ) : (
              <Banner tone="failure" action={{ label: "Try again", onClick: () => { setFailure(""); focusViewTitle(); retryFailedContent(atom); } }}>
                {state.message}
              </Banner>
            )}
            <Inspector key={atom.id} atom={atom} path={atomPath} stacked hideOpen hideAppsFailure />
          </Pane>
        ) : state.kind === "no-app" && state.atom.id === atom.id ? (
          <Pane id={`phone:info:${atom.id}`} label={nameOf(atom)} main print class="atoms-stack">
            <Inspector key={atom.id} atom={atom} path={atomPath} stacked note="No app opens this type." hideOpen />
          </Pane>
        ) : null}
      </div>
      {!editing ? (
        <nav class="phone-read-bar" aria-label="Adjacent items">
          <button
            type="button"
            class="phone-nav-btn prev"
            disabled={prev === null}
            aria-label={prev !== null ? `Previous, ${nameOf(prev)}` : "Previous"}
            onClick={() => stepTo(prev)}
          >
            <Chevron left />
          </button>
          {showEdit ? (
            <Button kind="primary" disabled={busy} onClick={() => void startEdit()}>
              {showDraftBanner ? "Continue draft" : "Edit"}
            </Button>
          ) : (
            <span class="phone-edit-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            class="phone-nav-btn next"
            disabled={next === null}
            aria-label={next !== null ? `Next, ${nameOf(next)}` : "Next"}
            onClick={() => stepTo(next)}
          >
            <Chevron />
          </button>
        </nav>
      ) : null}
    </div>
  );
}

export function AtomsPhone() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [newMenuOpen, setNewMenuOpen] = useState(false);

  const path = way.value;
  const folder = path.at(-1) ?? null;
  const above = path.at(-2);
  const top = mineOnly.value;
  const inFocus = focusShown.value;
  const focused = inFocus ? focusedAtomOn(path) : null;
  const atFocusRoot = focused !== null && folder?.id === focused.id;
  const pApp = folder !== null ? protectedAppOf(folder, above) : null;
  const protectedState = useProtectedChildren(pApp !== null ? folder!.id : null, pApp, scrollRef);

  const drafts = draftIds.value;
  void foldersVersion.value;

  useEffect(() => {
    if (folder !== null && pApp === null && !isProtectedFolder(folder, above)) {
      void ensureFolderLoaded(folder.id);
    }
  }, [folder?.id, pApp]);

  const { atoms, entry } = currentFolderAtoms();
  const folderPath = activeFolderPath(path);
  const making = useNewFolder(folderPath);
  const inspectingTarget = inspecting.value ? (chosenAtom.value ?? folder) : null;
  const readingTarget = atomsOpen.value && chosenId.value !== null;
  const protectedLocked = folder !== null && isProtectedFolder(folder, above) && pApp === null;
  const showingSubView = inspectingTarget !== null || readingTarget || protectedLocked;
  const showingList = !showingSubView && atoms.length > 0;

  useLayoutEffect(() => {
    if (showingList) putBackPane(scrollRef.current);
  }, [showingList, folder?.id]);

  const isWaiting =
    (folder === null && levels.value === null) ||
    (folder !== null && pApp === null && (entry === null || entry.loading || entry.loadingSort));
  const orderSeq = orderChangeSeq.value;
  const resetOrderRef = useRef(orderSeq);

  // LV6: a new order always starts at its top (also once a sorted load settles).
  useEffect(() => {
    if (showingSubView || orderSeq === resetOrderRef.current || isWaiting) return;
    resetOrderRef.current = orderSeq;
    window.scrollTo({ top: 0, left: window.scrollX, behavior: "instant" });
  }, [showingSubView, orderSeq, isWaiting]);

  const selectMode = phoneSelectMode.value;
  const selSet = selectedIds.value;
  const selectedTargets =
    !showingSubView && (selectMode || selSet.size >= 2)
      ? atoms.filter(a => selSet.has(a.id)).map(a => ({ atom: a, path: [...path, a] }))
      : null;
  useSelectionTargets(selectedTargets);

  // Info on Phone when requested via ⓘ or More -> Info.
  if (inspectingTarget !== null) {
    const target = inspectingTarget;
    const targetPath = path.some(a => a.id === target.id) ? path.slice(0, path.findIndex(a => a.id === target.id) + 1) : [...path, target];
    const step = history.state as { over?: string } | null;
    return (
      <>
        <TopBar heading={!inFocus} title={<bdi dir="auto">{plainShown(nameOf(target))}</bdi>} back={{ label: plainShown(step?.over ?? (folder ? nameOf(folder) : "Atoms")), onClick: closeStep }} />
        <AtomsBanners />
        <Pane id={`phone:about:${target.id}`} label={nameOf(target)} main print class="atoms-stack">
          <Inspector key={target.id} atom={target} path={targetPath} stacked />
        </Pane>
      </>
    );
  }

  // PhoneRead when an atom is opened (or hydrating chosenAtom after forward/reload).
  if (readingTarget) {
    const target = chosenAtom.value ?? atoms.find(a => a.id === chosenId.value) ?? null;
    if (target === null) return <Waiting />;
    if (!isFolder(target)) {
      const targetPath = [...path, target];
      const fileSiblings = atoms.filter(a => !isFolder(a));
      return <PhoneRead atom={target} atomPath={targetPath} siblings={fileSiblings.length > 0 ? fileSiblings : atoms} />;
    }
  }

  // Protected non-app folder (e.g. system/sign-in) on Phone: show locked Inspector directly (never "This folder is empty").
  if (protectedLocked && folder !== null) {
    return (
      <>
        <TopBar
          heading={!inFocus}
          title={<bdi dir="auto">{plainShown(nameOf(folder))}</bdi>}
          back={
            above !== undefined
              ? { label: plainShown(nameOf(above)), onClick: () => up({ place: "atoms", id: above.id }) }
              : { label: top ? MY_ATOMS : "Atoms", onClick: () => up({ place: "atoms", id: null }) }
          }
          search={openFind}
        />
        <AtomsBanners />
        <Pane id={`phone:protected:${folder.id}`} label={nameOf(folder)} main print class="atoms-stack">
          <Inspector key={folder.id} atom={folder} path={path} stacked />
        </Pane>
      </>
    );
  }

  const isMinePath = path.length > 0 && me.value?.directory !== null && me.value?.directory !== undefined && path[0]!.id === me.value.directory;
  const back =
    folder === null || atFocusRoot || (top && isMinePath && path.length === 1)
      ? undefined
      : {
          label: above === undefined ? (top ? MY_ATOMS : "Atoms") : plainShown(nameOf(above)),
          onClick: () => up({ place: "atoms", id: above?.id ?? null }),
        };

  const title = folder === null ? "Atoms" : nameOf(folder);
  const failed = entry?.failed ?? null;
  const underUserDirs = folder?.urn === "userdirs";

  return (
    <>
      <TopBar
        title={atFocusRoot ? "" : <bdi dir="auto">{plainShown(title)}</bdi>}
        heading={!atFocusRoot && !inFocus}
        lead={!atFocusRoot && !inFocus && back === undefined}
        place={!atFocusRoot && !inFocus && back === undefined}
        back={back}
        search={openFind}
        actions={
          selectMode ? (
            <Button kind="plain" onClick={clearSelection}>
              Done
            </Button>
          ) : (
            <>
              {making.may ? (
                <IconButton label="New" onClick={() => setNewMenuOpen(true)}>
                  <PlusIcon />
                </IconButton>
              ) : making.pending ? (
                <span class="icon-button atoms-new-placeholder" aria-hidden="true">
                  <PlusIcon />
                </span>
              ) : null}
              <IconButton label="More" onClick={() => setOptionsOpen(true)}>
                <DotsIcon />
              </IconButton>
            </>
          )
        }
      />
      <AtomsBanners />
      {showTooManySortNotice(entry) ? <Banner tone="info">{TOO_MANY_SORT_SENTENCE}</Banner> : null}
      {making.sheet}
      {newMenuOpen ? (
        <LazyPhoneNewMenu
          onNewFile={making.openFile}
          onNewFolder={making.open}
          onClose={() => setNewMenuOpen(false)}
        />
      ) : null}
      {optionsOpen ? (
        <AtomsOptionsSheet
          onClose={() => setOptionsOpen(false)}
          showAbout={folder !== null}
          onAbout={folder !== null ? () => go({ place: "atoms", id: folder.id }, { about: true, chosen: null, open: false, over: nameOf(folder) }) : undefined}
          onFocus={
            !inFocus && folder !== null && pApp === null && canFocusFolder(folder, above)
              ? () => void runFocusAction((m, guard) => m.enterFocus({ atom: folder, path }, guard))
              : undefined
          }
          onLeaveFocus={inFocus ? () => void runFocusAction(m => m.leaveFocus()) : undefined}
          onSelect={atoms.length > 0 && pApp === null ? () => (phoneSelectMode.value = true) : undefined}
          onBin={
            inFocus ||
            (pApp === null &&
              failed === null &&
              ((isWaiting && (folder === null || (top && path.length <= 1))) ||
                (!isWaiting &&
                  ((folder === null && levels.value !== null && showSystemAtoms.value && levels.value.system.length > 0) ||
                    (atoms.length > 0 && (folder === null || (top && path.length <= 1)))))))
              ? undefined
              : openBinPlace
          }
        />
      ) : null}
      <Pane id={`phone:list:${folder?.id ?? "root"}`} label={title} main print class="atoms-phone-list" paneRef={scrollRef}>
        {pApp !== null ? (
          <ProtectedChildren
            listed={protectedState.listed}
            label={title}
            whole
            showHeaderOpen
            onMore={() => void protectedState.loadMore()}
          />
        ) : isWaiting ? (
          <Waiting />
        ) : failed !== null ? (
          notice.value?.tone === "failure" ? null : entry?.failedRetryable ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => void again() }}>
              {failed}
            </Banner>
          ) : (
            <Empty>{failed}</Empty>
          )
        ) : atoms.length === 0 && (entry === null || entry.next === null) ? (
          <EmptyOf atom={folder ?? undefined} whole make={making.may ? making.open : undefined} />
        ) : atoms.length === 0 && folder !== null && entry !== null ? (
          <EmptyMore entry={entry} folderId={folder.id} />
        ) : folder === null && levels.value !== null && showSystemAtoms.value && levels.value.system.length > 0 ? (
          <div class="first-level">
            {[...(levels.value.mine ? [levels.value.mine] : []), ...levels.value.others].map(atom => (
              <button key={atom.id} type="button" class="phone-atom-row" data-live-id={atom.id} onClick={() => enterFolder(atom, path, true)}>
                <AtomKindIcon kind={iconKindOf(atom)} />
                <span class="phone-atom-text">
                  <span class="phone-atom-title">
                    <span class="phone-atom-name">
                      <bdi dir="auto">{plainShown(nameOf(atom))}</bdi>
                    </span>
                  </span>
                </span>
                {isFolder(atom) ? <Chevron /> : null}
              </button>
            ))}
            <Section id="atoms-system" title="System">
              <div>
                {levels.value.system.map(atom => (
                  <button key={atom.id} type="button" class="phone-atom-row" data-live-id={atom.id} onClick={() => enterFolder(atom, path, true)}>
                    <AtomKindIcon kind={iconKindOf(atom)} />
                    <span class="phone-atom-text">
                      <span class="phone-atom-title">
                        <span class="phone-atom-name">
                          <bdi dir="auto">{plainShown(nameOf(atom))}</bdi>
                        </span>
                      </span>
                    </span>
                    {isFolder(atom) ? <Chevron /> : null}
                  </button>
                ))}
              </div>
            </Section>
            <hr class="bin-nav-sep" />
            <button type="button" class="phone-atom-row" data-bin-nav="" onClick={openBinPlace}>
              <BinIcon />
              <span class="phone-atom-text">
                <span class="phone-atom-title">
                  <span class="phone-atom-name">Bin</span>
                </span>
              </span>
              <Chevron />
            </button>
          </div>
        ) : (
          <VirtualList
            items={atoms}
            keyOf={a => a.id}
            rowHeight={76}
            role="list"
            ariaLabel={title}
            className="phone-vlist"
            windowScroll
            resetScrollKey={orderSeq}
            onNearEnd={folder !== null && entry !== null && entry.next !== null ? () => void loadMoreFolder(folder.id) : undefined}
            footer={entry !== null && entry.next !== null && folder !== null ? <MoreFooter entry={entry} folderId={folder.id} /> : null}
            renderRow={(atom: AtomSeen) => {
              const dir = isFolder(atom);
              const when = atom.updated_at ? saidWhen(atom.updated_at) : "";
              const rawBy = changedByOf(atom.updated_by, atom.updated_via);
              const by = rawBy.isYou ? "" : plainShown(rawBy.short);
              const detail =
                when && by ? (
                  rawBy.isAgent ? (
                    <>
                      {when}
                      {", "}
                      <span class="by-agent" title={rawBy.byTitle}>
                        <AgentIcon small />
                        {rawBy.hiddenAgent ? <span class="visually-hidden">agent </span> : null}
                        <span class="by-agent-name">
                          <bdi dir="auto">{by}</bdi>
                        </span>
                      </span>
                    </>
                  ) : (
                    `${when}, ${by}`
                  )
                ) : (
                  when
                );
              const isDraft = drafts.has(atom.id);
              const checked = isMultiSelected(atom.id);
              const openPhoneSheet = (returnFocus: HTMLElement | null) => {
                openAtomMenu({
                  targets: [{ atom, path: [...path, atom] }],
                  anchor: "phone",
                  returnFocus,
                });
              };
              return (
                <div role="listitem" class={checked ? "phone-row-wrap selected" : "phone-row-wrap"}>
                  <button
                    type="button"
                    class="phone-atom-row"
                    data-live-id={atom.id}
                    aria-pressed={selectMode ? (checked ? "true" : "false") : undefined}
                    onClick={ev => {
                      if (consumeLongPress()) return;
                      if (selectMode) {
                        ev.preventDefault();
                        toggleMultiSelect(atom, null, false);
                        return;
                      }
                      if (dir) enterFolder(atom, path, true);
                      else openAtom(atom, path);
                    }}
                    onContextMenu={ev => {
                      ev.preventDefault();
                      openPhoneSheet(ev.currentTarget as HTMLElement);
                    }}
                    onTouchStart={ev => {
                      if (selectMode) return;
                      const el = ev.currentTarget as HTMLElement;
                      startLongPress(ev, () => openPhoneSheet(el));
                    }}
                    onTouchMove={moveLongPress}
                    onTouchEnd={endLongPress}
                    onTouchCancel={endLongPress}
                  >
                    {selectMode ? (
                      <span class={checked ? "phone-select-box checked" : "phone-select-box"} aria-hidden="true">
                        {checked ? "✓" : ""}
                      </span>
                    ) : null}
                    <AtomKindIcon kind={iconKindOf(atom, folder ?? undefined)} />
                    <span class="phone-atom-text">
                      <span class="phone-atom-title">
                        <span class="phone-atom-name">
                          <bdi dir="auto">{plainShown(nameOf(atom, underUserDirs))}</bdi>
                        </span>
                        {isDraft ? <span class="tree-draft">Draft</span> : null}
                      </span>
                      {detail ? <span class="phone-atom-detail">{detail}</span> : null}
                    </span>
                  </button>
                  {!selectMode ? (
                    <MoreButton
                      variant="phone"
                      label={`More actions for ${plainShown(nameOf(atom, underUserDirs))}`}
                      onClick={ev => openPhoneSheet(ev.currentTarget as HTMLElement)}
                    />
                  ) : null}
                </div>
              );
            }}
          />
        )}
        {pApp === null && !isWaiting && failed === null && atoms.length > 0 && !(folder === null && levels.value !== null && showSystemAtoms.value && levels.value.system.length > 0) && (folder === null || (top && path.length <= 1)) ? (
          <>
            <hr class="bin-nav-sep" />
            <button type="button" class="phone-atom-row" data-bin-nav="" onClick={openBinPlace}>
              <BinIcon />
              <span class="phone-atom-text">
                <span class="phone-atom-title">
                  <span class="phone-atom-name">Bin</span>
                </span>
              </span>
              <Chevron />
            </button>
          </>
        ) : null}
      </Pane>
    </>
  );
}
