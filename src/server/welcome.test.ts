// OW1 to OW3, OW9, OW11, OW12: welcome links, recovery, recovery marks, 60-second removals,
// and non-default profile passkey display names.

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { Log } from "./serve";

type CborValue = number | Uint8Array | string | CborValue[] | Map<CborValue, CborValue>;
function cborHead(major: number, length: number): Uint8Array {
  if (length < 24) return Uint8Array.of((major << 5) | length);
  if (length < 256) return Uint8Array.of((major << 5) | 24, length);
  if (length < 65536) return Uint8Array.of((major << 5) | 25, length >> 8, length & 255);
  return Uint8Array.of((major << 5) | 26, (length >>> 24) & 255, (length >> 16) & 255, (length >> 8) & 255, length & 255);
}
function cbor(value: CborValue): Uint8Array {
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (value instanceof Uint8Array) return Buffer.concat([cborHead(2, value.length), value]);
  if (typeof value === "string") {
    const bytes = Buffer.from(value);
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  return Buffer.concat([cborHead(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeToken } from "./store/tokens";

const silent: Log = { info: () => {}, error: () => {} };
const TEST_KEY = "33".repeat(32);

const sha256 = (data: Uint8Array | string) => new Uint8Array(createHash("sha256").update(data).digest());

class VirtualPasskey {
  readonly id = crypto.getRandomValues(new Uint8Array(16));
  readonly pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  counter = 1;
  userHandle = new Uint8Array(0);

  private authData(rpId: string, flags: number, attested?: Uint8Array): Uint8Array {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(++this.counter);
    return Buffer.concat([sha256(rpId), Uint8Array.of(flags), c, ...(attested ? [attested] : [])]);
  }

  create(options: { challenge: string; rp: { id: string }; user: { id: string } }, origin: string) {
    this.userHandle = new Uint8Array(Buffer.from(options.user.id, "base64url"));
    const jwk = this.pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const cose = cbor(new Map<CborValue, CborValue>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x, "base64url")],
      [-3, Buffer.from(jwk.y, "base64url")],
    ]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.id.length);
    const attested = Buffer.concat([Buffer.alloc(16), len, this.id, cose]);
    const authData = this.authData(options.rp.id, 0x45, attested);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin }));
    const attestationObject = cbor(new Map<CborValue, CborValue>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]));
    return {
      id: Buffer.from(this.id).toString("base64url"),
      rawId: Buffer.from(this.id).toString("base64url"),
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        attestationObject: Buffer.from(attestationObject).toString("base64url"),
      },
    };
  }

  get(options: { challenge: string; rpId: string }, origin: string) {
    const authData = this.authData(options.rpId, 0x05);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin }));
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), this.pair.privateKey);
    return {
      id: Buffer.from(this.id).toString("base64url"),
      rawId: Buffer.from(this.id).toString("base64url"),
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        authenticatorData: Buffer.from(authData).toString("base64url"),
        signature: signature.toString("base64url"),
        userHandle: Buffer.from(this.userHandle).toString("base64url"),
      },
    };
  }
}

function cookiePair(cookies: string[], prefix: string): string {
  const found = cookies.find(c => c.startsWith(`${prefix}=`));
  return found ? found.split(";")[0]! : "";
}

