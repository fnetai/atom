// VT11 (the-vault.md): Where the shell lets a registry version run, lists each declared secret
// (`doc.secrets`), the Flownet CLI's one-line description (`doc.secretsSaid[name]`, clipped to 200
// characters and rendered MK13-isolated as the publisher's words, never as a suggestion of which
// secret to pick), and the secret currently bound to it. Allows administrators to configure `runs`
// and bind secrets with A27 proof via `PUT /api/v1/registry/@scope/name/<version>/runs`.

import { useEffect, useRef, useState } from "preact/hooks";
import { announce, asShown, plainShown } from "../announce";
import { api } from "../api";
import type { AtomSeen } from "../state";
import { Button } from "../ui/components";
import { Field } from "../ui/field";
import { PickerField } from "../ui/form-controls";
import { Sheet } from "../ui/sheet";
import { listVault, vaultErrorCode, vaultFailureText, type VaultSecret } from "../vault-data";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

interface VersionRunsInfo {
  file: string;
  flows: string[];
  roles?: Record<string, string[]>;
  direct?: boolean;
  secrets?: Record<string, string | { secret: string; version: number }>;
}

interface RegistryVersionResponse {
  version: {
    runs: VersionRunsInfo | false;
    yanked: boolean;
    withdrawn: boolean;
    doc?: Record<string, unknown>;
  };
}

interface BindingDraft {
  secret?: string;
  version?: number;
}

/** VT5: Flownet declared secret name grammar (`^[a-z][a-z0-9_]{0,63}$`). */
const DECLARED_SECRET_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const PUBLISHER_NOTE_MAX = 200;

/** VT11, MK13: clips `doc.secretsSaid[name]` to 200 code points and sanitizes control/BiDi chars. */
function publisherNoteOf(doc: Record<string, unknown> | undefined, name: string): string | null {
  const saidMap = doc?.secretsSaid;
  if (typeof saidMap !== "object" || saidMap === null || Array.isArray(saidMap)) return null;
  if (!Object.hasOwn(saidMap, name)) return null;
  const raw = (saidMap as Record<string, unknown>)[name];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const chars = [...trimmed];
  const clipped = chars.length > PUBLISHER_NOTE_MAX ? `${chars.slice(0, PUBLISHER_NOTE_MAX).join("")}` : trimmed;
  return plainShown(clipped);
}

