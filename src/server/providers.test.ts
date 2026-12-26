// A23 to A26, and of A4, A15, A16, A21, A24, A27, A35, A36, A43, A44, W4, W10, W12, W18, W22 what
// is of OpenID providers: a provider made here, on this machine, as a browser would go to it and back.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { discover, forgetKeys, issuerAllowed, verifyIdToken, waitAtMost } from "./oidc";
import { providerCookieOf } from "./signin/gate";
import { keepLink, linkedUser, providerSecret } from "./store/providers";
import { newest, since, writers } from "./record/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const CLIENT = "atom-client";
const SECRET = "the client's secret";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let kernel: Kernel;
let from = "127.0.70.1";
let tests = 0;
const ids: Record<string, Id> = {};

const b64 = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");
const sha256 = (text: string) => createHash("sha256").update(text).digest("base64url");

// ---- A provider, as one runs beside Atom ----

type Alg = "ES256" | "RS256" | "EdDSA";

interface Grant {
  client_id: string;
  redirect_uri: string;
  nonce: string;
  challenge: string;
  method: string;
  claims: Record<string, unknown>;
}

/** An OpenID provider on this machine: its discovery, its keys, its consent and its token endpoint. */
class Provider {
  server!: ReturnType<typeof Bun.serve>;
  issuer = "";
  alg: Alg = "ES256";
  kid = "key-1";
  pair!: CryptoKeyPair;
  /** What the next consent vouches for. */
  claims: Record<string, unknown> = {};
  /** What the next token is made into before it is signed: its header and its claims. */
  tamper: (header: Record<string, unknown>, claims: Record<string, unknown>) => void = () => {};
  /** The token as it goes out, after it is signed. */
  finish: (token: string) => string = token => token;
  /** What the discovery says, over what it would. */
  says: Record<string, unknown> = {};
  /** What the published key says its algorithm is: its own, another, or nothing. */
  published: string | null | undefined = undefined;
  /** Whether the token endpoint fails as a server does. */
  failing = false;
  /** Whether the discovery answers JSON null. */
  nothing = false;
  /** The secret the token endpoint asks of the client, when there is one. */
  secret: string | null = SECRET;
  codes = new Map<string, Grant>();
  forms: URLSearchParams[] = [];
  discoveries = 0;

