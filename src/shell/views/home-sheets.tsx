// Part 6b (SH4): lazily loaded modal sheets opened from Home ("New note" and "Connect an agent").
// Keeps sheet imports and CSS URLs out of Home's entry chunk until a person actually clicks a button.

import { useEffect, useState } from "preact/hooks";
import { go } from "../address";
import { NETWORK_FAILED } from "../common-words";
import { chunkFailureMessage, classifyChunkFailure } from "../stale-build";
import { DIRECTORY } from "../kinds";
import { MY_ATOMS } from "../names";
import { pendingOpenMode, type AtomSeen } from "../state";
import { ensureCss } from "../ui/css";
import fieldCss from "../ui/field.css" with { type: "file" };
import formControlsCss from "../ui/form-controls.css" with { type: "file" };
import sheetCss from "../ui/sheet.css" with { type: "file" };
import agentsCss from "./agents.css" with { type: "file" };
import newFileSheetCss from "./new-file-sheet.css" with { type: "file" };
import proofFieldsCss from "./proof-fields.css" with { type: "file" };

type NewFileComp = typeof import("./new-file-sheet").NewFileSheet;
type AgentSheetsMod = typeof import("./agent-sheets");

let cachedNewFile: NewFileComp | null = null;
let cachedAgentSheets: AgentSheetsMod | null = null;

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
  const [NewFileView, setNewFileView] = useState<NewFileComp | null>(() => cachedNewFile);
  const [agentSheets, setAgentSheets] = useState<AgentSheetsMod | null>(() => cachedAgentSheets);
  const [revealedKey, setRevealedKey] = useState<{ name: string; token: string } | null>(null);

  useEffect(() => {
    let gone = false;
    if (kind === "note") {
      if (cachedNewFile !== null) {
        if (NewFileView === null) setNewFileView(() => cachedNewFile);
        return;
      }
      void Promise.all([import("./new-file-sheet"), ensureCss(sheetCss, fieldCss, newFileSheetCss)]).then(
        ([mod]) => {
          cachedNewFile = mod.NewFileSheet;
          if (!gone) setNewFileView(() => mod.NewFileSheet);
        },
        () => {
          void classifyChunkFailure().then(k => {
            if (!gone && k !== "signed_out") {
              onClose();
              onError(chunkFailureMessage(k));
            }
          });
        },
      );
      return () => {
        gone = true;
      };
    }

    if (cachedAgentSheets !== null) {
      if (agentSheets === null) setAgentSheets(cachedAgentSheets);
      return;
    }
    void Promise.all([import("./agent-sheets"), ensureCss(sheetCss, fieldCss, formControlsCss, agentsCss, proofFieldsCss)]).then(
      ([mod]) => {
        cachedAgentSheets = mod;
        if (!gone) setAgentSheets(mod);
      },
      () => {
        if (!gone) {
          onClose();
          onError(NETWORK_FAILED);
        }
      },
    );
    return () => {
      gone = true;
    };
  }, [kind]);

  if (kind === "note") {
    if (directory === null || NewFileView === null) return null;
    const folder: AtomSeen = { id: directory, name: MY_ATOMS, type: DIRECTORY };
    return (
      <NewFileView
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
