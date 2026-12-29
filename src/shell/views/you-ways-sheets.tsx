// OW16, A18, A27, A30: lazy-loaded sheets and phone action menu for You › Who you are › Ways to sign in.
// Loaded on demand so `you.tsx`'s static dependency graph stays within the 96 KiB per-route budget (SH4).

import { useState } from "preact/hooks";
import { agentShown } from "../../shared/agent-shown";
import { api } from "../api";
import { ActionMenu, type ActionMenuItem } from "../ui/action-menu";
import { Banner } from "../ui/components";
import { Field } from "../ui/field";
import { Sheet } from "../ui/sheet";
import { createPasskeyResponse, type CreationOptionsJson } from "../webauthn";
import { said } from "../words";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

export interface WaySheetItem {
  id: string;
  kind: "password" | "passkey" | "provider" | "app" | "recovery";
  name?: string | null;
  email?: string | null;
  at?: string | null;
  used?: string | null;
  this?: boolean;
  active?: boolean;
  removable: boolean;
}

export function WayActionMenu({
  way,
  title,
  detail,
  canSetPassword,
  onRename,
  onChangePassword,
  onRemove,
  onClose,
}: {
  way: WaySheetItem;
  title: string;
  detail: string;
  canSetPassword: boolean;
  onRename: (way: WaySheetItem) => void;
  onChangePassword: () => void;
  onRemove: (way: WaySheetItem) => void;
  onClose: () => void;
}) {
  return (
    <ActionMenu
      label={`Actions for ${title}`}
      anchor="phone"
      phoneHeader={{
        title,
        subtitle: detail || undefined,
      }}
      groups={[
        {
          id: "way-actions",
          items: [
            ...(way.kind === "passkey"
              ? [{ id: "rename", label: "Rename", onSelect: () => onRename(way) }]
              : way.kind === "password" && canSetPassword
                ? [{ id: "change-password", label: "Change password", onSelect: onChangePassword }]
                : []),
            ...(way.removable
              ? [{ id: "remove", label: "Remove", danger: true, onSelect: () => onRemove(way) }]
              : []),
          ] as ActionMenuItem[],
        },
      ]}
      onClose={onClose}
    />
  );
}

function remainingWaysSentence(others: readonly WaySheetItem[]): string {
  const usable = others.filter(w => w.active === true);
  if (usable.length === 0) return "";
  const items: Array<{ text: string; count: number }> = [];
  if (usable.some(w => w.kind === "password")) {
    items.push({ text: "your password", count: 1 });
  }
  const passkeyCounts = new Map<string, number>();
  for (const w of usable) {
    if (w.kind !== "passkey") continue;
    const shown = agentShown(w.name || "Passkey");
    passkeyCounts.set(shown, (passkeyCounts.get(shown) ?? 0) + 1);
  }
  for (const [shown, count] of passkeyCounts) {
    items.push({
      text: count > 1 ? `${count} passkeys named “${shown}”` : `“${shown}”`,
      count,
    });
  }
  const providerCounts = new Map<string, number>();
  for (const w of usable) {
    if (w.kind !== "provider") continue;
    const shown = agentShown(w.name || "your sign-in provider");
    providerCounts.set(shown, (providerCounts.get(shown) ?? 0) + 1);
  }
  for (const [shown, count] of providerCounts) {
    items.push({
      text: count > 1 ? `${count} links to ${shown}` : shown,
      count,
    });
  }
  const shown = items.slice(0, 2).map(it => it.text);
  const extra = items.slice(2).reduce((sum, it) => sum + it.count, 0);
  if (shown.length === 1) return `You can still sign in with ${shown[0]}.`;
  if (extra === 0) return `You can still sign in with ${shown[0]} and ${shown[1]}.`;
  return `You can still sign in with ${shown[0]}, ${shown[1]} and ${extra} more.`;
}

export function RemoveWaySheet({
  way,
  detail,
  otherWays,
  onClose,
  onRemoved,
}: {
  way: WaySheetItem;
  detail: string;
  otherWays: readonly WaySheetItem[];
  onClose: () => void;
  onRemoved: () => void;
}) {
  const proof = useProofState();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<ProofIssue | undefined>();
  const [error, setError] = useState("");

  const label =
    way.kind === "password"
      ? "your password"
      : way.kind === "passkey"
        ? `passkey “${agentShown(way.name || "Passkey")}”`
        : agentShown(way.name || "this provider");

  const confirm = async () => {
    setIssue(undefined);
    setError("");
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setIssue({ text: "Confirm it's you before continuing.", target: "general" });
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ removed?: boolean; error?: string }>(`/api/v1/me/ways/${encodeURIComponent(way.id)}`, {
        method: "DELETE",
        body: payload,
      });
      if (res.ok) {
        proof.clear();
        onRemoved();
        return;
      }
      const err = res.data?.error;
      const pi = proofIssueForCode(proof, err, said(err));
      if (pi !== null) {
        proof.clearTicket();
        setIssue(pi);
        return;
      }
      setError(said(err));
    } finally {
      setBusy(false);
    }
  };

  const remainingText = remainingWaysSentence(otherWays);
  const noteText = remainingText ? `${remainingText} Browsers already signed in stay signed in.` : "Browsers already signed in stay signed in.";

  return (
    <Sheet
      title={`Remove ${label}?`}
      under={detail || undefined}
      note={noteText}
      onClose={onClose}
      cancel="Cancel"
      primary={{ label: "Remove", danger: true, busy, onClick: () => void confirm() }}
    >
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setError("");
        }}
      />
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}

