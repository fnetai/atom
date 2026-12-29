// FL11, FL12, FL18 (One tree and Files — Part 4):
// MCP file tools (`file_read`, `file_write`, `tree`, `grep`), POSIX path normalization without
// URL decoding, W3/W14/MC8 bans for reads and writes, same-WriteTx atomicity, hidden-leaf W3
// non-oracle, agent place isolation (AG2), held calls + 512 KiB cap (AG9/AG10), agent trail +
// reads (AG13), rates (SR11 + MC10), MC9 untrusted framing, and tree/grep simultaneous caps.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { MCP_PROTOCOL_VERSION } from "../shared/mcp";
import { TRUST_BOUNDARY } from "./mcp/frame";
import { type Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import { makeToken } from "./store/tokens";

const PASSWORD = "mcp-files-owner-password-123";

type Session = { cookie: string; guard: string; userId: Id };

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function makeEnv(opts: { mcpRateLimit?: number; agentLimit?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "atom-mcp-files-"));
  dirs.push(dir);
  let nowMs = Date.now();
  const clock = () => nowMs;
  const logLines: string[] = [];
  const log: Log = {
    info: msg => logLines.push(msg),
    error: msg => logLines.push(msg),
  };

  const atom: Started = await start(
    testSettings({
      AVIOOS_STORE: join(dir, "store.sqlite"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_KEY_FILE: join(dir, "key"),
      AVIOOS_PORT: "0",
    }),
    log,
    {
      mcp: { now: clock, rateLimit: opts.mcpRateLimit ?? 500 },
      agents: { now: clock, ...(opts.agentLimit !== undefined ? { agentLimit: opts.agentLimit } : {}) },
    },
  );

  const req = async (
    method: string,
    path: string,
    ropts: { session?: Session; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...(ropts.headers ?? {}) };
    if (ropts.session) {
      headers.cookie = `${atom.gate.cookie}=${ropts.session.cookie}`;
      headers.origin ??= atom.origin;
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        headers["x-atom-guard"] = ropts.session.guard;
      }
    }
    if (ropts.token) {
      headers.authorization = `Bearer ${ropts.token}`;
    }
    let body: string | undefined;
    if (ropts.body !== undefined) {
      headers["content-type"] ??= "application/json";
      body = typeof ropts.body === "string" ? ropts.body : JSON.stringify(ropts.body);
    }
    const res = await fetch(`${atom.origin}${path}`, { method, headers, body });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, headers: res.headers, text, body: parsed };
  };

  const makeUser = async (name: string, isAdmin: boolean): Promise<Session> => {
    const userId = await atom.kernel.transaction(async tx => {
      const users = (await tx.byUrn("users"))!;
      const user = await tx.create({ parent_id: users.id, doc: { name, type: "atom.user" } });
      const userdirs = (await tx.byUrn("userdirs"))!;
      const userdir = await tx.create({ parent_id: userdirs.id, doc: { name: user.id, type: "atom.user.directory" } });
      const rbac = (await tx.byUrn("rbac"))!;
      const list = await tx.create({ parent_id: rbac.id, doc: { name: userdir.id, type: "atom.rbac", system: true } });
      const ownerRole = (await tx.byUrn("role/owner"))!;
      const adminGroup = (await tx.byUrn("group/administrators"))!;
      await tx.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: ownerRole.id, system: true } });
      await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id, system: true } });
      const authMembers = (await tx.byUrn("group/authenticated/members"))!;
      await tx.create({ parent_id: authMembers.id, doc: { name: user.id, type: "atom.group.member", system: true } });
      if (isAdmin) {
        const adminMembers = (await tx.byUrn("group/administrators/members"))!;
        await tx.create({ parent_id: adminMembers.id, doc: { name: user.id, type: "atom.group.member", system: true } });
      }
      await keepPassword(tx, user.id, await hashOf(atom.key, PASSWORD));
      return user.id;
    });
    const login = await req("POST", "/api/v1/sign-in/password", { body: { name, password: PASSWORD } });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!.split("=").slice(1).join("=");
    return { cookie, guard: String(login.body.guard), userId };
  };

  const admin = await makeUser("admin-files", true);
  const alice = await makeUser("alice-files", false);
  const bob = await makeUser("bob-files", false);

  const userdirs = (await atom.kernel.byUrn("userdirs"))!;
  const aliceDir = (await atom.kernel.child(userdirs.id, alice.userId))!.id;
  const bobDir = (await atom.kernel.child(userdirs.id, bob.userId))!.id;

  const adminToken = await atom.kernel.transaction(async tx =>
    (
      await makeToken(tx, admin.userId, {
        label: "admin-all",
        permissions: [
          "atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete",
          "system.get", "system.list", "system.create", "system.edit", "system.delete",
        ],
        atoms: null,
        days: 30,
      })
    ).token,
  );

  const aliceToken = await atom.kernel.transaction(async tx =>
    (
      await makeToken(tx, alice.userId, {
        label: "alice-all",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
        atoms: null,
        days: 30,
      })
    ).token,
  );

  const aliceGetOnlyToken = await atom.kernel.transaction(async tx =>
    (await makeToken(tx, alice.userId, { label: "alice-get", permissions: ["atom.get"], atoms: null, days: 30 })).token,
  );

  const initMcp = async (token: string): Promise<string> => {
    const res = await req("POST", "/mcp", {
      token,
      headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": MCP_PROTOCOL_VERSION },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
      },
    });
    expect(res.status).toBe(200);
    return res.headers.get("mcp-session-id")!;
  };

  let rpcId = 10;
  const callTool = async (token: string, sessionId: string, name: string, args: Record<string, unknown> = {}) => {
    return await req("POST", "/mcp", {
      token,
      headers: {
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        "mcp-session-id": sessionId,
      },
      body: { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } },
    });
  };

  let agentSeq = 0;
  const makeAgent = async (
    session: Session,
    aopts: { name?: string; permissions?: string[]; atoms?: Id[] | null; holds?: unknown } = {},
  ) => {
    const a = await req("POST", "/api/v1/me/agents", {
      session,
      body: {
        name: aopts.name ?? `agent-file-${++agentSeq}`,
        permissions: aopts.permissions ?? ["atom.get", "atom.list", "atom.create", "atom.edit"],
        ...(aopts.atoms !== undefined ? { atoms: aopts.atoms } : {}),
        ...(aopts.holds !== undefined ? { holds: aopts.holds } : {}),
        current: PASSWORD,
      },
    });
    expect(a.status).toBe(201);
    const k = await req("POST", `/api/v1/me/agents/${a.body.id}/keys`, {
      session,
      body: { name: `mcp-key-${agentSeq}`, current: PASSWORD },
    });
    expect(k.status).toBe(201);
    return { id: a.body.id as Id, token: k.body.token as string, keyId: k.body.id as Id };
  };

  return {
    atom,
    clock,
    advance: (ms: number) => {
      nowMs += ms;
    },
    logLines,
    admin,
    alice,
    bob,
    aliceDir,
    bobDir,
    adminToken,
    aliceToken,
    aliceGetOnlyToken,
    req,
    initMcp,
    callTool,
    makeAgent,
  };
}

