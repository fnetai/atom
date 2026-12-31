// DI9, DI10: lazy modal sheet showing what changed (strictly as plain text) and applying an update
// with A27 proof (or Homebrew upgrade command when managed by Homebrew). Loaded only on a press
// from Settings or Atoms Columns so You never carries `sheet.tsx`, `proof-fields.tsx`, or `vault-data.ts` (SH4).

import { useEffect, useRef, useState } from "preact/hooks";
import { api, type Answer } from "../api";
import { FRESHNESS_NOTICE_TEXT } from "../update-data";
import type { ProofPayload } from "../vault-data";
import { Banner } from "../ui/components";
import { Sheet } from "../ui/sheet";
import { said } from "../words";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

export function postSystemUpdate(proof: ProofPayload): Promise<Answer<{ updated: boolean; from: string; to: string }>> {
  return api("/api/v1/system/update", { method: "POST", body: proof });
}

/** DI9, DI10: modal sheet showing what changed (strictly as plain text) and applying an update with A27 proof. */
export function UpdateSheet({
  available,
  notice,
  managed,
  onClose,
}: {
  available: { version: string; channel: string; changes: string };
  notice?: "release.expired" | "system.too_old";
  managed?: "homebrew";
  onClose: () => void;
}) {
  if (managed === "homebrew") {
    return (
      <Sheet title={`avioos ${available.version} is out`} focus="cancel" cancel="Close" onClose={onClose}>
        {available.changes.trim() !== "" ? <p class="update-changes">{available.changes}</p> : null}
        {notice === "release.expired" ? <Banner tone="info">{FRESHNESS_NOTICE_TEXT}</Banner> : null}
        <Banner tone="info">{said("update.homebrew")}</Banner>
      </Sheet>
    );
  }
  return <ApplyUpdateSheet available={available} notice={notice} onClose={onClose} />;
}

function ApplyUpdateSheet({
  available,
  notice,
  onClose,
}: {
  available: { version: string; channel: string; changes: string };
  notice?: "release.expired" | "system.too_old";
  onClose: () => void;
}) {
  const proof = useProofState();
  const mounted = useRef(true);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [issue, setIssue] = useState<ProofIssue | undefined>(undefined);
  const [formErr, setFormErr] = useState<string | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // UX4, MK12: when completion removes the primary button, move keyboard focus cleanly to Close.
  useEffect(() => {
    if (done === null) return;
    setTimeout(() => {
      document.querySelector<HTMLElement>("dialog[open] .sheet-cancel")?.focus();
    });
  }, [done]);

  const submit = async () => {
    if (busy || done !== null) return;
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) return;
    setBusy(true);
    setIssue(undefined);
    setFormErr(undefined);
    const res = await postSystemUpdate(payload);
    if (!mounted.current) return;
    setBusy(false);
    if (res.ok) {
      proof.clear();
      setDone(
        res.data?.updated === false
          ? "avioos is already up to date."
          : `Updating to avioos ${available.version}. avioos is restarting.`,
      );
      return;
    }
    if (res.status > 0 && payload.proof !== undefined) proof.clearTicket();
    const errBody = res.data as { error?: string; message?: string } | null;
    const code = res.status === 0 ? "network.failed" : errBody?.error;
    const text = code === "system.unsupported" && typeof errBody?.message === "string" ? errBody.message : said(code);
    const pErr = proofIssueForCode(proof, code, text);
    if (pErr !== null) setIssue(pErr);
    else setFormErr(text);
  };

  return (
    <Sheet
      title={`Update to avioos ${available.version}`}
      focus="cancel"
      cancel={done !== null ? "Close" : "Cancel"}
      primary={done !== null ? undefined : { label: busy ? "Updating…" : `Update to ${available.version}`, onClick: () => void submit(), busy }}
      onClose={() => {
        proof.clear();
        onClose();
      }}
    >
      {available.changes.trim() !== "" ? <p class="update-changes">{available.changes}</p> : null}
      {notice === "release.expired" ? <Banner tone="info">{FRESHNESS_NOTICE_TEXT}</Banner> : null}
      {done !== null ? (
        <Banner tone="info">{done}</Banner>
      ) : (
        <>
          {formErr !== undefined ? <Banner tone="failure">{formErr}</Banner> : null}
          <ProofFields
            state={proof}
            issue={issue}
            disabled={busy}
            onClearError={() => {
              setIssue(undefined);
              setFormErr(undefined);
            }}
          />
        </>
      )}
    </Sheet>
  );
}
