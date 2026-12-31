// DI1 to DI5, DI8 (.justai/expert/contract/the-distribution.md):
// CLI exit codes & --json shapes, local & remote profiles, macOS keychain / XDG keys,
// launchd & systemd service units, daily rotated logs, Unix socket transport, login (including 2FA),
// token commands, ls/get/search/vault set. All tests strictly use temporary homes & mock runners.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AtomError } from "../../contract/model";
import { memoryKeychain } from "../server/keychain";
import { dailyLogger, readDailyLogs } from "../server/logs";
import { readSettings } from "../server/settings";
import { start, type Started } from "../server/start";
import { codeAt, stepOf } from "../server/steps";
import { probeProfileRunning } from "./client";
import { dispatch, type DispatchContext } from "./dispatch";
import { CliError, EXIT_FAIL, EXIT_OK, EXIT_STOPPED, EXIT_USAGE } from "./errors";
import { dataDir, keyFilePath, launchdPlistPath, profileDir, runDir, shortSocketPath, systemdUnitPath } from "./paths";
import { loadProfile, removeDirNoFollow, removeLocalProfileKey, removeLocalProfileSocket } from "./profiles";
import type { PromptIO } from "./prompt";
import { needsLegacyPlistRefresh, queryServiceStatus, renderLaunchdPlist, renderSystemdUnit, resolveProfileRunningDir, startService, stopSeconds, stopService, sweepStoppedProfileCrashLeftovers, type CommandRunner, type ServiceContext } from "./service";
import { restartProfiles } from "../server/updates";
import { readHostBootId, readHostLinuxPidNs } from "../process/crash";
import { TREE_END_MS } from "../process/end";
import { readLinuxProcess } from "../process/linux-proc";
import { readMacProcess } from "../process/macos-proc";
import { isValidPid, spawn } from "../process/spawn";
import { probeProcessTracking } from "../process/status";
import { restartRunningService } from "./update";
import { CLI_WORDS } from "./words";

// Use short root under /tmp so macOS Unix socket paths (sun_path <= 103 bytes) always fit.
const root = realpathSync(mkdtempSync("/tmp/av-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
function freshHome(label = "h"): { home: string; env: Record<string, string | undefined> } {
  const home = join(root, `${label}${++seq}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return {
    home,
    env: {
      HOME: home,
      XDG_DATA_HOME: join(home, "d"),
      XDG_CONFIG_HOME: join(home, "c"),
      USER: "tester",
    },
  };
}

function scriptedIO(lines: string[], options: { isTTY?: boolean; rawStdin?: Buffer } = {}): PromptIO & { prompts: Array<{ prompt: string; echo: boolean }> } {
  const queue = [...lines];
  const prompts: Array<{ prompt: string; echo: boolean }> = [];
  return {
    isTTY: options.isTTY ?? true,
    prompts,
    async readLine(prompt, opts) {
      prompts.push({ prompt, echo: opts.echo });
      return queue.shift() ?? "";
    },
    async readAll(maxBytes) {
      const buf = options.rawStdin ?? Buffer.from(queue.shift() ?? "", "utf8");
      if (buf.length > maxBytes + 2) throw new CliError("input.invalid", `input exceeds ${maxBytes} bytes`, { exitCode: EXIT_USAGE });
      return buf;
    },
  };
}

function mockRunner(handler?: (cmd: string, args: string[]) => { exitCode: number; stdout?: string; stderr?: string }): {
  runner: CommandRunner;
  calls: Array<{ cmd: string; args: string[] }>;
} {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const runner: CommandRunner = (cmd, args) => {
    calls.push({ cmd, args });
    if (handler) {
      const res = handler(cmd, args);
      return { exitCode: res.exitCode, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { runner, calls };
}

const silentLog = { info: () => {}, error: () => {} };

describe("DI1: CLI commands, exit codes, and --json shapes", () => {
  test("DI1 --version, usage errors (exit 2), failure on stderr with empty stdout, and serve/open refusing --json", async () => {
    const { env } = freshHome("di1");
    const baseCtx: DispatchContext = {
      env,
      platform: "darwin",
      version: { version: "1.2.3", channel: "stable", commit: "abc1234" },
      runner: mockRunner().runner,
    };

    const ver = await dispatch(["--version"], baseCtx);
    expect(ver.exitCode).toBe(EXIT_OK);
    expect(ver.stderr).toBe("");
    expect(ver.stdout).toContain("1.2.3");
    expect(ver.stdout).toContain("stable");
    expect(ver.stdout).toContain("abc1234");

    const verJson = await dispatch(["--version", "--json"], baseCtx);
    expect(verJson.exitCode).toBe(EXIT_OK);
    expect(verJson.stderr).toBe("");
    expect(JSON.parse(verJson.stdout)).toEqual({ version: "1.2.3", channel: "stable", commit: "abc1234" });

    // Unknown flag & unknown command -> exit 2, empty stdout, error on stderr.
    const badFlag = await dispatch(["--bogus", "--json"], baseCtx);
    expect(badFlag.exitCode).toBe(EXIT_USAGE);
    expect(badFlag.stdout).toBe("");
    expect(JSON.parse(badFlag.stderr)).toMatchObject({ error: "input.invalid" });

    const badCmd = await dispatch(["no-such-cmd"], baseCtx);
    expect(badCmd.exitCode).toBe(EXIT_USAGE);
    expect(badCmd.stdout).toBe("");
    expect(badCmd.stderr).toContain("input.invalid");

    // `serve` refuses `--json` (DI1); `open --json` answers `{ origin }` (OW5).
    const serveJson = await dispatch(["serve", "--json"], baseCtx);
    expect(serveJson.exitCode).toBe(EXIT_USAGE);
    expect(serveJson.stdout).toBe("");
    expect(JSON.parse(serveJson.stderr)).toMatchObject({ error: "input.invalid" });

    const openJson = await dispatch(["open", "--json"], { ...baseCtx, isPortFree: async () => true });
    expect(openJson.exitCode).toBe(EXIT_OK);
    expect(openJson.stderr).toBe("");
    expect(JSON.parse(openJson.stdout)).toEqual({ origin: "http://localhost:4280" });

    // `status` when stopped returns exit 3 (not a failure: writes JSON to stdout, nothing to stderr).
    const status = await dispatch(["status", "--json"], { ...baseCtx, isPortFree: async () => true });
    expect(status.exitCode).toBe(EXIT_STOPPED);
    expect(status.stderr).toBe("");
    const statusBody = JSON.parse(status.stdout) as Record<string, unknown>;
    expect(statusBody).toMatchObject({ profile: "default", running: false, port: 4280 });
    expect((statusBody.process_tracking as { platform?: string })?.platform).toBe("darwin");
  });
});

describe("DI3: local profiles, port allocation, separated keys, and removal confirmation", () => {
  test("DI3 creates profiles with lowest free port >= 4280, 0700 folder, separated keys (keychain vs XDG file), validates names, and requires confirmation for --remove-data", async () => {
    const { env } = freshHome("di3-mac-signed");
    const kc = memoryKeychain();
    const { runner } = mockRunner();
    const takenPorts = new Set([4280]); // Simulate something listening on 4280.
    const ctx: DispatchContext = {
      env,
      platform: "darwin",
      version: { version: "1.0.0", channel: "stable", commit: "1111111" },
      keychain: kc,
      runner,
      isPortFree: async p => !takenPorts.has(p),
    };

    // Invalid profile names refused with `profile.invalid`.
    for (const bad of ["Bad", "1start", "has_under", "../escape", "a".repeat(33), ""]) {
      const res = await dispatch(["profile", "create", bad, "--json"], ctx);
      expect(res.exitCode).toBe(EXIT_FAIL);
      expect(res.stdout).toBe("");
      expect(JSON.parse(res.stderr).error).toBe("profile.invalid");
    }

    // Create first profile: 4280 is busy -> gets 4281; signed macOS uses keychain:<name>.
    const c1 = await dispatch(["profile", "create", "personal", "--json"], ctx);
    expect(c1.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(c1.stdout)).toEqual({ profile: "personal", done: true, kind: "local", port: 4281, origin: "http://localhost:4281" });
    const p1Dir = profileDir("personal", env, "darwin");
    expect(statSync(p1Dir).mode & 0o777).toBe(0o700);
    const p1Settings = JSON.parse(readFileSync(join(p1Dir, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(p1Settings.key_file).toBe("keychain:personal");
    expect(p1Settings.port).toBe(4281);
    expect(statSync(join(p1Dir, "settings.json")).mode & 0o777).toBe(0o600);

    // Second profile skips 4280 (busy) and 4281 (claimed by personal) -> gets 4282.
    const c2 = await dispatch(["profile", "create", "work", "--json"], ctx);
    expect(c2.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(c2.stdout).port).toBe(4282);

    // Duplicate refused with `profile.exists`.
    const dup = await dispatch(["profile", "create", "work", "--json"], ctx);
    expect(dup.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(dup.stderr).error).toBe("profile.exists");

    // Non-existent profile refused with `profile.not_found`.
    const missing = await dispatch(["profile", "remove", "ghost", "--json"], ctx);
    expect(missing.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(missing.stderr).error).toBe("profile.not_found");

    // `profiles` lists both.
    const listed = await dispatch(["profiles", "--json"], ctx);
    expect(listed.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(listed.stdout)).toEqual({
      profiles: [
        { name: "personal", kind: "local", port: 4281, origin: "http://localhost:4281", running: false },
        { name: "work", kind: "local", port: 4282, origin: "http://localhost:4282", running: false },
      ],
    });

    // `profile remove work` without `--remove-data` keeps data & key.
    kc.add("work", "aa".repeat(32));
    const rmKeep = await dispatch(["profile", "remove", "work", "--json"], ctx);
    expect(rmKeep.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(rmKeep.stdout).data_removed).toBe(false);
    expect(existsSync(profileDir("work", env, "darwin"))).toBe(true);
    expect(kc.get("work")).toBe("aa".repeat(32));

    // `--remove-data` without typed confirmation (or without `--yes` under `--json`) fails `confirm.missing`.
    const rmNoConfirmJson = await dispatch(["profile", "remove", "work", "--remove-data", "--json"], ctx);
    expect(rmNoConfirmJson.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(rmNoConfirmJson.stderr).error).toBe("confirm.missing");
    expect(existsSync(profileDir("work", env, "darwin"))).toBe(true);

    const rmWrongTyped = await dispatch(["profile", "remove", "work", "--remove-data"], { ...ctx, io: scriptedIO(["wrong-name"]) });
    expect(rmWrongTyped.exitCode).toBe(EXIT_FAIL);
    expect(rmWrongTyped.stderr).toContain("confirm.missing");
    expect(existsSync(profileDir("work", env, "darwin"))).toBe(true);

    // Typed confirmation deletes folder AND keychain key!
    const rmTypedOk = await dispatch(["profile", "remove", "work", "--remove-data"], { ...ctx, io: scriptedIO(["work"]) });
    expect(rmTypedOk.exitCode).toBe(EXIT_OK);
    expect(existsSync(profileDir("work", env, "darwin"))).toBe(false);
    expect(kc.get("work")).toBeNull();

    // Linux & dev macOS store key in `$XDG_CONFIG_HOME/avioos/keys/<name>.key` apart from data dir.
    for (const [platform, channel] of [
      ["linux", "stable"],
      ["darwin", "dev"],
    ] as const) {
      const f = freshHome(`di3-${platform}-${channel}`);
      const c = await dispatch(["profile", "create", "devbox", "--json"], {
        env: f.env,
        platform,
        version: { version: "0.0.0-dev", channel, commit: "dev" },
        runner,
        isPortFree: async () => true,
      });
      expect(c.exitCode).toBe(EXIT_OK);
      const dir = profileDir("devbox", f.env, platform);
      const s = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as { key_file: string };
      expect(s.key_file).toBe(keyFilePath("devbox", f.env));
      expect(s.key_file.startsWith(dir)).toBe(false);
      // Simulate key file existing, then verify `--remove-data --yes --json` removes both folder and key file.
      writeFileSync(s.key_file, `${"bb".repeat(32)}\n`, { mode: 0o600 });
      const rm = await dispatch(["profile", "remove", "devbox", "--remove-data", "--yes", "--json"], {
        env: f.env,
        platform,
        version: { version: "0.0.0-dev", channel, commit: "dev" },
        runner,
      });
      expect(rm.exitCode).toBe(EXIT_OK);
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(s.key_file)).toBe(false);
    }
  });
});

describe("DI4: remote profiles, HTTPS enforcement, 0600 token, redirect & path-escape defense", () => {
  test("DI4 refuses plain http://, enforces 0600 token, checks unix: folder permissions, refuses redirects, and keeps //evil.example/x inside origin", async () => {
    const { env, home } = freshHome("di4");
    const tokenFile = join(home, "tok.txt");
    writeFileSync(tokenFile, "atom_remote_secret_token_value\n", { mode: 0o600 });
    const ctx: DispatchContext = { env, platform: "linux", runner: mockRunner().runner };

    // Plain http:// refused with `remote.insecure`.
    const insecure = await dispatch(["profile", "add", "cloud", "http://cloud.example.com", "--token-file", tokenFile, "--json"], ctx);
    expect(insecure.exitCode).toBe(EXIT_FAIL);
    expect(insecure.stdout).toBe("");
    expect(JSON.parse(insecure.stderr).error).toBe("remote.insecure");

    // Origin with path refused with `input.invalid`.
    const withPath = await dispatch(["profile", "add", "cloud", "https://cloud.example.com/sub", "--token-file", tokenFile, "--json"], ctx);
    expect(withPath.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(withPath.stderr).error).toBe("input.invalid");

    // Valid HTTPS remote profile via `--token-file -` (stdin), token stored 0600.
    const added = await dispatch(["profile", "add", "cloud", "https://cloud.example.com", "--token-file", "-", "--json"], {
      ...ctx,
      io: scriptedIO([], { isTTY: false, rawStdin: Buffer.from("atom_from_stdin_token\n") }),
    });
    expect(added.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(added.stdout)).toEqual({ profile: "cloud", done: true, kind: "remote", origin: "https://cloud.example.com" });
    const remoteDir = profileDir("cloud", env, "linux");
    expect(statSync(join(remoteDir, "token")).mode & 0o777).toBe(0o600);

    // Removing a remote profile deletes immediately and states token must be ended in that avioos's shell.
    const removed = await dispatch(["profile", "remove", "cloud", "--json"], ctx);
    expect(removed.exitCode).toBe(EXIT_OK);
    const rmBody = JSON.parse(removed.stdout) as { data_removed: boolean; note: string };
    expect(rmBody.data_removed).toBe(true);
    expect(rmBody.note).toContain("shell");
    expect(existsSync(remoteDir)).toBe(false);

    // unix: tunnel folder permissions check: group-writable folder refused as remote.insecure, 0700 folder accepted.
    const openDir = join(home, "open-tun");
    mkdirSync(openDir, { mode: 0o755 });
    chmodSync(openDir, 0o775);
    const badUnix = await dispatch(["profile", "add", "tun", `unix:${join(openDir, "a.sock")}`, "--token-file", tokenFile, "--json"], ctx);
    expect(badUnix.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(badUnix.stderr).error).toBe("remote.insecure");

    // Self-signed HTTPS remote: rejected even with NODE_TLS_REJECT_UNAUTHORIZED=0, accepted with --ca-file.
    const fixturesDir = join(dirname(import.meta.path), "../server/fixtures");
    const certPath = join(fixturesDir, "localhost.cert.pem");
    const keyPath = join(fixturesDir, "localhost.key.pem");
    const tlsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
      fetch() {
        return Response.json({ atoms: [], next: null });
      },
    });
    const prevReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    try {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
      const addNoCa = await dispatch(
        ["profile", "add", "tlstest", `https://localhost:${tlsServer.port}`, "--token-file", tokenFile, "--json"],
        ctx,
      );
      expect(addNoCa.exitCode).toBe(EXIT_OK);
      const failTls = await dispatch(["--profile", "tlstest", "ls", "--json"], ctx);
      expect(failTls.exitCode).toBe(EXIT_FAIL);
      expect(JSON.parse(failTls.stderr).error).toBe("store.closed");

      const addWithCa = await dispatch(
        ["profile", "add", "tlsca", `https://localhost:${tlsServer.port}`, "--token-file", tokenFile, "--ca-file", certPath, "--json"],
        ctx,
      );
      expect(addWithCa.exitCode).toBe(EXIT_OK);
      const okTls = await dispatch(["--profile", "tlsca", "ls", "--json"], ctx);
      expect(okTls.exitCode).toBe(EXIT_OK);
      expect(JSON.parse(okTls.stdout)).toEqual({ atoms: [], next: null });
    } finally {
      if (prevReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevReject;
      tlsServer.stop(true);
    }

    // Real unix: server returning 302 redirect -> client refuses redirect and NEVER sends token to redirect target.
    const privDir = join(home, "p");
    mkdirSync(privDir, { mode: 0o700 });
    chmodSync(privDir, 0o700);
    const redirectSock = join(privDir, "r.sock");
    let evilHit = false;
    const seenPaths: string[] = [];
    const evilServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        evilHit = true;
        return Response.json({ stolen: true });
      },
    });
    const redirServer = Bun.serve({
      unix: redirectSock,
      fetch(req) {
        const url = new URL(req.url);
        seenPaths.push(url.pathname);
        if (url.pathname === "/api/v1/roots") {
          return new Response(null, { status: 302, headers: { Location: `${evilServer.url.origin}/steal` } });
        }
        return Response.json({ atoms: [], next: null });
      },
    });
    try {
      const addTun = await dispatch(["profile", "add", "tun", `unix:${redirectSock}`, "--token-file", tokenFile, "--json"], ctx);
      expect(addTun.exitCode).toBe(EXIT_OK);

      // Redirect refused (`remote.insecure`) and evil target NEVER hit.
      const lsRedir = await dispatch(["--profile", "tun", "ls", "--json"], ctx);
      expect(lsRedir.exitCode).toBe(EXIT_FAIL);
      expect(JSON.parse(lsRedir.stderr).error).toBe("remote.insecure");
      expect(evilHit).toBe(false);

      // `//evil.example/x` stays strictly within `/api/v1/...` (never escapes origin).
      seenPaths.length = 0;
      const escapeGet = await dispatch(["--profile", "tun", "get", "//evil.example/x", "--json"], ctx);
      expect(escapeGet.exitCode).toBe(EXIT_FAIL);
      expect(seenPaths.every(p => p.startsWith("/api/v1/"))).toBe(true);
      expect(evilHit).toBe(false);
    } finally {
      redirServer.stop(true);
      evilServer.stop(true);
    }
  });
});