describe("server: MCP file tools (FL11, FL12, FL18)", () => {
  test("Owner-facing AG2 check: agent limited to one folder inside My Atoms works there and gets nothing — not even a count — outside it", async () => {
    const env = await makeEnv();
    try {
      // Alice creates `Work` (allowed place for agent) and `Personal` (outside agent's place) inside My Atoms.
      const work = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "Work", type: "atom.folder" } });
      const workSub = await env.atom.kernel.create({ parent_id: work.id, doc: { name: "Specs", type: "atom.folder" } });
      const personal = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "Personal", type: "atom.folder" } });

      // Seed files via REST so FL6–FL8 prepare them canonically.
      const workNote = await env.req("POST", "/api/v1/atoms", {
        session: env.alice,
        body: { parent_id: work.id, doc: { name: "roadmap.md", type: "atom.file.markdown", text: "---\nowner: alice\n---\nShip Part 4 roadmap.\n" } },
      });
      expect(workNote.status).toBe(201);
      const specFile = await env.req("POST", "/api/v1/atoms", {
        session: env.alice,
        body: { parent_id: workSub.id, doc: { name: "api.txt", type: "atom.file.text", text: "Shared needle inside Work/Specs.\n" } },
      });
      expect(specFile.status).toBe(201);
      const diaryFile = await env.req("POST", "/api/v1/atoms", {
        session: env.alice,
        body: { parent_id: personal.id, doc: { name: "diary.md", type: "atom.file.markdown", text: "Private needle outside agent place.\n" } },
      });
      expect(diaryFile.status).toBe(201);

      const agent = await env.makeAgent(env.alice, {
        name: "work-only-agent",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"],
        atoms: [work.id],
      });
      const sid = await env.initMcp(agent.token);

      // 1. Inside `Work` (by id and by leading `/` path): tree, file_read, grep, and file_write ALL succeed.
      const treeById = await env.callTool(agent.token, sid, "tree", { id: work.id, depth: 3 });
      expect(treeById.body.result.isError).toBe(false);
      expect(treeById.body.result.structuredContent.trusted).toMatchObject({
        root_id: work.id,
        depth: 3,
        count: 3,
        truncated: false,
      });
      const treePaths = (treeById.body.result.structuredContent.untrusted_data.nodes as Array<{ path: string }>).map(n => n.path);
      expect(treePaths).toEqual(["/Work/roadmap.md", "/Work/Specs", "/Work/Specs/api.txt"]);
      // Never leaks My Atoms user ID or `userdirs`!
      expect(JSON.stringify(treeById.body.result)).not.toContain(env.alice.userId);
      expect(JSON.stringify(treeById.body.result)).not.toContain("Personal");
      expect(JSON.stringify(treeById.body.result)).not.toContain("diary.md");

      const treeByPath = await env.callTool(agent.token, sid, "tree", { path: "/Work" });
      expect(treeByPath.body.result.isError).toBe(false);
      expect(treeByPath.body.result.structuredContent.trusted.count).toBe(3);

      const readByPath = await env.callTool(agent.token, sid, "file_read", { path: "/Work/roadmap.md" });
      expect(readByPath.body.result.isError).toBe(false);
      expect(readByPath.body.result.structuredContent.untrusted_data.path).toBe("/Work/roadmap.md");
      expect(readByPath.body.result.structuredContent.untrusted_data.fields).toEqual({ owner: "alice" });

      const grepInWork = await env.callTool(agent.token, sid, "grep", { pattern: "needle", path: "/Work" });
      expect(grepInWork.body.result.isError).toBe(false);
      expect(grepInWork.body.result.structuredContent.trusted.count).toBe(1);
      expect(grepInWork.body.result.structuredContent.untrusted_data.matches[0]).toMatchObject({
        id: specFile.body.id,
        path: "/Work/Specs/api.txt",
        line: 1,
      });

      const writeInWork = await env.callTool(agent.token, sid, "file_write", {
        path: "/Work/draft.md",
        text: "# Draft\nCreated by work-only agent.\n",
      });
      expect(writeInWork.body.result.isError).toBe(false);
      expect(writeInWork.body.result.structuredContent.trusted).toMatchObject({
        type: "atom.file.markdown",
        created: true,
        revision: 1,
      });

      // 2. Default root (`tree {}` and `grep { pattern }`) for a place-scoped agent shows only `Work` — never `My Atoms` or `Personal`.
      const defaultTree = await env.callTool(agent.token, sid, "tree", {});
      expect(defaultTree.status).toBe(200);
      expect(defaultTree.body.result.isError).toBe(false);
      expect(defaultTree.body.result.structuredContent.trusted.root_id).toBeUndefined();
      expect(JSON.stringify(defaultTree.body.result.structuredContent)).not.toContain("Personal");
      expect(JSON.stringify(defaultTree.body.result.structuredContent)).not.toContain("diary");
      const defaultNodes = defaultTree.body.result.structuredContent.untrusted_data.nodes as Array<{ id: Id; place?: boolean }>;
      expect(defaultNodes[0]).toMatchObject({ id: work.id, place: true });

      const defaultGrep = await env.callTool(agent.token, sid, "grep", { pattern: "needle" });
      expect(defaultGrep.status).toBe(200);
      expect(defaultGrep.body.result.isError).toBe(false);
      expect(defaultGrep.body.result.structuredContent.untrusted_data.matches).toMatchObject([
        { path: "/Work/Specs/api.txt" },
      ]);
      expect(JSON.stringify(defaultGrep.body.result.structuredContent)).not.toContain("Personal");
      expect(JSON.stringify(defaultGrep.body.result.structuredContent)).not.toContain("diary");

      // 3. Outside `Work`: My Atoms by id, Personal by path/id, diary by path/id — ZERO data, ZERO counts (`atom.not_found` alike).
      const outsideSpecs: Array<[string, Record<string, unknown>]> = [
        ["tree", { id: env.aliceDir }],
        ["tree", { id: personal.id }],
        ["tree", { path: "Personal" }],
        ["tree", { path: "/Personal" }],
        ["file_read", { id: diaryFile.body.id }],
        ["file_read", { path: "Personal/diary.md" }],
        ["file_read", { path: "/Personal/diary.md" }],
        ["grep", { pattern: "needle", id: personal.id }],
        ["grep", { pattern: "needle", path: "/Personal" }],
        ["file_write", { path: "Personal/pwn.md", text: "nope" }],
        ["file_write", { path: "/Personal/pwn.md", text: "nope" }],
        ["file_write", { id: diaryFile.body.id, text: "nope" }],
      ];
      for (const [tool, toolArgs] of outsideSpecs) {
        const res = await env.callTool(agent.token, sid, tool, toolArgs);
        expect(res.status).toBe(200);
        expect(res.body.result.isError).toBe(true);
        expect(res.body.result.structuredContent).toEqual({ error: "atom.not_found" });
      }
    } finally {
      await env.atom.stop();
    }
  });

  test("FL11: path mutual exclusion, hard rejections, non-URL-decoding (%2e%2e), and W3/W14/MC8 bans on reads and writes (even for admin)", async () => {
    const env = await makeEnv();
    try {
      const aliceSid = await env.initMcp(env.aliceToken);
      const adminSid = await env.initMcp(env.adminToken);

      // Both path & id -> 400 input.invalid on all 4 tools.
      for (const [tool, extra] of [
        ["file_read", {}],
        ["file_write", { text: "hi" }],
        ["tree", {}],
        ["grep", { pattern: "hi" }],
      ] as const) {
        const both = await env.callTool(env.aliceToken, aliceSid, tool, { ...extra, id: env.aliceDir, path: "notes.md" });
        expect(both.body.result.isError).toBe(true);
        expect(both.body.result.structuredContent).toEqual({ error: "input.invalid" });
      }

      // Neither path nor id -> 400 input.invalid for file_read & file_write; defaults to My Atoms for tree & grep.
      for (const [tool, extra] of [
        ["file_read", {}],
        ["file_write", { text: "hi" }],
      ] as const) {
        const neither = await env.callTool(env.aliceToken, aliceSid, tool, { ...extra });
        expect(neither.body.result.isError).toBe(true);
        expect(neither.body.result.structuredContent).toEqual({ error: "input.invalid" });
      }
      const defTree = await env.callTool(env.aliceToken, aliceSid, "tree", {});
      expect(defTree.body.result.isError).toBe(false);
      expect(defTree.body.result.structuredContent.trusted.root_id).toBe(env.aliceDir);
      const defGrep = await env.callTool(env.aliceToken, aliceSid, "grep", { pattern: "nothing-here" });
      expect(defGrep.body.result.isError).toBe(false);
      expect(defGrep.body.result.structuredContent.trusted.root_id).toBe(env.aliceDir);

      // Hard path rejections (`FL11`, `FL18` Threat #5).
      const badPaths = [
        "",
        "/",
        "Work/",
        "/Work/",
        ".",
        "..",
        "Work/../Other",
        "Work/./file.txt",
        "Work//file.txt",
        "//Work",
        "Work\\file.txt",
        "bad\u0000name",
        "bad\nname",
        "bad\rname",
        "bad\tname",
        "bad\u007fname",
        "bad\u0085name",
        "bad\u202ename",
        "bad\ufeffname",
        "bad\u{E0041}name",
        Array.from({ length: 65 }, (_, i) => `d${i}`).join("/"),
      ];
      for (const p of badPaths) {
        const r = await env.callTool(env.aliceToken, aliceSid, "file_read", { path: p });
        expect(r.body.result.isError).toBe(true);
        expect(r.body.result.structuredContent).toEqual({ error: "input.invalid" });
      }

      // Never URL-decodes: literal `%2e%2e` is created and read back as a literal filename!
      const litWrite = await env.callTool(env.aliceToken, aliceSid, "file_write", {
        path: "%2e%2e",
        text: "literal percent-encoded name",
      });
      expect(litWrite.body.result.isError).toBe(false);
      const litRead = await env.callTool(env.aliceToken, aliceSid, "file_read", { path: "%2e%2e" });
      expect(litRead.body.result.isError).toBe(false);
      expect(litRead.body.result.structuredContent.untrusted_data.name).toBe("%2e%2e");
      expect(litRead.body.result.structuredContent.untrusted_data.text).toBe("literal percent-encoded name");

      // W14, settings/sign-in, MC8-banned subtrees, and `userdirs` itself are prohibited for BOTH reads AND writes — even for unbound admin!
      const bannedUrns = ["system", "gateway", "triggers", "registry", "runs", "firings", "vault", "agents", "held", "settings/sign-in", "sign-in", "sessions", "tokens", "userdirs"];
      const grepBannedSet = new Set(["system", "gateway", "triggers", "registry", "vault", "agents", "held", "userdirs"]);
      for (const urn of bannedUrns) {
        const target = await env.atom.kernel.byUrn(urn);
        if (target === null) continue;
        const calls: Array<[string, Record<string, unknown>]> = [
          ["file_read", { id: target.id }],
          ["file_write", { id: target.id, text: "blocked" }],
          ["tree", { id: target.id }],
        ];
        if (grepBannedSet.has(urn)) calls.push(["grep", { id: target.id, pattern: "a" }]);
        for (const [tool, extra] of calls) {
          const r = await env.callTool(env.adminToken, adminSid, tool, { ...extra });
          expect(r.body.result.isError).toBe(true);
          expect(r.body.result.structuredContent).toEqual({ error: "atom.not_found" });
        }
      }
      // Also via leading `/` paths: `/system`, `/userdirs`, `/userdirs/<uid>`
      for (const p of ["/system", "/gateway", "/vault", "/userdirs", `/userdirs/${env.alice.userId}`]) {
        const r = await env.callTool(env.adminToken, adminSid, "tree", { path: p });
        expect(r.body.result.isError).toBe(true);
        expect(r.body.result.structuredContent).toEqual({ error: "atom.not_found" });
      }
      // Existing `atom_get` on `system` remains unchanged (`FL11`).
      const sysAtom = (await env.atom.kernel.byUrn("system"))!;
      const rawGet = await env.callTool(env.adminToken, adminSid, "atom_get", { id: sysAtom.id });
      expect(rawGet.body.result.isError).toBe(false);

      // Non-system top-level root works cleanly via leading `/` path for unbound admin.
      const sharedRoot = await env.atom.kernel.create({ parent_id: null, doc: { name: "SharedRoot", type: "atom.folder" } });
      const rbac = (await env.atom.kernel.byUrn("rbac"))!;
      const list = await env.atom.kernel.create({ parent_id: rbac.id, doc: { name: sharedRoot.id, type: "atom.rbac", system: true } });
      const ownerRole = (await env.atom.kernel.byUrn("role/owner"))!;
      const adminGroup = (await env.atom.kernel.byUrn("group/administrators"))!;
      await env.atom.kernel.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id, system: true } });
      const wShared = await env.callTool(env.adminToken, adminSid, "file_write", {
        path: "/SharedRoot/guide.md",
        text: "# Shared\n",
      });
      expect(wShared.body.result.isError).toBe(false);
      expect(wShared.body.result.structuredContent.untrusted_data.path).toBe("/SharedRoot/guide.md");
      const rShared = await env.callTool(env.adminToken, adminSid, "file_read", { path: "/SharedRoot/guide.md" });
      expect(rShared.body.result.isError).toBe(false);
      expect(rShared.body.result.structuredContent.untrusted_data.text).toBe("# Shared\n");
    } finally {
      await env.atom.stop();
    }
  });

  test("FL12, MC9: file_read code-point slicing (surrogates), 128 KiB cap, non-file refusal, and MC9 escaping", async () => {
    const env = await makeEnv();
    try {
      const sid = await env.initMcp(env.aliceToken);
      const folder = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "Docs", type: "atom.folder" } });

      // Non-file atom -> 400 type.refused.
      const folderRead = await env.callTool(env.aliceToken, sid, "file_read", { id: folder.id });
      expect(folderRead.body.result.isError).toBe(true);
      expect(folderRead.body.result.structuredContent).toEqual({ error: "type.refused" });

      // Surrogate pairs + MC9 prompt-injection neutralization (`\r`, `\uFEFF`, BiDi U+202E, Unicode Tag U+E0041).
      const trickyText = "\uFEFF😀🎉🔥line1\r\n\u202eHidden\u{E0041}\n";
      const created = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Docs/emoji.md",
        text: trickyText,
        content_type: "text/x-custom",
      });
      expect(created.body.result.isError).toBe(false);
      const fileId = created.body.result.structuredContent.trusted.id as Id;

      // Exact code-point slice over surrogate pairs: offset=1 (`😀`), length=2 (`😀🎉`).
      const sliced = await env.callTool(env.aliceToken, sid, "file_read", { path: "Docs/emoji.md", offset: 1, length: 2 });
      expect(sliced.body.result.isError).toBe(false);
      expect(sliced.body.result.structuredContent.trusted).toMatchObject({
        id: fileId,
        type: "atom.file.markdown",
        size: Buffer.byteLength(trickyText, "utf8"),
        revision: 1,
        offset: 1,
        length: 2,
        total_length: [...trickyText].length,
        truncated: true,
      });
      // `content_type` stays in `untrusted_data`, NEVER in `trusted` (`FL12`).
      expect(sliced.body.result.structuredContent.trusted.content_type).toBeUndefined();
      expect(sliced.body.result.structuredContent.untrusted_data).toMatchObject({
        name: "emoji.md",
        path: "Docs/emoji.md",
        content_type: "text/x-custom",
        text: "😀🎉",
      });

      // Full read neutralizes `\r`, `\uFEFF`, BiDi, and Unicode Tag characters cleanly + wire-escaped JSON.
      const full = await env.callTool(env.aliceToken, sid, "file_read", { id: fileId });
      expect(full.body.result.isError).toBe(false);
      const outText = full.body.result.structuredContent.untrusted_data.text as string;
      expect(outText).toContain("‹U+FEFF›");
      expect(outText).toContain("␍\n");
      expect(outText).toContain("‹U+202E›");
      expect(outText).toContain("‹U+E0041›");
      expect(full.text).not.toContain("\u202e");
      expect(full.text).not.toContain("\u{E0041}");

      // 128 KiB UTF-8 cap on `untrusted_data`: 40,000 4-byte emoji = 160 KiB UTF-8 (within 65,536 code points, > 128 KiB!).
      const bigEmoji = "😀".repeat(40_000);
      const bigW = await env.callTool(env.aliceToken, sid, "file_write", { path: "Docs/big-emoji.txt", text: bigEmoji });
      expect(bigW.body.result.isError).toBe(false);
      const bigR = await env.callTool(env.aliceToken, sid, "file_read", { path: "Docs/big-emoji.txt" });
      expect(bigR.body.result.isError).toBe(false);
      const bigTrusted = bigR.body.result.structuredContent.trusted;
      const bigUntrusted = bigR.body.result.structuredContent.untrusted_data;
      expect(bigTrusted.truncated).toBe(true);
      expect(bigTrusted.total_length).toBe(40_000);
      expect(bigTrusted.length).toBeLessThan(40_000);
      expect(bigTrusted.length).toBeGreaterThan(30_000);
      expect((bigUntrusted.text as string).isWellFormed()).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(bigUntrusted), "utf8")).toBeLessThanOrEqual(128 * 1024);
    } finally {
      await env.atom.stop();
    }
  });

  test("FL12, FL18: file_write inference, update preservation, revision CAS, hidden-leaf W3 non-oracle, 2.5 MiB body allowlist, and schema validation", async () => {
    const env = await makeEnv();
    try {
      const sid = await env.initMcp(env.aliceToken);
      const folder = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "Proj", type: "atom.folder" } });

      // Extension inference on create + exact `file_write` `outputSchema` envelope assertion (`FL12`).
      const mdText = "---\ntitle: Hello\n---\nBody\n";
      const mdSha = new Bun.CryptoHasher("sha256").update(mdText, "utf8").digest("hex");
      const wMd = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/readme.md",
        text: mdText,
      });
      expect(wMd.body.result.isError).toBe(false);
      const mdEnv = wMd.body.result.structuredContent;
      expect(Object.keys(mdEnv).sort()).toEqual(["trust_boundary", "trusted", "untrusted_data"]);
      expect(mdEnv.trust_boundary).toBe(TRUST_BOUNDARY);
      expect(Object.keys(mdEnv.trusted).sort()).toEqual(["created", "id", "revision", "sha256", "size", "tool", "type"]);
      expect(mdEnv.trusted).toEqual({
        tool: "file_write",
        id: mdEnv.trusted.id,
        type: "atom.file.markdown",
        size: Buffer.byteLength(mdText, "utf8"),
        sha256: mdSha,
        revision: 1,
        created: true,
      });
      expect(mdEnv.untrusted_data).toEqual({
        name: "readme.md",
        path: "Proj/readme.md",
        content_type: "text/markdown",
        fields: { title: "Hello" },
        frontmatter_error: null,
      });

      const wJson = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/config.json",
        text: "{bad json",
      });
      expect(wJson.body.result.isError).toBe(false);
      expect(wJson.body.result.structuredContent.trusted.type).toBe("atom.file.json");
      expect(typeof wJson.body.result.structuredContent.untrusted_data.parse_error).toBe("string");

      const wYaml = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/app.yml",
        text: "port: 8080\n",
      });
      expect(wYaml.body.result.isError).toBe(false);
      expect(wYaml.body.result.structuredContent.trusted.type).toBe("atom.file.yaml");
      expect(wYaml.body.result.structuredContent.untrusted_data.parse_error).toBeNull();

      const wTxt = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/notes.log",
        text: "plain log",
        content_type: "text/x-log",
      });
      expect(wTxt.body.result.isError).toBe(false);
      expect(wTxt.body.result.structuredContent.trusted.type).toBe("atom.file.text");
      const logId = wTxt.body.result.structuredContent.trusted.id as Id;

      // Attach config.schema + custom urn via REST on config.json to prove `file_write` never clobbers config/urn and enforces config.schema!
      const jsonId = wJson.body.result.structuredContent.trusted.id as Id;
      const patchSchema = await env.req("PATCH", `/api/v1/atoms/${jsonId}`, {
        session: env.alice,
        body: {
          doc: { name: "config.json", type: "atom.file.json", text: '{"port":8080}' },
          config: { schema: { type: "object", properties: { port: { type: "integer" } }, required: ["port"] } },
          urn: "alice/proj-config",
        },
      });
      expect(patchSchema.status).toBe(200);

      // Violating config.schema fails closed with `file.schema_invalid`.
      const badSchemaW = await env.callTool(env.aliceToken, sid, "file_write", {
        id: jsonId,
        text: '{"port":"not-an-int"}',
      });
      expect(badSchemaW.body.result.isError).toBe(true);
      expect(badSchemaW.body.result.structuredContent.error).toBe("file.schema_invalid");

      // Valid update preserves existing `doc.type`, `doc.content_type`, `config`, and `urn` + exact `file_write` update `outputSchema`.
      const updLogText = "updated log";
      const updLogSha = new Bun.CryptoHasher("sha256").update(updLogText, "utf8").digest("hex");
      const updLog = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/notes.log",
        text: updLogText,
        revision: 1,
      });
      expect(updLog.body.result.isError).toBe(false);
      expect(updLog.body.result.structuredContent).toEqual({
        trust_boundary: TRUST_BOUNDARY,
        trusted: {
          tool: "file_write",
          id: logId,
          type: "atom.file.text",
          size: Buffer.byteLength(updLogText, "utf8"),
          sha256: updLogSha,
          revision: 2,
          created: false,
        },
        untrusted_data: {
          name: "notes.log",
          path: "Proj/notes.log",
          content_type: "text/x-log",
        },
      });

      const okSchemaW = await env.callTool(env.aliceToken, sid, "file_write", {
        id: jsonId,
        text: '{"port":9090}',
      });
      expect(okSchemaW.body.result.isError).toBe(false);
      const afterJson = (await env.atom.kernel.get(jsonId))!;
      expect(afterJson.urn).toBe("alice/proj-config");
      expect(afterJson.config).toEqual({ schema: { type: "object", properties: { port: { type: "integer" } }, required: ["port"] } });

      // Optimistic concurrency mismatch -> 412 atom.changed.
      const stale = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/notes.log",
        text: "stale",
        revision: 1,
      });
      expect(stale.body.result.isError).toBe(true);
      expect(stale.body.result.structuredContent).toEqual({ error: "atom.changed" });

      // Invalid type outside closed 5-type set -> 400 type.refused; updating a non-file atom -> 400 type.refused.
      const badType = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/evil.txt",
        text: "x",
        type: "atom.folder",
      });
      expect(badType.body.result.isError).toBe(true);
      expect(badType.body.result.structuredContent).toEqual({ error: "type.refused" });
      const updFolder = await env.callTool(env.aliceToken, sid, "file_write", { id: folder.id, text: "x" });
      expect(updFolder.body.result.isError).toBe(true);
      expect(updFolder.body.result.structuredContent).toEqual({ error: "type.refused" });

      // `revision` on missing path -> atom.not_found (never silently creates!).
      const revMissing = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/never-existed.txt",
        text: "x",
        revision: 1,
      });
      expect(revMissing.body.result.isError).toBe(true);
      expect(revMissing.body.result.structuredContent).toEqual({ error: "atom.not_found" });
      expect(await env.atom.kernel.child(folder.id, "never-existed.txt")).toBeNull();

      // Hidden-leaf W3 non-oracle: create a hidden non-file sibling inside `Proj` that Alice cannot read.
      const hiddenSibling = await env.atom.kernel.create({ parent_id: folder.id, doc: { name: "hidden-leaf.md", type: "atom.folder" } });
      const rbac = (await env.atom.kernel.byUrn("rbac"))!;
      await env.atom.kernel.create({ parent_id: rbac.id, doc: { name: hiddenSibling.id, type: "atom.rbac", system: true } });
      // With revision -> atom.not_found (NEVER atom.changed or type.refused!).
      const hiddenWithRev = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/hidden-leaf.md",
        text: "probe",
        revision: 99,
      });
      expect(hiddenWithRev.body.result.isError).toBe(true);
      expect(hiddenWithRev.body.result.structuredContent).toEqual({ error: "atom.not_found" });
      // Without revision -> create path -> atom.name_taken (`W6`, NEVER type.refused or atom.changed!).
      const hiddenNoRev = await env.callTool(env.aliceToken, sid, "file_write", {
        path: "Proj/hidden-leaf.md",
        text: "probe",
      });
      expect(hiddenNoRev.body.result.isError).toBe(true);
      expect(hiddenNoRev.body.result.structuredContent).toEqual({ error: "atom.name_taken" });

      // MC4/MC10: `POST /mcp` allows > 64 KiB body for `file_write` (e.g. 200 KiB text succeeds; > 1 MiB text returns `file.too_large`),
      // while non-write `file_read` > 64 KiB returns HTTP 413 `request.too_large`.
      const big200k = "a".repeat(200 * 1024);
      const w200k = await env.callTool(env.aliceToken, sid, "file_write", { path: "Proj/large.txt", text: big200k });
      expect(w200k.status).toBe(200);
      expect(w200k.body.result.isError).toBe(false);
      expect(w200k.body.result.structuredContent.trusted.size).toBe(200 * 1024);

      const tooBigText = "b".repeat(1_050_000);
      const wTooBig = await env.callTool(env.aliceToken, sid, "file_write", { path: "Proj/too-big.txt", text: tooBigText });
      expect(wTooBig.status).toBe(200);
      expect(wTooBig.body.result.isError).toBe(true);
      expect(wTooBig.body.result.structuredContent.error).toBe("file.too_large");

      // FL11 same-WriteTx atomicity: two concurrent `file_write` calls on a new path serialize cleanly
      // (one creates rev 1, the other updates rev 2 with zero duplicate-name errors), and two concurrent
      // updates with the same `revision: 2` produce exactly one success (rev 3) and one `atom.changed`.
      const [raceA, raceB] = await Promise.all([
        env.callTool(env.aliceToken, sid, "file_write", { path: "Proj/race.txt", text: "writer-A" }),
        env.callTool(env.aliceToken, sid, "file_write", { path: "Proj/race.txt", text: "writer-B" }),
      ]);
      expect(raceA.body.result.isError).toBe(false);
      expect(raceB.body.result.isError).toBe(false);
      const raceCreated = [raceA.body.result.structuredContent.trusted.created, raceB.body.result.structuredContent.trusted.created].sort();
      const raceRevs = [raceA.body.result.structuredContent.trusted.revision, raceB.body.result.structuredContent.trusted.revision].sort((a, b) => a - b);
      expect(raceCreated).toEqual([false, true]);
      expect(raceRevs).toEqual([1, 2]);
      expect(raceA.body.result.structuredContent.trusted.id).toBe(raceB.body.result.structuredContent.trusted.id);

      const [casA, casB] = await Promise.all([
        env.callTool(env.aliceToken, sid, "file_write", { path: "Proj/race.txt", text: "cas-A", revision: 2 }),
        env.callTool(env.aliceToken, sid, "file_write", { path: "Proj/race.txt", text: "cas-B", revision: 2 }),
      ]);
      const casResults = [casA.body.result, casB.body.result];
      const casOk = casResults.filter(r => !r.isError);
      const casFail = casResults.filter(r => r.isError);
      expect(casOk.length).toBe(1);
      expect(casOk[0].structuredContent.trusted.revision).toBe(3);
      expect(casFail.length).toBe(1);
      expect(casFail[0].structuredContent).toEqual({ error: "atom.changed" });

      const bigNonWrite = await env.req("POST", "/mcp", {
        token: env.aliceToken,
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          "mcp-session-id": sid,
        },
        body: { jsonrpc: "2.0", id: 999, method: "tools/call", params: { name: "file_read", arguments: { path: "x".repeat(70 * 1024) } } },
      });
      expect(bigNonWrite.status).toBe(413);
      expect(bigNonWrite.body.error).toBe("request.too_large");
    } finally {
      await env.atom.stop();
    }
  });

  test("AG9, AG10, AG12, AG13, FL18: agent file_write holds (incl. 512 KiB args cap), approval replay, trail put-back, reads, and revocation", async () => {
    const env = await makeEnv();
    try {
      const folder = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "AgentBox", type: "atom.folder" } });

      // 1. Agent WITH hold rule on `create` / `update` in `AgentBox`.
      const heldAgent = await env.makeAgent(env.alice, {
        name: "held-writer",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"],
        atoms: [folder.id],
        holds: [{ action: "create", under: folder.id }, { action: "update", under: folder.id }],
      });
      const heldSid = await env.initMcp(heldAgent.token);

      // Held create returns status: "waiting" + held_call, does not create file yet.
      const heldWrite = await env.callTool(heldAgent.token, heldSid, "file_write", {
        path: "/AgentBox/approval.md",
        text: "# Pending Approval\n",
        reason: "Add summary note",
      });
      expect(heldWrite.body.result.isError).toBe(false);
      expect(heldWrite.body.result.structuredContent.trusted.status).toBe("waiting");
      const hcId = heldWrite.body.result.structuredContent.trusted.held_call.id as Id;
      expect(await env.atom.kernel.child(folder.id, "approval.md")).toBeNull();

      // AG9 512 KiB held-call args cap refuses a 600 KiB held file_write!
      const over512k = await env.callTool(heldAgent.token, heldSid, "file_write", {
        path: "/AgentBox/huge-held.txt",
        text: "z".repeat(600 * 1024),
      });
      expect(over512k.body.result.isError).toBe(true);
      expect(over512k.body.result.structuredContent.error).toBe("request.too_large");

      // Owner approves the held call -> replays and commits the file with AG12 `created_via` + `allowed_by`!
      const approve = await env.req("POST", `/api/v1/held-calls/${hcId}/answer`, { session: env.alice, body: { answer: "allow" } });
      expect(approve.status).toBe(200);
      const committed = await env.atom.kernel.child(folder.id, "approval.md");
      expect(committed).not.toBeNull();
      expect(committed!.doc.text).toBe("# Pending Approval\n");
      expect(committed!.created_via).toBe(heldAgent.id);

      // 2. Non-held agent writes -> records AG13 `agent_trail` + supports reads + immediate revocation cuts off all 4 tools.
      const freeAgent = await env.makeAgent(env.alice, {
        name: "free-writer",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"],
        atoms: [folder.id],
      });
      const freeSid = await env.initMcp(freeAgent.token);
      const directWrite = await env.callTool(freeAgent.token, freeSid, "file_write", {
        path: "/AgentBox/direct.txt",
        text: "hello trail",
      });
      expect(directWrite.body.result.isError).toBe(false);
      const directId = directWrite.body.result.structuredContent.trusted.id as Id;

      // Verify AG13 trail recorded the create AND an agent update via `file_write`, and owner put-back restores the prior text!
      const updateWrite = await env.callTool(freeAgent.token, freeSid, "file_write", {
        path: "/AgentBox/direct.txt",
        text: "edited by agent",
        revision: 1,
      });
      expect(updateWrite.body.result.isError).toBe(false);
      expect(updateWrite.body.result.structuredContent.trusted.revision).toBe(2);

      const trail = await env.atom.kernel.listAgentTrail(freeAgent.id, env.clock());
      expect(trail.entries.length).toBe(2);
      const updateEntry = trail.entries.find(e => e.kind === "updated")!;
      expect(updateEntry).toBeDefined();
      expect(updateEntry.atomId).toBe(directId);

      const putBack = await env.req("POST", `/api/v1/me/agents/${freeAgent.id}/changes/${updateEntry.seq}/put-back`, {
        session: env.alice,
      });
      expect(putBack.status).toBe(200);
      expect((await env.atom.kernel.get(directId))?.doc.text).toBe("hello trail");

      // Read + tree + grep succeed while active.
      expect((await env.callTool(freeAgent.token, freeSid, "file_read", { id: directId })).body.result.isError).toBe(false);
      expect((await env.callTool(freeAgent.token, freeSid, "tree", { id: folder.id })).body.result.isError).toBe(false);
      expect((await env.callTool(freeAgent.token, freeSid, "grep", { pattern: "trail", id: folder.id })).body.result.isError).toBe(false);

      // FL18 Threat #9: stopping the agent immediately cuts off `/mcp` (`401 token.ended`).
      const stopRes = await env.req("POST", `/api/v1/me/agents/${freeAgent.id}/stop`, {
        session: env.alice,
        body: { current: PASSWORD },
      });
      expect(stopRes.status).toBe(200);
      const afterRevoke = await env.callTool(freeAgent.token, freeSid, "file_read", { id: directId });
      expect(afterRevoke.status).toBe(401);
      expect(afterRevoke.body.error).toBe("token.ended");
    } finally {
      await env.atom.stop();
    }
  });

  test("FL12: tree depth/limit/has_children W3 non-oracle and grep fixed-string, case_sensitive, 3 simultaneous caps, and SR11/MC10 rates", async () => {
    const env = await makeEnv({ mcpRateLimit: 100 });
    try {
      const sid = await env.initMcp(env.aliceToken);
      const getOnlySid = await env.initMcp(env.aliceGetOnlyToken);

      // `tree` and `grep` require `atom.list` -> get-only token gets `permission.denied: atom.list`.
      const treeNoList = await env.callTool(env.aliceGetOnlyToken, getOnlySid, "tree", {});
      expect(treeNoList.body.result.isError).toBe(true);
      expect(treeNoList.body.result.structuredContent).toEqual({ error: "permission.denied", permission: "atom.list" });
      const grepNoList = await env.callTool(env.aliceGetOnlyToken, getOnlySid, "grep", { pattern: "abc" });
      expect(grepNoList.body.result.isError).toBe(true);
      expect(grepNoList.body.result.structuredContent).toEqual({ error: "permission.denied", permission: "atom.list" });

      // Tree with a folder holding ONLY a hidden child -> `has_children` must be `false` (zero W3 oracle!).
      const treeRoot = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "TreeRoot", type: "atom.folder" } });
      const visibleDir = await env.atom.kernel.create({ parent_id: treeRoot.id, doc: { name: "Visible", type: "atom.folder" } });
      const stealthDir = await env.atom.kernel.create({ parent_id: treeRoot.id, doc: { name: "Stealth", type: "atom.folder" } });
      await env.atom.kernel.create({ parent_id: visibleDir.id, doc: { name: "child.txt", type: "atom.file.text", text: "visible" } });
      const stealthHidden = await env.atom.kernel.create({ parent_id: stealthDir.id, doc: { name: "secret.txt", type: "atom.file.text", text: "Regex.*Meta[1] needle" } });
      const rbac = (await env.atom.kernel.byUrn("rbac"))!;
      await env.atom.kernel.create({ parent_id: rbac.id, doc: { name: stealthHidden.id, type: "atom.rbac", system: true } });

      const t1 = await env.callTool(env.aliceToken, sid, "tree", { path: "TreeRoot", depth: 1 });
      expect(t1.body.result.isError).toBe(false);
      const t1Nodes = t1.body.result.structuredContent.untrusted_data.nodes as Array<{ name: string; has_children: boolean }>;
      expect(t1Nodes.map(n => ({ name: n.name, has_children: n.has_children }))).toEqual([
        { name: "Stealth", has_children: false },
        { name: "Visible", has_children: true },
      ]);

      // Grep fixed-string literal matching (regex metacharacters match literally, no ReDoS), case_sensitive false vs true, snippet <= 200 & MC9 escaped.
      const grepRoot = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "GrepRoot", type: "atom.folder" } });
      const longLine = `${"x".repeat(120)}Regex.*Meta[1]\u202e\u{E0042}${"y".repeat(120)}`;
      await env.callTool(env.aliceToken, sid, "file_write", {
        path: "GrepRoot/sample.txt",
        text: `first line\n${longLine}\nUPPERCASE.MATCH\n`,
      });

      const gInsensitive = await env.callTool(env.aliceToken, sid, "grep", { pattern: "regex.*meta[1]", path: "GrepRoot" });
      expect(gInsensitive.body.result.isError).toBe(false);
      expect(gInsensitive.body.result.structuredContent.trusted).toMatchObject({ root_id: grepRoot.id, count: 1, truncated: false });
      const m0 = gInsensitive.body.result.structuredContent.untrusted_data.matches[0];
      expect(m0.line).toBe(2);
      expect([...m0.snippet].length).toBeLessThanOrEqual(200);
      expect(m0.snippet).toContain("Regex.*Meta[1]");
      expect(m0.snippet).toContain("‹U+202E›");
      expect(m0.snippet).toContain("‹U+E0042›");
      expect(gInsensitive.text).not.toContain("\u202e");

      const gSensitiveMiss = await env.callTool(env.aliceToken, sid, "grep", {
        pattern: "regex.*meta[1]",
        path: "GrepRoot",
        case_sensitive: true,
      });
      expect(gSensitiveMiss.body.result.isError).toBe(false);
      expect(gSensitiveMiss.body.result.structuredContent.trusted.count).toBe(0);

      // Grep hidden file under TreeRoot is NEVER matched (`W3`).
      const gHidden = await env.callTool(env.aliceToken, sid, "grep", { pattern: "Regex.*Meta[1]", path: "TreeRoot" });
      expect(gHidden.body.result.isError).toBe(false);
      expect(gHidden.body.result.structuredContent.trusted.count).toBe(0);

      // Grep Cap #1: 1,000 visited kernel atoms (`SC11` -> truncated: true).
      const bigVisited = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "ManyFolders", type: "atom.folder" } });
      await env.atom.kernel.transaction(async tx => {
        for (let i = 0; i < 1_005; i++) {
          await tx.create({ parent_id: bigVisited.id, doc: { name: `f-${String(i).padStart(4, "0")}`, type: "atom.folder" } });
        }
      });
      const gVisitedCap = await env.callTool(env.aliceToken, sid, "grep", { pattern: "missing", id: bigVisited.id });
      expect(gVisitedCap.body.result.isError).toBe(false);
      expect(gVisitedCap.body.result.structuredContent.trusted.truncated).toBe(true);

      // Tree also respects the 1,000-visit cap (`truncated: true`).
      const tVisitedCap = await env.callTool(env.aliceToken, sid, "tree", { id: bigVisited.id, depth: 1, limit: 200 });
      expect(tVisitedCap.body.result.isError).toBe(false);
      expect(tVisitedCap.body.result.structuredContent.trusted.count).toBe(200);
      expect(tVisitedCap.body.result.structuredContent.trusted.truncated).toBe(true);

      // Grep Cap #2: 500 readable `atom.file*` atoms (`truncated: true`).
      const bigFiles = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "ManyFiles", type: "atom.folder" } });
      await env.atom.kernel.transaction(async tx => {
        for (let i = 0; i < 505; i++) {
          await tx.create({
            parent_id: bigFiles.id,
            doc: {
              name: `file-${String(i).padStart(3, "0")}.txt`,
              type: "atom.file.text",
              text: "no match here",
              encoding: "utf-8",
              content_type: "text/plain",
              size: 13,
              sha256: "0".repeat(64),
            },
          });
        }
      });
      const gFilesCap = await env.callTool(env.aliceToken, sid, "grep", { pattern: "absent-needle", id: bigFiles.id });
      expect(gFilesCap.body.result.isError).toBe(false);
      expect(gFilesCap.body.result.structuredContent.trusted.truncated).toBe(true);

      // Grep Cap #3: 16 MiB total text inspected (`truncated: true`).
      const bigBytes = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "HugeBytes", type: "atom.folder" } });
      const chunk950k = "m".repeat(950 * 1024);
      await env.atom.kernel.transaction(async tx => {
        for (let i = 0; i < 18; i++) {
          await tx.create({
            parent_id: bigBytes.id,
            doc: {
              name: `big-${String(i).padStart(2, "0")}.txt`,
              type: "atom.file.text",
              text: chunk950k,
              encoding: "utf-8",
              content_type: "text/plain",
              size: chunk950k.length,
              sha256: "0".repeat(64),
            },
          });
        }
      });
      const gBytesCap = await env.callTool(env.aliceToken, sid, "grep", { pattern: "absent-needle", id: bigBytes.id });
      expect(gBytesCap.body.result.isError).toBe(false);
      expect(gBytesCap.body.result.structuredContent.trusted.truncated).toBe(true);

      // SR11 (10/s) rate limit applies to `grep` (rapid burst within 1s returns `search.too_many`).
      let sawSearchTooMany = false;
      for (let i = 0; i < 12; i++) {
        const r = await env.callTool(env.aliceToken, sid, "grep", { pattern: "x", path: "GrepRoot" });
        if (r.body.result.isError && r.body.result.structuredContent.error === "search.too_many") {
          sawSearchTooMany = true;
          break;
        }
      }
      expect(sawSearchTooMany).toBe(true);
    } finally {
      await env.atom.stop();
    }
  });

  test("MC10, AG17: MCP file tools enforce per-user 120/min (mcp.too_many) and per-agent (agent.too_fast) rate limits", async () => {
    const env = await makeEnv({ mcpRateLimit: 3, agentLimit: 3 });
    try {
      const folder = await env.atom.kernel.create({ parent_id: env.aliceDir, doc: { name: "RateBox", type: "atom.folder" } });
      await env.req("POST", "/api/v1/atoms", {
        session: env.alice,
        body: { parent_id: folder.id, doc: { name: "note.txt", type: "atom.file.text", text: "rate-check" } },
      });

      // 1. Personal token hitting MC10 `mcp.too_many` on `file_read`/`tree`:
      const aliceSid = await env.initMcp(env.aliceToken); // call 1
      const r2 = await env.callTool(env.aliceToken, aliceSid, "tree", { path: "RateBox" }); // call 2
      expect(r2.status).toBe(200);
      const r3 = await env.callTool(env.aliceToken, aliceSid, "file_read", { path: "RateBox/note.txt" }); // call 3
      expect(r3.status).toBe(200);
      const r4 = await env.callTool(env.aliceToken, aliceSid, "file_read", { path: "RateBox/note.txt" }); // call 4 -> 429 mcp.too_many
      expect(r4.status).toBe(429);
      expect(r4.body.error).toBe("mcp.too_many");
      expect(typeof r4.body.wait).toBe("number");
      expect(r4.headers.get("retry-after")).toBeTruthy();

      // 2. Agent hitting AG17 `agent.too_fast` on `file_read`/`tree` (with mcpRateLimit higher than agentLimit):
      const env2 = await makeEnv({ mcpRateLimit: 100, agentLimit: 3 });
      try {
        const box2 = await env2.atom.kernel.create({ parent_id: env2.aliceDir, doc: { name: "AgentRate", type: "atom.folder" } });
        await env2.req("POST", "/api/v1/atoms", {
          session: env2.alice,
          body: { parent_id: box2.id, doc: { name: "a.txt", type: "atom.file.text", text: "ok" } },
        });
        const ag = await env2.makeAgent(env2.alice, {
          name: "rate-agent",
          permissions: ["atom.get", "atom.list"],
          atoms: [box2.id],
        });
        const agSid = await env2.initMcp(ag.token); // call 1
        expect((await env2.callTool(ag.token, agSid, "tree", { id: box2.id })).status).toBe(200); // call 2
        expect((await env2.callTool(ag.token, agSid, "file_read", { path: "/AgentRate/a.txt" })).status).toBe(200); // call 3
        const ag4 = await env2.callTool(ag.token, agSid, "file_read", { path: "/AgentRate/a.txt" }); // call 4 -> 429 agent.too_fast
        expect(ag4.status).toBe(429);
        expect(ag4.body.error).toBe("agent.too_fast");
        expect(typeof ag4.body.wait).toBe("number");
        expect(ag4.headers.get("retry-after")).toBeTruthy();
      } finally {
        await env2.atom.stop();
      }
    } finally {
      await env.atom.stop();
    }
  }, 20_000);

  test("FL12: tree keeps proven rows up to maxVisited and drops unfinished children at the 2,000 non-visible bound", async () => {
    const env = await makeEnv();
    try {
      const k = env.atom.kernel;
      const rbac = (await k.byUrn("rbac"))!.id;
      const role = (await k.byUrn("role/owner"))!.id;
      const shared = await k.transaction(async tx => {
        const f = await tx.create({ parent_id: null, doc: { name: "TreeCutF", type: "atom.folder" } });
        const list = await tx.create({ parent_id: rbac, doc: { name: f.id, type: "atom.rbac", system: true } });
        await tx.create({ parent_id: list.id, doc: { name: env.alice.userId, type: "atom.rbac.user", role_id: role, system: true } });
        await tx.create({ parent_id: list.id, doc: { name: env.bob.userId, type: "atom.rbac.user", role_id: role, system: true } });
        const hid = async (name: string) => {
          const x = await tx.create({ parent_id: f.id, doc: { name, type: "atom" } });
          await tx.create({ parent_id: rbac, doc: { name: x.id, type: "atom.rbac", system: true } });
          return x.id;
        };
        for (let j = 0; j < 2000; j++) await hid(`0 ${String(j).padStart(4, "0")}`);
        await hid("Secret plan");
        return f.id;
      });

      const bobToken = await k.transaction(async tx =>
        (await makeToken(tx, env.bob.userId, { label: "bob-tree", permissions: ["atom.get", "atom.list"], atoms: null, days: 30 })).token,
      );
      const bobSid = await env.initMcp(bobToken);

      for (const probeName of ["Secret P", "Secret Q"]) {
        const probe = await k.create({ parent_id: shared, doc: { name: probeName, type: "atom" } });
        try {
          const res = await env.callTool(bobToken, bobSid, "tree", { id: shared, depth: 1, limit: 200 });
          expect(res.status).toBe(200);
          const payload = JSON.parse(res.body.result.content[0].text);
          expect([probeName, payload.untrusted_data.nodes.map((n: { name: string }) => n.name), payload.trusted.truncated]).toEqual([
            probeName,
            [],
            true,
          ]);
        } finally {
          await k.remove(probe.id);
        }
      }

      // Multi-folder breadth tree: a finished folder keeps its children while the unfinished sibling drops its own.
      const good = await k.create({ parent_id: env.bobDir, doc: { name: "GoodDir", type: "atom.folder" } });
      await k.create({ parent_id: good.id, doc: { name: "g1.txt", type: "atom" } });
      await k.create({ parent_id: good.id, doc: { name: "g2.txt", type: "atom" } });
      const crowdedProbe = await k.create({ parent_id: shared, doc: { name: "Secret P", type: "atom" } });
      try {
        const bobPlaceToken = await k.transaction(async tx =>
          (await makeToken(tx, env.bob.userId, { label: "bob-places", permissions: ["atom.get", "atom.list"], atoms: [good.id, shared], days: 30 })).token,
        );
        const placeSid = await env.initMcp(bobPlaceToken);
        const res = await env.callTool(bobPlaceToken, placeSid, "tree", { depth: 1, limit: 200 });
        expect(res.status).toBe(200);
        const payload = JSON.parse(res.body.result.content[0].text);
        const names = payload.untrusted_data.nodes.map((n: { name: string }) => n.name);
        expect(names).toContain("g1.txt");
        expect(names).toContain("g2.txt");
        expect(names).not.toContain("Secret P");
        expect(payload.trusted.truncated).toBe(true);
      } finally {
        await k.remove(crowdedProbe.id);
        await k.remove(good.id);
      }

      // grep on 1,001 own files with five matches in the scanned prefix keeps all five and sets truncated=true.
      const grepDir = await k.create({ parent_id: env.bobDir, doc: { name: "FlatGrep1001", type: "atom.folder" } });
      await k.transaction(async tx => {
        for (let i = 0; i < 1001; i++) {
          await tx.create({
            parent_id: grepDir.id,
            doc: {
              name: `g-${String(i).padStart(4, "0")}.txt`,
              type: "atom.file.text",
              text: "plain line",
            },
          });
        }
      });
      const prefix = await k.scanPlacesAs(env.bob.userId, grepDir.id, {
        permission: "atom.list",
        alsoPermission: "atom.get",
        order: "path",
        limit: 1000,
        maxVisited: 1000,
      });
      expect([prefix.places.length, prefix.truncated]).toEqual([1000, true]);
      for (let i = 0; i < 5; i++) {
        const p = prefix.places[i]!;
        await k.update(p.id, { doc: { name: p.name, type: p.type, text: `needle-${i}` } }, env.bob.userId);
      }
      const grepRes = await env.callTool(bobToken, bobSid, "grep", { id: grepDir.id, pattern: "needle-" });
      expect(grepRes.status).toBe(200);
      const grepPayload = JSON.parse(grepRes.body.result.content[0].text);
      expect(grepPayload.trusted.truncated).toBe(true);
      expect(grepPayload.untrusted_data.matches.length).toBe(5);
    } finally {
      await env.atom.stop();
    }
  }, 20_000);
});
