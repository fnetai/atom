// OW10, OW11, OW13 to OW15: `/approve` door — lets the signed-in owner approve or deny
// a CLI or agent request in the browser with an 8-character code and A27 proof.

import { useEffect, useState } from "preact/hooks";
import { asShown } from "../announce";
import { api } from "../api";
import { clearApproveId, getApproveId } from "../door-token";
import { Banner, Button, Section, Waiting } from "../ui/components";
import { Door } from "../ui/door";
import { Field } from "../ui/field";
import { locale } from "../when";
import { saidWhenInSentence } from "../when-fully";
import { DOOR_WORDS, permissionWords, said, whereAvioosRuns } from "../words";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

interface ApprovalInfo {
  id: string;
  kind: "login" | "key" | "key_list" | "key_revoke" | "agent";
  name: string | null;
  description?: string | null;
  permissions: string[];
  atoms: Array<{ id: string; name?: string }> | null;
  days: number;
  source: "socket" | "loopback_tcp" | "same_network" | "other_network";
  platform?: string;
  local?: boolean;
  at: string;
  until: string;
  ends: string;
  state: "pending" | "approved" | "denied" | "ended";
  token_id?: string;
}

function commandNameFor(kind: ApprovalInfo["kind"]): string {
  if (kind === "login") return "avioos login";
  if (kind === "key") return "avioos key create";
  if (kind === "key_list") return "avioos key list";
  if (kind === "agent") return "avioos agent create";
  return "avioos key revoke";
}

function titleFor(info: ApprovalInfo): string {
  if (info.kind === "login") return DOOR_WORDS.approveLoginTitle;
  if (info.kind === "key") return DOOR_WORDS.approveKeyTitle(info.name ? asShown(info.name) : "this program");
  if (info.kind === "key_list") return DOOR_WORDS.approveKeyListTitle;
  if (info.kind === "agent") return DOOR_WORDS.approveAgentTitle(info.name ? asShown(info.name) : "this agent");
  return DOOR_WORDS.approveKeyRevokeTitle(info.name ? asShown(info.name) : info.token_id ? asShown(info.token_id) : "this key");
}

function formatExpiryDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

