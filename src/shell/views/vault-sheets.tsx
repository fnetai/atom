// VT9, VT11, VT17: Modal sheets for Vault, lazily loaded on first open so Vault stays well within SH4.

import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { announce, asShown, plainShown } from "../announce";
import { api } from "../api";
import { remoteSignOut } from "../session";
import { finding } from "../state";
import { AlertIcon, Banner, Button, Waiting } from "../ui/components";
import { Field } from "../ui/field";
import { PickerField } from "../ui/form-controls";
import { Sheet } from "../ui/sheet";
import {
  deleteVaultSecret,
  deleteVaultVersion,
  getRegistryVersionRuns,
  isShortForLeakGuard,
  listVaultTargets,
  putRegistryVersionRuns,
  putVaultSecret,
  revealVaultVersion,
  secretDescriptionWrong,
  secretNameWrong,
  secretValueWrong,
  vaultErrorCode,
  vaultFailureText,
  type PutSecretResult,
  type RevealVersionResult,
  type VaultBinding,
  type VaultSecret,
  type VaultTarget,
} from "../vault-data";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

/** MK4: focuses the first invalid field inside the open dialog. */
function focusField(id: string): void {
  setTimeout(() => document.querySelector<HTMLElement>(`dialog[open] #${id}`)?.focus());
}

/**
 * VT9, VT8: multiline secret value field whose text is hidden until "Show" is pressed.
 * Never `type="password"`, carries `autocomplete="off"`, `spellcheck="false"`,
 * `autocorrect="off"`, and `autocapitalize="off"`. Never stored outside local component state.
 */
function SecretValueField({
  value,
  onChange,
  error,
  disabled,
  textareaRef,
}: {
  value: string;
  onChange: (next: string) => void;
  error?: string;
  disabled?: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [shown, setShown] = useState(false);
  const shortVal = isShortForLeakGuard(value);
  const descIds = ["vault-value-hint", error ? "vault-value-error" : null].filter(Boolean).join(" ");

  return (
    <div class="field">
      <div class="vault-value-head">
        <label class="field-label" for="vault-secret-value">
          Value
        </label>
        <button
          type="button"
          class="vault-toggle-btn"
          aria-pressed={shown ? "true" : "false"}
          disabled={disabled}
          onClick={() => setShown(prev => !prev)}
        >
          {shown ? "Hide" : "Show"}
        </button>
      </div>
      <textarea
        ref={textareaRef}
        id="vault-secret-value"
        class={shown ? "vault-value" : "vault-value masked"}
        data-masked={shown ? "false" : "true"}
        value={value}
        rows={4}
        autoComplete="off"
        spellcheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        disabled={disabled}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={descIds}
        onInput={event => onChange((event.target as HTMLTextAreaElement).value)}
      />
      <span class="field-hint" id="vault-value-hint">
        {shortVal
          ? "This value has fewer than 8 characters, so avioos’s output leak guard will not scan for it."
          : "Kept sealed. Revealing later requires confirming your identity and is recorded. Values under 8 characters are not checked by the output leak guard."}
      </span>
      <span class="field-error" id="vault-value-error" role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : null}
      </span>
    </div>
  );
}

