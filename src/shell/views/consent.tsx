// SH13: the sheet that asks whether an app may into an atom: for the atom, for its parent, or
// not at all. It is the shell's, never the app's frame's.

import { useEffect, useRef, useState } from "preact/hooks";
import { cancelOpenings, openIn } from "../opening";
import { asking, type App, type AtomSeen } from "../state";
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

type ConsentPrompt = { app: App; atom: AtomSeen; parent: AtomSeen | undefined; mode?: "read" | "edit" };

function sameConsentPrompt(a: ConsentPrompt, b: ConsentPrompt): boolean {
  if (a.app.id !== b.app.id || a.app.version !== b.app.version || a.atom.id !== b.atom.id) return false;
  if ((a.mode ?? "read") !== (b.mode ?? "read")) return false;
  if (a.app.grants.length !== b.app.grants.length) return false;
  return a.app.grants.every((g, i) => g === b.app.grants[i]);
}

export function Consent({ app, atom, parent, mode }: ConsentPrompt) {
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
  const close = () => {
    if (busyRef.current) cancelOpenings();
    busyRef.current = false;
    asking.value = null;
  };
  const allow = (place: string, which: "atom" | "parent") => async () => {
    if (busyRef.current) return;
    const submitted: ConsentPrompt = { app, atom, parent, mode };
    busyRef.current = true;
    setBusy(which);
    setFailure("");
    let failed: string | null = null;
    try {
      failed = await openIn(app, atom, place, mode);
    } catch {
      failed = said("network.failed");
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
    if (asking.value !== null && sameConsentPrompt(asking.value, submitted)) {
      asking.value = null;
    }
  };
  return (
    <Sheet title={`Let ${asWords(app.name)} into ${atom.name}?`} focus="cancel" onClose={close}>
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
        <Button kind="quiet" cancel onClick={close}>
          Don’t allow
        </Button>
      </div>
    </Sheet>
  );
}
