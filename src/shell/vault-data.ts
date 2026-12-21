// VT9, VT11, VT17: Vault API client, validation, and A27 proof helpers.
// Lazily loaded only by Vault and registry version runs views (SH4: zero bytes in Home).
// Never persists or logs any secret value or proof credential.

import { api, type Answer } from "./api";
import { said } from "./words";

/** VT1: secret name syntax (`^[a-z][a-z0-9_.-]{0,63}$`). */
export const SECRET_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
/** VT2: maximum UTF-8 bytes of a secret value. */
export const VALUE_BYTES_MAX = 32_768;
/** VT1: maximum code points of a secret description. */
export const DESCRIPTION_CHARS_MAX = 200;
/** VT8: values shorter than 8 code points (trimmed) are not scanned by the output leak guard. */
export const LEAK_GUARD_MIN_CHARS = 8;

export interface VaultVersion {
  version: number;
  created_at: string;
  created_by: string | null;
  revealed_at: string | null;
  revealed_by: { id: string; name: string | null } | null;
  reveal_count: number;
}

export interface RevealVersionResult {
  name: string;
  version: number;
  value: string;
  revealed_at: string;
  revealed_by: { id: string; name: string | null };
  reveal_count: number;
}

export interface VaultBinding {
  entry: string;
  entry_id: string;
  version: string;
  name: string;
  bound_version: number | null;
  read_at: string | null;
  read_by: { id: string; leg: number } | null;
}

export interface VaultTarget {
  scope: string;
  entry_name: string;
  entry: string;
  entry_id: string;
  version: string;
  file: string;
  flows: string[];
  declared: string[];
  secrets_said: Record<string, string>;
  secrets: Record<string, string | { secret: string; version: number }>;
}

export interface VaultTargetsResult {
  targets: VaultTarget[];
  truncated: boolean;
}

export interface RegistryVersionRunsInfo {
  file: string;
  flows: string[];
  secrets?: Record<string, string | { secret: string; version: number }>;
}

export interface VaultSecret {
  name: string;
  description: string;
  kind: string;
  current: number | null;
  versions: VaultVersion[];
  bindings: VaultBinding[];
}

export interface VaultListPage {
  secrets: VaultSecret[];
  next: string | null;
}

export interface HoldingOlderBinding {
  entry: string;
  entry_id: string;
  version: string;
  name: string;
  bound_version: number;
}

export interface PutSecretResult {
  name: string;
  description: string;
  kind: string;
  version: number;
  created_at: string;
  created_by: string | null;
  holding_older: HoldingOlderBinding[];
}

export interface DeleteVersionResult {
  removed: string;
  version: number;
  secret_removed: boolean;
}

export interface ProofPayload {
  current?: string;
  code?: string;
  proof?: string;
}

export interface UserWay {
  id: string;
  kind: "password" | "app" | "recovery" | "passkey" | "provider";
  name?: string;
}

const encoder = new TextEncoder();

export function secretNameWrong(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return "A secret name is needed.";
  if (!SECRET_NAME.test(trimmed)) {
    return "Start with a lowercase letter and use only lowercase letters, digits, dots, hyphens, or underscores (at most 64 characters).";
  }
  return null;
}

export function secretDescriptionWrong(description: string): string | null {
  if (/[\u0000-\u001f\u007f-\u009f]/.test(description)) return "Descriptions must be plain text on one line.";
  if ([...description].length > DESCRIPTION_CHARS_MAX) return `Descriptions may be at most ${DESCRIPTION_CHARS_MAX} characters.`;
  return null;
}

export function secretValueWrong(value: string): string | null {
  const bytes = encoder.encode(value).length;
  if (bytes === 0) return "A secret value is needed.";
  if (bytes > VALUE_BYTES_MAX) return "This value is too long (at most 32 KiB).";
  return null;
}

export function isShortForLeakGuard(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && [...trimmed].length < LEAK_GUARD_MIN_CHARS;
}

/** Most recent `read_at` ISO timestamp across a secret's bindings, or null if never read. */
export function latestReadOf(secret: VaultSecret): string | null {
  let latest: string | null = null;
  for (const b of secret.bindings) {
    if (b.read_at !== null && (latest === null || b.read_at > latest)) latest = b.read_at;
  }
  return latest;
}

/** Extracts Atom's failure code from an unsuccessful API response, if present. */
export function vaultErrorCode(answer: Answer): string | undefined {
  const data = answer.data as { error?: unknown } | null;
  return typeof data?.error === "string" ? data.error : undefined;
}

/** Human-readable failure text for vault or proof API responses (never echoes any secret value). */
export function vaultFailureText(answer: Answer): string {
  if (answer.status === 0) return said("network.failed");
  const code = vaultErrorCode(answer);
  const data = answer.data as { wait?: unknown } | null;
  if ((code === "sign_in.too_many" || code === "vault.too_many") && typeof data?.wait === "number") {
    return `${said(code)} Try again in ${data.wait} seconds.`;
  }
  return said(code);
}

export function listVault(opts: { limit?: number; after?: string; passive?: boolean } = {}): Promise<Answer<VaultListPage>> {
  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts.after !== undefined) params.set("after", opts.after);
  const qs = params.toString();
  return api<VaultListPage>(qs ? `/api/v1/vault?${qs}` : "/api/v1/vault", { passive: opts.passive });
}

export function listVaultTargets(): Promise<Answer<VaultTargetsResult>> {
  return api<VaultTargetsResult>("/api/v1/vault/targets");
}

