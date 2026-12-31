// MK3 to MK8, MK13 (the-shell-changes-atoms.md): the sheets that make a folder, rename, move and
// delete an atom, and the rows of the inspector that open them. What they share is in
// ../changing.ts; where a change leaves the view is said here, once, for every view.

import { useEffect, useRef, useState } from "preact/hooks";
import { addressOf, go, syncDocumentTitle } from "../address";
import { stepUpFromGone } from "../address-routes";
import { api } from "../api";
import { announce, asShown, captureActionPress, focusRow, listedOf, loadChangingActions, movedBanner, sheetOpen, tell, useHeld, type ActionPress, type Failure } from "../changing";
import { nameWrong, newFolderName, trimmed } from "../changing-names";
import { levels, mineOnly } from "../first-level";
import { isFolder, readable } from "../kinds";
import { nameOf } from "../names";
import { scrolled } from "../panes";
import { RETRY_FAIL_MIN_MS, failNotBefore, nowMs } from "../retry-wait";
import { way, type AtomSeen } from "../state";
import { Banner, Button, Chevron, List, Waiting } from "../ui/components";
import { FolderIcon } from "../ui/folder-icon";
import { Row } from "../ui/row";
import { Field } from "../ui/field";
import { Sheet } from "../ui/sheet";
import { useFolderPages } from "./move-folders";

/** MK4: what is wrong with a name said under its field, which keeps the focus. */
function keepField(say: (text: string) => void, text: string): void {
  say(text);
  setTimeout(() => document.querySelector<HTMLInputElement>("dialog[open] input")?.focus());
}

/** Shared retry-wait lifecycle for sheets: holds repeated failures to 400 ms while keeping Escape/Cancel live (UX5, MK11). */
function useSheetRetry(onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [holding, setHolding] = useState(false);
  const [heldText, setHeldText] = useState<string | null>(null);
  const [retryLabel, setRetryLabel] = useState(false);
  const [failSeq, setFailSeq] = useState(0);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const close = () => {
    abortRef.current?.abort();
    onClose();
  };

  const stop = () => {
    if (!mountedRef.current) return;
    setHolding(false);
    setBusy(false);
    setHeldText(null);
  };

  const reset = () => {
    abortRef.current?.abort();
    setHolding(false);
    setBusy(false);
    setHeldText(null);
    setRetryLabel(false);
  };

  const clearError = () => {
    setHeldText(null);
    setRetryLabel(false);
  };

  const begin = (isRetry: boolean, prevText?: string | null) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const press = captureActionPress();
    if (isRetry) setHeldText(prevText ?? null);
    setBusy(true);
    setHolding(false);
    return { ac, startedAt: nowMs(), press };
  };

  const gone = (ac: AbortController, press: ActionPress): boolean => !mountedRef.current || !press.still() || ac.signal.aborted;

  const fail = async (isRetry: boolean, startedAt: number, ac: AbortController, press: ActionPress, failed: Failure): Promise<boolean> => {
    if (isRetry && !failed.gone) {
      setHolding(true);
      const show = await failNotBefore(startedAt, RETRY_FAIL_MIN_MS, ac.signal);
      if (!show || gone(ac, press)) return false;
    }
    setHolding(false);
    setBusy(false);
    setHeldText(null);
    setRetryLabel(failed.retry === true);
    setFailSeq(n => n + 1);
    return true;
  };

  const done = () => {
    setHolding(false);
    setBusy(false);
    setHeldText(null);
    setRetryLabel(false);
  };

  return { busy, holding, heldText, retryLabel, failSeq, close, stop, reset, clearError, begin, gone, fail, done };
}

/** The atoms below a folder, as the first page answers them; null while asked. */
function useFirstPage(id: string | null): { atoms: AtomSeen[]; next: string | null } | null {
  const [page, setPage] = useState<{ of: string | null; page: { atoms: AtomSeen[]; next: string | null } | null }>({ of: id, page: null });
  useEffect(() => {
    setPage({ of: id, page: null });
    if (id === null) return;
    let gone = false;
    void api<{ atoms: AtomSeen[]; next: string | null }>(`/api/v1/atoms/${encodeURIComponent(id)}/children?fields=light`).then(answer => {
      if (!gone) setPage({ of: id, page: answer.ok && answer.data !== null ? answer.data : { atoms: [], next: null } });
    });
    return () => {
      gone = true;
    };
  }, [id]);
  return page.of === id ? page.page : null;
}