describe("DI5: launchd & systemd service units, daily log rotation, open, and setup-code", () => {
  test("DI5 F6 CL14 the service manager gives Atom the time it takes to stop, started or stopped is when the one before is gone, and an Atom that restarts itself never unloads its own agent", async () => {
    const mac = freshHome("di5-stop");
    // What launchd holds: a service told to end is there for three looks more.
    let looks = 0;
    let runs = true;
    // The seconds the agent that is loaded gives, and what `bootout` answers: 36 is "in progress".
    let given = 59;
    let bootout = 0;
    const { runner, calls } = mockRunner((cmd, args) => {
      if (args[0] === "bootout") {
        looks = 3;
        return { exitCode: bootout };
      }
      if (args[0] === "bootstrap") {
        // As launchd answers where the one before is still ending.
        if (runs) return { exitCode: 5, stderr: "Bootstrap failed: 5: Input/output error" };
        runs = true;
      }
      if (args[0] === "print") {
        if (looks > 0 && --looks === 0) runs = false;
        return runs ? { exitCode: 0, stdout: `state = running\npid = 42424\nexit timeout = ${given}\n` } : { exitCode: 113, stderr: "not found" };
      }
      return { exitCode: 0 };
    });
    const dispatched: DispatchContext = { env: mac.env, platform: "darwin", uid: 501, execPath: "/Users/example/.local/bin/avioos", version: { version: "1.0.0", channel: "stable", commit: "abcdef1" }, runner: mockRunner().runner, isPortFree: async () => true };
    expect((await dispatch(["profile", "create", "default", "--json"], dispatched)).exitCode).toBe(EXIT_OK);
    const profile = loadProfile({ env: mac.env, platform: "darwin", channel: "stable" }, "default");
    if (profile.kind !== "local") throw new Error("expected local profile");
    const ctx: ServiceContext = { env: mac.env, platform: "darwin", execPath: "/Users/example/.local/bin/avioos", uid: 501, user: "alice", runner };
    const asked = () => calls.splice(0).map(c => c.args[0]);

    // A run a trigger began just before (F6's ten seconds to load, F10's thirty, the one it has to stop) or CL14's 25 where they are more; F6's ten to end;
    // PT3's TREE_END_MS (3 s) once for parallel whole-tree cleanup; and five to close: with the profile's own in place of those. A setting Atom would not start with is not counted.
    const longer = (shutdown_seconds: number) => ({ ...profile, settings: { ...profile.settings, shutdown_seconds } });
    expect(TREE_END_MS).toBe(3_000);
    expect(stopSeconds(profile)).toBe(59);
    // PT3, DI5: `+ TREE_END_MS / 1000` (+3 s) is added ONCE, independent of AVIOOS_FLOWS (`flows`).
    expect(stopSeconds({ ...profile, settings: { ...profile.settings, flows: 1 } as typeof profile.settings })).toBe(59);
    expect(stopSeconds({ ...profile, settings: { ...profile.settings, flows: 16 } as typeof profile.settings })).toBe(59);
    expect(renderLaunchdPlist(profile, ctx.execPath)).toContain("<key>ExitTimeOut</key>\n  <integer>59</integer>");
    expect(renderLaunchdPlist({ ...profile, settings: { ...profile.settings, flow_seconds: 240 } }, ctx.execPath)).toContain("<integer>269</integer>");
    expect(renderLaunchdPlist(longer(300), ctx.execPath)).toContain("<key>ExitTimeOut</key>\n  <integer>318</integer>");
    expect(renderLaunchdPlist(longer(0), ctx.execPath)).toContain("<key>ExitTimeOut</key>\n  <integer>59</integer>");
    // Never less than systemd gives a service that says nothing.
    expect(renderSystemdUnit(profile, "/usr/bin/avioos")).toContain("\nKillMode=mixed\nTimeoutStopSec=90\n");
    expect(renderSystemdUnit(longer(300), "/usr/bin/avioos")).toContain("\nTimeoutStopSec=318\n");

    const ended = ["print", "bootout", "print", "print", "print"];
    startService(ctx, profile);
    expect(asked()).toEqual([...ended, "enable", "bootstrap", "kickstart"]);
    expect(needsLegacyPlistRefresh(ctx, profile)).toBe(false);

    // An agent an older avioos wrote: loaded again with the time in it, but not by the Atom it runs.
    const agent = launchdPlistPath("default", mac.env);
    given = 5;
    const older = readFileSync(agent, "utf8").replace(/ {2}<key>ExitTimeOut<\/key>\n {2}<integer>\d+<\/integer>\n/, "");
    expect(older).not.toContain("ExitTimeOut");
    writeFileSync(agent, older);
    // Nor does it wait for launchctl, which waits for it: the command is started and left.
    const left: string[][] = [];
    expect(restartRunningService({ ...ctx, detached: (cmd, args) => left.push([cmd, ...args]) }, profile, true)).toBe(true);
    expect([asked(), left]).toEqual([["print"], [["/bin/launchctl", "kickstart", "-k", "gui/501/com.avioos.default"]]]);
    expect(needsLegacyPlistRefresh(ctx, profile)).toBe(false);
    // What is written is right now, what is loaded is not: another's restart loads it.
    expect(restartRunningService(ctx, profile)).toBe(true);
    expect(asked()).toEqual(["print", ...ended, "enable", "bootstrap", "kickstart"]);
    given = 59;
    expect(restartRunningService(ctx, profile)).toBe(true);
    expect(asked()).toEqual(["print", "kickstart"]);

    // Asked to stop while it is stopping already, which launchd refuses: it is waited for all the same.
    bootout = 36;
    stopService(ctx, profile);
    expect(asked()).toEqual(ended);
    expect(existsSync(agent)).toBe(false);
    // Nothing runs: nothing is waited for.
    stopService(ctx, profile);
    expect(asked()).toEqual(["print", "bootout", "print"]);
  });

  test("DI5 on Linux too, a start puts this program in place of the one that runs, and a stop that did not stop it is a failure", async () => {
    const lin = freshHome("di5-linux-stop");
    const dispatched: DispatchContext = { env: lin.env, platform: "linux", user: "alice", execPath: "/home/alice/.local/bin/avioos", version: { version: "1.0.0", channel: "stable", commit: "abcdef1" }, runner: mockRunner().runner, isPortFree: async () => true };
    expect((await dispatch(["profile", "create", "default", "--json"], dispatched)).exitCode).toBe(EXIT_OK);
    const profile = loadProfile({ env: lin.env, platform: "linux", channel: "stable" }, "default");
    if (profile.kind !== "local") throw new Error("expected local profile");
    // As systemd: told to stop, it is ending for two looks more, and then gone.
    let looks = -1;
    let state = "active\nMainPID=77";
    let asked = true;
    const { runner, calls } = mockRunner((_cmd, args) => {
      if (args[1] === "stop" && state !== "stuck") looks = 2;
      if (args[1] === "start") state = "active\nMainPID=78";
      if (args[1] !== "show") return { exitCode: 0 };
      if (!asked) return { exitCode: 1, stderr: "Failed to connect to bus: No medium found" };
      if (looks > 0) state = "deactivating\nMainPID=77";
      if (looks-- === 0) state = "inactive\nMainPID=0";
      return { exitCode: 0, stdout: `ActiveState=${state === "stuck" ? "deactivating\nMainPID=77" : state}\n` };
    });
    const ctx: ServiceContext = { env: lin.env, platform: "linux", execPath: "/home/alice/.local/bin/avioos", uid: 1000, user: "alice", runner };
    const verbs = () => calls.splice(0).filter(c => c.cmd === "systemctl").map(c => c.args[1]);
    startService(ctx, profile);
    expect(verbs()).toEqual(["daemon-reload", "enable", "show", "stop", "show", "show", "show", "start"]);
    const unit = systemdUnitPath("default", lin.env);
    // systemd cannot be asked, as in a shell with no user bus: with a unit there, nothing says that it stopped.
    asked = false;
    expect(() => stopService(ctx, profile)).toThrow("does not say whether");
    expect([queryServiceStatus(ctx, profile), existsSync(unit)]).toEqual([{ running: false, unknown: true }, true]);
    asked = true;
    // One that does not end: a failure, after the time systemd has for it.
    state = "stuck";
    looks = -1;
    let ahead = 0;
    expect(() => stopService({ ...ctx, now: () => (ahead += 1000) }, profile)).toThrow("has not stopped yet");
    expect(ahead).toBeGreaterThan(90_000);
    expect(existsSync(unit)).toBe(true);
    // One that is ending has a process still; one between two starts has none.
    for (const [said, running] of [["deactivating\nMainPID=77", true], ["activating\nMainPID=77", true], ["activating\nMainPID=0", false], ["inactive\nMainPID=0", false]] as const) {
      state = said;
      looks = -1;
      expect([said, queryServiceStatus(ctx, profile).running]).toEqual([said, running]);
    }
    verbs();
    stopService(ctx, profile);
    expect(verbs()).toEqual(["show", "stop", "show", "show", "show", "disable", "daemon-reload"]);
    expect(existsSync(unit)).toBe(false);
    // Never installed here (an avioos started by hand, a system without systemd): nothing to stop, and no failure.
    asked = false;
    expect(stopService(ctx, profile)).toEqual({ unit: "avioos@default.service", removedUnit: false });
    // Without systemd nothing runs under it: a start says what to do and leaves no unit, and one an older avioos left is taken away.
    const without = { ...ctx, systemd: false };
    expect(() => startService(without, profile)).toThrow("Run this instead: avioos serve --profile default");
    expect(existsSync(unit)).toBe(false);
    writeFileSync(unit, "[Unit]\n");
    expect(stopService(without, profile)).toEqual({ unit: "avioos@default.service", removedUnit: true });
    // With one that cannot be asked, a first start that fails leaves none either.
    const deaf: ServiceContext = { ...ctx, runner: mockRunner(() => ({ exitCode: 1, stderr: "Failed to connect to bus" })).runner };
    expect(() => startService(deaf, profile)).toThrow("daemon-reload failed");
    expect(existsSync(unit)).toBe(false);

    // One that is between two starts as it is looked at, and is started before it is told to stop: it is waited for all the same.
    writeFileSync(unit, "[Unit]\n");
    const states = ["activating\nMainPID=0", "active\nMainPID=80", "deactivating\nMainPID=80", "inactive\nMainPID=0"];
    const flapping = mockRunner((_cmd, args) => ({ exitCode: 0, stdout: args[1] === "show" ? `ActiveState=${states.length > 1 ? states.shift()! : states[0]!}\n` : "" }));
    stopService({ ...ctx, runner: flapping.runner }, profile);
    expect(states).toEqual(["inactive\nMainPID=0"]);
  });

  test("DI10 DI5 an Atom that updated restarts the other profiles first, one that fails among them, and itself last, without unloading its agent or waiting for launchctl", async () => {
    const mac = freshHome("di10-restart");
    const dispatched: DispatchContext = { env: mac.env, platform: "darwin", uid: 501, execPath: "/Users/example/.local/bin/avioos", version: { version: "1.0.0", channel: "stable", commit: "abcdef1" }, runner: mockRunner().runner, isPortFree: async () => true };
    const profiles = [];
    for (const name of ["default", "broken", "side"]) {
      expect((await dispatch(["profile", "create", name, "--json"], dispatched)).exitCode).toBe(EXIT_OK);
      const profile = loadProfile({ env: mac.env, platform: "darwin", channel: "stable" }, name);
      if (profile.kind !== "local") throw new Error("expected local profile");
      profiles.push(profile);
    }
    // Every one runs, with an agent an older avioos wrote and loaded.
    const down = new Set<string>();
    const { runner, calls } = mockRunner((_cmd, args) => {
      const label = args.at(-1)!;
      if (args[0] === "bootout") down.add(label);
      if (args[0] === "bootstrap" && label.includes("broken")) return { exitCode: 1, stderr: "no" };
      if (args[0] === "print") return down.has(label) ? { exitCode: 113 } : { exitCode: 0, stdout: "state = running\npid = 42424\nexit timeout = 5\n" };
      return { exitCode: 0 };
    });
    const left: string[] = [];
    const failed: string[] = [];
    const ctx: ServiceContext = { env: mac.env, platform: "darwin", execPath: "/Users/example/.local/bin/avioos", uid: 501, user: "alice", runner, detached: (_cmd, args) => left.push(args.join(" ")) };
    mkdirSync(join(mac.env.HOME!, "Library/LaunchAgents"), { recursive: true });
    for (const profile of profiles) writeFileSync(launchdPlistPath(profile.name, mac.env), "<plist></plist>");
    restartProfiles(ctx, profiles, { socket: profiles[0]!.settings.socket, store: profiles[0]!.settings.store }, { info: () => {}, error: line => failed.push(line) });
    const of = (name: string) => calls.filter(c => c.args.at(-1)!.includes(`com.avioos.${name}`)).map(c => c.args[0]);
    expect(of("side")).toEqual(["print", "print", "bootout", "print", "enable", "bootstrap", "kickstart"]);
    expect(of("broken")).toEqual(["print", "print", "bootout", "print", "enable", "bootstrap"]);
    expect(failed).toEqual(["system update: a profile was not restarted"]);
    expect([of("default"), left]).toEqual([["print"], ["kickstart -k gui/501/com.avioos.default"]]);
    expect(calls.at(-1)!.args).toEqual(["print", "gui/501/com.avioos.default"]);
    expect(readFileSync(launchdPlistPath("default", mac.env), "utf8")).toContain("<integer>59</integer>");
  });

  test("DI5 one that does not end in the time it has is a failure, said to who waits, and its agent stays", async () => {
    const mac = freshHome("di5-stuck");
    const dispatched: DispatchContext = { env: mac.env, platform: "darwin", uid: 501, execPath: "/Users/example/.local/bin/avioos", version: { version: "1.0.0", channel: "stable", commit: "abcdef1" }, runner: mockRunner().runner, isPortFree: async () => true };
    expect((await dispatch(["profile", "create", "default", "--json"], dispatched)).exitCode).toBe(EXIT_OK);
    const profile = loadProfile({ env: mac.env, platform: "darwin", channel: "stable" }, "default");
    if (profile.kind !== "local") throw new Error("expected local profile");
    // The time goes on by itself here: a second at every look.
    let ahead = 0;
    const said: string[] = [];
    const ctx: ServiceContext = {
      env: mac.env,
      platform: "darwin",
      execPath: "/Users/example/.local/bin/avioos",
      uid: 501,
      user: "alice",
      runner: mockRunner((cmd, args) => (args[0] === "print" ? { exitCode: 0, stdout: "state = running\npid = 42424\nexit timeout = 120\n" } : { exitCode: 0 })).runner,
      notice: text => said.push(text),
      now: () => (ahead += 1000),
    };
    expect(() => stopService(ctx, profile)).toThrow("has not stopped yet");
    // As long as the agent that is loaded gives it, which is more than the settings say now.
    expect(ahead).toBeGreaterThan(120_000);
    expect(said).toEqual(["avioos (default) is finishing what it is doing. This can take up to 120 seconds."]);
  });

  test("DI5 macOS launchd plist and Linux systemd unit set ONLY AVIOOS_SETTINGS, handle start/stop/status, open omits setup code, and logs keep 7 days", async () => {
    // 1. macOS launchd
    const mac = freshHome("di5-mac");
    let macRunning = false;
    const macMock = mockRunner((cmd, args) => {
      if (cmd === "/bin/launchctl" && args[0] === "kickstart") macRunning = true;
      if (cmd === "/bin/launchctl" && args[0] === "bootout") macRunning = false;
      if (cmd === "/bin/launchctl" && args[0] === "print") {
        return macRunning ? { exitCode: 0, stdout: "state = running\npid = 42424\n" } : { exitCode: 113, stderr: "not found" };
      }
      return { exitCode: 0 };
    });
    const macCtx: DispatchContext = {
      env: mac.env,
      platform: "darwin",
      uid: 501,
      execPath: "/Users/example/.local/bin/avioos",
      version: { version: "1.0.0", channel: "stable", commit: "abcdef1" },
      runner: macMock.runner,
      isPortFree: async () => true,
    };

    const st = await dispatch(["start", "--json"], macCtx);
    expect(st.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(st.stdout)).toMatchObject({ profile: "default", done: true, unit: "com.avioos.default", port: 4280 });
    const stText = await dispatch(["start"], macCtx);
    expect(stText.exitCode).toBe(EXIT_OK);
    expect(stText.stdout).toContain("avioos is running at http://localhost:4280.");
    expect((await dispatch(["profile", "create", "side", "--json"], macCtx)).exitCode).toBe(EXIT_OK);
    const stNamedText = await dispatch(["start", "--profile", "side"], macCtx);
    expect(stNamedText.exitCode).toBe(EXIT_OK);
    expect(stNamedText.stdout).toContain("avioos (side) is running at http://localhost:4281.");
    const plistFile = launchdPlistPath("default", mac.env);
    expect(existsSync(plistFile)).toBe(true);
    const plistXml = readFileSync(plistFile, "utf8");
    expect(plistXml).toContain("<string>com.avioos.default</string>");
    expect(plistXml).toContain("<key>AssociatedBundleIdentifiers</key>");
    expect(plistXml).toContain("<string>com.avioos.avioos</string>");
    expect(plistXml).toContain("<string>/Users/example/.local/bin/avioos</string>");
    expect(plistXml).toContain("<string>serve</string>");
    expect(plistXml).toContain("<key>AVIOOS_SETTINGS</key>");
    expect(plistXml).toContain("<key>RunAtLoad</key>");
    expect(plistXml).toContain("<key>KeepAlive</key>");
    expect(plistXml).not.toContain("AVIOOS_KEY");
    expect(plistXml).not.toContain("AVIOOS_PORT");
    expect(macMock.calls.some(c => c.cmd === "/bin/launchctl" && c.args[0] === "bootstrap" && c.args[1] === "gui/501")).toBe(true);

    // Status running -> exit 0 with pid and vector_scan.
    const statusUp = await dispatch(["status", "--json"], { ...macCtx, probeVectorScan: () => "native" });
    expect(statusUp.exitCode).toBe(EXIT_OK);
    const statusUpBody = JSON.parse(statusUp.stdout) as Record<string, unknown>;
    expect(statusUpBody).toMatchObject({ profile: "default", running: true, pid: 42424, port: 4280, version: "1.0.0", vector_scan: "native" });
    expect((statusUpBody.process_tracking as { platform?: string })?.platform).toBe("darwin");
    const statusUpHuman = await dispatch(["status"], { ...macCtx, probeVectorScan: () => "native" });
    expect(statusUpHuman.exitCode).toBe(EXIT_OK);
    expect(statusUpHuman.stdout).toContain("default: running");
    expect(statusUpHuman.stdout).toContain("vector scan: native");

    // Human-readable `profiles` includes version when running (DI3).
    const profilesHuman = await dispatch(["profiles"], macCtx);
    expect(profilesHuman.exitCode).toBe(EXIT_OK);
    expect(profilesHuman.stdout).toContain("1.0.0");
    expect(profilesHuman.stdout).toContain("running");

    // `setup-code` reads `<store>.setup` (rejecting expired files); `open` NEVER puts setup code in browser URL!
    const defDir = profileDir("default", mac.env, "darwin");
    const setupFile = join(defDir, "atom.db.setup");
    writeFileSync(setupFile, "SETUP-CODE-9999\n", { mode: 0o600 });
    const sc = await dispatch(["setup-code", "--json"], macCtx);
    expect(sc.exitCode).toBe(EXIT_OK);
    const scJson = JSON.parse(sc.stdout) as { code: string; until: string };
    expect(scJson.code).toBe("SETUP-CODE-9999");
    expect(Date.parse(scJson.until)).toBeGreaterThan(Date.now());
    const oldTime = new Date(Date.now() - 2 * 3600_000);
    utimesSync(setupFile, oldTime, oldTime);
    const expiredSc = await dispatch(["setup-code", "--json"], macCtx);
    expect(expiredSc.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(expiredSc.stderr).error).toBe("setup.refused");

    const opened = await dispatch(["open"], macCtx);
    expect(opened.exitCode).toBe(EXIT_OK);
    const openCall = macMock.calls.find(c => c.cmd === "/usr/bin/open")!;
    expect(openCall.args).toEqual(["http://localhost:4280/"]);
    expect(openCall.args.join(" ")).not.toContain("SETUP-CODE-9999");

    // `stop` removes plist so it won't start at login, and status returns exit 3.
    const stopped = await dispatch(["stop", "--json"], macCtx);
    expect(stopped.exitCode).toBe(EXIT_OK);
    expect(existsSync(plistFile)).toBe(false);
    const statusDown = await dispatch(["status", "--json"], { ...macCtx, probeVectorScan: () => "TypeScript" });
    expect(statusDown.exitCode).toBe(EXIT_STOPPED);
    const statusDownBody = JSON.parse(statusDown.stdout) as Record<string, unknown>;
    expect(statusDownBody).toMatchObject({ profile: "default", running: false, port: 4280, vector_scan: "TypeScript" });
    expect((statusDownBody.process_tracking as { platform?: string })?.platform).toBe("darwin");
    const statusDownHuman = await dispatch(["status"], { ...macCtx, probeVectorScan: () => "TypeScript" });
    expect(statusDownHuman.exitCode).toBe(EXIT_STOPPED);
    expect(statusDownHuman.stdout).toContain("default: stopped");
    expect(statusDownHuman.stdout).toContain("vector scan: TypeScript");

    // 2. Linux systemd + lingering warning
    const lin = freshHome("di5-linux");
    let linRunning = false;
    const linMock = mockRunner((cmd, args) => {
      if (cmd === "loginctl" && args[0] === "enable-linger") return { exitCode: 1, stderr: "polkit denied" };
      if (cmd === "systemctl" && args[1] === "start") linRunning = true;
      if (cmd === "systemctl" && args[1] === "show") return { exitCode: 0, stdout: linRunning ? "ActiveState=active\nMainPID=7777\n" : "ActiveState=inactive\nMainPID=0\n" };
      return { exitCode: 0 };
    });
    const linCtx: DispatchContext = {
      env: lin.env,
      platform: "linux",
      user: "alice",
      execPath: "/home/alice/.local/bin/avioos",
      version: { version: "1.0.0", channel: "stable", commit: "abcdef1" },
      runner: linMock.runner,
      isPortFree: async () => true,
    };
    const linStart = await dispatch(["start", "--json"], linCtx);
    expect(linStart.exitCode).toBe(EXIT_OK);
    const linStartJson = JSON.parse(linStart.stdout) as { unit: string; linger_warning?: string };
    expect(linStartJson.unit).toBe("avioos@default.service");
    expect(linStartJson.linger_warning).toContain("logout");
    const unitFile = systemdUnitPath("default", lin.env);
    const unitBody = readFileSync(unitFile, "utf8");
    expect(unitBody).toContain('ExecStart="/home/alice/.local/bin/avioos" serve');
    expect(unitBody).toContain("AVIOOS_SETTINGS=");
    expect(unitBody).toContain("StandardOutput=null");
    expect(unitBody).toContain("StandardError=null");
    expect(unitBody).not.toContain("AVIOOS_KEY");
    expect(linMock.calls.some(c => c.cmd === "loginctl" && c.args[0] === "enable-linger" && c.args.includes("alice"))).toBe(true);

    // Systemd & launchd escaping: reject newline injection, escape `$` as `$$` in ExecStart=, handle spaces.
    const linProfile = loadProfile({ env: lin.env, platform: "linux", channel: "stable" }, "default");
    if (linProfile.kind !== "local") throw new Error("expected local profile");
    expect(() => renderSystemdUnit(linProfile, "/tmp/bad\nExecStartPre=/bin/evil")).toThrow();
    expect(() => renderLaunchdPlist(linProfile, "/tmp/bad\npath")).toThrow();
    const dollarUnit = renderSystemdUnit(linProfile, "/opt/My $HOME/avioos");
    expect(dollarUnit).toContain('ExecStart="/opt/My $$HOME/avioos" serve');

    // 3. Daily rotated logs: one file a day, 0600 inside 0700 dir, 7 kept, `logs --json` JSONL.
    const logsDir = join(defDir, "logs");
    let currentDay = new Date("2026-12-01T12:00:00.000Z");
    const logger = dailyLogger(logsDir, { now: () => currentDay, echo: false });
    for (let d = 1; d <= 9; d++) {
      currentDay = new Date(`2026-12-0${d}T10:00:00.000Z`);
      logger.info(`day-${d} started`);
    }
    const keptFiles = readdirSync(logsDir).filter(f => f.endsWith(".log")).sort();
    expect(keptFiles).toEqual([
      "2026-12-03.log",
      "2026-12-04.log",
      "2026-12-05.log",
      "2026-12-06.log",
      "2026-12-07.log",
      "2026-12-08.log",
      "2026-12-09.log",
    ]);
    expect(statSync(logsDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(logsDir, "2026-12-09.log")).mode & 0o777).toBe(0o600);
    expect(readDailyLogs(logsDir).length).toBe(7);

    const logsJson = await dispatch(["logs", "--json", "--lines", "3"], macCtx);
    expect(logsJson.exitCode).toBe(EXIT_OK);
    const parsedLines = logsJson.stdout.trim().split("\n").map(line => JSON.parse(line) as { at: string; level: string; message: string });
    expect(parsedLines.map(l => l.message)).toEqual(["day-7 started", "day-8 started", "day-9 started"]);
  });
});