/** VT9, VT11: New secret sheet (`PUT /api/v1/vault/:name`). Empties state and DOM textarea when closed. */
export function NewSecretSheet({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: (saved: PutSecretResult) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [value, setValue] = useState("");
  const [nameErr, setNameErr] = useState<string | undefined>();
  const [descErr, setDescErr] = useState<string | undefined>();
  const [valErr, setValErr] = useState<string | undefined>();
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  const proof = useProofState();

  const clearAll = () => {
    if (textareaRef.current !== null) textareaRef.current.value = "";
    setValue("");
    proof.clear();
  };

  useLayoutEffect(() => {
    mounted.current = true;
    const el = textareaRef.current;
    return () => {
      mounted.current = false;
      if (el !== null) el.value = "";
      clearAll();
    };
  }, []);

  const closeClean = () => {
    clearAll();
    onClose();
  };

  const submit = async () => {
    const cleanName = name.trim();
    const nErr = secretNameWrong(cleanName);
    const dErr = secretDescriptionWrong(description);
    const vErr = secretValueWrong(value);
    const pIssue = proof.missingIssue();
    setNameErr(nErr ?? undefined);
    setDescErr(dErr ?? undefined);
    setValErr(vErr ?? undefined);
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (nErr) return focusField("vault-secret-name");
    if (dErr) return focusField("vault-secret-desc");
    if (vErr) return focusField("vault-secret-value");
    if (pIssue) {
      if (pIssue.target === "password") focusField("vault-proof-password");
      else if (pIssue.target === "code") focusField("vault-proof-code");
      return;
    }

    const auth = proof.payload();
    if (auth === null) return;
    setBusy(true);
    const res = await putVaultSecret(cleanName, {
      value,
      ...(description !== "" ? { description } : {}),
      ...auth,
    });
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      // Single-use passkey proof ticket is consumed server-side before later checks.
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      setRetry(res.status === 0);
      const code = vaultErrorCode(res);
      const text = vaultFailureText(res);
      const pErr = proofIssueForCode(proof, code, text);
      if (pErr !== null) setProofIssue(pErr);
      else setFormErr(text);
      return;
    }
    const saved = res.data;
    clearAll();
    announce(`Secret “${asShown(cleanName)}” was saved.`);
    onClose();
    onSaved(saved);
  };

  return (
    <Sheet
      title="New secret"
      cancel="Cancel"
      focus="field"
      primary={{ label: retry ? "Try again" : "Save secret", onClick: () => void submit(), busy }}
      onClose={closeClean}
    >
      <div class="vault-sheet-fields">
        {formErr ? (
          <p class="vault-sheet-error" role="alert">
            {formErr}
          </p>
        ) : null}
        <Field
          label="Name"
          id="vault-secret-name"
          value={name}
          error={nameErr}
          hint="Lowercase letters, digits, dots, hyphens, or underscores."
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellcheck={false}
          disabled={busy}
          onInput={event => {
            setName((event.target as HTMLInputElement).value);
            setNameErr(undefined);
            setFormErr(undefined);
          }}
        />
        <Field
          label="Description"
          id="vault-secret-desc"
          optional
          value={description}
          error={descErr}
          autoComplete="off"
          disabled={busy}
          onInput={event => {
            setDescription((event.target as HTMLInputElement).value);
            setDescErr(undefined);
            setFormErr(undefined);
          }}
        />
        <SecretValueField
          textareaRef={textareaRef}
          value={value}
          error={valErr}
          disabled={busy}
          onChange={next => {
            setValue(next);
            setValErr(undefined);
            setFormErr(undefined);
          }}
        />
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}

/** VT9, VT11: New version (rotation) sheet (`PUT /api/v1/vault/:name`). Empties state and DOM textarea when closed. */
export function NewVersionSheet({
  secret,
  onClose,
  onSaved,
}: {
  secret: VaultSecret;
  onClose: () => void;
  onSaved: (saved: PutSecretResult) => void;
}) {
  const [description, setDescription] = useState(secret.description);
  const [value, setValue] = useState("");
  const [descErr, setDescErr] = useState<string | undefined>();
  const [valErr, setValErr] = useState<string | undefined>();
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  const proof = useProofState();

  const clearAll = () => {
    if (textareaRef.current !== null) textareaRef.current.value = "";
    setValue("");
    proof.clear();
  };

  useLayoutEffect(() => {
    mounted.current = true;
    const el = textareaRef.current;
    return () => {
      mounted.current = false;
      if (el !== null) el.value = "";
      clearAll();
    };
  }, []);

  const closeClean = () => {
    clearAll();
    onClose();
  };

  const submit = async () => {
    const dErr = secretDescriptionWrong(description);
    const vErr = secretValueWrong(value);
    const pIssue = proof.missingIssue();
    setDescErr(dErr ?? undefined);
    setValErr(vErr ?? undefined);
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (vErr) return focusField("vault-secret-value");
    if (dErr) return focusField("vault-version-desc");
    if (pIssue) {
      if (pIssue.target === "password") focusField("vault-proof-password");
      else if (pIssue.target === "code") focusField("vault-proof-code");
      return;
    }

    const auth = proof.payload();
    if (auth === null) return;
    setBusy(true);
    const res = await putVaultSecret(secret.name, {
      value,
      ...(description !== secret.description ? { description } : {}),
      ...auth,
    });
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      setRetry(res.status === 0);
      const code = vaultErrorCode(res);
      const text = vaultFailureText(res);
      const pErr = proofIssueForCode(proof, code, text);
      if (pErr !== null) setProofIssue(pErr);
      else setFormErr(text);
      return;
    }
    const saved = res.data;
    clearAll();
    announce(`Version ${saved.version} of “${asShown(secret.name)}” was saved.`);
    onClose();
    onSaved(saved);
  };

  return (
    <Sheet
      title="New version"
      under={<bdi dir="auto">{plainShown(secret.name)}</bdi>}
      cancel="Cancel"
      focus="field"
      primary={{ label: retry ? "Try again" : "Save version", onClick: () => void submit(), busy }}
      onClose={closeClean}
    >
      <div class="vault-sheet-fields">
        {formErr ? (
          <p class="vault-sheet-error" role="alert">
            {formErr}
          </p>
        ) : null}
        <SecretValueField
          textareaRef={textareaRef}
          value={value}
          error={valErr}
          disabled={busy}
          onChange={next => {
            setValue(next);
            setValErr(undefined);
            setFormErr(undefined);
          }}
        />
        <Field
          label="Description"
          id="vault-version-desc"
          optional
          value={description}
          error={descErr}
          autoComplete="off"
          disabled={busy}
          onInput={event => {
            setDescription((event.target as HTMLInputElement).value);
            setDescErr(undefined);
            setFormErr(undefined);
          }}
        />
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}

/** VT11, MK7: Delete secret sheet (`DELETE /api/v1/vault/:name`) with danger Cancel focus and A27 proof. */
export function DeleteSecretSheet({
  secret,
  onClose,
  onDeleted,
}: {
  secret: VaultSecret;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const mounted = useRef(true);
  const proof = useProofState();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const closeClean = () => {
    proof.clear();
    onClose();
  };

  const submit = async () => {
    const pIssue = proof.missingIssue();
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (pIssue) {
      if (pIssue.target === "password") focusField("vault-proof-password");
      else if (pIssue.target === "code") focusField("vault-proof-code");
      return;
    }
    const auth = proof.payload();
    if (auth === null) return;
    setBusy(true);
    const res = await deleteVaultSecret(secret.name, auth);
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok) {
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      setRetry(res.status === 0);
      const code = vaultErrorCode(res);
      const text = vaultFailureText(res);
      const pErr = proofIssueForCode(proof, code, text);
      if (pErr !== null) setProofIssue(pErr);
      else setFormErr(text);
      return;
    }
    proof.clear();
    announce(`Secret “${asShown(secret.name)}” was deleted.`);
    onClose();
    onDeleted();
  };

  return (
    <Sheet
      title={
        <>
          Delete “<bdi dir="auto">{plainShown(secret.name)}</bdi>”?
        </>
      }
      label={`Delete “${asShown(secret.name)}”?`}
      cancel="Cancel"
      primary={{ label: retry ? "Try again" : "Delete", danger: true, onClick: () => void submit(), busy }}
      onClose={closeClean}
    >
      <div class="vault-sheet-fields">
        <p class="vault-sheet-warn">This permanently removes the secret and all of its versions. This cannot be undone.</p>
        {formErr ? (
          <p class="vault-sheet-error" role="alert">
            {formErr}
          </p>
        ) : null}
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}

/** VT11, MK7: Remove one secret version sheet (`DELETE /api/v1/vault/:name/versions/:n`). */
export function DeleteVersionSheet({
  secret,
  version,
  only,
  onClose,
  onDeleted,
}: {
  secret: VaultSecret;
  version: number;
  only: boolean;
  onClose: () => void;
  onDeleted: (secretRemoved: boolean) => void;
}) {
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const mounted = useRef(true);
  const proof = useProofState();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const closeClean = () => {
    proof.clear();
    onClose();
  };

  const submit = async () => {
    const pIssue = proof.missingIssue();
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (pIssue) {
      if (pIssue.target === "password") focusField("vault-proof-password");
      else if (pIssue.target === "code") focusField("vault-proof-code");
      return;
    }
    const auth = proof.payload();
    if (auth === null) return;
    setBusy(true);
    const res = await deleteVaultVersion(secret.name, version, auth);
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      setRetry(res.status === 0);
      const code = vaultErrorCode(res);
      const text = vaultFailureText(res);
      const pErr = proofIssueForCode(proof, code, text);
      if (pErr !== null) setProofIssue(pErr);
      else setFormErr(text);
      return;
    }
    const removedWhole = res.data.secret_removed === true;
    proof.clear();
    announce(
      removedWhole
        ? `Secret “${asShown(secret.name)}” was deleted.`
        : `Version ${version} of “${asShown(secret.name)}” was removed.`,
    );
    onClose();
    onDeleted(removedWhole);
  };

  return (
    <Sheet
      title={`Remove version ${version}?`}
      under={<bdi dir="auto">{plainShown(secret.name)}</bdi>}
      cancel="Cancel"
      primary={{ label: retry ? "Try again" : "Remove", danger: true, onClick: () => void submit(), busy }}
      onClose={closeClean}
    >
      <div class="vault-sheet-fields">
        <p class="vault-sheet-warn">
          {only
            ? "This is the only version left. Removing it permanently deletes the secret too."
            : `This permanently removes version ${version} of this secret. This cannot be undone.`}
        </p>
        {formErr ? (
          <p class="vault-sheet-error" role="alert">
            {formErr}
          </p>
        ) : null}
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}

/** VT17: auto-hide deadline (30 seconds). */
const REVEAL_TTL_MS = 30_000;

/**
 * VT17: read-only revealed secret value box whose DOM `.value` wipe is bound directly
 * to the `<textarea>` lifecycle (never passed through `plainShown()`, preserving newlines).
 */
function RevealedValueBox({ value, onCopy }: { value: string; onCopy: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (el !== null) el.value = "";
    };
  }, []);

  return (
    <div class="field">
      <div class="vault-revealed-head">
        <label class="field-label" for="vault-revealed-value">
          Value
        </label>
        <Button kind="quiet" onClick={onCopy}>
          Copy
        </Button>
      </div>
      <textarea
        ref={ref}
        id="vault-revealed-value"
        class="vault-revealed-value"
        value={value}
        readOnly
        rows={4}
        autoComplete="off"
        spellcheck={false}
        autoCorrect="off"
        autoCapitalize="off"
      />
    </div>
  );
}

