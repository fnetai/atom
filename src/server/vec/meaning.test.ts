// SM3, SM9, SM10, SM11, SM12, A27, A45, A47, W2, W9, W11, W13:
// Comprehensive server tests for Settings › Search by meaning (`/api/v1/system/meaning*`).

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportStore, importStore } from "../../cli/export";
import { Kernel } from "../../kernel/kernel";
import { CALIBRATION_DOORS, CALIBRATION_PAIRS } from "../../kernel/vec/calibration";
import { PROBE_SENTENCE } from "../../kernel/vec/models";
import { SECRET_FOLDERS } from "../atoms";
import { fingerprintOf } from "../key";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";
import { digestOf, guardOf } from "../secrets";
import { start, type Started } from "../start";
import { hashOf, keepPassword } from "../store/passwords";
import { makeSession } from "../store/sessions";
import { makeToken } from "../store/tokens";
import { testSettings } from "../testing/settings";
import { createMeaningController, MEANING_KEY_PREFIX } from "./meaning";

const tmpDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeVec(dim: number, seed: number): number[] {
  const out = new Array<number>(dim).fill(0);
  out[seed % dim] = 1;
  if (seed >= dim) {
    out[(seed * 7) % dim] = 0.7;
    out[(seed * 3 + 1) % dim] = 0.7;
  }
  const norm = Math.hypot(...out) || 1;
  return out.map(v => v / norm);
}

interface FakeServer {
  url: string;
  models: Array<{ name: string; size?: number }>;
  status: number;
  tagsStatus: number;
  showStatus: number;
  remoteHost: string | null | undefined;
  remoteModel: string | null | undefined;
  redirectTo: string | null;
  separatedCalibration: boolean;
  embedDelayMs: number;
  embedCalls: number;
  embedInputs: string[][];
  showCalls: number;
  tagsCalls: number;
  lastAuth: string | null;
  lastErrorBody: string;
  close(): void;
}