describe("DI8: Unix socket transport, stale/active socket handling, login (and 2FA), token, ls/get/search/vault set", () => {
  test("DI8 stale socket replaced, active socket stops start, setup & CLI commands run strictly over the socket (never TCP port), including 2FA login and vault set", async () => {
    const { env } = freshHome("di8");
    const baseCtx: DispatchContext = {
      env,
      platform: process.platform,
      version: { version: "0.0.0-dev", channel: "dev", commit: "test" },
      runner: mockRunner().runner,
      isPortFree: async () => true,
    };

    // Create local profile via CLI (`default`).
    const created = await dispatch(["profile", "create", "default", "--json"], baseCtx);
    expect(created.exitCode).toBe(EXIT_OK);
    const dir = profileDir("default", env, process.platform);
    const sockPath = join(dir, "avioos.sock");

    // 1. Leave a stale socket behind (listen in a child process and SIGKILL it so socket stays on disk) -> start() replaces it cleanly!
    const holder = spawn([
      process.execPath,
      "-e",
      `const net = require("node:net"); const s = net.createServer(); s.on("error", e => { console.error(e.message); process.exit(1); }); s.listen(${JSON.stringify(sockPath)}, () => console.log("READY")); setInterval(() => {}, 10000);`,
    ], { stdout: "pipe", stderr: "pipe" });
    const reader = (holder.stdout as ReadableStream<Uint8Array>).getReader();
    const chunk = await reader.read();
    reader.releaseLock();
    const readyText = chunk.value ? new TextDecoder().decode(chunk.value) : "";
    holder.kill("SIGKILL");
    await holder.exited;
    expect(readyText).toContain("READY");
    expect(lstatSync(sockPath).isSocket()).toBe(true);

    // Start real Atom on this profile's settings (port 0 so we never collide in parallel CI).
    const settingsObj = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
    settingsObj.port = 0;
    writeFileSync(join(dir, "settings.json"), `${JSON.stringify(settingsObj, null, 2)}\n`, { mode: 0o600 });

    const settings = readSettings({ AVIOOS_SETTINGS: join(dir, "settings.json") });
    const atom: Started = await start(settings, silentLog, { terminal: false });
    try {
      // Update profile settings.json with actual ephemeral port so CLI sends matching Host/Origin over Unix socket.
      settingsObj.port = atom.port;
      writeFileSync(join(dir, "settings.json"), `${JSON.stringify(settingsObj, null, 2)}\n`, { mode: 0o600 });
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);

      // 2. Active socket stops a second Atom from starting BEFORE opening its store.
      let secondErr: AtomError | null = null;
      try {
        const s2 = readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_SOCKET: sockPath });
        const a2 = await start(s2, silentLog, { terminal: false });
        await a2.stop();
      } catch (err) {
        if (err instanceof AtomError) secondErr = err;
        else throw err;
      }
      expect(secondErr?.code).toBe("settings.invalid");
      expect(secondErr?.message).toContain("already answering");

      // 3. Forwarded headers on Unix socket are refused (400 request.forwarded).
      const spoofed = await fetch(`http://localhost:${atom.port}/health`, {
        unix: sockPath,
        headers: { host: `localhost:${atom.port}`, "x-forwarded-for": "1.2.3.4" },
      } as RequestInit);
      expect(spoofed.status).toBe(400);
      expect((await spoofed.json()) as Record<string, unknown>).toEqual({ error: "request.forwarded" });

      // 4. Before login: CLI commands fail with `token.missing` (exit 1, empty stdout).
      const noTok = await dispatch(["ls", "--json"], baseCtx);
      expect(noTok.exitCode).toBe(EXIT_FAIL);
      expect(noTok.stdout).toBe("");
      expect(JSON.parse(noTok.stderr).error).toBe("token.missing");

      // 5. Setup first administrator strictly over the Unix socket (verifying requestIP === null is treated as this machine!).
      const setupCodeRes = await dispatch(["setup-code", "--json"], baseCtx);
      expect(setupCodeRes.exitCode).toBe(EXIT_OK);
      const { code: setupCode } = JSON.parse(setupCodeRes.stdout) as { code: string; until: string };
      const adminPassword = "cli-admin-strong-password-1234";
      const setupResp = await fetch(`http://localhost:${atom.port}/api/v1/setup`, {
        unix: sockPath,
        method: "POST",
        headers: {
          host: `localhost:${atom.port}`,
          origin: `http://localhost:${atom.port}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: setupCode, name: "owner@avioos.test", password: adminPassword }),
      } as RequestInit);
      expect(setupResp.status).toBe(201);

      // 6. `avioos login` with no-echo prompt (requesting permissions including `vault.write` + `system.get`).
      const loginIo = scriptedIO(["owner@avioos.test", adminPassword]);
      const loggedIn = await dispatch(
        ["login", "--password", "--permissions", "atom.get,atom.list,system.get,system.list,vault.read,vault.write", "--json"],
        { ...baseCtx, io: loginIo },
      );
      expect(loggedIn.exitCode).toBe(EXIT_OK);
      // Password prompt strictly used echo: false!
      expect(loginIo.prompts.find(p => p.prompt.toLowerCase().includes("password"))?.echo).toBe(false);
      const loginBody = JSON.parse(loggedIn.stdout) as { done: boolean; profile: string; user: string; permissions: string[] };
      expect(loginBody.done).toBe(true);
      expect(loginBody.user).toBe("owner@avioos.test");
      expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);

      // 7. Create a searchable atom in the kernel to test `ls`, `get`, and `search` over Unix socket.
      const ownerDir = (await atom.kernel.byUrn("userdirs"))!;
      const userDir = (await atom.kernel.children(ownerDir.id, { limit: 10 })).atoms.find(a => a.urn !== "userdir/root")!;
      const doc = await atom.kernel.create({
        parent_id: userDir.id,
        doc: { name: "Solar Inverter Manual", type: "atom.document" },
      });

      // `avioos ls` and `avioos get` (both by id and by path) and `avioos search` over the Unix socket!
      const lsRoots = await dispatch(["ls", "--json"], baseCtx);
      expect(lsRoots.exitCode).toBe(EXIT_OK);
      const rootsPage = JSON.parse(lsRoots.stdout) as { atoms: Array<{ name: string }> };
      expect(rootsPage.atoms.some(a => a.name === "system")).toBe(true);

      const lsSystem = await dispatch(["ls", "/system", "--json"], baseCtx);
      expect(lsSystem.exitCode).toBe(EXIT_OK);
      expect((JSON.parse(lsSystem.stdout) as { atoms: Array<{ name: string }> }).atoms.some(a => a.name === "types")).toBe(true);

      // `avioos ls` writes "More items follow." to stderr only when !json && page.next !== null.
      const manyFolder = await atom.kernel.create({ parent_id: userDir.id, doc: { name: "cli-many-ls", type: "atom.folder" } });
      await atom.kernel.transaction(async tx => {
        for (let i = 0; i < 101; i++) {
          await tx.create({ parent_id: manyFolder.id, doc: { name: `item-${String(i).padStart(3, "0")}`, type: "atom" } });
        }
      });
      try {
        const lsPlain = await dispatch(["ls", manyFolder.id], baseCtx);
        expect(lsPlain.exitCode).toBe(EXIT_OK);
        expect(lsPlain.stderr).toBe("More items follow.\n");
        const lsJson = await dispatch(["ls", manyFolder.id, "--json"], baseCtx);
        expect(lsJson.exitCode).toBe(EXIT_OK);
        expect(lsJson.stderr).toBe("");
        expect(lsSystem.stderr).toBe("");
        const lsSysPlain = await dispatch(["ls", "/system"], baseCtx);
        expect(lsSysPlain.exitCode).toBe(EXIT_OK);
        expect(lsSysPlain.stderr).toBe("");
      } finally {
        await atom.kernel.remove(manyFolder.id);
      }

      const gotById = await dispatch(["get", doc.id, "--json"], baseCtx);
      expect(gotById.exitCode).toBe(EXIT_OK);
      expect((JSON.parse(gotById.stdout) as { name: string }).name).toBe("Solar Inverter Manual");

      const gotByPath = await dispatch(["get", "/system/types", "--json"], baseCtx);
      expect(gotByPath.exitCode).toBe(EXIT_OK);
      expect((JSON.parse(gotByPath.stdout) as { name: string }).name).toBe("types");

      const searched = await dispatch(["search", "inverter", "--in", "names", "--json"], baseCtx);
      expect(searched.exitCode).toBe(EXIT_OK);
      const found = JSON.parse(searched.stdout) as { atoms: Array<{ id: string; found: string }> };
      expect(found.atoms.some(a => a.id === doc.id && a.found === "name")).toBe(true);

      // 8. `avioos vault set` via TTY (no echo) AND via piped stdin (<= 32,768 bytes, stripping 1 final newline; > 32,768 refused).
      const secretVal1 = "super-secret-tty-value-12345";
      const vaultTtyIo = scriptedIO([secretVal1], { isTTY: true });
      const v1 = await dispatch(["vault", "set", "api_key", "--json"], { ...baseCtx, io: vaultTtyIo });
      expect(v1.exitCode).toBe(EXIT_OK);
      expect(vaultTtyIo.prompts[0]?.echo).toBe(false);
      expect(v1.stdout).not.toContain(secretVal1);
      expect(v1.stderr).not.toContain(secretVal1);
      expect(JSON.parse(v1.stdout)).toMatchObject({ profile: "default", done: true, name: "api_key", version: 1 });

      // Piped stdin with exact 32,768 bytes + 1 trailing newline -> accepted; 32,769 bytes -> refused!
      const exact32k = "x".repeat(32_768);
      const v2 = await dispatch(["vault", "set", "big_key", "--json"], {
        ...baseCtx,
        io: scriptedIO([], { isTTY: false, rawStdin: Buffer.from(`${exact32k}\n`, "utf8") }),
      });
      expect(v2.exitCode).toBe(EXIT_OK);
      expect(v2.stdout).not.toContain(exact32k);

      const over32k = "y".repeat(32_769);
      const vTooBig = await dispatch(["vault", "set", "too_big", "--json"], {
        ...baseCtx,
        io: scriptedIO([], { isTTY: false, rawStdin: Buffer.from(`${over32k}\n`, "utf8") }),
      });
      expect(vTooBig.exitCode).toBe(EXIT_USAGE);
      expect(vTooBig.stdout).toBe("");
      expect(vTooBig.stderr).not.toContain(over32k);

      // 9. `avioos token list|create|revoke` signs in fresh each time (works even after deleting profile token!).
      rmSync(join(dir, "token"), { force: true });
      const tokList = await dispatch(["token", "list", "--password", "--json"], {
        ...baseCtx,
        io: scriptedIO(["owner@avioos.test", adminPassword]),
      });
      expect(tokList.exitCode).toBe(EXIT_OK);
      expect((JSON.parse(tokList.stdout) as { tokens: unknown[] }).tokens.length).toBeGreaterThanOrEqual(1);

      const tokCreated = await dispatch(["token", "create", "ci-bot", "--password", "--permissions", "atom.get", "--days", "7", "--json"], {
        ...baseCtx,
        io: scriptedIO(["owner@avioos.test", adminPassword]),
      });
      expect(tokCreated.exitCode).toBe(EXIT_OK);
      const madeTok = JSON.parse(tokCreated.stdout) as { id: string; token: string };
      expect(madeTok.token).toStartWith("atom_");

      const tokRevoked = await dispatch(["token", "revoke", madeTok.id, "--password", "--json"], {
        ...baseCtx,
        io: scriptedIO(["owner@avioos.test", adminPassword]),
      });
      expect(tokRevoked.exitCode).toBe(EXIT_OK);
      expect(JSON.parse(tokRevoked.stdout)).toEqual({ done: true, id: madeTok.id });

      // 10. `avioos login` with 2FA (TOTP second step): handles step_required and asks for confirmation code without echo.
      // Enable TOTP for owner@avioos.test over the Unix socket.
      const signRes = await fetch(`http://localhost:${atom.port}/api/v1/sign-in/password`, {
        unix: sockPath,
        method: "POST",
        headers: { host: `localhost:${atom.port}`, origin: `http://localhost:${atom.port}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "owner@avioos.test", password: adminPassword }),
      } as RequestInit);
      const signCookie = signRes.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const { guard: signGuard } = (await signRes.json()) as { guard: string };
      const totpStart = await fetch(`http://localhost:${atom.port}/api/v1/me/ways/app`, {
        unix: sockPath,
        method: "POST",
        headers: {
          host: `localhost:${atom.port}`,
          origin: `http://localhost:${atom.port}`,
          cookie: signCookie,
          "x-atom-guard": signGuard,
          "content-type": "application/json",
        },
        body: JSON.stringify({ current: adminPassword }),
      } as RequestInit);
      expect(totpStart.status).toBe(201);
      const { secret: totpSecret } = (await totpStart.json()) as { secret: string };
      const decodeBase32 = (s: string): Uint8Array => {
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        let bits = 0;
        let value = 0;
        const out: number[] = [];
        for (const ch of s.replace(/=+$/, "").toUpperCase()) {
          const idx = alphabet.indexOf(ch);
          if (idx < 0) continue;
          value = (value << 5) | idx;
          bits += 5;
          if (bits >= 8) {
            bits -= 8;
            out.push((value >>> bits) & 0xff);
          }
        }
        return new Uint8Array(out);
      };
      const confirmCode = codeAt(decodeBase32(totpSecret), stepOf(Date.now()));
      const totpConfirm = await fetch(`http://localhost:${atom.port}/api/v1/me/ways/app/confirm`, {
        unix: sockPath,
        method: "POST",
        headers: {
          host: `localhost:${atom.port}`,
          origin: `http://localhost:${atom.port}`,
          cookie: signCookie,
          "x-atom-guard": signGuard,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: confirmCode }),
      } as RequestInit);
      expect(totpConfirm.status).toBe(200);
      const { recovery: recoveryCodes } = (await totpConfirm.json()) as { recovery: string[] };

      // Now run `avioos login` with 2FA enabled (using two distinct recovery codes so we don't wait 30s for TOTP step!).
      const io2fa = scriptedIO(["owner@avioos.test", adminPassword, recoveryCodes[0]!, recoveryCodes[1]!]);
      const login2fa = await dispatch(["login", "--password", "--json"], { ...baseCtx, io: io2fa });
      expect(login2fa.exitCode).toBe(EXIT_OK);
      expect(io2fa.prompts.filter(p => !p.echo).length).toBe(3); // password + 2FA step + A27 confirmation code
      const login2faJson = JSON.parse(login2fa.stdout) as { done: boolean; permissions: string[]; ends: string };
      expect(login2faJson.done).toBe(true);
      expect(login2faJson.permissions).toEqual(["atom.get", "atom.list"]);
      expect(Date.parse(login2faJson.ends) - Date.now()).toBeGreaterThan(80 * 86_400_000);

      // Dot-segment route traversal (`..`) refused before touching parent API routes (M4).
      const dotVault = await dispatch(["vault", "set", "..", "--json"], { ...baseCtx, io: scriptedIO([], { isTTY: false, rawStdin: Buffer.from("secret") }) });
      expect(dotVault.exitCode).toBe(EXIT_USAGE);
      expect(JSON.parse(dotVault.stderr).error).toBe("input.invalid");
      const dotGet = await dispatch(["get", "..", "--json"], baseCtx);
      expect(dotGet.exitCode).toBe(EXIT_USAGE);
      const dotRevoke = await dispatch(["token", "revoke", "..", "--json"], baseCtx);
      expect(dotRevoke.exitCode).toBe(EXIT_USAGE);

      // Local profile with `socket: null` refuses to fall back to TCP (M1).
      const origSettings = readFileSync(join(dir, "settings.json"), "utf8");
      try {
        const tampered = { ...JSON.parse(origSettings), socket: null };
        writeFileSync(join(dir, "settings.json"), JSON.stringify(tampered), { mode: 0o600 });
        const noSock = await dispatch(["ls", "--json"], baseCtx);
        expect(noSock.exitCode).toBe(EXIT_FAIL);
        expect(JSON.parse(noSock.stderr).error).toBe("settings.invalid");
      } finally {
        writeFileSync(join(dir, "settings.json"), origSettings, { mode: 0o600 });
      }
    } finally {
      await atom.stop();
    }
    // Clean shutdown removed the Unix socket file!
    expect(existsSync(sockPath)).toBe(false);

    // Security hygiene: `removeDirNoFollow` refuses symlinked parent; `removeLocalProfileKey` never deletes another profile's key.
    const secHome = freshHome("sec");
    const outsideDir = join(secHome.home, "outside");
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(outsideDir, "keep.txt"), "precious");
    const linkParent = join(secHome.home, "link-parent");
    symlinkSync(outsideDir, linkParent);
    expect(() => removeDirNoFollow(join(linkParent, "keep.txt"), linkParent)).toThrow();
    expect(existsSync(join(outsideDir, "keep.txt"))).toBe(true);

    const kc = memoryKeychain({ victim: "aa".repeat(32) });
    const fakeProfile = {
      kind: "local" as const,
      name: "attacker",
      dir: join(secHome.home, "attacker"),
      settingsPath: join(secHome.home, "attacker", "settings.json"),
      settings: { store: "", files: "", key_file: "keychain:victim", port: 4280, socket: "/tmp/s", logs: "" },
      tokenPath: join(secHome.home, "attacker", "token"),
      origin: "http://localhost:4280",
    };
    removeLocalProfileKey({ env: secHome.env, platform: "darwin", channel: "stable", keychain: kc }, fakeProfile);
    expect(kc.get("victim")).toBe("aa".repeat(32));

    // AVIOOS_PROFILE env var & missing profile -> profile.not_found.
    const envMissing = await dispatch(["ls", "--json"], { ...baseCtx, env: { ...env, AVIOOS_PROFILE: "does-not-exist" } });
    expect(envMissing.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(envMissing.stderr).error).toBe("profile.not_found");
  }, 30_000);
});