type RevealPhase =
  | { kind: "proof" }
  | { kind: "revealed"; value: string; deadline: number; copyNote?: string }
  | { kind: "copyFallback"; value: string; deadline: number; failedOnce: boolean }
  | { kind: "gone"; message: string };

/**
 * VT17: modal reveal/copy sheet with fresh A27 proof, screen-reader-safe focus onto "Hide",
 * DOM-free "Copy" mode, and automatic synchronous wipe after 30 s, blur, visibilitychange,
 * beforeprint, pagehide, ⌘K open, route change, close, or unmount.
 */
export function RevealSecretSheet({
  secret,
  version,
  mode,
  onClose,
  onRevealed,
}: {
  secret: VaultSecret;
  version: number;
  mode: "show" | "copy";
  onClose: () => void;
  onRevealed: (audit: Pick<RevealVersionResult, "name" | "version" | "revealed_at" | "revealed_by" | "reveal_count">) => void;
}) {
  const [phase, setPhase] = useState<RevealPhase>({ kind: "proof" });
  const [sheetStatus, setSheetStatus] = useState("");
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const closed = useRef(false);
  const proof = useProofState();
  const isFinding = finding.value;

  const sayInSheet = (text: string) => {
    // Re-trigger polite live region inside the open modal <dialog> (outside live regions are inert under showModal).
    setSheetStatus("");
    queueMicrotask(() => {
      if (mounted.current && !closed.current) setSheetStatus(text);
    });
  };

  const wipeAndClose = (sayHidden: boolean) => {
    if (closed.current) return;
    closed.current = true;
    abortRef.current?.abort();
    abortRef.current = null;
    const el = document.querySelector<HTMLTextAreaElement>("dialog[open] #vault-revealed-value");
    if (el !== null) el.value = "";
    setPhase({ kind: "proof" });
    proof.clear();
    if (sayHidden) announce("Secret hidden.");
    onClose();
  };

  const wipeRef = useRef(wipeAndClose);
  wipeRef.current = wipeAndClose;

  // Cleanup on unmount (including route / selected-secret change).
  useLayoutEffect(() => {
    mounted.current = true;
    closed.current = false;
    return () => {
      mounted.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      const el = document.querySelector<HTMLTextAreaElement>("dialog[open] #vault-revealed-value");
      if (el !== null) el.value = "";
      proof.clear();
    };
  }, []);

  const hasSensitive = busy || phase.kind === "revealed" || phase.kind === "copyFallback";
  const announceOnLeave = phase.kind === "revealed" || phase.kind === "copyFallback";

  // VT17: active listeners during BOTH in-flight requests and revealed/copyFallback states.
  useEffect(() => {
    if (!hasSensitive) return;
    const onBlur = () => wipeRef.current(announceOnLeave);
    const onVisibility = () => {
      if (document.hidden) wipeRef.current(announceOnLeave);
    };
    const onBeforePrint = () => wipeRef.current(announceOnLeave);
    const onPageHide = () => wipeRef.current(false);
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) wipeRef.current(false);
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeprint", onBeforePrint);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeprint", onBeforePrint);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [hasSensitive, announceOnLeave]);

  // VT17: immediately wipe & close if ⌘K (Find) opens while in-flight or revealed.
  useLayoutEffect(() => {
    if (isFinding && hasSensitive) {
      wipeRef.current(announceOnLeave);
    }
  }, [isFinding, hasSensitive, announceOnLeave]);

  // VT17: 30-second auto-hide timer (shared deadline across copyFallback -> Show instead).
  const activeDeadline = phase.kind === "revealed" || phase.kind === "copyFallback" ? phase.deadline : null;
  useEffect(() => {
    if (activeDeadline === null) return;
    const remaining = Math.max(0, activeDeadline - Date.now());
    const timer = window.setTimeout(() => wipeRef.current(true), remaining);
    return () => window.clearTimeout(timer);
  }, [activeDeadline]);

  // UX4, VT17: move focus safely on phase transition (NEVER auto-focus the revealed <textarea>).
  useLayoutEffect(() => {
    if (phase.kind === "proof") return;
    const selector = phase.kind === "gone" ? "dialog[open] .sheet-cancel" : 'dialog[open] button[type="submit"]';
    document.querySelector<HTMLElement>(selector)?.focus();
  }, [phase.kind]);

  const isWindowActive = (): boolean =>
    mounted.current && !closed.current && !document.hidden && document.hasFocus() && !finding.value;

  const copyFromRevealed = async () => {
    if (phase.kind !== "revealed") return;
    if (Date.now() >= phase.deadline) {
      wipeAndClose(true);
      return;
    }
    const text = phase.value;
    try {
      if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
        throw new Error("no clipboard");
      }
      await navigator.clipboard.writeText(text);
      if (!mounted.current || closed.current) return;
      const msg = "Secret copied to clipboard. Clear your clipboard when done.";
      sayInSheet(msg);
      setPhase(prev => (prev.kind === "revealed" ? { ...prev, copyNote: msg } : prev));
    } catch {
      if (!mounted.current || closed.current) return;
      const msg = "Clipboard access was blocked. Select and copy the value directly.";
      sayInSheet(msg);
      setPhase(prev => (prev.kind === "revealed" ? { ...prev, copyNote: msg } : prev));
    }
  };

  const copyFallbackNow = async () => {
    if (phase.kind !== "copyFallback") return;
    if (Date.now() >= phase.deadline) {
      wipeAndClose(true);
      return;
    }
    const text = phase.value;
    try {
      if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
        throw new Error("no clipboard");
      }
      await navigator.clipboard.writeText(text);
      if (!mounted.current || closed.current) return;
      announce("Secret copied to clipboard. Clear your clipboard when done.");
      wipeAndClose(false);
    } catch {
      if (!mounted.current || closed.current) return;
      sayInSheet("Your browser blocked clipboard access. You can reveal the value instead to copy it manually.");
      setPhase(prev => (prev.kind === "copyFallback" ? { ...prev, failedOnce: true } : prev));
    }
  };

  const submit = async () => {
    if (!proof.hasAnyWay) return;
    const missing = proof.missingIssue();
    setProofIssue(missing ?? undefined);
    setFormErr(undefined);
    if (missing !== null) {
      if (missing.target === "password") focusField("vault-proof-password");
      else if (missing.target === "code") focusField("vault-proof-code");
      return;
    }
    const auth = proof.payload();
    if (auth === null) return;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    const res = await revealVaultVersion(secret.name, version, auth, ac.signal);
    if (abortRef.current === ac) abortRef.current = null;

    if (!mounted.current || closed.current || ac.signal.aborted) {
      if (res.ok && res.data !== null) {
        onRevealed({
          name: res.data.name,
          version: res.data.version,
          revealed_at: res.data.revealed_at,
          revealed_by: res.data.revealed_by,
          reveal_count: res.data.reveal_count,
        });
      }
      return;
    }

    if (!res.ok || res.data === null) {
      setBusy(false);
      const code = vaultErrorCode(res);
      if (code === "session.ended" || code === "session.unknown") {
        proof.clear();
        closed.current = true;
        onClose();
        remoteSignOut();
        return;
      }
      // VT16/VT17: preserve a still-valid single-use passkey ticket on 429 vault.too_many.
      if (res.status > 0 && auth.proof !== undefined && code !== "vault.too_many") {
        proof.clearTicket();
      }
      if (code === "vault.gone") {
        proof.clear();
        setPhase({ kind: "gone", message: vaultFailureText(res) });
        return;
      }
      setRetry(res.status === 0);
      const text = vaultFailureText(res);
      const pErr = proofIssueForCode(proof, code, text);
      if (pErr !== null) setProofIssue(pErr);
      else setFormErr(text);
      return;
    }

    // Update version audit row immediately (metadata only).
    onRevealed({
      name: res.data.name,
      version: res.data.version,
      revealed_at: res.data.revealed_at,
      revealed_by: res.data.revealed_by,
      reveal_count: res.data.reveal_count,
    });

    // VT17: unified active/visible/!finding guard for BOTH "show" and "copy" modes.
    if (!isWindowActive()) {
      setBusy(false);
      wipeAndClose(false);
      return;
    }

    // Clear parent proof state before unmounting ProofFields.
    proof.clear();
    const deadline = Date.now() + REVEAL_TTL_MS;

    if (mode === "show") {
      setBusy(false);
      setPhase({ kind: "revealed", value: res.data.value, deadline });
      sayInSheet("Secret revealed. Hides in 30 seconds.");
      return;
    }

    // Copy mode: keep busy=true (and sensitive listeners attached) until clipboard write finishes.
    try {
      if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
        throw new Error("no clipboard");
      }
      await navigator.clipboard.writeText(res.data.value);
      if (!mounted.current || closed.current) return;
      setBusy(false);
      announce("Secret copied to clipboard. Clear your clipboard when done.");
      wipeAndClose(false);
    } catch {
      setBusy(false);
      if (!isWindowActive()) {
        wipeAndClose(false);
        return;
      }
      setPhase({ kind: "copyFallback", value: res.data.value, deadline, failedOnce: false });
      sayInSheet("Secret ready to copy. Press Copy now to copy to clipboard.");
    }
  };

  const title =
    phase.kind === "revealed"
      ? `Version ${version}`
      : phase.kind === "gone"
        ? `Version ${version} unavailable`
        : mode === "copy"
          ? `Copy version ${version}`
          : `Reveal version ${version}`;

  const primary =
    phase.kind === "proof"
      ? {
          label: retry ? "Try again" : mode === "copy" ? "Copy" : "Reveal",
          onClick: () => void submit(),
          busy,
          disabled: !proof.hasAnyWay,
        }
      : phase.kind === "revealed"
        ? { label: "Hide", onClick: () => wipeAndClose(true) }
        : phase.kind === "copyFallback"
          ? { label: "Copy now", onClick: () => void copyFallbackNow() }
          : undefined;

  const cancel = phase.kind === "revealed" ? undefined : phase.kind === "gone" ? "Close" : "Cancel";

  return (
    <Sheet
      title={title}
      under={<bdi dir="auto">{plainShown(secret.name)}</bdi>}
      cancel={cancel}
      focus="cancel"
      primary={primary}
      onClose={() => wipeAndClose(phase.kind === "revealed" || phase.kind === "copyFallback")}
    >
      <div class="vault-sheet-fields">
        <div class="visually-hidden" role="status" aria-live="polite" data-vault-status>
          {sheetStatus}
        </div>
        {phase.kind === "proof" ? (
          <>
            <p class="vault-sheet-warn">
              {mode === "copy"
                ? `Copying version ${version} records that you revealed it and when.`
                : `Revealing version ${version} records that you viewed it and when.`}
            </p>
            {formErr ? (
              <p class="vault-sheet-error" role="alert">
                {formErr}
              </p>
            ) : null}
            <ProofFields
              state={proof}
              issue={proofIssue}
              disabled={busy}
              onClearError={() => {
                setProofIssue(undefined);
                setFormErr(undefined);
              }}
            />
          </>
        ) : phase.kind === "revealed" ? (
          <>
            <RevealedValueBox value={phase.value} onCopy={() => void copyFromRevealed()} />
            <p class="vault-reveal-note">Hides automatically in 30 seconds or when you leave this window.</p>
            {phase.copyNote ? <p class="vault-reveal-note">{phase.copyNote}</p> : null}
          </>
        ) : phase.kind === "copyFallback" ? (
          <>
            <p class="vault-sheet-warn">
              {phase.failedOnce
                ? "Your browser blocked clipboard access. You can reveal the value instead to copy it manually."
                : "Your browser needs a direct click to copy the secret to your clipboard."}
            </p>
            <p class="vault-reveal-note">Clears automatically in 30 seconds or when you leave this window.</p>
            {phase.failedOnce ? (
              <div class="vault-reveal-fallback-actions">
                <Button
                  kind="plain"
                  onClick={() => {
                    if (Date.now() >= phase.deadline) {
                      wipeAndClose(true);
                      return;
                    }
                    if (!isWindowActive()) {
                      wipeAndClose(false);
                      return;
                    }
                    setPhase({ kind: "revealed", value: phase.value, deadline: phase.deadline });
                    sayInSheet("Secret revealed. Hides in 30 seconds.");
                  }}
                >
                  Show instead
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <p class="vault-sheet-error" role="alert">
            {phase.message}
          </p>
        )}
      </div>
    </Sheet>
  );
}

/** Splits a registry `"@scope/entry"` string into `{ scope, entryName }` or null if malformed. */
function splitEntryRef(entry: string): { scope: string; entryName: string } | null {
  const slash = entry.indexOf("/");
  if (slash <= 0 || slash === entry.length - 1) return null;
  return { scope: entry.slice(0, slash), entryName: entry.slice(slash + 1) };
}

/** Stable key identifying a runnable `(entry_id, version)` target in pickers. */
const targetKeyOf = (t: Pick<VaultTarget, "entry_id" | "version">): string => `${t.entry_id}\0${t.version}`;

/**
 * VT11, MK4, MK11, MK13: Bind this secret to a runnable package version (or change the bound
 * secret version of an existing binding) with fresh A27 proof, preserving sibling secret bindings
 * and ask role mappings (`PUT …/runs` omitting `roles` & `direct`).
 */
export function BindSecretSheet({
  secret,
  editing,
  onClose,
  onSaved,
}: {
  secret: VaultSecret;
  editing?: VaultBinding;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isEditPin = editing !== undefined;
  const [loadState, setLoadState] = useState<
    { status: "loading" } | { status: "failed"; message: string } | { status: "ready"; targets: VaultTarget[] }
  >(() => (isEditPin ? { status: "ready", targets: [] } : { status: "loading" }));
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [targetKey, setTargetKey] = useState<string | undefined>();
  const [slot, setSlot] = useState<string | undefined>(() => editing?.name);
  const [pin, setPin] = useState<string>(() =>
    editing?.bound_version !== null && editing?.bound_version !== undefined ? String(editing.bound_version) : "latest",
  );
  const [targetErr, setTargetErr] = useState<string | undefined>();
  const [slotErr, setSlotErr] = useState<string | undefined>();
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const mounted = useRef(true);
  const focusedReady = useRef(false);
  const proof = useProofState();

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      proof.clear();
    };
  }, []);

  useEffect(() => {
    if (isEditPin) return;
    let gone = false;
    setLoadState({ status: "loading" });
    void listVaultTargets().then(res => {
      if (gone || !mounted.current) return;
      if (!res.ok || res.data === null) {
        const code = vaultErrorCode(res);
        if (code === "session.ended" || code === "session.unknown") {
          proof.clear();
          onClose();
          remoteSignOut();
          return;
        }
        setLoadState({ status: "failed", message: vaultFailureText(res) });
        return;
      }
      const list = res.data.targets;
      setLoadState({ status: "ready", targets: list });
      if (list.length === 1) {
        const only = list[0]!;
        setTargetKey(targetKeyOf(only));
        if (only.declared.length === 1) {
          const onlySlot = only.declared[0]!;
          setSlot(onlySlot);
          const cur = Object.hasOwn(only.secrets, onlySlot) ? only.secrets[onlySlot] : undefined;
          if (typeof cur === "object" && cur !== null && cur.secret === secret.name) {
            setPin(String(cur.version));
          } else {
            setPin("latest");
          }
        }
      }
    });
    return () => {
      gone = true;
    };
  }, [isEditPin, loadAttempt]);

  // Focus the first interactive picker once the ready form is shown (never jumping straight to ProofFields).
  useLayoutEffect(() => {
    if (focusedReady.current || loadState.status !== "ready") return;
    if (!isEditPin && loadState.targets.length === 0) return;
    focusedReady.current = true;
    const firstId = isEditPin
      ? "vault-bind-secret-version"
      : loadState.targets.length === 1 && loadState.targets[0]!.declared.length > 1
        ? "vault-bind-slot"
        : "vault-bind-version";
    focusField(firstId);
  }, [loadState, isEditPin]);

  const closeClean = () => {
    proof.clear();
    onClose();
  };

  const openRegistry = async () => {
    proof.clear();
    onClose();
    const res = await api<{ id: string }>("/api/v1/urn/registry", { passive: true });
    if (res.ok && res.data?.id) {
      go({ place: "atoms", id: res.data.id });
    } else {
      go({ place: "atoms", id: null });
    }
  };

  const targets = loadState.status === "ready" ? loadState.targets : [];
  const chosenTarget = targetKey !== undefined ? targets.find(t => targetKeyOf(t) === targetKey) : undefined;

  const chooseTarget = (nextKey: string | undefined) => {
    setTargetKey(nextKey);
    setTargetErr(undefined);
    setSlotErr(undefined);
    setFormErr(undefined);
    const nextTarget = nextKey !== undefined ? targets.find(t => targetKeyOf(t) === nextKey) : undefined;
    if (nextTarget !== undefined && nextTarget.declared.length === 1) {
      const onlySlot = nextTarget.declared[0]!;
      setSlot(onlySlot);
      const cur = Object.hasOwn(nextTarget.secrets, onlySlot) ? nextTarget.secrets[onlySlot] : undefined;
      if (typeof cur === "object" && cur !== null && cur.secret === secret.name) {
        setPin(String(cur.version));
      } else {
        setPin("latest");
      }
    } else {
      setSlot(undefined);
      setPin("latest");
    }
  };

  const chooseSlot = (nextSlot: string | undefined) => {
    setSlot(nextSlot);
    setSlotErr(undefined);
    setFormErr(undefined);
    if (nextSlot !== undefined && chosenTarget !== undefined) {
      const cur = Object.hasOwn(chosenTarget.secrets, nextSlot) ? chosenTarget.secrets[nextSlot] : undefined;
      if (typeof cur === "object" && cur !== null && cur.secret === secret.name) {
        setPin(String(cur.version));
      } else {
        setPin("latest");
      }
    }
  };

  const submit = async () => {
    if (!proof.hasAnyWay) return;
    const tErr = !isEditPin && chosenTarget === undefined ? "Choose a package version." : undefined;
    const sErr = !isEditPin && chosenTarget !== undefined && !slot ? "Choose a declared secret." : undefined;
    const pIssue = proof.missingIssue();
    setTargetErr(tErr);
    setSlotErr(sErr);
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (tErr) return focusField("vault-bind-version");
    if (sErr) return focusField("vault-bind-slot");
    if (pIssue) {
      if (pIssue.target === "password") focusField("vault-proof-password");
      else if (pIssue.target === "code") focusField("vault-proof-code");
      return;
    }

    const auth = proof.payload();
    if (auth === null) return;

    let scope: string;
    let entryName: string;
    let entryLabel: string;
    let versionName: string;
    let slotName: string;
    if (isEditPin) {
      const split = splitEntryRef(editing.entry);
      if (split === null) {
        setFormErr("This package version could not be read.");
        return;
      }
      scope = split.scope;
      entryName = split.entryName;
      entryLabel = editing.entry;
      versionName = editing.version;
      slotName = editing.name;
    } else {
      if (chosenTarget === undefined || !slot) return;
      scope = chosenTarget.scope;
      entryName = chosenTarget.entry_name;
      entryLabel = chosenTarget.entry;
      versionName = chosenTarget.version;
      slotName = slot;
    }

    setBusy(true);
    // Fetch fresh `runs` right before writing so concurrent sibling secret bindings are never dropped.
    const fresh = await getRegistryVersionRuns(scope, entryName, versionName);
    if (!mounted.current) return;
    if (!fresh.ok || fresh.data === null || fresh.data.version.runs === false) {
      setBusy(false);
      const code = vaultErrorCode(fresh);
      if (code === "session.ended" || code === "session.unknown") {
        proof.clear();
        onClose();
        remoteSignOut();
        return;
      }
      setRetry(fresh.status === 0);
      setFormErr(
        fresh.ok && fresh.data?.version.runs === false
          ? "This package version is no longer allowed to run."
          : vaultFailureText(fresh),
      );
      return;
    }

    const currentRuns = fresh.data.version.runs;
    const nextSecrets: Record<string, string | { secret: string; version: number }> = Object.create(null);
    if (currentRuns.secrets !== undefined) {
      for (const [k, v] of Object.entries(currentRuns.secrets)) {
        nextSecrets[k] = v;
      }
    }
    const pinnedNum = pin !== "latest" ? Number(pin) : undefined;
    nextSecrets[slotName] =
      pinnedNum !== undefined && Number.isSafeInteger(pinnedNum) && pinnedNum >= 1
        ? { secret: secret.name, version: pinnedNum }
        : secret.name;

    // Omit `roles` and `direct` — server preserves existing ask-role mappings (AS3, VT5).
    const res = await putRegistryVersionRuns(scope, entryName, versionName, {
      runs: true,
      file: currentRuns.file,
      flows: currentRuns.flows,
      secrets: nextSecrets,
      ...auth,
    });
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok || res.data === null || res.data.version.runs === false) {
      const code = vaultErrorCode(res);
      if (code === "session.ended" || code === "session.unknown") {
        proof.clear();
        onClose();
        remoteSignOut();
        return;
      }
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      setRetry(res.status === 0);
      const text = vaultFailureText(res);
      const pErr = proofIssueForCode(proof, code, text);
      if (pErr !== null) setProofIssue(pErr);
      else setFormErr(text);
      return;
    }

    proof.clear();
    announce(
      isEditPin
        ? `Updated binding for “${asShown(secret.name)}” on ${asShown(entryLabel)} ${asShown(versionName)} (${asShown(slotName)}).`
        : `Bound “${asShown(secret.name)}” to ${asShown(entryLabel)} ${asShown(versionName)} (${asShown(slotName)}).`,
    );
    onClose();
    onSaved();
  };

  const isEmptyTargets = !isEditPin && loadState.status === "ready" && targets.length === 0;
  const title = isEditPin ? "Change bound version" : "Bind to version";
  const under = isEditPin ? (
    <>
      <bdi dir="auto">{plainShown(editing.entry)}</bdi> <bdi dir="auto">{plainShown(editing.version)}</bdi> ·{" "}
      <span class="vault-mono">
        <bdi dir="auto">{plainShown(editing.name)}</bdi>
      </span>
    </>
  ) : (
    <bdi dir="auto">{plainShown(secret.name)}</bdi>
  );

  const primary =
    loadState.status === "loading"
      ? { label: "Bind", disabled: true, onClick: () => {} }
      : loadState.status === "failed"
        ? undefined
        : isEmptyTargets
          ? { label: "Open registry", onClick: () => void openRegistry() }
          : {
              label: retry ? "Try again" : isEditPin ? "Save" : "Bind",
              disabled: !proof.hasAnyWay,
              onClick: () => void submit(),
              busy,
            };

  const cancel = loadState.status === "failed" || isEmptyTargets ? "Close" : "Cancel";

  const targetOptions = targets.map(t => ({
    value: targetKeyOf(t),
    label: (
      <>
        <bdi dir="auto">{plainShown(t.entry)}</bdi>{" "}
        <span class="vault-mono">
          <bdi dir="auto">{plainShown(t.version)}</bdi>
        </span>
      </>
    ),
  }));

  const slotOptions = (chosenTarget?.declared ?? []).map(name => {
    const existing = Object.hasOwn(chosenTarget!.secrets, name) ? chosenTarget!.secrets[name] : undefined;
    const boundSecret = typeof existing === "string" ? existing : typeof existing === "object" && existing !== null ? existing.secret : null;
    return {
      value: name,
      label: (
        <>
          <span class="vault-mono">
            <bdi dir="auto">{plainShown(name)}</bdi>
          </span>
          {boundSecret === secret.name ? (
            " · bound"
          ) : boundSecret !== null ? (
            <>
              {" · bound to "}
              <bdi dir="auto">{plainShown(boundSecret)}</bdi>
            </>
          ) : null}
        </>
      ),
    };
  });

  const existingForSlot =
    chosenTarget !== undefined && slot !== undefined && Object.hasOwn(chosenTarget.secrets, slot)
      ? chosenTarget.secrets[slot]
      : undefined;
  const existingSecretName =
    typeof existingForSlot === "string"
      ? existingForSlot
      : typeof existingForSlot === "object" && existingForSlot !== null
        ? existingForSlot.secret
        : null;
  const existingBoundVer =
    typeof existingForSlot === "object" && existingForSlot !== null ? existingForSlot.version : null;

  const publisherNote =
    chosenTarget !== undefined && slot !== undefined && Object.hasOwn(chosenTarget.secrets_said, slot)
      ? plainShown(chosenTarget.secrets_said[slot]!)
      : null;

  const versionOptions = [
    { value: "latest", label: "Follow latest" },
    ...secret.versions.map(v => ({
      value: String(v.version),
      label: v.version === secret.current ? `v${v.version} (current)` : `v${v.version}`,
    })),
  ];

  return (
    <Sheet title={title} under={under} cancel={cancel} primary={primary} onClose={closeClean}>
      <div class="vault-sheet-fields">
        {loadState.status === "loading" ? (
          <Waiting label="Loading versions" />
        ) : loadState.status === "failed" ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => setLoadAttempt(n => n + 1) }}>
            {loadState.message}
          </Banner>
        ) : isEmptyTargets ? (
          <>
            <p class="vault-sheet-warn">No runnable package versions declare any secrets yet.</p>
            <p class="vault-sub">
              Publish a package that declares secrets and let a version run under System → registry, then bind this secret here.
            </p>
          </>
        ) : (
          <>
            {formErr ? (
              <p class="vault-sheet-error" role="alert">
                {formErr}
              </p>
            ) : null}
            {!isEditPin ? (
              <>
                <PickerField
                  id="vault-bind-version"
                  label="Package version"
                  sheetTitle="Package version"
                  options={targetOptions}
                  value={targetKey}
                  error={targetErr}
                  disabled={busy}
                  onChange={chooseTarget}
                />
                {chosenTarget !== undefined ? (
                  <>
                    <PickerField
                      id="vault-bind-slot"
                      label="Declared secret"
                      sheetTitle="Declared secret"
                      description={
                        publisherNote !== null ? (
                          <span class="runs-publisher-note">
                            Publisher note: <bdi dir="auto">{publisherNote}</bdi>
                          </span>
                        ) : undefined
                      }
                      options={slotOptions}
                      value={slot}
                      error={slotErr}
                      disabled={busy}
                      onChange={chooseSlot}
                    />
                    {existingSecretName !== null && existingSecretName !== secret.name ? (
                      <p class="vault-sub">
                        Currently bound to <bdi dir="auto">{plainShown(existingSecretName)}</bdi>. Saving replaces that binding.
                      </p>
                    ) : existingSecretName === secret.name ? (
                      <p class="vault-sub">
                        Already bound to this secret ({existingBoundVer !== null ? `pinned to v${existingBoundVer}` : "following latest"}). Saving updates the version.
                      </p>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : null}
            {secret.versions.length > 0 ? (
              <PickerField
                id="vault-bind-secret-version"
                label="Secret version"
                sheetTitle={`Version of ${asShown(secret.name)}`}
                description="Follow latest automatically uses new versions when you rotate this secret."
                options={versionOptions}
                value={pin}
                disabled={busy}
                onChange={val => {
                  setPin(val ?? "latest");
                  setFormErr(undefined);
                }}
              />
            ) : null}
            <ProofFields
              state={proof}
              issue={proofIssue}
              disabled={busy}
              onClearError={() => {
                setProofIssue(undefined);
                setFormErr(undefined);
              }}
            />
          </>
        )}
      </div>
    </Sheet>
  );
}

/** VT11, MK7, MK11, MK12: Destructive sheet to unbind this secret from one package version slot with A27 proof. */
export function UnbindSecretSheet({
  secret,
  binding,
  onClose,
  onUnbound,
}: {
  secret: VaultSecret;
  binding: VaultBinding;
  onClose: () => void;
  onUnbound: () => void;
}) {
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const mounted = useRef(true);
  const proof = useProofState();

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      proof.clear();
    };
  }, []);

  const closeClean = () => {
    proof.clear();
    onClose();
  };

  const submit = async () => {
    if (!proof.hasAnyWay) return;
    const pIssue = proof.missingIssue();
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (pIssue) {
      if (pIssue.target === "password") focusField("vault-proof-password");
      else if (pIssue.target === "code") focusField("vault-proof-code");
      return;
    }

    const auth = proof.payload();
    if (auth === null) return;
    const split = splitEntryRef(binding.entry);
    if (split === null) {
      setFormErr("This package version could not be read.");
      return;
    }

    setBusy(true);
    const fresh = await getRegistryVersionRuns(split.scope, split.entryName, binding.version);
    if (!mounted.current) return;
    if (!fresh.ok || fresh.data === null || fresh.data.version.runs === false) {
      setBusy(false);
      const code = vaultErrorCode(fresh);
      if (code === "session.ended" || code === "session.unknown") {
        proof.clear();
        onClose();
        remoteSignOut();
        return;
      }
      setRetry(fresh.status === 0);
      setFormErr(
        fresh.ok && fresh.data?.version.runs === false
          ? "This package version is no longer allowed to run."
          : vaultFailureText(fresh),
      );
      return;
    }

    const currentRuns = fresh.data.version.runs;
    const remaining: Record<string, string | { secret: string; version: number }> = Object.create(null);
    if (currentRuns.secrets !== undefined) {
      for (const [k, v] of Object.entries(currentRuns.secrets)) {
        if (k !== binding.name) remaining[k] = v;
      }
    }

    const res = await putRegistryVersionRuns(split.scope, split.entryName, binding.version, {
      runs: true,
      file: currentRuns.file,
      flows: currentRuns.flows,
      secrets: remaining,
      ...auth,
    });
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      const code = vaultErrorCode(res);
      if (code === "session.ended" || code === "session.unknown") {
        proof.clear();
        onClose();
        remoteSignOut();
        return;
      }
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      setRetry(res.status === 0);
      const text = vaultFailureText(res);
      const pErr = proofIssueForCode(proof, code, text);
      if (pErr !== null) setProofIssue(pErr);
      else setFormErr(text);
      return;
    }

    proof.clear();
    announce(`Unbound “${asShown(secret.name)}” from ${asShown(binding.entry)} ${asShown(binding.version)} (${asShown(binding.name)}).`);
    onClose();
    onUnbound();
  };

  return (
    <Sheet
      title={
        <>
          Unbind “<bdi dir="auto">{plainShown(binding.name)}</bdi>”?
        </>
      }
      label={`Unbind “${asShown(binding.name)}”?`}
      under={
        <>
          <bdi dir="auto">{plainShown(binding.entry)}</bdi> <bdi dir="auto">{plainShown(binding.version)}</bdi> ·{" "}
          <bdi dir="auto">{plainShown(secret.name)}</bdi>
        </>
      }
      cancel="Cancel"
      primary={{ label: retry ? "Try again" : "Unbind", danger: true, disabled: !proof.hasAnyWay, onClick: () => void submit(), busy }}
      onClose={closeClean}
    >
      <div class="vault-sheet-fields">
        <p class="vault-sheet-warn">
          Removes this binding from <bdi dir="auto">{plainShown(binding.entry)}</bdi>{" "}
          <bdi dir="auto">{plainShown(binding.version)}</bdi>. Future runs of this version will no longer receive this secret for “
          <bdi dir="auto">{plainShown(binding.name)}</bdi>”. The secret itself stays in the vault.
        </p>
        {formErr ? (
          <p class="vault-sheet-error" role="alert">
            {formErr}
          </p>
        ) : null}
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}

