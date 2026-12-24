// Signing in with an OpenID provider (A23 to A26): off to the provider with PKCE, a state and a
// nonce bound to the browser that left; back with a code, for the provider's ID token.

import { type Atom, AtomError, type Id } from "../../../contract/model";
import { welcome } from "../changes";
import { discover, exchange, pkce, verifyIdToken } from "../oidc";
import { digestOf, newToken, same } from "../secrets";
import { addressOf, cleared, type Handler } from "../serve";
import { folderOf, USER } from "../store/folders";
import type { KernelReader } from "../../kernel/kernel";
import { type Admits, keepLink, linkedUser, providerOf, providerSecret } from "../store/providers";
import { endedAt, sessionNumbers } from "../store/sessions";
import { addressKey, triesOf } from "../throttle";
import { cookieOf, type Flow, type Gate, overPlainHttp, providerCookieOf } from "./gate";
import { newProof } from "./proof";
import { signedIn } from "./session";
import { sessionLabelFromUserAgent } from "./session-label";

/** A23: a sign-in gone to a provider comes back within ten minutes; at most this many wait, and this many of one address or user. */
const FLOW_MINUTES = 10;
const FLOWS_AT_MOST = 10_000;
const FLOWS_OF_ONE_AT_MOST = 10;

/** A44, A43: providers are on, and not over plain http from elsewhere. */
export async function providersOn(gate: Gate, req: Request, kernel: KernelReader = gate.kernel): Promise<void> {
  const ways = (await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc.ways)) as { provider?: unknown } | undefined;
  if (ways?.provider !== true || overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
}

/** A42: where a provider sends the browser back: Atom's own origin, from the settings. */
function returnOf(gate: Gate, provider: Atom): string {
  return `${gate.origin}/api/v1/sign-in/provider/${provider.id}/return`;
}

/**
 * A23: off to a provider: its authorization endpoint, with a state, a nonce and the challenge of
 * a PKCE verifier, kept by the digest of the state for the browser that leaves, which a cookie
 * binds; to link the provider (A24), or to prove who asks again (A27), for the user and the
 * session that asked too. To prove, the provider is asked to sign the person in anew, now.
 */
export async function leave(gate: Gate, req: Request, provider: Atom, why: { link?: { user: Id; session: string }; proof?: { user: Id; session: string } } = {}): Promise<{ location: string; cookie: string }> {
  const asker = why.link ?? why.proof;
  const issuer = String(provider.doc.issuer);
  const discovery = await discover(issuer);
  const state = newToken();
  const nonce = newToken();
  const browser = newToken();
  const { verifier, challenge } = pkce();
  const now = Date.now();
  const address = addressKey(addressOf(req));
  const until = now + FLOW_MINUTES * 60_000;
  const entry: Flow = { provider: provider.id, verifier, nonce, browser: digestOf(browser), until, address, ...why };
  if (gate.ephemeral !== null) {
    await gate.ephemeral.put("oidc_flow", digestOf(state), entry, until, FLOWS_AT_MOST, now);
  } else {
    for (const [digest, flow] of gate.flows) if (now > flow.until) gate.flows.delete(digest);
    const theirs = [...gate.flows].filter(([, flow]) => flow.address === address || (asker !== undefined && (flow.link ?? flow.proof)?.user === asker.user));
    for (const [digest] of theirs.slice(0, Math.max(0, theirs.length - (FLOWS_OF_ONE_AT_MOST - 1)))) gate.flows.delete(digest);
    while (gate.flows.size >= FLOWS_AT_MOST) gate.flows.delete(gate.flows.keys().next().value!);
    gate.flows.set(digestOf(state), entry);
  }
  const query = new URLSearchParams({
    response_type: "code",
    client_id: String(provider.doc.client_id),
    redirect_uri: returnOf(gate, provider),
    scope: "openid email",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    // A27: a proof is a sign-in made now, not one the provider remembers.
    ...(why.proof === undefined ? {} : { prompt: "login", max_age: "0" }),
  });
  const location = `${discovery.authorization_endpoint}${discovery.authorization_endpoint.includes("?") ? "&" : "?"}${query}`;
  // Lax: the provider sends the browser back by a link from its own site, which a strict cookie would not come with.
  const cookie = new Bun.Cookie(providerCookieOf(gate), browser, { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: FLOW_MINUTES * 60 }).serialize();
  return { location, cookie };
}

