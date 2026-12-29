// OW4, OW11, OW14: WebAuthn base64url + credential helpers shared lazily by Welcome, SignIn, and You.
// Never statically imported by Home (SH4).

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function toBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function isPasskeyOrigin(): boolean {
  if (typeof location === "undefined") return false;
  const host = location.hostname.toLowerCase();
  if (host === "localhost") return location.protocol === "http:" || location.protocol === "https:";
  if (location.protocol !== "https:") return false;
  // A20: WebAuthn refuses IPv4 / IPv6 literals as a relying party id.
  if (host.startsWith("[") || host.includes(":") || /^\d+(?:\.\d+)*$/.test(host)) return false;
  return true;
}

export function webAuthnSupported(): boolean {
  return (
    isPasskeyOrigin() &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials?.create === "function" &&
    typeof navigator.credentials?.get === "function" &&
    typeof PublicKeyCredential !== "undefined"
  );
}

/** OW11: checks whether the device offers a platform authenticator (Touch ID, Face ID, Windows Hello, etc.). */
export async function hasPlatformAuthenticator(): Promise<boolean> {
  if (!webAuthnSupported()) return false;
  if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== "function") return false;
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

export interface CreationOptionsJson {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: PublicKeyCredentialType; alg: number }>;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
  timeout?: number;
  excludeCredentials?: Array<{ id: string; type: PublicKeyCredentialType }>;
}

/** Runs `navigator.credentials.create` from server JSON options and returns the JSON payload for Atom. */
export async function createPasskeyResponse(options: CreationOptionsJson): Promise<{
  id: string;
  rawId: string;
  authenticatorAttachment?: AuthenticatorAttachment | null;
  response: { clientDataJSON: string; attestationObject: string };
} | null> {
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: fromBase64Url(options.challenge),
    rp: options.rp,
    user: {
      id: fromBase64Url(options.user.id),
      name: options.user.name,
      displayName: options.user.displayName,
    },
    pubKeyCredParams: options.pubKeyCredParams,
    authenticatorSelection: options.authenticatorSelection,
    attestation: options.attestation,
    timeout: options.timeout,
    excludeCredentials: (options.excludeCredentials ?? []).map(c => ({
      id: fromBase64Url(c.id),
      type: c.type,
    })),
  };
  const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (cred === null) return null;
  const resp = cred.response as AuthenticatorAttestationResponse;
  const attachment =
    cred.authenticatorAttachment === "platform" || cred.authenticatorAttachment === "cross-platform"
      ? cred.authenticatorAttachment
      : null;
  return {
    id: cred.id,
    rawId: toBase64Url(cred.rawId),
    ...(attachment !== null ? { authenticatorAttachment: attachment } : {}),
    response: {
      clientDataJSON: toBase64Url(resp.clientDataJSON),
      attestationObject: toBase64Url(resp.attestationObject),
    },
  };
}

export interface RequestOptionsJson {
  challenge: string;
  rpId?: string;
  timeout?: number;
  userVerification?: UserVerificationRequirement;
  allowCredentials?: Array<{ id: string; type: PublicKeyCredentialType }>;
}

/** Runs `navigator.credentials.get` from server JSON options and returns the JSON payload for Atom. */
export async function getPasskeyResponse(options: RequestOptionsJson): Promise<{
  id: string;
  rawId: string;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string };
} | null> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: fromBase64Url(options.challenge),
    ...(options.rpId ? { rpId: options.rpId } : {}),
    ...(options.timeout ? { timeout: options.timeout } : {}),
    ...(options.userVerification ? { userVerification: options.userVerification } : {}),
    allowCredentials: (options.allowCredentials ?? []).map(c => ({
      id: fromBase64Url(c.id),
      type: c.type,
    })),
  };
  const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (cred === null) return null;
  const resp = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: toBase64Url(cred.rawId),
    response: {
      clientDataJSON: toBase64Url(resp.clientDataJSON),
      authenticatorData: toBase64Url(resp.authenticatorData),
      signature: toBase64Url(resp.signature),
      ...(resp.userHandle && resp.userHandle.byteLength > 0 ? { userHandle: toBase64Url(resp.userHandle) } : {}),
    },
  };
}