export function getRegistryVersionRuns(
  scope: string,
  entryName: string,
  version: string,
): Promise<Answer<{ version: { runs: RegistryVersionRunsInfo | false; withdrawn?: boolean } }>> {
  return api<{ version: { runs: RegistryVersionRunsInfo | false; withdrawn?: boolean } }>(
    `/api/v1/registry/${encodeURIComponent(scope)}/${encodeURIComponent(entryName)}/${encodeURIComponent(version)}`,
  );
}

export function putRegistryVersionRuns(
  scope: string,
  entryName: string,
  version: string,
  body: {
    runs: true;
    file: string;
    flows: string[];
    secrets: Record<string, string | { secret: string; version: number }>;
  } & ProofPayload,
): Promise<Answer<{ version: { runs: RegistryVersionRunsInfo | false } }>> {
  return api<{ version: { runs: RegistryVersionRunsInfo | false } }>(
    `/api/v1/registry/${encodeURIComponent(scope)}/${encodeURIComponent(entryName)}/${encodeURIComponent(version)}/runs`,
    { method: "PUT", body },
  );
}

export function putVaultSecret(
  name: string,
  body: { value: string; description?: string } & ProofPayload,
): Promise<Answer<PutSecretResult>> {
  return api<PutSecretResult>(`/api/v1/vault/${encodeURIComponent(name)}`, {
    method: "PUT",
    body,
  });
}

export function deleteVaultSecret(name: string, proof: ProofPayload): Promise<Answer<{ removed: string }>> {
  return api<{ removed: string }>(`/api/v1/vault/${encodeURIComponent(name)}`, {
    method: "DELETE",
    body: proof,
  });
}

export function deleteVaultVersion(
  name: string,
  version: number,
  proof: ProofPayload,
): Promise<Answer<DeleteVersionResult>> {
  return api<DeleteVersionResult>(`/api/v1/vault/${encodeURIComponent(name)}/versions/${version}`, {
    method: "DELETE",
    body: proof,
  });
}

/** VT14, VT17: reveals one version of a secret with a fresh A27 proof (abortable). */
export function revealVaultVersion(
  name: string,
  version: number,
  proof: ProofPayload,
  signal?: AbortSignal,
): Promise<Answer<RevealVersionResult>> {
  return api<RevealVersionResult>(`/api/v1/vault/${encodeURIComponent(name)}/versions/${version}/reveal`, {
    method: "POST",
    body: proof,
    signal,
  });
}

export function listMyWays(): Promise<Answer<{ ways: UserWay[] }>> {
  return api<{ ways: UserWay[] }>("/api/v1/me/ways", { passive: true });
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function toBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A27: obtains a single-use passkey proof ticket for the active session (abortable on unmount). */
export async function obtainPasskeyProof(signal?: AbortSignal): Promise<{ proof: string; until: string } | { error: string }> {
  if (typeof navigator === "undefined" || typeof navigator.credentials?.get !== "function" || typeof PublicKeyCredential === "undefined") {
    return { error: "Passkeys are not supported in this browser." };
  }
  const optRes = await api<{
    challenge: string;
    rpId?: string;
    timeout?: number;
    userVerification?: UserVerificationRequirement;
    allowCredentials?: Array<{ id: string; type: PublicKeyCredentialType; transports?: AuthenticatorTransport[] }>;
  }>("/api/v1/me/proof/passkey/options", { method: "POST", body: {}, signal });
  if (signal?.aborted) return { error: "Passkey verification was cancelled." };
  if (!optRes.ok || optRes.data === null) return { error: vaultFailureText(optRes) };
  try {
    const publicKey: PublicKeyCredentialRequestOptions = {
      challenge: fromBase64Url(optRes.data.challenge),
      ...(optRes.data.rpId ? { rpId: optRes.data.rpId } : {}),
      ...(optRes.data.timeout ? { timeout: optRes.data.timeout } : {}),
      ...(optRes.data.userVerification ? { userVerification: optRes.data.userVerification } : {}),
      allowCredentials: (optRes.data.allowCredentials ?? []).map(c => ({
        id: fromBase64Url(c.id),
        type: c.type,
        ...(c.transports ? { transports: c.transports } : {}),
      })),
    };
    const cred = (await navigator.credentials.get({ publicKey, ...(signal ? { signal } : {}) })) as PublicKeyCredential | null;
    if (signal?.aborted || cred === null) return { error: "Passkey verification was cancelled." };
    const resp = cred.response as AuthenticatorAssertionResponse;
    const verifyRes = await api<{ proof: string; until: string }>("/api/v1/me/proof/passkey", {
      method: "POST",
      signal,
      body: {
        id: cred.id,
        rawId: toBase64Url(cred.rawId),
        response: {
          clientDataJSON: toBase64Url(resp.clientDataJSON),
          authenticatorData: toBase64Url(resp.authenticatorData),
          signature: toBase64Url(resp.signature),
          ...(resp.userHandle && resp.userHandle.byteLength > 0 ? { userHandle: toBase64Url(resp.userHandle) } : {}),
        },
      },
    });
    if (signal?.aborted) return { error: "Passkey verification was cancelled." };
    if (!verifyRes.ok || verifyRes.data === null) return { error: vaultFailureText(verifyRes) };
    return verifyRes.data;
  } catch {
    return { error: "Passkey verification did not complete." };
  }
}