/** MK3: a folder made in `folder`. Made, `done` says how the view takes it (chosen in columns, marked in a stack). */
export function NewFolderSheet({ folder, onClose, done }: { folder: AtomSeen; onClose: () => void; done: (made: AtomSeen) => void }) {
  const page = useFirstPage(folder.id);
  const [name, setName] = useState<string | null>(null);
  const typed = useRef(false);
  const [wrong, setWrong] = useState<string | undefined>();
  const r = useSheetRetry(onClose);
  // The field is there, focused, as the sheet opens; filled once the folder's first page says which names are taken, and selected, unless a name was typed before.
  useEffect(() => {
    // What a person typed is asked of the event, not of `name`: this runs after a drawing, and `name` may be older.
    if (page === null || typed.current) return;
    const free = newFolderName(page.atoms.map(each => each.name));
    setName(free);
    setTimeout(() => {
      const field = document.querySelector<HTMLInputElement>("dialog[open] input");
      if (!typed.current && field?.value === free) field.select();
    });
  }, [page]);
  const create = async () => {
    if (r.busy) return;
    const problem = nameWrong(name ?? "");
    if (problem !== null) {
      r.clearError();
      return keepField(setWrong, problem);
    }
    const isRetry = r.retryLabel || wrong !== undefined;
    const { ac, startedAt, press } = r.begin(isRetry, wrong ?? null);
    if (isRetry) setWrong(undefined);
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || r.gone(ac, press)) {
      r.stop();
      if ("updated" in loaded || "signedOut" in loaded) r.close();
      return;
    }
    if ("failed" in loaded) {
      if (!(await r.fail(isRetry, startedAt, ac, press, loaded.failed))) return;
      return keepField(setWrong, loaded.failed.text);
    }
    const made = await loaded.makeFolder(folder, name!);
    if (r.gone(ac, press)) return r.stop();
    if ("failed" in made) {
      if (!(await r.fail(isRetry, startedAt, ac, press, made.failed))) return;
      return keepField(setWrong, made.failed.text);
    }
    r.done();
    tell({ kind: "made", atom: made.atom, parent: folder.id });
    announce(`“${asShown(nameOf(made.atom))}” was created.`);
    r.close();
    done(made.atom);
  };
  return (
    <Sheet title="New folder" under={`In “${asShown(nameOf(folder))}”`} cancel="Cancel" focus="field" primary={{ label: r.retryLabel ? "Try again" : "Create", onClick: () => void create(), busy: r.busy, closable: r.holding, disabled: name === null }} onClose={r.close}>
      <Field label="Name" value={name ?? ""} error={wrong} reserveError={r.heldText ?? undefined} autoComplete="off" autoCapitalize="sentences" autoCorrect="off" spellcheck={false} enterKeyHint="done" onInput={event => {
        typed.current = true;
        setName((event.target as HTMLInputElement).value);
        setWrong(undefined);
        r.clearError();
      }} />
    </Sheet>
  );
}

/** MK5: `atom` renamed. */
export function RenameSheet({ atom, path, onClose, afterRename }: { atom: AtomSeen; path: readonly AtomSeen[]; onClose: () => void; afterRename?: (renamedId: string) => void }) {
  const shown = nameOf(atom);
  const [base, setBase] = useState(atom);
  const [name, setName] = useState(atom.name);
  const [wrong, setWrong] = useState<string | undefined>();
  const [failure, setFailure] = useState<Failure | null>(null);
  const r = useSheetRetry(onClose);
  const same = trimmed(name) === trimmed(base.name);
  const send = async () => {
    if (r.busy) return;
    const problem = nameWrong(name);
    if (problem !== null) {
      r.clearError();
      return keepField(setWrong, problem);
    }
    const isRetry = failure !== null || wrong !== undefined;
    const { ac, startedAt, press } = r.begin(isRetry, wrong ?? null);
    if (isRetry) {
      setWrong(undefined);
      setFailure(null);
    }
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || r.gone(ac, press)) {
      r.stop();
      if ("updated" in loaded || "signedOut" in loaded) r.close();
      return;
    }
    if ("failed" in loaded) {
      if (!(await r.fail(isRetry, startedAt, ac, press, loaded.failed))) return;
      setFailure(loaded.failed);
      return keepField(setWrong, loaded.failed.text);
    }
    const renamed = await loaded.rename(base, shown, name, press);
    if (r.gone(ac, press)) return r.stop();
    if ("failed" in renamed) {
      if (!(await r.fail(isRetry, startedAt, ac, press, renamed.failed))) return;
      if ("atom" in renamed) setBase(renamed.atom);
      setFailure(renamed.failed);
      return keepField(setWrong, renamed.failed.text);
    }
    r.done();
    setFailure(null);
    tell({ kind: "renamed", atom: renamed.atom });
    way.value = way.value.map(each => (each.id === renamed.atom.id ? renamed.atom : each));
    syncDocumentTitle();
    announce(`Renamed to “${asShown(nameOf(renamed.atom))}”.`);
    r.close();
    if (afterRename !== undefined) afterRename(renamed.atom.id);
    else focusRow("inspector:actions");
  };
  if (failure?.gone) return <GoneSheet text={failure.text} path={path} onClose={r.close} />;
  return (
    <Sheet title={`Rename “${asShown(shown)}”`} cancel="Cancel" focus="field" primary={{ label: r.retryLabel ? "Try again" : "Rename", onClick: () => void send(), busy: r.busy, closable: r.holding, disabled: same && wrong === undefined && r.heldText === null }} onClose={r.close}>
      <Field label="Name" value={name} error={wrong} reserveError={r.heldText ?? undefined} autoComplete="off" autoCapitalize="sentences" autoCorrect="off" spellcheck={false} enterKeyHint="done" onInput={event => {
        setName((event.target as HTMLInputElement).value);
        setWrong(undefined);
        r.clearError();
        setFailure(null);
      }} />
    </Sheet>
  );
}

