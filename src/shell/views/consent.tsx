// SH13: the sheet that asks whether an app may into an atom: for the atom, for its parent, or
// not at all. It is the shell's, never the app's frame's.

import { useState } from "preact/hooks";
import { openIn } from "../opening";
import { asking, type App, type AtomSeen } from "../state";
import { Button } from "../ui/components";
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
  const close = () => (asking.value = null);
  const allow = (place: string) => async () => {
    close();
    const failed = await openIn(app, atom, place, mode);
    if (failed) setFailure(failed);
  };
  return (
    <Sheet title={`Let ${asWords(app.name)} into ${atom.name}?`} onClose={close}>
      <h2 class="consent-title">{`Let ${app.scope}/${app.name} ${app.version} into “${atom.name}”?`}</h2>
      <p>{`It may ${app.grants.map(grant => IN_WORDS[grant] ?? grant).join(", ")}, and reach what lies below it.`}</p>
      {failure ? <p role="alert">{failure}</p> : null}
      <div class="consent-actions">
        <Button onClick={allow(atom.id)}>Allow</Button>
        {parent ? (
          <Button kind="plain" onClick={allow(parent.id)}>
            {`Allow in “${parent.name}”`}
          </Button>
        ) : null}
        <Button kind="quiet" onClick={close}>
          Don’t allow
        </Button>
      </div>
    </Sheet>
  );
}