export function RenameWaySheet({
  way,
  detail,
  onClose,
  onRenamed,
}: {
  way: WaySheetItem;
  detail: string;
  onClose: () => void;
  onRenamed: (newName: string) => void;
}) {
  const proof = useProofState();
  const [label, setLabel] = useState(() => agentShown(way.name ?? ""));
  const [busy, setBusy] = useState(false);
  const [fieldErr, setFieldErr] = useState("");
  const [issue, setIssue] = useState<ProofIssue | undefined>();
  const [error, setError] = useState("");

  const submit = async () => {
    setFieldErr("");
    setIssue(undefined);
    setError("");
    const trimmed = label.trim();
    if (trimmed === "") {
      setFieldErr("Enter a name.");
      return;
    }
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setIssue({ text: "Confirm it's you before continuing.", target: "general" });
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ id?: string; name?: string; error?: string }>(`/api/v1/me/ways/${encodeURIComponent(way.id)}`, {
        method: "PATCH",
        body: { name: trimmed, ...payload },
      });
      if (res.ok) {
        proof.clear();
        onRenamed(res.data?.name ?? trimmed);
        return;
      }
      const err = res.data?.error;
      if (err === "input.invalid") {
        setFieldErr("Use 1 to 100 visible characters.");
        return;
      }
      const pi = proofIssueForCode(proof, err, said(err));
      if (pi !== null) {
        proof.clearTicket();
        setIssue(pi);
        return;
      }
      setError(said(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Rename"
      under={detail || undefined}
      focus="field"
      onClose={onClose}
      cancel="Cancel"
      primary={{ label: "Rename", busy, onClick: () => void submit() }}
    >
      <Field
        label="Name"
        name="passkey-name"
        maxLength={100}
        value={label}
        error={fieldErr || undefined}
        onInput={e => {
          setLabel((e.target as HTMLInputElement).value);
          setFieldErr("");
        }}
      />
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setError("");
        }}
      />
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}