/** A24: the session, by its digest, is the user's and still on. */
async function sessionOn(kernel: KernelReader, user: Id, digest: string): Promise<boolean> {
  const session = await kernel.byUrn(`session/${digest}`);
  const folder = await folderOf(kernel, "sessions", user, false);
  return session !== null && folder !== null && session.parent_id === folder.id && endedAt(session, (await sessionNumbers(kernel)).idleDays) === null && (await kernel.get(user))?.doc.off !== true;
}

/** A24: whether a user is named as the address is, in any letters; asked only of an address a provider lets in, before a user is made. */
async function namedAlike(kernel: KernelReader, email: string): Promise<boolean> {
  const users = (await kernel.byUrn("users"))!;
  let after: string | undefined;
  do {
    const page = await kernel.children(users.id, { limit: 1000, after });
    if (page.atoms.some(user => user.type === USER && user.name.toLowerCase() === email)) return true;
    after = page.next ?? undefined;
  } while (after !== undefined);
  return false;
}

/** A25: whether a provider lets in, new, the address it vouches for. */
function admitted(admits: unknown, email: string): boolean {
  if (admits === "anyone") return true;
  const domains = (admits as Exclude<Admits, string> | null)?.domains;
  if (!Array.isArray(domains)) return false;
  const at = email.lastIndexOf("@");
  return at > 0 && domains.map(domain => String(domain).toLowerCase()).includes(email.slice(at + 1).toLowerCase());
}

/** W22: the provider's start and return are where a browser goes itself: they answer 303 to where it goes next. */
function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/**
 * W12: a start is a link a browser follows from Atom's own page, or an address typed: one that
 * says it comes from another site is not followed, so that no site signs a browser in.
 */
function leavingFromAtom(gate: Gate, req: Request): void {
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if ((origin !== null && origin !== gate.origin) || (site !== null && site !== "same-origin" && site !== "none")) throw new AtomError("request.forged");
}

/** A23: off to the provider: 303 to its authorization endpoint; A15: counted by the address, as its return is. */
export const goToProvider = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  await providersOn(gate, req);
  leavingFromAtom(gate, req);
  const byAddress = `address ${addressKey(addressOf(req))}`;
  gate.addresses.begin(byAddress, triesOf(await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc)));
  const provider = await kernel.reading(tx => providerOf(tx, id!));
  if (provider === null) throw new AtomError("atom.not_found");
  const { location, cookie } = await leave(gate, req, provider);
  gate.addresses.succeeded(byAddress);
  return redirect(location, [cookie]);
};

/**
 * A23 to A26: back from the provider, in the browser that left, within ten minutes, with the
 * state it was given: the code for the provider's ID token. A user linked to that identity
 * signs in (a provider is both steps, A21); one the provider lets in new is made (A25); an
 * address that is an existing user's, without a link, is refused (A24). To link the provider,
 * the session that asked gets the link. Then 303 to Atom's origin.
 */
