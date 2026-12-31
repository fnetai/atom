// Part 6b (SH4, SH22): lazily loaded modal sheets opened from Home ("New note" and "Connect an agent").
// Keeps sheet imports and CSS URLs out of Home's entry chunk until a person actually clicks a button.

import { useEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { DIRECTORY } from "../kinds";
import { MY_ATOMS } from "../names";
import { chunkFailureMessage, classifyChunkFailure } from "../stale-build";
import { commandSheet, me, notice, pendingOpenMode, type AtomSeen } from "../state";
import { ensureCss } from "../ui/css";
import fieldCss from "../ui/field.css" with { type: "file" };
import formControlsCss from "../ui/form-controls.css" with { type: "file" };
import partsCss from "../ui/parts.css" with { type: "file" };
import sheetCss from "../ui/sheet.css" with { type: "file" };
import agentsCss from "./agents.css" with { type: "file" };
import newFileSheetCss from "./new-file-sheet.css" with { type: "file" };
import proofFieldsCss from "./proof-fields.css" with { type: "file" };

type NewFileComp = typeof import("./new-file-sheet").NewFileSheet;
type AgentSheetsMod = typeof import("./agent-sheets");

let cachedNewFile: NewFileComp | null = null;
let cachedAgentSheets: AgentSheetsMod | null = null;

function useSheetChunk<T>(
  needed: boolean,
  initial: T | null,
  load: () => Promise<T>,
  onClose: () => void,
  onError: (msg: string) => void,
): T | null {
  const [loaded, setLoaded] = useState<T | null>(() => (needed ? initial : null));
  const closeRef = useRef(onClose);
  const errorRef = useRef(onError);
  closeRef.current = onClose;
  errorRef.current = onError;

  useEffect(() => {
    if (!needed) return;
    if (initial !== null) {
      setLoaded(() => initial);
      return;
    }
    let gone = false;
    void load().then(
      mod => {
        if (!gone) setLoaded(() => mod);
      },
      () => {
        if (gone) return;
        void classifyChunkFailure().then(kind => {
          if (gone) return;
          closeRef.current();
          if (kind !== "signed_out" && kind !== "updated") {
            errorRef.current(chunkFailureMessage(kind));
          }
        });
      },
    );
    return () => {
      gone = true;
    };
  }, [needed, initial]);

  return needed ? (initial ?? loaded) : null;
}

export function HomeSheets({
  kind,
  directory,
  onClose,
  onError,
  onAgentCreated,
  notifyAgents = false,
}: {
  kind: "note" | "agent";
  directory: string | null;
  onClose: () => void;
  onError: (msg: string) => void;
  onAgentCreated?: () => void;
  notifyAgents?: boolean;
}) {
  const [revealedKey, setRevealedKey] = useState<{ name: string; token: string } | null>(null);

  const NewFile = useSheetChunk(
    kind === "note" && directory !== null,
    cachedNewFile,
    () => Promise.all([import("./new-file-sheet"), ensureCss(sheetCss, fieldCss, newFileSheetCss)]).then(([m]) => (cachedNewFile = m.NewFileSheet)),
    onClose,
    onError,
  );
  const agentSheets = useSheetChunk(
    kind === "agent",
    cachedAgentSheets,
    () => Promise.all([import("./agent-sheets"), ensureCss(sheetCss, fieldCss, formControlsCss, partsCss, agentsCss, proofFieldsCss)]).then(([m]) => (cachedAgentSheets = m)),
    onClose,
    onError,
  );

  if (kind === "note") {
    if (directory === null || NewFile === null) return null;
    const folder: AtomSeen = { id: directory, name: MY_ATOMS, type: DIRECTORY };
    return (
      <NewFile
        folder={folder}
        title="New note"
        onClose={onClose}
        onCreated={made => {
          pendingOpenMode.value = { id: made.id, mode: "edit", origin: document.activeElement };
          go({ place: "atoms", id: made.id });
        }}
      />
    );
  }

  if (agentSheets === null) return null;
  if (revealedKey !== null) {
    return (
      <agentSheets.AgentKeyRevealSheet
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
    <agentSheets.CreateAgentSheet
      onClose={onClose}
      onCreated={created => {
        if (notifyAgents) agentSheets.bumpAgentsChanged();
        onAgentCreated?.();
        if (created.key !== undefined) {
          setRevealedKey({ name: created.name, token: created.key.token });
        } else {
          onClose();
        }
      }}
    />
  );
}

/** SC7: opens Home's lazy "New note" or "Connect an agent" sheet when chosen from ⌘K. */
export function CommandSheet() {
  const kind = commandSheet.value;
  if (kind === null) return null;
  return (
    <HomeSheets
      kind={kind}
      directory={me.value?.directory ?? null}
      onClose={() => {
        commandSheet.value = null;
      }}
      onError={msg => {
        notice.value = { text: msg, tone: "failure" };
      }}
      notifyAgents
    />
  );
}
