// SH8, SH11, SH17: the app in a frame of no origin inside the permanent `.frame-host`,
// under a band that says whose it is, with the way back (UX1) and the shell's own Edit button
// outside every frame. Where Atoms is a stack, the band's ⓘ shows the atom's inspector as a
// step of the history (UX13).

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { nameOrUntitled } from "../../shared/shown";
import { closeStep, go } from "../address";
import { detachBox, mountOpened, requestFocusEditFrame } from "../frame-host";
import { focusShown } from "../focus";
import { nameOf } from "../names";
import { openIn, openingWaitingAtom, openingWaitingBack } from "../opening";
import { adoptPendingEditOrigin, frameLeft, hasPendingEditFocus, openFind, type Opened } from "../state";
import { Banner, Button, IconButton, InfoIcon, LiveBanner, TopBar, Waiting } from "../ui/components";
import { DraftBar } from "../ui/draft-bar";
import { SupersededStrip } from "../superseded";
import { columns } from "../ui/layout";
import { asWords } from "../wording";
import { WikiLinkSlot } from "./wiki-link-slot";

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
  const waitingBack = openingWaitingBack.value;
  const waiting = waitingAtom !== null;

  useEffect(() => {
    setFailure("");
    setBusy(false);
    // Design 4 / E5 / F3: after Try again, Forward, or Allow mounts AppView with focus left on body, move focus to its heading
    // (and adopt it as the pending edit focus origin so a later editor-ready can still hand focus to the editor).
    if (typeof document !== "undefined") {
      const cur = document.activeElement;
      if (cur === null || cur === document.body || cur === document.documentElement) {
        const heading = document.querySelector<HTMLElement>(".app-view .top-bar-title, .main .focus-title-btn, .main .focus-title:not(:has(.focus-title-btn))");
        heading?.focus();
        if (heading !== null && hasPendingEditFocus() && document.activeElement === heading) {
          adoptPendingEditOrigin(heading);
        }
      }
    }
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
    requestFocusEditFrame(atom.id);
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
    if (mode === "edit") requestFocusEditFrame(atom.id);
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
        heading={!focusShown.value}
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
        back={{ label: waiting && waitingBack !== null ? waitingBack : back, onClick: closeStep }}
        actions={
          waiting ? undefined : (
          <>
            {showEdit ? (
              <Button kind="plain" busy={busy} onClick={() => void startEdit()}>
                {showDraftNotice ? "Continue draft" : "Edit"}
              </Button>
            ) : null}
            {showDone ? (
              <Button kind="plain" busy={busy} onClick={() => void finishEdit()}>
                Done
              </Button>
            ) : null}
            {columns.value ? null : (
              <IconButton label={`Info ${nameOf(atom)}`} onClick={() => go({ place: "atoms", id: atom.id }, { about: true, over: isBuiltin ? nameOf(atom) : asWords(app.name) })}>
                <InfoIcon />
              </IconButton>
            )}
          </>
          )
        }
        search={openFind}
      />
      {!waiting && showDraftNotice && can_edit !== true ? (
        <DraftBar message="You have a draft that is not saved" />
      ) : null}
      <SupersededStrip atomId={atom.id} active={!waiting && mode === "read" && !left && atom.type === "atom.file.markdown"} />
      {!waiting && !isBuiltin ? (
        <p class="band-note">{`${app.scope} ${app.version} · in “${nameOrUntitled(atom.name)}” · avioos never asks you to sign in inside an app`}</p>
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
      <WikiLinkSlot />
    </div>
  );
}
