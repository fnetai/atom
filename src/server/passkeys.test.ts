// A18 to A20, and of A15, A16, A21, A27, A44, W18 what is of passkeys: a device made here,
// as a browser and its authenticator would answer.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { decode, decodeAll } from "./cbor";
import { passkeysOffered, rawOf, relyingPartyOf } from "./passkeys";
import { newest, writers } from "./record/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let kernel: Kernel;
let from = "127.0.50.1";
let tests = 0;
const ids: Record<string, Id> = {};

// ---- CBOR, as an authenticator writes it ----

type Value = number | Uint8Array | string | Value[] | Map<Value, Value>;

function head(major: number, length: number): Uint8Array {
  if (length < 24) return Uint8Array.of((major << 5) | length);
  if (length < 256) return Uint8Array.of((major << 5) | 24, length);
  if (length < 65536) return Uint8Array.of((major << 5) | 25, length >> 8, length & 255);
  return Uint8Array.of((major << 5) | 26, (length >>> 24) & 255, (length >> 16) & 255, (length >> 8) & 255, length & 255);
}

function cbor(value: Value): Uint8Array {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === "string") {
    const bytes = Buffer.from(value);
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const sha256 = (bytes: Uint8Array | string) => new Uint8Array(createHash("sha256").update(bytes).digest());

/** An ES256 signature as an authenticator gives it: DER. */
function der(raw: Uint8Array): Uint8Array {
  const part = (bytes: Uint8Array) => {
    let value = bytes;
    while (value.length > 1 && value[0] === 0 && value[1]! < 0x80) value = value.subarray(1);
    if (value[0]! >= 0x80) value = Buffer.concat([Uint8Array.of(0), value]);
    return Buffer.concat([Uint8Array.of(0x02, value.length), value]);
  };
  const body = Buffer.concat([part(raw.subarray(0, 32)), part(raw.subarray(32))]);
  return Buffer.concat([Uint8Array.of(0x30, body.length), body]);
}

type Kind = "ES256" | "EdDSA" | "RS256";

/** A device that keeps one passkey, as a browser's authenticator would. */
class Device {
  id = crypto.getRandomValues(new Uint8Array(16));
  counter = 0;
  /** A device that does not count gives zero every time. */
  counts = true;
  /** A key whose point is not on its curve, as a broken device might give. */
  broken = false;
  /** What an RS256 key says of itself, in place of what it is: its modulus or its exponent. */
  rsa: { n?: Uint8Array; e?: Uint8Array } = {};
  pair!: CryptoKeyPair;
  user = "";

  constructor(
    readonly kind: Kind = "ES256",
    readonly bits = 2048,
  ) {}

  async ready(): Promise<this> {
    const algorithm =
      this.kind === "ES256"
        ? { name: "ECDSA", namedCurve: "P-256" }
        : this.kind === "EdDSA"
          ? { name: "Ed25519" }
          : { name: "RSASSA-PKCS1-v1_5", modulusLength: this.bits, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" };
    this.pair = (await crypto.subtle.generateKey(algorithm as never, true, ["sign", "verify"])) as CryptoKeyPair;
    return this;
  }

  async cose(): Promise<Map<Value, Value>> {
    const jwk = (await crypto.subtle.exportKey("jwk", this.pair.publicKey)) as Record<string, string>;
    const b = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
    if (this.kind === "ES256") return new Map<Value, Value>([[1, 2], [3, -7], [-1, 1], [-2, this.broken ? new Uint8Array(32).fill(1) : b(jwk.x!)], [-3, b(jwk.y!)]]);
    if (this.kind === "EdDSA") return new Map<Value, Value>([[1, 1], [3, -8], [-1, 6], [-2, b(jwk.x!)]]);
    return new Map<Value, Value>([[1, 3], [3, -257], [-1, this.rsa.n ?? b(jwk.n!)], [-2, this.rsa.e ?? b(jwk.e!)]]);
  }

  authData(rpId: string, flags: number, attested?: Uint8Array): Uint8Array {
    const counter = new Uint8Array(4);
    new DataView(counter.buffer).setUint32(0, this.counts ? this.counter : 0);
    return Buffer.concat([sha256(rpId), Uint8Array.of(flags), counter, ...(attested ? [attested] : [])]);
  }

  /** What `navigator.credentials.create` answers. */
  async create(options: any, change: { origin?: string; type?: string; rpId?: string; flags?: number; crossOrigin?: boolean } = {}): Promise<any> {
    this.user = Buffer.from(options.user.id, "base64url").toString();
    const clientDataJSON = Buffer.from(JSON.stringify({ type: change.type ?? "webauthn.create", challenge: options.challenge, origin: change.origin ?? atom.origin, crossOrigin: change.crossOrigin ?? false }));
    const attested = Buffer.concat([new Uint8Array(16), Uint8Array.of(this.id.length >> 8, this.id.length & 255), this.id, cbor(await this.cose())]);
    const authData = this.authData(change.rpId ?? options.rp.id, change.flags ?? 0x45, attested);
    const attestationObject = cbor(new Map<Value, Value>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return { id: b64(this.id), rawId: b64(this.id), type: "public-key", response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject) } };
  }

  /** What `navigator.credentials.get` answers. */
  async get(options: any, change: { origin?: string; type?: string; rpId?: string; flags?: number; user?: string | null; signer?: Device; crossOrigin?: boolean } = {}): Promise<any> {
    this.counter++;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: change.type ?? "webauthn.get", challenge: options.challenge, origin: change.origin ?? atom.origin, ...(change.crossOrigin ? { crossOrigin: true } : {}) }));
    const authenticatorData = this.authData(change.rpId ?? options.rpId, change.flags ?? 0x05);
    const signer = change.signer ?? this;
    const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
    const algorithm = this.kind === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : this.kind === "EdDSA" ? { name: "Ed25519" } : { name: "RSASSA-PKCS1-v1_5" };
    const raw = new Uint8Array(await crypto.subtle.sign(algorithm as never, signer.pair.privateKey, signed));
    const signature = this.kind === "ES256" ? der(raw) : raw;
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: "public-key",
      response: {
        clientDataJSON: b64(clientDataJSON),
        authenticatorData: b64(authenticatorData),
        signature: b64(signature),
        // A device that names no user leaves it out.
        ...(change.user === null ? {} : { userHandle: b64(Buffer.from(change.user ?? this.user)) }),
      },
    };
  }
}

// ---- Asking Atom ----

interface Answer {
  status: number;
  body: any;
  cookies: string[];
}

interface Session {
  cookie: string;
  guard: string;
}

async function ask(method: string, path: string, options: { body?: unknown; session?: Session; cookie?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, origin: atom.origin, "x-forwarded-for": from, ...options.headers };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const cookies = [options.session?.cookie, options.cookie].filter(Boolean);
  if (cookies.length > 0) headers.cookie = cookies.join("; ");
  if (options.session && method !== "GET" && headers["x-atom-guard"] === undefined) headers["x-atom-guard"] = options.session.guard;
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookies: answer.headers.getSetCookie() };
}

const first = (cookies: string[], name: string) => cookies.find(cookie => cookie.startsWith(`${name}=`))?.split(";")[0];

async function signIn(name: string, password = PASSWORD): Promise<Session> {
  const answer = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, answer.status]).toEqual([name, 200]);
  return { cookie: first(answer.cookies, `avioos-session-${atom.port}`)!, guard: answer.body.guard };
}

/** A passkey made on the device for the user of the session, with its password as proof. */
async function addPasskey(session: Session, device: Device, name = "my laptop"): Promise<Answer> {
  const options = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
  expect(options.status).toBe(200);
  return ask("POST", "/api/v1/me/ways/passkey", { session, body: { name, ...(await device.create(options.body)) } });
}

/** Signing in with the device: a challenge, then its answer, in the same browser. */
async function passkeySignIn(device: Device, change: Parameters<Device["get"]>[1] = {}, cookie?: string): Promise<Answer> {
  const challenged = await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
  expect(challenged.status).toBe(200);
  const browser = cookie ?? first(challenged.cookies, `avioos-passkey-${atom.port}`);
  return ask("POST", "/api/v1/sign-in/passkey", { body: await device.get(challenged.body, change), cookie: browser });
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await ask("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  ids.admin = setup.body.user.id;
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
  const people = (await kernel.byUrn("users"))!.id;
  for (const name of ["keys@atom.test", "other@atom.test", "stepped@atom.test", "off@atom.test", "counted@atom.test"]) {
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: people, doc: { name, type: "atom.user" } } });
    ids[name] = made.body.id;
    expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  }
});