async function boot(extraEnv: Record<string, string> = {}): Promise<{ atom: Started; dir: string; sock: string; stop: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "av-welcome-"));
  const sock = join(dir, "a.sock");
  const settings = testSettings({
    AVIOOS_STORE: join(dir, "atom.db"),
    AVIOOS_FILES: join(dir, "files"),
    AVIOOS_KEY: TEST_KEY,
    AVIOOS_PORT: "0",
    AVIOOS_SOCKET: sock,
    ...extraEnv,
  });
  const atom = await start(settings, silent, { terminal: false, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } });
  return {
    atom,
    dir,
    sock,
    stop: async () => {
      await atom.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function ask(
  atom: Started,
  method: string,
  path: string,
  opts: {
    socket?: string;
    body?: unknown;
    cookie?: string;
    guard?: string;
    token?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = {
    host: `localhost:${atom.port}`,
    origin: atom.origin,
    ...(opts.headers ?? {}),
  };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard) headers["x-atom-guard"] = opts.guard;
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit & { unix?: string } = {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  };
  if (opts.socket) init.unix = opts.socket;
  const res = await fetch(`${atom.origin}${path}`, init);
  const body = (await res.json().catch(() => null)) as any;
  return { status: res.status, body, cookies: res.headers.getSetCookie(), headers: res.headers };
}

afterEach(() => {
  setSystemTime();
});

describe("the owner: welcome links and recovery (OW1 to OW3, OW9, OW11, OW12)", () => {
  test("OW1 OW2 OW3: socket-only creation (TCP 127.0.0.1 is 404), Origin: null & bearer refused, once, 10 min, uncounted unknown take, passkey first admin + OW12 profile displayName", async () => {
    const env = await boot({ AVIOOS_PROFILE_NAME: "work" });
    try {
      const { atom, sock } = env;

      // Guest /api/v1/me reports `setup: "none"` on loopback/socket.
      const meGuest = await ask(atom, "GET", "/api/v1/me");
      expect(meGuest.status).toBe(200);
      expect(meGuest.body).toMatchObject({ guest: true, setup: "none", local: true, platform: process.platform });

      // Origin: null refused pre-auth including OPTIONS, never sets ACAO: null.
      const optNull = await ask(atom, "OPTIONS", "/api/v1/welcome/check", { headers: { origin: "null" } });
      expect(optNull.status).toBe(403);
      expect(optNull.body.error).toBe("request.forged");
      expect(optNull.headers.get("access-control-allow-origin")).toBeNull();

      // OW1: exact same request over TCP loopback (127.0.0.1) MUST be 404 atom.not_found!
      const overTcp = await ask(atom, "POST", "/api/v1/welcome", { body: { name: "Ada" } });
      expect(overTcp.status).toBe(404);
      expect(overTcp.body.error).toBe("atom.not_found");

      // Bearer token refused on socket (A34).
      const withBearer = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, token: "atom_fake", body: {} });
      expect(withBearer.status).toBe(401);
      expect(withBearer.body.error).toBe("session.unknown");

      // Control/bidi characters in suggested name refused (400 input.invalid).
      expect((await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: { name: "Ada\u202e" } })).status).toBe(400);

      // Over Unix socket: succeeds (201) and mints 128-bit token; a second link ends the first (OW2).
      const first = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: { name: "Ada" } });
      expect(first.status).toBe(201);
      expect(first.body.purpose).toBe("first");
      expect(first.body.token).toMatch(/^[A-Za-z0-9_-]{22}$/);

      const second = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: { name: "Ada Lovelace" } });
      expect(second.status).toBe(201);

      // First link was ended by the second.
      expect((await ask(atom, "POST", "/api/v1/welcome/check", { body: { token: first.body.token } })).body).toEqual({ waiting: false });
      const checked = await ask(atom, "POST", "/api/v1/welcome/check", { body: { token: second.body.token } });
      expect(checked.body).toMatchObject({ waiting: true, purpose: "first", name: "Ada Lovelace", profile: "work" });

      // OW3: unknown token tries are NOT counted and NEVER hold out a valid link.
      for (let i = 0; i < 8; i++) {
        const bad = await ask(atom, "POST", "/api/v1/welcome/take", {
          body: { token: `unknown-token-${i}`, name: "Ada", way: { kind: "password", password: "a-long-password-123" } },
        });
        expect(bad.status).toBe(401);
        expect(bad.body.error).toBe("sign_in.refused");
      }

      // Passkey creation options carry `rp.name = "avioos"` and non-`default` displayName (OW12).
      const opts = await ask(atom, "POST", "/api/v1/welcome/passkey/options", {
        body: { token: second.body.token, name: "ada" },
      });
      expect(opts.status).toBe(200);
      expect(opts.body.rp).toEqual({ id: "localhost", name: "avioos" });
      expect(opts.body.user.displayName).toBe("ada (avioos work)");

      // Take the welcome link with a passkey in one transaction!
      const pk = new VirtualPasskey();
      const createdCred = pk.create(opts.body, atom.origin);
      const taken = await ask(atom, "POST", "/api/v1/welcome/take", {
        body: { token: second.body.token, name: "ada", way: { kind: "passkey", response: createdCred.response } },
        headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36" },
      });
      expect(taken.status).toBe(201);
      expect(taken.body.user.name).toBe("ada");
      expect(taken.body.guard).toBeTruthy();
      const adaCookie = cookiePair(taken.cookies, `avioos-session-${atom.port}`);
      const adaWays = await ask(atom, "GET", "/api/v1/me/ways", { cookie: adaCookie });
      expect(adaWays.body.ways[0].name).toBe("Chrome on Mac");
      expect(adaWays.body.ways[0].this).toBe(true);

      // Replaying the same link is 401 sign_in.refused; setup code is gone; /api/v1/me is now ready.
      expect(
        (await ask(atom, "POST", "/api/v1/welcome/take", {
          body: { token: second.body.token, name: "ada", way: { kind: "password", password: "another-long-password" } },
        })).status,
      ).toBe(401);
      expect(atom.gate.setup).toBeNull();
      expect((await ask(atom, "GET", "/api/v1/me")).body.setup).toBe("ready");

      // New `first` welcome link is refused now that an admin can sign in.
      expect((await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: {} })).status).toBe(403);

      // Sign in again with the passkey created during welcome (proves userHandle binding!).
      const ch = await ask(atom, "POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
      const pkCookie = cookiePair(ch.cookies, `avioos-passkey-${atom.port}`);
      const assertion = pk.get(ch.body, atom.origin);
      const signed = await ask(atom, "POST", "/api/v1/sign-in/passkey", { cookie: pkCookie, body: assertion });
      expect(signed.status).toBe(200);
      expect(signed.body.user.name).toBe("ada");
    } finally {
      await env.stop();
    }
  });

  test("OW2: welcome link expires after 10 minutes", async () => {
    const env = await boot();
    try {
      const { atom, sock } = env;
      const w = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: {} });
      expect(w.status).toBe(201);
      setSystemTime(new Date(Date.now() + 11 * 60_000));
      expect((await ask(atom, "POST", "/api/v1/welcome/check", { body: { token: w.body.token } })).body).toEqual({ waiting: false });
      expect(
        (await ask(atom, "POST", "/api/v1/welcome/take", {
          body: { token: w.body.token, name: "ada", way: { kind: "password", password: "a-long-enough-password" } },
        })).status,
      ).toBe(401);
    } finally {
      await env.stop();
    }
  });

  test("OW9: recovery removes old password & second step, turns on disabled way (A44), lists stays, allows 60s no-proof removals + DELETE /me/tokens, writes immutable atom.recovery, enforces dismissal/30-day/revoke rules", async () => {
    const env = await boot();
    try {
      const { atom, sock } = env;

      // 1. Set up admin `alice` with password, add an old passkey + a program key, then disable passkeys in settings/sign-in!
      const w1 = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: {} });
      const take1 = await ask(atom, "POST", "/api/v1/welcome/take", {
        body: { token: w1.body.token, name: "alice", way: { kind: "password", password: "alice-original-password" } },
      });
      expect(take1.status).toBe(201);
      const aliceId = take1.body.user.id as string;
      const aliceCookie1 = cookiePair(take1.cookies, `avioos-session-${atom.port}`);
      const aliceGuard1 = take1.body.guard as string;

      // Add a pre-existing passkey (pkOld) + a program token.
      const optOld = await ask(atom, "POST", "/api/v1/me/ways/passkey/options", {
        cookie: aliceCookie1,
        guard: aliceGuard1,
        body: { current: "alice-original-password" },
      });
      const pkOld = new VirtualPasskey();
      const addedOld = await ask(atom, "POST", "/api/v1/me/ways/passkey", {
        cookie: aliceCookie1,
        guard: aliceGuard1,
        body: { name: "Old Key", response: pkOld.create(optOld.body, atom.origin).response },
      });
      expect(addedOld.status).toBe(201);
      const pkOldId = addedOld.body.id as string;

      // Also add a second old passkey (pkKeep) so we can sign in with a pre-existing way later!
      const optKeep = await ask(atom, "POST", "/api/v1/me/ways/passkey/options", {
        cookie: aliceCookie1,
        guard: aliceGuard1,
        body: { current: "alice-original-password" },
      });
      const pkKeep = new VirtualPasskey();
      const addedKeep = await ask(atom, "POST", "/api/v1/me/ways/passkey", {
        cookie: aliceCookie1,
        guard: aliceGuard1,
        body: { name: "Pre-existing Key", response: pkKeep.create(optKeep.body, atom.origin).response },
      });
      expect(addedKeep.status).toBe(201);

      // Make two program tokens.
      await atom.kernel.transaction(async tx => {
        await makeToken(tx, aliceId, { label: "cli-1", permissions: ["atom.get"], atoms: null, days: 30 });
        await makeToken(tx, aliceId, { label: "cli-2", permissions: ["atom.get"], atoms: null, days: 30 });
      });

      // Turn OFF `passkey` in `settings/sign-in` so we test OW9/A44 turning it back on!
      await atom.kernel.transaction(async tx => {
        const s = (await tx.byUrn("settings/sign-in"))!;
        await tx.update(s.id, { doc: { ...s.doc, ways: { ...(s.doc.ways as Record<string, unknown>), passkey: false } } });
      });

      // 2. OW1/OW9: bare `{ recover: true }` on a single-owner install (seed `root` + `alice`) recovers `alice`!
      const singleRec = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: { recover: true } });
      expect(singleRec.status).toBe(201);
      expect(singleRec.body.purpose).toBe("recover");
      expect(singleRec.body.user).toBe("alice");

      // Add a second non-root active administrator (`bob`) to verify multi-admin `{ recover: true }` -> 400 and per-admin dismissal!
      let bobId = "";
      let bobCookie = "";
      let bobGuard = "";
      await atom.kernel.transaction(async tx => {
        const usersFolder = (await tx.byUrn("users"))!;
        const adminGroup = (await tx.byUrn("group/administrators"))!;
        const adminMembers = (await tx.child(adminGroup.id, "members"))!;
        const authGroup = (await tx.byUrn("group/authenticated"))!;
        const authMembers = (await tx.child(authGroup.id, "members"))!;
        const bob = await tx.create({ parent_id: usersFolder.id, doc: { name: "bob", type: "atom.user" } });
        bobId = bob.id;
        await tx.create({ parent_id: adminMembers.id, doc: { name: bobId, type: "atom.group.member" } });
        await tx.create({ parent_id: authMembers.id, doc: { name: bobId, type: "atom.group.member" } });
      });
      const bobHash = await (await import("./store/passwords")).hashOf(atom.gate.key, "bob-strong-password-123");
      await atom.kernel.transaction(async tx => {
        const { keepPassword } = require("./store/passwords");
        await keepPassword(tx, bobId, bobHash);
      });
      const bobSignIn = await ask(atom, "POST", "/api/v1/sign-in/password", {
        body: { name: "bob", password: "bob-strong-password-123" },
      });
      expect(bobSignIn.status).toBe(200);
      bobCookie = cookiePair(bobSignIn.cookies, `avioos-session-${atom.port}`);
      bobGuard = bobSignIn.body.guard as string;

      // With 2 non-root active admins (`alice` + `bob`), bare `{ recover: true }` returns 400 input.invalid.
      const multi = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: { recover: true } });
      expect(multi.status).toBe(400);

      // Give alice a second step (TOTP + recovery codes) so we prove recovery removes both!
      const appAdded = await ask(atom, "POST", "/api/v1/me/ways/app", {
        cookie: aliceCookie1,
        guard: aliceGuard1,
        body: { current: "alice-original-password" },
      });
      expect(appAdded.status).toBe(201);
      const { codeAt, stepOf } = await import("./steps");
      const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
      let bits = 0;
      let val = 0;
      const secretBytes: number[] = [];
      for (const ch of String(appAdded.body.secret)) {
        const idx = alpha.indexOf(ch);
        if (idx < 0) continue;
        val = (val << 5) | idx;
        bits += 5;
        if (bits >= 8) {
          secretBytes.push((val >>> (bits - 8)) & 0xff);
          bits -= 8;
        }
      }
      const totpCode = codeAt(new Uint8Array(secretBytes), stepOf(Date.now()));
      const appConf = await ask(atom, "POST", "/api/v1/me/ways/app/confirm", {
        cookie: aliceCookie1,
        guard: aliceGuard1,
        body: { code: totpCode },
      });
      expect(appConf.status).toBe(200);
      expect(Array.isArray(appConf.body.recovery)).toBe(true);

      const wRec = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: { recover: "alice" } });
      expect(wRec.status).toBe(201);
      expect(wRec.body.purpose).toBe("recover");
      expect(wRec.body.user).toBe("alice");

      // Take recovery with a NEW passkey (pkNew) — old password must be removed, passkeys turned back on, old session ended!
      const optNew = await ask(atom, "POST", "/api/v1/welcome/passkey/options", { body: { token: wRec.body.token } });
      expect(optNew.status).toBe(200);
      const pkNew = new VirtualPasskey();
      const recTake = await ask(atom, "POST", "/api/v1/welcome/take", {
        body: {
          token: wRec.body.token,
          way: { kind: "passkey", authenticatorAttachment: "cross-platform", response: pkNew.create(optNew.body, atom.origin).response },
        },
        headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36" },
      });
      expect(recTake.status).toBe(200);
      expect(recTake.body.way_enabled).toBe(true);
      expect(recTake.body.stays.passkeys.map((p: { id: string }) => p.id).sort()).toEqual([pkOldId, addedKeep.body.id].sort());
      expect(recTake.body.stays.tokens.length).toBe(2);

      const recCookie = cookiePair(recTake.cookies, `avioos-session-${atom.port}`);
      const recGuard = recTake.body.guard as string;

      // Old session ended!
      expect((await ask(atom, "GET", "/api/v1/me", { cookie: aliceCookie1 })).body.error).toBe("session.ended");
      // Old password removed -> sign_in.refused!
      expect(
        (await ask(atom, "POST", "/api/v1/sign-in/password", { body: { name: "alice", password: "alice-original-password" } })).status,
      ).toBe(401);
      // Second step (TOTP app + recovery codes) removed; recovery passkey named "Phone or security key" and marked `this: true`.
      const waysAfter = await ask(atom, "GET", "/api/v1/me/ways", { cookie: recCookie });
      expect(waysAfter.body.ways.some((w: { kind: string }) => w.kind === "app" || w.kind === "recovery")).toBe(false);
      const markedRec = waysAfter.body.ways.find((w: { this?: boolean }) => w.this === true);
      expect(markedRec?.kind).toBe("passkey");
      expect(markedRec?.name).toBe("Phone or security key");

      // 3. OW9: 60-second no-proof removal of a `stays` passkey (`pkOldId`) works for THIS recovery session!
      const rmStays = await ask(atom, "DELETE", `/api/v1/me/ways/${pkOldId}`, {
        cookie: recCookie,
        guard: recGuard,
        body: { recovery: true },
      });
      expect(rmStays.status).toBe(200);
      expect(rmStays.body).toEqual({ removed: true });

      // DELETE /api/v1/me/tokens ends all keys with no A27 proof (A27 / OW9).
      const rmAllKeys = await ask(atom, "DELETE", "/api/v1/me/tokens", { cookie: recCookie, guard: recGuard });
      expect(rmAllKeys.status).toBe(200);
      expect(rmAllKeys.body).toEqual({ ended: 2 });

      // Past 60 seconds, removing another `stays` way without proof fails with 401 sign_in.again!
      const baseTime = Date.now();
      setSystemTime(new Date(baseTime + 65_000));
      const rmLate = await ask(atom, "DELETE", `/api/v1/me/ways/${addedKeep.body.id}`, {
        cookie: recCookie,
        guard: recGuard,
        body: { recovery: true },
      });
      expect(rmLate.status).toBe(401);
      expect(rmLate.body.error).toBe("sign_in.again");
      setSystemTime(new Date(baseTime + 1_000));

      // 4. Durable `atom.recovery` under `system/recoveries` is readable by admin, immutable via atom API (`409 atom.kept`)!
      const recFolder = (await atom.kernel.byUrn("recoveries"))!;
      const recChildren = await ask(atom, "GET", `/api/v1/atoms/${recFolder.id}/children`, { cookie: recCookie });
      expect(recChildren.status).toBe(200);
      expect(recChildren.body.atoms.length).toBe(1);
      const recAtomId = recChildren.body.atoms[0].id as string;

      expect(
        (await ask(atom, "DELETE", `/api/v1/atoms/${recAtomId}`, { cookie: recCookie, guard: recGuard })).body.error,
      ).toBe("atom.kept");
      expect(
        (await ask(atom, "PATCH", `/api/v1/atoms/${recAtomId}`, {
          cookie: recCookie,
          guard: recGuard,
          body: { doc: { name: "tampered", type: "atom.recovery" } },
        })).body.error,
      ).toBe("atom.kept");
      expect(
        (await ask(atom, "POST", "/api/v1/atoms", {
          cookie: recCookie,
          guard: recGuard,
          body: { parent_id: recFolder.id, doc: { name: "fake", type: "atom.recovery" } },
        })).body.error,
      ).toBe("atom.kept");

      // 5. Recovery session sees the mark ONCE, cannot dismiss before 30 days (403), cannot revoke (403).
      const seen1 = await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: recCookie });
      expect(seen1.body.recoveries.length).toBe(1);
      expect(seen1.body.recoveries[0]).toMatchObject({ id: recAtomId, can_dismiss: false, can_revoke: false });
      const seen2 = await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: recCookie });
      expect(seen2.body.recoveries).toEqual([]);

      expect(
        (await ask(atom, "POST", `/api/v1/me/recoveries/${recAtomId}/dismiss`, { cookie: recCookie, guard: recGuard, body: {} })).status,
      ).toBe(403);
      expect(
        (await ask(atom, "POST", `/api/v1/me/recoveries/${recAtomId}/revoke`, { cookie: recCookie, guard: recGuard, body: {} })).status,
      ).toBe(403);

      // 5b. Security regression (OW9): a NEW passkey or password created AFTER recovery MUST NOT be able to dismiss (<30d) or revoke!
      const proofCh = await ask(atom, "POST", "/api/v1/me/proof/passkey/options", { cookie: recCookie, guard: recGuard, body: {} });
      const proofRes = await ask(atom, "POST", "/api/v1/me/proof/passkey", {
        cookie: recCookie,
        guard: recGuard,
        body: pkNew.get(proofCh.body, atom.origin),
      });
      expect(proofRes.status).toBe(200);
      const evilOpt = await ask(atom, "POST", "/api/v1/me/ways/passkey/options", {
        cookie: recCookie,
        guard: recGuard,
        body: { proof: proofRes.body.proof },
      });
      expect(evilOpt.status).toBe(200);
      const pkEvil = new VirtualPasskey();
      const evilAdded = await ask(atom, "POST", "/api/v1/me/ways/passkey", {
        cookie: recCookie,
        guard: recGuard,
        body: { name: "Post-Recovery Key", response: pkEvil.create(evilOpt.body, atom.origin).response },
      });
      expect(evilAdded.status).toBe(201);
      const chEvil = await ask(atom, "POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
      const signEvil = await ask(atom, "POST", "/api/v1/sign-in/passkey", {
        cookie: cookiePair(chEvil.cookies, `avioos-passkey-${atom.port}`),
        body: pkEvil.get(chEvil.body, atom.origin),
      });
      expect(signEvil.status).toBe(200);
      const evilCookie = cookiePair(signEvil.cookies, `avioos-session-${atom.port}`);
      const evilGuard = signEvil.body.guard as string;
      const evilList = await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: evilCookie });
      expect(evilList.body.recoveries[0]).toMatchObject({ id: recAtomId, can_dismiss: false, can_revoke: false });
      expect((await ask(atom, "POST", `/api/v1/me/recoveries/${recAtomId}/dismiss`, { cookie: evilCookie, guard: evilGuard, body: {} })).status).toBe(403);
      expect((await ask(atom, "POST", `/api/v1/me/recoveries/${recAtomId}/revoke`, { cookie: evilCookie, guard: evilGuard, body: {} })).status).toBe(403);

      // 5c. Second admin (`bob`) sees the mark with `can_dismiss: true, can_revoke: false`; dismissing hides it for bob alone!
      const bobSeen = await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: bobCookie });
      expect(bobSeen.body.recoveries.length).toBe(1);
      expect(bobSeen.body.recoveries[0]).toMatchObject({ id: recAtomId, can_dismiss: true, can_revoke: false });
      expect((await ask(atom, "POST", `/api/v1/me/recoveries/${recAtomId}/revoke`, { cookie: bobCookie, guard: bobGuard, body: {} })).status).toBe(403);
      expect((await ask(atom, "POST", `/api/v1/me/recoveries/${recAtomId}/dismiss`, { cookie: bobCookie, guard: bobGuard, body: {} })).status).toBe(200);
      expect((await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: bobCookie })).body.recoveries).toEqual([]);

      // 5d. After 30 days, even a post-recovery way (`pkEvil`) can dismiss for its own way only (while pre-existing `pkKeep` still sees it!).
      setSystemTime(new Date(baseTime + 31 * 86_400_000));
      const chEvil30 = await ask(atom, "POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
      const signEvil30 = await ask(atom, "POST", "/api/v1/sign-in/passkey", {
        cookie: cookiePair(chEvil30.cookies, `avioos-passkey-${atom.port}`),
        body: pkEvil.get(chEvil30.body, atom.origin),
      });
      expect(signEvil30.status).toBe(200);
      const evilCookie30 = cookiePair(signEvil30.cookies, `avioos-session-${atom.port}`);
      const evilGuard30 = signEvil30.body.guard as string;
      const evilDismiss30 = await ask(atom, "POST", `/api/v1/me/recoveries/${recAtomId}/dismiss`, {
        cookie: evilCookie30,
        guard: evilGuard30,
        body: {},
      });
      expect(evilDismiss30.status).toBe(200);
      expect((await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: evilCookie30 })).body.recoveries).toEqual([]);
      setSystemTime();

      // 6. Sign in with pre-existing passkey `pkKeep` -> sees mark on every check with `can_dismiss: true, can_revoke: true`!
      const chKeep = await ask(atom, "POST", "/api/v1/sign-in/passkey/challenge", { body: {} });
      const signKeep = await ask(atom, "POST", "/api/v1/sign-in/passkey", {
        cookie: cookiePair(chKeep.cookies, `avioos-passkey-${atom.port}`),
        body: pkKeep.get(chKeep.body, atom.origin),
      });
      expect(signKeep.status).toBe(200);
      const keepCookie = cookiePair(signKeep.cookies, `avioos-session-${atom.port}`);
      const keepGuard = signKeep.body.guard as string;

      const keepSeen1 = await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: keepCookie });
      expect(keepSeen1.body.recoveries.length).toBe(1);
      expect(keepSeen1.body.recoveries[0]).toMatchObject({ id: recAtomId, can_dismiss: true, can_revoke: true });
      const keepSeen2 = await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: keepCookie });
      expect(keepSeen2.body.recoveries.length).toBe(1);

      // 7. "This wasn't me" (`revoke`) removes the recovery-made passkey, ends its session, and hides mark for everyone!
      const revoked = await ask(atom, "POST", `/api/v1/me/recoveries/${recAtomId}/revoke`, {
        cookie: keepCookie,
        guard: keepGuard,
        body: {},
      });
      expect(revoked.status).toBe(200);
      expect(revoked.body).toEqual({ revoked: true, sessions_ended: 1 });
      // Recovery session is now ended!
      expect((await ask(atom, "GET", "/api/v1/me", { cookie: recCookie })).body.error).toBe("session.ended");
      // Recovery mark is now gone from /me/recoveries!
      expect((await ask(atom, "GET", "/api/v1/me/recoveries", { cookie: keepCookie })).body.recoveries).toEqual([]);
    } finally {
      await env.stop();
    }
  });
});
