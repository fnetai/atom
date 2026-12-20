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
      expect(toolsReply.result.tools.map(t => t.name).sort()).toEqual(["atom_get", "atom_list_children", "atom_list_roots", "atom_search"]);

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
});
