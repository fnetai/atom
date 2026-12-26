// OW13, OW14: program approval requests, confirmation codes, 5-second polling,
// 5-wrong-code termination, deny, off-socket permission refusal, and source classification.

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const silent: Log = { info: () => {}, error: () => {} };
const TEST_KEY = "44".repeat(32);

function cookiePair(cookies: string[], prefix: string): string {
  const found = cookies.find(c => c.startsWith(`${prefix}=`));
  return found ? found.split(";")[0]! : "";
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "av-approve-"));
  const sock = join(dir, "a.sock");
  const settings = testSettings({
    AVIOOS_STORE: join(dir, "atom.db"),
    AVIOOS_FILES: join(dir, "files"),
    AVIOOS_KEY: TEST_KEY,
    AVIOOS_PORT: "0",
    AVIOOS_SOCKET: sock,
  });
  const atom = await start(settings, silent, { terminal: false, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } });
  // Set up admin `owner` via welcome.
  const w = await ask(atom, "POST", "/api/v1/welcome", { socket: sock, body: {} });
  const t = await ask(atom, "POST", "/api/v1/welcome/take", {
    body: { token: w.body.token, name: "owner", way: { kind: "password", password: "owner-password-123" } },
  });
  return {
    atom,
    dir,
    sock,
    cookie: cookiePair(t.cookies, `avioos-session-${atom.port}`),
    guard: t.body.guard as string,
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
  opts: { socket?: string; body?: unknown; cookie?: string; guard?: string; token?: string; headers?: Record<string, string> } = {},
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

afterEach(() => setSystemTime());

describe("the owner: program approvals (OW13, OW14)", () => {
  test("OW13 OW14: full login approval over socket, 5s poll slow_down, one-time secret collection, and default least permissions", async () => {
    const env = await boot();
    try {
      const { atom, sock, cookie, guard } = env;

      // Origin: null refused pre-auth including OPTIONS.
      const optNull = await ask(atom, "OPTIONS", "/api/v1/approvals", { headers: { origin: "null" } });
      expect(optNull.status).toBe(403);
      expect(optNull.body.error).toBe("request.forged");
      expect(optNull.headers.get("access-control-allow-origin")).toBeNull();

      // Bad / bidi / >64-char name refused (400 input.invalid).
      expect((await ask(atom, "POST", "/api/v1/approvals", { socket: sock, body: { kind: "key", name: "bot\u202e" } })).status).toBe(400);
      expect((await ask(atom, "POST", "/api/v1/approvals", { socket: sock, body: { kind: "key", name: "a".repeat(65) } })).status).toBe(400);

      // Start `login` approval over socket with default least permissions.
      const created = await ask(atom, "POST", "/api/v1/approvals", {
        socket: sock,
        body: { kind: "login", name: "avioos-cli-default" },
      });
      expect(created.status).toBe(201);
      expect(created.body.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
      const { id, secret, code } = created.body as { id: string; secret: string; code: string };

      // Inspect from browser session: source is `socket`, permissions are `["atom.get", "atom.list"]`.
      const info = await ask(atom, "GET", `/api/v1/approvals/${id}`, { cookie });
      expect(info.status).toBe(200);
      expect(info.body).toMatchObject({
        kind: "login",
        name: "avioos-cli-default",
        permissions: ["atom.get", "atom.list"],
        atoms: null,
        source: "socket",
        state: "pending",
      });

      // Poll with wrong secret -> 404.
      expect((await ask(atom, "POST", `/api/v1/approvals/${id}/poll`, { socket: sock, body: { secret: "wrong-secret" } })).status).toBe(404);

      // First poll -> 202 pending; immediate second poll -> 429 approval.slow_down with Retry-After: 5.
      const p1 = await ask(atom, "POST", `/api/v1/approvals/${id}/poll`, { socket: sock, body: { secret } });
      expect(p1.status).toBe(202);
      expect(p1.body).toEqual({ status: "pending", interval: 5 });

      const p2 = await ask(atom, "POST", `/api/v1/approvals/${id}/poll`, { socket: sock, body: { secret } });
      expect(p2.status).toBe(429);
      expect(p2.body).toEqual({ error: "approval.slow_down", wait: 5 });
      expect(p2.headers.get("retry-after")).toBe("5");

      // Approve with lowercase dashless code + A27 password proof!
      const noProof = await ask(atom, "POST", `/api/v1/approvals/${id}/allow`, {
        cookie,
        guard,
        body: { verify: code.replace("-", "").toLowerCase() },
      });
      expect(noProof.status).toBe(401);
      expect(noProof.body.error).toBe("sign_in.again");

      const allowed = await ask(atom, "POST", `/api/v1/approvals/${id}/allow`, {
        cookie,
        guard,
        body: { verify: code.replace("-", "").toLowerCase(), current: "owner-password-123" },
      });
      expect(allowed.status).toBe(200);
      expect(allowed.body).toEqual({ allowed: true });

      // Poll collects the approved key ONCE, then disappears (404).
      const p3 = await ask(atom, "POST", `/api/v1/approvals/${id}/poll`, { socket: sock, body: { secret } });
      expect(p3.status).toBe(200);
      expect(p3.body.status).toBe("approved");
      expect(p3.body.token).toStartWith("atom_");
      expect(p3.body.permissions).toEqual(["atom.get", "atom.list"]);

      const p4 = await ask(atom, "POST", `/api/v1/approvals/${id}/poll`, { socket: sock, body: { secret } });
      expect(p4.status).toBe(404);

      // The returned key works for reads and is refused on approval endpoints (A34).
      expect((await ask(atom, "GET", "/api/v1/roots", { token: p3.body.token })).status).toBe(200);
      expect((await ask(atom, "POST", "/api/v1/approvals", { socket: sock, token: p3.body.token, body: { kind: "key_list" } })).status).toBe(401);
    } finally {
      await env.stop();
    }
  });

  test("OW13: wrong code returns 400 approval.wrong_code and 5th ends the request (410 approval.ended); deny returns 403 approval.denied", async () => {
    const env = await boot();
    try {
      const { atom, sock, cookie, guard } = env;

      const c1 = await ask(atom, "POST", "/api/v1/approvals", { socket: sock, body: { kind: "key_list" } });
      for (let i = 0; i < 4; i++) {
        const w = await ask(atom, "POST", `/api/v1/approvals/${c1.body.id}/allow`, {
          cookie,
          guard,
          body: { verify: "AAAA-AAAA", current: "owner-password-123" },
        });
        expect(w.status).toBe(400);
        expect(w.body.error).toBe("approval.wrong_code");
      }
      const fifth = await ask(atom, "POST", `/api/v1/approvals/${c1.body.id}/allow`, {
        cookie,
        guard,
        body: { verify: "AAAA-AAAA", current: "owner-password-123" },
      });
      expect(fifth.status).toBe(410);
      expect(fifth.body.error).toBe("approval.ended");
      const pollEnded = await ask(atom, "POST", `/api/v1/approvals/${c1.body.id}/poll`, { socket: sock, body: { secret: c1.body.secret } });
      expect(pollEnded.status).toBe(410);
      expect(pollEnded.body.error).toBe("approval.ended");

      // Deny flow.
      const c2 = await ask(atom, "POST", "/api/v1/approvals", { socket: sock, body: { kind: "key_list" } });
      const denied = await ask(atom, "POST", `/api/v1/approvals/${c2.body.id}/deny`, { cookie, guard, body: {} });
      expect(denied.status).toBe(200);
      const pollDenied = await ask(atom, "POST", `/api/v1/approvals/${c2.body.id}/poll`, { socket: sock, body: { secret: c2.body.secret } });
      expect(pollDenied.status).toBe(403);
      expect(pollDenied.body.error).toBe("approval.denied");
    } finally {
      await env.stop();
    }
  });

  test("OW14: off-socket requests are refused forbidden permissions with 403 permission.denied naming the permission; socket requests allow them; source is loopback_tcp off-socket on loopback", async () => {
    const env = await boot();
    try {
      const { atom, sock, cookie } = env;
      const forbidden = [
        "flow.run",
        "vault.read",
        "vault.write",
        "changes.read",
        "app.grant",
        "atom.share",
        "system.get",
        "system.edit",
      ];
      for (const perm of forbidden) {
        const res = await ask(atom, "POST", "/api/v1/approvals", {
          body: { kind: "key", name: "remote-agent", permissions: ["atom.get", perm] },
        });
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ error: "permission.denied", permission: perm });
      }

      // Off-socket safe permissions succeed and report `source: "loopback_tcp"` on loopback TCP.
      const okTcp = await ask(atom, "POST", "/api/v1/approvals", {
        body: { kind: "key", name: "local-tcp", permissions: ["atom.get", "atom.list"] },
      });
      expect(okTcp.status).toBe(201);
      const infoTcp = await ask(atom, "GET", `/api/v1/approvals/${okTcp.body.id}`, { cookie });
      expect(infoTcp.body.source).toBe("loopback_tcp");
      expect(infoTcp.body.platform).toBe(process.platform);
      expect(infoTcp.body.local).toBe(true);

      // Off-socket throttling (A15) and 10-per-address cap both answer `429 sign_in.too_many`.
      // Raise A15 `free` briefly to verify the 10-per-address cap too (`okTcp` is #1; add 9 more, 11th -> 429).
      await atom.kernel.transaction(async tx => {
        const s = (await tx.byUrn("settings/sign-in"))!;
        await tx.update(s.id, { doc: { ...s.doc, tries: { free: 20, first_wait_seconds: 1, longest_wait_seconds: 10 } } });
      });
      for (let i = 0; i < 9; i++) {
        const r = await ask(atom, "POST", "/api/v1/approvals", {
          body: { kind: "key", name: `cap-${i}`, permissions: ["atom.get"] },
        });
        expect(r.status).toBe(201);
      }
      const eleventh = await ask(atom, "POST", "/api/v1/approvals", {
        body: { kind: "key", name: "cap-overflow", permissions: ["atom.get"] },
      });
      expect(eleventh.status).toBe(429);
      expect(eleventh.body.error).toBe("sign_in.too_many");

      // On-socket request MAY ask for forbidden-off-socket permissions like `flow.run` and `vault.read`.
      const okSock = await ask(atom, "POST", "/api/v1/approvals", {
        socket: sock,
        body: { kind: "key", name: "local-agent", permissions: ["atom.get", "flow.run", "vault.read"] },
      });
      expect(okSock.status).toBe(201);
    } finally {
      await env.stop();
    }
  });

  test("OW13: key_list and key_revoke approvals work end-to-end", async () => {
    const env = await boot();
    try {
      const { atom, sock, cookie, guard } = env;

      // Create a key via approval first.
      const c = await ask(atom, "POST", "/api/v1/approvals", {
        socket: sock,
        body: { kind: "key", name: "helper-agent", permissions: ["atom.get", "atom.list"], days: 14 },
      });
      await ask(atom, "POST", `/api/v1/approvals/${c.body.id}/allow`, {
        cookie,
        guard,
        body: { verify: c.body.code, current: "owner-password-123" },
      });
      // Security regression: duplicate /allow or /deny MUST NOT clobber `approved` state before the CLI polls!
      const dupAllow = await ask(atom, "POST", `/api/v1/approvals/${c.body.id}/allow`, {
        cookie,
        guard,
        body: { verify: c.body.code, current: "owner-password-123" },
      });
      expect(dupAllow.status).toBe(410);
      expect(dupAllow.body.error).toBe("approval.ended");
      const created = await ask(atom, "POST", `/api/v1/approvals/${c.body.id}/poll`, { socket: sock, body: { secret: c.body.secret } });
      expect(created.status).toBe(200);
      const keyId = created.body.id as string;

      // List keys via approval.
      const l = await ask(atom, "POST", "/api/v1/approvals", { socket: sock, body: { kind: "key_list" } });
      await ask(atom, "POST", `/api/v1/approvals/${l.body.id}/allow`, {
        cookie,
        guard,
        body: { verify: l.body.code, current: "owner-password-123" },
      });
      const listed = await ask(atom, "POST", `/api/v1/approvals/${l.body.id}/poll`, { socket: sock, body: { secret: l.body.secret } });
      expect(listed.status).toBe(200);
      expect(listed.body.tokens.some((t: { id: string; name: string }) => t.id === keyId && t.name === "helper-agent")).toBe(true);

      // Revoke that key via approval.
      const r = await ask(atom, "POST", "/api/v1/approvals", { socket: sock, body: { kind: "key_revoke", token_id: keyId } });
      const rInfo = await ask(atom, "GET", `/api/v1/approvals/${r.body.id}`, { cookie });
      expect(rInfo.body.name).toBe("helper-agent");
      await ask(atom, "POST", `/api/v1/approvals/${r.body.id}/allow`, {
        cookie,
        guard,
        body: { verify: r.body.code, current: "owner-password-123" },
      });
      const revoked = await ask(atom, "POST", `/api/v1/approvals/${r.body.id}/poll`, { socket: sock, body: { secret: r.body.secret } });
      expect(revoked.status).toBe(200);
      expect(revoked.body.ended).toBe(1);
    } finally {
      await env.stop();
    }
  });

  test("AG4 AG16 OW14: kind 'agent' approval creates agent + key atomically, enforces socket-only poll, off-socket system.* cap, and AG2 permissions", async () => {
    const env = await boot();
    try {
      const { atom, sock, cookie, guard } = env;

      // Off-socket `kind: "agent"` refuses `system.get` / `system.list` (OW14 / AG16).
      for (const perm of ["system.get", "system.list"]) {
        const offSock = await ask(atom, "POST", "/api/v1/approvals", {
          body: { kind: "agent", name: "remote-sys", permissions: ["atom.get", perm] },
        });
        expect(offSock.status).toBe(403);
        expect(offSock.body).toEqual({ error: "permission.denied", permission: perm });
      }

      // Non-agent permission (e.g. `vault.read`) refused even on the socket (AG2).
      const nonAgentPerm = await ask(atom, "POST", "/api/v1/approvals", {
        socket: sock,
        body: { kind: "agent", name: "bad-perm", permissions: ["atom.get", "vault.read"] },
      });
      expect(nonAgentPerm.status).toBe(403);
      expect(nonAgentPerm.body).toEqual({ error: "permission.denied", permission: "vault.read" });

      // On-socket `kind: "agent"` MAY ask for `system.get` and creates agent + key on approval.
      const created = await ask(atom, "POST", "/api/v1/approvals", {
        socket: sock,
        body: { kind: "agent", name: "Code Helper", description: "Reads notes", permissions: ["atom.get", "atom.list", "system.get"], days: 30 },
      });
      expect(created.status).toBe(201);
      const { id, secret, code } = created.body as { id: string; secret: string; code: string };

      const inspected = await ask(atom, "GET", `/api/v1/approvals/${id}`, { cookie });
      expect(inspected.status).toBe(200);
      expect(inspected.body.kind).toBe("agent");
      expect(inspected.body.name).toBe("Code Helper");
      expect(inspected.body.description).toBe("Reads notes");

      const allowed = await ask(atom, "POST", `/api/v1/approvals/${id}/allow`, {
        cookie,
        guard,
        body: { verify: code, current: "owner-password-123" },
      });
      expect(allowed.status).toBe(200);

      // AG16: socket-created approval MUST NOT be collectible off-socket over TCP!
      const tcpPoll = await ask(atom, "POST", `/api/v1/approvals/${id}/poll`, { body: { secret } });
      expect(tcpPoll.status).toBe(404);

      // Socket poll succeeds once and delivers agent + key!
      const sockPoll = await ask(atom, "POST", `/api/v1/approvals/${id}/poll`, { socket: sock, body: { secret } });
      expect(sockPoll.status).toBe(200);
      expect(sockPoll.body.status).toBe("approved");
      expect(sockPoll.body.agent.name).toBe("Code Helper");
      expect(sockPoll.body.agent.permissions).toEqual(["atom.get", "atom.list", "system.get"]);
      expect(sockPoll.body.token).toStartWith("atom_");

      // Key works on the API as that agent (never as an administrator!).
      expect((await ask(atom, "GET", "/api/v1/me", { token: sockPoll.body.token })).status).toBe(200);
      expect((await ask(atom, "GET", "/api/v1/agents", { token: sockPoll.body.token })).status).toBe(401);

      // Duplicate agent name -> `409 agent.exists` on allow.
      const dup = await ask(atom, "POST", "/api/v1/approvals", {
        socket: sock,
        body: { kind: "agent", name: "Code Helper", permissions: ["atom.get"] },
      });
      expect(dup.status).toBe(201);
      const dupAllow = await ask(atom, "POST", `/api/v1/approvals/${dup.body.id}/allow`, {
        cookie,
        guard,
        body: { verify: dup.body.code, current: "owner-password-123" },
      });
      expect(dupAllow.status).toBe(409);
      expect(dupAllow.body.error).toBe("agent.exists");
    } finally {
      await env.stop();
    }
  });
});
