// SH13: the sheet that asks whether an app may into an atom: for the atom, for its parent, or
// not at all. It is the shell's, never the app's frame's.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { nameOf } from "../names";
import { cancelOpenings, openIn } from "../opening";
import { asking, type App, type AtomSeen, type OpenMode } from "../state";
import { Banner, Button } from "../ui/components";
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

export function Consent({
  app,
  atom,
  parent,
  mode,
  changed,
  rev,
}: {
  app: App;
  atom: AtomSeen;
  parent: AtomSeen | undefined;
  mode?: OpenMode;
  changed?: "more" | "version" | "parent";
  rev?: number;
}) {
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState<"atom" | "parent" | null>(null);
  const [guarded, setGuarded] = useState(true);
  const busyRef = useRef(false);
  const guardUntilRef = useRef(Date.now() + ALLOW_GUARD_MS);
  const mountedRef = useRef(true);
  const attemptRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const guardKey = [app.id, app.version, ...app.grants, parent?.id ?? "", rev ?? 0].join("|");
  useLayoutEffect(() => {
    guardUntilRef.current = Date.now() + ALLOW_GUARD_MS;
    setGuarded(true);
    const timer = setTimeout(() => {
      if (mountedRef.current) setGuarded(false);
    }, ALLOW_GUARD_MS);
    return () => clearTimeout(timer);
  }, [guardKey]);

  const close = () => {
    attemptRef.current++;
    if (busyRef.current) cancelOpenings();
    busyRef.current = false;
    asking.value = null;
  };

  const allow = (place: string, which: "atom" | "parent") => async () => {
    if (busyRef.current || Date.now() < guardUntilRef.current) return;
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

  const changedText =
    changed === "more"
      ? "It now asks for more."
      : changed === "version"
        ? "This app changed version. Review what it may do."
        : changed === "parent"
          ? "This item moved. Review where to allow access."
          : null;

  const parentLabel = parent ? nameOf(parent) : "";

  return (
    <Sheet title={`Let ${asWords(app.name)} into ${atom.name}?`} focus="cancel" onClose={close}>
      <h2 class="consent-title">{`Let ${app.scope}/${app.name} ${app.version} into “${atom.name}”?`}</h2>
      {changedText ? <Banner tone="info">{changedText}</Banner> : null}
      <p class="consent-copy">{`It may ${app.grants.map(grant => IN_WORDS[grant] ?? grant).join(", ")}, and reach what lies below it.`}</p>
      {parent ? (
        <p class="consent-copy consent-folder-note">{`Allowing in “${parentLabel}” covers everything in that folder, now and later.`}</p>
      ) : null}
      <div class="consent-actions">
        <Button busy={busy === "atom"} disabled={guarded || (busy !== null && busy !== "atom")} onClick={allow(atom.id, "atom")}>
          Allow
        </Button>
        {parent ? (
          <Button
            kind="plain"
            busy={busy === "parent"}
            disabled={guarded || (busy !== null && busy !== "parent")}
            onClick={allow(parent.id, "parent")}
          >
            {`Allow in “${parentLabel}”`}
          </Button>
        ) : null}
        <Button kind="quiet" cancel onClick={close}>
          Don’t allow
        </Button>
      </div>
      {failure ? <Banner tone="failure">{failure}</Banner> : null}
    </Sheet>
  );
}
