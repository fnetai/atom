// Confirmation sheet for removing a key in You › Keys for programs and You › Agents.
// Danger primary gets focus-on-Cancel and Enter-never-submits automatically from ui/sheet.tsx.

import { useEffect, useRef, useState } from "preact/hooks";
import { plainShown } from "../announce";
import { AGENT_WORDS } from "../agent-words";
import { NETWORK_FAILED } from "../common-words";
import { Banner } from "../ui/components";
import { Sheet } from "../ui/sheet";

export function RemoveKeySheet({
  keyName,
  onClose,
  onConfirm,
}: {
  keyName: string;
  onClose: () => void;
  onConfirm: () => Promise<string | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const displayName = plainShown(keyName);
  const titleNode = displayName ? (
    <>
      Remove key “<bdi dir="auto">{displayName}</bdi>”?
    </>
  ) : (
    "Remove this key?"
  );
  const titleLabel = displayName ? AGENT_WORDS.removeKeyTitle(displayName) : "Remove this key?";

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    let err: string | null = null;
    try {
      err = await onConfirm();
    } catch {
      err = NETWORK_FAILED;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
    if (!mountedRef.current) return;
    if (err !== null) {
      setError(err);
      return;
    }
    onClose();
  };

  return (
    <Sheet
      shown
      title={titleNode}
      label={titleLabel}
      cancel="Cancel"
      primary={{ label: AGENT_WORDS.removeKeyConfirm, danger: true, busy, onClick: () => void confirm() }}
      onClose={onClose}
    >
      <p class="sheet-words">{AGENT_WORDS.removeKeyBody}</p>
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}