export function PasswordSheet({
  hasPassword,
  hasOtherSessions,
  onClose,
  onSaved,
}: {
  hasPassword: boolean;
  hasOtherSessions: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const proof = useProofState();
  const [pw, setPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [newPwErr, setNewPwErr] = useState("");
  const [confirmPwErr, setConfirmPwErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<ProofIssue | undefined>();
  const [error, setError] = useState("");
  const [stays, setStays] = useState<{ passkeys: Array<{ id: string; name?: string }>; tokens: Array<{ id: string; name?: string }> } | null>(null);

  const save = async () => {
    setNewPwErr("");
    setConfirmPwErr("");
    setIssue(undefined);
    setError("");
    if ([...pw].length < 10) {
      setNewPwErr("Use at least 10 characters.");
      document.querySelector<HTMLInputElement>('dialog[open] input[name="new-password"]')?.focus();
      return;
    }
    if (pw !== confirmPw) {
      setConfirmPwErr("The passwords don't match.");
      document.querySelector<HTMLInputElement>('dialog[open] input[name="confirm-password"]')?.focus();
      return;
    }
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setIssue({ text: "Confirm it's you before continuing.", target: "general" });
      return;
    }
    setBusy(true);
    try {
      const res = await api<{
        ended?: number;
        passkeys?: Array<{ id: string; name?: string }>;
        tokens?: Array<{ id: string; name?: string }>;
        error?: string;
      }>("/api/v1/me/password", {
        method: "PUT",
        body: { password: pw, ...payload },
      });
      if (res.ok && res.data) {
        proof.clear();
        const pk = res.data.passkeys ?? [];
        const tk = res.data.tokens ?? [];
        if (hasPassword && (pk.length > 0 || tk.length > 0)) {
          setStays({ passkeys: pk, tokens: tk });
          return;
        }
        onSaved();
        return;
      }
      const err = res.data?.error;
      const pi = proofIssueForCode(proof, err, said(err));
      if (pi !== null) {
        proof.clearTicket();
        setIssue(pi);
        return;
      }
      setError(said(err));
    } finally {
      setBusy(false);
    }
  };

  if (stays !== null) {
    return (
      <Sheet
        key="saved"
        title="Password saved"
        onClose={onSaved}
        primary={{ label: "Done", onClick: onSaved }}
      >
        <p class="sheet-words">These can still sign in:</p>
        <ul class="door-list">
          {stays.passkeys.map(p => (
            <li class="door-list-item" key={p.id}>
              <div class="door-list-text">
                <span class="door-list-title"><bdi dir="auto">{agentShown(p.name || "Passkey")}</bdi></span>
                <span class="door-list-detail">Passkey</span>
              </div>
            </li>
          ))}
          {stays.tokens.map(t => (
            <li class="door-list-item" key={t.id}>
              <div class="door-list-text">
                <span class="door-list-title"><bdi dir="auto">{agentShown(t.name || "Key")}</bdi></span>
                <span class="door-list-detail">Key</span>
              </div>
            </li>
          ))}
        </ul>
      </Sheet>
    );
  }

  return (
    <Sheet
      title={hasPassword ? "Change password" : "Set a password"}
      note={hasOtherSessions ? "Saving a password signs out your other browsers." : undefined}
      focus="field"
      onClose={onClose}
      cancel="Cancel"
      primary={{ label: hasPassword ? "Change password" : "Save password", busy, onClick: () => void save() }}
    >
      <Field
        label="New password"
        name="new-password"
        type="password"
        autoComplete="new-password"
        value={pw}
        hint={newPwErr ? undefined : "Use at least 10 characters."}
        error={newPwErr || undefined}
        onInput={e => {
          setPw((e.target as HTMLInputElement).value);
          setNewPwErr("");
        }}
      />
      <Field
        label="Confirm password"
        name="confirm-password"
        type="password"
        autoComplete="new-password"
        value={confirmPw}
        error={confirmPwErr || undefined}
        onInput={e => {
          setConfirmPw((e.target as HTMLInputElement).value);
          setConfirmPwErr("");
        }}
      />
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setError("");
        }}
      />
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}

export function AddPasskeySheet({ onClose, onAdded }: { onClose: () => void; onAdded: (name: string) => void }) {
  const proof = useProofState();
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [fieldErr, setFieldErr] = useState("");
  const [issue, setIssue] = useState<ProofIssue | undefined>();
  const [error, setError] = useState("");

  const add = async () => {
    setFieldErr("");
    setIssue(undefined);
    setError("");
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setIssue({ text: "Confirm it's you before continuing.", target: "general" });
      return;
    }
    const trimmed = label.trim();
    const optBody = trimmed !== "" ? { name: trimmed, ...payload } : payload;
    setBusy(true);
    try {
      const optRes = await api<CreationOptionsJson & { error?: string }>("/api/v1/me/ways/passkey/options", {
        method: "POST",
        body: optBody,
      });
      if (!optRes.ok || optRes.data === null) {
        const err = optRes.data?.error;
        if (err === "input.invalid") {
          setFieldErr("Use 1 to 100 visible characters.");
          return;
        }
        const pi = proofIssueForCode(proof, err, said(err));
        if (pi !== null) {
          proof.clearTicket();
          setIssue(pi);
        } else {
          setError(said(err));
        }
        return;
      }
      let created: Awaited<ReturnType<typeof createPasskeyResponse>>;
      try {
        created = await createPasskeyResponse(optRes.data);
      } catch {
        setError("The passkey wasn't created. Try again.");
        return;
      }
      if (created === null) {
        setError("The passkey wasn't created. Try again.");
        return;
      }
      const saveBody: Record<string, unknown> = { response: created.response };
      if (trimmed !== "") saveBody.name = trimmed;
      if (created.authenticatorAttachment) saveBody.authenticatorAttachment = created.authenticatorAttachment;
      const saveRes = await api<{ id?: string; name?: string; error?: string }>("/api/v1/me/ways/passkey", {
        method: "POST",
        body: saveBody,
      });
      if (!saveRes.ok) {
        setError(said(saveRes.data?.error));
        return;
      }
      proof.clear();
      onAdded(saveRes.data?.name ?? (trimmed || "Passkey"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Add a passkey"
      focus="field"
      onClose={onClose}
      cancel="Cancel"
      primary={{ label: "Create a passkey", busy, onClick: () => void add() }}
    >
      <Field
        label="Name"
        name="passkey-name"
        optional
        maxLength={100}
        hint="Leave it empty to name it after this browser."
        value={label}
        error={fieldErr || undefined}
        onInput={e => {
          setLabel((e.target as HTMLInputElement).value);
          setFieldErr("");
        }}
      />
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setError("");
        }}
      />
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}