  async ready(): Promise<this> {
    await this.turn("ES256");
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: req => this.answer(req) });
    this.issuer = `http://127.0.0.1:${this.server.port}`;
    return this;
  }

  async turn(alg: Alg, kid = this.kid): Promise<void> {
    this.alg = alg;
    this.kid = kid;
    const algorithm = alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : alg === "EdDSA" ? { name: "Ed25519" } : { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" };
    this.pair = (await crypto.subtle.generateKey(algorithm as never, true, ["sign", "verify"])) as CryptoKeyPair;
  }

  async jwks(): Promise<unknown> {
    const { alg: _, ...jwk } = (await crypto.subtle.exportKey("jwk", this.pair.publicKey)) as Record<string, unknown>;
    const alg = this.published === undefined ? { alg: this.alg } : this.published === null ? {} : { alg: this.published };
    return { keys: [{ ...jwk, kid: this.kid, use: "sig", ...alg }] };
  }

  async sign(header: Record<string, unknown>, claims: Record<string, unknown>, pair = this.pair, alg = this.alg): Promise<string> {
    const signed = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
    const algorithm = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : alg === "EdDSA" ? { name: "Ed25519" } : { name: "RSASSA-PKCS1-v1_5" };
    const signature = new Uint8Array(await crypto.subtle.sign(algorithm as never, pair.privateKey, new TextEncoder().encode(signed)));
    return `${signed}.${b64(signature)}`;
  }

  /** An ID token for this provider, for a client and a nonce, as it would give it now. */
  async token(claims: Record<string, unknown>, client = CLIENT, nonce = "a nonce"): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const header: Record<string, unknown> = { alg: this.alg, kid: this.kid, typ: "JWT" };
    const body: Record<string, unknown> = { iss: this.issuer, aud: client, sub: "subject-1", nonce, iat: now, auth_time: now, exp: now + 300, ...claims };
    this.tamper(header, body);
    return this.finish(await this.sign(header, body));
  }

  async answer(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/.well-known/openid-configuration")) {
      this.discoveries++;
      // A tenant under the same server is an issuer of its own, with the same endpoints.
      const tenant = url.pathname.slice(0, -"/.well-known/openid-configuration".length);
      if (this.nothing) return Response.json(null);
      return Response.json({ issuer: this.issuer + tenant, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`, jwks_uri: `${this.issuer}/jwks`, ...this.says });
    }
    if (url.pathname === "/jwks") return Response.json(await this.jwks());
    if (url.pathname === "/authorize") {
      // The person consents: the provider sends the browser back with a code, and the state it was given.
      const query = url.searchParams;
      const code = crypto.randomUUID();
      this.codes.set(code, { client_id: query.get("client_id")!, redirect_uri: query.get("redirect_uri")!, nonce: query.get("nonce")!, challenge: query.get("code_challenge")!, method: query.get("code_challenge_method")!, claims: this.claims });
      return new Response(null, { status: 302, headers: { location: `${query.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(query.get("state")!)}` } });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      this.forms.push(form);
      const grant = this.codes.get(form.get("code") ?? "");
      this.codes.delete(form.get("code") ?? "");
      const refused = () => Response.json({ error: "invalid_grant" }, { status: 400 });
      if (grant === undefined || form.get("grant_type") !== "authorization_code" || form.get("client_id") !== grant.client_id || form.get("redirect_uri") !== grant.redirect_uri) return refused();
      if (grant.method !== "S256" || sha256(form.get("code_verifier") ?? "") !== grant.challenge) return refused();
      if (this.secret !== null && form.get("client_secret") !== this.secret) return Response.json({ error: "invalid_client" }, { status: 401 });
      if (this.failing) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
      return Response.json({ access_token: "unused", token_type: "Bearer", id_token: await this.token(grant.claims, grant.client_id, grant.nonce) });
    }
    return new Response("not here", { status: 404 });
  }
}

let provider: Provider;
/** A44: the ways the seed turns on, before the tests turn providers on. */
let seededWays: Record<string, boolean> = {};
let providerId: Id;

// ---- Asking Atom ----

interface Answer {
  status: number;
  body: any;
  cookies: string[];
  location: string | null;
}

interface Session {
  cookie: string;
  guard: string;
}

async function ask(method: string, path: string, options: { body?: unknown; session?: Session; cookie?: string; headers?: Record<string, string>; origin?: string | null } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, "x-forwarded-for": from, ...options.headers };
  if (options.origin !== null) headers.origin = options.origin ?? atom.origin;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const cookies = [options.session?.cookie, options.cookie].filter(Boolean);
  if (cookies.length > 0) headers.cookie = cookies.join("; ");
  if (options.session && method !== "GET" && headers["x-atom-guard"] === undefined) headers["x-atom-guard"] = options.session.guard;
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, redirect: "manual", body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookies: answer.headers.getSetCookie(), location: answer.headers.get("location") };
}

const first = (cookies: string[], name: string) => cookies.find(cookie => cookie.startsWith(`${name}=`))?.split(";")[0];
const sessionCookie = () => `avioos-session-${atom.port}`;
const providerCookie = () => `avioos-provider-${atom.port}`;

async function signIn(name: string, password = PASSWORD): Promise<Session> {
  const answer = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, answer.status]).toEqual([name, 200]);
  return { cookie: first(answer.cookies, sessionCookie())!, guard: answer.body.guard };
}

/** A browser goes to the provider: Atom's start, as a link is followed, without an origin. */
async function leave(id: Id = providerId): Promise<{ location: string; cookie: string; started: Answer }> {
  const started = await ask("GET", `/api/v1/sign-in/provider/${id}`, { origin: null, headers: { "sec-fetch-site": "same-origin" } });
  return { location: started.location ?? "", cookie: first(started.cookies, providerCookie()) ?? "", started };
}

/** The person consents at the provider, which sends the browser back: the path Atom is sent back to. */
async function consent(location: string, claims: Record<string, unknown>): Promise<string> {
  provider.claims = claims;
  const consented = await fetch(location, { redirect: "manual" });
  const back = new URL(consented.headers.get("location")!);
  return back.pathname + back.search;
}

/** Back at Atom, as the provider sends a browser: a navigation from another site. */
function back(path: string, cookie?: string): Promise<Answer> {
  return ask("GET", path, { origin: null, cookie, headers: { "sec-fetch-site": "cross-site" } });
}

/** Signing in with the provider, all the way, in one browser. */
async function viaProvider(claims: Record<string, unknown>, id: Id = providerId): Promise<Answer> {
  const { location, cookie } = await leave(id);
  return back(await consent(location, claims), cookie);
}

/** A session made by a provider's return, as the browser holds it. */
async function sessionOf(answer: Answer): Promise<Session> {
  const cookie = first(answer.cookies, sessionCookie())!;
  const me = await ask("GET", "/api/v1/me", { cookie });
  return { cookie, guard: me.body.guard };
}

async function setWays(ways: Record<string, boolean>): Promise<() => Promise<void>> {
  const settings = (await kernel.byUrn("settings/sign-in"))!;
  await kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), ...ways } } });
  return async () => {
    await kernel.update(settings.id, { doc: settings.doc });
  };
}

beforeAll(async () => {
  provider = await new Provider().ready();
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await ask("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  ids.admin = setup.body.user.id;
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
  const people = (await kernel.byUrn("users"))!.id;
  for (const name of ["linked@atom.test", "taken@atom.test", "stepped@atom.test", "off@atom.test", "plain@atom.test", "Mixed@atom.test"]) {
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: people, doc: { name, type: "atom.user" } } });
    ids[name] = made.body.id;
    expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  }
  seededWays = { ...((await kernel.byUrn("settings/sign-in"))!.doc.ways as Record<string, boolean>) };
  await setWays({ provider: true });
  const made = await ask("POST", "/api/v1/sign-in/providers", { session: admin, body: { name: "test", label: "The test provider", issuer: provider.issuer, client_id: CLIENT, client_secret: SECRET, admits: "nobody", current: ADMIN_PASSWORD } });
  expect(made.status).toBe(201);
  providerId = made.body.id;
});

afterAll(async () => {
  await atom.stop();
  provider.server.stop(true);
});

beforeEach(() => {
  from = `127.0.70.${++tests}`;
  setSystemTime(new Date());
  provider.tamper = () => {};
  provider.finish = token => token;
  provider.says = {};
  provider.secret = SECRET;
  provider.published = undefined;
});

afterEach(() => {
  setSystemTime();
});

/** The provider's admits, set in place. */
async function admits(value: unknown): Promise<() => Promise<void>> {
  const was = (await kernel.get(providerId))!.doc.admits!;
  const set = async (to: unknown) => {
    await kernel.update(providerId, { doc: { ...(await kernel.get(providerId))!.doc, admits: to as never } });
  };
  await set(value);
  return () => set(was);
}

/** A provider's identity linked to a user, from a session of that user, with proof (A24). */
async function link(session: Session, claims: Record<string, unknown>, id: Id = providerId): Promise<Answer> {
  const asked = await ask("POST", `/api/v1/me/ways/provider/${id}`, { session, body: { current: PASSWORD } });
  expect(asked.status).toBe(200);
  return back(await consent(asked.body.location, claims), first(asked.cookies, providerCookie()));
}

describe("oidc: the provider and its token", () => {
  test("A26 an issuer is one exact https address with nothing after its path; plain http only on this machine", () => {
    for (const good of ["https://accounts.example.org", "https://login.example.org/tenant-1/v2.0", "http://127.0.0.1:8080", "http://localhost:9000", "http://[::1]:9000"]) expect([good, issuerAllowed(good)]).toEqual([good, true]);
    for (const bad of ["http://accounts.example.org", "https://login.example.org/{tenantid}/v2.0", "https://a.example.org?x=1", "https://a.example.org#x", "https://user:pw@a.example.org", "ftp://a.example.org", "not an address", "javascript:alert(1)"]) expect([bad, issuerAllowed(bad)]).toEqual([bad, false]);
  });

  test("A26 a provider is the issuer it says, exactly, with endpoints Atom takes; else it is out of reach", async () => {
    forgetKeys();
    expect((await discover(provider.issuer)).token_endpoint).toBe(`${provider.issuer}/token`);
    for (const says of [{ issuer: `${provider.issuer}/` }, { issuer: "https://another.example.org" }, { token_endpoint: "https://elsewhere.example.org/token" }, { jwks_uri: "ftp://127.0.0.1/jwks" }, { authorization_endpoint: 7 }]) {
      forgetKeys();
      provider.says = says;
      let thrown: unknown;
      await discover(provider.issuer).catch(error => (thrown = error));
      expect([says, (thrown as { code?: string })?.code]).toEqual([says, "provider.unreachable"]);
    }
    provider.says = {};
    forgetKeys();
    // An answer of more than a megabyte, said so or not, is given up as it comes.
    const sent: number[] = [];
    const big = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: req => {
        const said = new URL(req.url).pathname.startsWith("/said");
        let count = 0;
        const chunk = new Uint8Array(64 * 1024).fill(32);
        const body = new ReadableStream({
          pull(controller) {
            if (count++ >= 64) return controller.close();
            sent.push(chunk.length);
            controller.enqueue(chunk);
          },
        });
        return new Response(body, { headers: said ? { "content-length": String(64 * chunk.length) } : {} });
      },
    });
    try {
      for (const path of ["said", "unsaid"]) {
        let refused: unknown;
        await discover(`http://127.0.0.1:${big.port}/${path}`).catch(error => (refused = error));
        expect([path, (refused as { code?: string })?.code, (refused as { about?: string })?.about]).toEqual([path, "provider.unreachable", "an answer too long"]);
      }
    } finally {
      big.stop(true);
    }
    // Nothing listens there.
    let thrown: unknown;
    await discover("http://127.0.0.1:1").catch(error => (thrown = error));
    expect((thrown as { code?: string }).code).toBe("provider.unreachable");
  });

  test("A23 a token holds when it is signed by a published key with that key's algorithm, for the issuer, the client and the nonce, now", async () => {
    const expect_ = () => ({ issuer: provider.issuer, clientId: CLIENT, nonce: "a nonce", jwksUri: `${provider.issuer}/jwks` });
    const refused = async (make: () => Promise<string>, label: string) => {
      forgetKeys();
      let thrown: unknown;
      await verifyIdToken(await make(), expect_()).catch(error => (thrown = error));
      expect([label, (thrown as { code?: string })?.code]).toEqual([label, "sign_in.refused"]);
    };
    for (const alg of ["ES256", "RS256", "EdDSA"] as const) {
      await provider.turn(alg);
      forgetKeys();
      expect((await verifyIdToken(await provider.token({ email: "a@atom.test" }), expect_())).sub).toBe("subject-1");
    }
    await provider.turn("ES256");
    const now = Math.floor(Date.now() / 1000);
    await refused(() => provider.token({ iss: `${provider.issuer}/` }), "another issuer");
    await refused(() => provider.token({ aud: "another-client" }), "another client");
    await refused(() => provider.token({ aud: [CLIENT, "another-client"] }), "several audiences without azp");
    expect((await verifyIdToken(await provider.token({ aud: [CLIENT, "another-client"], azp: CLIENT }), expect_())).sub).toBe("subject-1");
    await refused(() => provider.token({ nonce: "another nonce" }), "another nonce");
    await refused(() => provider.token({ nonce: undefined }), "no nonce");
    await refused(() => provider.token({ exp: now - 61 }), "ended over a minute ago");
    expect((await verifyIdToken(await provider.token({ exp: now - 30 }), expect_())).sub).toBe("subject-1");
    await refused(() => provider.token({ iat: now + 120 }), "made in the future");
    await refused(() => provider.token({ exp: undefined }), "no end");
    await refused(() => provider.token({ iat: undefined }), "no time it was made");
    await refused(() => provider.token({ nbf: now + 120 }), "good only later");
    expect((await verifyIdToken(await provider.token({ nbf: now - 10 }), expect_())).sub).toBe("subject-1");
    await refused(() => provider.token({ sub: "" }), "no subject");
    await refused(() => provider.token({ sub: "x".repeat(256) }), "a subject too long");
    // `none`, HMAC, a header Atom does not understand, a key of another algorithm, a key it does not publish.
    await refused(async () => `${b64(JSON.stringify({ alg: "none" }))}.${b64(JSON.stringify({ iss: provider.issuer, aud: CLIENT, sub: "s", nonce: "a nonce", iat: now, exp: now + 300 }))}.`, "none");
    provider.tamper = header => (header.alg = "HS256");
    await refused(() => provider.token({}), "HS256");
    provider.tamper = header => (header.crit = ["exp"]);
    await refused(() => provider.token({}), "crit");
    provider.tamper = header => (header.alg = "RS256");
    await refused(() => provider.token({}), "an RS256 header on an ES256 key");
    provider.tamper = header => (header.kid = "key-unknown");
    await refused(() => provider.token({}), "a key not published");
    provider.tamper = () => {};
    const stranger = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    await refused(() => provider.sign({ alg: "ES256", kid: provider.kid }, { iss: provider.issuer, aud: CLIENT, sub: "s", nonce: "a nonce", iat: now, exp: now + 300 }, stranger), "signed by another key");
    provider.finish = token => token.replace(/\.[^.]*\./, `.${b64(JSON.stringify({ iss: provider.issuer, aud: CLIENT, sub: "admin", nonce: "a nonce", iat: now, exp: now + 300 }))}.`);
    await refused(() => provider.token({}), "claims changed after signing");
    provider.finish = token => token;
    await refused(async () => `${await provider.token({})}.more`, "four parts");
    await refused(async () => (await provider.token({})).split(".").slice(0, 2).join("."), "two parts");
    await refused(async () => "a.b", "not three parts");
    // A key that says another algorithm than the token's is not that token's key.
    provider.published = "ES384";
    await refused(() => provider.token({}), "a key of ES384");
    // A key that says none: an algorithm Atom does not take is not taken by its key's type.
    await provider.turn("EdDSA");
    provider.published = null;
    forgetKeys();
    expect((await verifyIdToken(await provider.token({}), expect_())).sub).toBe("subject-1");
    provider.tamper = header => (header.alg = "HS256");
    await refused(() => provider.token({}), "HS256 on a key that names no algorithm");
    provider.tamper = header => (header.alg = "Ed448");
    await refused(() => provider.token({}), "Ed448 on a key that names no algorithm");
    provider.tamper = () => {};
    provider.published = undefined;
    await provider.turn("ES256");
    await refused(async () => "!!.!!.!!", "not base64url");
  });

  test("A23 a key the provider has turned since Atom asked is asked for again, once", async () => {
    forgetKeys();
    const expect_ = { issuer: provider.issuer, clientId: CLIENT, nonce: "a nonce", jwksUri: `${provider.issuer}/jwks` };
    expect((await verifyIdToken(await provider.token({}), expect_)).sub).toBe("subject-1");
    await provider.turn("ES256", "key-2");
    expect((await verifyIdToken(await provider.token({}), expect_)).sub).toBe("subject-1");
  });
});

