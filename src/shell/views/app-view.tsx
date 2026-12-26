// SH8, SH11, SH17: the app in a frame of no origin inside the permanent `.frame-host`,
// under a band that says whose it is, with the way back (UX1) and the shell's own Edit button
// outside every frame. Where Atoms is a stack, the band's ⓘ shows the atom's inspector as a
// step of the history (UX13).

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { closeStep, go } from "../address";
import { detachBox, mountOpened } from "../frame-host";
import { nameOf } from "../names";
import { openIn, openingWaitingAtom } from "../opening";
import { frameLeft, openFind, type Opened } from "../state";
import { Banner, Button, IconButton, InfoIcon, LiveBanner, TopBar, Waiting } from "../ui/components";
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
  const waitingAtom = openingWaitingAtom.value;
  const waiting = waitingAtom !== null;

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
    const res = await openIn(app, atom, undefined, "edit");
    setBusy(false);
    if (res.kind === "failed") setFailure(res.message);
  };

  const finishEdit = async () => {
    setBusy(true);
    setFailure("");
    const res = await openIn(app, atom, undefined, "read");
    setBusy(false);
    if (res.kind === "failed") setFailure(res.message);
  };

  const openAgain = async () => {
    setBusy(true);
    setFailure("");
    const res = await openIn(app, atom, undefined, mode ?? "read");
    setBusy(false);
    if (res.kind === "failed") setFailure(res.message);
  };

  const showEdit = mode === "read" && can_edit === true && !left;
  const showDone = mode === "edit" && app.grants.includes("atom.get") && !left;
  const showDraftNotice = mode === "read" && draft !== null && draft !== undefined && !left;

  return (
    <div class="app-view">
      <TopBar
        title={
          waiting ? (
            <span class="band-title">{nameOf(waitingAtom)}</span>
          ) : isBuiltin ? (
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
          waiting ? undefined : (
          <>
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
          )
        }
        search={openFind}
      />
      {!waiting && showDraftNotice ? (
        <div class="draft-bar" role="status">
          <span class="draft-bar-text">You have a draft that is not saved</span>
          {can_edit === true ? (
            <button type="button" class="draft-bar-action" disabled={busy} onClick={() => void startEdit()}>
              Continue
            </button>
          ) : null}
        </div>
      ) : null}
      {!waiting && !isBuiltin ? (
        <p class="band-note">{`${app.scope} ${app.version} · in “${atom.name}” · avioos never asks you to sign in inside an app`}</p>
      ) : null}
      <LiveBanner />
      {!waiting && failure ? <Banner tone="failure">{failure}</Banner> : null}
      {waiting ? <Waiting immediate /> : null}
      {left ? (
        <div class="app-frame-left" role="status" hidden={waiting}>
          <p class="app-frame-left-text">The app left its page.</p>
          <Button busy={busy} onClick={() => void openAgain()}>
            Open again
          </Button>
        </div>
      ) : (
        <div ref={boxRef} class="app-frame-box" hidden={waiting} />
      )}
    </div>
  );
}
