// OpenID providers as they are kept (A23 to A26, A36): a provider under `idps`, with its client
// secret sealed; and a user's link to a provider, found by the digest of issuer and subject.

import { createHash } from "node:crypto";
import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { seal, unseal } from "../secrets";
import { folderOf, iso, USER } from "./folders";

export const PROVIDER = "atom.idp";
export const LINK = "atom.user.idp";

/** A25: who may come in by a provider: nobody new (the start), anyone it vouches for, or only addresses of named domains. */
export type Admits = "nobody" | "anyone" | { domains: string[] };

export interface ProviderSpec {
  name: string;
  label: string;
  issuer: string;
  clientId: string;
  /** Null keeps the secret kept; a text replaces it; "" takes it away (a public client). */
  clientSecret: string | null;
  admits: Admits;
}

/** A provider, by its id, if it is one: an `atom.idp` right under `idps`; else null. */
export async function providerOf(kernel: KernelReader, id: Id): Promise<Atom | null> {
  const provider = await kernel.get(id);
  const idps = await kernel.byUrn("idps");
  return provider !== null && idps !== null && provider.type === PROVIDER && provider.parent_id === idps.id ? provider : null;
}

/** Every provider, in the order of their names. */
export async function providersOf(kernel: KernelReader): Promise<Atom[]> {
  const idps = await kernel.byUrn("idps");
  if (idps === null) return [];
  return (await kernel.children(idps.id, { limit: 1000 })).atoms.filter(atom => atom.type === PROVIDER);
}

/** A35: a provider as it may be shown: without its secret, saying only whether one is kept. */
export function shownProvider(provider: Atom) {
  const { label, issuer, client_id, admits, client_secret } = provider.doc;
  return { id: provider.id, name: provider.name, label, issuer, client_id, admits, secret: typeof client_secret === "string" };
}

/** A36: what the client secret is sealed for: the provider's atom, its issuer and the field, so that it opens for no other issuer. */
function sealedFor(id: Id, issuer: string): string {
  return `${id}\n${issuer}\nclient_secret`;
}

/** A36: the client secret, opened for the provider's atom and its issuer as they are now. */
export function providerSecret(key: Uint8Array, provider: Atom): string | null {
  const sealed = provider.doc.client_secret;
  if (typeof sealed !== "string") return null;
  const opened = unseal(key, sealedFor(provider.id, String(provider.doc.issuer)), sealed);
  return opened === null ? null : opened.toString("utf8");
}

/** A23 to A26: a provider made, or changed in place; its secret sealed (A36). */
export async function keepProvider(kernel: KernelWriter, key: Uint8Array, spec: ProviderSpec, id: Id | null): Promise<Atom> {
  const doc: JsonObject = { name: spec.name, type: PROVIDER, label: spec.label, issuer: spec.issuer, client_id: spec.clientId, admits: spec.admits as JsonObject | string };
  if (id === null) {
    const idps = (await kernel.byUrn("idps"))!;
    if ((await kernel.child(idps.id, spec.name)) !== null) throw new AtomError("atom.name_taken", spec.name);
    const made = await kernel.create({ parent_id: idps.id, doc });
    return spec.clientSecret === null || spec.clientSecret === "" ? made : kernel.update(made.id, { doc: { ...made.doc, client_secret: seal(key, sealedFor(made.id, spec.issuer), Buffer.from(spec.clientSecret)) } });
  }
  const there = await providerOf(kernel, id);
  if (there === null) throw new AtomError("atom.not_found");
  // A35: a secret is given only to the issuer it was given for: a new issuer comes with its own, or with none.
  if (spec.clientSecret === null && spec.issuer !== there.doc.issuer && typeof there.doc.client_secret === "string") {
    throw new AtomError("input.invalid", 'client_secret: a new issuer comes with its client secret ("" for none)');
  }
  const kept = spec.clientSecret === null ? there.doc.client_secret : spec.clientSecret === "" ? undefined : seal(key, sealedFor(id, spec.issuer), Buffer.from(spec.clientSecret));
  return kernel.update(id, { doc: { ...doc, ...(typeof kept === "string" ? { client_secret: kept } : {}) } });
}

/** A24: what a link is found by: the SHA-256 of the issuer and the subject, in hex. */
function linkDigest(issuer: string, subject: string): string {
  return createHash("sha256").update(`${issuer}\n${subject}`).digest("hex");
}

/**
 * A24: whether a link still signs in: its provider is there, with the issuer the link was made
 * under; a link made before links said their issuer holds while its provider is there.
 */
export async function linkHolds(kernel: KernelReader, link: Atom): Promise<boolean> {
  const provider = await providerOf(kernel, String(link.doc.provider));
  return provider !== null && (typeof link.doc.issuer !== "string" || link.doc.issuer === provider.doc.issuer);
}

/** A24: the user a provider's identity is linked to, by issuer and subject; only a link in a user's folder under `sign-in`. */
export async function linkedUser(kernel: KernelReader, issuer: string, subject: string): Promise<Atom | null> {
  const link = await kernel.byUrn(`idp/${linkDigest(issuer, subject)}`);
  if (link === null || link.type !== LINK) return null;
  const folder = link.parent_id === null ? null : await kernel.get(link.parent_id);
  const user = folder === null || folder.parent_id !== (await kernel.byUrn("sign-in"))?.id ? null : await kernel.get(folder.name);
  return user !== null && user.type === USER ? user : null;
}

/** A24: a user linked to a provider's identity; one identity is one user's. */
export async function keepLink(kernel: KernelWriter, user: Id, provider: Atom, issuer: string, subject: string, email: string | null): Promise<Atom> {
  const digest = linkDigest(issuer, subject);
  if ((await kernel.byUrn(`idp/${digest}`)) !== null) throw new AtomError("sign_in.refused");
  const folder = await folderOf(kernel, "sign-in", user, true);
  return kernel.create({
    parent_id: folder.id,
    doc: { name: `idp-${digest.slice(0, 16)}`, type: LINK, provider: provider.id, issuer, label: provider.doc.label ?? provider.name, email, at: iso(Date.now()) },
    urn: `idp/${digest}`,
  });
}
