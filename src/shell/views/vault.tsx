// VT9, VT11 (the-vault.md): Vault in the shell, under System for administrators who may list it.
// Lists secrets (name, description, current version, last read), inspects one secret (versions,
// bindings, reads), and opens sheets for New secret, New version, Remove version, and Delete
// secret with multiline masked-until-Show value fields (never type="password", emptied on close
// including DOM value, never kept in UX5) and A27 proof.

import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { again, canGoBackTo, go, replacePath, syncDocumentTitle, up } from "../address";
import { announce, asShown, plainShown } from "../announce";
import { focusViewTitle, useListFocus } from "../live";
import { putBack } from "../panes";
import { openFind, scrollTo, tries, vaultSecret } from "../state";
import { AlertIcon, Banner, Button, Empty, List, LiveBanner, Pane, Row, Section, TopBar, Waiting } from "../ui/components";
import { Crumbs, type Crumb } from "../ui/crumbs";
import { EmptyView } from "../ui/empty-view";
import { Field } from "../ui/field";
import { VaultIcon } from "../ui/icons";
import { columns, sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import {
  deleteVaultSecret,
  deleteVaultVersion,
  isShortForLeakGuard,
  latestReadOf,
  listVault,
  putVaultSecret,
  secretDescriptionWrong,
  secretNameWrong,
  secretValueWrong,
  vaultErrorCode,
  vaultFailureText,
  type HoldingOlderBinding,
  type PutSecretResult,
  type VaultSecret,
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
  | { kind: "delete"; secret: VaultSecret }
  | { kind: "deleteVersion"; secret: VaultSecret; version: number; only: boolean };

/** Code-point order matching the store's own ordering of names. */
const byName = (a: VaultSecret, b: VaultSecret): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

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
          ? "This value has fewer than 8 characters, so Atom’s output leak guard will not scan for it."
          : "Written once and never shown again. Values under 8 characters are not checked by the output leak guard."}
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

/** VT11, MK7: Delete secret sheet (`DELETE /api/v1/vault/:name`) with `focus="cancel"` and A27 proof. */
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
      focus="cancel"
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
      focus="cancel"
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

/** VT11: Secret inspector (versions, bindings, reads, New version, Remove version, Delete secret). */
function SecretInspector({
  secret,
  holdingOlder,
  onNewVersion,
  onDeleteVersion,
  onDeleteSecret,
}: {
  secret: VaultSecret;
  holdingOlder: { version: number; bindings: HoldingOlderBinding[] } | null;
  onNewVersion: () => void;
  onDeleteVersion: (version: number) => void;
  onDeleteSecret: () => void;
}) {
  const latestRead = latestReadOf(secret);
  const versionsRef = useRef<HTMLDivElement>(null);
  useListFocus(
    versionsRef,
    secret.versions.map(v => `vault-ver:${v.version}`),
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
                        {secret.current === v.version ? <span class="vault-badge current">Current</span> : null}
                      </div>
                      <span class="vault-sub">{saidWhenFully(v.created_at)}</span>
                    </div>
                    <Button
                      kind="quiet"
                      liveId={`vault-ver:${v.version}`}
                      label={`Remove version ${v.version}`}
                      onClick={() => onDeleteVersion(v.version)}
                    >
                      Remove
                    </Button>
                  </div>
                </li>
              ))}
            </List>
          )}
        </Section>
      </div>

      <Section id="vault-bindings-heading" title="Bindings & reads">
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
                      <span class="vault-badge">
                        <bdi dir="auto">{plainShown(b.version)}</bdi>
                      </span>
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
                </div>
              </li>
            ))}
          </List>
        )}
      </Section>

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
        Secrets you save here stay sealed and are handed only to flows you bind them to.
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
        onDeleteVersion={version =>
          setSheet({ kind: "deleteVersion", secret: selectedSecret, version, only: selectedSecret.versions.length <= 1 })
        }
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
              versions: [{ version: saved.version, created_at: saved.created_at, created_by: saved.created_by }],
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
                      versions: [{ version: saved.version, created_at: saved.created_at, created_by: saved.created_by }, ...s.versions],
                    },
              ),
            };
          });
          setReloadTick(t => t + 1);
        }}
      />
    ) : sheet.kind === "delete" ? (
      <DeleteSecretSheet
        secret={sheet.secret}
        onClose={() => setSheet(null)}
        onDeleted={() => leaveDeletedSecret(sheet.secret.name)}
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
        <div class="vault-layout">
          <Pane id="vault:list" label="Secrets" class="vault-list-pane" main={selectedName === null} print={selectedName === null}>
            {renderList()}
          </Pane>
          <Pane id="vault:detail" label="Secret" class="vault-detail-pane" main={selectedName !== null} print={selectedName !== null} paneRef={paneRef}>
            {renderDetail()}
          </Pane>
        </div>
      ) : (
        <Pane id={selectedName === null ? "vault:list" : `vault:${selectedName}`} label={narrowLabel} main print paneRef={paneRef}>
          {selectedName === null ? renderList() : renderDetail()}
        </Pane>
      )}
      {activeSheet}
    </>
  );
}
