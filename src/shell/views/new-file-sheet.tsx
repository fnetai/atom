// MK3, FL12: New file sheet — filled with "Untitled.md" with "Untitled" selected, live kind sentence
// driven by `inferredFileKindWords` (same function MCP file tools use), and handed off to `onCreated`.
// Kept in its own tiny module so Home can lazy-load it without pulling the full Atoms store (SH4).

import { useLayoutEffect, useState } from "preact/hooks";
import { inferredFileKindWords } from "../../shared/file-type";
import { announce, asShown, captureActionPress, loadChangingActions, tell } from "../changing";
import { nameWrong } from "../changing-names";
import { nameOf } from "../names";
import type { AtomSeen } from "../state";
import { Field } from "../ui/field";
import { Sheet } from "../ui/sheet";

export function NewFileSheet({
  folder,
  title = "New file",
  onClose,
  onCreated,
}: {
  folder: AtomSeen;
  title?: string;
  onClose: () => void;
  onCreated: (atom: AtomSeen) => void;
}) {
  const [name, setName] = useState("Untitled.md");
  const [wrong, setWrong] = useState<string | undefined>();
  const [retry, setRetry] = useState(false);
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    const input = document.querySelector<HTMLInputElement>("dialog[open] input");
    if (input !== null) {
      input.focus();
      const dot = input.value.lastIndexOf(".");
      input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
    }
  }, []);

  const kindLabel = inferredFileKindWords(name);

  const create = async () => {
    if (busy) return;
    const problem = nameWrong(name);
    if (problem !== null) {
      setWrong(problem);
      setTimeout(() => document.querySelector<HTMLInputElement>("dialog[open] input")?.focus());
      return;
    }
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
      setWrong(loaded.failed.text);
      setTimeout(() => document.querySelector<HTMLInputElement>("dialog[open] input")?.focus());
      return;
    }
    const made = await loaded.makeFile(folder, name);
    if (!press.still()) {
      setBusy(false);
      return;
    }
    setBusy(false);
    setRetry("failed" in made && made.failed.retry === true);
    if ("failed" in made) {
      setWrong(made.failed.text);
      setTimeout(() => document.querySelector<HTMLInputElement>("dialog[open] input")?.focus());
      return;
    }
    tell({ kind: "made", atom: made.atom, parent: folder.id });
    announce(`“${asShown(nameOf(made.atom))}” was created.`);
    onClose();
    onCreated(made.atom);
  };

  return (
    <Sheet
      title={title}
      shown
      under={`In “${asShown(nameOf(folder))}”`}
      cancel="Cancel"
      focus="field"
      primary={{ label: retry ? "Try again" : "Create", onClick: () => void create(), busy }}
      onClose={onClose}
    >
      <Field
        label="Name"
        value={name}
        error={wrong}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellcheck={false}
        enterKeyHint="done"
        onInput={ev => {
          setName((ev.target as HTMLInputElement).value);
          setWrong(undefined);
        }}
      />
      <p class="new-file-kind" role="status" aria-live="polite">
        {`${kindLabel} file`}
      </p>
    </Sheet>
  );
}