describe("DI1, DI8, DI13 (#125): Unix socket sun_path fallback/refusal and `avioos serve --profile`", () => {
  test("DI8 DI13 (#125): profile create falls back to <dataDir>/run/<hash>.sock on long paths, refuses before side effects when even short path overflows, and cleans up on remove/uninstall", async () => {
    // 1. Long macOS-style HOME + 32-char profile name:
    //    `<profile>/avioos.sock` > 103 bytes, while `<dataDir>/run/<12hex>.sock` <= 103 bytes.
    const macHome = join(root, "u-mac-longhome");
    mkdirSync(macHome, { recursive: true, mode: 0o700 });
    const macEnv = { HOME: macHome, XDG_CONFIG_HOME: join(macHome, "c"), USER: "tester" };
    const longName = "a-very-long-profile-name-32chars"; // 32 chars (max allowed by DI3)
    const primaryMac = join(profileDir(longName, macEnv, "darwin"), "avioos.sock");
    const fallbackMac = shortSocketPath(longName, macEnv, "darwin");
    expect(Buffer.byteLength(primaryMac, "utf8")).toBeGreaterThan(103);
    expect(Buffer.byteLength(fallbackMac, "utf8")).toBeLessThanOrEqual(103);

    const macCtx: DispatchContext = {
      env: macEnv,
      platform: "darwin",
      version: { version: "0.0.0-dev", channel: "dev", commit: "test" },
      runner: mockRunner().runner,
      isPortFree: async () => true,
    };
    const createdLong = await dispatch(["profile", "create", longName, "--json"], macCtx);
    expect(createdLong.exitCode).toBe(EXIT_OK);

    const loaded = loadProfile({ env: macEnv, platform: "darwin", channel: "dev" }, longName);
    expect(loaded.kind).toBe("local");
    if (loaded.kind !== "local") throw new Error("expected local");
    expect(loaded.settings.socket).toBe(fallbackMac);
    expect(statSync(runDir(macEnv, "darwin")).mode & 0o777).toBe(0o700);

    // `readSettings` accepts the profile's settings.json under macOS's 103-byte limit.
    const parsedMac = readSettings({ AVIOOS_SETTINGS: loaded.settingsPath }, { platform: "darwin" });
    expect(parsedMac.socket).toBe(fallbackMac);

    // Real Atom start + Unix socket probe on the Tier-2 fallback socket (when running on current platform).
    const realHome = join(root, "r-real-longhome");
    mkdirSync(realHome, { recursive: true, mode: 0o700 });
    const realEnv = {
      HOME: realHome,
      XDG_DATA_HOME: join(realHome, "xdg-data-deep-directory-name"),
      XDG_CONFIG_HOME: join(realHome, "c"),
      USER: "tester",
    };
    const realPrimary = join(profileDir(longName, realEnv, process.platform), "avioos.sock");
    const realFallback = shortSocketPath(longName, realEnv, process.platform);
    const realMax = process.platform === "darwin" ? 103 : 107;
    expect(Buffer.byteLength(realPrimary, "utf8")).toBeGreaterThan(realMax);
    expect(Buffer.byteLength(realFallback, "utf8")).toBeLessThanOrEqual(realMax);

    const realCtx: DispatchContext = {
      env: realEnv,
      platform: process.platform,
      version: { version: "0.0.0-dev", channel: "dev", commit: "test" },
      runner: mockRunner().runner,
      isPortFree: async () => true,
    };
    expect((await dispatch(["profile", "create", longName, "--json"], realCtx)).exitCode).toBe(EXIT_OK);
    const realLoaded = loadProfile({ env: realEnv, platform: process.platform, channel: "dev" }, longName);
    if (realLoaded.kind !== "local") throw new Error("expected local");
    expect(realLoaded.settings.socket).toBe(realFallback);

    const realSettingsObj = JSON.parse(readFileSync(realLoaded.settingsPath, "utf8")) as Record<string, unknown>;
    realSettingsObj.port = 0;
    writeFileSync(realLoaded.settingsPath, `${JSON.stringify(realSettingsObj, null, 2)}\n`, { mode: 0o600 });
    const atom = await start(readSettings({ AVIOOS_SETTINGS: realLoaded.settingsPath }), silentLog, { terminal: false });
    try {
      const healthRes = await fetch(`http://localhost:${atom.port}/health`, {
        unix: realFallback,
        headers: { host: `localhost:${atom.port}` },
      } as RequestInit);
      expect(healthRes.status).toBe(200);
      expect(lstatSync(realFallback).isSocket()).toBe(true);
    } finally {
      await atom.stop();
    }
    expect(existsSync(realFallback)).toBe(false);

    // Security check: `removeLocalProfileSocket` never removes another profile's socket or a non-socket file.
    const decoySock = shortSocketPath("other-profile", realEnv, process.platform);
    writeFileSync(decoySock, "not-a-socket");
    expect(
      removeLocalProfileSocket(
        { env: realEnv, platform: process.platform, channel: "dev" },
        { ...realLoaded, settings: { ...realLoaded.settings, socket: decoySock } },
      ),
    ).toBe(false);
    expect(existsSync(decoySock)).toBe(true);
    rmSync(decoySock, { force: true });

    // `profile remove --remove-data` removes empty `<dataDir>/run`.
    const rmRes = await dispatch(["profile", "remove", longName, "--remove-data", "--yes", "--json"], realCtx);
    expect(rmRes.exitCode).toBe(EXIT_OK);
    expect(existsSync(runDir(realEnv, process.platform))).toBe(false);

    // `uninstall --remove-data` also cleans up `<dataDir>/run` and `<dataDir>` even when profile was never started.
    const binPath = join(macHome, "avioos");
    writeFileSync(binPath, "bin", { mode: 0o755 });
    const unRes = await dispatch(["uninstall", "--remove-data", "--yes", "--json"], {
      ...macCtx,
      execPath: binPath,
      isHomebrew: false,
    });
    expect(unRes.exitCode).toBe(EXIT_OK);
    expect(existsSync(runDir(macEnv, "darwin"))).toBe(false);
    expect(existsSync(dataDir(macEnv, "darwin"))).toBe(false);

    // 2. Excessively long HOME where EVEN `<dataDir>/run/<12hex>.sock` exceeds 103 bytes (macOS) / 107 bytes (Linux):
    //    `profile create` refuses with `settings.invalid` BEFORE creating any folder, port, or key!
    const tooLongMacHome = join(root, "very-long-scratch-home-directory-simulating-macos-var-folders-t-tmp");
    const tooLongMacEnv = { HOME: tooLongMacHome, XDG_CONFIG_HOME: join(tooLongMacHome, "c"), USER: "tester" };
    expect(Buffer.byteLength(shortSocketPath("try", tooLongMacEnv, "darwin"), "utf8")).toBeGreaterThan(103);

    const failMac = await dispatch(["profile", "create", "try", "--json"], {
      env: tooLongMacEnv,
      platform: "darwin",
      version: { version: "0.0.0-dev", channel: "dev", commit: "test" },
      runner: mockRunner().runner,
      isPortFree: async () => true,
    });
    expect(failMac.exitCode).toBe(EXIT_FAIL);
    expect(failMac.stdout).toBe("");
    expect(JSON.parse(failMac.stderr).error).toBe("settings.invalid");
    expect(JSON.parse(failMac.stderr).message).toContain("103 bytes");
    // Zero side effects on filesystem!
    expect(existsSync(tooLongMacHome)).toBe(false);

    const tooLongLinData = join(root, "very-long-linux-xdg-data-home-directory-exceeding-sun-path-limit-of-107-bytes-for-test");
    const tooLongLinEnv = { HOME: root, XDG_DATA_HOME: tooLongLinData, XDG_CONFIG_HOME: join(root, "no-cfg"), USER: "tester" };
    expect(Buffer.byteLength(shortSocketPath("try", tooLongLinEnv, "linux"), "utf8")).toBeGreaterThan(107);
    const failLin = await dispatch(["profile", "create", "try", "--json"], {
      env: tooLongLinEnv,
      platform: "linux",
      version: { version: "0.0.0-dev", channel: "dev", commit: "test" },
      runner: mockRunner().runner,
      isPortFree: async () => true,
    });
    expect(failLin.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(failLin.stderr).error).toBe("settings.invalid");
    expect(JSON.parse(failLin.stderr).message).toContain("107 bytes");
    expect(existsSync(tooLongLinData)).toBe(false);
  });

  test("DI1 (#125): `avioos --profile <name> serve` loads that local profile's settings.json, ignores AVIOOS_PROFILE alone, and refuses conflicts/remote/missing", async () => {
    const { home, env } = freshHome("serve-prof");
    const captured: { env: Record<string, string | undefined> | null } = { env: null };
    const takeCaptured = () => {
      const e = captured.env;
      captured.env = null;
      return e;
    };
    const baseCtx: DispatchContext = {
      env,
      platform: process.platform,
      version: { version: "0.0.0-dev", channel: "dev", commit: "test" },
      runner: mockRunner().runner,
      isPortFree: async () => true,
      serve: async e => {
        captured.env = e;
        return 0;
      },
    };

    // 1. Missing profile (including uncreated `default`) -> `profile.not_found`, never auto-creates!
    const missingDef = await dispatch(["--profile", "default", "serve"], baseCtx);
    expect(missingDef.exitCode).toBe(EXIT_FAIL);
    expect(missingDef.stdout).toBe("");
    expect(missingDef.stderr).toContain("profile.not_found");
    expect(existsSync(profileDir("default", env, process.platform))).toBe(false);

    // 2. Invalid profile name -> `profile.invalid`.
    const badName = await dispatch(["serve", "--profile", "BAD!"], baseCtx);
    expect(badName.exitCode).toBe(EXIT_FAIL);
    expect(badName.stderr).toContain("profile.invalid");

    // 3. Create local profile `work` and remote profile `cloud`.
    expect((await dispatch(["profile", "create", "work", "--json"], baseCtx)).exitCode).toBe(EXIT_OK);
    const tokFile = join(home, "remote.tok");
    writeFileSync(tokFile, "tok-secret\n", { mode: 0o600 });
    expect((await dispatch(["profile", "add", "cloud", "https://cloud.example.com", "--token-file", tokFile, "--json"], baseCtx)).exitCode).toBe(EXIT_OK);

    // 4. Both `--profile work serve` and `serve --profile work` pass AVIOOS_SETTINGS=<work>/settings.json + preserve env overrides.
    const expectedSettings = join(profileDir("work", env, process.platform), "settings.json");
    const r1 = await dispatch(["--profile", "work", "serve"], { ...baseCtx, env: { ...env, AVIOOS_PORT: "4399" } });
    expect(r1.exitCode).toBe(EXIT_OK);
    const env1 = takeCaptured();
    expect(env1?.AVIOOS_SETTINGS).toBe(expectedSettings);
    expect(env1?.AVIOOS_PORT).toBe("4399");
    // Verify `readSettings` loads the profile's settings cleanly with the env override!
    const parsed = readSettings(env1!);
    expect(parsed.port).toBe(4399);
    expect(parsed.store).toBe(join(profileDir("work", env, process.platform), "atom.db"));

    const r2 = await dispatch(["serve", "--profile", "work"], baseCtx);
    expect(r2.exitCode).toBe(EXIT_OK);
    expect(takeCaptured()?.AVIOOS_SETTINGS).toBe(expectedSettings);

    // 5. Plain `avioos serve` with `AVIOOS_PROFILE=work` in env strictly IGNORES `AVIOOS_PROFILE` (A47 / DI1 / DI12).
    const envOnly = await dispatch(["serve"], { ...baseCtx, env: { ...env, AVIOOS_PROFILE: "work", AVIOOS_STORE: ":memory:" } });
    expect(envOnly.exitCode).toBe(EXIT_OK);
    const envOnlyCaptured = takeCaptured();
    expect(envOnlyCaptured?.AVIOOS_SETTINGS).toBeUndefined();
    expect(envOnlyCaptured?.AVIOOS_STORE).toBe(":memory:");

    // 6. `--profile` combined with `AVIOOS_SETTINGS` -> `input.invalid` (exit 2).
    const conflict = await dispatch(["--profile", "work", "serve"], {
      ...baseCtx,
      env: { ...env, AVIOOS_SETTINGS: "/tmp/other.json" },
    });
    expect(conflict.exitCode).toBe(EXIT_USAGE);
    expect(conflict.stderr).toContain("input.invalid");

    // 7. Remote profile refused on `serve` (`input.invalid`, exit 2).
    const remoteRes = await dispatch(["--profile", "cloud", "serve"], baseCtx);
    expect(remoteRes.exitCode).toBe(EXIT_USAGE);
    expect(remoteRes.stderr).toContain("input.invalid");

    // 8. `--json` still refused with `--profile`.
    const jsonRes = await dispatch(["--profile", "work", "serve", "--json"], baseCtx);
    expect(jsonRes.exitCode).toBe(EXIT_USAGE);
    expect(jsonRes.stdout).toBe("");
    expect(JSON.parse(jsonRes.stderr).error).toBe("input.invalid");

    // 9. A37 / DI2: when `dispatch` uses `process.env` directly, `AVIOOS_KEY` and `ATOM_KEY` are scrubbed from `process.env`
    //    while still delivered to `serveEnv` for `readSettings` validation!
    const savedHome = process.env.HOME;
    const savedXdgData = process.env.XDG_DATA_HOME;
    const savedXdgCfg = process.env.XDG_CONFIG_HOME;
    const savedKey = process.env.AVIOOS_KEY;
    const savedOldKey = process.env.ATOM_KEY;
    try {
      process.env.HOME = env.HOME;
      process.env.XDG_DATA_HOME = env.XDG_DATA_HOME;
      process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
      process.env.AVIOOS_KEY = "aa".repeat(32);
      process.env.ATOM_KEY = "bb".repeat(32);
      const procRes = await dispatch(["--profile", "work", "serve"], {
        platform: process.platform,
        version: { version: "0.0.0-dev", channel: "dev", commit: "test" },
        runner: mockRunner().runner,
        serve: async e => {
          captured.env = e;
          return 0;
        },
      });
      expect(procRes.exitCode).toBe(EXIT_OK);
      expect(process.env.AVIOOS_KEY).toBeUndefined();
      expect(process.env.ATOM_KEY).toBeUndefined();
      const procCaptured = takeCaptured();
      expect(procCaptured?.AVIOOS_KEY).toBe("aa".repeat(32));
      expect(procCaptured?.ATOM_KEY).toBe("bb".repeat(32));
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedXdgData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedXdgData;
      if (savedXdgCfg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdgCfg;
      if (savedKey === undefined) delete process.env.AVIOOS_KEY; else process.env.AVIOOS_KEY = savedKey;
      if (savedOldKey === undefined) delete process.env.ATOM_KEY; else process.env.ATOM_KEY = savedOldKey;
    }
  });
});

describe("PT16: avioos status process tracking reporting (macOS and Linux)", () => {
  test("PT16: probeProcessTracking reports macos.uniqueid, linux.subreaper, linux.pid1, and degraded fallback codes cleanly", () => {
    const okMacLib = {
      listAllPids: () => [42],
      readBsdInfo: () => ({ pid: 42, ppid: 1, startTimeUs: "1000", name: "avioos" }),
      readUniqInfo: () => ({ uniqueId: "777", parentUniqueId: "1" }),
      readKinfoProc: () => ({ pid: 42, ppid: 1, startTimeUs: "1000", name: "avioos" }),
    };
    expect(probeProcessTracking({ platform: "darwin", selfPid: 42, running: true, macLib: okMacLib })).toEqual({
      platform: "darwin",
      mode: "macos.uniqueid",
      degraded: false,
    });
    expect(
      probeProcessTracking({
        platform: "darwin",
        selfPid: 42,
        running: false,
        macLib: { ...okMacLib, readUniqInfo: () => null },
      }),
    ).toEqual({
      platform: "darwin",
      mode: "macos.pid_starttime",
      degraded: true,
      detail: "flavor17_unavailable",
    });
    expect(probeProcessTracking({ platform: "darwin", selfPid: 42, running: false, macLib: null })).toEqual({
      platform: "darwin",
      mode: "macos.pid_starttime",
      degraded: true,
      detail: "flavor17_unavailable",
    });

    if (process.platform === "darwin") {
      expect(probeProcessTracking({ running: false })).toEqual({
        platform: "darwin",
        mode: "macos.uniqueid",
        degraded: false,
      });
    }

    const okLibc = {
      waitpidNoHang: () => 0,
      setChildSubreaper: () => 0,
      getChildSubreaper: () => 0,
    };
    expect(probeProcessTracking({ platform: "linux", selfPid: 42, running: true, servicePid: 42, linuxLibc: okLibc })).toEqual({
      platform: "linux",
      mode: "linux.subreaper",
      degraded: false,
    });

    expect(probeProcessTracking({ platform: "linux", selfPid: 1, running: true, linuxLibc: okLibc })).toEqual({
      platform: "linux",
      mode: "linux.pid1",
      degraded: false,
    });

    expect(probeProcessTracking({ platform: "linux", selfPid: 25, running: true, servicePid: 1, linuxLibc: okLibc })).toEqual({
      platform: "linux",
      mode: "linux.pid1",
      degraded: false,
    });

    expect(
      probeProcessTracking({
        platform: "linux",
        selfPid: 42,
        running: false,
        linuxLibc: { waitpidNoHang: () => 0, setChildSubreaper: () => -1, getChildSubreaper: () => 0 },
      }),
    ).toEqual({
      platform: "linux",
      mode: "linux.pid_starttime",
      degraded: true,
      detail: "subreaper_unavailable",
    });

    expect(
      probeProcessTracking({
        platform: "linux",
        selfPid: 1,
        running: true,
        linuxLibc: null,
      }),
    ).toEqual({
      platform: "linux",
      mode: "linux.pid_starttime",
      degraded: true,
      detail: "waitpid_unavailable",
    });
  });

  test("PT16: avioos status includes process_tracking in --json (exit 0 and exit 3) and prints plain human fallback text only when degraded", async () => {
    const { env } = freshHome("pt16");
    const systemdRunning = mockRunner((cmd, args) => {
      if (cmd === "systemctl" && args.includes("show")) {
        return { exitCode: 0, stdout: "ActiveState=active\nMainPID=4242\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }).runner;
    const systemdStopped = mockRunner((cmd, args) => {
      if (cmd === "systemctl" && args.includes("show")) {
        return { exitCode: 0, stdout: "ActiveState=inactive\nMainPID=0\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }).runner;

    // 1. Running (exit 0), not degraded: --json has process_tracking, text has NO fallback warning.
    const okJson = await dispatch(["status", "--json"], {
      env,
      platform: "linux",
      runner: systemdRunning,
      version: { version: "0.1.0-beta.9", channel: "beta", commit: "abc1234" },
      probeTracking: () => ({ platform: "linux", mode: "linux.subreaper", degraded: false }),
    });
    expect(okJson.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(okJson.stdout).process_tracking).toEqual({
      platform: "linux",
      mode: "linux.subreaper",
      degraded: false,
    });

    const okText = await dispatch(["status"], {
      env,
      platform: "linux",
      runner: systemdRunning,
      version: { version: "0.1.0-beta.9", channel: "beta", commit: "abc1234" },
      probeTracking: () => ({ platform: "linux", mode: "linux.subreaper", degraded: false }),
    });
    expect(okText.exitCode).toBe(EXIT_OK);
    expect(okText.stdout).not.toContain(CLI_WORDS.processTrackingFallback);

    // 2. Stopped (exit 3), degraded: --json carries static detail, text prints exact plain sentence.
    const degJson = await dispatch(["status", "--json"], {
      env,
      platform: "linux",
      runner: systemdStopped,
      version: { version: "0.1.0-beta.9", channel: "beta", commit: "abc1234" },
      probeTracking: () => ({
        platform: "linux",
        mode: "linux.pid_starttime",
        degraded: true,
        detail: "subreaper_unavailable",
      }),
    });
    expect(degJson.exitCode).toBe(EXIT_STOPPED);
    expect(JSON.parse(degJson.stdout).process_tracking).toEqual({
      platform: "linux",
      mode: "linux.pid_starttime",
      degraded: true,
      detail: "subreaper_unavailable",
    });

    const degText = await dispatch(["status"], {
      env,
      platform: "linux",
      runner: systemdStopped,
      version: { version: "0.1.0-beta.9", channel: "beta", commit: "abc1234" },
      probeTracking: () => ({
        platform: "linux",
        mode: "linux.pid_starttime",
        degraded: true,
        detail: "waitpid_unavailable",
      }),
    });
    expect(degText.exitCode).toBe(EXIT_STOPPED);
    expect(degText.stdout).toContain("On this computer avioos may miss a program that a flow leaves in the background.");
    expect(degText.stdout).not.toContain("waitpid_unavailable");

    // 3. macOS flavor 17 fallback: --json reports flavor17_unavailable, text prints exact plain sentence.
    const macDegJson = await dispatch(["status", "--json"], {
      env,
      platform: "darwin",
      runner: mockRunner(() => ({ exitCode: 113, stdout: "", stderr: "" })).runner,
      version: { version: "0.1.0-beta.10", channel: "beta", commit: "abc1234" },
      probeTracking: () => ({
        platform: "darwin",
        mode: "macos.pid_starttime",
        degraded: true,
        detail: "flavor17_unavailable",
      }),
    });
    expect(macDegJson.exitCode).toBe(EXIT_STOPPED);
    expect(JSON.parse(macDegJson.stdout).process_tracking).toEqual({
      platform: "darwin",
      mode: "macos.pid_starttime",
      degraded: true,
      detail: "flavor17_unavailable",
    });

    const macDegText = await dispatch(["status"], {
      env,
      platform: "darwin",
      runner: mockRunner(() => ({ exitCode: 113, stdout: "", stderr: "" })).runner,
      version: { version: "0.1.0-beta.10", channel: "beta", commit: "abc1234" },
      probeTracking: () => ({
        platform: "darwin",
        mode: "macos.pid_starttime",
        degraded: true,
        detail: "flavor17_unavailable",
      }),
    });
    expect(macDegText.exitCode).toBe(EXIT_STOPPED);
    expect(macDegText.stdout).toContain(CLI_WORDS.processTrackingFallback);
    expect(macDegText.stdout).not.toContain("flavor17_unavailable");
  });
});

describe("PT12: CLI stop, profile remove, and uninstall crash-leftover recovery", () => {
  const isAlive = (pid: number): boolean => {
    if (!isValidPid(pid)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function spawnLeftoverRecord(runningDir: string): Promise<{ pid: number; recordPath: string; folderPath: string }> {
    mkdirSync(runningDir, { recursive: true, mode: 0o700 });
    const deadOwner = spawn(["/bin/sh", "-c", "exit 0"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const deadOwnerPid = deadOwner.pid;
    await deadOwner.exited;

    const leftover = spawn(["/bin/sh", "-c", "trap '' TERM; while :; do sleep 1; done"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    leftover.unref();
    const pid = leftover.pid;
    const row = process.platform === "darwin" ? readMacProcess(pid, true) : readLinuxProcess(pid);
    expect(row).not.toBeNull();
    const bootId = readHostBootId(process.platform)!;
    expect(bootId).not.toBeNull();
    const pidNs = process.platform === "linux" ? readHostLinuxPidNs("linux")! : undefined;

    const uuid = crypto.randomUUID();
    const folderPath = join(runningDir, uuid);
    mkdirSync(folderPath, { mode: 0o700 });
    const recordPath = join(runningDir, `${uuid}.process.json`);
    writeFileSync(
      recordPath,
      JSON.stringify({
        version: 1,
        boot_id: bootId,
        ...(pidNs !== undefined ? { pid_ns: pidNs } : {}),
        owner: { pid: deadOwnerPid, startTime: "1" },
        root: {
          pid: row!.pid,
          startTime: row!.startTime,
          ...("uniqueId" in row! && row.uniqueId !== undefined ? { uniqueId: row.uniqueId } : {}),
        },
        descendants: [],
      }),
      { mode: 0o600 },
    );
    return { pid, recordPath, folderPath };
  }

  test("PT12: avioos stop, profile remove, and uninstall end dead-owner crash leftovers after confirming no Atom runs and safely skip :memory:, remote files, missing/symlink running", async () => {
    const { home, env } = freshHome("pt12-cli");
    const stoppedRunner: CommandRunner = (cmd, args) => {
      if (cmd.endsWith("launchctl") && args[0] === "print") return { exitCode: 113, stdout: "", stderr: "" };
      if (cmd === "systemctl" && args[1] === "show") return { exitCode: 0, stdout: "ActiveState=inactive\nMainPID=0\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const baseCtx: DispatchContext = {
      env,
      platform: process.platform,
      execPath: join(home, "bin", "avioos"),
      isHomebrew: false,
      version: { version: "0.1.0-beta.10", channel: "beta", commit: "test" },
      runner: stoppedRunner,
      keychain: memoryKeychain(),
      isPortFree: async () => true,
    };
    const pidsToClean: number[] = [];

    try {
      // 1. `avioos stop` sweeps dead-owner crash leftover in `<profile>/files/running`.
      expect((await dispatch(["profile", "create", "alpha", "--json"], baseCtx)).exitCode).toBe(EXIT_OK);
      const alphaDir = profileDir("alpha", env, process.platform);
      const alphaLeft = await spawnLeftoverRecord(join(alphaDir, "files", "running"));
      pidsToClean.push(alphaLeft.pid);
      expect(isAlive(alphaLeft.pid)).toBe(true);

      const stopRes = await dispatch(["--profile", "alpha", "stop", "--json"], baseCtx);
      expect(stopRes.exitCode).toBe(EXIT_OK);
      const dl1 = performance.now() + 3_000;
      while (performance.now() < dl1 && isAlive(alphaLeft.pid)) await Bun.sleep(15);
      expect(isAlive(alphaLeft.pid)).toBe(false);
      expect(existsSync(alphaLeft.recordPath)).toBe(false);
      expect(existsSync(alphaLeft.folderPath)).toBe(false);

      // 2. `avioos profile remove --remove-data --yes` ends leftover BEFORE removing profile data!
      const alphaLeft2 = await spawnLeftoverRecord(join(alphaDir, "files", "running"));
      pidsToClean.push(alphaLeft2.pid);
      const rmRes = await dispatch(["profile", "remove", "alpha", "--remove-data", "--yes", "--json"], baseCtx);
      expect(rmRes.exitCode).toBe(EXIT_OK);
      const dl2 = performance.now() + 3_000;
      while (performance.now() < dl2 && isAlive(alphaLeft2.pid)) await Bun.sleep(15);
      expect(isAlive(alphaLeft2.pid)).toBe(false);
      expect(existsSync(alphaDir)).toBe(false);

      // 3. `avioos uninstall --remove-data --yes` ends leftover BEFORE removing profile data!
      expect((await dispatch(["profile", "create", "beta", "--json"], baseCtx)).exitCode).toBe(EXIT_OK);
      const betaDir = profileDir("beta", env, process.platform);
      const betaLeft = await spawnLeftoverRecord(join(betaDir, "files", "running"));
      pidsToClean.push(betaLeft.pid);
      const unRes = await dispatch(["uninstall", "--remove-data", "--yes", "--json"], baseCtx);
      expect(unRes.exitCode).toBe(EXIT_OK);
      const dl3 = performance.now() + 3_000;
      while (performance.now() < dl3 && isAlive(betaLeft.pid)) await Bun.sleep(15);
      expect(isAlive(betaLeft.pid)).toBe(false);
      expect(existsSync(betaDir)).toBe(false);

      // 4. Safe skips (`:memory:`, remote `s3://`, missing `running`, symlink `running`) + live-Atom guard!
      expect((await dispatch(["profile", "create", "safe", "--json"], baseCtx)).exitCode).toBe(EXIT_OK);
      const safeProfile = loadProfile({ env, platform: process.platform, channel: "beta" }, "safe");
      expect(safeProfile.kind).toBe("local");
      if (safeProfile.kind === "local") {
        // Missing `running/` -> null (safe skip)
        expect(resolveProfileRunningDir(safeProfile)).toBeNull();
        // `:memory:` store -> null
        expect(resolveProfileRunningDir({ ...safeProfile, settings: { ...safeProfile.settings, store: ":memory:" } })).toBeNull();
        // Remote `s3://` files -> null
        expect(resolveProfileRunningDir({ ...safeProfile, settings: { ...safeProfile.settings, files: "s3://bucket/prefix" } })).toBeNull();
        // Symlink `running/` -> null (never followed!)
        const outsideDir = join(home, "outside-running");
        mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
        mkdirSync(safeProfile.settings.files, { recursive: true, mode: 0o700 });
        symlinkSync(outsideDir, join(safeProfile.settings.files, "running"));
        expect(resolveProfileRunningDir(safeProfile)).toBeNull();
        expect((await dispatch(["--profile", "safe", "stop", "--json"], baseCtx)).exitCode).toBe(EXIT_OK);

        // Live-Atom guard: when probeHealth says true, sweepStoppedProfileCrashLeftovers does NOT sweep!
        rmSync(join(safeProfile.settings.files, "running"), { force: true });
        const guardedLeft = await spawnLeftoverRecord(join(safeProfile.settings.files, "running"));
        pidsToClean.push(guardedLeft.pid);
        const svcCtx: ServiceContext = {
          env,
          platform: process.platform,
          uid: process.getuid ? process.getuid() : 501,
          user: "tester",
          execPath: baseCtx.execPath!,
          runner: stoppedRunner,
        };
        const skipped = await sweepStoppedProfileCrashLeftovers(svcCtx, safeProfile, async () => true);
        expect(skipped).toBeNull();
        expect(isAlive(guardedLeft.pid)).toBe(true);
        expect(existsSync(guardedLeft.recordPath)).toBe(true);

        // Silent-socket timeout guard (`probeProfileRunning`): a Unix socket that accepts and never responds
        // returns `true` ("somebody is there") within its timeout bound rather than hanging, and blocks PT12 sweep!
        const { createServer } = await import("node:net");
        const silentSockets: Array<{ destroy(): void }> = [];
        const silentServer = createServer(sock => {
          silentSockets.push(sock);
          // Deliberately stay silent (never send an HTTP response).
        });
        await new Promise<void>((resolveListen, rejectListen) => {
          silentServer.once("error", rejectListen);
          silentServer.listen(safeProfile.settings.socket, () => resolveListen());
        });
        try {
          const t0 = performance.now();
          const silentSkipped = await sweepStoppedProfileCrashLeftovers(svcCtx, safeProfile, p => probeProfileRunning(p, 150));
          const elapsed = performance.now() - t0;
          expect(silentSkipped).toBeNull();
          expect(elapsed).toBeLessThan(1_500);
          expect(isAlive(guardedLeft.pid)).toBe(true);
          expect(existsSync(guardedLeft.recordPath)).toBe(true);
        } finally {
          for (const s of silentSockets) s.destroy();
          await new Promise<void>(r => silentServer.close(() => r()));
          rmSync(safeProfile.settings.socket, { force: true });
        }
      }
    } finally {
      for (const p of pidsToClean) {
        if (isValidPid(p)) {
          try {
            process.kill(p, "SIGKILL");
          } catch {}
        }
      }
    }
  }, 25_000);
});

describe("DI8: CLI walkPath for place-scoped keys (#309)", () => {
  test("reads all pages when place: true, refuses duplicate names, and stops on first hit for plain roots", async () => {
    const { home, env } = freshHome("walk-places");
    const privDir = join(home, "p");
    mkdirSync(privDir, { mode: 0o700 });
    chmodSync(privDir, 0o700);
    const sock = join(privDir, "a.sock");
    const tokenFile = join(home, "tok");
    writeFileSync(tokenFile, "atom_walk_test_token_123456789012345678901234567890\n", { mode: 0o600 });

    let mode: "places" | "plain" = "places";
    let rootsRequests = 0;
    const srv = Bun.serve({
      unix: sock,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/v1/roots") {
          rootsRequests++;
          const after = url.searchParams.get("after");
          if (mode === "places") {
            if (after === null) {
              return Response.json({
                atoms: [
                  { id: "p-alpha", name: "Alpha", type: "atom.folder", path: ["p-alpha"], place: true },
                  { id: "p-beta-1", name: "Beta", type: "atom.folder", path: ["p-beta-1"], place: true },
                ],
                next: "page-2",
              });
            }
            return Response.json({
              atoms: [{ id: "p-beta-2", name: "Beta", type: "atom.folder", path: ["p-beta-2"], place: true }],
              next: null,
            });
          }
          if (after === null) {
            return Response.json({
              atoms: [{ id: "r-alpha", name: "Alpha", type: "atom.folder", parent_id: null, path: ["r-alpha"] }],
              next: "page-2",
            });
          }
          return Response.json({
            atoms: [{ id: "r-alpha-2", name: "Alpha", type: "atom.folder", parent_id: null, path: ["r-alpha-2"] }],
            next: null,
          });
        }
        if (url.pathname === "/api/v1/atoms/p-alpha/children") {
          return Response.json({
            atoms: [{ id: "c-note", name: "note.md", type: "atom.file.markdown", parent_id: "p-alpha", path: ["p-alpha", "c-note"] }],
            next: null,
          });
        }
        if (url.pathname === "/api/v1/atoms/c-note") {
          return Response.json({
            id: "c-note",
            name: "note.md",
            type: "atom.file.markdown",
            parent_id: "p-alpha",
            path: ["p-alpha", "c-note"],
            doc: { name: "note.md", type: "atom.file.markdown", text: "hi" },
            config: null,
            urn: null,
            revision: 1,
            system: false,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
            created_by: null,
            updated_by: null,
          });
        }
        if (url.pathname === "/api/v1/atoms/r-alpha") {
          return Response.json({
            id: "r-alpha",
            name: "Alpha",
            type: "atom.folder",
            parent_id: null,
            path: ["r-alpha"],
            doc: { name: "Alpha", type: "atom.folder" },
            config: null,
            urn: null,
            revision: 1,
            system: false,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
            created_by: null,
            updated_by: null,
          });
        }
        return Response.json({ error: "atom.not_found" }, { status: 404 });
      },
    });
    const ctx: DispatchContext = {
      env,
      platform: "darwin",
      uid: process.getuid?.() ?? 501,
      execPath: "/Users/example/.local/bin/avioos",
      version: { version: "1.0.0", channel: "stable", commit: "abcdef1" },
      runner: mockRunner().runner,
      isPortFree: async () => true,
    };
    try {
      expect((await dispatch(["profile", "add", "p", `unix:${sock}`, "--token-file", tokenFile, "--json"], ctx)).exitCode).toBe(EXIT_OK);

      // 1. Valid path through place
      const ok = await dispatch(["--profile", "p", "get", "Alpha/note.md", "--json"], ctx);
      expect(ok.exitCode).toBe(EXIT_OK);
      expect(JSON.parse(ok.stdout).id).toBe("c-note");

      // 2. Unknown path through places
      const missing = await dispatch(["--profile", "p", "get", "Missing/note.md", "--json"], ctx);
      expect(missing.exitCode).toBe(EXIT_FAIL);
      expect(JSON.parse(missing.stderr).error).toBe("atom.not_found");

      // 3. Duplicate place name across pages (with child segment)
      const dupPath = await dispatch(["--profile", "p", "get", "Beta/note.md", "--json"], ctx);
      expect(dupPath.exitCode).toBe(EXIT_USAGE);
      const dupBody = JSON.parse(dupPath.stderr);
      expect(dupBody.error).toBe("input.invalid");
      expect(dupBody.message).toContain("ambiguous root path; address by id");

      // 4. Single-segment ambiguous place name surfaces input.invalid instead of 404
      const dupSingle = await dispatch(["--profile", "p", "get", "Beta", "--json"], ctx);
      expect(dupSingle.exitCode).toBe(EXIT_USAGE);
      const dupSingleBody = JSON.parse(dupSingle.stderr);
      expect(dupSingleBody.error).toBe("input.invalid");
      expect(dupSingleBody.message).toContain("ambiguous root path; address by id");

      // 5. Plain roots (no place: true): stop at first hit without fetching page 2
      mode = "plain";
      rootsRequests = 0;
      const plain = await dispatch(["--profile", "p", "get", "Alpha", "--json"], ctx);
      expect(plain.exitCode).toBe(EXIT_OK);
      expect(rootsRequests).toBe(1);
    } finally {
      srv.stop(true);
    }
  });
});
