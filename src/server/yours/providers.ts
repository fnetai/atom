// The OpenID providers, for the administrators (A23 to A26, A35, A36, W4): seen without their
// secrets, made, changed and removed with the permission on `idps` and proof of the one who asks.

import { AtomError, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { writingAs } from "../asker";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { discover, issuerAllowed } from "../oidc";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { type Admits, keepProvider, providerOf, providersOf, type ProviderSpec, shownProvider } from "../store/providers";
import { keepsAWay, waysOn } from "./kept";
import { proven } from "./proof";
import { mayOn, withSession } from "./shared";

/** A25: a domain as it is let in: lower case letters, digits, hyphens and dots. */
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function text(value: unknown, field: string, most: number): string {
  if (typeof value !== "string" || value.trim() === "" || [...value].length > most) throw new AtomError("input.invalid", `${field}: 1 to ${most} characters`);
  return value.trim();
}

function admitsOf(value: unknown): Admits {
  if (value === undefined || value === "nobody") return "nobody";
  if (value === "anyone") return "anyone";
  const domains = (value as { domains?: unknown } | null)?.domains;
  if (typeof value === "object" && value !== null && Array.isArray(domains) && domains.length > 0 && domains.length <= 100) {
    const named = domains.map(domain => (typeof domain === "string" ? domain.trim().toLowerCase() : ""));
    if (named.every(domain => DOMAIN.test(domain))) return { domains: [...new Set(named)] };
  }
  throw new AtomError("input.invalid", 'admits: "nobody", "anyone", or { "domains": [1 to 100 domains] }');
}

/**
 * A23 to A26: a provider as a request says it: its name, its label, its one exact issuer
 * (A26), its client, its secret (kept when not said, taken away by ""), and whom it lets in.
 */
function specOf(body: JsonObject): ProviderSpec {
  const issuer = text(body.issuer, "issuer", 255);
  if (!issuerAllowed(issuer)) throw new AtomError("input.invalid", "issuer: one exact https address, with nothing after its path (http only on this machine)");
  const secret = body.client_secret;
  if (secret !== undefined && secret !== null && (typeof secret !== "string" || secret.length > 1000)) throw new AtomError("input.invalid", "client_secret: at most 1000 characters");
  return {
    name: text(body.name, "name", 100),
    label: text(body.label, "label", 100),
    issuer,
    clientId: text(body.client_id, "client_id", 255),
    clientSecret: typeof secret === "string" ? secret : null,
    admits: admitsOf(body.admits),
  };
}

/** A35, W4: the providers, without their secrets, with system.get on idps. */
export const listProviders = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, false);
  return kernel.reading(async tx => {
    await mayOn(tx, asker, "system.get", "idps");
    return answer({ providers: (await providersOf(tx)).map(shownProvider) });
  });
};

/** A23, A26, A27, A36, W4: a provider made, with system.create on idps and proof; its issuer says what it is. */
export const makeProvider = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  await kernel.reading(tx => mayOn(tx, asker, "system.create", "idps"));
  const spec = specOf(body);
  await proven(gate, req, asker.user, body);
  // A26: the issuer is asked what it is before it is kept: it has to say it is that issuer, exactly.
  await discover(spec.issuer);
  const made = await writingAs(kernel, asker, async tx => {
    await mayOn(tx, asker, "system.create", "idps");
    return keepProvider(tx, gate.key, spec, null);
  });
  return answer(shownProvider(made), 201);
};

/** A23, A26, A27, A36, W4: a provider changed in place, with system.edit on idps and proof. */
export const changeProvider = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const there = await kernel.reading(async tx => {
    await mayOn(tx, asker, "system.edit", "idps");
    const provider = await providerOf(tx, id!);
    if (provider === null) throw new AtomError("atom.not_found");
    return provider;
  });
  const spec = specOf(body);
  // A24, A44: a new issuer is another identity: the links to this provider no longer sign in, so not the one who asks' last way.
  const keeps = async (tx: KernelReader) => {
    if (spec.issuer !== (await tx.get(id!))?.doc.issuer) await keepsAWay(gate, asker.user, await waysOn(tx), { provider: id! }, false, tx);
  };
  await kernel.reading(keeps);
  await proven(gate, req, asker.user, body);
  if (spec.issuer !== there.doc.issuer) await discover(spec.issuer);
  const changed = await writingAs(kernel, asker, async tx => {
    await mayOn(tx, asker, "system.edit", "idps");
    await keeps(tx);
    return keepProvider(tx, gate.key, spec, id!);
  });
  return answer(shownProvider(changed));
};

/** A27, W4: a provider removed, with system.delete on idps and proof; the links of users stay, as an identity is its issuer and subject (A24). */
export const removeProvider = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  await kernel.reading(async tx => {
    await mayOn(tx, asker, "system.delete", "idps");
    if ((await providerOf(tx, id!)) === null) throw new AtomError("atom.not_found");
    await keepsAWay(gate, asker.user, await waysOn(tx), { provider: id! }, false, tx);
  });
  await proven(gate, req, asker.user, body);
  const removed = await writingAs(kernel, asker, async tx => {
    await mayOn(tx, asker, "system.delete", "idps");
    // A38, A44: not the provider of the last way of one's own that signs in alone.
    await keepsAWay(gate, asker.user, await waysOn(tx), { provider: id! }, false, tx);
    return (await providerOf(tx, id!)) !== null && (await tx.remove(id!)) > 0;
  });
  return answer({ removed });
};
