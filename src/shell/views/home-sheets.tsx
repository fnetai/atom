// Part 6b (SH4, SH22): lazily loaded modal sheets opened from Home ("New note" and "Connect an agent").
// Keeps sheet imports and CSS URLs out of Home's entry chunk until a person actually clicks a button.

import { useState } from "preact/hooks";
import type { ComponentProps } from "preact";
import { go } from "../address";
import { DIRECTORY } from "../kinds";
import { lazyPart } from "../lazy-part";
import { MY_ATOMS } from "../names";
import { chunkFailureMessage, classifyChunkFailure } from "../stale-build";
import { pendingOpenMode, type AtomSeen } from "../state";
import type { AgentKeyRevealSheet, CreateAgentSheet } from "./agent-sheets";
import type { NewFileSheet } from "./new-file-sheet";
import fieldCss from "../ui/field.css" with { type: "file" };
import formControlsCss from "../ui/form-controls.css" with { type: "file" };
import sheetCss from "../ui/sheet.css" with { type: "file" };
import agentsCss from "./agents.css" with { type: "file" };
import newFileSheetCss from "./new-file-sheet.css" with { type: "file" };
import proofFieldsCss from "./proof-fields.css" with { type: "file" };

let sheetFail: ((msg: string | null) => void) | null = null;
const handleSheetFail = () => {
  void classifyChunkFailure().then(k => {
    sheetFail?.(k !== "signed_out" && k !== "updated" ? chunkFailureMessage(k) : null);
  });
};

const LazyNewFileSheet = lazyPart<ComponentProps<typeof NewFileSheet>>({
  load: () => import("./new-file-sheet").then(m => m.NewFileSheet),
  styles: [sheetCss, fieldCss, newFileSheetCss],
  mode: "quiet",
  onFail: handleSheetFail,
});

type AgentMod = { CreateAgentSheet: typeof CreateAgentSheet; AgentKeyRevealSheet: typeof AgentKeyRevealSheet };
type LazyAgentProps =
  | { view: "create"; onClose: () => void; onCreated: ComponentProps<typeof CreateAgentSheet>["onCreated"] }
  | { view: "reveal"; agentName: string; keyValue: string; onClose: () => void };

const LazyAgentSheet = lazyPart<LazyAgentProps>({
  load: () =>
    import("./agent-sheets").then(
      (m: AgentMod) =>
        function LoadedAgentSheet(props: LazyAgentProps) {
          if (props.view === "reveal") {
            return <m.AgentKeyRevealSheet agentName={props.agentName} keyValue={props.keyValue} onClose={props.onClose} />;
          }
          return <m.CreateAgentSheet onClose={props.onClose} onCreated={props.onCreated} />;
        },
    ),
  styles: [sheetCss, fieldCss, formControlsCss, agentsCss, proofFieldsCss],
  mode: "quiet",
  onFail: handleSheetFail,
});

export function HomeSheets({
  kind,
  directory,
  onClose,
  onError,
  onAgentCreated,
}: {
  kind: "note" | "agent";
  directory: string | null;
  onClose: () => void;
  onError: (msg: string) => void;
  onAgentCreated: () => void;
}) {
  const [revealedKey, setRevealedKey] = useState<{ name: string; token: string } | null>(null);
  sheetFail = msg => {
    onClose();
    if (msg !== null) onError(msg);
  };

  if (kind === "note") {
    if (directory === null) return null;
    const folder: AtomSeen = { id: directory, name: MY_ATOMS, type: DIRECTORY };
    return (
      <LazyNewFileSheet
        folder={folder}
        title="New note"
        onClose={onClose}
        onCreated={made => {
          pendingOpenMode.value = { id: made.id, mode: "edit" };
          go({ place: "atoms", id: made.id });
        }}
      />
    );
  }

  if (revealedKey !== null) {
    return (
      <LazyAgentSheet
        view="reveal"
        agentName={revealedKey.name}
        keyValue={revealedKey.token}
        onClose={() => {
          setRevealedKey(null);
          onClose();
        }}
      />
    );
  }
  return (
    <LazyAgentSheet
      view="create"
      onClose={onClose}
      onCreated={created => {
        onAgentCreated();
        if (created.key !== undefined) {
          setRevealedKey({ name: created.name, token: created.key.token });
        } else {
          onClose();
        }
      }}
    />
  );
}