export const backFromProvider = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  await providersOn(gate, req);
  // A15: counted by the address; A16: never by a name.
  const byAddress = `address ${addressKey(addressOf(req))}`;
  gate.addresses.begin(byAddress, triesOf(await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc)));
  const url = new URL(req.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code");
  const digest = digestOf(state);
  let flow: Flow | undefined;
  if (gate.ephemeral !== null) {
    flow = (await gate.ephemeral.consume<Flow>("oidc_flow", digest))?.data;
  } else {
    flow = gate.flows.get(digest);
    gate.flows.delete(digest);
  }
  const browser = cookieOf(req, providerCookieOf(gate));
  if (flow === undefined || browser === null || !same(digestOf(browser), flow.browser) || Date.now() > flow.until || flow.provider !== id) throw new AtomError("sign_in.refused");
  if (code === null || url.searchParams.has("error")) throw new AtomError("sign_in.refused");
  const provider = await kernel.reading(tx => providerOf(tx, flow.provider));
  if (provider === null) throw new AtomError("sign_in.refused");
  const issuer = String(provider.doc.issuer);
  const clientId = String(provider.doc.client_id);
  const discovery = await discover(issuer);
  const secret = providerSecret(gate.key, provider);
  const idToken = await exchange(discovery, { code, redirectUri: returnOf(gate, provider), clientId, clientSecret: secret, verifier: flow.verifier });
  const claims = await verifyIdToken(idToken, { issuer, clientId, nonce: flow.nonce, jwksUri: discovery.jwks_uri });
  // A25: an address counts only when the provider's token says it is verified; it is taken in lower case.
  const email = claims.email_verified === true && typeof claims.email === "string" && claims.email.trim() !== "" ? claims.email.trim().toLowerCase() : null;
  const clear = cleared(providerCookieOf(gate));
  const proof = flow.proof;
  if (proof !== undefined) {
    // A27: the identity is the user's own, linked under the provider's issuer now (A24); the provider signed the
    // person in after the browser left; the session that asked is still on. A ticket for it, in the
    // part of the address that stays in the browser.
    const left = (flow.until - FLOW_MINUTES * 60_000) / 1000;
    if (typeof claims.auth_time !== "number" || claims.auth_time < left - 60) throw new AtomError("sign_in.refused");
    await kernel.reading(async tx => {
      const linked = await linkedUser(tx, issuer, claims.sub);
      if (linked === null || linked.id !== proof.user || !(await sessionOn(tx, proof.user, proof.session))) throw new AtomError("sign_in.refused");
    });
    const given = await newProof(gate, proof.user, proof.session);
    gate.addresses.succeeded(byAddress);
    return redirect(`${gate.origin}/#atom-proof=${given.proof}`, [clear]);
  }
  const link = flow.link;
  if (link !== undefined) {
    // A24: linked only from a session of that user: the one that asked, still on. W10: found by
    // what the flow kept, not by the session cookie, which a request that makes a session does not read.
    await kernel.transaction(async tx => {
      if (!(await sessionOn(tx, link.user, link.session))) throw new AtomError("sign_in.refused");
      const linked = await linkedUser(tx, issuer, claims.sub);
      if (linked !== null && linked.id !== link.user) throw new AtomError("sign_in.refused");
      if (linked === null) await keepLink(tx, link.user, provider, issuer, claims.sub, email);
      // C3: the link is by the user who asked for it in a session, though this request reads none.
    }, link.user);
    gate.addresses.succeeded(byAddress);
    return redirect(`${gate.origin}/`, [clear]);
  }
  let providerWay: { way_id?: string; way_at?: string } = {};
  const answered = await signedIn(
    gate,
    null,
    "provider",
    200,
    async tx => {
      const linked = await linkedUser(tx, issuer, claims.sub);
      if (linked !== null) {
        // A4: a user switched off gets no session.
        if (linked.doc.off === true) throw new AtomError("sign_in.refused");
        const folder = await folderOf(tx, "sign-in", linked.id, false);
        const linkAtom = folder === null ? null : (await tx.children(folder.id, { limit: 1000 })).atoms.find(a => a.type === "atom.user.idp" && a.doc.provider === provider.id);
        if (linkAtom !== undefined && linkAtom !== null) {
          providerWay = { way_id: linkAtom.id, way_at: typeof linkAtom.doc.at === "string" ? linkAtom.doc.at : undefined };
        }
        return linked.id;
      }
      if (email === null || !admitted(provider.doc.admits, email)) throw new AtomError("sign_in.refused");
      // A24: an address that is an existing user's, in any letters, without a link, is refused: nothing is linked or made.
      if (await namedAlike(tx, email)) throw new AtomError("sign_in.refused");
      const users = (await tx.byUrn("users"))!;
      const user = await tx.create({ parent_id: users.id, doc: { name: email, type: USER } });
      await welcome(tx, user, { user: user.id, how: "session" });
      await keepLink(tx, user.id, provider, issuer, claims.sub, email);
      const folder = await folderOf(tx, "sign-in", user.id, false);
      const linkAtom = folder === null ? null : (await tx.children(folder.id, { limit: 1000 })).atoms.find(a => a.type === "atom.user.idp" && a.doc.provider === provider.id);
      if (linkAtom !== undefined && linkAtom !== null) {
        providerWay = { way_id: linkAtom.id, way_at: typeof linkAtom.doc.at === "string" ? linkAtom.doc.at : undefined };
      }
      return user.id;
    },
    () => gate.addresses.succeeded(byAddress),
    undefined,
    undefined,
    () => providerWay,
    sessionLabelFromUserAgent(req.headers.get("user-agent")),
  );
  return redirect(`${gate.origin}/`, [...answered.headers.getSetCookie(), clear]);
};
