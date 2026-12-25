// SH13: the sheet that asks whether an app may into an atom: for the atom, for its parent, or
// not at all. It is the shell's, never the app's frame's.

import { useEffect, useRef, useState } from "preact/hooks";
import { openIn } from "../opening";
import { asking, type App, type AtomSeen } from "../state";
import { Banner, Button } from "../ui/components";
import { Sheet } from "../ui/sheet";
import { asWords } from "../wording";

const IN_WORDS: Record<string, string> = {
  "atom.get": "read it",
  "atom.list": "list what it holds",
  "atom.create": "make atoms in it",
  "atom.edit": "change it",
  "atom.delete": "remove things in it",
};

export function Consent({ app, atom, parent, mode }: { app: App; atom: AtomSeen; parent: AtomSeen | undefined; mode?: "read" | "edit" }) {
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState<"atom" | "parent" | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const close = () => (asking.value = null);
  const allow = (place: string, which: "atom" | "parent") => async () => {
    if (busyRef.current) return;
    const current = asking.value;
    busyRef.current = true;
    setBusy(which);
    setFailure("");
    let failed: string | null = null;
    try {
      failed = await openIn(app, atom, place, mode);
    } finally {
      busyRef.current = false;
    }
    if (!mountedRef.current) return;
    if (failed) {
      setBusy(null);
      setFailure(failed);
      return;
    }
    setBusy(null);
    if (asking.value === current) close();
  };
  return (
    <Sheet
      title={`Let ${asWords(app.name)} into ${atom.name}?`}
      focus="cancel"
      onClose={() => {
        if (!busyRef.current) close();
      }}
    >
      <h2 class="consent-title">{`Let ${app.scope}/${app.name} ${app.version} into “${atom.name}”?`}</h2>
      <p>{`It may ${app.grants.map(grant => IN_WORDS[grant] ?? grant).join(", ")}, and reach what lies below it.`}</p>
      {failure ? <Banner tone="failure">{failure}</Banner> : null}
      <div class="consent-actions">
        <Button busy={busy === "atom"} disabled={busy !== null && busy !== "atom"} onClick={allow(atom.id, "atom")}>
          Allow
        </Button>
        {parent ? (
          <Button kind="plain" busy={busy === "parent"} disabled={busy !== null && busy !== "parent"} onClick={allow(parent.id, "parent")}>
            {`Allow in “${parent.name}”`}
          </Button>
        ) : null}
        <Button kind="quiet" cancel disabled={busy !== null} onClick={close}>
          Don’t allow
        </Button>
      </div>
    </Sheet>
  );
}