afterAll(async () => {
  await atom.stop();
});

beforeEach(() => {
  from = `127.0.50.${++tests}`;
  setSystemTime(new Date());
});

afterEach(() => {
  setSystemTime();
});

describe("server: passkeys", () => {
  test("CBOR as WebAuthn writes it, and an ES256 signature from DER", () => {
    const value = decodeAll(cbor(new Map<Value, Value>([[1, 2], [-7, "text"], ["bytes", Uint8Array.of(1, 2, 3)], ["list", [1, -1, 300, 70000]]])));
    expect(value).toEqual(new Map<unknown, unknown>([[1, 2], [-7, "text"], ["bytes", Uint8Array.of(1, 2, 3)], ["list", [1, -1, 300, 70000]]]) as never);
    expect(decode(Uint8Array.of(0xf5)).value).toBe(true);
    // What is cut short, runs on after its end, nests too deep, or is not as WebAuthn writes, is refused.
    for (const bad of [Uint8Array.of(0x43, 1, 2), Uint8Array.of(0x01, 0x02), new Uint8Array(20).fill(0x81), Uint8Array.of(0xc0, 0x01), Uint8Array.of(0x5f), Uint8Array.of(0x61, 0xff)]) {
      let thrown: unknown;
      try {
        decodeAll(bad);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as { code?: string }).code).toBe("input.invalid");
    }
    const raw = new Uint8Array(64).fill(7);
    raw[0] = 0x80;
    raw[32] = 0;
    raw[33] = 0x10;
    expect(rawOf(der(raw))).toEqual(raw);
    expect(() => rawOf(Uint8Array.of(0x30, 2, 1, 0))).toThrow();
  });

  test("A20 A42 passkeys are offered where Atom's origin is a name, and its relying party is that name", () => {
    expect(passkeysOffered("https://atom.example.org")).toBe(true);
    expect(passkeysOffered("http://localhost:4280")).toBe(true);
    for (const origin of ["http://127.0.0.1:4280", "https://192.0.2.1", "https://[::1]:4280", "http://atom.example.org"]) expect(passkeysOffered(origin)).toBe(false);
    expect(relyingPartyOf("https://atom.example.org:8443")).toBe("atom.example.org");
  });

  test("A18 A19 a passkey added with proof signs in without a name and without a password, for each algorithm Atom takes", async () => {
    const session = await signIn("keys@atom.test");
    for (const kind of ["ES256", "EdDSA", "RS256"] as const) {
      const device = await new Device(kind).ready();
      const before = await newest(kernel);
      const added = await addPasskey(session, device, `a ${kind} key`);
      expect([kind, added.status]).toEqual([kind, 201]);
      // C3 (the-record-of-changes.md): a passkey is written in the name of the user who added it.
      expect([kind, await writers(kernel, before)]).toEqual([kind, [ids["keys@atom.test"]!]]);
      expect(added.body).toMatchObject({ kind: "passkey", name: `a ${kind} key` });
      const signed = await passkeySignIn(device);
      expect([kind, signed.status]).toEqual([kind, 200]);
      expect(signed.body.user).toEqual({ id: ids["keys@atom.test"], name: "keys@atom.test" });
      const made = { cookie: first(signed.cookies, `avioos-session-${atom.port}`)!, guard: signed.body.guard };
      expect((await ask("GET", "/api/v1/me", { session: made })).body.session.how).toBe("passkey");
      // The challenge's cookie is cleared, and the browser marked (A16).
      expect(signed.cookies.find(c => c.startsWith("avioos-passkey-"))).toContain("Max-Age=0");
      expect(first(signed.cookies, `avioos-known-${atom.port}`)).toBeDefined();
    }
    const ways = (await ask("GET", "/api/v1/me/ways", { session })).body.ways.filter((w: { kind: string }) => w.kind === "passkey");
    expect(ways.map((w: { name: string }) => w.name).sort()).toEqual(["a ES256 key", "a EdDSA key", "a RS256 key"]);
    expect(typeof ways[0].used).toBe("string");
    // What is kept is the public key, under a urn of the digest of the device's id: nothing that signs.
    const folder = (await kernel.child((await kernel.byUrn("sign-in"))!.id, ids["keys@atom.test"]!))!;
    const kept = (await kernel.children(folder.id)).atoms.filter(a => a.type === "atom.user.passkey");
    for (const passkey of kept) expect(passkey.urn).toMatch(/^passkey\/[0-9a-f]{64}$/);
    expect(JSON.stringify(kept)).not.toContain('"d"');
  });

  test("A18 a challenge to sign in names no passkey, and is good once, for five minutes, in the browser it was given to", async () => {
    const session = await signIn("other@atom.test");
    const device = await new Device().ready();
    expect((await addPasskey(session, device)).status).toBe(201);
    const challenged = await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
    expect(challenged.body.allowCredentials).toEqual([]);
    expect(challenged.body.userVerification).toBe("required");
    expect(challenged.body.rpId).toBe("localhost");
    const cookie = challenged.cookies.find(c => c.startsWith("avioos-passkey-"))!;
    for (const part of ["HttpOnly", "Secure", "SameSite=Strict", "Max-Age=300"]) expect(cookie).toContain(part);
    const browser = first(challenged.cookies, `avioos-passkey-${atom.port}`)!;
    const answered = await device.get(challenged.body);
    // Another browser, or none: refused, and the challenge is spent.
    expect((await ask("POST", "/api/v1/sign-in/passkey", { body: answered, cookie: `avioos-passkey-${atom.port}=elsewhere` })).status).toBe(401);
    expect((await ask("POST", "/api/v1/sign-in/passkey", { body: answered, cookie: browser })).status).toBe(401);
    // Good once.
    const again = await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
    const once = await device.get(again.body);
    const browser2 = first(again.cookies, `avioos-passkey-${atom.port}`)!;
    expect((await ask("POST", "/api/v1/sign-in/passkey", { body: once, cookie: browser2 })).status).toBe(200);
    expect((await ask("POST", "/api/v1/sign-in/passkey", { body: once, cookie: browser2 })).status).toBe(401);
    // Five minutes.
    const late = await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
    setSystemTime(new Date(Date.now() + 6 * 60_000));
    expect((await ask("POST", "/api/v1/sign-in/passkey", { body: await device.get(late.body), cookie: first(late.cookies, `avioos-passkey-${atom.port}`) })).status).toBe(401);
  });

  test("A19 an answer is refused for another origin, relying party, type or challenge, without the user verified, signed by another key, of another user, or with a counter that does not grow", async () => {
    const session = await signIn("keys@atom.test");
    const device = await new Device().ready();
    expect((await addPasskey(session, device)).status).toBe(201);
    const stranger = await new Device().ready();
    for (const [what, change] of [
      ["origin", { origin: "https://elsewhere.example" }],
      ["relying party", { rpId: "elsewhere.example" }],
      ["type", { type: "webauthn.create" }],
      ["user not verified", { flags: 0x01 }],
      ["user not present", { flags: 0x04 }],
      ["another key", { signer: stranger }],
      ["another user", { user: ids["other@atom.test"]! }],
      ["no user", { user: null }],
      ["an empty user", { user: "" }],
      ["from a frame of another origin", { crossOrigin: true }],
    ] as const) {
      from = `127.0.54.${++tests}`;
      expect([what, (await passkeySignIn(device, change)).status]).toEqual([what, 401]);
    }
    from = "127.0.55.1";
    // A counter that does not grow: kept at five by a sign-in that held, then one at five again.
    device.counter = 4;
    expect((await passkeySignIn(device)).status).toBe(200);
    device.counter = 4;
    expect((await passkeySignIn(device)).status).toBe(401);
    device.counter = 10;
    expect((await passkeySignIn(device)).status).toBe(200);
    // A device that does not count gives zero, and is taken so, every time.
    const still = await new Device().ready();
    still.counts = false;
    expect((await addPasskey(session, still)).status).toBe(201);
    expect((await passkeySignIn(still)).status).toBe(200);
    expect((await passkeySignIn(still)).status).toBe(200);
    // A device that counted gives zero no more: a counter kept, then zero, is refused.
    still.counts = true;
    still.counter = 0;
    expect((await passkeySignIn(still)).status).toBe(200);
    still.counts = false;
    from = "127.0.57.1";
    expect((await passkeySignIn(still)).status).toBe(401);
    // A passkey removed while its answer was checked gives no session.
    const racing = await new Device().ready();
    expect((await addPasskey(session, racing, "racing")).status).toBe(201);
    const verify = crypto.subtle.verify.bind(crypto.subtle);
    const removed = spyOn(crypto.subtle, "verify").mockImplementation(async (...args: Parameters<typeof crypto.subtle.verify>) => {
      const kept = await kernel.byUrn(`passkey/${createHash("sha256").update(racing.id).digest("hex")}`);
      if (kept !== null) await kernel.remove(kept.id);
      return verify(...args);
    });
    try {
      expect((await passkeySignIn(racing)).status).toBe(401);
    } finally {
      removed.mockRestore();
    }
    // A passkey Atom does not keep.
    expect((await passkeySignIn(stranger)).status).toBe(401);
    // A passkey only in a user's folder under sign-in: one planted elsewhere, or for what is no user, is none.
    const planted = await new Device().ready();
    planted.user = ids["keys@atom.test"]!;
    const digest = createHash("sha256").update(planted.id).digest("hex");
    const jwk = (await crypto.subtle.exportKey("jwk", planted.pair.publicKey)) as Record<string, string>;
    const doc = { name: "planted", type: "atom.user.passkey", key: { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! }, alg: -7, counter: 0 };
    const elsewhere = await kernel.create({ parent_id: null, doc: { name: ids["keys@atom.test"]!, type: "atom.folder" } });
    const notAUser = await kernel.create({ parent_id: (await kernel.byUrn("sign-in"))!.id, doc: { name: (await kernel.byUrn("users"))!.id, type: "atom.folder" } });
    for (const [parent, owner] of [[elsewhere.id, ids["keys@atom.test"]!], [notAUser.id, (await kernel.byUrn("users"))!.id]] as const) {
      // The device says the user the folder is named for, so that only where the folder lies refuses it.
      planted.user = owner;
      const atomOf = await kernel.create({ parent_id: parent, doc, urn: `passkey/${digest}` });
      from = `127.0.56.${++tests}`;
      expect((await passkeySignIn(planted)).status).toBe(401);
      await kernel.remove(atomOf.id);
    }
    await kernel.remove(elsewhere.id);
    await kernel.remove(notAUser.id);
  });

  test("A18 A27 a passkey is added with proof, for a challenge of this user and this session, once; a device makes one", async () => {
    const session = await signIn("other@atom.test");
    const other = await signIn("keys@atom.test");
    expect(await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: {} })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("POST", "/api/v1/me/ways/passkey/options", { body: { current: PASSWORD } })).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    const device = await new Device().ready();
    const options = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
    expect(options.body.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    expect(options.body.rp).toEqual({ id: "localhost", name: "avioos" });
    expect(options.body.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toEqual([-7, -8, -257]);
    // 32 bytes from the system's generator, in base64url.
    expect(Buffer.from(options.body.challenge, "base64url").length).toBe(32);
    const made = await device.create(options.body);
    // Another session, of this user or of another, cannot answer it.
    const mine = await signIn("other@atom.test");
    expect((await ask("POST", "/api/v1/me/ways/passkey", { session: mine, body: made })).status).toBe(401);
    const again0 = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
    expect((await ask("POST", "/api/v1/me/ways/passkey", { session: other, body: await device.create(again0.body) })).status).toBe(401);
    // Spent by that try.
    expect((await ask("POST", "/api/v1/me/ways/passkey", { session, body: made })).status).toBe(401);
    // A name of 1 to 100 trimmed visible characters; an omitted name gets the browser/OS default.
    for (const name of ["", " ", "x".repeat(101), 7]) {
      const named = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
      expect(await ask("POST", "/api/v1/me/ways/passkey", { session, body: { ...(await (await new Device().ready()).create(named.body)), name } })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    }
    // A key that cannot be read, and an answer longer than is taken: input.invalid.
    const broken = await new Device().ready();
    broken.broken = true;
    const brokenOptions = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
    expect(await ask("POST", "/api/v1/me/ways/passkey", { session, body: await broken.create(brokenOptions.body) })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await ask("POST", "/api/v1/me/ways/passkey", { session, body: { response: { clientDataJSON: "A".repeat(22_001) } } })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect((await addPasskey(session, device)).status).toBe(201);
    // The same device's passkey again is one Atom keeps already; and the device is told which it has.
    const twice = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
    expect(twice.body.excludeCredentials.map((c: { id: string }) => c.id)).toContain(b64(device.id));
    expect(await ask("POST", "/api/v1/me/ways/passkey", { session, body: await device.create(twice.body) })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    // Text that is not UTF-8 in what the device answers, and an RS256 key weaker than 2048 bits: input.invalid.
    const garbled = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
    const answer = await (await new Device().ready()).create(garbled.body);
    answer.response.attestationObject = b64(Uint8Array.of(0xa1, 0x62, 0xff, 0xfe, 0x00));
    expect(await ask("POST", "/api/v1/me/ways/passkey", { session, body: answer })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    const weak = await new Device("RS256", 1024).ready();
    const weakOptions = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
    expect(await ask("POST", "/api/v1/me/ways/passkey", { session, body: await weak.create(weakOptions.body) })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    // Nor one of another exponent than 65537, nor of more than 8192 bits.
    for (const rsa of [{ e: Uint8Array.of(3) }, { n: new Uint8Array(1025).fill(0xff) }, { n: Buffer.concat([new Uint8Array(2), new Uint8Array(255).fill(0xff)]) }]) {
      const odd = await new Device("RS256").ready();
      odd.rsa = rsa;
      const asked = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
      expect(await ask("POST", "/api/v1/me/ways/passkey", { session, body: await odd.create(asked.body) })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    }
    // A challenge given to add a passkey does not sign in, whatever cookie comes with it.
    const toAdd = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
    const signing = await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
    expect((await ask("POST", "/api/v1/sign-in/passkey", { body: await device.get({ challenge: toAdd.body.challenge, rpId: "localhost" }), cookie: first(signing.cookies, `avioos-passkey-${atom.port}`) })).status).toBe(401);
    // From another origin, or for another relying party, or without the user verified: refused.
    for (const change of [{ origin: "https://elsewhere.example" }, { rpId: "elsewhere.example" }, { flags: 0x41 }]) {
      const fresh = await new Device().ready();
      const asked = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
      expect((await ask("POST", "/api/v1/me/ways/passkey", { session, body: await fresh.create(asked.body, change) })).status).toBe(401);
    }
  }, 20_000);

  test("A21 a passkey sign-in is both steps at once; A4 a user switched off gets no session; removing a passkey takes proof", async () => {
    const stepped = await signIn("stepped@atom.test");
    const device = await new Device().ready();
    expect((await addPasskey(stepped, device)).status).toBe(201);
    // An app as the second step: a password alone no longer signs in, a passkey does.
    const added = await ask("POST", "/api/v1/me/ways/app", { session: stepped, body: { current: PASSWORD } });
    const { codeAt, stepOf } = await import("./steps");
    const secret = Buffer.from(added.body.secret.split("").map((c: string) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("").match(/.{8}/g)!.map((b: string) => parseInt(b, 2)));
    expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session: stepped, body: { code: codeAt(secret, stepOf(Date.now())) } })).status).toBe(200);
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "stepped@atom.test", password: PASSWORD } })).body.error).toBe("sign_in.step_required");
    expect((await passkeySignIn(device)).status).toBe(200);
    // Removed with proof (the password and a code), it signs in no more.
    const passkey = (await ask("GET", "/api/v1/me/ways", { session: stepped })).body.ways.find((w: { kind: string }) => w.kind === "passkey").id;
    expect(await ask("DELETE", `/api/v1/me/ways/${passkey}`, { session: stepped, body: { current: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect((await ask("DELETE", `/api/v1/me/ways/${passkey}`, { session: stepped, body: { current: PASSWORD, code: codeAt(secret, stepOf(Date.now()) + 1) } })).body).toEqual({ removed: true });
    expect((await passkeySignIn(device)).status).toBe(401);
    // The app stays.
    expect((await ask("GET", "/api/v1/me/ways", { session: stepped })).body.ways.map((w: { kind: string }) => w.kind)).toContain("app");
    // A4.
    const off = await signIn("off@atom.test");
    const offDevice = await new Device().ready();
    expect((await addPasskey(off, offDevice)).status).toBe(201);
    const user = (await kernel.get(ids["off@atom.test"]!))!;
    await kernel.update(user.id, { doc: { ...user.doc, off: true } });
    expect((await passkeySignIn(offDevice)).status).toBe(401);
    await kernel.update(user.id, { doc: user.doc });
    expect((await passkeySignIn(offDevice)).status).toBe(200);
    // A28: a new password ends no passkey, and says those added since the password before.
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    setSystemTime(new Date(Date.now() + 1000));
    const reset = await ask("PUT", `/api/v1/users/${user.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } });
    expect(reset.body.passkeys.map((p: { name: string }) => p.name)).toEqual(["my laptop"]);
    expect((await passkeySignIn(offDevice)).status).toBe(200);
    const again = await ask("PUT", `/api/v1/users/${user.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } });
    expect(again.body.passkeys).toEqual([]);
    // An administrator removes another's passkey, with its own proof.
    const theirs = (await ask("GET", `/api/v1/users/${user.id}/sign-in`, { session: admin })).body.ways.find((w: { kind: string }) => w.kind === "passkey").id;
    expect((await ask("DELETE", `/api/v1/users/${user.id}/ways/${theirs}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body).toEqual({ removed: true });
    expect((await passkeySignIn(offDevice)).status).toBe(401);
  });

  test("A15 A16 a passkey that fails counts by the address, never by a name", async () => {
    const session = await signIn("counted@atom.test");
    const device = await new Device().ready();
    expect((await addPasskey(session, device)).status).toBe(201);
    const stranger = await new Device().ready();
    from = "127.0.51.1";
    for (let i = 0; i < 5; i++) await passkeySignIn(stranger);
    expect((await passkeySignIn(device)).status).toBe(429);
    // From another address, the name held out by wrong passwords does not hold the passkey out.
    for (let i = 0; i < 5; i++) {
      from = `127.0.52.${i + 1}`;
      await ask("POST", "/api/v1/sign-in/password", { body: { name: "counted@atom.test", password: `wrong ${i}` } });
    }
    from = "127.0.51.2";
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "counted@atom.test", password: PASSWORD } })).status).toBe(429);
    expect((await passkeySignIn(device)).status).toBe(200);
  });

  test("A44 A43 W18 passkeys that are off, or over plain http from elsewhere, are not taken; their urns are Atom's", async () => {
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    await kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), passkey: false } } });
    try {
      expect(await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
      expect(await ask("POST", "/api/v1/sign-in/passkey", { body: {} })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
      const session = await signIn("keys@atom.test");
      expect(await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
      expect(await ask("POST", "/api/v1/me/ways/passkey", { session, body: {} })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }
    expect(await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {}, headers: { "x-forwarded-for": "192.0.2.20" } })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    expect(await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: null, doc: { name: "planted", type: "atom.folder" }, urn: "passkey/abc" } })).toMatchObject({ status: 400, body: { error: "atom.urn_invalid" } });
  });

  test("A20 where Atom's origin is an IP address, passkeys are not offered", async () => {
    const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = free.port!;
    free.stop(true);
    const bare = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: String(port), AVIOOS_ORIGIN: `http://127.0.0.1:${port}` }), log, { terminal: false });
    try {
      const asked = await fetch(`http://127.0.0.1:${port}/api/v1/sign-in/passkey/challenge`, { method: "POST", headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "content-type": "application/json" }, body: "{}" });
      expect([asked.status, await asked.json()]).toEqual([403, { error: "sign_in.way_off" }]);
      // A44: there, a passkey an administrator has is no way to keep when passwords go off.
      const bareAsk = async (method: string, path: string, body: unknown, session?: { cookie: string; guard: string }) => {
        const headers: Record<string, string> = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "content-type": "application/json", ...(session ? { cookie: session.cookie, "x-atom-guard": session.guard } : {}) };
        const answer = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: JSON.stringify(body) });
        return { body: (await answer.json()) as any, cookies: answer.headers.getSetCookie() };
      };
      const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
      const made = await bareAsk("POST", "/api/v1/setup", { code, name: "admin@atom.test", password: ADMIN_PASSWORD });
      const session = { cookie: first(made.cookies, `avioos-session-${port}`)!, guard: made.body.guard };
      const { keepPasskey } = await import("./store/passkeys");
      await bare.kernel.transaction(tx => keepPasskey(tx, made.body.user.id, { id: Uint8Array.of(1, 2, 3), key: { jwk: {}, alg: -7 } as never, counter: 0, label: "a key" }));
      expect((await bareAsk("PUT", "/api/v1/sign-in/settings", { ways: { password: false }, current: ADMIN_PASSWORD }, session)).body.error).toBe("input.invalid");
    } finally {
      await bare.stop();
    }
  });

  test("A44 A38 an administrator who keeps a passkey of their own may turn passwords and providers off, and keeps it", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const device = await new Device().ready();
    const options = await ask("POST", "/api/v1/me/ways/passkey/options", { session: admin, body: { current: ADMIN_PASSWORD } });
    expect((await ask("POST", "/api/v1/me/ways/passkey", { session: admin, body: { name: "the admin's key", ...(await device.create(options.body)) } })).status).toBe(201);
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    try {
      const changed = await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { password: false, provider: false }, current: ADMIN_PASSWORD } });
      expect(changed.body.ways).toEqual({ password: false, passkey: true, totp: true, provider: false });
      expect((await passkeySignIn(device)).status).toBe(200);
      // A38: and that passkey, now its only way in, is not removed.
      const key = (await ask("GET", "/api/v1/me/ways", { session: admin })).body.ways.find((w: { kind: string }) => w.kind === "passkey").id;
      expect((await ask("DELETE", `/api/v1/me/ways/${key}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body.error).toBe("input.invalid");
      expect((await passkeySignIn(device)).status).toBe(200);
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }
  });

  test("A18 at most ten challenges of one user wait to add a passkey", async () => {
    atom.gate.challenges.clear();
    const session = await signIn("keys@atom.test");
    const given: string[] = [];
    for (let i = 0; i < 11; i++) {
      from = `127.0.58.${i + 1}`;
      given.push((await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } })).body.challenge);
    }
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(atom.gate.challenges.size).toBe(10);
    expect(atom.gate.challenges.has(digest(given[0]!))).toBe(false);
    expect(atom.gate.challenges.has(digest(given[10]!))).toBe(true);
    atom.gate.challenges.clear();
  });

  test("A18 at most ten challenges of one address wait, and ten thousand in all", async () => {
    atom.gate.challenges.clear();
    from = "127.0.53.1";
    const given: string[] = [];
    for (let i = 0; i < 11; i++) given.push((await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} })).body.challenge);
    expect(atom.gate.challenges.size).toBe(10);
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(atom.gate.challenges.has(digest(given[0]!))).toBe(false);
    expect(atom.gate.challenges.has(digest(given[1]!))).toBe(true);
    atom.gate.challenges.clear();
    for (let i = 0; i < 10_000; i++) atom.gate.challenges.set(`waiting ${i}`, { purpose: "sign-in", until: Date.now() + 60_000 });
    await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
    expect(atom.gate.challenges.size).toBe(10_000);
    expect(atom.gate.challenges.has("waiting 0")).toBe(false);
    atom.gate.challenges.clear();
  });

  test("A27 A19 A21 a passkey of one's own proves who asks, both steps at once, in the session that asked, once; its challenge proves and does nothing else", async () => {
    const session = await signIn("keys@atom.test");
    const device = await new Device().ready();
    expect((await addPasskey(session, device, "a proving key")).status).toBe(201);
    const challenge = async (as = session) => {
      const asked = await ask("POST", "/api/v1/me/proof/passkey/options", { session: as, body: {} });
      expect(asked.status).toBe(200);
      return asked.body;
    };
    const options = await challenge();
    expect(options.userVerification).toBe("required");
    expect(options.allowCredentials.length).toBeGreaterThan(0);
    const proving = await newest(kernel);
    const proved = await ask("POST", "/api/v1/me/proof/passkey", { session, body: await device.get({ ...options, rpId: options.rpId }) });
    expect(proved.status).toBe(200);
    // C3 (the-record-of-changes.md): what a proof keeps of the passkey it was given by is written in the name of the user who proved.
    expect(await writers(kernel, proving)).toEqual([ids["keys@atom.test"]!]);
    expect(proved.body.proof).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(Date.parse(proved.body.until) - Date.now()).toBeGreaterThan(4 * 60_000);
    const made = await ask("POST", "/api/v1/me/tokens", { session, body: { name: "by a passkey", permissions: ["atom.get"], proof: proved.body.proof } });
    expect(made.status).toBe(201);
    expect((await ask("POST", "/api/v1/me/tokens", { session, body: { name: "again", permissions: ["atom.get"], proof: proved.body.proof } })).body.error).toBe("sign_in.again");
    // Not by another's passkey, not for another session's challenge, not twice.
    const other = await signIn("other@atom.test");
    const theirs = await new Device().ready();
    expect((await addPasskey(other, theirs)).status).toBe(201);
    const mine = await challenge();
    expect((await ask("POST", "/api/v1/me/proof/passkey", { session, body: await theirs.get(mine) })).body.error).toBe("sign_in.refused");
    const second = await signIn("keys@atom.test");
    const forSecond = await challenge(second);
    expect((await ask("POST", "/api/v1/me/proof/passkey", { session, body: await device.get(forSecond) })).body.error).toBe("sign_in.refused");
    // A proof challenge neither signs in nor adds a passkey.
    const unused = await challenge();
    expect((await ask("POST", "/api/v1/sign-in/passkey", { body: await device.get(unused) })).body.error).toBe("sign_in.refused");
    const another = await new Device().ready();
    const forAdd = await challenge();
    expect((await ask("POST", "/api/v1/me/ways/passkey", { session, body: await another.create({ challenge: forAdd.challenge, rp: { id: forAdd.rpId }, user: { id: Buffer.from(ids["keys@atom.test"]!).toString("base64url") } }) })).body.error).toBe("sign_in.refused");
    // Nor does a challenge to add a passkey prove.
    const toAdd = await ask("POST", "/api/v1/me/ways/passkey/options", { session, body: { current: PASSWORD } });
    expect((await ask("POST", "/api/v1/me/proof/passkey", { session, body: await device.get({ challenge: toAdd.body.challenge, rpId: toAdd.body.rp.id }) })).body.error).toBe("sign_in.refused");
    // W11: with the guard.
    expect((await ask("POST", "/api/v1/me/proof/passkey/options", { session, body: {}, headers: { "x-atom-guard": "wrong" } })).body.error).toBe("request.forged");
    expect((await ask("POST", "/api/v1/me/proof/passkey", { session, body: {}, headers: { "x-atom-guard": "wrong" } })).body.error).toBe("request.forged");
    // The refusals above were counted for this user: the count starts again here.
    const { Counted } = await import("./throttle");
    atom.gate.names = new Counted();
    from = "127.0.59.3";
    // A19: a counter that does not grow is a copied device, and proves nothing.
    const counted = await challenge();
    device.counter = 0;
    expect((await ask("POST", "/api/v1/me/proof/passkey", { session, body: await device.get(counted) })).body.error).toBe("sign_in.refused");
    device.counter = 100;
    expect((await ask("POST", "/api/v1/me/proof/passkey", { session, body: await device.get(await challenge()) })).status).toBe(200);
    // A15: a wrong answer counts, by the user and the address.
    atom.gate.names = new Counted();
    from = "127.0.59.1";
    for (let i = 0; i < 5; i++) await ask("POST", "/api/v1/me/proof/passkey", { session, body: { response: {} } });
    expect((await ask("POST", "/api/v1/me/proof/passkey", { session, body: { response: {} } })).status).toBe(429);
    // A44: not while passkeys are off.
    from = "127.0.59.2";
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    await kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), passkey: false } } });
    try {
      expect((await ask("POST", "/api/v1/me/proof/passkey/options", { session, body: {} })).body.error).toBe("sign_in.way_off");
      expect((await ask("POST", "/api/v1/me/proof/passkey", { session, body: {} })).body.error).toBe("sign_in.way_off");
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }
  });

  test("A27 at most ten tickets of proof of one user wait, and ten thousand in all", async () => {
    const { newProof } = await import("./signin/proof");
    atom.gate.proofs.clear();
    const given: string[] = [];
    for (let i = 0; i < 11; i++) given.push((await newProof(atom.gate, ids["keys@atom.test"]!, "a session")).proof);
    expect(atom.gate.proofs.size).toBe(10);
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(atom.gate.proofs.has(digest(given[0]!))).toBe(false);
    expect(atom.gate.proofs.has(digest(given[10]!))).toBe(true);
    atom.gate.proofs.clear();
    for (let i = 0; i < 10_000; i++) atom.gate.proofs.set(`waiting ${i}`, { user: `user ${i}`, session: "s", until: Date.now() + 60_000 });
    await newProof(atom.gate, ids["keys@atom.test"]!, "a session");
    expect(atom.gate.proofs.size).toBe(10_000);
    expect(atom.gate.proofs.has("waiting 0")).toBe(false);
    atom.gate.proofs.clear();
  });

  test("OW16 A18 A27 A30: default passkey naming, validation, PATCH rename (proof, guards, race, way_off), this: true, and concurrent last-way removal", async () => {
    const { Counted } = await import("./throttle");
    const { cleanPasskeyLabel, defaultPasskeyLabel, keepPasskey } = await import("./store/passkeys");
    const { folderOf, PASSKEY, PASSWORD: PW_TYPE } = await import("./store/folders");
    const { ALGORITHMS } = await import("./passkeys");

    // Unit checks for default labels, gap numbering, attachment hint, and label validation.
    expect(defaultPasskeyLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36", "platform")).toBe("Chrome on Mac");
    expect(defaultPasskeyLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15", "platform")).toBe("Safari on a Mac or iPad");
    expect(defaultPasskeyLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0", "cross-platform")).toBe("Phone or security key");
    expect(defaultPasskeyLabel("", undefined)).toBe("Passkey");

    for (const bad of ["", "   ", "a".repeat(101), "hi\n", "hi\u202E", "\uFEFF", "a\u2028b", "a\u2029b", "\u200B\u200C", "\uD800", "\u3164", "\u2800", "\u115F", "\uFFA0"]) {
      expect(() => cleanPasskeyLabel(bad)).toThrow();
    }
    expect(cleanPasskeyLabel("  " + "a".repeat(100) + "  ")).toBe("a".repeat(100));

    // Create fresh users `ways@atom.test` and `other-ways@atom.test` via admin API.
    const adminSess = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const people = (await kernel.byUrn("users"))!.id;
    const makeUser = async (name: string) => {
      const made = await ask("POST", "/api/v1/atoms", { session: adminSess, body: { parent_id: people, doc: { name, type: "atom.user" } } });
      expect(made.status).toBe(201);
      expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: adminSess, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
      return made.body.id as string;
    };
    const uid = await makeUser("ways@atom.test");
    await makeUser("other-ways@atom.test");
    const pwSess = await signIn("ways@atom.test");
    const otherSess = await signIn("other-ways@atom.test");
    const macUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";

    // Helper: create a passkey via HTTP with optional name & attachment.
    const enroll = async (sess: Session, opts: { name?: string; attachment?: string; ua?: string } = {}) => {
      const dev = await new Device().ready();
      const optBody: Record<string, unknown> = { current: PASSWORD };
      if (opts.name !== undefined) optBody.name = opts.name;
      const opt = await ask("POST", "/api/v1/me/ways/passkey/options", { session: sess, body: optBody, headers: { "user-agent": opts.ua ?? macUA } });
      expect(opt.status).toBe(200);
      const made = await dev.create({ challenge: opt.body.challenge, rp: { id: opt.body.rp.id }, user: { id: Buffer.from(uid).toString("base64url") } });
      const saveBody: Record<string, unknown> = { response: made.response };
      if (opts.name !== undefined) saveBody.name = opts.name;
      if (opts.attachment !== undefined) saveBody.authenticatorAttachment = opts.attachment;
      const saved = await ask("POST", "/api/v1/me/ways/passkey", { session: sess, body: saveBody, headers: { "user-agent": opts.ua ?? macUA } });
      return { dev, saved };
    };

    // Bad name rejected at options step BEFORE proof is checked (doesn't burn tries).
    atom.gate.names = new Counted();
    from = "127.0.59.80";
    const badOpt = await ask("POST", "/api/v1/me/ways/passkey/options", { session: pwSess, body: { name: "bad\u202E", current: "wrong-pw" } });
    expect(badOpt.status).toBe(400);
    expect(badOpt.body.error).toBe("input.invalid");

    // Default naming & lowest unused gap ("X", "X (3)" -> "X (2)"), old "This Mac" kept.
    const pk1 = await enroll(pwSess);
    expect(pk1.saved.status).toBe(201);
    expect(pk1.saved.body.name).toBe("Chrome on Mac");

    const pk2 = await enroll(pwSess);
    expect(pk2.saved.status).toBe(201);
    expect(pk2.saved.body.name).toBe("Chrome on Mac (2)");

    const pkOld = await enroll(pwSess, { name: "This Mac" });
    expect(pkOld.saved.body.name).toBe("This Mac");

    const pkPhone = await enroll(pwSess, { attachment: "cross-platform" });
    expect(pkPhone.saved.body.name).toBe("Phone or security key");

    // Gap fill: keep "Gap" and "Gap (3)", next default "Gap" -> "Gap (2)".
    const pkGap1 = await enroll(pwSess, { name: "Gap" });
    const pkGap3 = await enroll(pwSess, { name: "Gap (3)" });
    expect(pkGap1.saved.status).toBe(201);
    expect(pkGap3.saved.status).toBe(201);
    const gapFilled = await kernel.transaction(async tx => {
      const dummyDev = await new Device().ready();
      return keepPasskey(tx, uid, {
        id: dummyDev.id,
        key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! },
        counter: 0,
        defaultLabel: "Gap",
      });
    });
    expect(gapFilled.doc.label).toBe("Gap (2)");

    // GET /api/v1/me/ways marks `this: true` on password session, and reports `removable`, `can_add_passkey`, `can_set_password`.
    const listPw = await ask("GET", "/api/v1/me/ways", { session: pwSess });
    expect(listPw.status).toBe(200);
    expect(listPw.body.can_add_passkey).toBe(true);
    expect(listPw.body.can_set_password).toBe(true);
    // Passkeys turned off reports `can_add_passkey: false`.
    const signInSettings = (await kernel.byUrn("settings/sign-in"))!;
    const prevSignInDoc = signInSettings.doc;
    try {
      await kernel.update(signInSettings.id, { doc: { ...prevSignInDoc, ways: { ...(prevSignInDoc.ways as object), passkey: false } } });
      const listNoPk = await ask("GET", "/api/v1/me/ways", { session: pwSess });
      expect(listNoPk.status).toBe(200);
      expect(listNoPk.body.can_add_passkey).toBe(false);
    } finally {
      await kernel.update(signInSettings.id, { doc: prevSignInDoc });
    }
    const pwRow = listPw.body.ways.find((w: { kind: string }) => w.kind === "password");
    expect(pwRow.this).toBe(true);
    expect(pwRow.removable).toBe(true);
    expect(listPw.body.ways.find((w: { id: string }) => w.id === pk1.saved.body.id).this).toBeUndefined();

    // Sign in with pk1 -> `this: true` moves to pk1!
    const pkSign = await passkeySignIn(pk1.dev);
    expect(pkSign.status).toBe(200);
    const pkSess: Session = { cookie: first(pkSign.cookies, `avioos-session-${atom.port}`)!, guard: pkSign.body.guard };
    const listPk = await ask("GET", "/api/v1/me/ways", { session: pkSess });
    expect(listPk.body.ways.find((w: { id: string }) => w.id === pk1.saved.body.id).this).toBe(true);
    expect(listPk.body.ways.find((w: { kind: string }) => w.kind === "password").this).toBeUndefined();

    // Admin view (`seeTheirSignIn`) never includes `this`.
    const adminSee = await ask("GET", `/api/v1/users/${uid}/sign-in`, { session: adminSess });
    expect(adminSee.status).toBe(200);
    expect(adminSee.body.ways.every((w: { this?: boolean }) => w.this === undefined)).toBe(true);

    // `this: true` also works for a recovery session and for a linked provider session.
    const { makeSession } = await import("./store/sessions");
    const { LINK } = await import("./store/providers");
    const recSessObj = await kernel.transaction(tx => makeSession(tx, uid, "passkey", { way_id: pk1.saved.body.id, recovery_id: "rec-test" }));
    const recList = await ask("GET", "/api/v1/me/ways", { session: { cookie: `avioos-session-${atom.port}=${recSessObj.token}`, guard: "unused" } });
    expect(recList.status).toBe(200);
    expect(recList.body.ways.find((w: { id: string }) => w.id === pk1.saved.body.id).this).toBe(true);
    expect(recList.body.ways.find((w: { kind: string }) => w.kind === "password").this).toBeUndefined();

    const idpLink = await kernel.transaction(async tx => {
      const folder = await folderOf(tx, "sign-in", uid, true);
      return tx.create({ parent_id: folder.id, doc: { name: "idp-test", type: LINK, label: "Acme SSO", email: "ways@acme.test", at: new Date().toISOString() } });
    });
    const idpSessObj = await kernel.transaction(tx => makeSession(tx, uid, "provider", { way_id: idpLink.id }));
    const idpList = await ask("GET", "/api/v1/me/ways", { session: { cookie: `avioos-session-${atom.port}=${idpSessObj.token}`, guard: "unused" } });
    expect(idpList.status).toBe(200);
    expect(idpList.body.ways.find((w: { id: string }) => w.id === idpLink.id).this).toBe(true);
    expect(idpList.body.ways.find((w: { id: string }) => w.id === pk1.saved.body.id).this).toBeUndefined();
    await kernel.remove(idpLink.id);

    // PATCH rename checks — missing guard (403), wrong guard (403), token (401), wrong proof (401 + counted -> 429), other user/apps/prefs (404), own non-passkey (400), >limit (413).
    from = "127.0.59.81";
    atom.gate.names = new Counted();
    const pk1Id = pk1.saved.body.id as string;
    const missingGuardRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/me/ways/${pk1Id}`, {
      method: "PATCH",
      headers: { host: `localhost:${atom.port}`, origin: atom.origin, "x-forwarded-for": from, "content-type": "application/json", cookie: pwSess.cookie },
      body: JSON.stringify({ name: "New", current: PASSWORD }),
    });
    expect([missingGuardRes.status, ((await missingGuardRes.json()) as { error: string }).error]).toEqual([403, "request.forged"]);
    expect((await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: pwSess, body: { name: "New", current: PASSWORD }, headers: { "x-atom-guard": "wrong" } })).body.error).toBe("request.forged");
    const realTok = await ask("POST", "/api/v1/me/tokens", { session: pwSess, body: { name: "ren-tok", permissions: ["atom.get"], current: PASSWORD } });
    expect(realTok.status).toBe(201);
    const tokRen = await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: undefined, body: { name: "New", current: PASSWORD }, headers: { authorization: `Bearer ${realTok.body.token}` } });
    expect([tokRen.status, tokRen.body.error]).toEqual([401, "session.unknown"]);
    expect((await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: undefined, body: { name: "New" }, headers: { authorization: "Bearer badtoken" } })).status).toBe(401);
    expect((await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: pwSess, body: { name: "New", current: "wrong" } })).body.error).toBe("sign_in.again");
    // 4 more wrong proofs (5 total) -> 6th returns 429 sign_in.too_many.
    for (let i = 0; i < 4; i++) {
      expect((await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: pwSess, body: { name: "New", current: `wrong-${i}` } })).status).toBe(401);
    }
    expect(await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: pwSess, body: { name: "New", current: PASSWORD } })).toMatchObject({ status: 429, body: { error: "sign_in.too_many" } });
    // Fresh IP + cleared name throttle for subsequent checks.
    from = "127.0.59.85";
    atom.gate.names = new Counted();
    expect((await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: otherSess, body: { name: "Steal", current: PASSWORD } })).status).toBe(404);
    expect((await ask("PATCH", `/api/v1/me/ways/missing12345`, { session: pwSess, body: { name: "Nope", current: PASSWORD } })).status).toBe(404);
    expect((await ask("PATCH", `/api/v1/me/ways/${pwRow.id}`, { session: pwSess, body: { name: "Pw", current: PASSWORD } })).status).toBe(400);
    expect((await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: pwSess, body: { name: "x".repeat(70_000), current: PASSWORD } })).status).toBe(413);

    // `apps` / `prefs` folders inside sign-in folder return 404.
    const signInFolder = await kernel.reading(tx => folderOf(tx, "sign-in", uid, false));
    const appsFolder = await kernel.create({ parent_id: signInFolder!.id, doc: { name: "apps", type: "atom.folder" } });
    expect((await ask("PATCH", `/api/v1/me/ways/${appsFolder.id}`, { session: pwSess, body: { name: "Hack", current: PASSWORD } })).status).toBe(404);
    await kernel.remove(appsFolder.id);

    // Rename succeeds with password proof AND with passkey proof ticket (passkey proof updates `used`).
    from = "127.0.59.82";
    atom.gate.names = new Counted();
    const ren1 = await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: pwSess, body: { name: "Work Mac", current: PASSWORD } });
    expect(ren1.status).toBe(200);
    expect(ren1.body).toEqual({ id: pk1Id, kind: "passkey", name: "Work Mac" });
    const oldStill = (await ask("GET", "/api/v1/me/ways", { session: pwSess })).body.ways.find((w: { id: string }) => w.id === pkOld.saved.body.id);
    expect(oldStill.name).toBe("This Mac");

    // Passkey proof ticket updates `used` and works for rename.
    const usedBeforeProof = (await kernel.get(pk1Id))!.doc.used as string | null;
    setSystemTime(new Date(Date.now() + 2000));
    const prOpt = await ask("POST", "/api/v1/me/proof/passkey/options", { session: pkSess, body: {} });
    pk1.dev.counter += 5;
    const prDone = await ask("POST", "/api/v1/me/proof/passkey", { session: pkSess, body: await pk1.dev.get({ challenge: prOpt.body.challenge, rpId: prOpt.body.rpId }) });
    expect(prDone.status).toBe(200);
    const usedAfterProof = (await kernel.get(pk1Id))!.doc.used as string | null;
    expect(usedAfterProof).not.toBeNull();
    expect(usedAfterProof).not.toBe(usedBeforeProof);
    const ren2 = await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: pkSess, body: { name: "Home Mac", proof: prDone.body.proof } });
    expect(ren2.status).toBe(200);
    expect(ren2.body.name).toBe("Home Mac");

    // Forced-order race — a passkey sign-in between proof check and write keeps the new counter and `used`.
    setSystemTime(new Date(Date.now() + 2000));
    const racedCounterBefore = (await kernel.get(pk1Id))!.doc.counter as number;
    let racedOnce = false;
    let racedCounterAfter = -1;
    let racedUsedAfter: string | null = null;
    const origRun = atom.gate.atOnce.run.bind(atom.gate.atOnce);
    const raceSpy = spyOn(atom.gate.atOnce, "run").mockImplementation(async <T>(fn: () => Promise<T>) => {
      const res = await origRun(fn);
      if (!racedOnce) {
        racedOnce = true;
        pk1.dev.counter = racedCounterBefore + 7;
        const ch = await ask("POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
        const signed = await ask("POST", "/api/v1/sign-in/passkey", {
          body: await pk1.dev.get({ challenge: ch.body.challenge, rpId: ch.body.rpId }),
          headers: { cookie: ch.cookies.join("; "), "user-agent": macUA },
        });
        expect(signed.status).toBe(200);
        const mid = (await kernel.get(pk1Id))!;
        racedCounterAfter = mid.doc.counter as number;
        racedUsedAfter = mid.doc.used as string;
      }
      return res;
    });
    try {
      expect((await ask("PATCH", `/api/v1/me/ways/${pk1Id}`, { session: pwSess, body: { name: "Preserved", current: PASSWORD } })).status).toBe(200);
    } finally {
      raceSpy.mockRestore();
    }
    expect(racedOnce).toBe(true);
    expect(racedCounterAfter).toBeGreaterThan(racedCounterBefore);
    expect(racedUsedAfter).not.toBe(usedAfterProof);
    const afterRen = (await kernel.get(pk1Id))!;
    expect(afterRen.doc.label).toBe("Preserved");
    expect(afterRen.doc.counter).toBe(racedCounterAfter);
    expect(afterRen.doc.used).toBe(racedUsedAfter);

    // PUT /api/v1/me/password refuses 403 sign_in.way_off while passwords are off.
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    await kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), password: false } } });
    try {
      const pwOff = await ask("PUT", "/api/v1/me/password", { session: pkSess, body: { password: "new-password-1234", current: PASSWORD } });
      expect(pwOff.status).toBe(403);
      expect(pwOff.body.error).toBe("sign_in.way_off");
      const listOff = await ask("GET", "/api/v1/me/ways", { session: pkSess });
      expect(listOff.body.can_set_password).toBe(false);
      expect(listOff.body.ways.find((w: { kind: string }) => w.kind === "password").active).toBe(false);
      expect(listOff.body.ways.find((w: { id: string }) => w.id === pk1Id).active).toBe(true);
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }

    // In-write switch checks: PUT /me/password and POST /me/ways/passkey refuse 403 sign_in.way_off if switched off right before the write (`by` is given only by a write in someone's name, not when a session is noted as used).
    {
      const origTx = kernel.transaction.bind(kernel);
      let flipped = false;
      const spy = spyOn(kernel, "transaction").mockImplementation(async (work, by) => {
        if (!flipped && by !== undefined) {
          flipped = true;
          await origTx(tx => tx.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), password: false } } }));
        }
        return origTx(work, by);
      });
      try {
        const res = await ask("PUT", "/api/v1/me/password", { session: pwSess, body: { password: "new-password-1234", current: PASSWORD } });
        expect([res.status, res.body.error]).toEqual([403, "sign_in.way_off"]);
      } finally {
        spy.mockRestore();
        await origTx(tx => tx.update(settings.id, { doc: settings.doc }));
      }
    }
    {
      const optPk = await ask("POST", "/api/v1/me/ways/passkey/options", { session: pwSess, body: { current: PASSWORD }, headers: { "user-agent": macUA } });
      expect(optPk.status).toBe(200);
      const devPk = await new Device().ready();
      const madePk = await devPk.create({ challenge: optPk.body.challenge, rp: { id: optPk.body.rp.id }, user: { id: Buffer.from(uid).toString("base64url") } });
      const origTx = kernel.transaction.bind(kernel);
      let flipped = false;
      const spy = spyOn(kernel, "transaction").mockImplementation(async (work, by) => {
        if (!flipped && by !== undefined) {
          flipped = true;
          await origTx(tx => tx.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), passkey: false } } }));
        }
        return origTx(work, by);
      });
      try {
        const res = await ask("POST", "/api/v1/me/ways/passkey", { session: pwSess, body: { response: madePk.response }, headers: { "user-agent": macUA } });
        expect([res.status, res.body.error]).toEqual([403, "sign_in.way_off"]);
      } finally {
        spy.mockRestore();
        await origTx(tx => tx.update(settings.id, { doc: settings.doc }));
      }
    }

    // Concurrent last-way removal: keep exactly 2 ways (`pk1` and `password`), delete both in parallel -> 1x 200, 1x 400.
    const allNow = (await ask("GET", "/api/v1/me/ways", { session: pwSess })).body.ways.filter((w: { kind: string }) => w.kind === "passkey" || w.kind === "password");
    for (const w of allNow) {
      if (w.id !== pk1Id && w.kind === "passkey") {
        expect((await ask("DELETE", `/api/v1/me/ways/${w.id}`, { session: pwSess, body: { current: PASSWORD } })).status).toBe(200);
      }
    }
    const [remA, remB] = await Promise.all([
      ask("DELETE", `/api/v1/me/ways/${pk1Id}`, { session: pwSess, body: { current: PASSWORD } }),
      ask("DELETE", `/api/v1/me/ways/${pwRow.id}`, { session: pwSess, body: { current: PASSWORD } }),
    ]);
    expect([remA.status, remB.status].sort()).toEqual([200, 400]);
    const leftCount = await kernel.reading(async tx => {
      const f = await folderOf(tx, "sign-in", uid, false);
      return (await tx.children(f!.id, { limit: 50 })).atoms.filter(a => a.type === PASSKEY || a.type === PW_TYPE).length;
    });
    expect(leftCount).toBe(1);

    // Last way reports `removable: false` and `active: true` via GET /api/v1/me/ways: signed in with the one that is left, whichever it is.
    let afterLast: Session;
    if (remA.status === 200) afterLast = await signIn("ways@atom.test");
    else {
      const byPasskey = await passkeySignIn(pk1.dev);
      expect(byPasskey.status).toBe(200);
      afterLast = { cookie: first(byPasskey.cookies, `avioos-session-${atom.port}`)!, guard: byPasskey.body.guard };
    }
    const listLast = await ask("GET", "/api/v1/me/ways", { session: afterLast });
    expect(listLast.status).toBe(200);
    const activeWays = listLast.body.ways.filter((w: { kind: string }) => w.kind === "passkey" || w.kind === "password");
    expect(activeWays.length).toBe(1);
    expect(activeWays[0].removable).toBe(false);
    expect(activeWays[0].active).toBe(true);

    // Concurrent default naming: force "Chrome on Mac" to be kept just before the second write transaction so the name chosen inside the write is "(2)".
    const cUser = await makeUser("concurrent-ways@atom.test");
    const cSess = await signIn("concurrent-ways@atom.test");
    const cOpt2 = await ask("POST", "/api/v1/me/ways/passkey/options", { session: cSess, body: { current: PASSWORD }, headers: { "user-agent": macUA } });
    const [cDev1, cDev2] = await Promise.all([new Device().ready(), new Device().ready()]);
    const cMade2 = await cDev2.create({ challenge: cOpt2.body.challenge, rp: { id: cOpt2.body.rp.id }, user: { id: Buffer.from(cUser).toString("base64url") } });
    const origTxForRace = kernel.transaction.bind(kernel);
    let insertedBeforeWrite = false;
    let cSaved1!: Awaited<ReturnType<typeof ask>>;
    const namingRaceSpy = spyOn(kernel, "transaction").mockImplementation(async (work, by) => {
      if (!insertedBeforeWrite && by !== undefined) {
        insertedBeforeWrite = true;
        cSaved1 = await origTxForRace(async tx => {
          const kept = await keepPasskey(tx, cUser, {
            id: cDev1.id,
            key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! },
            counter: 0,
            defaultLabel: "Chrome on Mac",
          });
          return { status: 201, cookies: [], body: { id: kept.id, name: kept.doc.label } };
        });
      }
      return origTxForRace(work, by);
    });
    let cSaved2: Awaited<ReturnType<typeof ask>>;
    try {
      cSaved2 = await ask("POST", "/api/v1/me/ways/passkey", { session: cSess, body: { response: cMade2.response }, headers: { "user-agent": macUA } });
    } finally {
      namingRaceSpy.mockRestore();
      expect(insertedBeforeWrite).toBe(true);
    }
    expect([cSaved1.status, cSaved2.status]).toEqual([201, 201]);
    expect([cSaved1.body.name, cSaved2.body.name]).toEqual(["Chrome on Mac", "Chrome on Mac (2)"]);

    // Session ended before write (A28): POST /me/proof/passkey, POST /me/ways/passkey, DELETE /me/ways/:id.
    const { endSession } = await import("./store/sessions");
    const { digestOf } = await import("./secrets");
    const endRightBeforeTx = async (sessCookie: string, run: () => Promise<{ status: number; body: Record<string, unknown> }>) => {
      const token = sessCookie.slice(sessCookie.indexOf("=") + 1);
      const sessAtom = await kernel.byUrn(`session/${digestOf(token)}`);
      expect(sessAtom).not.toBeNull();
      const origTx = kernel.transaction.bind(kernel);
      let ended = false;
      const spy = spyOn(kernel, "transaction").mockImplementation(async (work, by) => {
        if (!ended && by !== undefined) {
          ended = true;
          await origTx(tx => endSession(tx, sessAtom!, "test-end"));
        }
        return origTx(work, by);
      });
      try {
        return await run();
      } finally {
        spy.mockRestore();
        expect(ended).toBe(true);
      }
    };

    // 1) POST /api/v1/me/proof/passkey
    const cPkSign = await passkeySignIn(cDev2);
    expect(cPkSign.status).toBe(200);
    const cPkSess: Session = { cookie: first(cPkSign.cookies, `avioos-session-${atom.port}`)!, guard: cPkSign.body.guard };
    const prOptEnd = await ask("POST", "/api/v1/me/proof/passkey/options", { session: cPkSess, body: {} });
    const cPkUsedBefore = (await kernel.get(cSaved2.body.id))!.doc.used;
    cDev2.counter += 3;
    const prEndBody = await cDev2.get({ challenge: prOptEnd.body.challenge, rpId: prOptEnd.body.rpId });
    const prEndRes = await endRightBeforeTx(cPkSess.cookie, () =>
      ask("POST", "/api/v1/me/proof/passkey", { session: cPkSess, body: prEndBody }),
    );
    expect([prEndRes.status, prEndRes.body.error]).toEqual([401, "session.ended"]);
    expect((await kernel.get(cSaved2.body.id))!.doc.used).toBe(cPkUsedBefore);

    // 2) POST /api/v1/me/ways/passkey
    const cSess2 = await signIn("concurrent-ways@atom.test");
    const addOptEnd = await ask("POST", "/api/v1/me/ways/passkey/options", { session: cSess2, body: { current: PASSWORD }, headers: { "user-agent": macUA } });
    const addDevEnd = await new Device().ready();
    const addMadeEnd = await addDevEnd.create({ challenge: addOptEnd.body.challenge, rp: { id: addOptEnd.body.rp.id }, user: { id: Buffer.from(cUser).toString("base64url") } });
    const addEndRes = await endRightBeforeTx(cSess2.cookie, () =>
      ask("POST", "/api/v1/me/ways/passkey", { session: cSess2, body: { response: addMadeEnd.response, name: "should-not-save" }, headers: { "user-agent": macUA } }),
    );
    expect([addEndRes.status, addEndRes.body.error]).toEqual([401, "session.ended"]);

    // 3) DELETE /api/v1/me/ways/:id
    const cSess3 = await signIn("concurrent-ways@atom.test");
    const delEndRes = await endRightBeforeTx(cSess3.cookie, () =>
      ask("DELETE", `/api/v1/me/ways/${cSaved1.body.id}`, { session: cSess3, body: { current: PASSWORD } }),
    );
    expect([delEndRes.status, delEndRes.body.error]).toEqual([401, "session.ended"]);
    expect(await kernel.get(cSaved1.body.id)).not.toBeNull();
    const cSessCheck = await signIn("concurrent-ways@atom.test");
    const cListCheck = await ask("GET", "/api/v1/me/ways", { session: cSessCheck });
    expect(cListCheck.body.ways.some((w: { name?: string }) => w.name === "should-not-save")).toBe(false);

    // Single-pass listWays: reading 2 ways vs 200 ways executes the same constant number of kernel `children` calls.
    const countListChildren = async (sess: Session) => {
      let childrenCalls = 0;
      const origReading = kernel.reading.bind(kernel);
      const spy = spyOn(kernel, "reading").mockImplementation(work =>
        origReading(tx =>
          work(
            new Proxy(tx, {
              get(target, prop, recv) {
                if (prop === "children") {
                  return (...args: Parameters<typeof tx.children>) => {
                    childrenCalls++;
                    return target.children(...args);
                  };
                }
                const val = Reflect.get(target, prop, recv);
                return typeof val === "function" ? val.bind(target) : val;
              },
            }),
          ),
        ),
      );
      try {
        const res = await ask("GET", "/api/v1/me/ways", { session: sess });
        expect(res.status).toBe(200);
        return { childrenCalls, count: res.body.ways.length as number };
      } finally {
        spy.mockRestore();
      }
    };
    const r2 = await countListChildren(cSessCheck);
    await kernel.transaction(async tx => {
      for (let i = 0; i < 198; i++) {
        await keepPasskey(tx, cUser, {
          id: crypto.getRandomValues(new Uint8Array(16)),
          key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! },
          counter: 0,
          label: `Bulk ${i}`,
        });
      }
    });
    const r200 = await countListChildren(cSessCheck);
    expect(r200.count).toBeGreaterThanOrEqual(200);
    expect(r200.childrenCalls).toBe(r2.childrenCalls);
    expect(r200.childrenCalls).toBeLessThanOrEqual(2);
  }, 30_000);
});
