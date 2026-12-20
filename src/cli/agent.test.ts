// AG6, AG16: tests for `avioos agent create`, `avioos agent connect`, and `avioos mcp --agent`.
// Covers socket-only browser approval key delivery, 0600 key storage named by agent id,
// host settings output (never printing keys, never writing host files), AG6 warnings,
// unknown name, wrong key-file permissions / symlinks, and stopped agent (`agent.stopped`).

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Log } from "../server/serve";
import { readSettings } from "../server/settings";
import { start, type Started } from "../server/start";
import { hashOf, keepPassword } from "../server/store/passwords";
import { agentKeyPath, agentsDir } from "./agent";
import { dispatch } from "./dispatch";
import { runMcpBridge } from "./mcp";
import { createLocalProfile, type LocalProfile, type ProfileEnv } from "./profiles";
import { CLI_WORDS } from "./words";

const quietLog: Log = { info: () => {}, error: () => {} };
const OWNER_PASSWORD = "owner-agent-password-123";

function makeEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, "c"),
    XDG_DATA_HOME: join(home, "d"),
    XDG_STATE_HOME: join(home, "s"),
    XDG_RUNTIME_DIR: join(home, "r"),
    AVIOOS_UPDATES: "no",
    DISPLAY: ":0",
  };
}

function collectStream(stream: PassThrough): {
  lines: string[];
  allText: () => string;
  waitFor: (count: number, timeoutMs?: number) => Promise<string[]>;
} {
  const lines: string[] = [];
  let buf = "";
  let full = "";
  const waiters: Array<{ count: number; resolve: (l: string[]) => void }> = [];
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
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${count} lines; got ${lines.length}: ${full}`)), timeoutMs);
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

async function bootLocalProfile(profileName = "default"): Promise<{
  home: string;
  env: Record<string, string>;
  profile: LocalProfile;
  atom: Started;
  cookie: string;
  guard: string;
  ownerId: string;
  noteId: string;
  cleanup: () => Promise<void>;
}> {
  // Short path under /tmp for macOS 103-byte sun_path limit.
  const home = mkdtempSync("/tmp/av-ag-");
  for (const sub of ["c", "d", "s", "r"]) mkdirSync(join(home, sub), { recursive: true, mode: 0o700 });
  const env = makeEnv(home);
  const profileEnv: ProfileEnv = { env, platform: "linux", channel: "dev" };
  const profile = await createLocalProfile(profileEnv, profileName);
  // Bind an ephemeral port (0) so parallel test shards never collide on DEFAULT_PORT (4280).
  const atom = await start(
    readSettings({
      AVIOOS_STORE: profile.settings.store,
      AVIOOS_FILES: profile.settings.files,
      AVIOOS_KEY_FILE: profile.settings.key_file ?? undefined,
      AVIOOS_PORT: "0",
      AVIOOS_SOCKET: profile.settings.socket,
    }),
    quietLog,
    { mcp: { lookMs: 50, batchMs: 15, keepaliveMs: 500 } },
  );
  profile.settings.port = atom.port;
  profile.origin = `http://localhost:${atom.port}`;
  writeFileSync(profile.settingsPath, `${JSON.stringify(profile.settings, null, 2)}\n`, { mode: 0o600 });

  // Create an owner user with password + userdir + a note atom inside it.
  const k = atom.kernel;
  const users = (await k.byUrn("users"))!;
  const hash = await hashOf(atom.key, OWNER_PASSWORD);
  const { ownerId, noteId } = await k.transaction(async tx => {
    const user = await tx.create({ parent_id: users.id, doc: { name: "Ada", type: "atom.user" } });
    await keepPassword(tx, user.id, hash);
    const userdirs = (await tx.byUrn("userdirs"))!;
    const ud = await tx.create({ parent_id: userdirs.id, doc: { name: user.id, type: "atom.user.directory" }, urn: "userdir/Ada" });
    const rbac = (await tx.byUrn("rbac"))!;
    const ownerRole = (await tx.byUrn("role/owner"))!;
    const list = await tx.create({ parent_id: rbac.id, doc: { name: ud.id, type: "atom.rbac" } });
    await tx.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: ownerRole.id } });
    const note = await tx.create({ parent_id: ud.id, doc: { name: "Project Notes", type: "atom.folder", body: "hello agent" } }, user.id);
    return { ownerId: user.id, noteId: note.id };
  });

  // Sign in over HTTP to obtain session cookie + guard (simulating the user's browser session).
  const loginRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/sign-in/password`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Ada", password: OWNER_PASSWORD }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;
  const guard = ((await loginRes.json()) as { guard: string }).guard;

  return {
    home,
    env,
    profile,
    atom,
    cookie,
    guard,
    ownerId,
    noteId,
    cleanup: async () => {
      await atom.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("cli: avioos agent create|connect and avioos mcp --agent (AG6, AG16)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  test("AG6 AG16: agent create via browser approval saves 0600 key named by agent id, connect prints host JSON without key, and mcp --agent bridges stdio", async () => {
    const boot = await bootLocalProfile("default");
    cleanups.push(boot.cleanup);

    let approvalLink = "";
    let approvalCode = "";
    const approveInBackground = async () => {
      const deadline = Date.now() + 5_000;
      while ((approvalLink === "" || approvalCode === "") && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      const id = approvalLink.split("#")[1]!;
      expect(id).toBeTruthy();
      const allowRes = await fetch(`http://127.0.0.1:${boot.atom.port}/api/v1/approvals/${id}/allow`, {
        method: "POST",
        headers: {
          host: `localhost:${boot.atom.port}`,
          origin: boot.atom.origin,
          cookie: boot.cookie,
          "x-atom-guard": boot.guard,
          "content-type": "application/json",
        },
        body: JSON.stringify({ verify: approvalCode, current: OWNER_PASSWORD }),
      });
      expect(allowRes.status).toBe(200);
    };

    const approvePromise = approveInBackground();
    const created = await dispatch(
      ["agent", "create", "Code Agent", "--description", "Helps with notes", "--permissions", "atom.get,atom.list,atom.create"],
      {
        env: boot.env,
        platform: "linux",
        stdoutIsTTY: true,
        stderrIsTTY: true,
        pollIntervalMs: 10,
        onNotice: text => {
          const codeMatch = text.match(/([A-Z2-9]{4}-[A-Z2-9]{4})/);
          if (codeMatch) approvalCode = codeMatch[1]!;
          const urlMatch = text.match(/https?:\/\/\S+#\S+/);
          if (urlMatch) approvalLink = urlMatch[0]!;
        },
      },
    );
    await approvePromise;

    expect(created.exitCode).toBe(0);
    expect(created.stdout).toContain('Created agent "Code Agent" for Ada and saved its key.');
    expect(created.stdout).toContain('avioos agent connect "Code Agent"');
    // AG6 warning printed on local profile!
    expect(created.stdout).toContain(CLI_WORDS.agentHostWarning);
    // Raw key MUST NEVER appear in stdout or stderr!
    expect(created.stdout).not.toContain("atom_");
    expect(created.stderr).not.toContain("atom_");

    // Verify stored key file is mode 0600 and named by the agent's id inside `<profile>/agents/`.
    const indexRaw = JSON.parse(readFileSync(join(agentsDir(boot.profile), "index.json"), "utf8")) as {
      agents: Record<string, { id: string; name: string }>;
    };
    const agentId = indexRaw.agents["Code Agent"]!.id;
    expect(agentId).toBeTruthy();
    const keyFile = agentKeyPath(boot.profile, agentId);
    expect(existsSync(keyFile)).toBe(true);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    const savedKey = readFileSync(keyFile, "utf8").trim();
    expect(savedKey).toStartWith("atom_");
    expect(created.stdout).not.toContain(savedKey);

    // Snapshot home directory before `agent connect` to verify it NEVER writes another program's files.
    const beforeHomeEntries = readdirSync(boot.home).sort();

    // `avioos agent connect` — default (`generic`), `claude-desktop`, `claude-code`, and `--json`.
    const connGeneric = await dispatch(["agent", "connect", "Code Agent"], { env: boot.env, platform: "linux" });
    expect(connGeneric.exitCode).toBe(0);
    expect(connGeneric.stdout).toContain('"mcpServers"');
    expect(connGeneric.stdout).toContain('"command": "avioos"');
    expect(connGeneric.stdout).toContain('"mcp"');
    expect(connGeneric.stdout).toContain('"--agent"');
    expect(connGeneric.stdout).toContain('"Code Agent"');
    expect(connGeneric.stdout).toContain(CLI_WORDS.agentHostWarning);
    expect(connGeneric.stdout).not.toContain(savedKey);
    expect(connGeneric.stdout).not.toContain("atom_");

    const connClaudeCode = await dispatch(["agent", "connect", "Code Agent", "--host", "claude-code", "--json"], { env: boot.env, platform: "linux" });
    expect(connClaudeCode.exitCode).toBe(0);
    const parsedCc = JSON.parse(connClaudeCode.stdout) as {
      host: string;
      agent: string;
      config: { mcpServers: { avioos: { type: string; command: string; args: string[] } } };
      warning: string;
    };
    expect(parsedCc.host).toBe("claude-code");
    expect(parsedCc.agent).toBe("Code Agent");
    expect(parsedCc.config.mcpServers.avioos).toEqual({
      type: "stdio",
      command: "avioos",
      args: ["mcp", "--agent", "Code Agent"],
    });
    expect(parsedCc.warning).toBe(CLI_WORDS.agentHostWarning);
    expect(connClaudeCode.stdout).not.toContain(savedKey);

    const connClaudeDesktop = await dispatch(["agent", "connect", "Code Agent", "--host", "claude-desktop", "--json"], { env: boot.env, platform: "linux" });
    expect(connClaudeDesktop.exitCode).toBe(0);
    const parsedCd = JSON.parse(connClaudeDesktop.stdout) as {
      config: { mcpServers: { avioos: { command: string; args: string[] } } };
    };
    expect(parsedCd.config.mcpServers.avioos).toEqual({
      command: "avioos",
      args: ["mcp", "--agent", "Code Agent"],
    });

    // Unknown `--host` -> exit 2 (`input.invalid`).
    const badHost = await dispatch(["agent", "connect", "Code Agent", "--host", "unknown-host"], { env: boot.env, platform: "linux" });
    expect(badHost.exitCode).toBe(2);
    expect(badHost.stderr).toContain("input.invalid");

    // Verify no extra host files were written anywhere in HOME.
    expect(readdirSync(boot.home).sort()).toEqual(beforeHomeEntries);

    // `avioos mcp --agent "Code Agent"` bridges stdio JSON-RPC to `/mcp` using the agent's key!
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out = collectStream(stdout);
    const err = collectStream(stderr);

    const bridgePromise = runMcpBridge(boot.profile, {
      platform: process.platform,
      agent: "Code Agent",
      stdin,
      stdout,
      stderr,
      signals: false,
    });

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "host", version: "1" } },
      })}\n`,
    );
    await out.waitFor(1);
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "atom_create", arguments: { parent_id: boot.noteId, doc: { name: "Created by Agent", type: "atom" } } },
      })}\n`,
    );
    await out.waitFor(2);
    stdin.end();
    const bridgeExit = await bridgePromise;
    expect(bridgeExit).toBe(0);
    // AG6 warning went to stderr, NEVER stdout!
    expect(err.allText()).toContain(CLI_WORDS.agentHostWarning);
    expect(out.allText()).not.toContain(CLI_WORDS.agentHostWarning);
    expect(out.allText()).not.toContain(savedKey);

    const createReply = JSON.parse(out.lines[1]!) as { result?: { isError?: boolean } };
    expect(createReply.result?.isError).toBeFalsy();
    const createdAtom = await boot.atom.kernel.child(boot.noteId, "Created by Agent");
    expect(createdAtom).not.toBeNull();
    expect(createdAtom!.created_by).toBe(boot.ownerId);
    expect(createdAtom!.created_via).toBe(agentId);
  });

  test("AG16 failures: unknown name, wrong key-file permissions / symlink, and stopped agent (agent.stopped)", async () => {
    const boot = await bootLocalProfile("work");
    cleanups.push(boot.cleanup);

    // 1) Unknown agent name: clear plain-English sentence + non-zero exit (1) for BOTH connect & mcp --agent.
    const unknownConnect = await dispatch(["--profile", "work", "agent", "connect", "ghost"], { env: boot.env, platform: "linux" });
    expect(unknownConnect.exitCode).toBe(1);
    expect(unknownConnect.stderr).toContain('No agent named "ghost" is saved for this profile.');

    const unknownMcp = await dispatch(["--profile", "work", "mcp", "--agent", "ghost"], { env: boot.env, platform: "linux" });
    expect(unknownMcp.exitCode).toBe(1);
    expect(unknownMcp.stdout).toBe("");
    expect(unknownMcp.stderr).toContain('No agent named "ghost" is saved for this profile.');

    // Create a real agent via approval so we can test permission errors & stopped state.
    let approvalLink = "";
    let approvalCode = "";
    const approveBg = async () => {
      const deadline = Date.now() + 5_000;
      while ((approvalLink === "" || approvalCode === "") && Date.now() < deadline) await Bun.sleep(10);
      const id = approvalLink.split("#")[1]!;
      const res = await fetch(`http://127.0.0.1:${boot.atom.port}/api/v1/approvals/${id}/allow`, {
        method: "POST",
        headers: {
          host: `localhost:${boot.atom.port}`,
          origin: boot.atom.origin,
          cookie: boot.cookie,
          "x-atom-guard": boot.guard,
          "content-type": "application/json",
        },
        body: JSON.stringify({ verify: approvalCode, current: OWNER_PASSWORD }),
      });
      expect(res.status).toBe(200);
    };
    const p = approveBg();
    const res = await dispatch(["--profile", "work", "agent", "create", "Reviewer", "--json"], {
      env: boot.env,
      platform: "linux",
      stdoutIsTTY: true,
      stderrIsTTY: true,
      pollIntervalMs: 10,
      onNotice: text => {
        const cm = text.match(/([A-Z2-9]{4}-[A-Z2-9]{4})/);
        if (cm) approvalCode = cm[1]!;
        const um = text.match(/https?:\/\/\S+#\S+/);
        if (um) approvalLink = um[0]!;
      },
    });
    await p;
    expect(res.exitCode).toBe(0);
    const createdJson = JSON.parse(res.stdout) as { agent: { id: string; name: string }; warning: string };
    expect("token" in createdJson).toBe(false);
    expect(createdJson.warning).toBe(CLI_WORDS.agentHostWarning);
    const agentId = createdJson.agent.id;
    const keyFile = agentKeyPath(boot.profile, agentId);

    // Non-default profile includes `--profile work` in `agent connect` args!
    const connWork = await dispatch(["--profile", "work", "agent", "connect", "Reviewer", "--json"], { env: boot.env, platform: "linux" });
    expect(connWork.exitCode).toBe(0);
    const workCfg = JSON.parse(connWork.stdout) as { config: { mcpServers: { avioos: { args: string[] } } } };
    expect(workCfg.config.mcpServers.avioos.args).toEqual(["--profile", "work", "mcp", "--agent", "Reviewer"]);

    // 2) Key file with wrong permissions (0644): refused as `key.ts` does!
    chmodSync(keyFile, 0o644);
    const badPermConnect = await dispatch(["--profile", "work", "agent", "connect", "Reviewer"], { env: boot.env, platform: "linux" });
    expect(badPermConnect.exitCode).toBe(1);
    expect(badPermConnect.stderr).toContain("can be read or written by others than its owner");

    const badPermMcp = await dispatch(["--profile", "work", "mcp", "--agent", "Reviewer"], { env: boot.env, platform: "linux" });
    expect(badPermMcp.exitCode).toBe(1);
    expect(badPermMcp.stdout).toBe("");
    expect(badPermMcp.stderr).toContain("can be read or written by others than its owner");

    // Restore 0600, then test symlink refusal.
    const keyContent = readFileSync(keyFile, "utf8");
    const decoy = join(boot.home, "decoy-key");
    await Bun.write(decoy, keyContent);
    chmodSync(decoy, 0o600);
    unlinkSync(keyFile);
    symlinkSync(decoy, keyFile);

    const symConnect = await dispatch(["--profile", "work", "agent", "connect", "Reviewer"], { env: boot.env, platform: "linux" });
    expect(symConnect.exitCode).toBe(1);
    expect(symConnect.stderr).toContain("not a regular file");

    // Restore real 0600 key file.
    unlinkSync(keyFile);
    await Bun.write(keyFile, keyContent);
    chmodSync(keyFile, 0o600);

    // 3) Stopped agent -> `agent.stopped` on BOTH `agent connect` and `mcp --agent`!
    const stopRes = await fetch(`http://127.0.0.1:${boot.atom.port}/api/v1/me/agents/${agentId}/stop`, {
      method: "POST",
      headers: {
        host: `localhost:${boot.atom.port}`,
        origin: boot.atom.origin,
        cookie: boot.cookie,
        "x-atom-guard": boot.guard,
      },
    });
    expect(stopRes.status).toBe(200);

    const stoppedConnect = await dispatch(["--profile", "work", "agent", "connect", "Reviewer", "--json"], { env: boot.env, platform: "linux" });
    expect(stoppedConnect.exitCode).toBe(1);
    expect(JSON.parse(stoppedConnect.stderr).error).toBe("agent.stopped");

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const err = collectStream(stderr);
    const out = collectStream(stdout);
    const bridgePromise = runMcpBridge(boot.profile, {
      platform: process.platform,
      agent: "Reviewer",
      stdin,
      stdout,
      stderr,
      signals: false,
    });
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "host", version: "1" } },
      })}\n`,
    );
    const stoppedMcpExit = await bridgePromise;
    expect(stoppedMcpExit).toBe(1);
    expect(err.allText()).toContain("agent.stopped");
    expect(out.lines.length).toBe(1);
    expect(JSON.parse(out.lines[0]!).error.message).toBe("agent.stopped");
  });
});