export function Approve() {
  const [info, setInfo] = useState<ApprovalInfo | null>(null);
  const [missing, setMissing] = useState(false);
  const [verify, setVerify] = useState("");
  const [codeError, setCodeError] = useState("");
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [generalError, setGeneralError] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<"allowed" | "denied" | "ended" | null>(null);
  const proof = useProofState();

  useEffect(() => {
    const id = getApproveId();
    if (!id) {
      setMissing(true);
      return;
    }
    let gone = false;
    void api<ApprovalInfo>(`/api/v1/approvals/${encodeURIComponent(id)}`).then(res => {
      if (gone) return;
      if (!res.ok || res.data === null) {
        setMissing(true);
        return;
      }
      setInfo(res.data);
      if (res.data.state !== "pending") {
        clearApproveId();
        setOutcome(res.data.state === "denied" ? "denied" : res.data.state === "approved" ? "allowed" : "ended");
      }
    });
    return () => {
      gone = true;
    };
  }, []);

  if (missing) {
    return <Door title={DOOR_WORDS.approveExpired("the command")} />;
  }
  if (info === null) return <Waiting />;

  const command = commandNameFor(info.kind);

  if (outcome === "allowed") {
    return <Door title={DOOR_WORDS.approveDone} />;
  }
  if (outcome === "denied") {
    return <Door title={DOOR_WORDS.approveDenied} />;
  }
  if (outcome === "ended") {
    return <Door title={DOOR_WORDS.approveExpired(command)} />;
  }

  const when = saidWhenInSentence(info.at);
  const where = whereAvioosRuns(info.platform, info.local ?? false);
  const sourceLine =
    info.source === "socket"
      ? DOOR_WORDS.approveSourceSocket(where, when)
      : info.source === "same_network"
        ? DOOR_WORDS.approveSourceSameNetwork(when)
        : info.source === "other_network"
          ? DOOR_WORDS.approveSourceOtherNetwork(when)
          : DOOR_WORDS.approveSourceUnknown;

  const submitAllow = async (event: Event) => {
    event.preventDefault();
    setCodeError("");
    setProofIssue(undefined);
    setGeneralError("");

    const trimmed = verify.trim();
    if (trimmed === "") {
      setCodeError(DOOR_WORDS.approveWrongCode);
      return;
    }
    const missingProof = proof.missingIssue();
    if (missingProof !== null) {
      setProofIssue(missingProof);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setProofIssue({ text: DOOR_WORDS.approveConfirmYou, target: "general" });
      return;
    }

    setBusy(true);
    try {
      const res = await api<{ allowed?: boolean; error?: string }>(`/api/v1/approvals/${encodeURIComponent(info.id)}/allow`, {
        method: "POST",
        body: { verify: trimmed, ...payload },
      });
      if (res.ok) {
        clearApproveId();
        proof.clear();
        setOutcome("allowed");
        return;
      }
      const err = res.data?.error;
      if (err === "approval.wrong_code") {
        setCodeError(DOOR_WORDS.approveWrongCode);
        return;
      }
      if (err === "approval.ended") {
        clearApproveId();
        setOutcome("ended");
        return;
      }
      const pi = proofIssueForCode(proof, err, said(err));
      if (pi !== null) {
        proof.clearTicket();
        setProofIssue(pi);
        return;
      }
      setGeneralError(said(err));
    } finally {
      setBusy(false);
    }
  };

  const submitDeny = async () => {
    setBusy(true);
    setGeneralError("");
    try {
      await api(`/api/v1/approvals/${encodeURIComponent(info.id)}/deny`, { method: "POST", body: {} });
      clearApproveId();
      proof.clear();
      setOutcome("denied");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Door title={titleFor(info)} lead={sourceLine}>
      {info.source !== "socket" ? <Banner tone="info">{DOOR_WORDS.approveOffSocketBanner}</Banner> : null}
      <form onSubmit={e => void submitAllow(e)}>
        <Field
          label={DOOR_WORDS.approveCodeLabel}
          name="verify"
          hint={DOOR_WORDS.approveCodeHint(command)}
          autoComplete="off"
          autoCapitalize="characters"
          spellcheck={false}
          value={verify}
          error={codeError || undefined}
          onInput={e => {
            setVerify((e.target as HTMLInputElement).value);
            setCodeError("");
          }}
          required
        />

        {info.kind === "login" || info.kind === "key" ? (
          <Section id="approve-perms" title={DOOR_WORDS.approveSectionTitle}>
            <ul class="door-perm-list" aria-labelledby="approve-perms">
              {info.permissions.map(p => (
                <li class="door-perm-row" key={p}>
                  {permissionWords(p)}
                </li>
              ))}
              {info.atoms && info.atoms.length > 0 ? (
                <li class="door-perm-row">
                  {DOOR_WORDS.approveOnlyIn(info.atoms.map(a => (a.name ? asShown(a.name) : DOOR_WORDS.approveSelectedItem)).join(", "))}
                </li>
              ) : null}
            </ul>
            <p class="door-section-foot">{DOOR_WORDS.approveNotAnAgent}</p>
            <p class="door-section-foot">{DOOR_WORDS.approveCantSignIn}</p>
            <p class="door-section-foot">{DOOR_WORDS.approveWorksUntil(formatExpiryDate(info.ends))}</p>
          </Section>
        ) : null}

        {info.kind === "agent" && info.description ? (
          <p class="door-agent-desc">What it says about itself: {asShown(info.description)}</p>
        ) : null}

        {info.kind === "agent" ? (
          <Section id="approve-perms" title={DOOR_WORDS.approveAgentSectionTitle}>
            <ul class="door-perm-list" aria-labelledby="approve-perms">
              {info.permissions.map(p => (
                <li class="door-perm-row" key={p}>
                  {permissionWords(p)}
                </li>
              ))}
              {info.atoms && info.atoms.length > 0 ? (
                <li class="door-perm-row">
                  {DOOR_WORDS.approveOnlyIn(info.atoms.map(a => (a.name ? asShown(a.name) : DOOR_WORDS.approveSelectedItem)).join(", "))}
                </li>
              ) : null}
            </ul>
            <p class="door-section-foot">{DOOR_WORDS.approveAgentAsksFirst}</p>
            <p class="door-section-foot">{DOOR_WORDS.approveCantSignIn}</p>
            <p class="door-section-foot">{DOOR_WORDS.approveAgentWorksUntil(formatExpiryDate(info.ends))}</p>
          </Section>
        ) : null}

        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setGeneralError("");
          }}
        />

        {generalError ? (
          <p class="door-error" role="alert">
            {generalError}
          </p>
        ) : null}

        <div class="door-actions">
          <Button type="submit" busy={busy}>
            {DOOR_WORDS.approveAllow}
          </Button>
          <Button kind="plain" disabled={busy} onClick={() => void submitDeny()}>
            {DOOR_WORDS.approveDeny}
          </Button>
        </div>
      </form>
    </Door>
  );
}