describe("server: OpenID providers", () => {
  test("A23 W22 off to the provider: a 303 to its authorization endpoint, with a state, a nonce and PKCE, and a cookie for the browser that left", async () => {
    const { started, location, cookie } = await leave();
    expect(started.status).toBe(303);
    const url = new URL(location);
    expect(url.origin + url.pathname).toBe(`${provider.issuer}/authorize`);
    const query = Object.fromEntries(url.searchParams);
    expect(query).toMatchObject({ response_type: "code", client_id: CLIENT, redirect_uri: `${atom.origin}/api/v1/sign-in/provider/${providerId}/return`, scope: "openid email", code_challenge_method: "S256" });
    expect(query.state).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(query.nonce).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(query.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(query.state).not.toBe(query.nonce);
    // Lax, so that it comes back with the provider's link; for ten minutes.
    const set = started.cookies.find(c => c.startsWith(providerCookie()))!;
    expect(set).toContain("HttpOnly");
    expect(set).toContain("Secure");
    expect(set).toMatch(/SameSite=Lax/i);
    expect(set).toContain("Max-Age=600");
    expect(set).toMatch(/Path=\/(;|$)/);
    expect(cookie).not.toBe("");
    expect(started.cookies.some(c => c.startsWith(sessionCookie()))).toBe(false);
    // W22: kept by nothing.
    const asked = await fetch(`http://127.0.0.1:${atom.port}/api/v1/sign-in/provider/${providerId}`, { headers: { host: `localhost:${atom.port}`, "x-forwarded-for": from }, redirect: "manual" });
    expect(asked.headers.get("cache-control")).toBe("no-store");
    expect(asked.headers.get("x-content-type-options")).toBe("nosniff");
    // A provider that is not one is not there: an atom of its type elsewhere than in idps is not one either.
    expect((await ask("GET", `/api/v1/sign-in/provider/${ids.admin}`, { origin: null })).body.error).toBe("atom.not_found");
    const elsewhere = await kernel.create({ parent_id: null, doc: { name: "a-planted-provider", type: "atom.idp", issuer: provider.issuer, client_id: CLIENT, admits: "anyone" } });
    try {
      expect((await ask("GET", `/api/v1/sign-in/provider/${elsewhere.id}`, { origin: null })).body.error).toBe("atom.not_found");
    } finally {
      await kernel.remove(elsewhere.id);
    }
  });

  test("A23 A24 a linked identity signs in: a session made by the provider, a 303 to Atom's origin, the browser's cookie cleared", async () => {
    const session = await signIn("linked@atom.test");
    const before = (await kernel.changes(Number.MAX_SAFE_INTEGER)).last;
    const linked = await link(session, { sub: "linked-subject", email: "linked@atom.test", email_verified: true });
    expect(linked.status).toBe(303);
    // C3 (the-record-of-changes.md): the link says the user who asked for it in a session, though it is written at the provider's return, which reads none.
    const link_ = (await kernel.changes(before, 1000)).changes.filter(change => change.kind === "created" && change.name.startsWith("idp-"));
    expect(link_.map(change => change.by)).toEqual([ids["linked@atom.test"]!]);
    expect(linked.location).toBe(`${atom.origin}/`);
    // Linking makes no session.
    expect(linked.cookies.some(c => c.startsWith(sessionCookie()))).toBe(false);
    const ways = (await ask("GET", "/api/v1/me/ways", { session })).body.ways;
    expect(ways.find((w: { kind: string }) => w.kind === "provider")).toMatchObject({ kind: "provider", name: "The test provider", email: "linked@atom.test" });
    const signed = await viaProvider({ sub: "linked-subject" });
    expect(signed.status).toBe(303);
    expect(signed.location).toBe(`${atom.origin}/`);
    expect(signed.cookies.find(c => c.startsWith(providerCookie()))).toContain("Max-Age=0");
    // A16: the browser is marked too.
    expect(signed.cookies.some(c => c.startsWith(`avioos-known-${atom.port}=`))).toBe(true);
    const made = await sessionOf(signed);
    const me = await ask("GET", "/api/v1/me", { session: made });
    expect(me.body.user).toEqual({ id: ids["linked@atom.test"], name: "linked@atom.test" });
    expect(me.body.session.how).toBe("provider");
    // The client's secret went to the provider in the form (client_secret_post), with the verifier.
    const form = provider.forms.at(-1)!;
    expect(form.get("client_secret")).toBe(SECRET);
    expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("A23 the state is good once, for ten minutes, in the browser that left, for the provider it left to", async () => {
    const session = await signIn("plain@atom.test");
    await link(session, { sub: "plain-subject" });
    const refused = async (answer: Promise<Answer>, label: string) => {
      from = `127.0.71.${++tests % 250}`;
      expect([label, (await answer).body?.error]).toEqual([label, "sign_in.refused"]);
    };
    // Without the browser's cookie, or with another's.
    let { location, cookie } = await leave();
    let path = await consent(location, { sub: "plain-subject" });
    await refused(back(path), "no cookie");
    ({ location, cookie } = await leave());
    const other = (await leave()).cookie;
    path = await consent(location, { sub: "plain-subject" });
    await refused(back(path, other), "another browser's cookie");
    // Once: the state is taken by its first return, whatever it was.
    await refused(back(path, cookie), "the state again");
    // Within ten minutes.
    ({ location, cookie } = await leave());
    path = await consent(location, { sub: "plain-subject" });
    setSystemTime(new Date(Date.now() + 10 * 60_000 + 1000));
    await refused(back(path, cookie), "after ten minutes");
    setSystemTime(new Date());
    // For the provider it left to.
    ({ location, cookie } = await leave());
    path = await consent(location, { sub: "plain-subject" });
    await refused(back(path.replace(providerId, ids.admin!), cookie), "another provider's return");
    // A provider that answers with an error, or without a code.
    ({ location, cookie } = await leave());
    const state = new URL(location).searchParams.get("state")!;
    await refused(back(`/api/v1/sign-in/provider/${providerId}/return?error=access_denied&state=${state}`, cookie), "an error");
    ({ location, cookie } = await leave());
    await refused(back(`${await consent(location, { sub: "plain-subject" })}&error=access_denied`, cookie), "an error with a code");
    ({ location, cookie } = await leave());
    await refused(back(`/api/v1/sign-in/provider/${providerId}/return?state=${new URL(location).searchParams.get("state")}`, cookie), "no code");
    // A code the provider does not know, or a verifier that is not the challenge's: the provider refuses it.
    ({ location, cookie } = await leave());
    await refused(back(`/api/v1/sign-in/provider/${providerId}/return?code=made-up&state=${new URL(location).searchParams.get("state")}`, cookie), "a code made up");
    ({ location, cookie } = await leave());
    const url = new URL(location);
    url.searchParams.set("code_challenge", sha256("another verifier"));
    await refused(back(await consent(url.toString(), { sub: "plain-subject" }), cookie), "another challenge");
    // And still it holds, all the way.
    from = "127.0.72.1";
    expect((await viaProvider({ sub: "plain-subject" })).status).toBe(303);
  });

  test("A23 A46 a token the provider gives that is not for this sign-in is refused, and nothing is made", async () => {
    const before = (await kernel.children((await kernel.byUrn("users"))!.id, { limit: 1000 })).atoms.length;
    const restore = await admits("anyone");
    try {
      const now = Math.floor(Date.now() / 1000);
      for (const [label, tamper] of [
        ["another nonce", (_: Record<string, unknown>, c: Record<string, unknown>) => (c.nonce = "another")],
        ["another audience", (_: Record<string, unknown>, c: Record<string, unknown>) => (c.aud = "another")],
        ["another issuer", (_: Record<string, unknown>, c: Record<string, unknown>) => (c.iss = "https://another.example.org")],
        ["ended", (_: Record<string, unknown>, c: Record<string, unknown>) => (c.exp = now - 120)],
        ["HS256", (h: Record<string, unknown>) => (h.alg = "HS256")],
      ] as const) {
        from = `127.0.73.${++tests % 250}`;
        provider.tamper = tamper;
        expect([label, (await viaProvider({ sub: `new-${label}`, email: `new-${label.replace(/ /g, "-")}@atom.test`, email_verified: true })).body?.error]).toEqual([label, "sign_in.refused"]);
      }
    } finally {
      await restore();
      provider.tamper = () => {};
    }
    expect((await kernel.children((await kernel.byUrn("users"))!.id, { limit: 1000 })).atoms.length).toBe(before);
  });

  test("A23 a provider that asks a secret Atom does not send refuses the code; one out of reach is provider.unreachable", async () => {
    provider.secret = "another secret";
    expect((await viaProvider({ sub: "linked-subject" })).body.error).toBe("sign_in.refused");
    provider.secret = SECRET;
    from = "127.0.74.1";
    forgetKeys();
    provider.says = { issuer: "https://another.example.org" };
    const left = await leave();
    expect([left.started.status, left.started.body.error]).toEqual([502, "provider.unreachable"]);
    // A15: a start that fails counts by the address; and a failure is the answer for ten seconds, not asked again.
    const asked = provider.discoveries;
    const logged = lines.length;
    for (let i = 0; i < 4; i++) expect((await leave()).started.body.error).toBe("provider.unreachable");
    expect(provider.discoveries).toBe(asked);
    // W5: and it is in the log once, when the provider was asked, not again for each answer it gives.
    expect(lines.length).toBe(logged);
    expect((await leave()).started.status).toBe(429);
    provider.says = {};
    from = "127.0.74.2";
    expect((await leave()).started.body.error).toBe("provider.unreachable");
    setSystemTime(new Date(Date.now() + 11_000));
    expect((await leave()).started.status).toBe(303);
    setSystemTime(new Date());
    // JSON that is not an object is a provider out of reach, not Atom failing.
    forgetKeys();
    provider.nothing = true;
    expect((await leave()).started.body.error).toBe("provider.unreachable");
    provider.nothing = false;
    forgetKeys();
    // Asked at once by many, a provider is asked once.
    const before = provider.discoveries;
    await Promise.all(Array.from({ length: 5 }, () => discover(provider.issuer)));
    expect(provider.discoveries).toBe(before + 1);
  });

  test("W12 a start is followed from Atom's own page or an address typed, never from another site", async () => {
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
      expect([headers, (await ask("GET", `/api/v1/sign-in/provider/${providerId}`, { origin: null, headers })).body?.error]).toEqual([headers, "request.forged"]);
    }
    expect((await ask("GET", `/api/v1/sign-in/provider/${providerId}`, { origin: "https://elsewhere.example.org" })).body.error).toBe("request.forged");
    // W10: nor does it read a session cookie or a token: a browser goes to a provider whatever it held.
    expect((await ask("GET", `/api/v1/sign-in/provider/${providerId}`, { origin: null, cookie: `${sessionCookie()}=unknown`, headers: { authorization: "Bearer atom_junk" } })).status).toBe(303);
    for (const headers of [{ "sec-fetch-site": "none" }, { "sec-fetch-site": "same-origin" }, {}] as Record<string, string>[]) {
      expect([headers, (await ask("GET", `/api/v1/sign-in/provider/${providerId}`, { origin: null, headers })).status]).toEqual([headers, 303]);
    }
  });

  test("A24 an address the provider vouches for that is an existing user's, without a link, is refused, and nothing is linked or made", async () => {
    const restore = await admits("anyone");
    try {
      const refused = await viaProvider({ sub: "stranger-subject", email: "taken@atom.test", email_verified: true });
      expect(refused.body.error).toBe("sign_in.refused");
      // Nor in other letters.
      from = "127.0.75.1";
      expect((await viaProvider({ sub: "stranger-subject", email: "TAKEN@atom.test", email_verified: true })).body.error).toBe("sign_in.refused");
      from = "127.0.75.2";
      expect((await viaProvider({ sub: "stranger-subject-2", email: "Mixed@atom.test", email_verified: true })).body.error).toBe("sign_in.refused");
      // Nor a name that is an existing user's in other letters, which would look like that user.
      from = "127.0.75.3";
      expect((await viaProvider({ sub: "stranger-subject-3", email: "mixed@atom.test", email_verified: true })).body.error).toBe("sign_in.refused");
      expect(await kernel.child((await kernel.byUrn("users"))!.id, "mixed@atom.test")).toBeNull();
      const ways = (await kernel.child((await kernel.byUrn("sign-in"))!.id, ids["taken@atom.test"]!))!;
      expect((await kernel.children(ways.id, { limit: 100 })).atoms.map(atom => atom.type)).toEqual(["atom.user.password"]);
    } finally {
      await restore();
    }
  });

  test("A24 A27 an identity is linked only from a session of that user, with proof; one identity is one user's", async () => {
    const session = await signIn("taken@atom.test");
    // Without proof, or with a session that is not the asker's own way.
    expect(await ask("POST", `/api/v1/me/ways/provider/${providerId}`, { session, body: {} })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("POST", `/api/v1/me/ways/provider/${providerId}`, { session, body: { current: PASSWORD }, headers: { "x-atom-guard": "wrong" } })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect((await ask("POST", `/api/v1/me/ways/provider/${ids.admin}`, { session, body: { current: PASSWORD } })).body.error).toBe("atom.not_found");
    // An identity linked to another user is not linked to this one.
    from = "127.0.76.1";
    expect((await link(session, { sub: "linked-subject" })).body.error).toBe("sign_in.refused");
    // A session ended before the browser comes back links nothing.
    from = "127.0.76.2";
    const asked = await ask("POST", `/api/v1/me/ways/provider/${providerId}`, { session, body: { current: PASSWORD } });
    const path = await consent(asked.body.location, { sub: "taken-subject" });
    expect((await ask("POST", "/api/v1/sign-out", { session })).status).toBe(200);
    expect((await back(path, first(asked.cookies, providerCookie()))).body.error).toBe("sign_in.refused");
    from = "127.0.76.3";
    expect((await viaProvider({ sub: "taken-subject" })).body.error).toBe("sign_in.refused");
    // A link is one in a user's folder under sign-in: one with its urn elsewhere links nobody.
    const folder = await kernel.create({ parent_id: null, doc: { name: ids["taken@atom.test"]!, type: "atom.folder" } });
    await kernel.create({ parent_id: folder.id, doc: { name: "idp-planted", type: "atom.user.idp", provider: providerId }, urn: `idp/${createHash("sha256").update(`${provider.issuer}\nplanted-subject`).digest("hex")}` });
    try {
      from = "127.0.76.5";
      expect((await viaProvider({ sub: "planted-subject" })).body.error).toBe("sign_in.refused");
    } finally {
      await kernel.remove(folder.id);
    }
    // W10: the return reads no session cookie: an unknown one does not stop a sign-in.
    from = "127.0.76.4";
    const { location, cookie } = await leave();
    const signed = await back(await consent(location, { sub: "linked-subject" }), `${cookie}; ${sessionCookie()}=unknown`);
    expect(signed.status).toBe(303);
  });

  test("A25 whom a provider lets in new: nobody at the start, anyone, or addresses of named domains, verified, in lower case", async () => {
    // Nobody new at the start.
    expect((await viaProvider({ sub: "new-1", email: "new-1@atom.test", email_verified: true })).body.error).toBe("sign_in.refused");
    let restore = await admits({ domains: ["welcome.test"] });
    try {
      from = "127.0.77.1";
      expect((await viaProvider({ sub: "new-2", email: "new-2@atom.test", email_verified: true })).body.error).toBe("sign_in.refused");
      from = "127.0.77.2";
      // An address that is not verified, or verified as a text, does not count.
      expect((await viaProvider({ sub: "new-3", email: "new-3@welcome.test" })).body.error).toBe("sign_in.refused");
      from = "127.0.77.3";
      expect((await viaProvider({ sub: "new-3", email: "new-3@welcome.test", email_verified: "true" })).body.error).toBe("sign_in.refused");
      from = "127.0.77.4";
      // A domain that ends as a named one is not it.
      expect((await viaProvider({ sub: "new-4", email: "new-4@notwelcome.test", email_verified: true })).body.error).toBe("sign_in.refused");
      from = "127.0.77.5";
      const letIn = await newest(kernel);
      const made = await viaProvider({ sub: "new-5", email: "New-5@Welcome.TEST", email_verified: true });
      expect(made.status).toBe(303);
      const session = await sessionOf(made);
      const me = (await ask("GET", "/api/v1/me", { session })).body;
      // C3 (the-record-of-changes.md): a stranger a provider lets in. What is made for it (A3, A48: its membership, its directory, the list and its two grants) is by it;
      // the user, its link, its folder of signing in and its session are by nobody: nobody who is signed in asked.
      const wrote = await since(kernel, letIn);
      const forItIds = await Promise.all(["group/authenticated/members", "userdirs", "rbac"].map(async urn => (await kernel.byUrn(urn))!.id));
      const forIt = (change: { path: string[] }) => forItIds.some(id => change.path.includes(id));
      expect(wrote.filter(forIt).map(change => change.by)).toEqual(Array(5).fill(me.user.id));
      const rest = wrote.filter(change => !forIt(change));
      expect(rest.every(change => change.by === null)).toBe(true);
      expect(rest.filter(change => change.kind === "created").map(change => (change.id === me.user.id ? "user" : change.type))).toEqual(expect.arrayContaining(["user", "atom.user.idp", "atom.user.session"]));
      expect(me.user.name).toBe("new-5@welcome.test");
      expect(me.session.how).toBe("provider");
      // A3, A48: in authenticated, with a directory to write in.
      expect(await kernel.child((await kernel.byUrn("group/authenticated/members"))!.id, me.user.id)).not.toBeNull();
      expect(await kernel.child((await kernel.byUrn("userdirs"))!.id, me.user.id)).not.toBeNull();
      // Next time, by its link, whatever address it says then.
      from = "127.0.77.6";
      const again = await viaProvider({ sub: "new-5" });
      expect((await ask("GET", "/api/v1/me", { session: await sessionOf(again) })).body.user.id).toBe(me.user.id);
    } finally {
      await restore();
    }
    restore = await admits("anyone");
    try {
      from = "127.0.77.7";
      expect((await viaProvider({ sub: "new-6", email: "new-6@anywhere.test", email_verified: true })).status).toBe(303);
      from = "127.0.77.8";
      // Without an address, nobody new.
      expect((await viaProvider({ sub: "new-7" })).body.error).toBe("sign_in.refused");
    } finally {
      await restore();
    }
  });

  test("A21 a provider is both steps at once; A4 a user switched off gets no session", async () => {
    const stepped = await signIn("stepped@atom.test");
    const added = await ask("POST", "/api/v1/me/ways/app", { session: stepped, body: { current: PASSWORD } });
    const { codeAt, stepOf } = await import("./steps");
    const secret = Buffer.from(added.body.secret.split("").map((c: string) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("").match(/.{8}/g)!.map((b: string) => parseInt(b, 2)));
    expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session: stepped, body: { code: codeAt(secret, stepOf(Date.now())) } })).status).toBe(200);
    const asked = await ask("POST", `/api/v1/me/ways/provider/${providerId}`, { session: stepped, body: { current: PASSWORD, code: codeAt(secret, stepOf(Date.now()) + 1) } });
    expect(asked.status).toBe(200);
    expect((await back(await consent(asked.body.location, { sub: "stepped-subject" }), first(asked.cookies, providerCookie()))).status).toBe(303);
    from = "127.0.78.1";
    expect((await viaProvider({ sub: "stepped-subject" })).status).toBe(303);
    // A4.
    const off = await signIn("off@atom.test");
    from = "127.0.78.2";
    await link(off, { sub: "off-subject" });
    const user = (await kernel.get(ids["off@atom.test"]!))!;
    await kernel.update(user.id, { doc: { ...user.doc, off: true } });
    from = "127.0.78.3";
    expect((await viaProvider({ sub: "off-subject" })).body.error).toBe("sign_in.refused");
    await kernel.update(user.id, { doc: user.doc });
    from = "127.0.78.4";
    expect((await viaProvider({ sub: "off-subject" })).status).toBe(303);
  });

  test("A24 A27 a linked provider is removed with proof, and signs in no more", async () => {
    const session = await signIn("off@atom.test");
    const way = (await ask("GET", "/api/v1/me/ways", { session })).body.ways.find((w: { kind: string }) => w.kind === "provider").id;
    expect(await ask("DELETE", `/api/v1/me/ways/${way}`, { session, body: {} })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect((await ask("DELETE", `/api/v1/me/ways/${way}`, { session, body: { current: PASSWORD } })).body).toEqual({ removed: true });
    expect((await viaProvider({ sub: "off-subject" })).body.error).toBe("sign_in.refused");
  });

  test("A15 A16 a return that fails counts by the address, never by a name", async () => {
    from = "127.0.79.1";
    const { location, cookie } = await leave();
    const path = await consent(location, { sub: "linked-subject" });
    for (let i = 0; i < 5; i++) await back(`/api/v1/sign-in/provider/${providerId}/return?code=x&state=wrong-${i}`);
    // The return, and a start, wait.
    expect((await back(path, cookie)).status).toBe(429);
    expect((await leave()).started.status).toBe(429);
    // From another address it holds, though the name is held out by wrong passwords.
    for (let i = 0; i < 5; i++) {
      from = `127.0.80.${i + 1}`;
      await ask("POST", "/api/v1/sign-in/password", { body: { name: "linked@atom.test", password: `wrong ${i}` } });
    }
    from = "127.0.79.2";
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "linked@atom.test", password: PASSWORD } })).status).toBe(429);
    expect((await viaProvider({ sub: "linked-subject" })).status).toBe(303);
  });

  test("A44 A43 W18 providers that are off, or over plain http from elsewhere, are not taken; their urns are Atom's", async () => {
    const session = await signIn("plain@atom.test");
    const { location, cookie } = await leave();
    const path = await consent(location, { sub: "plain-subject" });
    const restore = await setWays({ provider: false });
    try {
      expect((await leave()).started.body.error).toBe("sign_in.way_off");
      expect((await back(path, cookie)).body.error).toBe("sign_in.way_off");
      expect((await ask("POST", `/api/v1/me/ways/provider/${providerId}`, { session, body: { current: PASSWORD } })).body.error).toBe("sign_in.way_off");
    } finally {
      await restore();
    }
    expect((await ask("GET", `/api/v1/sign-in/provider/${providerId}`, { origin: null, headers: { "x-forwarded-for": "192.0.2.30" } })).body.error).toBe("sign_in.way_off");
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    expect(await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: null, doc: { name: "planted", type: "atom.folder" }, urn: "idp/abc" } })).toMatchObject({ status: 400, body: { error: "atom.urn_invalid" } });
  });

  test("A23 at most ten sign-ins of one address wait at a provider, and ten thousand in all", async () => {
    atom.gate.flows.clear();
    from = "127.0.81.1";
    const states: string[] = [];
    for (let i = 0; i < 11; i++) states.push(new URL((await leave()).location).searchParams.get("state")!);
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(atom.gate.flows.size).toBe(10);
    expect(atom.gate.flows.has(digest(states[0]!))).toBe(false);
    expect(atom.gate.flows.has(digest(states[10]!))).toBe(true);
    atom.gate.flows.clear();
    for (let i = 0; i < 10_000; i++) atom.gate.flows.set(`waiting ${i}`, { provider: providerId, verifier: "v", nonce: "n", browser: "b", until: Date.now() + 60_000, address: `elsewhere ${i}` });
    await leave();
    expect(atom.gate.flows.size).toBe(10_000);
    expect(atom.gate.flows.has("waiting 0")).toBe(false);
    atom.gate.flows.clear();
  });

  test("A35 A36 A27 W4 the providers are looked after with the permissions on idps and proof; their secret is sealed and never shown", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const listed = await ask("GET", "/api/v1/sign-in/providers", { session: admin });
    expect(listed.body.providers).toEqual([{ id: providerId, name: "test", label: "The test provider", issuer: provider.issuer, client_id: CLIENT, admits: "nobody", secret: true }]);
    expect(JSON.stringify(listed.body)).not.toContain(SECRET);
    // A36: sealed in the store.
    expect(String((await kernel.get(providerId))!.doc.client_secret)).not.toContain(SECRET);
    // W4: another user holds none of it.
    const plain = await signIn("plain@atom.test");
    expect((await ask("GET", "/api/v1/sign-in/providers", { session: plain })).body.error).toBe("permission.denied");
    const spec = { name: "second", label: "A second", issuer: provider.issuer, client_id: "second-client", admits: { domains: ["Welcome.test"] }, current: PASSWORD };
    expect((await ask("POST", "/api/v1/sign-in/providers", { session: plain, body: spec })).body.error).toBe("permission.denied");
    expect((await ask("PUT", `/api/v1/sign-in/providers/${providerId}`, { session: plain, body: spec })).body.error).toBe("permission.denied");
    expect((await ask("DELETE", `/api/v1/sign-in/providers/${providerId}`, { session: plain, body: { current: PASSWORD } })).body.error).toBe("permission.denied");
    // A34: a token is not enough.
    const token = await ask("POST", "/api/v1/me/tokens", { session: admin, body: { name: "a token", permissions: ["system.get"], current: ADMIN_PASSWORD } });
    expect(token.status).toBe(201);
    expect((await ask("GET", "/api/v1/sign-in/providers", { origin: null, headers: { authorization: `Bearer ${token.body.token}` } })).body.error).toBe("session.unknown");
    // A27: with proof.
    const mine = { ...spec, current: ADMIN_PASSWORD };
    expect((await ask("POST", "/api/v1/sign-in/providers", { session: admin, body: { ...mine, current: "wrong" } })).body.error).toBe("sign_in.again");
    // A26: an issuer that is a pattern, or not https elsewhere; whom it lets in, as said.
    for (const bad of [{ issuer: "https://login.example.org/{tenantid}/v2.0" }, { issuer: "http://accounts.example.org" }, { admits: { domains: [] } }, { admits: { domains: ["not a domain"] } }, { admits: "everyone" }, { label: "" }, { client_id: 7 }, { client_secret: 7 }]) {
      expect([bad, (await ask("POST", "/api/v1/sign-in/providers", { session: admin, body: { ...mine, ...bad } })).body.error]).toEqual([bad, "input.invalid"]);
    }
    // An issuer that says it is another is not kept.
    forgetKeys();
    provider.says = { issuer: "https://another.example.org" };
    expect((await ask("POST", "/api/v1/sign-in/providers", { session: admin, body: mine })).body.error).toBe("provider.unreachable");
    provider.says = {};
    forgetKeys();
    const made = await ask("POST", "/api/v1/sign-in/providers", { session: admin, body: mine });
    expect(made.status).toBe(201);
    expect(made.body).toEqual({ id: made.body.id, name: "second", label: "A second", issuer: provider.issuer, client_id: "second-client", admits: { domains: ["welcome.test"] }, secret: false });
    expect((await ask("POST", "/api/v1/sign-in/providers", { session: admin, body: mine })).body.error).toBe("atom.name_taken");
    // Changed: a secret given is sealed, one not said is kept, "" takes it away.
    const changed = await ask("PUT", `/api/v1/sign-in/providers/${made.body.id}`, { session: admin, body: { ...mine, client_secret: "second secret" } });
    expect(changed.body.secret).toBe(true);
    expect((await ask("PUT", `/api/v1/sign-in/providers/${made.body.id}`, { session: admin, body: { ...mine, label: "Renamed" } })).body).toMatchObject({ label: "Renamed", secret: true });
    // A35 A36: a secret goes only to the issuer it was given for: a new issuer comes with its own, or none.
    const tenant = `${provider.issuer}/tenant`;
    expect((await ask("PUT", `/api/v1/sign-in/providers/${made.body.id}`, { session: admin, body: { ...mine, issuer: tenant } })).body.error).toBe("input.invalid");
    const { providerSecret } = await import("./store/providers");
    const sealed = (await kernel.get(made.body.id))!;
    expect(providerSecret(atom.gate.key, sealed)).toBe("second secret");
    expect(providerSecret(atom.gate.key, { ...sealed, doc: { ...sealed.doc, issuer: tenant } })).toBeNull();
    expect((await ask("PUT", `/api/v1/sign-in/providers/${made.body.id}`, { session: admin, body: { ...mine, issuer: tenant, client_secret: "tenant secret" } })).body).toMatchObject({ issuer: tenant, secret: true });
    expect(providerSecret(atom.gate.key, (await kernel.get(made.body.id))!)).toBe("tenant secret");
    const changing = await newest(kernel);
    expect((await ask("PUT", `/api/v1/sign-in/providers/${made.body.id}`, { session: admin, body: { ...mine, client_secret: "" } })).body.secret).toBe(false);
    // C3 (the-record-of-changes.md): a provider is made, changed and removed in the name of the administrator who asked.
    expect((await since(kernel, changing)).map(change => [change.kind, change.id, change.by])).toEqual([["updated", made.body.id, ids.admin!]]);
    expect((await since(kernel, 0)).filter(change => change.id === made.body.id && change.kind === "created").map(change => change.by)).toEqual([ids.admin!]);
    expect((await ask("PUT", `/api/v1/sign-in/providers/${ids.admin}`, { session: admin, body: mine })).body.error).toBe("atom.not_found");
    // W14: not reached by the requests about atoms.
    expect((await ask("GET", `/api/v1/atoms/${made.body.id}`, { session: admin })).status).toBe(404);
    // Removed with proof.
    expect((await ask("DELETE", `/api/v1/sign-in/providers/${made.body.id}`, { session: admin, body: {} })).body.error).toBe("sign_in.again");
    const removing = await newest(kernel);
    expect((await ask("DELETE", `/api/v1/sign-in/providers/${made.body.id}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body).toEqual({ removed: true });
    expect((await since(kernel, removing)).map(change => [change.kind, change.id, change.by])).toEqual([["removed", made.body.id, ids.admin!]]);
    expect((await ask("GET", `/api/v1/sign-in/provider/${made.body.id}`, { origin: null })).body.error).toBe("atom.not_found");
  });
});

describe("server: OpenID providers, what the rules say of them", () => {
  test("A44 providers are off in the seed; A10 A23 the provider's cookie is named as the session's", () => {
    expect(seededWays).toEqual({ password: true, passkey: true, totp: true, provider: false });
    expect(providerCookieOf({ cookie: "__Host-avioos-session" })).toBe("__Host-avioos-provider");
    expect(providerCookieOf({ cookie: "avioos-session-4280" })).toBe("avioos-provider-4280");
  });

  test("A42 where a provider sends the browser back is Atom's origin, whatever Host the request said", async () => {
    const started = await ask("GET", `/api/v1/sign-in/provider/${providerId}`, { origin: null, headers: { host: `127.0.0.1:${atom.port}` } });
    expect(started.status).toBe(303);
    expect(new URL(started.location!).searchParams.get("redirect_uri")).toBe(`${atom.origin}/api/v1/sign-in/provider/${providerId}/return`);
  });

  test("A23 a provider is out of reach when it answers what is not JSON, sends Atom elsewhere, fails, or does not answer within the wait", async () => {
    const odd = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async req => {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/text")) return new Response("not json", { status: 200 });
        if (path.startsWith("/moved")) return new Response(null, { status: 302, headers: { location: `${provider.issuer}/.well-known/openid-configuration` } });
        if (path.startsWith("/failing")) return Response.json({ issuer: "x" }, { status: 500 });
        await Bun.sleep(2000);
        return Response.json({});
      },
    });
    waitAtMost(300);
    try {
      // What it was is for the log: not JSON, a redirect not followed, the provider's failure, no answer within the wait.
      const address = (tenant: string) => `http://127.0.0.1:${odd.port}/${tenant}/.well-known/openid-configuration`;
      for (const [tenant, about] of [["text", `${address("text")}: not JSON`], ["moved", address("moved")], ["failing", `${address("failing")}: 500`], ["slow", address("slow")]]) {
        forgetKeys();
        let thrown: unknown;
        await discover(`http://127.0.0.1:${odd.port}/${tenant}`).catch(error => (thrown = error));
        expect([tenant, (thrown as { code?: string })?.code, (thrown as { about?: string })?.about]).toEqual([tenant, "provider.unreachable", about]);
      }
    } finally {
      waitAtMost(10_000);
      odd.stop(true);
      forgetKeys();
    }
    // A token endpoint that fails as a server does is out of reach; one that refuses the code refuses the sign-in.
    provider.failing = true;
    try {
      const failed = await viaProvider({ sub: "linked-subject" });
      expect([failed.status, failed.body.error]).toEqual([502, "provider.unreachable"]);
    } finally {
      provider.failing = false;
    }
  });

  test("A23 what a provider says of itself is kept five minutes", async () => {
    forgetKeys();
    const before = provider.discoveries;
    await leave();
    await leave();
    expect(provider.discoveries).toBe(before + 1);
    setSystemTime(new Date(Date.now() + 5 * 60_000 + 1000));
    await leave();
    expect(provider.discoveries).toBe(before + 2);
  });

  test("A23 at most ten sign-ins of one user wait at a provider to link it", async () => {
    atom.gate.flows.clear();
    const session = await signIn("Mixed@atom.test");
    for (let i = 0; i < 11; i++) {
      from = `127.0.90.${i + 1}`;
      expect((await ask("POST", `/api/v1/me/ways/provider/${providerId}`, { session, body: { current: PASSWORD } })).status).toBe(200);
    }
    expect([...atom.gate.flows.values()].filter(flow => flow.link?.user === ids["Mixed@atom.test"]).length).toBe(10);
    atom.gate.flows.clear();
  });

  test("A15 a provider sign-in that holds is taken back from the count of the address", async () => {
    from = "127.0.91.1";
    for (let i = 0; i < 4; i++) await back(`/api/v1/sign-in/provider/${providerId}/return?code=x&state=wrong-${i}`);
    expect((await viaProvider({ sub: "linked-subject" })).status).toBe(303);
    expect((await back(`/api/v1/sign-in/provider/${providerId}/return?code=x&state=wrong-last`)).body.error).toBe("sign_in.refused");
  });

  test("A25 the address a provider vouches for is taken trimmed", async () => {
    const restore = await admits("anyone");
    try {
      const made = await viaProvider({ sub: "trimmed-subject", email: "  Trimmed@Anywhere.test ", email_verified: true });
      expect((await ask("GET", "/api/v1/me", { session: await sessionOf(made) })).body.user.name).toBe("trimmed@anywhere.test");
    } finally {
      await restore();
    }
  });

  test("A24 a user named as the address in other letters is found past the first thousand users", async () => {
    const users = (await kernel.byUrn("users"))!.id;
    const made = await kernel.transaction(async tx => {
      const out: Id[] = [];
      for (let i = 0; i < 1001; i++) out.push((await tx.create({ parent_id: users, doc: { name: `AAA-${String(i).padStart(4, "0")}@atom.test`, type: "atom.user" } })).id);
      return out;
    });
    const late = (await kernel.create({ parent_id: users, doc: { name: "Zed@atom.test", type: "atom.user" } })).id;
    const restore = await admits("anyone");
    try {
      expect((await viaProvider({ sub: "zed-subject", email: "zed@atom.test", email_verified: true })).body.error).toBe("sign_in.refused");
    } finally {
      await restore();
      await kernel.transaction(async tx => {
        for (const id of [...made, late]) await tx.remove(id);
      });
    }
  });

  test("A36 a provider's secret opens for its own atom and issuer only", async () => {
    const main = (await kernel.get(providerId))!;
    expect(providerSecret(atom.gate.key, main)).toBe(SECRET);
    const other = await kernel.create({ parent_id: null, doc: { name: "a-copy", type: "atom.idp", issuer: main.doc.issuer!, client_secret: main.doc.client_secret! } });
    try {
      expect(providerSecret(atom.gate.key, other)).toBeNull();
    } finally {
      await kernel.remove(other.id);
    }
  });

  test("W4 A24 each request on providers asks its own permission; removing a provider keeps its users' links; an administrator removes another's link", async () => {
    const plain = await signIn("plain@atom.test");
    const spec = { name: "third", label: "A third", issuer: `${provider.issuer}/third`, client_id: "third", current: PASSWORD };
    expect((await ask("GET", "/api/v1/sign-in/providers", { session: plain })).body).toEqual({ error: "permission.denied", permission: "system.get" });
    expect((await ask("POST", "/api/v1/sign-in/providers", { session: plain, body: spec })).body).toEqual({ error: "permission.denied", permission: "system.create" });
    expect((await ask("PUT", `/api/v1/sign-in/providers/${providerId}`, { session: plain, body: spec })).body).toEqual({ error: "permission.denied", permission: "system.edit" });
    expect((await ask("DELETE", `/api/v1/sign-in/providers/${providerId}`, { session: plain, body: { current: PASSWORD } })).body).toEqual({ error: "permission.denied", permission: "system.delete" });
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const made = await ask("POST", "/api/v1/sign-in/providers", { session: admin, body: { ...spec, current: ADMIN_PASSWORD } });
    expect(made.status).toBe(201);
    await kernel.transaction(async tx => keepLink(tx, ids["plain@atom.test"]!, (await tx.get(made.body.id))!, spec.issuer, "third-subject", null));
    expect((await ask("DELETE", `/api/v1/sign-in/providers/${made.body.id}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body).toEqual({ removed: true });
    expect((await linkedUser(kernel, spec.issuer, "third-subject"))?.id).toBe(ids["plain@atom.test"]);
    // The administrator removes it, with its own proof.
    const link = (await ask("GET", `/api/v1/users/${ids["plain@atom.test"]}/sign-in`, { session: admin })).body.ways.find((w: { kind: string; name: string }) => w.kind === "provider" && w.name === "A third").id;
    expect((await ask("DELETE", `/api/v1/users/${ids["plain@atom.test"]}/ways/${link}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body).toEqual({ removed: true });
    expect(await linkedUser(kernel, spec.issuer, "third-subject")).toBeNull();
  });

  test("A38 A44 one's last way to sign in alone is not removed: not a link, not its provider, not by acting on oneself", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const asked = await ask("POST", `/api/v1/me/ways/provider/${providerId}`, { session: admin, body: { current: ADMIN_PASSWORD } });
    expect((await back(await consent(asked.body.location, { sub: "admin-subject" }), first(asked.cookies, providerCookie()))).status).toBe(303);
    const way = (await ask("GET", "/api/v1/me/ways", { session: admin })).body.ways.find((w: { kind: string }) => w.kind === "provider").id;
    const restore = await setWays({ password: false, passkey: false });
    try {
      // With passwords and passkeys off, the link is the administrator's only way in.
      expect((await ask("DELETE", `/api/v1/me/ways/${way}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body.error).toBe("input.invalid");
      expect((await ask("DELETE", `/api/v1/users/${ids.admin}/ways/${way}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body.error).toBe("input.invalid");
      expect((await ask("DELETE", `/api/v1/sign-in/providers/${providerId}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body.error).toBe("input.invalid");
      // A24: nor is its provider given another issuer, which would make the link no one's.
      expect((await ask("PUT", `/api/v1/sign-in/providers/${providerId}`, { session: admin, body: { name: "test", label: "The test provider", issuer: `${provider.issuer}/tenant`, client_id: CLIENT, client_secret: SECRET, admits: "nobody", current: ADMIN_PASSWORD } })).body.error).toBe("input.invalid");
      expect((await kernel.get(providerId))!.doc.issuer).toBe(provider.issuer);
      // Each is refused before the proof: a wrong password is told the same, and counts no try.
      expect((await ask("DELETE", `/api/v1/users/${ids.admin}/ways/${way}`, { session: admin, body: { current: "wrong" } })).body.error).toBe("input.invalid");
      expect((await ask("DELETE", `/api/v1/sign-in/providers/${providerId}`, { session: admin, body: { current: "wrong" } })).body.error).toBe("input.invalid");
      expect((await ask("PUT", `/api/v1/sign-in/providers/${providerId}`, { session: admin, body: { name: "test", label: "The test provider", issuer: `${provider.issuer}/tenant`, client_id: CLIENT, client_secret: SECRET, admits: "nobody", current: "wrong" } })).body.error).toBe("input.invalid");
      expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { provider: false }, current: "wrong" } })).body.error).toBe("input.invalid");
      // What takes nothing away goes: a new label for the provider of its last link.
      expect((await ask("PUT", `/api/v1/sign-in/providers/${providerId}`, { session: admin, body: { name: "test", label: "The test provider, renamed", issuer: provider.issuer, client_id: CLIENT, admits: "nobody", current: ADMIN_PASSWORD } })).body.label).toBe("The test provider, renamed");
      expect((await ask("PUT", `/api/v1/sign-in/providers/${providerId}`, { session: admin, body: { name: "test", label: "The test provider", issuer: provider.issuer, client_id: CLIENT, admits: "nobody", current: ADMIN_PASSWORD } })).status).toBe(200);
      expect(await kernel.get(way)).not.toBeNull();
      expect(await kernel.get(providerId)).not.toBeNull();
    } finally {
      await restore();
    }
    // A provider it has no link to goes, even when it keeps no way at all: it takes nothing away.
    const spare = await kernel.create({ parent_id: (await kernel.byUrn("idps"))!.id, doc: { name: "spare", type: "atom.idp", label: "Spare", issuer: "https://spare.example.org", client_id: "c", admits: "nobody" } });
    const off = await setWays({ password: false, passkey: false, provider: false });
    try {
      expect((await ask("DELETE", `/api/v1/sign-in/providers/${spare.id}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body).toEqual({ removed: true });
    } finally {
      await off();
    }
    // A24: a link made under another issuer than its provider's now signs in no more, and is no way kept.
    const spec = { name: "test", label: "The test provider", client_id: CLIENT, client_secret: SECRET, admits: "nobody", current: ADMIN_PASSWORD };
    expect((await ask("PUT", `/api/v1/sign-in/providers/${providerId}`, { session: admin, body: { ...spec, issuer: `${provider.issuer}/tenant` } })).status).toBe(200);
    try {
      expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { password: false, passkey: false }, current: ADMIN_PASSWORD } })).body.error).toBe("input.invalid");
    } finally {
      expect((await ask("PUT", `/api/v1/sign-in/providers/${providerId}`, { session: admin, body: { ...spec, issuer: provider.issuer } })).status).toBe(200);
    }
    // A link made before links said their issuer holds while its provider is there.
    const { linkHolds } = await import("./store/providers");
    const kept = (await kernel.get(way))!;
    const { issuer: _, ...older } = kept.doc;
    expect(await linkHolds(kernel, { ...kept, doc: older })).toBe(true);
    expect(await linkHolds(kernel, { ...kept, doc: { ...older, provider: ids.admin! } })).toBe(false);
    // A44: a change of the settings is refused whenever it would leave no way of one's own, though none was kept before.
    const none = await setWays({ password: false, passkey: false, provider: false });
    try {
      expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { totp: false }, current: ADMIN_PASSWORD } })).body.error).toBe("input.invalid");
    } finally {
      await none();
    }
    // With passwords on, it is one way of two, and goes.
    expect((await ask("DELETE", `/api/v1/me/ways/${way}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body).toEqual({ removed: true });
  });

  test("A38 A44 A22 an app is a second step, removed whatever is kept; a refused removal takes no code", async () => {
    const mixed = await signIn("Mixed@atom.test");
    const added = await ask("POST", "/api/v1/me/ways/app", { session: mixed, body: { current: PASSWORD } });
    const { codeAt, stepOf } = await import("./steps");
    const secret = Buffer.from(added.body.secret.split("").map((c: string) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("").match(/.{8}/g)!.map((b: string) => parseInt(b, 2)));
    const recovery: string[] = (await ask("POST", "/api/v1/me/ways/app/confirm", { session: mixed, body: { code: codeAt(secret, stepOf(Date.now())) } })).body.recovery;
    const asked = await ask("POST", `/api/v1/me/ways/provider/${providerId}`, { session: mixed, body: { current: PASSWORD, code: recovery[0] } });
    expect((await back(await consent(asked.body.location, { sub: "mixed-subject" }), first(asked.cookies, providerCookie()))).status).toBe(303);
    const ways = (await ask("GET", "/api/v1/me/ways", { session: mixed })).body.ways;
    const link = ways.find((w: { kind: string }) => w.kind === "provider").id;
    const app = ways.find((w: { kind: string }) => w.kind === "app").id;
    const left = () => ask("GET", "/api/v1/me/ways", { session: mixed }).then(answer => answer.body.ways.find((w: { kind: string }) => w.kind === "recovery").left);
    expect(await left()).toBe(9);
    const restore = await setWays({ password: false, passkey: false });
    try {
      // The link is its last way: refused before the proof is taken, so no recovery code goes.
      expect((await ask("DELETE", `/api/v1/me/ways/${link}`, { session: mixed, body: { current: PASSWORD, code: recovery[1] } })).body.error).toBe("input.invalid");
      expect(await left()).toBe(9);
      // The app goes even when nothing at all is kept: it is no way to sign in alone.
      const settings = (await kernel.byUrn("settings/sign-in"))!;
      await kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), provider: false } } });
      expect((await ask("DELETE", `/api/v1/me/ways/${app}`, { session: mixed, body: { current: PASSWORD, code: recovery[1] } })).body).toEqual({ removed: true });
    } finally {
      await restore();
    }
  });

  test("A27 A24 a provider the user is linked to proves who asks: signed in anew, now, by the user's own identity, in the session that asked; once", async () => {
    const session = await signIn("linked@atom.test");
    // The identity linked, as an earlier test links it, when this one runs alone.
    if ((await linkedUser(kernel, provider.issuer, "linked-subject")) === null) expect((await link(session, { sub: "linked-subject" })).status).toBe(303);
    // Only a provider the user is linked to.
    expect((await ask("POST", `/api/v1/me/proof/provider/${ids.admin}`, { session, body: {} })).body.error).toBe("atom.not_found");
    const prove = async (claims: Record<string, unknown>, as = session) => {
      const asked = await ask("POST", `/api/v1/me/proof/provider/${providerId}`, { session: as, body: {} });
      expect(asked.status).toBe(200);
      const query = new URL(asked.body.location).searchParams;
      expect([query.get("prompt"), query.get("max_age")]).toEqual(["login", "0"]);
      return back(await consent(asked.body.location, claims), first(asked.cookies, providerCookie()));
    };
    const proved = await prove({ sub: "linked-subject" });
    expect(proved.status).toBe(303);
    expect(proved.location).toMatch(new RegExp(`^${atom.origin}/#atom-proof=[A-Za-z0-9_-]{40,}$`));
    expect(proved.cookies.some(c => c.startsWith(sessionCookie()))).toBe(false);
    const proof = proved.location!.split("#atom-proof=")[1]!;
    // The proof stands for the password: a token made with it, once.
    const made = await ask("POST", "/api/v1/me/tokens", { session, body: { name: "by a provider", permissions: ["atom.get"], proof } });
    expect(made.status).toBe(201);
    expect((await ask("POST", "/api/v1/me/tokens", { session, body: { name: "again", permissions: ["atom.get"], proof } })).body.error).toBe("sign_in.again");
    // Another identity, a sign-in the provider remembered from before, or a session that ended: no proof.
    from = "127.0.95.1";
    expect((await prove({ sub: "plain-subject" })).body.error).toBe("sign_in.refused");
    from = "127.0.95.2";
    expect((await prove({ sub: "linked-subject", auth_time: Math.floor(Date.now() / 1000) - 600 })).body.error).toBe("sign_in.refused");
    from = "127.0.95.3";
    expect((await prove({ sub: "linked-subject", auth_time: undefined })).body.error).toBe("sign_in.refused");
    from = "127.0.95.4";
    const other = await signIn("linked@atom.test");
    const asked = await ask("POST", `/api/v1/me/proof/provider/${providerId}`, { session: other, body: {} });
    const path = await consent(asked.body.location, { sub: "linked-subject" });
    expect((await ask("POST", "/api/v1/sign-out", { session: other })).status).toBe(200);
    expect((await back(path, first(asked.cookies, providerCookie()))).body.error).toBe("sign_in.refused");
    // A proof is the session's that asked for it: not another's of the same user.
    from = "127.0.95.5";
    const again = (await prove({ sub: "linked-subject" })).location!.split("#atom-proof=")[1]!;
    const elsewhere = await signIn("linked@atom.test");
    expect((await ask("POST", "/api/v1/me/tokens", { session: elsewhere, body: { name: "elsewhere", permissions: ["atom.get"], proof: again } })).body.error).toBe("sign_in.again");
    // Nor good after five minutes.
    from = "127.0.95.6";
    const late = (await prove({ sub: "linked-subject" })).location!.split("#atom-proof=")[1]!;
    setSystemTime(new Date(Date.now() + 5 * 60_000 + 1000));
    expect((await ask("POST", "/api/v1/me/tokens", { session, body: { name: "late", permissions: ["atom.get"], proof: late } })).body.error).toBe("sign_in.again");
  });

  test("A27 A21 A15 A44 W11 a provider's proof: for a user without a password, both steps for one with a second step, a minute's leeway, five minutes' use, counted, capped", async () => {
    const proveAs = async (as: Session, claims: Record<string, unknown>): Promise<string> => {
      const asked = await ask("POST", `/api/v1/me/proof/provider/${providerId}`, { session: as, body: {} });
      expect(asked.status).toBe(200);
      const came = await back(await consent(asked.body.location, claims), first(asked.cookies, providerCookie()));
      return came.location?.split("#atom-proof=")[1] ?? `refused: ${came.body?.error}`;
    };
    // A user that came in new by a provider has no password, and proves by its provider.
    const restore = await admits("anyone");
    let fresh: Session;
    try {
      fresh = await sessionOf(await viaProvider({ sub: "fresh-subject", email: "fresh@welcome.test", email_verified: true }));
    } finally {
      await restore();
    }
    const made = await ask("POST", "/api/v1/me/tokens", { session: fresh, body: { name: "no password", permissions: ["atom.get"], proof: await proveAs(fresh, { sub: "fresh-subject" }) } });
    expect(made.status).toBe(201);
    // A21: with a second step added by such a proof, a proof by the provider is still both steps: no code.
    const added = await ask("POST", "/api/v1/me/ways/app", { session: fresh, body: { proof: await proveAs(fresh, { sub: "fresh-subject" }) } });
    expect(added.status).toBe(201);
    const { codeAt, stepOf } = await import("./steps");
    const secret = Buffer.from(added.body.secret.split("").map((c: string) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("").match(/.{8}/g)!.map((b: string) => parseInt(b, 2)));
    expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session: fresh, body: { code: codeAt(secret, stepOf(Date.now())) } })).status).toBe(200);
    expect((await ask("POST", "/api/v1/me/tokens", { session: fresh, body: { name: "both steps", permissions: ["atom.get"], proof: await proveAs(fresh, { sub: "fresh-subject" }) } })).status).toBe(201);
    // A sign-in made within a minute before the browser left counts; two minutes before does not.
    const now = () => Math.floor(Date.now() / 1000);
    expect(await proveAs(fresh, { sub: "fresh-subject", auth_time: now() - 30 })).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    from = "127.0.96.1";
    expect(await proveAs(fresh, { sub: "fresh-subject", auth_time: now() - 120 })).toBe("refused: sign_in.refused");
    from = "127.0.96.5";
    expect(await proveAs(fresh, { sub: "fresh-subject", auth_time: now() - 75 })).toBe("refused: sign_in.refused");
    // Good for five minutes: still at four minutes and fifty seconds.
    from = "127.0.96.2";
    const kept = await proveAs(fresh, { sub: "fresh-subject" });
    setSystemTime(new Date(Date.now() + 4 * 60_000 + 50_000));
    expect((await ask("POST", "/api/v1/me/tokens", { session: fresh, body: { name: "in time", permissions: ["atom.get"], proof: kept } })).status).toBe(201);
    setSystemTime(new Date());
    // A15: a wrong ticket counts, by the user and the address.
    from = "127.0.96.3";
    for (let i = 0; i < 5; i++) expect((await ask("POST", "/api/v1/me/tokens", { session: fresh, body: { name: "wrong", permissions: ["atom.get"], proof: `wrong-${i}` } })).body.error).toBe("sign_in.again");
    expect((await ask("POST", "/api/v1/me/tokens", { session: fresh, body: { name: "wrong", permissions: ["atom.get"], proof: "wrong-5" } })).status).toBe(429);
    // Only a provider it is linked to: not another provider there is.
    from = "127.0.96.4";
    const other = await kernel.create({ parent_id: (await kernel.byUrn("idps"))!.id, doc: { name: "another", type: "atom.idp", label: "Another", issuer: provider.issuer, client_id: "another", admits: "nobody" } });
    try {
      expect((await ask("POST", `/api/v1/me/proof/provider/${other.id}`, { session: fresh, body: {} })).body.error).toBe("atom.not_found");
    } finally {
      await kernel.remove(other.id);
    }
    // W11: with the guard; A44: not while providers are off.
    expect((await ask("POST", `/api/v1/me/proof/provider/${providerId}`, { session: fresh, body: {}, headers: { "x-atom-guard": "wrong" } })).body.error).toBe("request.forged");
    const off = await setWays({ provider: false });
    try {
      expect((await ask("POST", `/api/v1/me/proof/provider/${providerId}`, { session: fresh, body: {} })).body.error).toBe("sign_in.way_off");
    } finally {
      await off();
    }
    // A23: at most ten flows of one user wait to prove.
    atom.gate.flows.clear();
    for (let i = 0; i < 11; i++) {
      from = `127.0.97.${i + 1}`;
      expect((await ask("POST", `/api/v1/me/proof/provider/${providerId}`, { session: fresh, body: {} })).status).toBe(200);
    }
    const user = (await ask("GET", "/api/v1/me", { session: fresh })).body.user.id;
    expect([...atom.gate.flows.values()].filter(flow => flow.proof?.user === user).length).toBe(10);
    atom.gate.flows.clear();
  });
});