/**
 * MK6: `atom`, whose way is `path`, moved into a folder chosen in the sheet: beginning at the
 * folder it is in, a way up to the top (My Atoms and the other roots one may list, never System).
 */
export function MoveSheet({ atom, path, onClose }: { atom: AtomSeen; path: readonly AtomSeen[]; onClose: () => void }) {
  const [trail, setTrail] = useState<AtomSeen[]>(() => path.slice(0, -1));
  const at = trail.at(-1) ?? null;
  const paged = useFolderPages(at?.id ?? null);
  const held = useHeld(at?.id, ["atom.create"]);
  const [failure, setFailure] = useState<Failure | null>(null);
  const r = useSheetRetry(onClose);
  const goToTrail = (next: AtomSeen[]) => {
    r.reset();
    setFailure(null);
    setTrail(next);
  };
  const top = at === null ? [levels.value?.mine, ...(levels.value?.others ?? [])].filter((each): each is AtomSeen => each !== undefined && each !== null) : null;
  const folders = top ?? paged.folders;
  const moreFolders = at !== null && paged.hasMore;
  const folderError = at !== null ? paged.error : null;
  const parent = path.at(-2) ?? null;
  const here = at !== null && parent !== null && at.id === parent.id;
  const inside = at !== null && (at.id === atom.id || trail.some(each => each.id === atom.id));
  const why = at === null ? null : here ? "" : inside ? "A folder can't go inside itself." : held["atom.create"] === undefined ? "" : held["atom.create"] === false ? `You can't add to “${asShown(nameOf(at))}”.` : null;
  const moveHere = async () => {
    if (at === null || r.busy) return;
    const isRetry = failure !== null;
    const { ac, startedAt, press } = r.begin(isRetry, failure?.text ?? null);
    if (isRetry) setFailure(null);
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || r.gone(ac, press)) {
      r.stop();
      if ("updated" in loaded || "signedOut" in loaded) r.close();
      return;
    }
    if ("failed" in loaded) {
      if (!(await r.fail(isRetry, startedAt, ac, press, loaded.failed))) return;
      return setFailure(loaded.failed);
    }
    const moved = await loaded.moveInto(atom, at, press);
    if (r.gone(ac, press)) return r.stop();
    if ("failed" in moved) {
      if (!(await r.fail(isRetry, startedAt, ac, press, moved.failed))) return;
      return setFailure(moved.failed);
    }
    r.done();
    tell({ kind: "moved", atom: moved.atom, from: parent?.id ?? "", to: at.id });
    r.close();
    // The list it was moved from, without it, and a Banner that says where it went, with the way to it.
    const from = path.slice(0, -1);
    const list = { place: "atoms" as const, id: parent?.id ?? null };
    go(list, {}, true, null, scrolled(), () => (way.value = from));
    movedBanner.value = { text: `Moved to “${asShown(nameOf(at))}”.`, at: addressOf(list), show: () => go({ place: "atoms", id: moved.atom.id }) };
    setTimeout(() => document.querySelector<HTMLElement>(".moved-banner .banner-action")?.focus());
  };
  const heading = at === null ? "Atoms" : nameOf(at);
  // Where Atoms' first level is My Atoms alone (UX9), the sheet's top is My Atoms, with no way above it.
  const above = mineOnly.value && trail.length <= 1 ? null : trail.length > 1 ? nameOf(trail.at(-2)!) : at !== null ? "Atoms" : null;
  if (failure?.gone) return <GoneSheet text={failure.text} path={path} onClose={r.close} />;
  return (
    <Sheet
      title={`Move “${asShown(nameOf(atom))}”`}
      tall
      focus="cancel"
      head={
        <>
          <div class="move-place">
            {above !== null ? (
              <button type="button" class="move-up" aria-label={`Back to “${above === "Atoms" ? above : asShown(above)}”`} onClick={() => goToTrail(trail.slice(0, -1))}>
                <Chevron left />
                <span>{above === "Atoms" ? above : asShown(above)}</span>
              </button>
            ) : null}
            <h3 class="move-heading" tabIndex={-1}>{at === null ? heading : asShown(heading)}</h3>
          </div>
        </>
      }
      note={
        <>
          {failure !== null ? (
            <p key={`err-${r.failSeq}`} class="sheet-line failure" role="alert">
              {failure.text}
            </p>
          ) : r.heldText !== null ? (
            <p key={`hold-${r.failSeq}`} class="sheet-line" aria-hidden="true" style={{ visibility: "hidden" }}>
              {r.heldText}
            </p>
          ) : null}
          {at !== null && failure === null && r.heldText === null ? (
            why === null ? (
              <p class="sheet-line">{`Who can see it may change to who can see “${asShown(nameOf(at))}”, unless it is shared on its own.`}</p>
            ) : why !== "" ? (
              <p class="sheet-line">{why}</p>
            ) : null
          ) : null}
        </>
      }
      cancel="Cancel"
      primary={at === null ? undefined : { label: r.retryLabel ? "Try again" : "Move here", name: r.retryLabel ? undefined : `Move to “${asShown(nameOf(at))}”`, onClick: () => void moveHere(), busy: r.busy, closable: r.holding, disabled: why !== null }}
      onClose={r.close}
    >
      {folders === null ? (
        <Waiting />
      ) : (
        <>
          {folders.length === 0 ? (
            folderError !== null ? null : (
              <p class="move-none">
                {moreFolders ? `No folders found yet in “${asShown(heading)}”.` : `No folders in “${asShown(heading)}”.`}
              </p>
            )
          ) : (
            <List label={`Folders in ${at === null ? heading : asShown(heading)}`} inset>
              {folders.map(folder =>
                folder.id === atom.id ? (
                  <Row key={folder.id} title={asShown(nameOf(folder))} detail="The one you are moving" icon={<FolderIcon />} disabled onClick={() => {}} />
                ) : (
                  <Row key={folder.id} title={asShown(nameOf(folder))} icon={<FolderIcon />} chevron onClick={() => goToTrail([...trail, folder])} />
                ),
              )}
            </List>
          )}
          {folderError !== null ? (
            <div class="atoms-more">
              <Banner
                tone="failure"
                action={paged.retryable ? { label: "Try again", busy: paged.loadingMore, onClick: paged.retry } : undefined}
              >
                <span key={paged.tries}>{folderError}</span>
              </Banner>
            </div>
          ) : moreFolders ? (
            <div class="atoms-more">
              <Button kind="plain" busy={paged.loadingMore} onClick={paged.loadMore}>
                Load more
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Sheet>
  );
}

/** MK7: `atom`, whose way is `path`, deleted permanently with all below it (fallback when Bin refuses). */
export function DeleteSheet({
  atom,
  path,
  reason,
  inFolderPane,
  onClose,
}: {
  atom: AtomSeen;
  path: readonly AtomSeen[];
  reason?: string;
  inFolderPane?: boolean;
  onClose: () => void;
}) {
  const below = useFirstPage(atom.id);
  // The list it is in, for the row that takes its place (MK9), where that list was not drawn (a link).
  const beside = useFirstPage(path.at(-2)?.id ?? null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const r = useSheetRetry(onClose);
  // A document with nothing below it: its list's first page holds none and says it is the end (P11).
  const alone = !isFolder(atom) && below !== null && below.atoms.length === 0 && below.next === null;
  const words = alone ? "It will be deleted for everyone who can see it. You can't undo this." : "Everything in it will be deleted too, for everyone who can see it. You can't undo this.";
  const name = asShown(nameOf(atom));
  const del = async () => {
    if (r.busy) return;
    const isRetry = failure !== null;
    const { ac, startedAt, press } = r.begin(isRetry, failure?.text ?? null);
    if (isRetry) setFailure(null);
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || r.gone(ac, press)) {
      r.stop();
      if ("updated" in loaded || "signedOut" in loaded) r.close();
      return;
    }
    if ("failed" in loaded) {
      if (!(await r.fail(isRetry, startedAt, ac, press, loaded.failed))) return;
      return setFailure(loaded.failed);
    }
    const done = await loaded.remove(atom);
    if (r.gone(ac, press)) return r.stop();
    if ("failed" in done) {
      if (!(await r.fail(isRetry, startedAt, ac, press, done.failed))) return;
      return setFailure(done.failed);
    }
    r.done();
    const parent = path.at(-2) ?? null;
    const siblings = (parent === null ? [] : (listedOf.get(parent.id) ?? beside?.atoms ?? [])).map(each => each.id);
    const at = siblings.indexOf(atom.id);
    const next = at === -1 ? null : (siblings[at + 1] ?? siblings[at - 1] ?? null);
    tell({ kind: "deleted", id: atom.id, from: parent?.id ?? "" });
    r.close();
    const parentTarget = { place: "atoms" as const, id: parent?.id ?? null };
    const parentAddress = addressOf(parentTarget);
    const stayingInParent = parent !== null && location.pathname === parentAddress && way.value.at(-1)?.id === parent.id;
    if (stayingInParent) {
      announce(`“${name}” was deleted.`);
    } else {
      // The list it was in, without it: the steps at its address replaced, so that Back does not lead to it.
      stepUpFromGone(parentTarget, addressOf({ place: "atoms", id: atom.id }), `“${name}” was deleted.`, path.slice(0, -1) as AtomSeen[]);
    }
    if (inFolderPane && stayingInParent) {
      requestAnimationFrame(() => {
        const pane = document.querySelector<HTMLElement>(".explorer-folder-pane");
        if (pane === null) {
          focusRow(next, ".explorer-tree-pane, [data-main], .main .top-bar-title");
          return;
        }
        const row = next !== null ? pane.querySelector<HTMLElement>(`[data-list-id="${CSS.escape(next)}"]`) : null;
        (row ?? pane).focus({ preventScroll: true });
      });
    } else if (next !== null) {
      focusRow(next);
    } else {
      focusRow(null, ".explorer-folder-pane, .explorer-tree-pane, [data-main], .main .top-bar-title");
    }
  };
  if (failure?.gone) return <GoneSheet text={failure.text} path={path} onClose={r.close} />;
  return (
    <Sheet title={`Delete “${name}”?`} cancel={failure?.final ? "OK" : "Cancel"} primary={failure?.final ? undefined : { label: r.retryLabel ? "Try again" : "Delete", danger: true, onClick: () => void del(), busy: r.busy, closable: r.holding, disabled: below === null }} onClose={r.close}>
      {failure?.final ? null : (
        <>
          {reason ? <p class="sheet-words">{reason}</p> : null}
          <p class="sheet-words">{words}</p>
        </>
      )}
      {failure !== null ? (
        <p key={`err-${r.failSeq}`} class="sheet-line failure" role="alert">
          {failure.text}
        </p>
      ) : r.heldText !== null ? (
        <p key={`hold-${r.failSeq}`} class="sheet-line" aria-hidden="true" style={{ visibility: "hidden" }}>
          {r.heldText}
        </p>
      ) : null}
    </Sheet>
  );
}

/** MK10: the atom a sheet acts on is gone, or no longer to be seen: OK, to the list it was in. */
function GoneSheet({ text, path, onClose }: { text: string; path: readonly AtomSeen[]; onClose: () => void }) {
  const leave = () => {
    onClose();
    const parent = path.at(-2) ?? null;
    stepUpFromGone({ place: "atoms", id: parent?.id ?? null }, addressOf({ place: "atoms", id: path.at(-1)!.id }), text, path.slice(0, -1) as AtomSeen[]);
  };
  return (
    <Sheet title={text} primary={{ label: "OK", onClick: leave }} onClose={leave}>
      {null}
    </Sheet>
  );
}

/** Captures the press synchronously before lazily importing `atoms-actions` for inspector Move to Bin. */
export function triggerInspectorMoveToBin(
  atom: AtomSeen,
  path: readonly AtomSeen[],
  loader: () => Promise<Pick<typeof import("../atoms-actions"), "executeMoveToBin">> = () => import("../atoms-actions"),
): Promise<void> {
  const press = captureActionPress();
  return loader().then(m => {
    if (press.still()) void m.executeMoveToBin([{ atom, path }], press);
  });
}

/** MK6: the Banner of a move, where its address is still the one it was said at. */
export function MovedBanner() {
  const said = movedBanner.value;
  if (said === null || said.at !== location.pathname) return null;
  return (
    <div class="moved-banner">
      <Banner oneLine action={{ label: "Show", onClick: () => {
        movedBanner.value = null;
        said.show();
      } }}>
        {said.text}
      </Banner>
    </div>
  );
}