/** Extracts valid declared secret names matching VT5's Flownet grammar from `version.doc.secrets`. */
function declaredSecretsOf(doc: Record<string, unknown> | undefined): string[] {
  const raw = doc?.secrets;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && DECLARED_SECRET_NAME.test(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/** Suggests initial `file` and `flows` from existing `runs` or `doc.entries.host`. */
function defaultsFor(runs: VersionRunsInfo | false, doc: Record<string, unknown> | undefined): { file: string; flows: string } {
  if (runs !== false) {
    return { file: runs.file, flows: runs.flows.join(", ") };
  }
  const entries = doc?.entries;
  const host = typeof entries === "object" && entries !== null && !Array.isArray(entries) ? (entries as Record<string, unknown>).host : undefined;
  const hostObj = typeof host === "object" && host !== null && !Array.isArray(host) ? (host as Record<string, unknown>) : undefined;
  const file = typeof hostObj?.file === "string" ? hostObj.file : "package/dist/host/esm/index.js";
  const flows =
    Array.isArray(hostObj?.flows) && hostObj.flows.every(f => typeof f === "string") && hostObj.flows.length > 0
      ? (hostObj.flows as string[]).join(", ")
      : "main";
  return { file, flows };
}

function focusField(id: string): void {
  setTimeout(() => document.querySelector<HTMLElement>(`dialog[open] #${id}`)?.focus());
}

/** VT11: sheet to configure `runs` and bind vault secrets for a registry version with A27 proof. */
function VersionRunsSheet({
  scope,
  entry,
  versionName,
  doc,
  currentRuns,
  declared,
  onClose,
  onSaved,
}: {
  scope: string;
  entry: string;
  versionName: string;
  doc: Record<string, unknown> | undefined;
  currentRuns: VersionRunsInfo | false;
  declared: string[];
  onClose: () => void;
  onSaved: (nextRuns: VersionRunsInfo) => void;
}) {
  const initial = defaultsFor(currentRuns, doc);
  const [file, setFile] = useState(initial.file);
  const [flowsText, setFlowsText] = useState(initial.flows);
  const [vaultSecrets, setVaultSecrets] = useState<VaultSecret[] | null>(null);
  const [vaultErr, setVaultErr] = useState<string | undefined>();
  const [bindings, setBindings] = useState<Record<string, BindingDraft>>(() => {
    const map: Record<string, BindingDraft> = Object.create(null);
    const existing = currentRuns !== false ? currentRuns.secrets : undefined;
    for (const name of declared) {
      const bound = existing !== undefined && Object.hasOwn(existing, name) ? existing[name] : undefined;
      if (typeof bound === "string") map[name] = { secret: bound };
      else if (typeof bound === "object" && bound !== null) map[name] = { secret: bound.secret, version: bound.version };
      else map[name] = {};
    }
    return map;
  });
  const [fileErr, setFileErr] = useState<string | undefined>();
  const [flowsErr, setFlowsErr] = useState<string | undefined>();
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

  useEffect(() => {
    if (declared.length === 0) {
      setVaultSecrets([]);
      return;
    }
    let gone = false;
    void (async () => {
      const collected: VaultSecret[] = [];
      let after: string | undefined;
      for (let pages = 0; pages < 10; pages++) {
        const res = await listVault({ limit: 100, ...(after ? { after } : {}) });
        if (gone) return;
        if (!res.ok || res.data === null) {
          setVaultErr(vaultFailureText(res));
          // Keep `vaultSecrets` null on error so pickers stay disabled rather than visually resetting to "Choose…".
          return;
        }
        collected.push(...res.data.secrets);
        if (res.data.next === null) break;
        after = res.data.next;
      }
      setVaultSecrets(collected);
    })();
    return () => {
      gone = true;
    };
  }, [declared.length]);

  const closeClean = () => {
    proof.clear();
    onClose();
  };

  const setSecretFor = (declaredName: string, secret: string | undefined) => {
    setBindings(prev => {
      const next: Record<string, BindingDraft> = Object.assign(Object.create(null), prev);
      next[declaredName] = secret === undefined ? {} : { secret };
      return next;
    });
    setFormErr(undefined);
  };

  const setVersionFor = (declaredName: string, versionText: string | undefined) => {
    setBindings(prev => {
      const next: Record<string, BindingDraft> = Object.assign(Object.create(null), prev);
      const cur = prev[declaredName] ?? {};
      if (cur.secret === undefined) return prev;
      next[declaredName] = versionText === undefined ? { secret: cur.secret } : { secret: cur.secret, version: Number(versionText) };
      return next;
    });
    setFormErr(undefined);
  };

  const submit = async () => {
    const cleanFile = file.trim();
    const flows = flowsText
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    const fErr = cleanFile === "" ? "A build file path is needed." : undefined;
    const flErr = flows.length === 0 ? "Enter at least one flow name." : undefined;
    const pIssue = proof.missingIssue();
    setFileErr(fErr);
    setFlowsErr(flErr);
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (fErr) return focusField("runs-file");
    if (flErr) return focusField("runs-flows");
    if (pIssue) {
      if (pIssue.target === "password") focusField("vault-proof-password");
      else if (pIssue.target === "code") focusField("vault-proof-code");
      return;
    }

    const auth = proof.payload();
    if (auth === null) return;

    // Only send `secrets` when the vault list loaded (otherwise omit to preserve existing bindings per VT5).
    const includeSecrets = declared.length > 0 && vaultSecrets !== null;
    const secretsPayload: Record<string, string | { secret: string; version: number }> = Object.create(null);
    if (includeSecrets) {
      for (const name of declared) {
        const b = bindings[name];
        if (b?.secret) {
          secretsPayload[name] = b.version !== undefined ? { secret: b.secret, version: b.version } : b.secret;
        }
      }
    }

    // Server preserves omitted `roles` and `direct` on `PUT …/runs` (AS3, VT5).
    setBusy(true);
    const res = await api<RegistryVersionResponse>(
      `/api/v1/registry/${encodeURIComponent(scope)}/${encodeURIComponent(entry)}/${encodeURIComponent(versionName)}/runs`,
      {
        method: "PUT",
        body: {
          runs: true,
          file: cleanFile,
          flows,
          ...(includeSecrets ? { secrets: secretsPayload } : {}),
          ...auth,
        },
      },
    );
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok || res.data === null || res.data.version.runs === false) {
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
    announce(`Run settings for ${asShown(entry)} ${asShown(versionName)} were saved.`);
    onClose();
    onSaved(res.data.version.runs);
  };

  return (
    <Sheet
      title={currentRuns === false ? "Let version run" : "Edit runs & secrets"}
      shown
      under={
        <bdi dir="auto">
          {plainShown(scope)}/{plainShown(entry)} {plainShown(versionName)}
        </bdi>
      }
      cancel="Cancel"
      focus="field"
      tall={declared.length > 0}
      primary={{ label: retry ? "Try again" : "Save", onClick: () => void submit(), busy }}
      onClose={closeClean}
    >
      <div class="vault-sheet-fields">
        {formErr ? (
          <p class="vault-sheet-error" role="alert">
            {formErr}
          </p>
        ) : null}
        {vaultErr ? (
          <p class="vault-sheet-error" role="status">
            {vaultErr}
          </p>
        ) : null}
        <Field
          label="Entry file"
          id="runs-file"
          value={file}
          error={fileErr}
          autoComplete="off"
          spellcheck={false}
          disabled={busy}
          onInput={event => {
            setFile((event.target as HTMLInputElement).value);
            setFileErr(undefined);
            setFormErr(undefined);
          }}
        />
        <Field
          label="Flows"
          id="runs-flows"
          value={flowsText}
          error={flowsErr}
          hint="Comma-separated flow names."
          autoComplete="off"
          spellcheck={false}
          disabled={busy}
          onInput={event => {
            setFlowsText((event.target as HTMLInputElement).value);
            setFlowsErr(undefined);
            setFormErr(undefined);
          }}
        />
        {declared.length > 0 ? (
          <>
            <p class="vault-proof-title">Secrets declared by this version</p>
            {vaultSecrets !== null && vaultSecrets.length === 0 ? (
              <p class="vault-sub">No secrets are in the vault yet. Create secrets under System → Vault to bind them here.</p>
            ) : null}
            {declared.map(name => {
              const note = publisherNoteOf(doc, name);
              const draft = bindings[name] ?? {};
              const baseOptions = (vaultSecrets ?? []).map(s => ({
                value: s.name,
                label: <bdi dir="auto">{plainShown(s.name)}</bdi>,
              }));
              // Keep any currently bound secret visible even if absent from the fetched page.
              const secretOptions =
                draft.secret && !baseOptions.some(o => o.value === draft.secret)
                  ? [{ value: draft.secret, label: <bdi dir="auto">{plainShown(draft.secret)}</bdi> }, ...baseOptions]
                  : baseOptions;
              const chosenSecret = draft.secret ? vaultSecrets?.find(s => s.name === draft.secret) : undefined;
              const versionOptions = (chosenSecret?.versions ?? []).map(v => ({
                value: String(v.version),
                label: v.version === chosenSecret?.current ? `v${v.version} (current)` : `v${v.version}`,
              }));
              return (
                <div key={name} class="runs-binding-editor">
                  <PickerField
                    id={`runs-secret-${name}`}
                    label={
                      <span class="vault-mono">
                        <bdi dir="auto">{plainShown(name)}</bdi>
                      </span>
                    }
                    sheetTitle={`Secret for ${asShown(name)}`}
                    description={
                      note !== null ? (
                        <span class="runs-publisher-note">
                          Publisher note: <bdi dir="auto">{note}</bdi>
                        </span>
                      ) : undefined
                    }
                    optional
                    options={secretOptions}
                    value={draft.secret}
                    disabled={busy || vaultSecrets === null || (secretOptions.length === 0 && !draft.secret)}
                    onChange={val => setSecretFor(name, val)}
                  />
                  {draft.secret && versionOptions.length > 0 ? (
                    <PickerField
                      id={`runs-secret-ver-${name}`}
                      label="Version"
                      sheetTitle={`Version of ${asShown(draft.secret)}`}
                      description="Leave blank to follow the latest version."
                      optional
                      options={versionOptions}
                      value={draft.version !== undefined ? String(draft.version) : undefined}
                      disabled={busy}
                      onChange={val => setVersionFor(name, val)}
                    />
                  ) : null}
                </div>
              );
            })}
          </>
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

/** MK7, MK11, VT5: Destructive confirmation sheet for `PUT …/runs` `{ runs: false }` (clears secret bindings & role mappings). */
function StopRunningSheet({
  scope,
  entry,
  versionName,
  boundCount,
  onClose,
  onStopped,
}: {
  scope: string;
  entry: string;
  versionName: string;
  boundCount: number;
  onClose: () => void;
  onStopped: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const [formErr, setFormErr] = useState<string | undefined>();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const submit = async () => {
    setBusy(true);
    setFormErr(undefined);
    const res = await api<RegistryVersionResponse>(
      `/api/v1/registry/${encodeURIComponent(scope)}/${encodeURIComponent(entry)}/${encodeURIComponent(versionName)}/runs`,
      { method: "PUT", body: { runs: false } },
    );
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok) {
      setRetry(res.status === 0);
      setFormErr(vaultFailureText(res));
      return;
    }
    announce(`Stopped runs for ${asShown(entry)} ${asShown(versionName)}.`);
    onClose();
    onStopped();
  };

  return (
    <Sheet
      title="Stop running this version?"
      shown
      under={
        <bdi dir="auto">
          {plainShown(scope)}/{plainShown(entry)} {plainShown(versionName)}
        </bdi>
      }
      cancel="Cancel"
      primary={{ label: retry ? "Try again" : "Stop running", danger: true, onClick: () => void submit(), busy }}
      onClose={onClose}
    >
      <div class="vault-sheet-fields">
        <p class="vault-sheet-warn">
          {boundCount > 0
            ? `This version will no longer run, and its ${boundCount === 1 ? "secret binding" : `${boundCount} secret bindings`} and role mappings will be cleared. The secrets themselves stay in the vault.`
            : "This version will no longer run, and any role mappings on it will be cleared."}
        </p>
        {formErr ? (
          <p class="vault-sheet-error" role="alert">
            {formErr}
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}

/** VT11: Inspector section for a registry version atom (`System → registry → @scope → entry → <version>`). */
export function VersionRuns({
  scope,
  entry,
  version,
}: {
  scope: string;
  entry: string;
  version: AtomSeen;
}) {
  const [runs, setRuns] = useState<VersionRunsInfo | false | null>(null);
  const [withdrawn, setWithdrawn] = useState(false);
  const [canRun, setCanRun] = useState(false);
  const [editing, setEditing] = useState(false);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    let gone = false;
    setRuns(null);
    setCanRun(false);
    setEditing(false);
    setStopping(false);
    const base = `/api/v1/registry/${encodeURIComponent(scope)}/${encodeURIComponent(entry)}`;
    void Promise.all([
      api<RegistryVersionResponse>(`${base}/${encodeURIComponent(version.name)}`, { passive: true }),
      api<{ publish: boolean; runs: boolean }>(`${base}/can`, { passive: true }),
    ]).then(([verRes, canRes]) => {
      if (gone) return;
      if (verRes.ok && verRes.data !== null) {
        setRuns(verRes.data.version.runs);
        setWithdrawn(verRes.data.version.withdrawn === true);
      }
      if (canRes.ok && canRes.data !== null) {
        setCanRun(canRes.data.runs === true);
      }
    });
    return () => {
      gone = true;
    };
  }, [scope, entry, version.id, version.name]);

  const declared = declaredSecretsOf(version.doc);
  const boundMap = runs !== null && runs !== false ? runs.secrets : undefined;
  const boundCount = boundMap !== undefined ? Object.keys(boundMap).length : 0;

  if (runs === null && declared.length === 0) return null;

  return (
    <section class="runs-section" aria-labelledby="runs-section-heading">
      <h3 class="runs-heading" id="runs-section-heading">
        Flow runs
      </h3>
      {runs !== null ? (
        <p class="vault-sub">
          {runs === false ? (
            withdrawn ? (
              "Withdrawn — cannot run."
            ) : (
              "Not allowed to run."
            )
          ) : (
            <>
              Allowed (<bdi dir="auto">{plainShown(runs.file)}</bdi> ·{" "}
              {runs.flows.map((f, i) => (
                <span key={f}>
                  {i > 0 ? ", " : null}
                  <bdi dir="auto">{plainShown(f)}</bdi>
                </span>
              ))}
              )
            </>
          )}
        </p>
      ) : null}

      {declared.length > 0 ? (
        <div class="vault-sheet-fields">
          <h4 class="runs-heading">Declared secrets</h4>
          {declared.map(name => {
            const note = publisherNoteOf(version.doc, name);
            const bound = boundMap !== undefined && Object.hasOwn(boundMap, name) ? boundMap[name] : undefined;
            const boundLabel =
              typeof bound === "string"
                ? `${plainShown(bound)} (latest)`
                : typeof bound === "object" && bound !== null
                  ? `${plainShown(bound.secret)} (v${bound.version})`
                  : null;
            return (
              <div key={name} class="runs-secret-item" data-declared-secret={name}>
                <span class="runs-secret-name">
                  <bdi dir="auto">{plainShown(name)}</bdi>
                </span>
                {note !== null ? (
                  <p class="runs-publisher-note">
                    Publisher note: <bdi dir="auto">{note}</bdi>
                  </p>
                ) : null}
                {boundLabel !== null ? (
                  <span class="runs-bound-line">
                    Bound to <bdi dir="auto">{boundLabel}</bdi>
                  </span>
                ) : canRun ? (
                  <span class="runs-bound-line">Not bound</span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Only allow editing once `runs` has been loaded so existing roles/direct/secrets can never be clobbered. */}
      {runs !== null && canRun && !withdrawn ? (
        <div class="vault-actions">
          <Button kind="plain" onClick={() => setEditing(true)}>
            {runs === false ? "Let run…" : "Edit runs & secrets…"}
          </Button>
          {runs !== false ? (
            <Button kind="quiet" onClick={() => setStopping(true)}>
              Stop running…
            </Button>
          ) : null}
        </div>
      ) : null}

      {stopping && runs !== null && runs !== false ? (
        <StopRunningSheet
          scope={scope}
          entry={entry}
          versionName={version.name}
          boundCount={boundCount}
          onClose={() => setStopping(false)}
          onStopped={() => setRuns(false)}
        />
      ) : null}

      {editing && runs !== null ? (
        <VersionRunsSheet
          scope={scope}
          entry={entry}
          versionName={version.name}
          doc={version.doc}
          currentRuns={runs}
          declared={declared}
          onClose={() => setEditing(false)}
          onSaved={nextRuns => setRuns(nextRuns)}
        />
      ) : null}
    </section>
  );
}
