// MC3: tests for `avioos mcp [--profile <name>]` stdio-to-Streamable-HTTP bridge.
// Uses short `/tmp/av-mcp-...` homes (respecting macOS's 103-byte sun_path limit) and isolated env.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { dispatch } from "./dispatch";
import { runMcpBridge } from "./mcp";
import { addRemoteProfile, createLocalProfile, loadProfile, writeProfileToken, type ProfileEnv } from "./profiles";
import type { Log } from "../server/serve";
import { readSettings } from "../server/settings";
import { start, type Started } from "../server/start";
import { makeToken } from "../server/store/tokens";

const quietLog: Log = { info: () => {}, error: () => {} };

function makeEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, "c"),
    XDG_DATA_HOME: join(home, "d"),
    XDG_STATE_HOME: join(home, "s"),
    XDG_RUNTIME_DIR: join(home, "r"),
    AVIOOS_UPDATES: "no",
  };
}

function collectLines(stream: PassThrough): {
  lines: string[];
  waitFor(count: number, timeoutMs?: number): Promise<string[]>;
  allText(): string;
} {
  const lines: string[] = [];
  let buf = "";
  let full = "";
  const waiters: Array<{ count: number; resolve: (lines: string[]) => void }> = [];
  stream.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    full += text;
    buf += text;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      lines.push(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (lines.length >= waiters[i]!.count) {
        waiters[i]!.resolve([...lines]);
        waiters.splice(i, 1);
      }
    }
  });
  return {
    lines,
    allText: () => full,
    waitFor(count: number, timeoutMs = 4_000) {
      if (lines.length >= count) return Promise.resolve([...lines]);
      return new Promise<string[]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${count} lines (got ${lines.length}): ${full}`)), timeoutMs);
        waiters.push({
          count,
          resolve: got => {
            clearTimeout(timer);
            resolve(got);
          },
        });
      });
    },
  };
}

describe("cli: avioos mcp (MC3)", () => {
  let rootDir: string;
  let env: Record<string, string>;
  let profileEnv: ProfileEnv;
  let atom: Started;
  let token: string;
  let noteId: string;
  let localSocketPath: string;

  beforeAll(async () => {
    // Short path under /tmp to stay well below macOS's 103-byte sun_path limit.
    rootDir = mkdtempSync("/tmp/av-mcp-");
    mkdirSync(join(rootDir, "c"), { recursive: true, mode: 0o700 });
    mkdirSync(join(rootDir, "d"), { recursive: true, mode: 0o700 });
    mkdirSync(join(rootDir, "s"), { recursive: true, mode: 0o700 });
    mkdirSync(join(rootDir, "r"), { recursive: true, mode: 0o700 });
    env = makeEnv(rootDir);
    profileEnv = { env, platform: process.platform, channel: "dev" };

    const profile = await createLocalProfile(profileEnv, "local");
    localSocketPath = profile.settings.socket!;

    // Bind an ephemeral port (0) so parallel test shards never collide on DEFAULT_PORT (4280).
    atom = await start(
      readSettings({
        AVIOOS_STORE: profile.settings.store,
        AVIOOS_FILES: profile.settings.files,
        AVIOOS_KEY_FILE: profile.settings.key_file ?? undefined,
        AVIOOS_PORT: "0",
        AVIOOS_SOCKET: localSocketPath,
      }),
      quietLog,
      { mcp: { lookMs: 50, batchMs: 15, keepaliveMs: 500 } },
    );
    profile.settings.port = atom.port;
    profile.origin = `http://localhost:${atom.port}`;
    writeFileSync(profile.settingsPath, `${JSON.stringify(profile.settings, null, 2)}\n`, { mode: 0o600 });

    const k = atom.kernel;
    const rootId = (await k.byUrn("user/root"))!.id;
    const rootDirAtom = (await k.byUrn("userdir/root"))!;
    noteId = await k.transaction(
      async tx => (await tx.create({ parent_id: rootDirAtom.id, doc: { name: "İstanbul Notu 🚀", type: "atom.folder", body: "bridge hello" } }, rootId)).id,
      rootId,
    );
    token = await k.transaction(
      async tx => (await makeToken(tx, rootId, { label: "cli-mcp", permissions: ["atom.get", "atom.list", "system.get", "system.list"], atoms: null, days: 30 })).token,
    );
    writeProfileToken(profile, token);
  });

  afterAll(async () => {
    await atom.stop();
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("MC3: refuses --json with exit 2 and extra args with exit 2", async () => {
    const withJson = await dispatch(["mcp", "--json"], { env });
    expect(withJson.exitCode).toBe(2);
    expect(withJson.stdout).toBe("");
    expect(withJson.stderr).toContain("input.invalid");

    const withArg = await dispatch(["mcp", "extra"], { env });
    expect(withArg.exitCode).toBe(2);
    expect(withArg.stdout).toBe("");
  });

  test("MC3: fails eagerly with token.missing (exit 1, empty stdout) before reading stdin", async () => {
    await createLocalProfile(profileEnv, "notok");
    const res = await dispatch(["mcp", "--profile", "notok"], { env });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("token.missing");
  });

  test("MC3: bridges initialize, pipelined initialized, tools/list, atom_search, split UTF-8, resources/subscribe + live SSE, unsubscribe, oversized line, and DELETE /mcp on EOF", async () => {
    const target = loadProfile(profileEnv, "local");

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out = collectLines(stdout);
    const err = collectLines(stderr);

    const bridgePromise = runMcpBridge(target, { stdin, stdout, stderr, signals: false });
    try {
      // Pipeline initialize + notifications/initialized together (gate must hold notification until Mcp-Session-Id arrives).
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "stdio-test", version: "1" } },
        })}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );

      const [initLine] = await out.waitFor(1);
      const initReply = JSON.parse(initLine!) as { id: number; result: { protocolVersion: string } };
      expect(initReply.id).toBe(1);
      expect(initReply.result.protocolVersion).toBe("2025-11-25");
      expect(atom.mcp.sessionCount).toBe(1);

      // tools/list
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      const [, toolsLine] = await out.waitFor(2);
      const toolsReply = JSON.parse(toolsLine!) as { id: number; result: { tools: Array<{ name: string }> } };
      expect(toolsReply.result.tools.map(t => t.name).sort()).toEqual([
        "atom_backlinks",
        "atom_get",
        "atom_list_children",
        "atom_list_roots",
        "atom_related",
        "atom_search",
        "file_read",
        "grep",
        "query",
        "tree",
      ]);

      // Split multi-byte UTF-8 frame (Turkish İ + emoji 🚀) across two chunks!
      const searchBytes = Buffer.from(
        `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "atom_search", arguments: { q: "İstanbul" } } })}\n`,
        "utf8",
      );
      const splitAt = searchBytes.indexOf(0xc4) + 1; // Split right in the middle of a 2-byte UTF-8 char!
      stdin.write(searchBytes.subarray(0, splitAt));
      stdin.write(searchBytes.subarray(splitAt));

      const [, , searchLine] = await out.waitFor(3);
      const searchReply = JSON.parse(searchLine!) as {
        id: number;
        result: { isError: boolean; structuredContent: { untrusted_data: { atoms: Array<{ id: string; name: string }> } } };
      };
      expect(searchReply.result.isError).toBe(false);
      expect(searchReply.result.structuredContent.untrusted_data.atoms.some(a => a.id === noteId)).toBe(true);

      // resources/subscribe: SSE must be open BEFORE subscribe response arrives on stdout!
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "resources/subscribe", params: { uri: `atom://${noteId}` } })}\n`);
      const [, , , subLine] = await out.waitFor(4);
      expect(JSON.parse(subLine!)).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
      expect(atom.mcp.sseCount).toBe(1);

      // Trigger an edit -> receive notifications/resources/updated on stdout!
      const rootId = (await atom.kernel.byUrn("user/root"))!.id;
      await atom.kernel.transaction(async tx => {
        const cur = (await tx.get(noteId))!;
        await tx.update(noteId, { doc: { ...cur.doc, body: "bridge updated" } }, rootId);
      }, rootId);
      const [, , , , notifLine] = await out.waitFor(5);
      expect(JSON.parse(notifLine!)).toEqual({
        jsonrpc: "2.0",
        method: "notifications/resources/updated",
        params: { uri: `atom://${noteId}` },
      });

      // resources/unsubscribe -> drops active subscriptions to 0 and closes SSE (DI14).
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "resources/unsubscribe", params: { uri: `atom://${noteId}` } })}\n`);
      const [, , , , , unsubLine] = await out.waitFor(6);
      expect(JSON.parse(unsubLine!)).toEqual({ jsonrpc: "2.0", id: 5, result: {} });
      // Wait briefly for SSE abort to close server-side SSE stream cleanly (DI14).
      const deadline = Date.now() + 1_500;
      while (atom.mcp.sseCount > 0 && Date.now() < deadline) await Bun.sleep(15);
      expect(atom.mcp.sseCount).toBe(0);

      // Oversized line (> 2.5 MiB) -> returns JSON-RPC -32600 without crashing bridge and logs to stderr.
      const hugeChunk = Buffer.alloc(2.6 * 1024 * 1024, 0x61); // 'a'
      stdin.write(hugeChunk);
      stdin.write("\n");
      const [, , , , , , oversizedLine] = await out.waitFor(7);
      expect((JSON.parse(oversizedLine!) as { error: { code: number } }).error.code).toBe(-32600);
      expect(err.allText()).toContain("exceeding");
    } finally {
      stdin.end();
    }
    const exitCode = await bridgePromise;
    expect(exitCode).toBe(0);
    expect(atom.mcp.sessionCount).toBe(0);
    expect(atom.mcp.sseCount).toBe(0);

    // Every stdout line is valid JSON-RPC 2.0 (zero diagnostic leakage onto stdout).
    for (const line of out.lines) {
      const parsed = JSON.parse(line) as { jsonrpc: string };
      expect(parsed.jsonrpc).toBe("2.0");
    }
  });

  test("MC3: unix: remote profile omits Origin and speaks cleanly to Atom /mcp; plain http:// remote rejected", async () => {
    const tokFile = join(rootDir, "remote.tok");
    writeFileSync(tokFile, `${token}\n`, { mode: 0o600 });

    // Plain http:// remote profile is refused by addRemoteProfile.
    expect(() => addRemoteProfile(profileEnv, "badhttp", `http://127.0.0.1:${atom.port}`, token)).toThrow();

    // unix: remote profile pointing at our Atom's socket works over `avioos mcp` (no Origin header!).
    const remoteUnix = addRemoteProfile(profileEnv, "tunnel", `unix:${localSocketPath}`, token);
    // Patch remote.json host to match our dynamic port so Host check passes even when 4280 is busy.
    writeFileSync(remoteUnix.configPath, JSON.stringify({ origin: `unix:${localSocketPath}`, host: `localhost:${atom.port}` }), { mode: 0o600 });
    const reloaded = loadProfile(profileEnv, "tunnel");

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out = collectLines(stdout);

    const bridge = runMcpBridge(reloaded, { stdin, stdout, stderr, signals: false });
    try {
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "unix-remote", version: "1" } },
        })}\n`,
      );
      const [line] = await out.waitFor(1);
      expect((JSON.parse(line!) as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2025-11-25");
    } finally {
      stdin.end();
    }
    expect(await bridge).toBe(0);
    expect(atom.mcp.sessionCount).toBe(0);
  });

  test("MC3: handles stdout backpressure (drain) and exits cleanly (0) on EPIPE", async () => {
    const target = loadProfile(profileEnv, "local");

    // 1. Backpressure (`highWaterMark: 1` forces `stdout.write` -> `false` and `drain`).
    const stdin1 = new PassThrough();
    const chunks: string[] = [];
    const slowOut = new Writable({
      highWaterMark: 1,
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString("utf8"));
        setTimeout(cb, 10);
      },
    });
    const bridge1 = runMcpBridge(target, { stdin: stdin1, stdout: slowOut, stderr: new PassThrough(), signals: false });
    stdin1.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "bp", version: "1" } },
      })}\n`,
    );
    stdin1.end();
    expect(await bridge1).toBe(0);
    expect(chunks.join("")).toContain('"protocolVersion":"2025-11-25"');

    // 2. EPIPE on stdout exits cleanly with code 0 without hanging.
    const stdin2 = new PassThrough();
    const epipeOut = new Writable({
      write(_chunk, _enc, cb) {
        const err = new Error("broken pipe") as NodeJS.ErrnoException;
        err.code = "EPIPE";
        cb(err);
      },
    });
    const bridge2 = runMcpBridge(target, { stdin: stdin2, stdout: epipeOut, stderr: new PassThrough(), signals: false });
    stdin2.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "epipe", version: "1" } },
      })}\n`,
    );
    expect(await bridge2).toBe(0);
    stdin2.end();
    expect(atom.mcp.sessionCount).toBe(0);
  });

  test("MC3 (#191): transparently re-initializes and retries once after idle session expires (404), coalesces concurrent calls, restores subscriptions, and still fails on 401 token revocation", async () => {
    let clock = Date.now();
    const expProfile = await createLocalProfile(profileEnv, "expire");
    const expAtom = await start(
      readSettings({
        AVIOOS_STORE: expProfile.settings.store,
        AVIOOS_FILES: expProfile.settings.files,
        AVIOOS_KEY_FILE: expProfile.settings.key_file ?? undefined,
        AVIOOS_PORT: "0",
        AVIOOS_SOCKET: expProfile.settings.socket!,
      }),
      quietLog,
      { mcp: { now: () => clock, idleSessionMs: 1_000, lookMs: 40, batchMs: 15, keepaliveMs: 500 } },
    );
    try {
      expProfile.settings.port = expAtom.port;
      expProfile.origin = `http://localhost:${expAtom.port}`;
      writeFileSync(expProfile.settingsPath, `${JSON.stringify(expProfile.settings, null, 2)}\n`, { mode: 0o600 });

      const k = expAtom.kernel;
      const rootId = (await k.byUrn("user/root"))!.id;
      const rootDirAtom = (await k.byUrn("userdir/root"))!;
      const expNoteId = await k.transaction(
        async tx => (await tx.create({ parent_id: rootDirAtom.id, doc: { name: "Idle Note", type: "atom.folder", body: "v1" } }, rootId)).id,
        rootId,
      );
      const minted = await k.transaction(async tx =>
        makeToken(tx, rootId, { label: "idle-mcp", permissions: ["atom.get", "atom.list"], atoms: null, days: 30 }),
      );
      writeProfileToken(expProfile, minted.token);
      const reloaded = loadProfile(profileEnv, "expire");

      // 1. Single call + concurrent calls recover transparently after idle expiry (no 404/400 on stdout).
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const out = collectLines(stdout);
      const err = collectLines(stderr);
      const bridge = runMcpBridge(reloaded, { stdin, stdout, stderr, signals: false });
      try {
        stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "idle-test", version: "1" } },
          })}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        await out.waitFor(1);
        expect(expAtom.mcp.sessionCount).toBe(1);

        // First tool call succeeds normally.
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "atom_get", arguments: { id: expNoteId } } })}\n`);
        const [, call1Line] = await out.waitFor(2);
        expect((JSON.parse(call1Line!) as { result: { isError: boolean } }).result.isError).toBe(false);

        // Advance past idleSessionMs -> next call hits 404, bridge re-initializes and retries once transparently!
        clock += 5_000;
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "atom_get", arguments: { id: expNoteId } } })}\n`);
        const [, , call2Line] = await out.waitFor(3);
        const call2 = JSON.parse(call2Line!) as { id: number; error?: unknown; result?: { isError: boolean; structuredContent: { untrusted_data: { atom: { doc: { body: string } } } } } };
        expect(call2.error).toBeUndefined();
        expect(call2.result?.isError).toBe(false);
        expect(call2.result?.structuredContent.untrusted_data.atom.doc.body).toBe("v1");
        expect(expAtom.mcp.sessionCount).toBe(1);

        // Expire again and fire two concurrent tool calls -> single-flight re-init serves both without spawning 2 sessions.
        clock += 5_000;
        stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "atom_get", arguments: { id: expNoteId } } })}\n` +
            `${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "atom_list_roots", arguments: {} } })}\n`,
        );
        const lines5 = await out.waitFor(5);
        const replies = lines5.slice(3, 5).map(l => JSON.parse(l) as { id: number; error?: unknown; result?: { isError: boolean } });
        expect(replies.map(r => r.id).sort()).toEqual([4, 5]);
        expect(replies.every(r => r.error === undefined && r.result?.isError === false)).toBe(true);
        expect(expAtom.mcp.sessionCount).toBe(1);
        expect(err.allText()).toContain("re-initialized");

        // Now revoke the token -> server rejects with 401, bridge emits JSON-RPC -32001 and exits 1.
        await k.transaction(async tx => {
          const tokAtom = (await tx.get(minted.atom.id))!;
          await tx.update(minted.atom.id, { doc: { ...tokAtom.doc, ended: new Date(clock - 1_000).toISOString() } }, rootId);
        }, rootId);
        clock += 5_000;
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "atom_get", arguments: { id: expNoteId } } })}\n`);
        const lines6 = await out.waitFor(6);
        const authErr = JSON.parse(lines6[5]!) as { id: number; error?: { code: number } };
        expect(authErr.id).toBe(6);
        expect(authErr.error?.code).toBe(-32001);
      } finally {
        stdin.end();
      }
      expect(await bridge).toBe(1);

      // 2. Active subscription restoration across a server restart (404 on SSE & POST):
      const restartTok = await k.transaction(async tx =>
        (await makeToken(tx, rootId, { label: "restart-mcp", permissions: ["atom.get", "atom.list"], atoms: null, days: 30 })).token,
      );
      writeProfileToken(expProfile, restartTok);
      const reloaded2 = loadProfile(profileEnv, "expire");
      const stdin2 = new PassThrough();
      const stdout2 = new PassThrough();
      const stderr2 = new PassThrough();
      const out2 = collectLines(stdout2);
      const bridge2 = runMcpBridge(reloaded2, { stdin: stdin2, stdout: stdout2, stderr: stderr2, signals: false });
      let restartedAtom: Started | null = null;
      try {
        stdin2.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "sub-restore", version: "1" } },
          })}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        await out2.waitFor(1);
        stdin2.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/subscribe", params: { uri: `atom://${expNoteId}` } })}\n`);
        await out2.waitFor(2);
        expect(expAtom.mcp.sseCount).toBe(1);

        // Restart the Atom server on the exact same store, port, and socket (all in-memory MCP sessions are now gone -> 404!).
        const samePort = String(expAtom.port);
        await expAtom.stop();
        restartedAtom = await start(
          readSettings({
            AVIOOS_STORE: expProfile.settings.store,
            AVIOOS_FILES: expProfile.settings.files,
            AVIOOS_KEY_FILE: expProfile.settings.key_file ?? undefined,
            AVIOOS_PORT: samePort,
            AVIOOS_SOCKET: expProfile.settings.socket!,
          }),
          quietLog,
          { mcp: { lookMs: 40, batchMs: 15, keepaliveMs: 500 } },
        );

        // Send a tool call after restart -> hits 404, transparently re-initializes AND re-subscribes `expNoteId` + reopens SSE!
        stdin2.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "atom_get", arguments: { id: expNoteId } } })}\n`);
        const linesAfterRestart = await out2.waitFor(3);
        expect((JSON.parse(linesAfterRestart[2]!) as { result?: { isError: boolean } }).result?.isError).toBe(false);
        const sseReadyDeadline = Date.now() + 2_000;
        while (restartedAtom.mcp.sseCount < 1 && Date.now() < sseReadyDeadline) await Bun.sleep(15);
        expect(restartedAtom.mcp.sseCount).toBe(1);

        // Edit the subscribed atom on the restarted server -> live notification arrives on stdout!
        const rk = restartedAtom.kernel;
        const rRoot = (await rk.byUrn("user/root"))!.id;
        await rk.transaction(async tx => {
          const cur = (await tx.get(expNoteId))!;
          await tx.update(expNoteId, { doc: { ...cur.doc, body: "v2-after-restart" } }, rRoot);
        }, rRoot);
        const linesWithNotif = await out2.waitFor(4);
        expect(JSON.parse(linesWithNotif[3]!)).toEqual({
          jsonrpc: "2.0",
          method: "notifications/resources/updated",
          params: { uri: `atom://${expNoteId}` },
        });
      } finally {
        stdin2.end();
        await bridge2;
        if (restartedAtom !== null) await restartedAtom.stop();
      }

      // 3. Bounded retry (strictly 1 retry on persistent 404, zero loop) and 401 specifically during reinitializeSession:
      for (const mode of ["double-404", "reinit-401"] as const) {
        const mockSock = join(rootDir, `mock-${mode}.sock`);
        let initCalls = 0;
        let toolCalls = 0;
        const mockSrv = Bun.serve({
          unix: mockSock,
          async fetch(req) {
            if (req.method === "DELETE") return new Response(null, { status: 204 });
            const body = (await req.json()) as { id?: unknown; method?: string };
            if (body.method === "initialize") {
              initCalls++;
              if (mode === "reinit-401" && initCalls === 2) {
                return new Response(JSON.stringify({ error: "token.ended" }), {
                  status: 401,
                  headers: { "content-type": "application/json", "x-atom-agent": "stopped" },
                });
              }
              return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }), {
                status: 200,
                headers: { "content-type": "application/json", "mcp-session-id": `sid-${initCalls}` },
              });
            }
            if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
            toolCalls++;
            return new Response(JSON.stringify({ error: "mcp.session_unknown" }), { status: 404 });
          },
        });
        try {
          const mockProf = addRemoteProfile(profileEnv, `mock-${mode}`, `unix:${mockSock}`, token);
          const stdinM = new PassThrough();
          const stdoutM = new PassThrough();
          const stderrM = new PassThrough();
          const outM = collectLines(stdoutM);
          const bridgeM = runMcpBridge(loadProfile(profileEnv, mockProf.name), { stdin: stdinM, stdout: stdoutM, stderr: stderrM, signals: false });
          try {
            stdinM.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: mode, version: "1" } } })}\n` +
                `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
            );
            await outM.waitFor(1);
            stdinM.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "atom_list_roots", arguments: {} } })}\n`);
            const linesM = await outM.waitFor(2);
            const errReply = JSON.parse(linesM[1]!) as { id: number; error?: { code: number; message: string; data?: Record<string, unknown> } };
            expect(errReply.id).toBe(2);
            if (mode === "double-404") {
              expect(errReply.error?.code).toBe(-32000);
              expect(errReply.error?.message).toBe("HTTP 404 mcp.session_unknown");
              expect(errReply.error?.data).toEqual({ status: 404, error: "mcp.session_unknown" });
              expect(initCalls).toBe(2); // initial + 1 re-init, never loops!
              expect(toolCalls).toBe(2); // original + 1 retry, never loops!
            } else {
              expect(errReply.error?.code).toBe(-32001);
              expect(initCalls).toBe(2);
              expect(toolCalls).toBe(1); // stopped immediately on re-init 401 without retrying tool call!
            }
          } finally {
            stdinM.end();
          }
          expect(await bridgeM).toBe(mode === "double-404" ? 0 : 1);
        } finally {
          mockSrv.stop(true);
        }
      }
    } finally {
      await expAtom.stop().catch(() => {});
    }
  });

  test("MC3 (#297): hands on error, wait, and Retry-After on HTTP 429 (direct POST, header-only, and during session re-init)", async () => {
    const mockSock = join(rootDir, "mock-429.sock");
    let initCalls = 0;
    const mockSrv = Bun.serve({
      unix: mockSock,
      async fetch(req) {
        if (req.method === "DELETE") return new Response(null, { status: 204 });
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          initCalls++;
          if (initCalls === 2) {
            return new Response(JSON.stringify({ error: "agent.too_fast", wait: 42 }), {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "42" },
            });
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "sid-429-test" },
          });
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.id === 2) {
          return new Response(JSON.stringify({ error: "mcp.too_many", wait: 17 }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "17" },
          });
        }
        if (body.id === 3) {
          return new Response("slow down", {
            status: 429,
            headers: { "content-type": "text/plain", "retry-after": "9" },
          });
        }
        if (body.id === 5) {
          // Oversized non-JSON 429 body (> 16 KiB) must be bounded while preserving Retry-After.
          return new Response("x".repeat(64 * 1024), {
            status: 429,
            headers: { "content-type": "text/plain", "retry-after": "5" },
          });
        }
        if (body.id === 6) {
          // Empty body with C1 CSI (\u009b) and BiDi RLO (\u202e) in statusText must be sanitized in stderr!
          return new Response(null, {
            status: 429,
            statusText: "\u009b31mRED\u202eSPOOF",
            headers: { "retry-after": "3" },
          });
        }
        if (body.id === 7) {
          // 200 OK answer larger than 2.5 MiB (3 MiB payload) must arrive whole on stdout, never truncated!
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 7, result: { blob: "a".repeat(3 * 1024 * 1024) } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // id === 4: 404 triggers re-init, which hits 429 agent.too_fast wait 42 — must NOT be masked as HTTP 404!
        return new Response(JSON.stringify({ error: "mcp.session_unknown" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      },
    });
    try {
      const mockProf = addRemoteProfile(profileEnv, "mock-429", `unix:${mockSock}`, token);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let stderrText = "";
      stderr.on("data", chunk => {
        stderrText += chunk.toString("utf8");
      });
      const out = collectLines(stdout);
      const bridge = runMcpBridge(loadProfile(profileEnv, mockProf.name), { stdin, stdout, stderr, signals: false });
      try {
        stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "rate-test", version: "1" } } })}\n` +
            `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        await out.waitFor(1);

        // 1. Direct 429 with JSON { error, wait } + Retry-After:
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
        // 2. Direct 429 with Retry-After header only (non-JSON body):
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`);
        // 3. 404 -> re-init -> 429 agent.too_fast wait 42:
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })}\n`);
        // 4. Oversized error body (> 16 KiB) and C1/BiDi statusText sanitization:
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" })}\n`);
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" })}\n`);
        // 5. Large 200 OK response (> 3 MiB) arrives whole as valid JSON (never cut):
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })}\n`);

        const lines = await out.waitFor(7);
        const byId = new Map<number, { id: number; result?: { blob?: string }; error?: { code: number; message: string; data?: Record<string, unknown> } }>();
        for (const line of lines.slice(1)) {
          const parsed = JSON.parse(line) as { id: number; result?: { blob?: string }; error?: { code: number; message: string; data?: Record<string, unknown> } };
          byId.set(parsed.id, parsed);
        }

        expect(byId.get(2)?.error).toEqual({
          code: -32000,
          message: "HTTP 429 mcp.too_many: wait 17s",
          data: { status: 429, error: "mcp.too_many", wait: 17, retry_after: 17 },
        });
        expect(byId.get(3)?.error).toEqual({
          code: -32000,
          message: "HTTP 429: wait 9s",
          data: { status: 429, wait: 9, retry_after: 9 },
        });
        expect(byId.get(4)?.error).toEqual({
          code: -32000,
          message: "HTTP 429 agent.too_fast: wait 42s",
          data: { status: 429, error: "agent.too_fast", wait: 42, retry_after: 42 },
        });
        expect(byId.get(5)?.error).toEqual({
          code: -32000,
          message: "HTTP 429: wait 5s",
          data: { status: 429, wait: 5, retry_after: 5 },
        });
        expect(byId.get(6)?.error).toEqual({
          code: -32000,
          message: "HTTP 429: wait 3s",
          data: { status: 429, wait: 3, retry_after: 3 },
        });
        expect(byId.get(7)?.result?.blob?.length).toBe(3 * 1024 * 1024);
        expect(stderrText).toContain("HTTP 429 mcp.too_many: wait 17s");
        expect(stderrText).toContain("HTTP 429 agent.too_fast: wait 42s");
        expect(stderrText).not.toContain("\u009b");
        expect(stderrText).not.toContain("\u202e");
      } finally {
        stdin.end();
      }
      expect(await bridge).toBe(0);
    } finally {
      mockSrv.stop(true);
    }
  });

  test("MC3 (#297): GET /mcp SSE 429 honors Retry-After backoff (clamped 1-60s) and logs Retry-After on stderr", async () => {
    const mockSock = join(rootDir, "mock-sse-429.sock");
    const sseTimestamps: number[] = [];
    let sseCalls = 0;
    const mockSrv = Bun.serve({
      unix: mockSock,
      async fetch(req) {
        if (req.method === "DELETE") return new Response(null, { status: 204 });
        if (req.method === "GET") {
          sseCalls++;
          sseTimestamps.push(Date.now());
          if (sseCalls === 1) {
            return new Response(JSON.stringify({ error: "mcp.too_many", wait: 1 }), {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "1" },
            });
          }
          if (sseCalls === 2) {
            return new Response(JSON.stringify({ error: "mcp.too_many", wait: 999 }), {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "999" },
            });
          }
          return new Response(": ok\n\n", {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "sid-sse-429" },
          });
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    try {
      const mockProf = addRemoteProfile(profileEnv, "mock-sse-429", `unix:${mockSock}`, token);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let stderrText = "";
      stderr.on("data", chunk => {
        stderrText += chunk.toString("utf8");
      });
      const out = collectLines(stdout);
      const bridge = runMcpBridge(loadProfile(profileEnv, mockProf.name), { stdin, stdout, stderr, signals: false });
      try {
        stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "sse-429", version: "1" } } })}\n` +
            `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        await out.waitFor(1);
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/subscribe", params: { uri: "atom://test-sse-429" } })}\n`);
        await out.waitFor(2);
        // Wait for the 2nd SSE attempt (after the 1s Retry-After backoff from call 1).
        const deadline = Date.now() + 3_000;
        while (sseCalls < 2 && Date.now() < deadline) await Bun.sleep(25);
        expect(sseCalls).toBe(2);
        expect(sseTimestamps[1]! - sseTimestamps[0]!).toBeGreaterThanOrEqual(850);
        // Wait briefly for the 2nd call's stderr line (Retry-After: 999 clamped to 60s), then shut down cleanly without waiting 60s.
        const logDeadline = Date.now() + 1_000;
        while (!stderrText.includes("Retry-After: 60s") && Date.now() < logDeadline) await Bun.sleep(20);
        expect(stderrText).toContain("SSE stream refused (HTTP 429, Retry-After: 1s)");
        expect(stderrText).toContain("SSE stream refused (HTTP 429, Retry-After: 60s)");
      } finally {
        stdin.end();
      }
      expect(await bridge).toBe(0);
    } finally {
      mockSrv.stop(true);
    }
  });
});
