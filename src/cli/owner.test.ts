// OW5 to OW7, OW9, OW13 to OW15: CLI welcome links via stdin (never argv), hostile server
// responses (`response.invalid`, exit 1), `avioos setup`, `avioos recover`, and browser-approved
// `avioos login` / `avioos key create|list|revoke` (`token` alias).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeychainStore } from "../server/keychain";
import { newProgramToken } from "../server/secrets";
import type { Log } from "../server/serve";
import { readSettings } from "../server/settings";
import { start, type Started } from "../server/start";
import { dispatch, type DispatchContext } from "./dispatch";
import { EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./errors";
import type { EnvMap } from "./paths";
import type { PromptIO } from "./prompt";
import type { CommandResult, CommandRunner } from "./service";

const root = mkdtempSync("/tmp/av-cli-owner-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const silentLog: Log = { info: () => {}, error: () => {} };

let seq = 0;
function makeHome(prefix: string): { home: string; env: EnvMap } {
  const home = join(root, `${prefix}-${++seq}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return {
    home,
    env: {
      HOME: home,
      XDG_DATA_HOME: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
      PATH: process.env.PATH,
    },
  };
}

function fakeKeychain(): KeychainStore {
  const map = new Map<string, string>();
  return {
    get: account => map.get(account) ?? null,
    add: (account, hex) => {
      if (map.has(account)) return false;
      map.set(account, hex);
      return true;
    },
    remove: account => map.delete(account),
  };
}

function scriptedIO(answers: string[], opts: { isTTY?: boolean; rawStdin?: Buffer } = {}): PromptIO & { prompts: Array<{ prompt: string; echo: boolean }> } {
  let idx = 0;
  const prompts: Array<{ prompt: string; echo: boolean }> = [];
  return {
    isTTY: opts.isTTY ?? true,
    prompts,
    async readLine(prompt, options) {
      prompts.push({ prompt, echo: options.echo });
      return answers[idx++] ?? "";
    },
    async readAll() {
      return opts.rawStdin ?? Buffer.alloc(0);
    },
  };
}

interface RecordedCall {
  cmd: string;
  args: string[];
  stdin?: string;
}

function recordingRunner(overrides?: (cmd: string, args: string[], stdin?: string) => Partial<CommandResult> | undefined): {
  calls: RecordedCall[];
  runner: CommandRunner;
} {
  const calls: RecordedCall[] = [];
  const runner: CommandRunner = (cmd, args, stdin) => {
    calls.push({ cmd, args: [...args], stdin });
    if (cmd === "id" && args[0] === "-F") return { exitCode: 0, stdout: "Ada Lovelace\n", stderr: "" };
    const custom = overrides?.(cmd, args, stdin);
    return {
      exitCode: custom?.exitCode ?? 0,
      stdout: custom?.stdout ?? "",
      stderr: custom?.stderr ?? "",
    };
  };
  return { calls, runner };
}

/** Boots a real Atom wired to a freshly created local profile's settings.json & socket. */
async function bootProfile(platform: NodeJS.Platform = "darwin", extraEnv: EnvMap = {}) {
  const { home, env } = makeHome("prof");
  const fullEnv: EnvMap = { ...env, ...extraEnv };
  const keychain = fakeKeychain();
  const rec = recordingRunner();
  const baseCtx: DispatchContext = {
    env: fullEnv,
    platform,
    execPath: "/usr/local/bin/avioos",
    uid: process.getuid ? process.getuid() : 501,
    user: "ada",
    version: { version: "1.0.0", channel: "stable", commit: "abcdef1" },
    keychain,
    runner: rec.runner,
    stdoutIsTTY: true,
    pollIntervalMs: 10,
  };
  const created = await dispatch(["profile", "create", "default", "--json"], baseCtx);
  expect(created.exitCode).toBe(EXIT_OK);
  const dataBase = platform === "darwin" ? join(home, "Library", "Application Support", "avioos") : join(fullEnv.XDG_DATA_HOME!, "avioos");
  const settingsPath = join(dataBase, "profiles", "default", "settings.json");
  const settingsObj = JSON.parse(readFileSync(settingsPath, "utf8")) as {
    store: string;
    files: string;
    port: number;
    socket: string;
    logs: string;
    profile_name?: string;
  };
  expect(settingsObj.profile_name).toBe("default");
  // Bind an ephemeral port (0) so parallel test shards never collide on DEFAULT_PORT (4280).
  settingsObj.port = 0;
  writeFileSync(settingsPath, `${JSON.stringify(settingsObj, null, 2)}\n`, { mode: 0o600 });
  const keyHex = "55".repeat(32);
  keychain.add("default", keyHex);
  const atom = await start(
    readSettings(
      {
        AVIOOS_SETTINGS: settingsPath,
        AVIOOS_KEY: keyHex,
        AVIOOS_KEY_FILE: join(home, "local.key"),
      },
      { platform },
    ),
    silentLog,
    { terminal: false, keychain, fires: { readMs: 60_000, lookMs: 60_000 }, flows: { lookMs: 60_000 } },
  );
  // Write the actual bound port back so CLI commands send a matching Host/Origin over the Unix socket.
  settingsObj.port = atom.port;
  writeFileSync(settingsPath, `${JSON.stringify(settingsObj, null, 2)}\n`, { mode: 0o600 });
  return {
    atom,
    home,
    env: fullEnv,
    settingsObj,
    keychain,
    rec,
    baseCtx,
    stop: async () => {
      await atom.stop();
    },
  };
}

describe("CLI owner flows (OW5 to OW7, OW9, OW13 to OW15)", () => {
  test("OW5 OW6: macOS start/open pass welcome link via osascript stdin (never argv); Linux prints on TTY only; SSH/no-display points to avioos setup", async () => {
    const mac = await bootProfile("darwin");
    try {
      // 1. macOS `avioos start` on unset-up profile opens welcome link via `/usr/bin/osascript` on stdin, NEVER in args!
      const st = await dispatch(["start"], mac.baseCtx);
      expect(st.exitCode).toBe(EXIT_OK);
      expect(st.stdout).toContain("avioos is running. Finish setting it up in your browser.");
      expect(st.stdout).toContain("If the page didn't open, use this link. It works once, for 10 minutes:");
      const osa = mac.rec.calls.find(c => c.cmd === "/usr/bin/osascript");
      expect(osa).toBeDefined();
      expect(osa!.args).toEqual([]);
      expect(osa!.stdin).toMatch(/^open location "http:\/\/localhost:\d+\/welcome#[A-Za-z0-9_-]{16,64}"\n$/);
      // OW6: NO argument of ANY spawned process holds `/welcome#` or the token!
      for (const call of mac.rec.calls) {
        expect(call.args.join(" ")).not.toContain("/welcome#");
      }

      // Non-TTY stdout never prints the link.
      const stNonTty = await dispatch(["start"], { ...mac.baseCtx, stdoutIsTTY: false });
      expect(stNonTty.exitCode).toBe(EXIT_OK);
      expect(stNonTty.stdout).not.toContain("/welcome#");

      // `avioos open --json` returns `{ welcome: { url, until } }` and opens nothing.
      const callsBefore = mac.rec.calls.length;
      const openJson = await dispatch(["open", "--json"], mac.baseCtx);
      expect(openJson.exitCode).toBe(EXIT_OK);
      const parsed = JSON.parse(openJson.stdout) as { welcome: { url: string; until: string } };
      expect(parsed.welcome.url).toMatch(/^http:\/\/localhost:\d+\/welcome#[A-Za-z0-9_-]{16,64}$/);
      expect(mac.rec.calls.slice(callsBefore).some(c => c.cmd === "/usr/bin/osascript" || c.cmd === "open")).toBe(false);

      // SSH_CONNECTION set: NO browser opened, NO link made, points to `avioos setup`!
      const sshCallsBefore = mac.rec.calls.length;
      const sshStart = await dispatch(["start"], {
        ...mac.baseCtx,
        env: { ...mac.env, SSH_CONNECTION: "10.0.0.1 50000 10.0.0.2 22" },
        hostname: "my-box",
      });
      expect(sshStart.exitCode).toBe(EXIT_OK);
      expect(sshStart.stdout).toContain("avioos is running on my-box. Set it up here with: avioos setup");
      expect(sshStart.stdout).not.toContain("/welcome#");
      expect(mac.rec.calls.slice(sshCallsBefore).some(c => c.cmd === "/usr/bin/osascript")).toBe(false);
    } finally {
      await mac.stop();
    }

    // 2. Linux desktop (`DISPLAY=:0`) prints link on TTY and NEVER spawns xdg-open for a secret link;
    // Linux with both DISPLAY and WAYLAND_DISPLAY unset points to `avioos setup`.
    const lin = await bootProfile("linux", { DISPLAY: ":0" });
    try {
      const openLin = await dispatch(["open"], lin.baseCtx);
      expect(openLin.exitCode).toBe(EXIT_OK);
      expect(openLin.stdout).toContain("To finish setting up avioos, open this link in your browser. It works once, for 10 minutes:");
      expect(openLin.stdout).toMatch(/\/welcome#[A-Za-z0-9_-]{16,64}/);
      expect(lin.rec.calls.some(c => c.cmd === "xdg-open")).toBe(false);

      // Non-TTY Linux hides link.
      const openLinPipe = await dispatch(["open"], { ...lin.baseCtx, stdoutIsTTY: false });
      expect(openLinPipe.stdout).not.toContain("/welcome#");

      // Headless Linux (DISPLAY & WAYLAND_DISPLAY both unset): points to `avioos setup`.
      const headlessEnv = { ...lin.env };
      delete headlessEnv.DISPLAY;
      delete headlessEnv.WAYLAND_DISPLAY;
      const openHeadless = await dispatch(["open"], { ...lin.baseCtx, env: headlessEnv });
      expect(openHeadless.exitCode).toBe(EXIT_OK);
      expect(openHeadless.stdout).toContain("avioos setup");
      expect(openHeadless.stdout).not.toContain("/welcome#");
    } finally {
      await lin.stop();
    }
  });

  test("OW7 OW9: avioos setup over socket (never printing setup code) + avioos recover on desktop & SSH terminal printing stays", async () => {
    const env = await bootProfile("darwin");
    try {
      const setupCode = readFileSync(`${env.settingsObj.store}.setup`, "utf8").trim();
      expect(setupCode.length).toBeGreaterThan(8);

      // Run `avioos setup` interactively (accepts suggested name "Ada Lovelace", enters password twice without echo).
      const io = scriptedIO(["", "ada-strong-password", "ada-strong-password"]);
      const setupRes = await dispatch(["setup"], { ...env.baseCtx, io });
      expect(setupRes.exitCode).toBe(EXIT_OK);
      expect(setupRes.stdout).toContain("avioos is yours, Ada Lovelace.");
      expect(setupRes.stdout).toContain("avioos recover");
      // OW7: never prints the setup code!
      expect(setupRes.stdout).not.toContain(setupCode);
      expect(setupRes.stderr).not.toContain(setupCode);
      expect(io.prompts.filter(p => !p.echo).length).toBe(2);
      // Setup code file was consumed.
      expect(existsSync(`${env.settingsObj.store}.setup`)).toBe(false);

      // `avioos open --json` now answers `{ origin }`!
      const openReady = await dispatch(["open", "--json"], env.baseCtx);
      expect(openReady.exitCode).toBe(EXIT_OK);
      expect(JSON.parse(openReady.stdout)).toEqual({ origin: env.atom.origin });

      // Bare `avioos recover` (no `--user`) works on a single-owner install (ignoring seeded `user/root`, OW9)!
      const beforeRec = env.rec.calls.length;
      const recBare = await dispatch(["recover"], env.baseCtx);
      expect(recBare.exitCode).toBe(EXIT_OK);
      expect(recBare.stdout).toContain("Opened avioos in your browser. Choose a new way to sign in as Ada Lovelace.");
      const osa = env.rec.calls.slice(beforeRec).find(c => c.cmd === "/usr/bin/osascript");
      expect(osa).toBeDefined();
      expect(osa!.args).toEqual([]);
      expect(osa!.stdin).toMatch(/\/welcome#[A-Za-z0-9_-]{16,64}/);

      // SSH `avioos recover --json` without `--password-stdin` refuses with exit 2 and mints NO link (OW5/OW9).
      const recSshJson = await dispatch(["recover", "--json"], {
        ...env.baseCtx,
        env: { ...env.env, SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" },
      });
      expect(recSshJson.exitCode).toBe(2);
      expect(JSON.parse(recSshJson.stderr).error).toBe("input.invalid");

      // SSH `avioos recover --user "Ada Lovelace"` sets new password over socket and prints stays!
      // First create a program token so `stays` is non-empty.
      const signIn = await fetch(`${env.atom.origin}/api/v1/sign-in/password`, {
        unix: env.settingsObj.socket,
        method: "POST",
        headers: { host: `localhost:${env.atom.port}`, origin: env.atom.origin, "content-type": "application/json" },
        body: JSON.stringify({ name: "Ada Lovelace", password: "ada-strong-password" }),
      } as RequestInit);
      const cookie = signIn.headers.getSetCookie()[0]!.split(";")[0]!;
      const { guard } = (await signIn.json()) as { guard: string };
      await fetch(`${env.atom.origin}/api/v1/me/tokens`, {
        unix: env.settingsObj.socket,
        method: "POST",
        headers: { host: `localhost:${env.atom.port}`, origin: env.atom.origin, cookie, "x-atom-guard": guard, "content-type": "application/json" },
        body: JSON.stringify({ name: "my-agent", permissions: ["atom.get"], current: "ada-strong-password" }),
      } as RequestInit);

      const recIo = scriptedIO(["ada-recovered-password", "ada-recovered-password"]);
      const recSsh = await dispatch(["recover", "--user", "Ada Lovelace"], {
        ...env.baseCtx,
        env: { ...env.env, SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" },
        io: recIo,
      });
      expect(recSsh.exitCode).toBe(EXIT_OK);
      expect(recSsh.stdout).toContain('These can still sign in as Ada Lovelace: key "my-agent". Remove passkeys and sign-in providers in You › Who you are, and keys in Settings › Advanced.');
    } finally {
      await env.stop();
    }
  });

  test("OW6 OW13 OW14: browser-approved login & key create/list/revoke keep secrets out of argv and reject hostile server responses with response.invalid (exit 1)", async () => {
    const env = await bootProfile("darwin");
    try {
      // Set up admin via --password-stdin --json (OW7).
      const setupJson = await dispatch(["setup", "--name", "ada", "--password-stdin", "--json"], {
        ...env.baseCtx,
        io: scriptedIO([], { isTTY: false, rawStdin: Buffer.from("ada-strong-password\n") }),
      });
      expect(setupJson.exitCode).toBe(EXIT_OK);
      expect(JSON.parse(setupJson.stdout).user.name).toBe("ada");

      // Sign in as a browser session so our test can approve the CLI's pending request in parallel!
      const signIn = await fetch(`${env.atom.origin}/api/v1/sign-in/password`, {
        method: "POST",
        headers: { host: `localhost:${env.atom.port}`, origin: env.atom.origin, "content-type": "application/json" },
        body: JSON.stringify({ name: "ada", password: "ada-strong-password" }),
      });
      const browserCookie = signIn.headers.getSetCookie()[0]!.split(";")[0]!;
      const { guard: browserGuard } = (await signIn.json()) as { guard: string };

      const approveWhenOpened = async (cmdArgs: string[], deny = false) => {
        const callsBefore = env.rec.calls.length;
        let noticeCode = "";
        let approvedDone = false;
        const approveOnNotice = (notice: string) => {
          const m = /([ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4})/.exec(notice);
          noticeCode = m?.[1] ?? "";
          const osa = env.rec.calls.slice(callsBefore).find(c => c.cmd === "/usr/bin/osascript");
          const idMatch = /\/approve#([A-Za-z0-9_-]{16,64})/.exec(osa?.stdin ?? "");
          const id = idMatch?.[1] ?? "";
          if (!id || approvedDone) return;
          approvedDone = true;
          void fetch(`${env.atom.origin}/api/v1/approvals/${id}/${deny ? "deny" : "allow"}`, {
            method: "POST",
            headers: {
              host: `localhost:${env.atom.port}`,
              origin: env.atom.origin,
              cookie: browserCookie,
              "x-atom-guard": browserGuard,
              "content-type": "application/json",
            },
            body: JSON.stringify(deny ? {} : { verify: noticeCode, current: "ada-strong-password" }),
          });
        };
        const res = await dispatch(cmdArgs, { ...env.baseCtx, onNotice: approveOnNotice });
        // OW6: NO argument of ANY child process ever contains `/approve#`, code, secret, or `atom_`!
        for (const call of env.rec.calls.slice(callsBefore)) {
          const joined = call.args.join(" ");
          expect(joined).not.toContain("/approve#");
          expect(joined).not.toContain("atom_");
          if (noticeCode) expect(joined).not.toContain(noticeCode);
        }
        return res;
      };

      // 1. `avioos login` approved in browser saves 0600 key & prints OW15 read-only sentence.
      const loginRes = await approveWhenOpened(["login"]);
      expect(loginRes.exitCode).toBe(EXIT_OK);
      expect(loginRes.stdout).toContain("The command line is signed in as ada. It can see what you can, and change nothing.");
      const dataBase = join(env.home, "Library", "Application Support", "avioos");
      const tokenPath = join(dataBase, "profiles", "default", "token");
      expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(tokenPath, "utf8").trim()).toStartWith("atom_");

      // 2. `avioos key create --name planner --permissions atom.get,atom.edit --places <dir>` prints key once; `token` alias works too.
      const dirId = (await env.atom.kernel.byUrn("userdirs"))!.id;
      const keyRes = await approveWhenOpened(["key", "create", "--name", "planner", "--permissions", "atom.get,atom.edit", "--places", dirId, "--json"]);
      expect(keyRes.exitCode).toBe(EXIT_OK);
      const madeKey = JSON.parse(keyRes.stdout) as { id: string; token: string; name: string; atoms?: string[] };
      expect(madeKey.token).toStartWith("atom_");
      expect(madeKey.name).toBe("planner");
      expect(madeKey.atoms).toEqual([dirId]);

      // 3. `avioos token list --approve --json` (explicit opt-in) & `avioos key revoke <id> --json`.
      const listRes = await approveWhenOpened(["token", "list", "--approve", "--json"]);
      expect(listRes.exitCode).toBe(EXIT_OK);
      expect((JSON.parse(listRes.stdout) as { tokens: Array<{ id: string }> }).tokens.some(t => t.id === madeKey.id)).toBe(true);

      const revRes = await approveWhenOpened(["key", "revoke", madeKey.id, "--json"]);
      expect(revRes.exitCode).toBe(EXIT_OK);
      expect(JSON.parse(revRes.stdout)).toEqual({ done: true, id: madeKey.id });

      // 4. Denied approval fails cleanly with `approval.denied` (exit 1).
      const deniedRes = await approveWhenOpened(["key", "list", "--approve"], true);
      expect(deniedRes.exitCode).toBe(EXIT_FAIL);
      expect(deniedRes.stderr).toContain("The request wasn't allowed.");
    } finally {
      await env.stop();
    }

    // 5. OW6: hostile mock server returning malformed id / code / non-A31 key -> `response.invalid` (exit 1), opens/prints NOTHING!
    const cases: Array<{ label: string; createBody: unknown; pollBody?: unknown }> = [
      { label: "quote in id", createBody: { id: 'evil"quote1234567890', secret: "s".repeat(22), code: "ABCD-2345", until: "2030-01-01T00:00:00Z" } },
      { label: "newline in id", createBody: { id: "evil\nline1234567890", secret: "s".repeat(22), code: "ABCD-2345", until: "2030-01-01T00:00:00Z" } },
      { label: "bad code", createBody: { id: "goodId12345678901234", secret: "s".repeat(22), code: "0000-IIII", until: "2030-01-01T00:00:00Z" } },
      {
        label: "non-A31 key",
        createBody: { id: "goodId12345678901234", secret: "s".repeat(22), code: "ABCD-2345", until: "2030-01-01T00:00:00Z" },
        pollBody: { status: "approved", user: { id: "1", name: "ada" }, id: "k1", name: "bot", token: "not_a_real_atom_key", permissions: ["atom.get"], ends: "2030-01-01T00:00:00Z" },
      },
      {
        label: "escape char in approved name",
        createBody: { id: "goodId12345678901234", secret: "s".repeat(22), code: "ABCD-2345", until: "2030-01-01T00:00:00Z" },
        pollBody: { status: "approved", user: { id: "1", name: "ada" }, id: "k1", name: "evil\u001b[31mbot", token: "atom_" + "a".repeat(48), permissions: ["atom.get"], ends: "2030-01-01T00:00:00Z" },
      },
    ];
    for (const c of cases) {
      const sock = join(root, `hostile-${++seq}.sock`);
      const srv = Bun.serve({
        unix: sock,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === "/api/v1/approvals") return Response.json(c.createBody, { status: 201 });
          if (path.endsWith("/poll")) return Response.json(c.pollBody ?? { status: "pending", interval: 5 }, { status: c.pollBody ? 200 : 202 });
          return Response.json({ up: true });
        },
      });
      try {
        const { home, env: hEnv } = makeHome("hostile");
        const rec = recordingRunner();
        const dataDir = join(home, "Library", "Application Support", "avioos");
        const profDir = join(dataDir, "profiles", "default");
        mkdirSync(profDir, { recursive: true, mode: 0o700 });
        Bun.write(
          join(profDir, "settings.json"),
          JSON.stringify({ store: join(profDir, "atom.db"), files: join(profDir, "files"), key_file: "keychain:default", port: 4280, socket: sock, logs: join(profDir, "logs") }),
        );
        const res = await dispatch(["key", "create", "--name", "bot", "--json"], {
          env: hEnv,
          platform: "darwin",
          runner: rec.runner,
          pollIntervalMs: 1,
          stdoutIsTTY: true,
          writeStderr: () => {},
        });
        expect([c.label, res.exitCode]).toEqual([c.label, EXIT_FAIL]);
        expect(res.stdout).toBe("");
        expect(JSON.parse(res.stderr).error).toBe("response.invalid");
        if (!c.pollBody) {
          // For malformed id/code, browser was NEVER opened!
          expect(rec.calls.some(x => x.cmd === "/usr/bin/osascript")).toBe(false);
        }
      } finally {
        srv.stop(true);
      }
    }
  });

  test("OW5 OW13 AG16 (#190, #203): non-TTY stderr always receives approval code (never secret/key), key create puts notice on stderr & key alone on stdout, and --help / key list never open approvals", async () => {
    const env = await bootProfile("darwin");
    try {
      const setup = await dispatch(["setup", "--name", "ada", "--password-stdin", "--json"], {
        ...env.baseCtx,
        io: scriptedIO([], { isTTY: false, rawStdin: Buffer.from("ada-strong-password\n") }),
      });
      expect(setup.exitCode).toBe(EXIT_OK);

      const signIn = await fetch(`${env.atom.origin}/api/v1/sign-in/password`, {
        method: "POST",
        headers: { host: `localhost:${env.atom.port}`, origin: env.atom.origin, "content-type": "application/json" },
        body: JSON.stringify({ name: "ada", password: "ada-strong-password" }),
      });
      const browserCookie = signIn.headers.getSetCookie()[0]!.split(";")[0]!;
      const { guard: browserGuard } = (await signIn.json()) as { guard: string };

      // 1. #203: `--help` / `-h` on subcommands and `key list` without `--approve` / `--password` NEVER open an approval or browser.
      const callsBeforeNoOp = env.rec.calls.length;
      for (const argv of [
        ["key", "create", "--help"],
        ["key", "create", "-h"],
        ["key", "create", "--name", "--help"],
        ["key", "--help"],
        ["key", "list", "--help"],
        ["key", "help"],
        ["token", "create", "--help"],
        ["agent", "create", "--help"],
        ["login", "--help"],
      ]) {
        const helpRes = await dispatch(argv, { ...env.baseCtx, stderrIsTTY: false, stdoutIsTTY: false });
        expect([argv.join(" "), helpRes.exitCode]).toEqual([argv.join(" "), EXIT_OK]);
        expect(helpRes.stdout).toContain("Usage:");
        expect(helpRes.stderr).toBe("");
      }

      const keyListHint = await dispatch(["key", "list"], { ...env.baseCtx, stderrIsTTY: false, stdoutIsTTY: false });
      expect(keyListHint.exitCode).toBe(EXIT_OK);
      expect(keyListHint.stdout).toContain("Settings › Advanced");
      expect(keyListHint.stdout).toContain("--approve");
      expect(keyListHint.stdout).toContain("--password");
      expect(keyListHint.stderr).toBe("");

      const keyListHintJson = await dispatch(["key", "list", "--json"], { ...env.baseCtx, stderrIsTTY: false, stdoutIsTTY: false });
      expect(keyListHintJson.exitCode).toBe(EXIT_OK);
      expect((JSON.parse(keyListHintJson.stdout) as { hint: string }).hint).toContain("Settings › Advanced");

      const keyListBoth = await dispatch(["key", "list", "--approve", "--password"], { ...env.baseCtx, stderrIsTTY: false });
      expect(keyListBoth.exitCode).toBe(EXIT_USAGE);

      // Zero browser opens across all help and plain key-list invocations!
      expect(env.rec.calls.slice(callsBeforeNoOp)).toHaveLength(0);

      // 2. #190 + #203: with `stderrIsTTY: false` (and NO `onNotice`), approval notice carrying `code`
      // is written to stderr immediately (never secret or key), and `key create` writes its human notice
      // to stderr while keeping ONLY the raw key on stdout.
      const callsBeforeMac = env.rec.calls.length;
      let streamedStderr = "";
      let triggered = false;
      const macKeyRes = await dispatch(["key", "create", "--name", "script-bot"], {
        ...env.baseCtx,
        stderrIsTTY: false,
        stdoutIsTTY: false,
        writeStderr: chunk => {
          streamedStderr += chunk;
          const m = /([ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4})/.exec(chunk);
          const osa = env.rec.calls.slice(callsBeforeMac).find(c => c.cmd === "/usr/bin/osascript");
          const id = /\/approve#([A-Za-z0-9_-]{16,64})/.exec(osa?.stdin ?? "")?.[1] ?? "";
          if (m && id && !triggered) {
            triggered = true;
            void fetch(`${env.atom.origin}/api/v1/approvals/${id}/allow`, {
              method: "POST",
              headers: {
                host: `localhost:${env.atom.port}`,
                origin: env.atom.origin,
                cookie: browserCookie,
                "x-atom-guard": browserGuard,
                "content-type": "application/json",
              },
              body: JSON.stringify({ verify: m[1]!, current: "ada-strong-password" }),
            });
          }
        },
      });
      expect(macKeyRes.exitCode).toBe(EXIT_OK);
      expect(streamedStderr).toMatch(/Type this code there: [ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}/);
      expect(streamedStderr).not.toContain("atom_");
      expect(streamedStderr).not.toContain("/approve#");
      // #203: stdout holds ONLY the raw key (single line); human notice is on stderr!
      const rawKey = macKeyRes.stdout.trim();
      expect(macKeyRes.stdout).toBe(`${rawKey}\n`);
      expect(rawKey).toStartWith("atom_");
      expect(macKeyRes.stderr).toContain('Here is the key for "script-bot". It\'s shown only once:');
      expect(macKeyRes.stderr).not.toContain(rawKey);
    } finally {
      await env.stop();
    }

    // 3. #190 on Linux with `stderrIsTTY: false, stdoutIsTTY: false`: code IS printed to stderr,
    // while `/approve#` secret link stays omitted off-TTY (OW5).
    const linuxSock = join(root, `linux-notty-${++seq}.sock`);
    const linuxFakeKey = newProgramToken();
    let pollCalls = 0;
    const linuxSrv = Bun.serve({
      unix: linuxSock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/v1/approvals") {
          return Response.json(
            { id: "goodId12345678901234", secret: "s".repeat(24), code: "WXYZ-6789", until: "2030-01-01T00:00:00Z" },
            { status: 201 },
          );
        }
        if (path.endsWith("/poll")) {
          pollCalls++;
          return Response.json({
            status: "approved",
            user: { id: "u1", name: "ada" },
            id: "t1",
            token: linuxFakeKey,
            permissions: ["atom.get", "atom.list"],
            ends: "2030-01-01T00:00:00Z",
          });
        }
        return Response.json({ up: true });
      },
    });
    try {
      const { env: lEnv } = makeHome("linux-notty");
      const rec = recordingRunner();
      const profDir = join(lEnv.XDG_DATA_HOME!, "avioos", "profiles", "default");
      mkdirSync(profDir, { recursive: true, mode: 0o700 });
      Bun.write(
        join(profDir, "settings.json"),
        JSON.stringify({ store: join(profDir, "atom.db"), files: join(profDir, "files"), key_file: join(profDir, "atom.key"), port: 4280, socket: linuxSock, logs: join(profDir, "logs") }),
      );
      // 3a. Linux with both stdout & stderr non-TTY: code printed to stderr, `/approve#` link omitted.
      let linuxStderr = "";
      const res = await dispatch(["login"], {
        env: lEnv,
        platform: "linux",
        runner: rec.runner,
        pollIntervalMs: 1,
        stdoutIsTTY: false,
        stderrIsTTY: false,
        writeStderr: chunk => {
          linuxStderr += chunk;
        },
      });
      expect([res.exitCode, res.stderr]).toEqual([EXIT_OK, ""]);
      expect(pollCalls).toBe(1);
      expect(linuxStderr).toContain("WXYZ-6789");
      expect(linuxStderr).not.toContain("/approve#");
      expect(linuxStderr).not.toContain("s".repeat(24));
      expect(linuxStderr).not.toContain("atom_");

      // 3b. Linux with stdoutIsTTY: true, stderrIsTTY: false (`2>err.log`): code printed, `/approve#` STILL omitted (OW5)!
      let linuxRedirectStderr = "";
      const res2 = await dispatch(["login"], {
        env: lEnv,
        platform: "linux",
        runner: rec.runner,
        pollIntervalMs: 1,
        stdoutIsTTY: true,
        stderrIsTTY: false,
        writeStderr: chunk => {
          linuxRedirectStderr += chunk;
        },
      });
      expect([res2.exitCode, res2.stderr]).toEqual([EXIT_OK, ""]);
      expect(linuxRedirectStderr).toContain("WXYZ-6789");
      expect(linuxRedirectStderr).not.toContain("/approve#");
      expect(linuxRedirectStderr).not.toContain("s".repeat(24));
      expect(linuxRedirectStderr).not.toContain("atom_");

      // 3c. Linux with stdoutIsTTY: false, stderrIsTTY: true (`KEY=$(avioos ...)`): BOTH code and `/approve#` printed on TTY stderr!
      let linuxPipeStderr = "";
      const res3 = await dispatch(["login"], {
        env: lEnv,
        platform: "linux",
        runner: rec.runner,
        pollIntervalMs: 1,
        stdoutIsTTY: false,
        stderrIsTTY: true,
        writeStderr: chunk => {
          linuxPipeStderr += chunk;
        },
      });
      expect([res3.exitCode, res3.stderr]).toEqual([EXIT_OK, ""]);
      expect(linuxPipeStderr).toContain("WXYZ-6789");
      expect(linuxPipeStderr).toContain("/approve#goodId12345678901234");
      expect(linuxPipeStderr).not.toContain("s".repeat(24));
      expect(linuxPipeStderr).not.toContain("atom_");
    } finally {
      linuxSrv.stop(true);
    }
  });
});
