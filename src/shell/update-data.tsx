// DI9, DI10: update availability check (`GET /api/v1/system/update`, passive) and one-step update
// sheet (`POST /api/v1/system/update`, with A27 proof) for administrators in System and You's foot.
// Lazily loaded only by Atoms and You (SH4: zero bytes in Home).

import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { onSignOutClean } from "./announce";
import { api, type Answer } from "./api";
import { me, updateDot } from "./state";
import type { ProofPayload } from "./vault-data";
import { Banner } from "./ui/components";
import { Sheet } from "./ui/sheet";
import { said } from "./words";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./views/proof-fields";

export interface SystemUpdateInfo {
  current?: string;
  can_update?: boolean;
  available?: { version: string; channel: string; changes: string } | null;
  checked_at?: string | null;
  updates_off?: boolean;
  notice?: "release.expired" | "system.too_old";
  message?: string;
  managed?: "homebrew";
}

export type UpdateLoadState = {
  status: "loading" | "loaded" | "failed";
  data: SystemUpdateInfo | null;
};

/** DI7, UX6: shell sentence-case wording for freshness lapse notice. */
export const FRESHNESS_NOTICE_TEXT = "Cannot tell whether up to date.";

const cachedUpdate = signal<SystemUpdateInfo | null>(null);
const cachedStatus = signal<"idle" | "loading" | "loaded" | "failed">("idle");
const updateAttempt = signal(0);
let cachedForUser: string | null = null;
let cachedDenied = false;

onSignOutClean(() => {
  cachedUpdate.value = null;
  cachedStatus.value = "idle";
  updateAttempt.value = 0;
  cachedForUser = null;
  cachedDenied = false;
  updateDot.value = false;
});

export function retrySystemUpdate(): void {
  cachedDenied = false;
  cachedStatus.value = "loading";
  updateAttempt.value++;
}

export function fetchSystemUpdate(signal?: AbortSignal): Promise<Answer<SystemUpdateInfo>> {
  return api<SystemUpdateInfo>("/api/v1/system/update", { passive: true, signal });
}

export function postSystemUpdate(proof: ProofPayload): Promise<Answer<{ updated: boolean; from: string; to: string }>> {
  return api("/api/v1/system/update", { method: "POST", body: proof });
}

/** Hook returning cached update state (version for everyone, update details & quiet dot for administrators). */
export function useSystemUpdateState(enabled = true): UpdateLoadState {
  const userId = me.value?.id ?? null;
  const isAdmin = me.value?.admin === true;
  const attempt = updateAttempt.value;

  useEffect(() => {
    if (userId === null) {
      cachedUpdate.value = null;
      cachedStatus.value = "idle";
      cachedForUser = null;
      cachedDenied = false;
      updateDot.value = false;
      return;
    }
    if (!enabled) return;
    if (cachedForUser === userId && (cachedDenied || cachedStatus.value === "loaded")) return;
    cachedStatus.value = "loading";
    const ctrl = new AbortController();
    void fetchSystemUpdate(ctrl.signal).then(res => {
      if (ctrl.signal.aborted || me.value?.id !== userId) return;
      cachedForUser = userId;
      if (res.ok && res.data !== null) {
        cachedDenied = false;
        cachedUpdate.value = res.data;
        cachedStatus.value = "loaded";
        updateDot.value = isAdmin && res.data.available !== null && res.data.available !== undefined;
      } else {
        if (res.status === 403) cachedDenied = true;
        cachedUpdate.value = null;
        cachedStatus.value = res.status === 403 ? "loaded" : "failed";
        updateDot.value = false;
      }
    });
    return () => ctrl.abort();
  }, [userId, isAdmin, enabled, attempt]);

  // Subscribe before the early return so the first render for a user updates when the answer arrives.
  const status = cachedStatus.value;
  const data = cachedUpdate.value;
  if (userId === null || cachedForUser !== userId) {
    return { status: enabled ? "loading" : "loaded", data: null };
  }
  return {
    status: status === "failed" ? "failed" : status === "loaded" ? "loaded" : "loading",
    data,
  };
}

/** Hook returning cached update availability (null while loading or when unavailable). */
export function useSystemUpdate(enabled = true): SystemUpdateInfo | null {
  return useSystemUpdateState(enabled).data;
}

/** DI9, DI10: modal sheet showing what changed (strictly as plain text) and applying an update with A27 proof (or Homebrew upgrade command when managed by Homebrew). */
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
