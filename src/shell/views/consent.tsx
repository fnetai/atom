// SH13: the sheet that asks whether an app may into an atom: for the atom, for its parent, or
// not at all. It is the shell's, never the app's frame's.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { nameOrUntitled } from "../../shared/shown";
import { asShown } from "../announce";
import { nameOf } from "../names";
import { openIn, refuseOpening } from "../opening";
import { asking, me, type App, type AtomSeen, type OpenMode } from "../state";
import { Banner, Button, InfoIcon } from "../ui/components";
import { Sheet } from "../ui/sheet";
import { asWords } from "../wording";
import { said } from "../words";

const IN_WORDS: Record<string, string> = {
  "atom.get": "read it",
  "atom.list": "list what it holds",
  "atom.create": "make atoms in it",
  "atom.edit": "change it",
  "atom.delete": "remove things in it",
};

const ALLOW_GUARD_MS = 500;
const nowMs = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  if (words.length === 2) return `${words[0]} and ${words[1]}`;
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

export function Consent({
  app,
  atom,
  parent,
  mode,
  addedGrants,
  moved,
  rev,
}: {
  app: App;
  atom: AtomSeen;
  parent: AtomSeen | undefined;
  mode?: OpenMode;
  addedGrants?: string[];
  moved?: boolean;
  rev: number;
}) {
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState<"atom" | "parent" | null>(null);
  const [guarded, setGuarded] = useState(true);
  const busyRef = useRef(false);
  const guardUntilRef = useRef(nowMs() + ALLOW_GUARD_MS);
  const pointerDownRef = useRef<{ rev: number; at: number } | null>(null);
  const mountedRef = useRef(true);
  const attemptRef = useRef(0);
  const allowAtomRef = useRef<HTMLButtonElement>(null);
  const allowParentRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const guardKey = [app.id, ...app.grants, atom.name, parent?.id ?? "", parent?.name ?? "", rev].join("|");
  useLayoutEffect(() => {
    guardUntilRef.current = nowMs() + ALLOW_GUARD_MS;
    pointerDownRef.current = null;
    setGuarded(true);
    setFailure("");
    // SH13: if focus was on an Allow button when the question changed, move it to Don’t allow (never body).
    const activeEl = document.activeElement;
    if (activeEl !== null && (activeEl === allowAtomRef.current || activeEl === allowParentRef.current)) {
      cancelBtnRef.current?.focus();
    }
    const timer = setTimeout(() => {
      if (mountedRef.current) setGuarded(false);
    }, ALLOW_GUARD_MS);
    return () => clearTimeout(timer);
  }, [guardKey]);

  useEffect(() => {
    if (failure) feedbackRef.current?.scrollIntoView({ block: "nearest" });
  }, [failure]);

  const close = () => {
    attemptRef.current++;
    refuseOpening(app.id);
    busyRef.current = false;
    asking.value = null;
  };

  const notePointerDown = () => {
    pointerDownRef.current = { rev, at: nowMs() };
  };

  const clearPointerDown = () => {
    pointerDownRef.current = null;
  };

  const allow = (place: string, which: "atom" | "parent") => async (event?: MouseEvent) => {
    if (busyRef.current || nowMs() < guardUntilRef.current) return;
    // SH13: a pointer click belongs to the question its press began on, after the guard ended;
    // an empty pointerType (e.g. keyboard/screen-reader click) needs only the guard, falling back to detail > 0.
    const pointerType = event !== undefined && "pointerType" in event ? (event as PointerEvent).pointerType : undefined;
    const isPointerClick =
      typeof pointerType === "string"
        ? pointerType !== ""
        : event !== undefined && event.detail > 0;
    if (isPointerClick) {
      const down = pointerDownRef.current;
      pointerDownRef.current = null;
      if (down === null || down.rev !== rev || down.at < guardUntilRef.current) return;
    }
    const myAttempt = ++attemptRef.current;
    busyRef.current = true;
    setBusy(which);
    setFailure("");
    let res: Awaited<ReturnType<typeof openIn>>;
    try {
      res = await openIn(app, atom, place, mode);
    } catch {
      res = { kind: "failed", message: said("network.failed") };
    } finally {
      if (attemptRef.current === myAttempt) busyRef.current = false;
    }
    if (!mountedRef.current || attemptRef.current !== myAttempt) return;
    setBusy(null);
    if (res.kind === "failed") {
      setFailure(res.message);
      return;
    }
    if (res.kind === "asked") {
      return;
    }
    asking.value = null;
  };

  // MK13: a name is someone's text; it never turns or joins the words that say how far the yes reaches.
  const parentLabel = parent ? asShown(nameOf(parent)) : "";
  const atomLabel = asShown(nameOrUntitled(atom.name));
  const isMyAtomsParent = parent !== undefined && parent.id === me.value?.directory;
  const parts: string[] = [];
  if (addedGrants && addedGrants.length > 0) {
    parts.push(`It now also asks to ${joinWords(addedGrants.map(grant => IN_WORDS[grant] ?? grant))}.`);
  }
  if (moved) {
    parts.push(parent ? `It moved to “${parentLabel}”.` : "It moved.");
  }
  const changedText = parts.length > 0 ? parts.join(" ") : null;

  useEffect(() => {
    if (changedText) statusRef.current?.scrollIntoView({ block: "nearest" });
  }, [changedText, rev]);

  const actions = (
    <>
      <Button
        buttonRef={allowAtomRef}
        busy={busy === "atom"}
        disabled={guarded || (busy !== null && busy !== "atom")}
        onClick={allow(atom.id, "atom")}
        onPointerDown={notePointerDown}
        onPointerCancel={clearPointerDown}
      >
        Allow
      </Button>
      {parent ? (
        <Button
          buttonRef={allowParentRef}
          kind="plain"
          busy={busy === "parent"}
          disabled={guarded || (busy !== null && busy !== "parent")}
          onClick={allow(parent.id, "parent")}
          onPointerDown={notePointerDown}
          onPointerCancel={clearPointerDown}
        >
          {`Allow in ${parentLabel}`}
        </Button>
      ) : null}
      <Button buttonRef={cancelBtnRef} kind="quiet" cancel onClick={close}>
        Don’t allow
      </Button>
    </>
  );

  return (
    <Sheet title={`Let ${asWords(app.name)} into ${atomLabel}?`} titleHidden focus="cancel" onClose={close} actions={actions}>
      <h2 class="consent-title">{`Let ${app.scope}/${app.name} ${app.version} into “${atomLabel}”?`}</h2>
      <div ref={statusRef} class="consent-status" role="status" aria-live="polite">
        {changedText ? (
          <div class="banner info">
            <span class="banner-lead">
              <InfoIcon />
              <span class="banner-text">{changedText}</span>
            </span>
          </div>
        ) : null}
      </div>
      <p class="consent-copy">{`It may ${joinWords(app.grants.map(grant => IN_WORDS[grant] ?? grant))}, and reach what lies below it.`}</p>
      {parent ? (
        <p class="consent-copy consent-folder-note">
          {isMyAtomsParent
            ? `“Allow in ${parentLabel}” lets it do this with everything in My Atoms, now and later.`
            : `“Allow in ${parentLabel}” lets it do this with everything in that folder, now and later.`}
        </p>
      ) : null}
      <div ref={feedbackRef} class="consent-feedback">
        {failure ? <Banner tone="failure">{failure}</Banner> : null}
      </div>
    </Sheet>
  );
}