function createFakeEmbedServer(dim = 8): FakeServer {
  const state: FakeServer = {
    url: "",
    models: [{ name: "qwen3-embedding:0.6b", size: 640_000_000 }],
    status: 200,
    tagsStatus: 200,
    showStatus: 200,
    remoteHost: undefined,
    remoteModel: undefined,
    redirectTo: null,
    separatedCalibration: true,
    embedDelayMs: 0,
    embedCalls: 0,
    embedInputs: [],
    showCalls: 0,
    tagsCalls: 0,
    lastAuth: null,
    lastErrorBody: "secret-upstream-detail-should-never-leak",
    close: () => srv.stop(true),
  };

  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (state.redirectTo !== null) {
        return new Response(null, { status: 302, headers: { location: state.redirectTo } });
      }
      if (u.pathname === "/api/tags") {
        state.tagsCalls++;
        if (state.tagsStatus !== 200) {
          return Response.json({ error: state.lastErrorBody }, { status: state.tagsStatus });
        }
        return Response.json({ models: state.models });
      }
      if (u.pathname === "/api/show") {
        state.showCalls++;
        if (state.showStatus !== 200) {
          return Response.json({ error: state.lastErrorBody }, { status: state.showStatus });
        }
        const payload: Record<string, unknown> = { details: {} };
        if (state.remoteHost !== undefined) payload.remote_host = state.remoteHost;
        if (state.remoteModel !== undefined) payload.remote_model = state.remoteModel;
        return Response.json(payload);
      }
      if (u.pathname === "/api/embed" || u.pathname === "/v1/embeddings") {
        state.embedCalls++;
        state.lastAuth = req.headers.get("authorization");
        if (state.embedDelayMs > 0) {
          await Bun.sleep(state.embedDelayMs);
        }
        if (state.status !== 200) {
          return Response.json({ error: state.lastErrorBody }, { status: state.status });
        }
        const body = (await req.json()) as { input: string | string[] };
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        state.embedInputs.push(inputs);
        const vecs = inputs.map((_text, idx) => {
          if (inputs.length === 1) return makeVec(dim, 0);
          if (!state.separatedCalibration) return makeVec(dim, 0);
          // 24-pair calibration: align i === j along distinct orthogonal axes (cycle safely over dim).
          const slot = idx % dim;
          const v = new Array<number>(dim).fill(0);
          v[slot] = 1;
          return v;
        });
        if (u.pathname === "/api/embed") {
          return Response.json({ embeddings: vecs });
        }
        return Response.json({
          data: vecs.map((embedding, index) => ({ index, embedding })),
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  state.url = `http://127.0.0.1:${srv.port}`;
  cleanups.push(() => state.close());
  return state;
}

const ADMIN_PW = "correct-horse-battery-staple";

interface Rig {
  app: Started;
  dir: string;
  dbPath: string;
  keyHex: string;
  adminId: string;
  adminCookie: string;
  adminGuard: string;
  userId: string;
  userCookie: string;
  userGuard: string;
  agentToken: string;
  logs: string[];
  req(
    method: string,
    path: string,
    opts?: {
      cookie?: string;
      guard?: string;
      token?: string;
      origin?: string | null;
      contentType?: string | null;
      body?: unknown;
      signal?: AbortSignal;
      passive?: boolean;
    },
  ): Promise<{ status: number; headers: Headers; body: any }>;
}

async function setupRig(opts?: {
  fake?: FakeServer;
  extraSettings?: Partial<ReturnType<typeof testSettings>>;
}): Promise<Rig> {
  const dir = makeTempDir("av-meaning-");
  const dbPath = join(dir, "atom.db");
  const logs: string[] = [];
  const log = {
    info: (line: string) => logs.push(line),
    error: (line: string) => logs.push(line),
  };
  const settings = {
    ...testSettings({ AVIOOS_STORE: dbPath, AVIOOS_PORT: "0" }),
    ...(opts?.extraSettings ?? {}),
  };
  const app = await start(settings, log, {
    ...(opts?.fake ? { meaning: { localOllamaUrl: opts.fake.url } } : {}),
    vec: {
      outageAskCooldownMs: 0,
      filler: { quietMs: 3_600_000, noteRestMs: 3_600_000, backfillRestMs: 3_600_000, statsCacheMs: 0 },
    },
  });
  cleanups.push(() => app.stop());

  const adminId = (await app.kernel.byUrn("user/root"))!.id;
  const users = (await app.kernel.byUrn("users"))!;
  const roles = (await app.kernel.byUrn("roles"))!;
  const rbac = (await app.kernel.byUrn("rbac"))!;
  const userdirs = (await app.kernel.byUrn("userdirs"))!;
  const user = await app.kernel.create({ parent_id: users.id, doc: { name: "alice", type: "atom.user" } }, adminId);
  const viewerRole = await app.kernel.create({ parent_id: roles.id, doc: { name: "viewer-meaning", type: "atom.role" } }, adminId);
  for (const p of ["atom.get", "atom.list"]) {
    await app.kernel.create(
      { parent_id: viewerRole.id, doc: { name: (await app.kernel.byUrn(`permission/${p}`))!.id, type: "atom.role.permission" } },
      adminId,
    );
  }
  const aliceDir = await app.kernel.create({ parent_id: userdirs.id, doc: { name: "alice", type: "atom.user.directory" } }, adminId);
  const aliceRbac = await app.kernel.create({ parent_id: rbac.id, doc: { name: aliceDir.id, type: "atom.rbac" } }, adminId);
  await app.kernel.create({ parent_id: aliceRbac.id, doc: { name: user.id, type: "atom.rbac.user", role_id: viewerRole.id } }, adminId);

  const adminPwHash = await hashOf(app.key, ADMIN_PW);
  const adminSession = await app.kernel.transaction(async tx => {
    await keepPassword(tx, adminId, adminPwHash);
    return await makeSession(tx, adminId, "password");
  }, adminId);
  const userSession = await app.kernel.transaction(tx => makeSession(tx, user.id, "password"), adminId);
  const agentToken = await app.kernel.transaction(
    tx => makeToken(tx, adminId, { label: "admin-tok", permissions: ["atom.get", "atom.list", "system.get", "system.edit"], atoms: null, days: 7 }),
    adminId,
  );

  const cookieName = app.gate.cookie;
  const req: Rig["req"] = async (method, path, o = {}) => {
    const headers: Record<string, string> = { host: `localhost:${app.port}` };
    if (o.origin !== null) headers.origin = o.origin ?? app.origin;
    if (o.cookie) headers.cookie = `${cookieName}=${o.cookie}`;
    if (o.guard) headers["x-atom-guard"] = o.guard;
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.passive) headers["x-atom-passive"] = "1";
    const hasBody = o.body !== undefined;
    if (hasBody && o.contentType !== null) headers["content-type"] = o.contentType ?? "application/json";
    const res = await fetch(`http://127.0.0.1:${app.port}${path}`, {
      method,
      headers,
      ...(hasBody ? { body: typeof o.body === "string" ? o.body : JSON.stringify(o.body) } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Leave raw text when non-JSON
    }
    return { status: res.status, headers: res.headers, body: parsed };
  };

  return {
    app,
    dir,
    dbPath,
    keyHex: app.key.toString("hex"),
    adminId,
    adminCookie: adminSession.token,
    adminGuard: guardOf(app.key, digestOf(adminSession.token)),
    userId: user.id,
    userCookie: userSession.token,
    userGuard: guardOf(app.key, digestOf(userSession.token)),
    agentToken: agentToken.token,
    logs,
    req,
  };
}

describe("Settings › Search by meaning server routes (SM3, SM9–SM12, A27, A45, A47, W11, W13)", () => {
  test("auth, Origin: null pre-auth refusal, non-admin privacy, and no second doors", async () => {
    const fake = createFakeEmbedServer();
    const rig = await setupRig({ fake });

    // Pre-auth Origin: null refused with 403 request.forged and no ACAO on all meaning paths.
    for (const [m, p] of [
      ["GET", "/api/v1/system/meaning"],
      ["POST", "/api/v1/system/meaning"],
      ["POST", "/api/v1/system/meaning/probe"],
      ["POST", "/api/v1/system/meaning/notice"],
    ] as const) {
      const res = await rig.req(m, p, { origin: "null" });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("request.forged");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }

    // Guest and bearer token (even admin token) refused.
    expect((await rig.req("GET", "/api/v1/system/meaning")).status).toBe(401);
    expect((await rig.req("GET", "/api/v1/system/meaning", { token: rig.agentToken })).status).toBe(401);
    expect((await rig.req("POST", "/api/v1/system/meaning", { token: rig.agentToken, body: { action: "disable" } })).status).toBe(401);

    // Missing W11 guard refused on POST.
    expect((await rig.req("POST", "/api/v1/system/meaning/probe", { cookie: rig.adminCookie, body: {} })).status).toBe(403);

    // Non-admin cannot probe or mutate, and GET returns strictly { enabled, disclosure, notice_pending }.
    expect(
      (await rig.req("POST", "/api/v1/system/meaning/probe", { cookie: rig.userCookie, guard: rig.userGuard, body: {} })).status,
    ).toBe(403);
    expect(
      (await rig.req("POST", "/api/v1/system/meaning", { cookie: rig.userCookie, guard: rig.userGuard, body: { action: "disable" } })).status,
    ).toBe(403);
    const nonAdminGet = await rig.req("GET", "/api/v1/system/meaning", { cookie: rig.userCookie });
    expect(nonAdminGet.status).toBe(200);
    expect(nonAdminGet.body).toEqual({ enabled: false, disclosure: "off", notice_pending: false });

    // No second door: nothing named `meaning` exists under `settings/` atom tree.
    const settingsFolder = await rig.app.kernel.byUrn("settings");
    if (settingsFolder) {
      const children = await rig.app.kernel.children(settingsFolder.id, { limit: 100 });
      expect(children.atoms.some(a => a.name === "meaning")).toBe(false);
    }
    expect(await rig.app.kernel.byUrn("settings/meaning")).toBeNull();
  });

  test("local Ollama probe (not_found / no_model / ready), one-press enable (no A27), remote fails closed, and disable", async () => {
    const fake = createFakeEmbedServer();
    const rig = await setupRig({ fake });

    // not_found
    fake.tagsStatus = 500;
    const pNotFound = await rig.req("POST", "/api/v1/system/meaning/probe", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: {},
    });
    expect(pNotFound.status).toBe(200);
    expect(pNotFound.body).toEqual({ status: "not_found" });

    // no_model
    fake.tagsStatus = 200;
    fake.models = [];
    const pNoModel = await rig.req("POST", "/api/v1/system/meaning/probe", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: {},
    });
    expect(pNoModel.status).toBe(200);
    expect(pNoModel.body).toEqual({ status: "no_model", recommended: "qwen3-embedding:0.6b", approx_mb: 640 });

    // ready
    fake.models = [{ name: "qwen3-embedding:0.6b", size: 640_000_000 }];
    const pReady = await rig.req("POST", "/api/v1/system/meaning/probe", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: {},
    });
    expect(pReady.status).toBe(200);
    expect(pReady.body.status).toBe("ready");
    expect(pReady.body.models[0]).toEqual({
      name: "qwen3-embedding:0.6b",
      size_bytes: 640_000_000,
      remote: false,
      known_embedding: true,
    });

    // Rejects extra caller-supplied URL/key on no-A27 local Ollama path.
    expect(
      (
        await rig.req("POST", "/api/v1/system/meaning", {
          cookie: rig.adminCookie,
          guard: rig.adminGuard,
          body: { action: "enable_local_ollama", model: "qwen3-embedding:0.6b", url: "https://evil.example" },
        })
      ).status,
    ).toBe(400);

    // Rejects un-installed model name.
    expect(
      (
        await rig.req("POST", "/api/v1/system/meaning", {
          cookie: rig.adminCookie,
          guard: rig.adminGuard,
          body: { action: "enable_local_ollama", model: "not-installed:1b" },
        })
      ).status,
    ).toBe(400);

    // Fails closed with 409 meaning.needs_consent when /api/show reports remote_host or remote_model.
    fake.remoteHost = "https://remote.ollama.example";
    const remoteRefused = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_local_ollama", model: "qwen3-embedding:0.6b" },
    });
    expect(remoteRefused.status).toBe(409);
    expect(remoteRefused.body.error).toBe("meaning.needs_consent");
    fake.remoteHost = undefined;

    // Real Ollama Cloud models report remote_host/remote_model in /api/tags only (not /api/show).
    const origModels = fake.models;
    fake.models = [
      ...origModels,
      { name: "cloud-embed:cloud", size: 320, remote_host: "https://ollama.com", remote_model: "cloud-embed" } as any,
    ];
    const cloudProbe = await rig.req("POST", "/api/v1/system/meaning/probe", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: {},
    });
    expect(cloudProbe.status).toBe(200);
    const cloudEntry = (cloudProbe.body.models as Array<{ name: string; remote: boolean }>).find(m => m.name === "cloud-embed:cloud");
    expect(cloudEntry?.remote).toBe(true);
    const cloudRefused = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_local_ollama", model: "cloud-embed:cloud" },
    });
    expect(cloudRefused.status).toBe(409);
    expect(cloudRefused.body.error).toBe("meaning.needs_consent");
    fake.models = origModels;

    // Enables local Ollama cleanly (no A27 proof, known qwen3 model => 0 calibration pair/door calls, probe_vec only).
    const inputsBefore = fake.embedInputs.length;
    const en = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_local_ollama", model: "qwen3-embedding:0.6b" },
    });
    expect(en.status).toBe(200);
    expect(en.body.enabled).toBe(true);
    expect(en.body.disclosure).toBe("local_ollama");
    expect(en.body.calibrated).toBe(true);
    // Inspect request payloads rather than raw total count because enabling also wakes the filler.
    const newEmbedBatches = fake.embedInputs.slice(inputsBefore);
    expect(newEmbedBatches.some(b => b.length === 1 && b[0] === PROBE_SENTENCE)).toBe(true);
    const calFirstQ = CALIBRATION_PAIRS[0]![0];
    const calFirstP = CALIBRATION_PAIRS[0]![1];
    const calFirstD = CALIBRATION_DOORS[0]!;
    expect(
      newEmbedBatches.some(b => b.some(t => t.includes(calFirstQ) || t.includes(calFirstP) || t.includes(calFirstD))),
    ).toBe(false);

    const meta = await rig.app.kernel.vecMeta();
    expect(meta.model?.model_id).toBe("qwen3-embedding:0.6b");
    expect(meta.model?.sure_high).toBe(0.6);
    expect(meta.model?.sure_mid).toBe(0.55);
    const cfg = await rig.app.kernel.vecMeaningConfig();
    expect(cfg.endpoint).not.toBeNull();
    expect(cfg.audit.length).toBe(1);
    expect(cfg.audit[0]?.action).toBe("enable_local_ollama");

    // Disable without A27 proof clears vec_model, vec_endpoint, advances gen, records audit.
    const prevGen = meta.gen;
    const dis = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "disable" },
    });
    expect(dis.status).toBe(200);
    expect(dis.body.enabled).toBe(false);
    expect(dis.body.disclosure).toBe("off");
    const afterMeta = await rig.app.kernel.vecMeta();
    expect(afterMeta.model).toBeNull();
    expect(afterMeta.gen).toBeGreaterThan(prevGen);
    const afterCfg = await rig.app.kernel.vecMeaningConfig();
    expect(afterCfg.endpoint).toBeNull();
    expect(afterCfg.audit.at(-1)?.action).toBe("disable");
  });

  test("typed service: A27 proof, SSRF refusals, Vault origin-bound key, orphan sweep, non-admin hiding, and one-time notice", async () => {
    const fake = createFakeEmbedServer(24);
    const rig = await setupRig({ fake });

    // Rejects missing / wrong A27 proof.
    const noProof = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_typed", protocol: "openai", url: fake.url, model: "custom-embed" },
    });
    expect(noProof.status).toBe(401);
    expect(noProof.body.error).toBe("sign_in.again");

    // Rejects private plain HTTP, metadata, and userinfo URLs.
    for (const badUrl of [
      "http://10.0.0.1:8080",
      "http://192.168.1.5:8080",
      "http://100.64.0.1:8080",
      "http://169.254.169.254/latest",
      "http://user:pass@127.0.0.1:11434",
      "ftp://127.0.0.1:11434",
    ]) {
      const r = await rig.req("POST", "/api/v1/system/meaning", {
        cookie: rig.adminCookie,
        guard: rig.adminGuard,
        body: { action: "enable_typed", protocol: "openai", url: badUrl, model: "custom-embed", current: ADMIN_PW },
      });
      expect([badUrl, r.status]).toEqual([badUrl, 400]);
    }

    // Rejects 3xx redirect without leaking API key or enabling model.
    fake.redirectTo = "http://127.0.0.1:1/never";
    const redir = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_typed", protocol: "openai", url: fake.url, model: "custom-embed", api_key: "sk-secret-key-123", current: ADMIN_PW },
    });
    expect(redir.status).toBe(502);
    expect(redir.body.error).toBe("meaning.unavailable");
    expect(JSON.stringify(redir.body)).not.toContain("sk-secret-key-123");
    expect((await rig.app.kernel.vecMeta()).model).toBeNull();
    fake.redirectTo = null;

    // Seed a simulated orphan Vault key from a prior crashed write -> must be swept on commit.
    const vault = (await rig.app.kernel.byUrn("vault"))!;
    await rig.app.kernel.create(
      { parent_id: vault.id, doc: { name: `${MEANING_KEY_PREFIX}orphan00`, type: "vault.secret", description: "orphan", kind: "text", next: 2 } },
      rig.adminId,
    );

    // Enable typed remote-acting loopback Ollama with remote_host set (counts as outside!).
    fake.remoteHost = "https://remote.ollama.example";
    fake.models = [{ name: "unknown-embed" }];
    const secretKey = "sk-meaning-very-secret-token";
    const okTyped = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: {
        action: "enable_typed",
        protocol: "ollama",
        url: fake.url,
        model: "unknown-embed",
        api_key: secretKey,
        current: ADMIN_PW,
      },
    });
    expect(okTyped.status).toBe(200);
    expect(okTyped.body.disclosure).toBe("outside");
    expect(fake.lastAuth).toBe(`Bearer ${secretKey}`);
    // Key never leaked in response, store['vec_model'], store['vec_endpoint'], store['vec_audit'], or logs.
    expect(JSON.stringify(okTyped.body)).not.toContain(secretKey);
    const meta = await rig.app.kernel.vecMeta();
    expect(JSON.stringify(meta)).not.toContain(secretKey);
    const cfg = await rig.app.kernel.vecMeaningConfig();
    expect(cfg.endpoint).not.toContain(secretKey);
    expect(JSON.stringify(cfg.audit)).not.toContain(secretKey);
    expect(rig.logs.join("\n")).not.toContain(secretKey);
    // Orphan vault secret was swept; exactly one meaning key remains.
    const vKids = await rig.app.kernel.children(vault.id, { limit: 100 });
    const meaningKeys = vKids.atoms.filter(a => a.name.startsWith(MEANING_KEY_PREFIX));
    expect(meaningKeys.length).toBe(1);
    expect(meaningKeys[0]!.name).not.toBe(`${MEANING_KEY_PREFIX}orphan00`);

    // Non-admin sees outside disclosure + notice_pending: true, NEVER URL/model/key/numbers!
    const userView = await rig.req("GET", "/api/v1/system/meaning", { cookie: rig.userCookie });
    expect(userView.status).toBe(200);
    expect(userView.body).toEqual({ enabled: true, disclosure: "outside", notice_pending: true });
    expect(JSON.stringify(userView.body)).not.toContain(fake.url);
    expect(JSON.stringify(userView.body)).not.toContain("unknown-embed");

    // Non-admin search & ask never leak outside endpoint URL or model.
    const askRes = await rig.req("POST", "/api/v1/ask", {
      cookie: rig.userCookie,
      guard: rig.userGuard,
      body: { question: "hello" },
    });
    expect(JSON.stringify(askRes.body)).not.toContain(fake.url);
    expect(JSON.stringify(askRes.body)).not.toContain("unknown-embed");

    // Dismissing notice persists in sign-in/<user>/prefs and preserves other prefs.
    await rig.req("PUT", "/api/v1/me/prefs", { cookie: rig.userCookie, guard: rig.userGuard, body: { show_properties: false } });
    const disNotice = await rig.req("POST", "/api/v1/system/meaning/notice", {
      cookie: rig.userCookie,
      guard: rig.userGuard,
      body: {},
    });
    expect(disNotice.status).toBe(200);
    expect((await rig.req("GET", "/api/v1/system/meaning", { cookie: rig.userCookie })).body.notice_pending).toBe(false);
    expect((await rig.req("GET", "/api/v1/me/prefs", { cookie: rig.userCookie })).body.show_properties).toBe(false);

    // Changing origin with keep_api_key: true NEVER sends old origin's key to the new origin!
    const fake2 = createFakeEmbedServer(24);
    fake2.remoteHost = "https://remote.ollama.example";
    const switchOrigin = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: {
        action: "enable_typed",
        protocol: "ollama",
        url: fake2.url,
        model: "unknown-embed",
        keep_api_key: true,
        current: ADMIN_PW,
      },
    });
    expect(switchOrigin.status).toBe(200);
    expect(fake2.lastAuth).toBeNull();
    // Old Vault key was removed after origin switch.
    const vKidsAfter = await rig.app.kernel.children(vault.id, { limit: 100 });
    expect(vKidsAfter.atoms.filter(a => a.name.startsWith(MEANING_KEY_PREFIX)).length).toBe(0);

    // Disabling then re-enabling outside bumps monotonic epoch so user is told once again!
    await rig.req("POST", "/api/v1/system/meaning", { cookie: rig.adminCookie, guard: rig.adminGuard, body: { action: "disable" } });
    await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_typed", protocol: "ollama", url: fake2.url, model: "unknown-embed", current: ADMIN_PW },
    });
    expect((await rig.req("GET", "/api/v1/system/meaning", { cookie: rig.userCookie })).body.notice_pending).toBe(true);
  });

  test("unseparated unknown model saves calibrated: false (never a fake sure), busy lock & cancel abort cleanly", async () => {
    const fake = createFakeEmbedServer(8);
    fake.separatedCalibration = false;
    fake.models = [{ name: "flat-embed" }];
    const rig = await setupRig({ fake });

    const en = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_local_ollama", model: "flat-embed" },
    });
    expect(en.status).toBe(200);
    expect(en.body.calibrated).toBe(false);
    const meta = await rig.app.kernel.vecMeta();
    expect(meta.model?.calibrated).toBe(false);
    expect(meta.model?.sure_high).toBeNull();
    expect(meta.model?.sure_mid).toBeNull();

    // Concurrent enable hits 409 meaning.busy while the first one runs; aborting cancels cleanly.
    fake.embedDelayMs = 250;
    const ctrl = new AbortController();
    const firstPromise = rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "rebuild" },
      signal: ctrl.signal,
    });
    await Bun.sleep(40);
    const second = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_typed", protocol: "openai", url: fake.url, model: "flat-embed", current: ADMIN_PW },
    });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe("meaning.busy");
    ctrl.abort();
    await firstPromise.catch(() => {});
    // Lock released after abort; gen did NOT advance during aborted rebuild.
    await Bun.sleep(300);
    expect((await rig.app.kernel.vecMeta()).gen).toBe(meta.gen);
  });

  test("A47 start settings lock requests, ST8 export/import starts off, and AVIOOS_KEY_REPLACED clears config", async () => {
    const fake = createFakeEmbedServer(8);
    // 1. A47 lock
    const lockedRig = await setupRig({
      fake,
      extraSettings: {
        meaning: {
          protocol: "ollama",
          url: fake.url,
          model: "qwen3-embedding:0.6b",
          apiKey: null,
          allowRemoteHttps: false,
        },
        meaningRamBytes: 128 * 1024 * 1024,
      },
    });
    for (const [p, b] of [
      ["/api/v1/system/meaning/probe", {}],
      ["/api/v1/system/meaning", { action: "disable" }],
      ["/api/v1/system/meaning", { action: "enable_local_ollama", model: "qwen3-embedding:0.6b" }],
    ] as const) {
      const r = await lockedRig.req("POST", p, { cookie: lockedRig.adminCookie, guard: lockedRig.adminGuard, body: b });
      expect(r.status).toBe(409);
      expect(r.body.error).toBe("meaning.locked");
    }
    const lockedStatus = await lockedRig.req("GET", "/api/v1/system/meaning", { cookie: lockedRig.adminCookie });
    expect(lockedStatus.body.locked_by_start_setting).toBe(true);
    expect(lockedStatus.body.status.memoryCapBytes).toBe(128 * 1024 * 1024);

    // 2. ST8 export/import omits vec_model / vec_endpoint (imported store starts off).
    const rig = await setupRig({ fake });
    await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_local_ollama", model: "qwen3-embedding:0.6b" },
    });
    const dumpPath = join(makeTempDir("av-exp-"), "snap.ndjson");
    const importedPath = join(makeTempDir("av-imp-"), "imported.db");
    const expEnv = { HOME: makeTempDir("av-exp-home-") };
    const profileEnv = { env: expEnv, platform: process.platform, channel: "dev" as const };
    await exportStore({ store: rig.dbPath, out: dumpPath, env: expEnv, profileEnv });
    await importStore({ store: importedPath, inPath: dumpPath, env: expEnv, profileEnv });
    const impKernel = await Kernel.open(importedPath, { unindexed: SECRET_FOLDERS });
    try {
      expect((await impKernel.vecMeta()).model).toBeNull();
      expect((await impKernel.vecMeaningConfig()).endpoint).toBeNull();
    } finally {
      await impKernel.close();
    }

    // 3. Copied store with AVIOOS_KEY_REPLACED clears vec_model and vec_endpoint on startup.
    const oldFp16 = fingerprintOf(Buffer.from(rig.keyHex, "hex")).slice(0, 16);
    await rig.app.stop();
    const newKeyHex = "ab".repeat(32);
    const restarted = await start(
      {
        ...testSettings({ AVIOOS_STORE: rig.dbPath, AVIOOS_PORT: "0" }),
        key: newKeyHex,
        keyReplaced: oldFp16,
      },
      { info: () => {}, error: () => {} },
      { meaning: { localOllamaUrl: fake.url } },
    );
    cleanups.push(() => restarted.stop());
    expect((await restarted.kernel.vecMeta()).model).toBeNull();
    expect((await restarted.kernel.vecMeaningConfig()).endpoint).toBeNull();
    expect(restarted.meaning.resolveEndpoint()).toBeNull();
  });

  test("cures: disable wins over in-flight enable, expectedGen rejects late commit, abort skips Vault write, capabilities filter, notice != comparison, retry under start setting, and start-setting auto-rebuild + retry", async () => {
    const fake = createFakeEmbedServer(8);
    // 1. Capabilities filter: chat-only models yield no_model; embedding + legacy (no capabilities) kept.
    fake.models = [
      { name: "chat-only:latest", size: 100, capabilities: ["completion", "tools"] } as any,
    ];
    const rig = await setupRig({ fake });
    const chatOnlyProbe = await rig.req("POST", "/api/v1/system/meaning/probe", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: {},
    });
    expect(chatOnlyProbe.status).toBe(200);
    expect(chatOnlyProbe.body.status).toBe("no_model");

    const chatRefused = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_local_ollama", model: "chat-only:latest" },
    });
    expect(chatRefused.status).toBe(400);

    fake.models = [
      { name: "chat-only:latest", size: 100, capabilities: ["completion"] } as any,
      { name: "qwen3-embedding:0.6b", size: 640_000_000, capabilities: ["embedding"] } as any,
      { name: "legacy-no-caps:latest", size: 200 } as any,
    ];
    const mixedProbe = await rig.req("POST", "/api/v1/system/meaning/probe", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: {},
    });
    expect(mixedProbe.status).toBe(200);
    expect(mixedProbe.body.status).toBe("ready");
    const names = (mixedProbe.body.models as Array<{ name: string }>).map(m => m.name);
    expect(names).toEqual(["qwen3-embedding:0.6b", "legacy-no-caps:latest"]);

    // 2. Disable always wins while a slow enable is in flight; late expectedGen commit is rejected.
    fake.embedDelayMs = 400;
    const slowEnable = rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_local_ollama", model: "qwen3-embedding:0.6b" },
    });
    await Bun.sleep(60);
    const dis = await rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "disable" },
    });
    expect(dis.status).toBe(200);
    const enAfterDis = await slowEnable;
    expect(enAfterDis.status).not.toBe(200);
    expect((await rig.app.kernel.vecMeta()).model).toBeNull();
    expect((await rig.app.kernel.vecMeaningConfig()).endpoint).toBeNull();

    // Direct CAS guard check on SQLite vecSetModel.
    const currentGen = (await rig.app.kernel.vecMeta()).gen;
    await expect(
      rig.app.kernel.vecSetModel(
        { model_id: "stale", dim: 8, quant: "int8", prefix_id: "none", digest: null, probe_vec: [1, 0, 0, 0, 0, 0, 0, 0], sure_high: null, sure_mid: null, calibrated: false },
        { expectedGen: currentGen - 1 },
      ),
    ).rejects.toMatchObject({ name: "AtomError", code: "meaning.busy" });

    // 3. Cancel before commit skips Vault secret creation and config commit.
    const vaultBefore = (await rig.app.kernel.reading(async tx => {
      const v = await tx.byUrn("vault");
      return v ? (await tx.children(v.id)).atoms.filter(a => a.doc.name && String(a.doc.name).startsWith("meaning.embed_key.")).length : 0;
    }));
    const abortCtrl = new AbortController();
    const abortedEnable = rig.req("POST", "/api/v1/system/meaning", {
      cookie: rig.adminCookie,
      guard: rig.adminGuard,
      body: { action: "enable_typed", protocol: "ollama", url: fake.url, model: "qwen3-embedding:0.6b", api_key: "sk-aborted-secret", current: ADMIN_PW },
      signal: abortCtrl.signal,
    }).catch(() => null);
    await Bun.sleep(60);
    abortCtrl.abort();
    await abortedEnable;
    await Bun.sleep(450);
    const vaultAfter = (await rig.app.kernel.reading(async tx => {
      const v = await tx.byUrn("vault");
      return v ? (await tx.children(v.id)).atoms.filter(a => a.doc.name && String(a.doc.name).startsWith("meaning.embed_key.")).length : 0;
    }));
    expect(vaultAfter).toBe(vaultBefore);
    expect((await rig.app.kernel.vecMeta()).model).toBeNull();
    fake.embedDelayMs = 0;

    // 4. Notice epoch uses inequality (!==), so a smaller epoch after a larger start-setting hash still notifies.
    const { writeMeaningNoticeEpoch } = await import("../yours/prefs");
    const bigHashEpoch = 4_000_000_000_000_000;
    await rig.app.kernel.transaction(tx => writeMeaningNoticeEpoch(tx, rig.adminId, bigHashEpoch));
    const atIso = new Date().toISOString();
    const smallerEpoch = 1_700_000_000_000;
    const outsideModel = {
      model_id: "outside-m",
      dim: 8,
      quant: "int8" as const,
      prefix_id: "none",
      digest: null,
      probe_vec: [1, 0, 0, 0, 0, 0, 0, 0],
      sure_high: 0.7,
      sure_mid: 0.4,
      calibrated: true,
    };
    await rig.app.kernel.vecSetModel(outsideModel, {
      endpoint: JSON.stringify({
        kind: "typed",
        protocol: "openai",
        url: "https://notice-test.example/v1",
        model: "outside-m",
        leaves_machine: true,
        is_local_other: false,
        outside_notice_epoch: smallerEpoch,
        vault_secret_name: null,
        api_key_origin: null,
        key_fingerprint: fingerprintOf(Buffer.from(rig.keyHex, "hex")),
        updated_by: rig.adminId,
        updated_at: atIso,
      }),
    });
    rig.app.vec.notifyModelChanged(outsideModel);
    const noticeStatus = await rig.req("GET", "/api/v1/system/meaning", { cookie: rig.adminCookie });
    expect(noticeStatus.status).toBe(200);
    expect(noticeStatus.body.notice_pending).toBe(true);

    // 5. Under A47 start settings: `retry` is allowed (200) while mutations stay 409 meaning.locked,
    // and changing the start setting model auto-rebuilds on boot instead of trapping in model_changed.
    const fakeStart = createFakeEmbedServer(8);
    fakeStart.status = 503; // down at boot!
    const startRig = await setupRig({
      fake: fakeStart,
      extraSettings: {
        meaning: {
          protocol: "ollama",
          url: fakeStart.url,
          model: "qwen3-embedding:0.6b",
          apiKey: null,
          allowRemoteHttps: false,
        },
      },
    });
    const retryRes = await startRig.req("POST", "/api/v1/system/meaning", {
      cookie: startRig.adminCookie,
      guard: startRig.adminGuard,
      body: { action: "retry" },
    });
    expect(retryRes.status).toBe(200);

    // Bring fakeStart up and trigger retry -> auto-enables start-setting model.
    fakeStart.status = 200;
    await startRig.req("POST", "/api/v1/system/meaning", {
      cookie: startRig.adminCookie,
      guard: startRig.adminGuard,
      body: { action: "retry" },
    });
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && (await startRig.app.kernel.vecMeta()).model === null) {
      await Bun.sleep(40);
    }
    expect((await startRig.app.kernel.vecMeta()).model?.model_id).toBe("qwen3-embedding:0.6b");

    // Restart the same DB with a DIFFERENT start-setting model -> auto-rebuilds to the new model!
    await startRig.app.stop();
    const restartedStart = await start(
      {
        ...testSettings({ AVIOOS_STORE: startRig.dbPath, AVIOOS_PORT: "0" }),
        key: startRig.keyHex,
        meaning: {
          protocol: "ollama",
          url: fakeStart.url,
          model: "nomic-embed-text:latest",
          apiKey: null,
          allowRemoteHttps: false,
        },
      },
      { info: () => {}, error: () => {} },
      { meaning: { localOllamaUrl: fakeStart.url } },
    );
    cleanups.push(() => restartedStart.stop());
    const d2 = Date.now() + 3_000;
    while (Date.now() < d2 && (await restartedStart.kernel.vecMeta()).model?.model_id !== "nomic-embed-text:latest") {
      await Bun.sleep(40);
    }
    expect((await restartedStart.kernel.vecMeta()).model?.model_id).toBe("nomic-embed-text:latest");

    // 6. Post-commit Vault sweep failure must NOT turn a committed disable into a 500 error.
    const sweepRig = await setupRig({ fake });
    await sweepRig.req("POST", "/api/v1/system/meaning", {
      cookie: sweepRig.adminCookie,
      guard: sweepRig.adminGuard,
      body: {
        action: "enable_typed",
        protocol: "ollama",
        url: fake.url,
        model: "qwen3-embedding:0.6b",
        api_key: "sk-sweep-fail-test",
        current: ADMIN_PW,
      },
    });
    const origTx = sweepRig.app.kernel.transaction.bind(sweepRig.app.kernel);
    let sweepHit = false;
    (sweepRig.app.kernel as unknown as { transaction: typeof origTx }).transaction = async fn => {
      return await origTx(async tx => {
        const origRemove = tx.remove.bind(tx);
        tx.remove = async id => {
          sweepHit = true;
          throw new Error("simulated sweep failure");
          return origRemove(id);
        };
        return await fn(tx);
      });
    };
    const disSweepFail = await sweepRig.req("POST", "/api/v1/system/meaning", {
      cookie: sweepRig.adminCookie,
      guard: sweepRig.adminGuard,
      body: { action: "disable" },
    });
    (sweepRig.app.kernel as unknown as { transaction: typeof origTx }).transaction = origTx;
    expect(sweepHit).toBe(true);
    expect(disSweepFail.status).toBe(200);
    expect(disSweepFail.body.enabled).toBe(false);
    expect((await sweepRig.app.kernel.vecMeta()).model).toBeNull();
  });

  test("Start-setting cures: removal clears & sends nothing; loopback Ollama remote forwards as outside without restart loop; rebuild works while mutations stay locked", async () => {
    // Cure #1: Removing AVIOOS_MEANING_* clears the stored start_settings record, sends 0 requests, and offers Turn on again.
    const fakeRemoved = createFakeEmbedServer(8);
    const rigRemoved = await setupRig({
      fake: fakeRemoved,
      extraSettings: {
        meaning: {
          protocol: "ollama",
          url: fakeRemoved.url,
          model: "qwen3-embedding:0.6b",
          apiKey: null,
          allowRemoteHttps: false,
        },
      },
    });
    const d1 = Date.now() + 3_000;
    while (Date.now() < d1 && (await rigRemoved.app.kernel.vecMeta()).model === null) {
      await Bun.sleep(30);
    }
    expect((await rigRemoved.app.kernel.vecMeta()).model?.model_id).toBe("qwen3-embedding:0.6b");
    await rigRemoved.app.stop();

    fakeRemoved.embedCalls = 0;
    fakeRemoved.showCalls = 0;
    fakeRemoved.tagsCalls = 0;
    const reopenedNoStart = await start(
      { ...testSettings({ AVIOOS_STORE: rigRemoved.dbPath, AVIOOS_PORT: "0" }), key: rigRemoved.keyHex },
      { info: () => {}, error: () => {} },
      { meaning: { localOllamaUrl: fakeRemoved.url } },
    );
    cleanups.push(() => reopenedNoStart.stop());

    // Zero calls to the previously configured model server.
    await Bun.sleep(100);
    expect(fakeRemoved.embedCalls).toBe(0);
    expect(fakeRemoved.showCalls).toBe(0);
    expect(fakeRemoved.tagsCalls).toBe(0);
    expect((await reopenedNoStart.kernel.vecMeta()).model).toBeNull();
    expect((await reopenedNoStart.kernel.vecMeaningConfig()).endpoint).toBeNull();

    const makeReq = async (app: Started, cookie: string, method: string, path: string, body?: unknown, guard?: string) => {
      const headers: Record<string, string> = {
        host: `localhost:${app.port}`,
        origin: app.origin,
        cookie: `${app.gate.cookie}=${cookie}`,
      };
      if (guard) headers["x-atom-guard"] = guard;
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`http://127.0.0.1:${app.port}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const adminSess2 = await reopenedNoStart.kernel.transaction(tx => makeSession(tx, rigRemoved.adminId, "password"), rigRemoved.adminId);
    const userSess2 = await reopenedNoStart.kernel.transaction(tx => makeSession(tx, rigRemoved.userId, "password"), rigRemoved.adminId);
    const adminGuard2 = guardOf(reopenedNoStart.key, digestOf(adminSess2.token));
    const adminAfterRemove = await makeReq(reopenedNoStart, adminSess2.token, "GET", "/api/v1/system/meaning");
    expect(adminAfterRemove.status).toBe(200);
    expect(adminAfterRemove.body.enabled).toBe(false);
    expect(adminAfterRemove.body.disclosure).toBe("off");
    expect(adminAfterRemove.body.status.state).toBe("off");
    const userAfterRemove = await makeReq(reopenedNoStart, userSess2.token, "GET", "/api/v1/system/meaning");
    expect(userAfterRemove.status).toBe(200);
    expect(userAfterRemove.body.enabled).toBe(false);
    expect(userAfterRemove.body.disclosure).toBe("off");

    // Manual local Turn on now works cleanly.
    const manualOn = await makeReq(
      reopenedNoStart,
      adminSess2.token,
      "POST",
      "/api/v1/system/meaning",
      { action: "enable_local_ollama", model: "qwen3-embedding:0.6b" },
      adminGuard2,
    );
    expect(manualOn.status).toBe(200);
    expect(manualOn.body.enabled).toBe(true);
    await reopenedNoStart.stop();

    // Cure #2: Loopback Ollama start setting that reports remote_host discloses as outside with notice,
    // and restarting with the same setting does NOT bump vec_gen / re-embed.
    const fakeRemoteOllama = createFakeEmbedServer(8);
    fakeRemoteOllama.remoteHost = "https://ollama.com";
    const rigRemote = await setupRig({
      fake: fakeRemoteOllama,
      extraSettings: {
        meaning: {
          protocol: "ollama",
          url: fakeRemoteOllama.url,
          model: "qwen3-embedding:0.6b",
          apiKey: null,
          allowRemoteHttps: false,
        },
      },
    });
    const d2 = Date.now() + 3_000;
    while (Date.now() < d2 && (await rigRemote.app.kernel.vecMeta()).model === null) {
      await Bun.sleep(30);
    }
    const remoteStatus = await rigRemote.req("GET", "/api/v1/system/meaning", { cookie: rigRemote.adminCookie });
    expect(remoteStatus.status).toBe(200);
    expect(remoteStatus.body.disclosure).toBe("outside");
    expect(remoteStatus.body.leaves_machine).toBe(true);
    expect(remoteStatus.body.notice_pending).toBe(true);
    const storedRemote = JSON.parse((await rigRemote.app.kernel.vecMeaningConfig()).endpoint!);
    expect(storedRemote.outside_notice_epoch).toBeGreaterThan(0);
    expect(storedRemote.leaves_machine).toBe(true);
    const gen1 = (await rigRemote.app.kernel.vecMeta()).gen;

    // Cure #3: Under start settings, `rebuild` succeeds (200), bumps vec_gen, and keeps updated_by = "start_settings",
    // while disable / enable_local_ollama stay 409 meaning.locked.
    const lockedDisable = await rigRemote.req("POST", "/api/v1/system/meaning", {
      cookie: rigRemote.adminCookie,
      guard: rigRemote.adminGuard,
      body: { action: "disable" },
    });
    expect(lockedDisable.status).toBe(409);
    expect(lockedDisable.body.error).toBe("meaning.locked");
    const lockedEnable = await rigRemote.req("POST", "/api/v1/system/meaning", {
      cookie: rigRemote.adminCookie,
      guard: rigRemote.adminGuard,
      body: { action: "enable_local_ollama", model: "qwen3-embedding:0.6b" },
    });
    expect(lockedEnable.status).toBe(409);
    expect(lockedEnable.body.error).toBe("meaning.locked");

    const rebuilt = await rigRemote.req("POST", "/api/v1/system/meaning", {
      cookie: rigRemote.adminCookie,
      guard: rigRemote.adminGuard,
      body: { action: "rebuild" },
    });
    expect(rebuilt.status).toBe(200);
    const genAfterRebuild = (await rigRemote.app.kernel.vecMeta()).gen;
    expect(genAfterRebuild).toBe(gen1 + 1);
    const storedAfterRebuild = JSON.parse((await rigRemote.app.kernel.vecMeaningConfig()).endpoint!);
    expect(storedAfterRebuild.updated_by).toBe("start_settings");
    expect(storedAfterRebuild.leaves_machine).toBe(true);
    await rigRemote.app.stop();

    // Restart with the exact same remote loopback Ollama start setting -> no vec_gen bump / re-embed loop.
    const restartedRemote = await start(
      {
        ...testSettings({ AVIOOS_STORE: rigRemote.dbPath, AVIOOS_PORT: "0" }),
        key: rigRemote.keyHex,
        meaning: {
          protocol: "ollama",
          url: fakeRemoteOllama.url,
          model: "qwen3-embedding:0.6b",
          apiKey: null,
          allowRemoteHttps: false,
        },
      },
      { info: () => {}, error: () => {} },
      { meaning: { localOllamaUrl: fakeRemoteOllama.url } },
    );
    cleanups.push(() => restartedRemote.stop());
    await Bun.sleep(200);
    expect((await restartedRemote.kernel.vecMeta()).gen).toBe(genAfterRebuild);
  });

  test("ensureEndpointForGen joining a stale pendingRefresh performs one fresh reload and returns the new gen endpoint", async () => {
    const dir = makeTempDir("av-meaning-refresh-");
    const dbPath = join(dir, "atom.db");
    const key = Buffer.alloc(32, 7);
    const keyFp = fingerprintOf(key);
    const kernel = await Kernel.open(dbPath);
    cleanups.push(() => kernel.close());

    const makeModelState = (modelId: string) => ({
      model_id: modelId,
      dim: 8,
      quant: "int8" as const,
      prefix_id: "none",
      digest: null,
      probe_vec: [1, 0, 0, 0, 0, 0, 0, 0],
      sure_high: null,
      sure_mid: null,
      calibrated: false,
    });
    const makeEndpointJson = (modelId: string) =>
      JSON.stringify({
        kind: "ollama_local",
        protocol: "ollama",
        url: "http://127.0.0.1:11434",
        model: modelId,
        leaves_machine: false,
        is_local_other: false,
        outside_notice_epoch: 0,
        vault_secret_name: null,
        api_key_origin: null,
        key_fingerprint: keyFp,
        updated_by: "admin",
        updated_at: new Date().toISOString(),
      });

    const first = await kernel.vecSetModel(makeModelState("m-first"), { endpoint: makeEndpointJson("m-first") });
    const fakeVec = {
      start() {},
      async stop() {},
      notifyModelChanged() {},
      retryNow() {},
      async publicStatus() { return { enabled: true, disclosure: "local_ollama" as const }; },
      async adminStatus() { throw new Error("unused"); },
      async embedQuestion() { return { ok: false as const, meaning: "off" as const, gen: 0 }; },
      noteExternalProbeUnavailable() {},
      noteExternalNeedsConsent() {},
      sync: null as any,
    };

    const origReading = kernel.reading.bind(kernel);
    let readCount = 0;
    let firstReadStarted!: () => void;
    let releaseFirstRead!: () => void;
    const firstReadEntered = new Promise<void>(r => { firstReadStarted = r; });
    const firstReadGate = new Promise<void>(r => { releaseFirstRead = r; });

    (kernel as unknown as { reading: typeof origReading }).reading = async fn => {
      readCount++;
      if (readCount === 1) {
        const res = await origReading(fn);
        firstReadStarted();
        await firstReadGate;
        return res;
      }
      return await origReading(fn);
    };

    const ctrl = createMeaningController({
      kernel,
      key,
      startSetting: null,
      vec: fakeVec as any,
      log: { info: () => {}, error: () => {} },
    });
    cleanups.push(() => ctrl.stop());

    // Refresh #1 starts reading gen = first.gen and pauses before completing.
    const refresh1 = ctrl.ensureEndpointForGen(first.gen);
    await firstReadEntered;

    // Meanwhile another writer advances vec_gen to second.gen.
    const second = await kernel.vecSetModel(makeModelState("m-second"), { endpoint: makeEndpointJson("m-second") });
    expect(second.gen).toBeGreaterThan(first.gen);

    // Caller for second.gen joins pendingRefresh, then must perform ONE fresh reload instead of returning null.
    const refresh2 = ctrl.ensureEndpointForGen(second.gen);
    releaseFirstRead();

    const [ep1, ep2] = await Promise.all([refresh1, refresh2]);
    expect(ep1?.endpoint.model).toBe("m-first");
    expect(ep2).not.toBeNull();
    expect(ep2!.endpoint.model).toBe("m-second");
    expect(readCount).toBe(2);
    (kernel as unknown as { reading: typeof origReading }).reading = origReading;
  });
});

// Touch unused import check cleanly
void SIGN_IN_SETTINGS_URN;
