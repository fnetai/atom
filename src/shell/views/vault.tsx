// VT9, VT11, VT17 (the-vault.md): Vault in the shell, under System for administrators who may list it.
// Lists secrets (name, description, current version, last read), inspects one secret (versions,
// bindings, reads, reveal audit), and opens sheets for New secret, New version, Reveal/Copy
// version (fresh A27 proof, auto-hiding after 30 s / blur / visibility / print / pagehide / ⌘K),
// Remove version, and Delete secret.

import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { compareNames } from "../../shared/sort-key";
import { again, canGoBackTo, go, replacePath, syncDocumentTitle, up } from "../address";
import { announce, asShown, plainShown } from "../announce";
import { api } from "../api";
import { focusViewTitle, useListFocus } from "../live";
import { putBack } from "../panes-back";
import { remoteSignOut } from "../session";
import { finding, openFind, scrollTo, tries, vaultSecret } from "../state";
import { Badge } from "../ui/badge";
import { AlertIcon, Banner, Button, List, LiveBanner, Pane, Section, TopBar, Waiting } from "../ui/components";
import { Row } from "../ui/row";
import { Crumbs, type Crumb } from "../ui/crumbs";
import { Empty, EmptyView } from "../ui/empty-view";
import { Field } from "../ui/field";
import { PickerField } from "../ui/form-controls";
import { VaultIcon } from "../ui/vault-icon";
import { columns, sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { ListSplit } from "../ui/split";
import {
  deleteVaultSecret,
  deleteVaultVersion,
  getRegistryVersionRuns,
  isShortForLeakGuard,
  latestReadOf,
  listVault,
  listVaultTargets,
  putRegistryVersionRuns,
  putVaultSecret,
  revealVaultVersion,
  secretDescriptionWrong,
  secretNameWrong,
  secretValueWrong,
  vaultErrorCode,
  vaultFailureText,
  type HoldingOlderBinding,
  type PutSecretResult,
  type RevealVersionResult,
  type VaultBinding,
  type VaultSecret,
  type VaultTarget,
} from "../vault-data";
import { saidWhen } from "../when";
import { saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

type VaultListState =
  | { status: "loading" }
  | { status: "denied" }
  | { status: "failed"; message: string }
  | { status: "ready"; secrets: VaultSecret[]; next: string | null; loadingMore: boolean; moreError: string | null };

type VaultSheet =
  | { kind: "new" }
  | { kind: "version"; secret: VaultSecret }
  | { kind: "bind"; secret: VaultSecret; editing?: VaultBinding }
  | { kind: "unbind"; secret: VaultSecret; binding: VaultBinding }
  | { kind: "delete"; secret: VaultSecret }
  | { kind: "deleteVersion"; secret: VaultSecret; version: number; only: boolean }
  | { kind: "reveal"; secret: VaultSecret; version: number; mode: "show" | "copy" };

/** Natural, case- and accent-folded name order matching the store (H14). */
const byName = (a: VaultSecret, b: VaultSecret): number => compareNames(a.name, b.name);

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
function NewSecretSheet({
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
      shown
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
function NewVersionSheet({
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
      shown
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
function DeleteSecretSheet({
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
      shown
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
function DeleteVersionSheet({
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
      shown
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
function RevealSecretSheet({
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
      shown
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
function BindSecretSheet({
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
    <Sheet title={title} shown under={under} cancel={cancel} primary={primary} onClose={closeClean}>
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
function UnbindSecretSheet({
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
      shown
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

/** VT11, VT17: Secret inspector (versions, reveal/copy, bindings, reads, New version, Remove version, Delete secret). */
function SecretInspector({
  secret,
  holdingOlder,
  onNewVersion,
  onRevealVersion,
  onDeleteVersion,
  onBindSecret,
  onEditBinding,
  onUnbindSecret,
  onDeleteSecret,
}: {
  secret: VaultSecret;
  holdingOlder: { version: number; bindings: HoldingOlderBinding[] } | null;
  onNewVersion: () => void;
  onRevealVersion: (version: number, mode: "show" | "copy") => void;
  onDeleteVersion: (version: number) => void;
  onBindSecret: () => void;
  onEditBinding: (binding: VaultBinding) => void;
  onUnbindSecret: (binding: VaultBinding) => void;
  onDeleteSecret: () => void;
}) {
  const latestRead = latestReadOf(secret);
  const versionsRef = useRef<HTMLDivElement>(null);
  const bindingsRef = useRef<HTMLDivElement>(null);
  useListFocus(
    versionsRef,
    secret.versions.map(v => `vault-ver:${v.version}`),
    focusViewTitle,
  );
  useListFocus(
    bindingsRef,
    secret.bindings.map(b => `vault-bind:${b.entry_id}:${b.version}:${b.name}`),
    focusViewTitle,
  );

  return (
    <div class="vault-stack">
      <header class="vault-head">
        <h2 class="vault-title" tabIndex={-1}>
          <bdi dir="auto">{plainShown(secret.name)}</bdi>
        </h2>
        {secret.description ? (
          <p class="vault-desc">
            <bdi dir="auto">{plainShown(secret.description)}</bdi>
          </p>
        ) : null}
        <p class="vault-meta-line">
          {secret.current !== null ? `Current: v${secret.current}` : "No versions"} · {asWords(secret.kind)} ·{" "}
          {latestRead !== null ? `Last read ${saidWhenFully(latestRead)}` : "Never read"}
        </p>
      </header>

      {holdingOlder !== null && holdingOlder.bindings.length > 0 ? (
        <Banner tone="info">
          Saved version {holdingOlder.version}.{" "}
          {holdingOlder.bindings.length === 1 ? (
            <>
              1 flow binding still holds an older version (<bdi dir="auto">{plainShown(holdingOlder.bindings[0]!.entry)}</bdi>{" "}
              <bdi dir="auto">{plainShown(holdingOlder.bindings[0]!.version)}</bdi> ·{" "}
              <bdi dir="auto">{plainShown(holdingOlder.bindings[0]!.name)}</bdi> on v{holdingOlder.bindings[0]!.bound_version}).
            </>
          ) : (
            <>
              {holdingOlder.bindings.length} flow bindings still hold older versions:{" "}
              {holdingOlder.bindings.map((b, i) => (
                <span key={`${b.entry_id}:${b.version}:${b.name}`}>
                  {i > 0 ? ", " : null}
                  <bdi dir="auto">{plainShown(b.entry)}</bdi> <bdi dir="auto">{plainShown(b.version)}</bdi> (
                  <bdi dir="auto">{plainShown(b.name)}</bdi> on v{b.bound_version})
                </span>
              ))}
              .
            </>
          )}
        </Banner>
      ) : null}

      <div class="vault-actions">
        <Button onClick={onNewVersion}>New version</Button>
      </div>

      <div ref={versionsRef}>
        <Section id="vault-versions-heading" title="Versions">
          {secret.versions.length === 0 ? (
            <Empty>No versions are stored.</Empty>
          ) : (
            <List labelledby="vault-versions-heading" inset>
              {secret.versions.map(v => (
                <li key={v.version} class="row-item">
                  <div class="vault-ver-row">
                    <div class="vault-ver-info">
                      <div class="vault-ver-head">
                        <span class="vault-mono">v{v.version}</span>
                        {secret.current === v.version ? <Badge tone="strong" mono>Current</Badge> : null}
                      </div>
                      <span class="vault-sub">{saidWhenFully(v.created_at)}</span>
                      {v.revealed_at !== null ? (
                        <span class="vault-sub vault-ver-audit">
                          {v.reveal_count > 1 ? `Revealed ${v.reveal_count} times · last by ` : "Revealed by "}
                          <bdi dir="auto">{plainShown(v.revealed_by?.name ?? "Removed user")}</bdi> · {saidWhenFully(v.revealed_at)}
                        </span>
                      ) : null}
                    </div>
                    <div class="vault-ver-actions">
                      <Button
                        kind="plain"
                        liveId={`vault-ver:${v.version}`}
                        label={`Show version ${v.version}`}
                        onClick={() => onRevealVersion(v.version, "show")}
                      >
                        Show
                      </Button>
                      <Button
                        kind="plain"
                        label={`Copy version ${v.version}`}
                        onClick={() => onRevealVersion(v.version, "copy")}
                      >
                        Copy
                      </Button>
                      <span class="vault-ver-remove">
                        <Button
                          kind="quiet"
                          label={`Remove version ${v.version}`}
                          onClick={() => onDeleteVersion(v.version)}
                        >
                          Remove
                        </Button>
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </List>
          )}
        </Section>
      </div>

      <div ref={bindingsRef}>
        <Section
          id="vault-bindings-heading"
          title="Bindings & reads"
          action={{ label: "Bind to version…", onClick: onBindSecret }}
        >
          {secret.bindings.length === 0 ? (
            <Empty>No flows bind this secret yet.</Empty>
          ) : (
            <List labelledby="vault-bindings-heading" inset>
              {secret.bindings.map(b => (
                <li key={`${b.entry_id}:${b.version}:${b.name}`} class="row-item">
                  <div class="vault-bind-row">
                    <div class="vault-bind-info">
                      <div class="vault-bind-head">
                        <strong>
                          <bdi dir="auto">{plainShown(b.entry)}</bdi>
                        </strong>
                        <Badge mono>
                          <bdi dir="auto">{plainShown(b.version)}</bdi>
                        </Badge>
                        <span class="vault-mono">
                          <bdi dir="auto">{plainShown(b.name)}</bdi>
                        </span>
                      </div>
                      <span class="vault-sub">
                        {b.bound_version !== null ? `Pinned to v${b.bound_version}` : "Follows latest"} ·{" "}
                        {b.read_at !== null
                          ? `Last read ${saidWhenFully(b.read_at)}${b.read_by ? ` (run ${b.read_by.id}, leg ${b.read_by.leg})` : ""}`
                          : "Never read"}
                      </span>
                    </div>
                    <div class="vault-bind-actions">
                      {secret.versions.length > 0 ? (
                        <Button
                          kind="plain"
                          label={`Change bound version for ${asShown(b.entry)} ${asShown(b.version)} ${asShown(b.name)}`}
                          onClick={() => onEditBinding(b)}
                        >
                          Version
                        </Button>
                      ) : null}
                      <span class="vault-bind-unbind">
                        <Button
                          kind="quiet"
                          liveId={`vault-bind:${b.entry_id}:${b.version}:${b.name}`}
                          label={`Unbind ${asShown(b.entry)} ${asShown(b.version)} ${asShown(b.name)}`}
                          onClick={() => onUnbindSecret(b)}
                        >
                          Unbind
                        </Button>
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </List>
          )}
        </Section>
      </div>

      <div class="vault-danger-zone">
        <Button kind="danger" onClick={onDeleteSecret}>
          Delete secret
        </Button>
      </div>
    </div>
  );
}

/** VT11: Main Vault place (`/vault` and `/vault/<name>`). */
export function Vault() {
  const [state, setState] = useState<VaultListState>({ status: "loading" });
  const [sheet, setSheet] = useState<VaultSheet | null>(null);
  const [holdingBanner, setHoldingBanner] = useState<{ secret: string; version: number; bindings: HoldingOlderBinding[] } | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const selectedName = vaultSecret.value;
  const attempt = tries.value;
  const wide = columns.value;
  const listRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);

  // VT9, MK11: close and clear any open Vault sheet synchronously when the selected secret changes (including popstate).
  const prevSelected = useRef(selectedName);
  useLayoutEffect(() => {
    if (prevSelected.current !== selectedName) {
      prevSelected.current = selectedName;
      setSheet(null);
    }
  }, [selectedName]);

  useEffect(() => {
    let gone = false;
    setState(prev => (prev.status === "ready" ? prev : { status: "loading" }));
    void (async () => {
      const res = await listVault({ limit: 50 });
      if (gone) return;
      if (res.status === 403) {
        setState({ status: "denied" });
        return;
      }
      if (!res.ok || res.data === null) {
        setState({ status: "failed", message: vaultFailureText(res) });
        return;
      }
      setState({ status: "ready", secrets: res.data.secrets, next: res.data.next, loadingMore: false, moreError: null });
    })();
    return () => {
      gone = true;
    };
  }, [attempt, reloadTick]);

  // Reset to loading spinner when the user explicitly presses Try again.
  useEffect(() => {
    if (attempt > 0) setState({ status: "loading" });
  }, [attempt]);

  useLayoutEffect(() => {
    if (state.status !== "ready" || scrollTo.value === null) return;
    putBack(scrollTo.value);
    scrollTo.value = null;
  }, [state.status, selectedName]);

  const secretIds = state.status === "ready" ? state.secrets.map(s => `vault:${s.name}`) : [];
  useListFocus(listRef, secretIds, focusViewTitle);

  const loadMore = async () => {
    if (state.status !== "ready" || state.next === null || state.loadingMore) return;
    setState({ ...state, loadingMore: true, moreError: null });
    const res = await listVault({ limit: 50, after: state.next });
    if (!res.ok || res.data === null) {
      setState(prev => (prev.status === "ready" ? { ...prev, loadingMore: false, moreError: vaultFailureText(res) } : prev));
      return;
    }
    setState(prev =>
      prev.status === "ready"
        ? { ...prev, secrets: [...prev.secrets, ...res.data!.secrets], next: res.data!.next, loadingMore: false, moreError: null }
        : prev,
    );
  };

  const selectedSecret =
    state.status === "ready" && selectedName !== null ? (state.secrets.find(s => s.name === selectedName) ?? null) : null;

  const chooseSecret = (name: string) => {
    setHoldingBanner(null);
    go({ place: "vault", name }, {}, !wide, !wide ? "down" : null);
  };

  /** MK7: leaves a deleted secret without leaving `/vault/<deleted>` in browser Back history. */
  const leaveDeletedSecret = (deletedName: string) => {
    setHoldingBanner(null);
    setState(prev =>
      prev.status === "ready" ? { ...prev, secrets: prev.secrets.filter(s => s.name !== deletedName) } : prev,
    );
    setReloadTick(t => t + 1);
    if (canGoBackTo("/vault")) {
      history.back();
    } else {
      vaultSecret.value = null;
      replacePath("/vault", true);
      syncDocumentTitle();
      focusViewTitle();
    }
  };

  const shownName = state.status === "ready" ? selectedName : null;

  const crumbs: Crumb[] = [
    { key: "atoms", label: "Atoms", onClick: () => go({ place: "atoms", id: null }) },
    { key: "vault", label: "Vault", current: shownName === null, onClick: () => go({ place: "vault", name: null }) },
    ...(shownName !== null
      ? [{ key: `secret:${shownName}`, label: <bdi dir="auto">{plainShown(shownName)}</bdi>, current: true }]
      : []),
  ];

  const isEmpty = state.status === "ready" && state.secrets.length === 0;
  const newBtn =
    state.status === "ready" && (wide || !isEmpty) ? (
      <Button kind="quiet" onClick={() => setSheet({ kind: "new" })}>
        New secret
      </Button>
    ) : null;

  const topBar = wide ? (
    <TopBar lead title={<Crumbs items={crumbs} />} actions={newBtn} />
  ) : shownName !== null ? (
    <TopBar
      title={<bdi dir="auto">{plainShown(shownName)}</bdi>}
      back={{ label: "Vault", onClick: () => up({ place: "vault", name: null }, true) }}
      search={sideBar.value ? undefined : openFind}
    />
  ) : (
    <TopBar
      title="Vault"
      back={{ label: "Atoms", onClick: () => up({ place: "atoms", id: null }, true) }}
      search={sideBar.value ? undefined : openFind}
      actions={newBtn}
    />
  );

  const renderWholeState = () => {
    if (state.status === "loading") return <Waiting />;
    if (state.status === "denied") {
      return (
        <EmptyView title="Vault is restricted" sign="vault" action={{ label: "Back to Atoms", onClick: () => go({ place: "atoms", id: null }) }}>
          Only administrators can view or manage secrets in the vault.
        </EmptyView>
      );
    }
    if (state.status === "failed") {
      return (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => void again() }}>
          {state.message}
        </Banner>
      );
    }
    return (
      <EmptyView title="No secrets yet" sign="vault" action={{ label: "New secret", onClick: () => setSheet({ kind: "new" }) }}>
        Secrets you save here stay sealed, are handed only to flows you bind them to, and require confirming your identity to reveal.
      </EmptyView>
    );
  };

  const renderList = () => {
    if (state.status !== "ready" || state.secrets.length === 0) return renderWholeState();
    return (
      <div ref={listRef}>
        <List label="Secrets">
          {state.secrets.map(secret => {
            const latest = latestReadOf(secret);
            const verPart = secret.current !== null ? `v${secret.current}` : "No versions";
            const readPart = latest !== null ? `Last read ${saidWhen(latest)}` : "Never read";
            const descPart = secret.description ? plainShown(secret.description) : "";
            const detail = (
              <>
                {verPart} · {readPart}
                {descPart ? (
                  <>
                    {" "}
                    · <bdi dir="auto">{descPart}</bdi>
                  </>
                ) : null}
              </>
            );
            return (
              <Row
                key={secret.name}
                icon={<VaultIcon />}
                title={<bdi dir="auto">{plainShown(secret.name)}</bdi>}
                detail={detail}
                chevron
                liveId={`vault:${secret.name}`}
                state={selectedName === secret.name ? "focus" : undefined}
                onClick={() => chooseSecret(secret.name)}
              />
            );
          })}
        </List>
        {state.moreError ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: () => void loadMore() }}>
            {state.moreError}
          </Banner>
        ) : null}
        {state.next !== null ? (
          <div class="vault-more">
            <Button kind="quiet" busy={state.loadingMore} disabled={state.loadingMore} onClick={() => void loadMore()}>
              Load more
            </Button>
          </div>
        ) : null}
      </div>
    );
  };

  const renderDetail = () => {
    if (state.status !== "ready") return renderWholeState();
    if (selectedName === null) {
      return <Empty>Choose a secret to inspect its versions, bindings, and reads.</Empty>;
    }
    if (selectedSecret === null) {
      if (state.next !== null) {
        return (
          <EmptyView
            title="Secret not loaded yet"
            sign="vault"
            action={{ label: state.loadingMore ? "Loading…" : "Load more", onClick: () => void loadMore() }}
          >
            More secrets exist in the vault. Load the next page to look for this secret.
          </EmptyView>
        );
      }
      return (
        <EmptyView title="Secret not found" sign="vault" action={{ label: "Back to Vault", onClick: () => go({ place: "vault", name: null }) }}>
          This secret is not in the vault.
        </EmptyView>
      );
    }
    const activeHolding = holdingBanner !== null && holdingBanner.secret === selectedSecret.name ? holdingBanner : null;
    return (
      <SecretInspector
        secret={selectedSecret}
        holdingOlder={activeHolding}
        onNewVersion={() => setSheet({ kind: "version", secret: selectedSecret })}
        onRevealVersion={(version, mode) => setSheet({ kind: "reveal", secret: selectedSecret, version, mode })}
        onDeleteVersion={version =>
          setSheet({ kind: "deleteVersion", secret: selectedSecret, version, only: selectedSecret.versions.length <= 1 })
        }
        onBindSecret={() => setSheet({ kind: "bind", secret: selectedSecret })}
        onEditBinding={binding => setSheet({ kind: "bind", secret: selectedSecret, editing: binding })}
        onUnbindSecret={binding => setSheet({ kind: "unbind", secret: selectedSecret, binding })}
        onDeleteSecret={() => setSheet({ kind: "delete", secret: selectedSecret })}
      />
    );
  };

  const activeSheet =
    sheet === null ? null : sheet.kind === "new" ? (
      <NewSecretSheet
        onClose={() => setSheet(null)}
        onSaved={saved => {
          setHoldingBanner(null);
          // MK9: update state immediately from the answer so navigating never flashes "Secret not found".
          setState(prev => {
            if (prev.status !== "ready") return prev;
            const created: VaultSecret = {
              name: saved.name,
              description: saved.description,
              kind: saved.kind,
              current: saved.version,
              versions: [
                {
                  version: saved.version,
                  created_at: saved.created_at,
                  created_by: saved.created_by,
                  revealed_at: null,
                  revealed_by: null,
                  reveal_count: 0,
                },
              ],
              bindings: [],
            };
            const others = prev.secrets.filter(s => s.name !== saved.name);
            return { ...prev, secrets: [...others, created].sort(byName) };
          });
          setReloadTick(t => t + 1);
          go({ place: "vault", name: saved.name }, {}, !wide, !wide ? "down" : null);
        }}
      />
    ) : sheet.kind === "version" ? (
      <NewVersionSheet
        secret={sheet.secret}
        onClose={() => setSheet(null)}
        onSaved={saved => {
          setHoldingBanner(saved.holding_older.length > 0 ? { secret: saved.name, version: saved.version, bindings: saved.holding_older } : null);
          setState(prev => {
            if (prev.status !== "ready") return prev;
            return {
              ...prev,
              secrets: prev.secrets.map(s =>
                s.name !== saved.name
                  ? s
                  : {
                      ...s,
                      description: saved.description,
                      current: saved.version,
                      versions: [
                        {
                          version: saved.version,
                          created_at: saved.created_at,
                          created_by: saved.created_by,
                          revealed_at: null,
                          revealed_by: null,
                          reveal_count: 0,
                        },
                        ...s.versions,
                      ],
                    },
              ),
            };
          });
          setReloadTick(t => t + 1);
        }}
      />
    ) : sheet.kind === "bind" ? (
      <BindSecretSheet
        secret={sheet.secret}
        editing={sheet.editing}
        onClose={() => setSheet(null)}
        onSaved={() => {
          setHoldingBanner(null);
          setReloadTick(t => t + 1);
        }}
      />
    ) : sheet.kind === "unbind" ? (
      <UnbindSecretSheet
        secret={sheet.secret}
        binding={sheet.binding}
        onClose={() => setSheet(null)}
        onUnbound={() => {
          setHoldingBanner(null);
          setReloadTick(t => t + 1);
        }}
      />
    ) : sheet.kind === "delete" ? (
      <DeleteSecretSheet
        secret={sheet.secret}
        onClose={() => setSheet(null)}
        onDeleted={() => leaveDeletedSecret(sheet.secret.name)}
      />
    ) : sheet.kind === "reveal" ? (
      <RevealSecretSheet
        secret={sheet.secret}
        version={sheet.version}
        mode={sheet.mode}
        onClose={() => setSheet(null)}
        onRevealed={audit => {
          setState(prev => {
            if (prev.status !== "ready") return prev;
            return {
              ...prev,
              secrets: prev.secrets.map(s =>
                s.name !== audit.name
                  ? s
                  : {
                      ...s,
                      versions: s.versions.map(v =>
                        v.version !== audit.version
                          ? v
                          : {
                              ...v,
                              revealed_at: audit.revealed_at,
                              revealed_by: audit.revealed_by,
                              reveal_count: audit.reveal_count,
                            },
                      ),
                    },
              ),
            };
          });
          setReloadTick(t => t + 1);
        }}
      />
    ) : (
      <DeleteVersionSheet
        secret={sheet.secret}
        version={sheet.version}
        only={sheet.only}
        onClose={() => setSheet(null)}
        onDeleted={secretRemoved => {
          if (secretRemoved) {
            leaveDeletedSecret(sheet.secret.name);
          } else {
            const targetSecret = sheet.secret.name;
            const removedVer = sheet.version;
            setHoldingBanner(null);
            setState(prev => {
              if (prev.status !== "ready") return prev;
              return {
                ...prev,
                secrets: prev.secrets.map(s => {
                  if (s.name !== targetSecret) return s;
                  const nextVersions = s.versions.filter(v => v.version !== removedVer);
                  return { ...s, versions: nextVersions, current: nextVersions[0]?.version ?? null };
                }),
              };
            });
            setReloadTick(t => t + 1);
          }
        }}
      />
    );

  // UX5, UX15: show a single full-width pane when loading, denied, failed, or empty without a selected secret.
  const singleWholePane = state.status !== "ready" || (isEmpty && selectedName === null);
  const narrowLabel = selectedName !== null ? plainShown(selectedName) : "Vault";

  return (
    <>
      {topBar}
      <LiveBanner />
      {singleWholePane ? (
        <Pane id="vault:whole" label="Vault" main print>
          {renderWholeState()}
        </Pane>
      ) : wide ? (
        <ListSplit
          controlsId="vault:list"
          class="vault-layout"
          print={selectedName === null}
          pane={
            <Pane id="vault:list" label="Secrets" class="vault-list-pane" main={selectedName === null} print={selectedName === null}>
              {renderList()}
            </Pane>
          }
        >
          <Pane id="vault:detail" label="Secret" class="vault-detail-pane" main={selectedName !== null} print={selectedName !== null} paneRef={paneRef}>
            {renderDetail()}
          </Pane>
        </ListSplit>
      ) : (
        <Pane id={selectedName === null ? "vault:list" : `vault:${selectedName}`} label={narrowLabel} main print paneRef={paneRef}>
          {selectedName === null ? renderList() : renderDetail()}
        </Pane>
      )}
      {activeSheet}
    </>
  );
}
