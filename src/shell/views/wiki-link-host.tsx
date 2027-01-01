// GR4, d7: lazily loaded confirmation Sheet ("Create “<Name>”?") and non-shifting bottom status
// for pressable wiki-links inside the built-in Markdown reader.

import { useEffect, useState } from "preact/hooks";
import { go } from "../address";
import { announce, asShown } from "../announce";
import { captureActionPress, loadChangingActions, tell } from "../changing";
import { MY_ATOMS, nameOf } from "../names";
import { focusShownWikiLink } from "../opening-load";
import { me, pendingOpenMode, way } from "../state";
import { Banner } from "../ui/components";
import { sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import {
  pauseWikiLinkStatus,
  wikiLinkOffer,
  wikiLinkStatus,
  type WikiLinkOfferState,
} from "../wiki-link-ui";

function wikiDisplayName(name: string): string {
  return name.toLowerCase().endsWith(".md") && name.length > 3 ? name.slice(0, -3) : name;
}

function wikiFileName(name: string): string {
  return name.toLowerCase().endsWith(".md") ? name : `${name}.md`;
}

function WikiLinkCreateSheet({ offer }: { offer: WikiLinkOfferState }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(false);
  const [finalError, setFinalError] = useState(false);

  useEffect(() => {
    setBusy(false);
    setError(null);
    setRetry(false);
    setFinalError(false);
  }, [offer.atomId, offer.parentId, offer.key, offer.name]);

  const folder = way.value.find(a => a.id === offer.parentId);
  const folderName =
    folder !== undefined
      ? nameOf(folder)
      : offer.parentId === me.value?.directory
        ? MY_ATOMS
        : null;
  const displayName = wikiDisplayName(offer.name);
  const fileName = wikiFileName(offer.name);

  const closeAndRestoreFocus = () => {
    if (busy) return;
    wikiLinkOffer.value = null;
    setTimeout(() => focusShownWikiLink(), 0);
  };

  const create = async () => {
    if (busy || finalError) return;
    const press = captureActionPress();
    setBusy(true);
    setError(null);
    const loaded = await loadChangingActions({ press });
    if ("updated" in loaded || "signedOut" in loaded || !press.still()) {
      setBusy(false);
      if ("updated" in loaded || "signedOut" in loaded) wikiLinkOffer.value = null;
      return;
    }
    if ("failed" in loaded) {
      setBusy(false);
      setRetry(loaded.failed.retry === true);
      setError(loaded.failed.text);
      return;
    }
    const made = await loaded.makeFile(
      { id: offer.parentId, name: folderName ?? "", type: "atom.folder" },
      fileName,
    );
    if (!press.still()) {
      setBusy(false);
      return;
    }
    setBusy(false);
    if ("failed" in made) {
      if (made.failed.taken) {
        setError("Something there already has that name.");
        setRetry(false);
        setFinalError(true);
        return;
      }
      setError(made.failed.text);
      setRetry(made.failed.retry === true);
      setFinalError(made.failed.final === true);
      return;
    }
    tell({ kind: "made", atom: made.atom, parent: offer.parentId });
    announce(`“${asShown(nameOf(made.atom))}” was created.`);
    wikiLinkOffer.value = null;
    pendingOpenMode.value = { id: made.atom.id, mode: "edit", origin: null };
    go({ place: "atoms", id: made.atom.id });
  };

  return (
    <Sheet
      title={`Create “${asShown(displayName)}”?`}
      under={folderName !== null ? `In “${asShown(folderName)}”` : undefined}
      cancel={finalError ? "OK" : "Cancel"}
      primary={
        finalError
          ? undefined
          : { label: retry ? "Try again" : "Create", busy, onClick: () => void create() }
      }
      onClose={closeAndRestoreFocus}
    >
      <p class="sheet-words">Creates a new note and opens it in Edit.</p>
      {error !== null ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}

export function WikiLinkHost() {
  const offer = wikiLinkOffer.value;
  const status = wikiLinkStatus.value;

  if (offer !== null) {
    return <WikiLinkCreateSheet offer={offer} />;
  }

  if (status === null) return null;

  return (
    <div
      class={sideBar.value ? "bin-toast wiki-link-status" : "bin-toast phone wiki-link-status"}
      data-wiki-status="1"
      role="status"
      aria-live="off"
      onMouseEnter={() => pauseWikiLinkStatus(true)}
      onMouseLeave={() => pauseWikiLinkStatus(false)}
    >
      <span class="bin-toast-text">
        <bdi dir="auto">{status.text}</bdi>
      </span>
    </div>
  );
}
