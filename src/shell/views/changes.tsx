// MK3 to MK8, MK13 (the-shell-changes-atoms.md): the sheets that make a folder, rename, move and
// delete an atom, and the rows of the inspector that open them. What they share is in
// ../changing.ts; where a change leaves the view is said here, once, for every view.

import { useEffect, useRef, useState } from "preact/hooks";
import { addressOf, go, syncDocumentTitle } from "../address";
import { stepUpFromGone } from "../address-routes";
import { api } from "../api";
import { announce, asShown, captureActionPress, focusRow, listedOf, loadChangingActions, movedBanner, sheetOpen, tell, useHeld, type Failure } from "../changing";
import { nameWrong, newFolderName, trimmed } from "../changing-names";
import { levels, mineOnly } from "../first-level";
import { isFolder, readable } from "../kinds";
import { nameOf } from "../names";
import { scrolled } from "../panes";
import { way, type AtomSeen } from "../state";
import { Banner, Chevron, List, Waiting } from "../ui/components";
import { Row } from "../ui/row";
import { Field } from "../ui/field";
import { Sheet } from "../ui/sheet";

/** MK4: what is wrong with a name said under its field, which keeps the focus. */
function keepField(say: (text: string) => void, text: string): void {
  say(text);
  setTimeout(() => document.querySelector<HTMLInputElement>("dialog[open] input")?.focus());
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
  const [retry, setRetry] = useState(false);
  const [busy, setBusy] = useState(false);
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
    if (busy) return;
    const problem = nameWrong(name ?? "");
    if (problem !== null) return keepField(setWrong, problem);
    const press = captureActionPress();
    setBusy(true);
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || !press.still()) {
      setBusy(false);
      if ("updated" in loaded || "signedOut" in loaded) onClose();
      return;
    }
    if ("failed" in loaded) {
      setBusy(false);
      setRetry(loaded.failed.retry === true);
      return keepField(setWrong, loaded.failed.text);
    }
    const made = await loaded.makeFolder(folder, name!);
    if (!press.still()) {
      setBusy(false);
      return;
    }
    setBusy(false);
    setRetry("failed" in made && made.failed.retry === true);
    if ("failed" in made) return keepField(setWrong, made.failed.text);
    tell({ kind: "made", atom: made.atom, parent: folder.id });
    announce(`“${asShown(nameOf(made.atom))}” was created.`);
    onClose();
    done(made.atom);
  };
  return (
    <Sheet title="New folder" under={`In “${asShown(nameOf(folder))}”`} cancel="Cancel" focus="field" primary={{ label: retry ? "Try again" : "Create", onClick: () => void create(), busy, disabled: name === null }} onClose={onClose}>
      <Field label="Name" value={name ?? ""} error={wrong} autoComplete="off" autoCapitalize="sentences" autoCorrect="off" spellcheck={false} enterKeyHint="done" onInput={event => {
        typed.current = true;
        setName((event.target as HTMLInputElement).value);
        setWrong(undefined);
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
  const [busy, setBusy] = useState(false);
  const same = trimmed(name) === trimmed(base.name);
  const send = async () => {
    if (busy) return;
    const problem = nameWrong(name);
    if (problem !== null) return keepField(setWrong, problem);
    const press = captureActionPress();
    setBusy(true);
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || !press.still()) {
      setBusy(false);
      if ("updated" in loaded || "signedOut" in loaded) onClose();
      return;
    }
    if ("failed" in loaded) {
      setBusy(false);
      setFailure(loaded.failed);
      return keepField(setWrong, loaded.failed.text);
    }
    const renamed = await loaded.rename(base, shown, name, press);
    if (!press.still()) {
      setBusy(false);
      return;
    }
    setBusy(false);
    if ("failed" in renamed) {
      if ("atom" in renamed) setBase(renamed.atom);
      setFailure(renamed.failed);
      return keepField(setWrong, renamed.failed.text);
    }
    setFailure(null);
    tell({ kind: "renamed", atom: renamed.atom });
    way.value = way.value.map(each => (each.id === renamed.atom.id ? renamed.atom : each));
    syncDocumentTitle();
    announce(`Renamed to “${asShown(nameOf(renamed.atom))}”.`);
    onClose();
    if (afterRename !== undefined) afterRename(renamed.atom.id);
    else focusRow("inspector:rename");
  };
  if (failure?.gone) return <GoneSheet text={failure.text} path={path} onClose={onClose} />;
  return (
    <Sheet title={`Rename “${asShown(shown)}”`} cancel="Cancel" focus="field" primary={{ label: failure?.retry ? "Try again" : "Rename", onClick: () => void send(), busy, disabled: same && wrong === undefined }} onClose={onClose}>
      <Field label="Name" value={name} error={wrong} autoComplete="off" autoCapitalize="sentences" autoCorrect="off" spellcheck={false} enterKeyHint="done" onInput={event => {
        setName((event.target as HTMLInputElement).value);
        setWrong(undefined);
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
  const page = useFirstPage(at?.id ?? null);
  const held = useHeld(at?.id, ["atom.create"]);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const top = at === null ? [levels.value?.mine, ...(levels.value?.others ?? [])].filter((each): each is AtomSeen => each !== undefined && each !== null) : null;
  const folders = top ?? (page === null ? null : page.atoms.filter(each => isFolder(each) && readable(each)));
  const parent = path.at(-2) ?? null;
  const here = at !== null && parent !== null && at.id === parent.id;
  const inside = at !== null && (at.id === atom.id || trail.some(each => each.id === atom.id));
  const why = at === null ? null : here ? "" : inside ? "A folder can't go inside itself." : held["atom.create"] === undefined ? "" : held["atom.create"] === false ? `You can't add to “${asShown(nameOf(at))}”.` : null;
  const moveHere = async () => {
    if (at === null || busy) return;
    const press = captureActionPress();
    setBusy(true);
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || !press.still()) {
      setBusy(false);
      if ("updated" in loaded || "signedOut" in loaded) onClose();
      return;
    }
    if ("failed" in loaded) {
      setBusy(false);
      return setFailure(loaded.failed);
    }
    const moved = await loaded.moveInto(atom, at, press);
    if (!press.still()) {
      setBusy(false);
      return;
    }
    setBusy(false);
    if ("failed" in moved) return setFailure(moved.failed);
    tell({ kind: "moved", atom: moved.atom, from: parent?.id ?? "", to: at.id });
    onClose();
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
  if (failure?.gone) return <GoneSheet text={failure.text} path={path} onClose={onClose} />;
  return (
    <Sheet
      title={`Move “${asShown(nameOf(atom))}”`}
      tall
      head={
        <>
          <div class="move-place">
            {above !== null ? (
              <button type="button" class="move-up" aria-label={`Back to “${above === "Atoms" ? above : asShown(above)}”`} onClick={() => setTrail(trail.slice(0, -1))}>
                <Chevron left />
                <span>{above === "Atoms" ? above : asShown(above)}</span>
              </button>
            ) : null}
            <h3 class="move-heading">{at === null ? heading : asShown(heading)}</h3>
          </div>
        </>
      }
      note={
        <>
          {failure !== null ? <p class="sheet-line failure" role="alert">{failure.text}</p> : null}
          {at !== null && failure === null ? (
            why === null ? (
              <p class="sheet-line">{`Who can see it may change to who can see “${asShown(nameOf(at))}”, unless it is shared on its own.`}</p>
            ) : why !== "" ? (
              <p class="sheet-line">{why}</p>
            ) : null
          ) : null}
        </>
      }
      cancel="Cancel"
      primary={at === null ? undefined : { label: failure?.retry ? "Try again" : "Move here", name: failure?.retry ? undefined : `Move to “${asShown(nameOf(at))}”`, onClick: () => void moveHere(), busy, disabled: why !== null }}
      onClose={onClose}
    >
      {folders === null ? (
        <Waiting />
      ) : folders.length === 0 ? (
        <p class="move-none">{`No folders in “${asShown(heading)}”.`}</p>
      ) : (
        <List label={`Folders in ${at === null ? heading : asShown(heading)}`} inset>
          {folders.map(folder =>
            folder.id === atom.id ? (
              <Row key={folder.id} title={asShown(nameOf(folder))} detail="The one you are moving" kind="folder" disabled onClick={() => {}} />
            ) : (
              <Row key={folder.id} title={asShown(nameOf(folder))} kind="folder" chevron onClick={() => setTrail([...trail, folder])} />
            ),
          )}
        </List>
      )}
    </Sheet>
  );
}

/** MK7: `atom`, whose way is `path`, deleted permanently with all below it (fallback when Bin refuses). */
export function DeleteSheet({ atom, path, reason, onClose }: { atom: AtomSeen; path: readonly AtomSeen[]; reason?: string; onClose: () => void }) {
  const below = useFirstPage(atom.id);
  // The list it is in, for the row that takes its place (MK9), where that list was not drawn (a link).
  const beside = useFirstPage(path.at(-2)?.id ?? null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  // A document with nothing below it: its list's first page holds none and says it is the end (P11).
  const alone = !isFolder(atom) && below !== null && below.atoms.length === 0 && below.next === null;
  const words = alone ? "It will be deleted for everyone who can see it. You can't undo this." : "Everything in it will be deleted too, for everyone who can see it. You can't undo this.";
  const name = asShown(nameOf(atom));
  const del = async () => {
    if (busy) return;
    const press = captureActionPress();
    setBusy(true);
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || !press.still()) {
      setBusy(false);
      if ("updated" in loaded || "signedOut" in loaded) onClose();
      return;
    }
    if ("failed" in loaded) {
      setBusy(false);
      return setFailure(loaded.failed);
    }
    const done = await loaded.remove(atom);
    if (!press.still()) {
      setBusy(false);
      return;
    }
    setBusy(false);
    if ("failed" in done) return setFailure(done.failed);
    const parent = path.at(-2) ?? null;
    const siblings = (parent === null ? [] : (listedOf.get(parent.id) ?? beside?.atoms ?? [])).map(each => each.id);
    const at = siblings.indexOf(atom.id);
    const next = at === -1 ? null : (siblings[at + 1] ?? siblings[at - 1] ?? null);
    tell({ kind: "deleted", id: atom.id, from: parent?.id ?? "" });
    onClose();
    const parentTarget = { place: "atoms" as const, id: parent?.id ?? null };
    const parentAddress = addressOf(parentTarget);
    const stayingInParent = parent !== null && location.pathname === parentAddress && way.value.at(-1)?.id === parent.id;
    if (stayingInParent) {
      announce(`“${name}” was deleted.`);
    } else {
      // The list it was in, without it: the steps at its address replaced, so that Back does not lead to it.
      stepUpFromGone(parentTarget, addressOf({ place: "atoms", id: atom.id }), `“${name}” was deleted.`, path.slice(0, -1) as AtomSeen[]);
    }
    focusRow(next);
  };
  if (failure?.gone) return <GoneSheet text={failure.text} path={path} onClose={onClose} />;
  return (
    <Sheet title={`Delete “${name}”?`} cancel={failure?.final ? "OK" : "Cancel"} primary={failure?.final ? undefined : { label: failure?.retry ? "Try again" : "Delete", danger: true, onClick: () => void del(), busy, disabled: below === null }} onClose={onClose}>
      {failure?.final ? null : (
        <>
          {reason ? <p class="sheet-words">{reason}</p> : null}
          <p class="sheet-words">{words}</p>
        </>
      )}
      {failure !== null ? (
        <p class="sheet-line failure" role="alert">
          {failure.text}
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

/** MK3, FL2: a folder's More, in a stack: New folder, About it (its inspector, UX11), and (on My Atoms) Show/Hide system atoms. */
export function MoreSheet({
  folder,
  makeable,
  systemToggle,
  onNewFolder,
  onAbout,
  onClose,
}: {
  folder: AtomSeen;
  makeable: boolean;
  systemToggle?: { shown: boolean; onToggle: () => void };
  onNewFolder: () => void;
  onAbout: () => void;
  onClose: () => void;
}) {
  return (
    <Sheet title={`More for “${asShown(nameOf(folder))}”`} titleHidden cancel="Cancel" onClose={onClose}>
      <List label={`More for ${asShown(nameOf(folder))}`} inset>
        {makeable ? <Row title="New folder" action="accent" onClick={onNewFolder} /> : null}
        <Row title={`About “${asShown(nameOf(folder))}”`} action="accent" onClick={onAbout} />
        {systemToggle !== undefined ? (
          <Row
            title={systemToggle.shown ? "Hide system atoms" : "Show system atoms"}
            action="accent"
            onClick={systemToggle.onToggle}
          />
        ) : null}
      </List>
    </Sheet>
  );
}


/** Closes `sheetOpen` only when it still holds `own` (never clearing a newer inspector sheet). */
export function closeOwnInspectorSheet(own: typeof sheetOpen.value): () => void {
  return () => {
    if (sheetOpen.value === own) sheetOpen.value = null;
  };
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

/**
 * MK8: the inspector's actions where MK1 and MK2 let them: Rename and Move to… as rows after its
 * Open buttons, Delete apart after its source; and the sheets they open.
 */
export function useActions(atom: AtomSeen, path: readonly AtomSeen[], changeable: boolean) {
  const held = useHeld(changeable ? atom.id : undefined, ["atom.edit", "atom.delete", "atom.share"]);
  const now = sheetOpen.value;
  const open = now !== null && now.of === atom.id && (now.sheet === "rename" || now.sheet === "move" || now.sheet === "delete") ? now.sheet : null;
  const setOpen = (sheet: "rename" | "move" | "delete" | null) => (sheetOpen.value = sheet === null ? null : { sheet, of: atom.id });
  const mayRename = changeable && held["atom.edit"] === true;
  const mayMove = changeable && held["atom.delete"] === true && held["atom.share"] === true;
  const close = closeOwnInspectorSheet(now);
  return {
    group:
      mayRename || mayMove ? (
        <List label="Actions" inset>
          {mayRename ? <Row liveId="inspector:rename" title="Rename" action="accent" onClick={() => setOpen("rename")} /> : null}
          {mayMove ? <Row liveId="inspector:move" title="Move to…" action="accent" onClick={() => setOpen("move")} /> : null}
        </List>
      ) : null,
    danger: mayMove ? (
      <List label="Delete" inset>
        <Row
          liveId="inspector:delete"
          title="Move to Bin"
          action="danger"
          onClick={() => {
            void triggerInspectorMoveToBin(atom, path);
          }}
        />
      </List>
    ) : null,
    sheets:
      open === "rename" ? (
        <RenameSheet atom={atom} path={path} onClose={close} />
      ) : open === "move" ? (
        <MoveSheet atom={atom} path={path} onClose={close} />
      ) : open === "delete" ? (
        <DeleteSheet atom={atom} path={path} onClose={close} />
      ) : null,
  };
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
