// SH8, SH11, SH17: the app in a frame of no origin inside the permanent `.frame-host`,
// under a band that says whose it is, with the way back (UX1) and the shell's own Edit button
// outside every frame. Where Atoms is a stack, the band's ⓘ shows the atom's inspector as a
// step of the history (UX13).

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { closeStep, go } from "../address";
import { detachBox, mountOpened } from "../frame-host";
import { nameOf } from "../names";
import { openIn } from "../opening";
import { frameLeft, openFind, type Opened } from "../state";
import { Banner, Button, IconButton, InfoIcon, LiveBanner, TopBar } from "../ui/components";
import { columns } from "../ui/layout";
import { asWords } from "../wording";

export function AppView({ opened: open }: { opened: Opened }) {
  const { app, atom, frame, back, mode, can_edit, builtin, draft } = open;
  const boxRef = useRef<HTMLDivElement>(null);
  const mountedBoxRef = useRef<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const left = frameLeft.value === frame;
  // SH17, FL14: trust ONLY the server-verified `builtin === true` (mark + shipped digest), never scope or name.
  const isBuiltin = builtin === true;

  useEffect(() => {
    setFailure("");
    setBusy(false);
  }, [frame]);

  useLayoutEffect(() => {
    if (left) {
      if (mountedBoxRef.current !== null) {
        detachBox(mountedBoxRef.current);
        mountedBoxRef.current = null;
      }
      return;
    }
    mountedBoxRef.current = boxRef.current;
    mountOpened(open, boxRef.current);
  }, [frame, app.name, atom.name, mode, left]);

  useEffect(() => {
    return () => {
      if (mountedBoxRef.current !== null) {
        detachBox(mountedBoxRef.current);
        mountedBoxRef.current = null;
      }
    };
  }, []);

  const startEdit = async () => {
    setBusy(true);
    setFailure("");
    const err = await openIn(app, atom, undefined, "edit");
    setBusy(false);
    if (err) setFailure(err);
  };

  const finishEdit = async () => {
    setBusy(true);
    setFailure("");
    const err = await openIn(app, atom, undefined, "read");
    setBusy(false);
    if (err) setFailure(err);
  };

  const openAgain = async () => {
    setBusy(true);
    setFailure("");
    const err = await openIn(app, atom, undefined, mode ?? "read");
    setBusy(false);
    if (err) setFailure(err);
  };

  const showEdit = mode === "read" && can_edit === true && !left;
  const showDone = mode === "edit" && app.grants.includes("atom.get") && !left;
  const showDraftNotice = mode === "read" && draft !== null && draft !== undefined && !left;
  const draftNotice = (cls: string) =>
    can_edit === true ? (
      <button type="button" class={cls} disabled={busy} onClick={() => void startEdit()}>
        You have a draft that is not saved
      </button>
    ) : (
      <span class={cls} role="status">
        You have a draft that is not saved
      </span>
    );

  return (
    <div class="app-view">
      <TopBar
        title={
          isBuiltin ? (
            <span class="band-title">{nameOf(atom)}</span>
          ) : (
            <span class="band-title with-icon">
              {app.icon ? <img src={app.icon} alt="" class="band-icon" /> : null}
              <span class="band-title-text">{asWords(app.name)}</span>
            </span>
          )
        }
        back={{ label: back, onClick: closeStep }}
        actions={
          <>
            {showDraftNotice && columns.value ? draftNotice("app-draft-note") : null}
            {showEdit ? (
              <Button kind="plain" busy={busy} onClick={() => void startEdit()}>
                Edit
              </Button>
            ) : null}
            {showDone ? (
              <Button kind="plain" busy={busy} onClick={() => void finishEdit()}>
                Done
              </Button>
            ) : null}
            {columns.value ? null : (
              <IconButton label={`About ${nameOf(atom)}`} onClick={() => go({ place: "atoms", id: atom.id }, { about: true, over: isBuiltin ? nameOf(atom) : asWords(app.name) })}>
                <InfoIcon />
              </IconButton>
            )}
          </>
        }
        search={openFind}
      />
      {showDraftNotice && !columns.value ? draftNotice("app-draft-banner") : null}
      {isBuiltin ? null : (
        <p class="band-note">{`${app.scope} ${app.version} · in “${atom.name}” · avioos never asks you to sign in inside an app`}</p>
      )}
      <LiveBanner />
      {failure ? <Banner tone="failure">{failure}</Banner> : null}
      {left ? (
        <div class="app-frame-left" role="status">
          <p class="app-frame-left-text">The app left its page.</p>
          <Button busy={busy} onClick={() => void openAgain()}>
            Open again
          </Button>
        </div>
      ) : (
        <div ref={boxRef} class="app-frame-box" />
      )}
    </div>
  );
}
