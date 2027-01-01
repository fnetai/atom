// DI10, DI13 (.justai/expert/contract/the-distribution.md):
// One-step atomic update (hard link -> stage -> SHA-256 re-verify -> rename -> restart),
// rollback (with and without --store + typed confirmation, incompatible format stop),
// Homebrew & managed refusal, and clean uninstall (keeping data/keys unless confirmed,
// symlink-safe, never touching files outside dataDir/keysDir).

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  copyFileSync,
  renameSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { unregisterTestBundlesUnder } from "../../scripts/release/build-macos-bundle";
import { buildReleaseMetadata } from "../../scripts/release/build-release";
import { FORMAT } from "../kernel/store";
import { memoryKeychain } from "../server/keychain";
import { readDailyLogs } from "../server/logs";
import { dispatch, type DispatchContext } from "./dispatch";
import { CliError, EXIT_FAIL, EXIT_OK } from "./errors";
import { generateTestKeyPair, type TrustRoots } from "./keys";
import { dataDir, keyFilePath, launchdPlistPath, profileDir, systemdUnitPath } from "./paths";
import {
  expectedAssetForTarget,
  isBundleTarget,
  MAX_FRESH_WINDOW_MS,
  RELEASE_EXPIRED_MESSAGE,
  RELEASE_TARGETS,
  signBytes,
  signKeyRotation,
} from "./release";
import { buildTestMacBundleZip } from "./testing-zip";
import type { PromptIO } from "./prompt";
import { isInSystemdUnitCgroup, type CallerIdentityProbe, type CommandRunner } from "./service";
import { loadProfile, type LocalProfile } from "./profiles";
import { detectReleaseTarget, performRollback, restartEach } from "./update";
import { updateSayer, type UpdateStep } from "./update-says";
import { checkForUpdate } from "./updates";

// Use short root under /tmp so macOS Unix socket paths (sun_path <= 103 bytes) fit.
const tmpRoot = realpathSync(mkdtempSync("/tmp/av-upd-"));
afterAll(() => {
  unregisterTestBundlesUnder(tmpRoot);
  rmSync(tmpRoot, { recursive: true, force: true });
});

// Explicit outside caller probe for mocked-PID rollback tests so low fake PIDs (e.g. MainPID=9/1234)
// can never collide with real container/CI ancestor PIDs.
const OUTSIDE_CALLER: CallerIdentityProbe = {
  selfPid: 2_000_000,
  ancestors: new Set<number>([1]),
  cgroupText: null,
};

function scriptedIO(lines: string[]): PromptIO {
  const queue = [...lines];
  return {
    isTTY: true,
    async readLine() {
      return queue.shift() ?? "";
    },
    async readAll() {
      return Buffer.from(queue.shift() ?? "", "utf8");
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

function buildTestRelease(
  dir: string,
  version: string,
  payloadTag: string,
  rk: { privateHex: string },
  fk: { privateHex: string },
  feedBase: string,
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const target of RELEASE_TARGETS) {
    const bin = new TextEncoder().encode(`#!/bin/sh\necho '${payloadTag}-${version}-${target}'\n`);
    const asset = expectedAssetForTarget(target);
    if (isBundleTarget(target)) {
      writeFileSync(join(dir, asset), buildTestMacBundleZip(bin, version));
    } else {
      writeFileSync(join(dir, asset), Bun.gzipSync(bin));
    }
  }
  const built = buildReleaseMetadata({
    dir,
    version,
    channel: "stable",
    baseUrl: `${feedBase}/v${version}`,
    changes: `Release ${version} notes`,
    releasePrivateKey: rk.privateHex,
    freshnessPrivateKey: fk.privateHex,
  });
  writeFileSync(join(dir, "release.json"), built.releaseBytes);
  writeFileSync(join(dir, "release.json.sig"), built.releaseSig);
  writeFileSync(join(dir, "fresh.json"), built.freshBytes);
  writeFileSync(join(dir, "fresh.json.sig"), built.freshSig);
  return built;
}

describe("DI10: atomic update, rollback, and Homebrew/managed guards", () => {
  test("DI10 `avioos update` says each step as it begins, on stderr, and what did not start again; stdout holds the result alone", async () => {
    const home = join(tmpRoot, "says");
    const binDir = join(home, "bin");
    const relDir = join(home, "rel-2-0-0");
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    const execPath = join(binDir, "avioos");
    writeFileSync(execPath, "#!/bin/sh\necho v1-binary\n", { mode: 0o755 });
    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: generateTestKeyPair().publicHex };
    const feedBase = "https://releases.avioos.test";
    buildTestRelease(relDir, "2.0.0", "v2-binary", rk, fk, feedBase);
    let cut = false;
    const fetchBytes = async (url: string): Promise<Uint8Array> => {
      if (cut && url.endsWith(".gz")) throw new CliError("server.failed", "download stalled", { exitCode: EXIT_FAIL });
      return new Uint8Array(readFileSync(join(relDir, url.split("/").pop()!)));
    };
    const env = { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"), USER: "alice" };
    const mock = mockRunner((cmd, args) => {
      const name = args.at(-1);
      if (cmd === "systemctl" && args[1] === "show") return { exitCode: 0, stdout: name === "avioos@off.service" ? "ActiveState=inactive\nMainPID=0\n" : "ActiveState=active\nMainPID=1234\n" };
      return cmd === "systemctl" && args[1] === "restart" && name === "avioos@work.service" ? { exitCode: 1, stderr: "Transaction is destructive.\n" } : { exitCode: 0 };
    });
    let said = "";
    const ctx: DispatchContext = {
      env,
      platform: "linux",
      target: "linux-x64",
      execPath,
      uid: 1000,
      version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
      runner: mock.runner,
      roots,
      fetchBytes,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      stderrIsTTY: false,
      writeStderr: text => {
        said += text;
      },
    };
    for (const name of ["default", "work", "off"]) expect((await dispatch(["profile", "create", name, "--json"], ctx)).exitCode).toBe(EXIT_OK);
    expect((await dispatch(["feed", feedBase, "--json"], ctx)).exitCode).toBe(EXIT_OK);

    const workLogs = join(profileDir("work", env, "linux"), "logs");
    mkdirSync(workLogs, { recursive: true, mode: 0o700 });

    // A download that fails at a terminal: the failure begins on a line of its own, and nothing after it is said.
    cut = true;
    said = "";
    const failed = await dispatch(["update"], { ...ctx, stderrIsTTY: true });
    expect([failed.exitCode, failed.stdout]).toEqual([EXIT_FAIL, ""]);
    expect(said).toBe("Looking for a newer avioos.\navioos 2.0.0 is out. You have 1.0.0.\n\rDownloading: 0% of 1 MB\n");

    cut = false;
    said = "";
    const updated = await dispatch(["update"], ctx);
    expect([updated.exitCode, updated.stdout, updated.stderr]).toEqual([EXIT_OK, "Updated avioos from 1.0.0 to 2.0.0.\n", ""]);
    expect(said.split("\n")).toEqual([
      "Looking for a newer avioos.",
      "avioos 2.0.0 is out. You have 1.0.0.",
      "Downloading 1 MB.",
      "Checking that it is the real avioos.",
      "Putting it in place.",
      "Restarting avioos (default). It finishes what it is doing first, which can take up to 90 seconds and goes on after this command ends.",
      "Restarting avioos (work). It finishes what it is doing first, which can take up to 90 seconds and goes on after this command ends.",
      "avioos (work) was not restarted. Restart it with: avioos start --profile work",
      "",
    ]);

    expect(readDailyLogs(workLogs).map(entry => entry.message)).toContain("system update: not restarted: Transaction is destructive.");

    // A program is told of it too, and hears nothing else.
    said = "";
    const asked = await dispatch(["update", "--json"], ctx);
    expect([asked.exitCode, JSON.parse(asked.stdout), said]).toEqual([EXIT_OK, { updated: true, from: "1.0.0", to: "2.0.0", not_restarted: ["work"] }, ""]);

    // A shell that the service manager does not answer: a profile whose service is installed is named, and nobody says that it was restarted.
    mkdirSync(dirname(systemdUnitPath("work", env)), { recursive: true });
    writeFileSync(systemdUnitPath("work", env), "[Service]\n");
    said = "";
    const deaf = mockRunner(() => ({ exitCode: 1 }));
    expect((await dispatch(["update"], { ...ctx, runner: deaf.runner })).exitCode).toBe(EXIT_OK);
    expect(said.split("\n").slice(5)).toEqual(["This computer does not say whether avioos (work) is running. If it is, restart it with: avioos start --profile work", ""]);
  });

  test("DI10 the download is said as it comes, from a real server; each step is said before it is done; a dumb terminal gets plain lines", async () => {
    const home = join(tmpRoot, "says-real");
    const execPath = join(home, "bin", "avioos");
    const relDir = join(home, "rel");
    mkdirSync(dirname(execPath), { recursive: true, mode: 0o755 });
    writeFileSync(execPath, "v1", { mode: 0o755 });
    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const fixtures = join(import.meta.dir, "..", "server", "fixtures");
    let said = "";
    let atTerminal = true;
    let saidAtFirstRequest: string | null = null;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(join(fixtures, "localhost.cert.pem")), key: Bun.file(join(fixtures, "localhost.key.pem")) },
      fetch(req) {
        saidAtFirstRequest ??= said;
        const bytes = readFileSync(join(relDir, new URL(req.url).pathname.split("/").pop()!));
        const quarter = Math.ceil(bytes.length / 4);
        const paced = req.url.endsWith(".gz") && atTerminal;
        return new Response(
          new ReadableStream({
            async start(out) {
              for (let at = 0; at < bytes.length; at += quarter) {
                out.enqueue(bytes.subarray(at, at + quarter));
                // The next piece goes out when this one was said, however busy the machine is.
                const percent = Math.floor((Math.min(at + quarter, bytes.length) / bytes.length) * 100);
                for (let waited = 0; paced && !said.includes(` ${percent}%`) && waited < 5000; waited += 5) await Bun.sleep(5);
              }
              out.close();
            },
          }),
        );
      },
    });
    try {
      const feed = `https://127.0.0.1:${server.port}`;
      buildTestRelease(relDir, "2.0.0", "v2-binary", rk, fk, feed);
      let programWhenPlacing = "";
      const ctx: DispatchContext = {
        env: { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"), USER: "alice" },
        platform: "linux",
        target: "linux-x64",
        execPath,
        uid: 1000,
        version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
        runner: mockRunner().runner,
        roots: { release: rk.publicHex, freshness: fk.publicHex, offline: generateTestKeyPair().publicHex },
        ca: readFileSync(join(fixtures, "localhost.cert.pem"), "utf8"),
        isHomebrew: false,
        isManaged: false,
        stderrIsTTY: true,
        writeStderr: text => {
          said += text;
          if (text.startsWith("Putting")) programWhenPlacing = readFileSync(execPath, "utf8");
        },
      };
      expect((await dispatch(["feed", feed, "--json"], ctx)).exitCode).toBe(EXIT_OK);
      expect((await dispatch(["update"], ctx)).exitCode).toBe(EXIT_OK);
      expect(saidAtFirstRequest as string | null).toBe("Looking for a newer avioos.\n");
      const percents = [...said.matchAll(/\rDownloading: (\d+)%/g)].map(found => Number(found[1]));
      expect([percents[0], percents.length, percents.at(-1)]).toEqual([0, 5, 100]);
      expect([programWhenPlacing, readFileSync(execPath, "utf8").includes("v2-binary")]).toEqual(["v1", true]);

      said = "";
      atTerminal = false;
      expect((await dispatch(["update"], { ...ctx, env: { ...ctx.env, TERM: "dumb" } })).exitCode).toBe(EXIT_OK);
      expect([said.includes("\r"), said.includes("\nDownloading 1 MB.\n")]).toEqual([false, true]);
    } finally {
      await server.stop(true);
    }
  });

  test("DI10 a rollback says each step before it is done; where nothing was changed, a profile that is still ending is waited for with a word", async () => {
    const home = join(tmpRoot, "back-says");
    const execPath = join(home, "bin", "avioos");
    mkdirSync(dirname(execPath), { recursive: true, mode: 0o755 });
    writeFileSync(execPath, "newer", { mode: 0o755 });
    writeFileSync(join(dirname(execPath), "avioos.previous"), "older", { mode: 0o755 });
    const env = { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"), USER: "alice" };
    const store = join(profileDir("default", env, "linux"), "atom.db");
    const formatOf = () => (new Database(store, { readonly: true }).query("PRAGMA user_version").get() as { user_version: number }).user_version;
    const events: string[] = [];
    let runs = true;
    // How long the Atom told to stop is still there, and until when.
    let endsIn = 0;
    let gone = Infinity;
    const mock = mockRunner((cmd, args) => {
      if (cmd !== "systemctl") return { exitCode: 0 };
      if (args[1] === "stop") {
        events.push("[stop]");
        if (endsIn === 0) runs = false;
        else gone = Date.now() + endsIn;
      }
      if (args[1] === "show" && Date.now() >= gone) runs = false;
      if (args[1] === "start") {
        events.push("[start]");
        runs = true;
      }
      return { exitCode: 0, stdout: args[1] === "show" ? (runs ? "ActiveState=active\nMainPID=9\n" : "ActiveState=inactive\nMainPID=0\n") : "" };
    });
    const ctx: DispatchContext = {
      env,
      platform: "linux",
      execPath,
      uid: 1000,
      version: { version: "2.0.0", channel: "stable", commit: "def5678" },
      runner: mock.runner,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      probeVersion: () => "1.0.0",
      previousMaxFormat: FORMAT,
      caller: OUTSIDE_CALLER,
      stderrIsTTY: false,
      writeStderr: text => events.push(`${text.split(" ")[0]} program=${readFileSync(execPath, "utf8")} store=${formatOf() - FORMAT}`),
    };
    expect((await dispatch(["profile", "create", "default", "--json"], ctx)).exitCode).toBe(EXIT_OK);
    for (const [path, format] of [[store, FORMAT + 1], [`${store}.format-${FORMAT}.copy`, FORMAT]] as const) {
      const db = new Database(path);
      db.run(`PRAGMA user_version = ${format}`);
      db.close();
    }
    const copied = new Date("2026-01-01T12:00:00Z");
    utimesSync(`${store}.format-${FORMAT}.copy`, copied, copied);
    mkdirSync(dirname(systemdUnitPath("default", env)), { recursive: true });
    writeFileSync(systemdUnitPath("default", env), "[Unit]\n");

    // An Atom that does not end: nothing is changed, and the second wait, before it is started again, is said as well.
    endsIn = Infinity;
    let clock = 0;
    const heard: string[] = [];
    const steps: UpdateStep[] = [];
    const rollback = (onStep?: (step: UpdateStep) => void) =>
      performRollback({
        env,
        platform: "linux",
        execPath,
        currentVersion: "2.0.0",
        binaryChannel: "stable",
        serviceCtx: { env, platform: "linux", execPath, uid: 1000, user: "alice", runner: mock.runner, now: () => (clock += 1000), notice: text => void heard.push(text) },
        profileEnv: { env, platform: "linux", channel: "stable" },
        restoreStore: true,
        probeVersion: () => "1.0.0",
        previousMaxFormat: FORMAT,
        isHomebrew: false,
        isManaged: false,
        caller: OUTSIDE_CALLER,
        ...(onStep !== undefined ? { onStep } : {}),
      });
    expect(() => rollback(step => steps.push(step))).toThrow("has not stopped yet");
    expect(steps.map(step => step.at)).toEqual(["going_back", "stopping", "starting"]);
    expect(heard).toEqual(["avioos (default) is finishing what it is doing. This can take up to 90 seconds."]);
    expect([readFileSync(execPath, "utf8"), formatOf()]).toEqual(["newer", FORMAT + 1]);

    endsIn = 0;
    events.length = 0;
    expect((await dispatch(["rollback", "--store"], { ...ctx, io: scriptedIO(["rollback"]) })).exitCode).toBe(EXIT_OK);
    expect(events).toEqual([
      "Checking program=newer store=1",
      "Going program=newer store=1",
      "Stopping program=newer store=1",
      "[stop]",
      "Putting program=newer store=1",
      "Putting program=older store=1",
      "Starting program=older store=0",
      // `avioos start` tells the one before to stop, also where none runs (DI5).
      "[stop]",
      "[start]",
    ]);

    // One between two starts, as the newer one fails, has no process now: that it is stopped is said too. With `--json` nothing
    // is said, also where the stop takes longer than a person would be left without a word.
    const newerAgain = () => {
      writeFileSync(execPath, "newer", { mode: 0o755 });
      const db = new Database(store);
      db.run(`PRAGMA user_version = ${FORMAT + 1}`);
      db.close();
      events.length = 0;
    };
    newerAgain();
    runs = false;
    expect((await dispatch(["rollback", "--store"], { ...ctx, io: scriptedIO(["rollback"]) })).exitCode).toBe(EXIT_OK);
    expect(events.slice(1, 4)).toEqual(["Going program=newer store=1", "Stopping program=newer store=1", "[stop]"]);
    newerAgain();
    endsIn = 2200;
    expect((await dispatch(["rollback", "--store", "--yes", "--json"], ctx)).exitCode).toBe(EXIT_OK);
    expect(events.filter(event => !event.startsWith("["))).toEqual([]);
  });

  test("DI10 rollback --store leaves data that the older version can read, also where a copy from an earlier update is beside it", async () => {
    const home = join(tmpRoot, "keeps-readable");
    const env = { HOME: home, XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config") };
    const binDir = join(home, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    const execPath = join(binDir, "avioos");
    writeFileSync(join(binDir, "avioos.previous"), "older", { mode: 0o755 });
    let said = "";
    let asked = "";
    /** Answers as a person does, who takes a while: `meanwhile` happens after they were shown the question. */
    const answers = (word: string, meanwhile: () => unknown = () => {}) => ({
      ...scriptedIO([word]),
      readLine: async (prompt: string) => {
        asked = prompt;
        await meanwhile();
        return word;
      },
    });
    const on = new Set<string>();
    /** What the newer version still does as it is told to stop. */
    let atStop = (_unit: string) => {};
    const ctx: DispatchContext = {
      env,
      platform: "linux",
      execPath,
      uid: 1000,
      version: { version: "2.0.0", channel: "stable", commit: "def5678" },
      runner: mockRunner((cmd, args) => {
        const unit = args.at(-1)!;
        if (cmd === "systemctl" && args[1] === "start") on.add(unit);
        if (cmd === "systemctl" && args[1] === "stop") {
          on.delete(unit);
          atStop(unit);
        }
        return { exitCode: 0, stdout: args[1] === "show" ? (on.has(unit) ? "ActiveState=active\nMainPID=9\n" : "ActiveState=inactive\nMainPID=0\n") : "" };
      }).runner,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      probeVersion: () => "1.0.0",
      previousMaxFormat: FORMAT,
      caller: OUTSIDE_CALLER,
      stderrIsTTY: false,
      writeStderr: text => {
        said += text;
      },
    };
    // `same`: not upgraded since, with the copy of an update long ago beside it. `ahead`: upgraded by the newer version.
    const storeOf = (name: string) => join(profileDir(name, env, "linux"), "atom.db");
    const write = (path: string, format: number, note: string) => {
      for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
      const db = new Database(path);
      // As Atom makes its stores.
      db.run("PRAGMA journal_mode = WAL");
      db.run("CREATE TABLE note (text TEXT)");
      db.run("INSERT INTO note VALUES (?)", [note]);
      db.run(`PRAGMA user_version = ${format}`);
      db.close();
    };
    const noteOf = (name: string) => {
      const db = new Database(storeOf(name));
      try {
        return db.query<{ text: string }, []>("SELECT text FROM note").get()!.text;
      } finally {
        db.close();
      }
    };
    // After a rollback the program and the one before it are one file: the newer one is a file of its own.
    const newer = () => {
      rmSync(execPath, { force: true });
      writeFileSync(execPath, "newer", { mode: 0o755 });
    };
    const asBefore = () => {
      newer();
      write(storeOf("same"), FORMAT, "today");
      write(storeOf("ahead"), FORMAT + 1, "today");
    };
    for (const name of ["same", "ahead"]) expect((await dispatch(["profile", "create", name, "--json"], ctx)).exitCode).toBe(EXIT_OK);
    asBefore();
    write(`${storeOf("same")}.format-${FORMAT - 2}.copy`, FORMAT - 2, "long ago");
    write(`${storeOf("ahead")}.format-${FORMAT}.copy`, FORMAT, "before the update");

    const both = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
    expect([both.exitCode, both.stdout.includes("(store: put back)"), noteOf("same"), noteOf("ahead")]).toEqual([EXIT_OK, true, "today", "before the update"]);
    expect(asked).toContain("Warning: putting the store back will permanently lose everything");
    expect(asked).toContain(`  - ahead: format ${FORMAT} backup from `);
    expect(asked).toContain("  - same: the data stays as it is, because it was not changed to a newer format\n");
    expect(asked).not.toContain("- same: format");
    expect(said).toContain("Putting back the copy of the data of avioos (ahead)");
    expect(said).not.toContain("Putting back the copy of the data of avioos (same)");

    // With `--json` nobody is shown what would be lost: it is left just the same, and `stores_put_back` names the restored profile and its copy date.
    asBefore();
    const aheadCopyIso = statSync(`${storeOf("ahead")}.format-${FORMAT}.copy`).mtime.toISOString();
    const json = await dispatch(["rollback", "--store", "--yes", "--json"], ctx);
    const jsonParsed = JSON.parse(json.stdout) as { store: string; stores_put_back?: Array<{ profile: string; copied: string }> };
    expect([json.exitCode, jsonParsed.store, jsonParsed.stores_put_back, noteOf("same"), noteOf("ahead")]).toEqual([
      EXIT_OK,
      "put back",
      [{ profile: "ahead", copied: aheadCopyIso }],
      "today",
      "before the update",
    ]);

    // Where no store was upgraded, nobody is warned of a loss, and it is said that nothing was put back.
    const readable = () => {
      newer();
      write(storeOf("same"), FORMAT, "today");
      write(storeOf("ahead"), FORMAT, "today");
    };
    const program = () => readFileSync(execPath, "utf8");
    readable();
    const none = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
    expect([none.exitCode, none.stdout.includes("(store: kept)"), noteOf("same"), noteOf("ahead")]).toEqual([EXIT_OK, true, "today", "today"]);
    expect(asked).toStartWith("No data is put back. Only avioos itself goes back to the version before.\n");
    expect(asked).not.toContain("Warning");

    // A store with nothing beside it, as one that was copied alone: SQLite on macOS does not open that one read-only.
    readable();
    for (const side of ["-wal", "-shm"]) rmSync(`${storeOf("same")}${side}`, { force: true });
    expect((await dispatch(["rollback", "--store", "--yes", "--json"], ctx)).exitCode).toBe(EXIT_OK);
    expect(noteOf("same")).toBe("today");

    // A store that another program holds is not one that cannot be read: nothing is changed, whether it is held before the
    // question or after it, and with `--json`.
    readable();
    const holder = new Database(storeOf("same"));
    const hold = () => {
      holder.run("PRAGMA locking_mode = EXCLUSIVE");
      holder.run("PRAGMA journal_mode = DELETE");
      holder.run("BEGIN EXCLUSIVE");
    };
    try {
      const held = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback", hold) });
      expect([held.exitCode, held.stderr.includes(`The data of avioos (same) could not be read, so nothing was changed: ${storeOf("same")} (another program is using it).`)]).toEqual([EXIT_FAIL, true]);
      const quiet = await dispatch(["rollback", "--store", "--yes", "--json"], ctx);
      expect([quiet.exitCode, JSON.parse(quiet.stderr).error, program()]).toEqual([EXIT_FAIL, "server.failed", "newer"]);
    } finally {
      holder.run("ROLLBACK");
      holder.close();
    }
    expect([noteOf("same"), noteOf("ahead")]).toEqual(["today", "today"]);

    // The newer version upgrades a store while the person reads that its data stays: its copy was not agreed to. All runs again.
    readable();
    for (const name of ["same", "ahead"]) {
      mkdirSync(dirname(systemdUnitPath(name, env)), { recursive: true });
      writeFileSync(systemdUnitPath(name, env), "[Unit]\n");
      on.add(`avioos@${name}.service`);
    }
    const upgraded = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback", () => write(storeOf("ahead"), FORMAT + 1, "today, upgraded")) });
    expect([upgraded.exitCode, upgraded.stderr.includes("confirm.missing"), upgraded.stderr.includes("The data of avioos (ahead) has changed since you were asked")]).toEqual([EXIT_FAIL, true, true]);
    expect([program(), noteOf("ahead"), [...on].sort()]).toEqual(["newer", "today, upgraded", ["avioos@ahead.service", "avioos@same.service"]]);
    // Asked again, the copy is shown, and put back; the one whose data stays runs again as well.
    expect((await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") })).exitCode).toBe(EXIT_OK);
    expect([program(), noteOf("same"), noteOf("ahead"), [...on].sort()]).toEqual(["older", "today", "before the update", ["avioos@ahead.service", "avioos@same.service"]]);

    // A run that was cut off left both off, and its copy is back already: the next one names them.
    on.clear();
    for (const name of ["same", "ahead"]) rmSync(systemdUnitPath(name, env), { force: true });
    const second = await dispatch(["rollback", "--store", "--yes", "--json"], ctx);
    expect(JSON.parse(second.stdout)).toEqual({ from: "2.0.0", to: "1.0.0", store: "kept", stopped: ["ahead", "same"] });

    // A plain one names them as well, and starts one that is on and has no process, as the newer version failed.
    newer();
    expect(JSON.parse((await dispatch(["rollback", "--json"], ctx)).stdout).stopped).toEqual(["ahead", "same"]);
    writeFileSync(systemdUnitPath("same", env), "[Unit]\n");
    newer();
    expect(JSON.parse((await dispatch(["rollback", "--json"], ctx)).stdout).stopped).toEqual(["ahead"]);
    expect([...on]).toEqual(["avioos@same.service"]);
    on.clear();
    // Where that one does not start either, avioos went back all the same: it is named, and nothing failed.
    newer();
    const lame = mockRunner((cmd, args) => (cmd === "systemctl" && args[1] === "start" ? { exitCode: 1, stderr: "Job failed" } : { exitCode: 0, stdout: args[1] === "show" ? "ActiveState=failed\nMainPID=0\n" : "" })).runner;
    const undone = await dispatch(["rollback", "--json"], { ...ctx, runner: lame });
    expect([undone.exitCode, program(), JSON.parse(undone.stdout).stopped]).toEqual([EXIT_OK, "older", ["ahead", "same"]]);
    rmSync(systemdUnitPath("same", env));

    // One from the newer version without a copy is named in the question: it will be off.
    readable();
    write(storeOf("same"), FORMAT + 1, "today");
    rmSync(`${storeOf("same")}.format-${FORMAT - 2}.copy`);
    const without = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
    expect(asked).toContain("  - same: the data is from the newer version and there is no copy from before it, so this avioos stays off until you update again\n");
    expect([without.exitCode, without.stdout.includes("there is no copy from before it: same."), noteOf("same")]).toEqual([EXIT_OK, true, "today"]);

    // One that nobody can read, and that has no copy, keeps none of the others from theirs: nothing of it can be lost.
    asBefore();
    const aside = `${storeOf("same")}.aside`;
    renameSync(storeOf("same"), aside);
    symlinkSync(aside, storeOf("same"));
    expect((await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") })).exitCode).toBe(EXIT_OK);
    expect(asked).toContain("  - same: the data could not be read, so it is left as it is\n");
    expect([lstatSync(storeOf("same")).isSymbolicLink(), noteOf("ahead")]).toEqual([true, "before the update"]);
    rmSync(storeOf("same"));

    // What is no database any more is what the copy is for, and that is said; without a copy that is said too.
    readable();
    const noDatabase = "this is no database, and longer than the head of one is, so that nobody takes it for one that is only new.....";
    writeFileSync(storeOf("ahead"), noDatabase);
    writeFileSync(storeOf("same"), noDatabase);
    const broken = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
    expect(asked).toContain("(the data there now cannot be opened by any avioos)\n");
    expect(asked).toContain("  - same: the data there cannot be opened by any avioos, and there is no copy of it\n");
    expect([broken.exitCode, readFileSync(storeOf("same"), "utf8"), noteOf("ahead")]).toEqual([EXIT_OK, noDatabase, "before the update"]);
    // The person agreed because nothing usable was there: a store that is put there meanwhile is not replaced.
    readable();
    writeFileSync(storeOf("ahead"), noDatabase);
    const mended = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback", () => write(storeOf("ahead"), FORMAT + 1, "mended")) });
    expect([mended.exitCode, mended.stderr.includes("has changed since you were asked"), program(), noteOf("ahead")]).toEqual([EXIT_FAIL, true, "newer", "mended"]);
    // A store that is gone: that is said before its copy is put there.
    rmSync(storeOf("ahead"));
    expect((await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") })).exitCode).toBe(EXIT_OK);
    expect(asked).toContain(" (there is no data now)\n");
    expect(noteOf("ahead")).toBe("before the update");

    // One started by hand is stopped by nobody here, and would go on writing where the copy was put.
    asBefore();
    const serveByHand = () => Bun.serve({ unix: (loadProfile({ env, platform: "linux", channel: "stable" }, "ahead") as LocalProfile).settings.socket, fetch: () => Response.json({ up: true }) });
    // Started while the person reads the question: it was not there to be named, and is found before anything is put back.
    let meanwhile: ReturnType<typeof serveByHand> | undefined;
    const justStarted = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback", () => void (meanwhile = serveByHand())) });
    await meanwhile!.stop(true);
    expect([justStarted.exitCode, justStarted.stderr.includes("was started by hand"), program(), noteOf("ahead")]).toEqual([EXIT_FAIL, true, "newer", "today"]);
    // Stopped while the person reads: it is off, and that is what is said.
    readable();
    meanwhile = serveByHand();
    const justStopped = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback", () => meanwhile!.stop(true)) });
    expect(asked).toContain("  - ahead: it was started by hand");
    expect([justStopped.exitCode, justStopped.stdout.includes("Stopped now: ahead, same."), justStopped.stdout.includes("by hand")]).toEqual([EXIT_OK, true, false]);
    asBefore();
    const byHand = serveByHand();
    try {
      const running = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
      expect([running.exitCode, running.stderr.includes("avioos (ahead) was started by hand and is still running, so nothing was changed.")]).toEqual([EXIT_FAIL, true]);
      expect([program(), noteOf("ahead")]).toEqual(["newer", "today"]);
      // Where systemd cannot say whether it runs, that is what is said, not that a person started it.
      writeFileSync(systemdUnitPath("ahead", env), "[Unit]\n");
      const nobodySays = mockRunner(cmd => (cmd === "systemctl" ? { exitCode: 1, stderr: "Failed to connect to bus" } : { exitCode: 0 })).runner;
      const unasked = await dispatch(["rollback", "--store"], { ...ctx, runner: nobodySays, io: answers("rollback") });
      expect([unasked.exitCode, unasked.stderr.includes("does not say whether avioos (ahead) is running"), unasked.stderr.includes("by hand")]).toEqual([EXIT_FAIL, true, false]);
      rmSync(systemdUnitPath("ahead", env));
      // Where its data stays, avioos goes back, and nobody is told that this one was stopped: it runs on.
      readable();
      for (const args of [["rollback"], ["rollback", "--store"]]) {
        newer();
        const back = await dispatch(args, { ...ctx, io: answers("rollback") });
        expect([back.exitCode, program()]).toEqual([EXIT_OK, "older"]);
        expect(back.stdout).toContain("Stopped now: same.");
        expect(back.stdout).toContain("Started by hand, and still running as the newer version: ahead.");
      }
      newer();
      expect(JSON.parse((await dispatch(["rollback", "--json"], ctx)).stdout)).toEqual({ from: "2.0.0", to: "1.0.0", store: "kept", stopped: ["same"], by_hand: ["ahead"] });
      expect(asked).toContain("  - ahead: it was started by hand and is still running, so it is left as it is, with its data\n");
      // Its service, which failed and is why a person started it by hand, is left as it was, also where its data is from the newer version.
      newer();
      write(storeOf("ahead"), FORMAT + 1, "today");
      rmSync(`${storeOf("ahead")}.format-${FORMAT}.copy`);
      writeFileSync(systemdUnitPath("ahead", env), "[Unit]\n");
      const kept = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
      expect(asked).toContain("  - ahead: it was started by hand");
      expect([kept.exitCode, existsSync(systemdUnitPath("ahead", env)), kept.stdout.includes("newer version: ahead.")]).toEqual([EXIT_OK, true, true]);
      rmSync(systemdUnitPath("ahead", env));
      write(`${storeOf("ahead")}.format-${FORMAT}.copy`, FORMAT, "before the update");
    } finally {
      await byHand.stop(true);
    }

    // The upgrade that is under way ends as its profile stops: only then is it decided. A person was told that this data stays, and
    // is asked again; with `--json` the copy is put back.
    const endsUpgrade = (unit: string) => {
      if (unit === "avioos@ahead.service") write(storeOf("ahead"), FORMAT + 1, "upgraded as it stopped");
    };
    readable();
    atStop = endsUpgrade;
    const late = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
    expect(asked).toContain("  - ahead: the data stays as it is");
    expect([late.exitCode, late.stderr.includes("has changed since you were asked"), program(), noteOf("ahead")]).toEqual([EXIT_FAIL, true, "newer", "upgraded as it stopped"]);
    readable();
    const lateJson = await dispatch(["rollback", "--store", "--yes", "--json"], ctx);
    expect([JSON.parse(lateJson.stdout).store, noteOf("ahead"), noteOf("same")]).toEqual(["put back", "before the update", "today"]);
    atStop = () => {};

    // Another copy than the one that was shown is not put back, nor is a store that was said to stay left to an older version that cannot read it.
    asBefore();
    const shown = `${storeOf("ahead")}.format-${FORMAT}.copy`;
    const swapped = await dispatch(["rollback", "--store"], {
      ...ctx,
      io: answers("rollback", () => {
        write(shown, FORMAT, "another copy");
        utimesSync(shown, new Date("2026-02-02T02:02:02Z"), new Date("2026-02-02T02:02:02Z"));
      }),
    });
    expect([swapped.exitCode, program(), noteOf("ahead")]).toEqual([EXIT_FAIL, "newer", "today"]);
    readable();
    const uncopied = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback", () => write(storeOf("same"), FORMAT + 1, "upgraded, no copy")) });
    expect([uncopied.exitCode, program(), noteOf("same")]).toEqual([EXIT_FAIL, "newer", "upgraded, no copy"]);

    // A store that this user may not read has data in it, and so has one whose first page is still in its log.
    asBefore();
    if (process.getuid?.() !== 0) {
      chmodSync(storeOf("ahead"), 0);
      const closed = await dispatch(["rollback", "--store", "--yes", "--json"], ctx);
      chmodSync(storeOf("ahead"), 0o600);
      expect([closed.exitCode, closed.stderr.includes("(you may not read it)"), program(), noteOf("ahead")]).toEqual([EXIT_FAIL, true, "newer", "today"]);
    }
    renameSync(storeOf("ahead"), `${storeOf("ahead")}.aside`);
    writeFileSync(storeOf("ahead"), "");
    writeFileSync(`${storeOf("ahead")}-wal`, "a log");
    expect((await dispatch(["rollback", "--store", "--yes", "--json"], ctx)).exitCode).toBe(EXIT_FAIL);
    expect(statSync(storeOf("ahead")).size).toBe(0);
    rmSync(`${storeOf("ahead")}-wal`);
    renameSync(`${storeOf("ahead")}.aside`, storeOf("ahead"));

    // One in PostgreSQL is not changed here, and is named where it is off.
    readable();
    const settingsFile = join(profileDir("same", env, "linux"), "settings.json");
    const settings = readFileSync(settingsFile, "utf8");
    writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(settings), store: "postgres://db.example/avioos" }));
    const elsewhere = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
    expect(asked).toContain("  - same: the data is in PostgreSQL and is not changed here\n");
    expect([elsewhere.exitCode, elsewhere.stdout.includes("Stopped now: ahead, same.")]).toEqual([EXIT_OK, true]);
    newer();
    expect(JSON.parse((await dispatch(["rollback", "--json"], ctx)).stdout).stopped).toEqual(["ahead", "same"]);
    writeFileSync(settingsFile, settings);

    // A copy that cannot be used is told before anything is asked, with what to do.
    asBefore();
    const copy = `${storeOf("ahead")}.format-${FORMAT}.copy`;
    writeFileSync(copy, noDatabase);
    asked = "";
    const unusable = await dispatch(["rollback", "--store"], { ...ctx, io: answers("rollback") });
    expect([unusable.exitCode, asked, program(), noteOf("ahead")]).toEqual([EXIT_FAIL, "", "newer", "today"]);
    expect(unusable.stderr).toContain(`cannot be used, so nothing was changed: ${copy}. Move it away and run this again.`);
  }, 30_000);

  test("DI10 on macOS a profile that launchctl does not load again is named, and keeps none of the others from its restart", () => {
    const home = join(tmpRoot, "says-mac");
    const env = { HOME: home, USER: "alice" };
    const profile = (name: string) => ({ kind: "local", name, dir: join(home, name), settingsPath: join(home, name, "settings.json"), settings: {} }) as unknown as LocalProfile;
    // The first one's agent is an older avioos', with launchd's own five seconds, so it is loaded anew, and that fails.
    const plist = launchdPlistPath("old", env);
    mkdirSync(dirname(plist), { recursive: true });
    writeFileSync(plist, "<key>ExitTimeOut</key>\n  <integer>5</integer>");
    let gone = false;
    const mock = mockRunner((_, args) => {
      const old = args.some(arg => arg.includes("com.avioos.old"));
      if (args[0] === "bootout") gone = true;
      if (args[0] === "print") return old && gone ? { exitCode: 113 } : { exitCode: 0, stdout: `state = running\npid = 77\nexit timeout = ${old ? 5 : 59}\n` };
      if (args[0] === "kickstart" && args.at(-1)!.endsWith(".busy")) return { exitCode: 5, stderr: "Could not kickstart service: 5\n" };
      return { exitCode: args[0] === "bootstrap" ? 5 : 0 };
    });
    const steps: UpdateStep[] = [];
    const logged: string[] = [];
    const serviceCtx = { env, platform: "darwin" as const, execPath: join(home, "avioos"), uid: 501, user: "alice", runner: mock.runner };
    expect(restartEach(serviceCtx, [profile("old"), profile("busy"), profile("work")], step => steps.push(step), (p, line) => logged.push(`${p.name}: ${line}`))).toEqual({ restarted: ["work"], notRestarted: ["old", "busy"] });
    expect(steps).toEqual([
      { at: "restarting", profile: "old", seconds: 59, waits: true },
      { at: "not_restarted", profile: "old", ran: true },
      { at: "restarting", profile: "busy", seconds: 59, waits: true },
      { at: "not_restarted", profile: "busy", ran: true },
      { at: "restarting", profile: "work", seconds: 59, waits: true },
    ]);
    expect(logged).toEqual([expect.stringMatching(/^old: system update: not restarted: .*bootstrap/), "busy: system update: not restarted: Could not kickstart service: 5"]);
    expect(mock.calls.filter(c => c.args[0] === "kickstart").map(c => c.args.at(-1))).toEqual(["gui/501/com.avioos.busy", "gui/501/com.avioos.work"]);
  });

  test("DI10 at a terminal the download is one line, written over at each percent; elsewhere one plain line", () => {
    const told = (terminal: boolean) => {
      const wrote: string[] = [];
      const sayer = updateSayer(text => wrote.push(text), terminal);
      for (const done of [0, 100_000, 740_000, 750_000, 37_000_000, 74_000_000]) sayer.say({ at: "downloading", done, total: 74_000_000 });
      sayer.say({ at: "checking" });
      sayer.end();
      return wrote.join("");
    };
    const at = (percent: number) => `\rDownloading: ${percent}% of 74 MB`;
    expect(told(true)).toBe(`${at(0)}${at(1)}${at(50)}${at(100)}\nChecking that it is the real avioos.\n`);
    expect(told(false)).toBe("Downloading 74 MB.\nChecking that it is the real avioos.\n");
  });

  test("DI10 update hard-links previous, verifies SHA-256, renames atomically, restarts running profiles; rollback restores previous & --store requires confirmation", async () => {
    const home = join(tmpRoot, "u1");
    const binDir = join(home, "bin");
    const relDir = join(home, "rel-2-0-0");
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    const execPath = join(binDir, "avioos");
    const prevPath = join(binDir, "avioos.previous");
    writeFileSync(execPath, "#!/bin/sh\necho v1-binary\n", { mode: 0o755 });
    const origIno = statSync(execPath).ino;

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    const feedBase = "https://releases.avioos.test";
    buildTestRelease(relDir, "2.0.0", "v2-binary", rk, fk, feedBase);

    const fetchBytes = async (url: string): Promise<Uint8Array> => {
      if (url.endsWith("/stable/release.json")) return new Uint8Array(readFileSync(join(relDir, "release.json")));
      if (url.endsWith("/stable/release.json.sig")) return new Uint8Array(readFileSync(join(relDir, "release.json.sig")));
      if (url.endsWith("/stable/fresh.json")) return new Uint8Array(readFileSync(join(relDir, "fresh.json")));
      if (url.endsWith("/stable/fresh.json.sig")) return new Uint8Array(readFileSync(join(relDir, "fresh.json.sig")));
      const asset = url.split("/").pop()!;
      return new Uint8Array(readFileSync(join(relDir, asset)));
    };

    const env = { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"), USER: "alice" };
    const runningSet = new Set(["default"]);
    const mock = mockRunner((cmd, args) => {
      if (cmd === "systemctl" && args[1] === "show") {
        const isDefault = args[args.length - 1] === "avioos@default.service";
        return isDefault && runningSet.has("default")
          ? { exitCode: 0, stdout: "ActiveState=active\nMainPID=1234\n" }
          : { exitCode: 0, stdout: "ActiveState=inactive\nMainPID=0\n" };
      }
      if (cmd === "systemctl" && args[1] === "stop" && args[3] === "avioos@default.service") {
        runningSet.delete("default");
      }
      if (cmd === "systemctl" && args[1] === "start") {
        runningSet.add("default");
      }
      return { exitCode: 0 };
    });

    const baseCtx: DispatchContext = {
      env,
      platform: "linux",
      target: "linux-x64",
      execPath,
      uid: 1000,
      version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
      runner: mock.runner,
      roots,
      fetchBytes,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      probeVersion: () => "1.0.0",
      caller: OUTSIDE_CALLER,
    };

    // Create default (running) and work (stopped) profiles, and configure custom feed.
    expect((await dispatch(["profile", "create", "default", "--json"], baseCtx)).exitCode).toBe(EXIT_OK);
    expect((await dispatch(["profile", "create", "work", "--json"], baseCtx)).exitCode).toBe(EXIT_OK);
    expect((await dispatch(["feed", feedBase, "--json"], baseCtx)).exitCode).toBe(EXIT_OK);

    // 1. Homebrew and managed installs refused (`update.homebrew`, `update.managed`).
    const hb = await dispatch(["update", "--json"], { ...baseCtx, isHomebrew: true });
    expect(hb.exitCode).toBe(EXIT_FAIL);
    expect(hb.stdout).toBe("");
    expect(JSON.parse(hb.stderr).error).toBe("update.homebrew");
    const hbText = await dispatch(["update"], { ...baseCtx, isHomebrew: true });
    expect(hbText.exitCode).toBe(EXIT_FAIL);
    expect(hbText.stderr).toContain("managed by Homebrew");
    expect(hbText.stderr).toContain("brew upgrade avioos");

    const mg = await dispatch(["update", "--json"], { ...baseCtx, isManaged: true });
    expect(mg.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(mg.stderr).error).toBe("update.managed");

    // 2. One-step atomic update: hard-links old binary, writes & renames new binary (new inode!), restarts ONLY running profile, and logs `from -> to` in existing profile logs.
    const defDir = profileDir("default", env, "linux");
    const defLogsDir = join(defDir, "logs");
    mkdirSync(defLogsDir, { recursive: true, mode: 0o700 });
    const upd = await dispatch(["update", "--json"], baseCtx);
    expect(upd.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(upd.stdout)).toEqual({ updated: true, from: "1.0.0", to: "2.0.0" });
    expect(readDailyLogs(defLogsDir).map(e => e.message)).toContain("system update: 1.0.0 -> 2.0.0");
    expect(existsSync(prevPath)).toBe(true);
    expect(statSync(prevPath).ino).toBe(origIno); // hard link to original inode!
    expect(statSync(execPath).ino).not.toBe(origIno); // atomic rename, never overwritten in place!
    expect(readFileSync(execPath, "utf8")).toContain("v2-binary-2.0.0-linux-x64");
    expect(readFileSync(prevPath, "utf8")).toContain("v1-binary");
    expect(mock.calls.some(c => c.cmd === "systemctl" && c.args[1] === "restart" && c.args[3] === "avioos@default.service")).toBe(true);
    expect(mock.calls.some(c => c.cmd === "systemctl" && c.args[1] === "restart" && c.args[3] === "avioos@work.service")).toBe(false);

    // 3. Already up to date -> exit 0, updated: false.
    let noopSaid = "";
    const noop = await dispatch(["update", "--json"], {
      ...baseCtx,
      version: { version: "2.0.0", channel: "stable", commit: "def5678" },
      writeStderr: text => {
        noopSaid += text;
      },
    });
    // DI10: a program that asked with `--json` is told the result alone.
    expect(noopSaid).toBe("");
    expect(noop.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(noop.stdout)).toEqual({ updated: false, from: "2.0.0", to: "2.0.0" });

    // 4. Rollback without --store when store format is newer than older binary supports -> stops incompatible profile and keeps store.
    const storePath = join(defDir, "atom.db");
    const db = new Database(storePath);
    db.run(`PRAGMA user_version = ${FORMAT + 1}`);
    db.close();
    const copyPath = `${storePath}.format-${FORMAT}.copy`;
    const copyDb = new Database(copyPath);
    copyDb.run(`PRAGMA user_version = ${FORMAT}`);
    copyDb.close();

    let rbSaid = "";
    const rbCtx: DispatchContext = {
      ...baseCtx,
      version: { version: "2.0.0", channel: "stable", commit: "def5678" },
      previousMaxFormat: FORMAT,
      writeStderr: text => {
        rbSaid += text;
      },
    };
    const rbKeep = await dispatch(["rollback", "--json"], rbCtx);
    expect(rbKeep.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(rbKeep.stdout)).toEqual({ from: "2.0.0", to: "1.0.0", store: "kept", stopped: ["default"] });
    expect(readDailyLogs(defLogsDir).map(e => e.message)).toContain("system rollback: 2.0.0 -> 1.0.0 (store=kept)");
    expect(readFileSync(execPath, "utf8")).toContain("v1-binary");
    // Stopped the incompatible profile, and turned it off.
    for (const [verb, at] of [["stop", 3], ["disable", 2]] as const) expect(mock.calls.some(c => c.cmd === "systemctl" && c.args[1] === verb && c.args[at] === "avioos@default.service")).toBe(true);

    // 5. Rollback --store requires typed confirmation (`rollback`) or `--yes` with `--json`.
    const rbNoYes = await dispatch(["rollback", "--store", "--json"], rbCtx);
    expect(rbNoYes.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(rbNoYes.stderr).error).toBe("confirm.missing");

    const rbWrongTyped = await dispatch(["rollback", "--store"], { ...rbCtx, io: scriptedIO(["wrong"]) });
    expect(rbWrongTyped.exitCode).toBe(EXIT_FAIL);
    expect(rbWrongTyped.stderr).toContain("confirm.missing");

    // Re-mark `default` as running before `rollback --store` to verify stop -> restore -> startService lifecycle.
    runningSet.add("default");
    const rbStore = await dispatch(["rollback", "--store"], { ...rbCtx, io: scriptedIO(["rollback"]) });
    expect(rbStore.exitCode).toBe(EXIT_OK);
    expect(rbStore.stdout).toContain("put back");
    expect(rbStore.stdout).not.toContain("Stopped now");
    // Verify store format was restored from backup copy AND previously running service was re-bootstrapped!
    const verifyDb = new Database(storePath, { readonly: true });
    const fmtRow = verifyDb.query<{ user_version: number }, []>("PRAGMA user_version").get();
    verifyDb.close();
    expect(fmtRow?.user_version).toBe(FORMAT);
    expect(runningSet.has("default")).toBe(true);
    expect(mock.calls.some(c => c.cmd === "systemctl" && c.args[1] === "enable")).toBe(true);

    // DI10 (#264): one that has no process at the moment, because the newer version fails and is started again and again, is
    // stopped before its store is touched, and runs again after; one that was off is left off, and that is said.
    const formatOf = (path: string) => {
      const db = new Database(path, { readonly: true });
      try {
        return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
      } finally {
        db.close();
      }
    };
    const tooNew = (path = storePath) => {
      const db = new Database(path);
      db.run(`PRAGMA user_version = ${FORMAT + 1}`);
      db.close();
    };
    // The newer program, as a file of its own: after a rollback the program and the one before are one file.
    const newer = () => {
      rmSync(execPath);
      writeFileSync(execPath, "#!/bin/sh\necho 'newer'\n", { mode: 0o755 });
      expect(readFileSync(join(binDir, "avioos.previous"), "utf8")).toContain("v1-binary");
    };
    const verbs = () => mock.calls.splice(0).filter(c => c.cmd === "systemctl" && c.args.at(-1) === "avioos@default.service" && c.args[1] !== "show").map(c => c.args[1]);
    const back = () => dispatch(["rollback", "--store"], { ...rbCtx, io: scriptedIO(["rollback"]) });
    tooNew();
    runningSet.delete("default");
    verbs();
    expect((await back()).exitCode).toBe(EXIT_OK);
    expect(verbs()).toEqual(["stop", "disable", "enable", "stop", "start"]);
    expect([formatOf(storePath), runningSet.has("default")]).toEqual([FORMAT, true]);
    tooNew();
    expect((await dispatch(["stop"], baseCtx)).exitCode).toBe(EXIT_OK);
    verbs();
    const off = await back();
    expect(verbs()).toEqual(["stop", "disable"]);
    expect([off.exitCode, formatOf(storePath), runningSet.has("default")]).toEqual([EXIT_OK, FORMAT, false]);
    expect(off.stdout).toContain("Stopped now: default. To start one: avioos start --profile default");

    // Where systemd cannot be asked, nothing is changed: not the program, not the store.
    expect((await dispatch(["start"], baseCtx)).exitCode).toBe(EXIT_OK);
    tooNew();
    newer();
    const silent = mockRunner((cmd, args) => (cmd === "systemctl" && args[1] === "show" ? { exitCode: 1, stderr: "Failed to connect to bus" } : { exitCode: 0 }));
    const refused = await dispatch(["rollback", "--store"], { ...rbCtx, runner: silent.runner, io: scriptedIO(["rollback"]) });
    expect([refused.exitCode, refused.stderr.includes("does not say whether")]).toEqual([EXIT_FAIL, true]);
    expect([readFileSync(execPath, "utf8").includes("newer"), formatOf(storePath)]).toEqual([true, FORMAT + 1]);
    // Nor where one of them does not stop: and the one that did runs again.
    const unitOf = (name: string) => `avioos@${name}.service`;
    writeFileSync(systemdUnitPath("work", env), "[Unit]\n");
    const workStore = join(profileDir("work", env, "linux"), "atom.db");
    copyFileSync(storePath, workStore);
    copyFileSync(copyPath, `${workStore}.format-${FORMAT}.copy`);
    const runs = new Set([unitOf("default"), unitOf("work")]);
    const stuck = mockRunner((cmd, args) => {
      const unit = args.at(-1)!;
      if (cmd !== "systemctl") return { exitCode: 0 };
      if (args[1] === "stop" && unit === unitOf("default")) runs.delete(unit);
      if (args[1] === "start") runs.add(unit);
      return { exitCode: 0, stdout: args[1] === "show" ? (runs.has(unit) ? "ActiveState=active\nMainPID=9\n" : "ActiveState=inactive\nMainPID=0\n") : "" };
    });
    let ahead = 0;
    expect(() =>
      performRollback({
        env,
        platform: "linux",
        execPath,
        currentVersion: "2.0.0",
        binaryChannel: "stable",
        serviceCtx: { env, platform: "linux", execPath, uid: 1000, user: "alice", runner: stuck.runner, now: () => (ahead += 1000) },
        profileEnv: { env, platform: "linux", channel: "stable" },
        restoreStore: true,
        probeVersion: () => "1.0.0",
        previousMaxFormat: FORMAT,
        isHomebrew: false,
        isManaged: false,
        caller: OUTSIDE_CALLER,
      }),
    ).toThrow("avioos (work) has not stopped yet");
    expect([...runs].sort()).toEqual([unitOf("default"), unitOf("work")]);
    expect(stuck.calls.filter(c => c.args.at(-1) === unitOf("default") && c.args[1] !== "show").map(c => c.args[1])).toEqual(["stop", "disable", "enable", "stop", "start"]);
    expect([readFileSync(execPath, "utf8").includes("newer"), formatOf(storePath), formatOf(workStore)]).toEqual([true, FORMAT + 1, FORMAT + 1]);

    // Nor where the program cannot be put back: what was stopped for it runs again.
    let step = 0;
    const order: string[] = [];
    const well = mockRunner((cmd, args) => {
      const unit = args.at(-1)!;
      if (cmd !== "systemctl") return { exitCode: 0 };
      if (args[1] === "stop") {
        runs.delete(unit);
        // The program is the newer one still when a service is told to stop.
        order.push(`${unit} ${readFileSync(execPath, "utf8").includes("newer") ? "newer" : "older"}`);
      }
      if (args[1] === "start") runs.add(unit);
      return { exitCode: 0, stdout: args[1] === "show" ? (runs.has(unit) ? "ActiveState=active\nMainPID=9\n" : "ActiveState=inactive\nMainPID=0\n") : "" };
    });
    const prevPathOf = join(binDir, "avioos.previous");
    const previous = readFileSync(prevPathOf);
    const probing = {
      ...rbCtx,
      runner: well.runner,
      // The program before is there as it is looked at, and gone as it is to be put back.
      probeVersion: () => {
        if (step++ === 0) rmSync(prevPathOf);
        return "1.0.0";
      },
    };
    expect((await dispatch(["rollback", "--store"], { ...probing, io: scriptedIO(["rollback"]) })).exitCode).toBe(EXIT_FAIL);
    expect([[...runs].sort(), formatOf(storePath), formatOf(workStore)]).toEqual([[unitOf("default"), unitOf("work")], FORMAT + 1, FORMAT + 1]);
    writeFileSync(prevPathOf, previous, { mode: 0o755 });
    // Nor where what is to be put back, or replaced, is not what it should be: that is seen before anything is stopped.
    order.length = 0;
    const aside = `${workStore}.aside`;
    renameSync(workStore, aside);
    symlinkSync(aside, workStore);
    const linked = await dispatch(["rollback", "--store"], { ...rbCtx, runner: well.runner, io: scriptedIO(["rollback"]) });
    expect([linked.exitCode, linked.stderr.includes("(not a regular file)"), order]).toEqual([EXIT_FAIL, true, []]);
    rmSync(workStore);
    renameSync(aside, workStore);
    expect(readFileSync(execPath, "utf8")).toContain("newer");

    // Once the program is changed, a profile that does not start again keeps none of the others from it, and is named.
    const lame = mockRunner((cmd, args) => {
      const unit = args.at(-1)!;
      if (cmd !== "systemctl") return { exitCode: 0 };
      if (args[1] === "stop") runs.delete(unit);
      if (args[1] === "start" && unit === unitOf("default")) return { exitCode: 1, stderr: "Job failed" };
      if (args[1] === "start") runs.add(unit);
      return { exitCode: 0, stdout: args[1] === "show" ? (runs.has(unit) ? "ActiveState=active\nMainPID=9\n" : "ActiveState=inactive\nMainPID=0\n") : "" };
    });
    rbSaid = "";
    const half = await dispatch(["rollback", "--store"], { ...rbCtx, runner: lame.runner, io: scriptedIO(["rollback"]) });
    // DI10: each step is said as it begins, the failure after them.
    const stopping = (name: string) => `Stopping avioos (${name}). It finishes what it is doing first, which can take up to 90 seconds.`;
    const copySaid = (name: string, copy: string) => `Putting back the copy of the data of avioos (${name}) from ${statSync(copy).mtime.toISOString().slice(0, 16).replace("T", " ")} UTC.`;
    expect(rbSaid.split("\n")).toEqual([
      "Checking the avioos that was here before.",
      "Going back to avioos 1.0.0. You have 2.0.0.",
      stopping("default"),
      stopping("work"),
      "Putting it in place.",
      copySaid("default", copyPath),
      "Starting avioos (default).",
      copySaid("work", `${workStore}.format-${FORMAT}.copy`),
      "Starting avioos (work).",
      "",
    ]);
    expect([half.exitCode, [...runs]]).toEqual([EXIT_FAIL, [unitOf("work")]]);
    expect(half.stderr).toContain("server.failed: systemctl start failed: Job failed\n");
    expect(readDailyLogs(defLogsDir).map(entry => entry.message)).toContain("system rollback: not started again: server.failed: systemctl start failed: Job failed");
    expect(half.stderr).toContain("Stopped now: default. To start one: avioos start --profile default");
    expect([formatOf(storePath), formatOf(workStore)]).toEqual([FORMAT, FORMAT]);
    // Nor does one whose store cannot be put back: it keeps the store it has, stays off and is named, and its log does not say otherwise.
    tooNew();
    tooNew(workStore);
    runs.add(unitOf("default"));
    newer();
    // What stands in the way of what is beside a store going: a folder of its name.
    mkdirSync(`${storePath}-shm/kept`, { recursive: true });
    order.length = 0;
    const blocked = await dispatch(["rollback", "--store"], { ...rbCtx, runner: well.runner, io: scriptedIO(["rollback"]) });
    expect([blocked.exitCode, [...runs], formatOf(workStore)]).toEqual([EXIT_FAIL, [unitOf("work")], FORMAT]);
    expect(blocked.stderr).toContain("Stopped now, because their data is from the newer version: default. To put back the copy from before it: avioos rollback --store");
    expect(order).toEqual([`${unitOf("default")} newer`, `${unitOf("work")} newer`, `${unitOf("work")} older`]);
    expect(readDailyLogs(defLogsDir).at(-1)!.message).toBe("system rollback: 2.0.0 -> 1.0.0 (store=kept)");
    rmSync(`${storePath}-shm`, { recursive: true });
    expect(formatOf(storePath)).toBe(FORMAT + 1);

    // Without --store: a profile the older program cannot read is stopped before the program is changed; and where another fails,
    // both are named, each with what to do.
    runs.add(unitOf("default"));
    writeFileSync(systemdUnitPath("default", env), "[Unit]\n");
    newer();
    order.length = 0;
    const strict = mockRunner((cmd, args) => (cmd === "systemctl" && args[1] === "restart" ? { exitCode: 1, stderr: "Transaction is destructive." } : well.runner(cmd, args)));
    rbSaid = "";
    const workLogs = join(profileDir("work", env, "linux"), "logs");
    mkdirSync(workLogs, { recursive: true, mode: 0o700 });
    const plain = await dispatch(["rollback"], { ...rbCtx, runner: strict.runner });
    expect(readDailyLogs(workLogs).map(entry => entry.message)).toContain("system rollback: not restarted: Transaction is destructive.");
    expect(rbSaid.split("\n").slice(2)).toEqual([
      stopping("default"),
      "Putting it in place.",
      "Restarting avioos (work). It finishes what it is doing first, which can take up to 90 seconds and goes on after this command ends.",
      "",
    ]);
    expect([plain.exitCode, order]).toEqual([EXIT_FAIL, [`${unitOf("default")} newer`]]);
    expect(plain.stderr).toContain("avioos did not start again\nStopped now: work. To start one: avioos start --profile work\nStopped now, because their data is from the newer version: default.");
    // With --store and no copy, there is nothing to put back, and that is said.
    newer();
    rmSync(copyPath);
    runs.add(unitOf("default"));
    writeFileSync(systemdUnitPath("default", env), "[Unit]\n");
    rbSaid = "";
    const none = await dispatch(["rollback", "--store", "--yes", "--json"], { ...rbCtx, runner: well.runner });
    expect(rbSaid).toBe("");
    expect([none.exitCode, JSON.parse(none.stdout)]).toEqual([EXIT_OK, { from: "2.0.0", to: "1.0.0", store: "kept", stopped: ["default"] }]);
    // A plain rollback, which would touch no store, does not pass over a service nobody can ask about either.
    newer();
    const quiet = await dispatch(["rollback"], { ...rbCtx, runner: silent.runner });
    expect([quiet.exitCode, quiet.stderr.includes("does not say whether"), readFileSync(execPath, "utf8").includes("newer")]).toEqual([EXIT_FAIL, true, true]);

    // 6. Security guards: feed rejects query/fragment/newline, --store-format prints FORMAT, symlinked execPath refused.
    expect((await dispatch(["feed", "https://example.com/dl?x=1", "--json"], baseCtx)).exitCode).toBe(EXIT_FAIL);
    expect((await dispatch(["feed", "https://example.com/dl#frag", "--json"], baseCtx)).exitCode).toBe(EXIT_FAIL);
    expect((await dispatch(["feed", "https://example.com/dl\nline", "--json"], baseCtx)).exitCode).toBe(EXIT_FAIL);
    const fmtProbe = await dispatch(["--store-format"], baseCtx);
    expect(fmtProbe.exitCode).toBe(EXIT_OK);
    expect(fmtProbe.stdout.trim()).toBe(String(FORMAT));

    const symLinkBin = join(binDir, "avioos-sym");
    symlinkSync(execPath, symLinkBin);
    const symUpd = await dispatch(["update", "--json"], { ...baseCtx, execPath: symLinkBin });
    expect(symUpd.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(symUpd.stderr).error).toBe("settings.invalid");
  });

  test("DI7 (#122): older signed release.json without fresh.json or with expired fresh.json still surfaces notice release.expired without downgrading", async () => {
    const home = join(tmpRoot, "u-older-fresh");
    const binDir = join(home, "bin");
    const relDir = join(home, "rel-1-0-0");
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    const execPath = join(binDir, "avioos");
    writeFileSync(execPath, "#!/bin/sh\necho v2-binary\n", { mode: 0o755 });

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const rotatedFk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    const feedBase = "https://releases.avioos.test";
    const issued = new Date("2026-12-16T12:00:00.000Z");

    mkdirSync(relDir, { recursive: true, mode: 0o700 });
    for (const target of RELEASE_TARGETS) {
      const bin = new TextEncoder().encode(`#!/bin/sh\necho 'v1-binary-${target}'\n`);
      const asset = expectedAssetForTarget(target);
      if (isBundleTarget(target)) {
        writeFileSync(join(relDir, asset), buildTestMacBundleZip(bin, "1.0.0"));
      } else {
        writeFileSync(join(relDir, asset), Bun.gzipSync(bin));
      }
    }
    const built = buildReleaseMetadata({
      dir: relDir,
      version: "1.0.0",
      channel: "stable",
      baseUrl: `${feedBase}/v1.0.0`,
      changes: "Older release 1.0.0",
      releasePrivateKey: rk.privateHex,
      freshnessPrivateKey: fk.privateHex,
      now: issued,
    });

    const env = { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"), USER: "alice" };
    const baseCtx: DispatchContext = {
      env,
      platform: "linux",
      target: "linux-x64",
      execPath,
      uid: 1000,
      version: { version: "2.0.0", channel: "stable", commit: "def5678" },
      runner: mockRunner().runner,
      roots,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      caller: OUTSIDE_CALLER,
    };
    expect((await dispatch(["feed", feedBase, "--json"], baseCtx)).exitCode).toBe(EXIT_OK);

    // 1. Older signed release.json served with NO fresh.json -> notice: "release.expired", never downgrades.
    const fetchWithoutFresh = async (url: string): Promise<Uint8Array> => {
      if (url.endsWith("/stable/release.json")) return built.releaseBytes;
      if (url.endsWith("/stable/release.json.sig")) return new TextEncoder().encode(built.releaseSig);
      throw new Error(`404 ${url}`);
    };
    const checkMissing = await checkForUpdate({
      env,
      platform: "darwin",
      currentVersion: "2.0.0",
      binaryChannel: "stable",
      roots,
      now: () => issued,
      fetchBytes: fetchWithoutFresh,
      force: true,
    });
    expect(checkMissing.available).toBeNull();
    expect(checkMissing.verified).toBeNull();
    expect(checkMissing.notice).toBe("release.expired");
    expect(checkMissing.message).toBe(RELEASE_EXPIRED_MESSAGE);

    // Cached read of the same older release without fresh.json STILL warns.
    const checkMissingCached = await checkForUpdate({
      env,
      platform: "darwin",
      currentVersion: "2.0.0",
      binaryChannel: "stable",
      roots,
      now: () => new Date(issued.getTime() + 60_000),
      fetchBytes: async () => {
        throw new Error("should read from cache");
      },
    });
    expect(checkMissingCached.fromCache).toBe(true);
    expect(checkMissingCached.available).toBeNull();
    expect(checkMissingCached.notice).toBe("release.expired");
    expect(checkMissingCached.message).toBe(RELEASE_EXPIRED_MESSAGE);

    const cliMissingJson = await dispatch(["update", "--json"], {
      ...baseCtx,
      now: () => issued,
      fetchBytes: fetchWithoutFresh,
    });
    expect(cliMissingJson.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(cliMissingJson.stdout)).toEqual({
      updated: false,
      from: "2.0.0",
      to: "2.0.0",
      notice: "release.expired",
      message: RELEASE_EXPIRED_MESSAGE,
    });
    expect(readFileSync(execPath, "utf8")).toContain("v2-binary");

    const cliMissingText = await dispatch(["update"], {
      writeStderr: () => {},
      ...baseCtx,
      now: () => issued,
      fetchBytes: fetchWithoutFresh,
    });
    expect(cliMissingText.exitCode).toBe(EXIT_OK);
    expect(cliMissingText.stdout).toContain(`Note: ${RELEASE_EXPIRED_MESSAGE}`);
    expect(cliMissingText.stdout).toContain("Already up to date (2.0.0).");

    // 2. Older signed release.json served with an EXPIRED fresh.json -> notice: "release.expired", never downgrades.
    const fetchWithFresh = async (url: string): Promise<Uint8Array> => {
      if (url.endsWith("/stable/release.json")) return built.releaseBytes;
      if (url.endsWith("/stable/release.json.sig")) return new TextEncoder().encode(built.releaseSig);
      if (url.endsWith("/stable/fresh.json")) return built.freshBytes;
      if (url.endsWith("/stable/fresh.json.sig")) return new TextEncoder().encode(built.freshSig);
      throw new Error(`404 ${url}`);
    };
    const pastExpiry = new Date(issued.getTime() + MAX_FRESH_WINDOW_MS + 60_000);
    const checkExpired = await checkForUpdate({
      env,
      platform: "darwin",
      currentVersion: "2.0.0",
      binaryChannel: "stable",
      roots,
      now: () => pastExpiry,
      fetchBytes: fetchWithFresh,
      force: true,
    });
    expect(checkExpired.available).toBeNull();
    expect(checkExpired.verified).toBeNull();
    expect(checkExpired.notice).toBe("release.expired");
    expect(checkExpired.message).toBe(RELEASE_EXPIRED_MESSAGE);

    const cliExpiredJson = await dispatch(["update", "--json"], {
      ...baseCtx,
      now: () => pastExpiry,
      fetchBytes: fetchWithFresh,
    });
    expect(cliExpiredJson.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(cliExpiredJson.stdout)).toEqual({
      updated: false,
      from: "2.0.0",
      to: "2.0.0",
      notice: "release.expired",
      message: RELEASE_EXPIRED_MESSAGE,
    });

    // 3. Older signed release.json served with a VALID unexpired fresh.json -> no false warning, no downgrade.
    const checkValid = await checkForUpdate({
      env,
      platform: "darwin",
      currentVersion: "2.0.0",
      binaryChannel: "stable",
      roots,
      now: () => issued,
      fetchBytes: fetchWithFresh,
      force: true,
    });
    expect(checkValid.available).toBeNull();
    expect(checkValid.verified).toBeNull();
    expect(checkValid.notice).toBeUndefined();

    // 4. Older signed release.json carrying an offline-signed freshness key rotation honors the rotated freshness key.
    const freshRotation = signKeyRotation(
      { generation: 1, issued: issued.toISOString(), kind: "freshness", key: rotatedFk.publicHex },
      ok.privateHex,
    );
    const rotatedBuilt = buildReleaseMetadata({
      dir: relDir,
      version: "1.0.0",
      channel: "stable",
      baseUrl: `${feedBase}/v1.0.0`,
      changes: "Older release 1.0.0 with rotated freshness key",
      releasePrivateKey: rk.privateHex,
      freshnessPrivateKey: rotatedFk.privateHex,
      rotations: [freshRotation],
      now: issued,
    });
    const checkRotatedValid = await checkForUpdate({
      env,
      platform: "darwin",
      currentVersion: "2.0.0",
      binaryChannel: "stable",
      roots,
      now: () => issued,
      fetchBytes: async url => {
        if (url.endsWith("/stable/release.json")) return rotatedBuilt.releaseBytes;
        if (url.endsWith("/stable/release.json.sig")) return new TextEncoder().encode(rotatedBuilt.releaseSig);
        if (url.endsWith("/stable/fresh.json")) return rotatedBuilt.freshBytes;
        if (url.endsWith("/stable/fresh.json.sig")) return new TextEncoder().encode(rotatedBuilt.freshSig);
        throw new Error(`404 ${url}`);
      },
      force: true,
    });
    expect(checkRotatedValid.available).toBeNull();
    expect(checkRotatedValid.notice).toBeUndefined();

    // 4b. Older signed release.json with fresh.json signed by the RELEASE key (wrong role) -> notice: "release.expired".
    const forgedFreshSig = signBytes(built.freshBytes, rk.privateHex);
    const checkWrongFreshKey = await checkForUpdate({
      env,
      platform: "darwin",
      currentVersion: "2.0.0",
      binaryChannel: "stable",
      roots,
      now: () => issued,
      fetchBytes: async url => {
        if (url.endsWith("/stable/release.json")) return built.releaseBytes;
        if (url.endsWith("/stable/release.json.sig")) return new TextEncoder().encode(built.releaseSig);
        if (url.endsWith("/stable/fresh.json")) return built.freshBytes;
        if (url.endsWith("/stable/fresh.json.sig")) return new TextEncoder().encode(forgedFreshSig);
        throw new Error(`404 ${url}`);
      },
      force: true,
    });
    expect(checkWrongFreshKey.available).toBeNull();
    expect(checkWrongFreshKey.notice).toBe("release.expired");
    expect(checkWrongFreshKey.message).toBe(RELEASE_EXPIRED_MESSAGE);

    // 5. Bad signature or wrong channel on an older release STILL throws (`release.unsigned` / `release.channel`).
    await expect(
      checkForUpdate({
        env,
        platform: "darwin",
        currentVersion: "2.0.0",
        binaryChannel: "stable",
        roots,
        now: () => issued,
        fetchBytes: async url => {
          if (url.endsWith("/stable/release.json")) return built.releaseBytes;
          if (url.endsWith("/stable/release.json.sig")) return new TextEncoder().encode("00".repeat(64));
          throw new Error(`404 ${url}`);
        },
        force: true,
      }),
    ).rejects.toMatchObject({ code: "release.unsigned" });

    const betaBuilt = buildReleaseMetadata({
      dir: relDir,
      version: "1.0.0-beta.1",
      channel: "beta",
      baseUrl: `${feedBase}/v1.0.0-beta.1`,
      changes: "Wrong channel older release",
      releasePrivateKey: rk.privateHex,
      freshnessPrivateKey: fk.privateHex,
      now: issued,
    });
    await expect(
      checkForUpdate({
        env,
        platform: "darwin",
        currentVersion: "2.0.0",
        binaryChannel: "stable",
        roots,
        now: () => issued,
        fetchBytes: async url => {
          if (url.endsWith("/stable/release.json")) return betaBuilt.releaseBytes;
          if (url.endsWith("/stable/release.json.sig")) return new TextEncoder().encode(betaBuilt.releaseSig);
          throw new Error(`404 ${url}`);
        },
        force: true,
      }),
    ).rejects.toMatchObject({ code: "release.channel" });
  });
});

describe("DI13: clean uninstall (keeps data unless confirmed, symlink-safe, leaves Homebrew alone)", () => {
  test("DI13 uninstall keeps folders & keys by default, removes them only after `remove` / `--yes`, follows no symlinks, and leaves external stores & Homebrew binaries alone", async () => {
    const home = join(tmpRoot, "un1");
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    const execPath = join(binDir, "avioos");
    const prevPath = join(binDir, "avioos.previous");
    writeFileSync(execPath, "bin", { mode: 0o755 });
    writeFileSync(prevPath, "prev", { mode: 0o755 });

    const env = { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"), USER: "bob" };
    const kc = memoryKeychain({ default: "ab".repeat(32) });
    const mock = mockRunner();
    const ctx: DispatchContext = {
      env,
      platform: "darwin",
      execPath,
      uid: 501,
      version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
      keychain: kc,
      runner: mock.runner,
      isHomebrew: false,
      isPortFree: async () => true,
    };

    // Create default profile + start its service so plist exists.
    expect((await dispatch(["profile", "create", "default", "--json"], ctx)).exitCode).toBe(EXIT_OK);
    expect((await dispatch(["start", "--json"], ctx)).exitCode).toBe(EXIT_OK);
    const plist = launchdPlistPath("default", env);
    expect(existsSync(plist)).toBe(true);
    const defDir = profileDir("default", env, "darwin");

    // 1. Plain `avioos uninstall`: removes service, binary, avioos.previous, AND `<dataDir>/native`, while KEEPING profile folder & key.
    const natCacheDir = join(dataDir(env, "darwin"), "native");
    mkdirSync(natCacheDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(natCacheDir, `${"d".repeat(64)}.so`), "cached-so", { mode: 0o700 });
    const un1 = await dispatch(["uninstall", "--json"], ctx);
    expect(un1.exitCode).toBe(EXIT_OK);
    const u1Json = JSON.parse(un1.stdout) as { removed: string[]; kept: string[] };
    expect(existsSync(plist)).toBe(false);
    expect(existsSync(execPath)).toBe(false);
    expect(existsSync(prevPath)).toBe(false);
    expect(existsSync(natCacheDir)).toBe(false);
    expect(u1Json.removed).toContain(natCacheDir);
    expect(existsSync(defDir)).toBe(true);
    expect(kc.get("default")).toBe("ab".repeat(32));
    expect(u1Json.kept).toContain(defDir);
    expect(u1Json.kept).toContain("keychain:default");

    // 1b. Linux: `avioos uninstall` removes `<dataDir>/native` (the same directory `start.ts` and `dispatch.ts` use) while keeping the profile folder and key.
    const lxHome = join(tmpRoot, "un-linux");
    const lxEnv = { HOME: lxHome, XDG_DATA_HOME: join(lxHome, "data"), XDG_CONFIG_HOME: join(lxHome, "config"), USER: "bob" };
    const lxBinDir = join(lxHome, "bin");
    mkdirSync(lxBinDir, { recursive: true, mode: 0o700 });
    const lxExec = join(lxBinDir, "avioos");
    writeFileSync(lxExec, "linux-bin", { mode: 0o755 });
    const lxCtx: DispatchContext = {
      env: lxEnv,
      platform: "linux",
      execPath: lxExec,
      version: { version: "1.0.0", channel: "stable", commit: "1234567" },
      runner: mockRunner().runner,
      io: scriptedIO([]),
    };
    expect((await dispatch(["profile", "create", "default", "--json"], lxCtx)).exitCode).toBe(EXIT_OK);
    expect((await dispatch(["profile", "create", "clean", "--json"], lxCtx)).exitCode).toBe(EXIT_OK);
    const lxProfDir = profileDir("default", lxEnv, "linux");
    const lxCleanProfDir = profileDir("clean", lxEnv, "linux");
    const lxNatDir = join(dataDir(lxEnv, "linux"), "native");
    mkdirSync(lxNatDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lxNatDir, `${"e".repeat(64)}.so`), "cached-so", { mode: 0o700 });
    // Legacy copy kept inside `default/native` alongside a foreign file that must stay.
    const lxLegacyDir = join(lxProfDir, "native");
    const lxLegacySo = join(lxLegacyDir, `${"f".repeat(64)}.so`);
    const lxForeignFile = join(lxLegacyDir, "keep.txt");
    mkdirSync(lxLegacyDir, { recursive: true, mode: 0o700 });
    writeFileSync(lxLegacySo, "legacy-so", { mode: 0o700 });
    writeFileSync(lxForeignFile, "keep-me", { mode: 0o600 });
    // Legacy copy alone inside `clean/native` so the empty directory is removed too.
    const lxCleanLegacyDir = join(lxCleanProfDir, "native");
    const lxCleanLegacySo = join(lxCleanLegacyDir, `${"a".repeat(64)}.so`);
    mkdirSync(lxCleanLegacyDir, { recursive: true, mode: 0o700 });
    writeFileSync(lxCleanLegacySo, "legacy-so", { mode: 0o700 });
    const lxUn = await dispatch(["uninstall", "--json"], lxCtx);
    expect(lxUn.exitCode).toBe(EXIT_OK);
    const lxJson = JSON.parse(lxUn.stdout) as { removed: string[]; kept: string[] };
    expect(existsSync(lxExec)).toBe(false);
    expect(existsSync(lxNatDir)).toBe(false);
    expect(lxJson.removed).toContain(lxNatDir);
    expect(existsSync(lxLegacySo)).toBe(false);
    expect(lxJson.removed).toContain(lxLegacySo);
    expect(existsSync(lxForeignFile)).toBe(true);
    expect(lxJson.removed).not.toContain(lxForeignFile);
    expect(existsSync(lxLegacyDir)).toBe(true);
    expect(lxJson.removed).not.toContain(lxLegacyDir);
    expect(existsSync(lxCleanLegacySo)).toBe(false);
    expect(lxJson.removed).toContain(lxCleanLegacySo);
    expect(existsSync(lxCleanLegacyDir)).toBe(false);
    expect(lxJson.removed).toContain(lxCleanLegacyDir);
    expect(existsSync(lxProfDir)).toBe(true);
    expect(lxJson.kept).toContain(lxProfDir);
    expect(existsSync(lxCleanProfDir)).toBe(true);
    expect(lxJson.kept).toContain(lxCleanProfDir);

    // 2. Homebrew uninstall: leaves binary alone and tells user to run `brew uninstall avioos`.
    writeFileSync(execPath, "hb-bin", { mode: 0o755 });
    const unHb = await dispatch(["uninstall"], { ...ctx, isHomebrew: true });
    expect(unHb.exitCode).toBe(EXIT_OK);
    expect(unHb.stdout).toContain("brew uninstall avioos");
    expect(existsSync(execPath)).toBe(true);

    // 3. `uninstall --remove-data` requires typed `remove` (or `--yes` with `--json`).
    const noConfirm = await dispatch(["uninstall", "--remove-data", "--json"], ctx);
    expect(noConfirm.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(noConfirm.stderr).error).toBe("confirm.missing");

    const badWord = await dispatch(["uninstall", "--remove-data"], { ...ctx, io: scriptedIO(["yes"]) });
    expect(badWord.exitCode).toBe(EXIT_FAIL);
    expect(existsSync(defDir)).toBe(true);

    // Plant an external store referenced by a profile AND a symlink inside profile dir pointing outside -> neither outside file is deleted!
    const outsideDir = join(home, "outside");
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    const preciousFile = join(outsideDir, "precious.txt");
    writeFileSync(preciousFile, "keep-me");
    const externalStore = join(outsideDir, "external.db");
    writeFileSync(externalStore, "ext-db");
    symlinkSync(outsideDir, join(defDir, "link-out"));

    const settingsFile = join(defDir, "settings.json");
    const settingsObj = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
    settingsObj.store = externalStore;
    writeFileSync(settingsFile, JSON.stringify(settingsObj), { mode: 0o600 });

    // Confirm with `remove` (and Linux key file test on a second profile).
    const fullUn = await dispatch(["uninstall", "--remove-data", "--yes", "--json"], ctx);
    expect(fullUn.exitCode).toBe(EXIT_OK);
    const fullJson = JSON.parse(fullUn.stdout) as { removed: string[]; kept: string[] };
    expect(existsSync(defDir)).toBe(false);
    expect(kc.get("default")).toBeNull();
    expect(existsSync(preciousFile)).toBe(true); // symlink NOT followed!
    expect(existsSync(externalStore)).toBe(true); // external store NOT deleted!
    expect(fullJson.kept).toContain(externalStore);
    expect(existsSync(execPath)).toBe(false);
    expect(lstatSync(outsideDir).isDirectory()).toBe(true);

    // Verify Linux XDG key file removal too.
    const linHome = join(tmpRoot, "un-lin");
    mkdirSync(linHome, { recursive: true, mode: 0o700 });
    const linEnv = { HOME: linHome, XDG_DATA_HOME: join(linHome, "d"), XDG_CONFIG_HOME: join(linHome, "c"), USER: "bob" };
    const linBin = join(linHome, "avioos");
    writeFileSync(linBin, "bin", { mode: 0o755 });
    const linCtx: DispatchContext = {
      env: linEnv,
      platform: "linux",
      execPath: linBin,
      version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
      runner: mockRunner().runner,
      isHomebrew: false,
      isPortFree: async () => true,
    };
    expect((await dispatch(["profile", "create", "default", "--json"], linCtx)).exitCode).toBe(EXIT_OK);
    const linKey = keyFilePath("default", linEnv);
    writeFileSync(linKey, `${"cc".repeat(32)}\n`, { mode: 0o600 });
    chmodSync(linKey, 0o600);
    const linRm = await dispatch(["uninstall", "--remove-data"], { ...linCtx, io: scriptedIO(["remove"]) });
    expect(linRm.exitCode).toBe(EXIT_OK);
    expect(existsSync(linKey)).toBe(false);
    expect(existsSync(linBin)).toBe(false);

    // Verify symlinked dataDir is NEVER traversed during `uninstall --remove-data` (DI13).
    const symHome = join(tmpRoot, "un-sym-data");
    const symOutside = join(symHome, "real-outside");
    const symDataParent = join(symHome, "xdg-data");
    mkdirSync(join(symOutside, "profiles", "default"), { recursive: true, mode: 0o700 });
    mkdirSync(symDataParent, { recursive: true, mode: 0o700 });
    const sentinel = join(symOutside, "profiles", "default", "sentinel.txt");
    writeFileSync(sentinel, "never-delete");
    symlinkSync(symOutside, join(symDataParent, "avioos"));
    const symBin = join(symHome, "avioos");
    writeFileSync(symBin, "bin", { mode: 0o755 });
    const symUn = await dispatch(["uninstall", "--remove-data", "--yes", "--json"], {
      env: { HOME: symHome, XDG_DATA_HOME: symDataParent, XDG_CONFIG_HOME: join(symHome, "xdg-cfg"), USER: "bob" },
      platform: "linux",
      execPath: symBin,
      version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
      runner: mockRunner().runner,
      isHomebrew: false,
    });
    expect(symUn.exitCode).toBe(EXIT_OK);
    expect(existsSync(sentinel)).toBe(true);
  });

  test("A56, DI6 detectReleaseTarget returns darwin-arm64 on Apple silicon and refuses Intel Macs with a named failure", () => {
    expect(RELEASE_TARGETS).toEqual([
      "darwin-arm64",
      "linux-x64",
      "linux-arm64",
      "linux-x64-musl",
      "linux-arm64-musl",
    ]);
    expect(detectReleaseTarget("darwin", "arm64")).toBe("darwin-arm64");
    for (const badArch of ["x64", "ia32"]) {
      let caught: unknown;
      try {
        detectReleaseTarget("darwin", badArch);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CliError);
      const cliErr = caught as CliError;
      expect(cliErr.code).toBe("system.unsupported");
      expect(cliErr.detail).toBe("avioos runs on Macs with Apple silicon.");
      expect(cliErr.exitCode).toBe(EXIT_FAIL);
    }
  });

  test("A56, DI6, DI9, DI10 min_os blocks updating macOS 15 into a macOS 26 release with zero archive download", async () => {
    const home = join(tmpRoot, "min-os-home");
    const appBin = join(home, "Applications", "avioos.app", "Contents", "MacOS", "avioos");
    const relDir = join(tmpRoot, "min-os-rel");
    mkdirSync(join(home, "Applications", "avioos.app", "Contents", "MacOS"), { recursive: true, mode: 0o755 });
    writeFileSync(appBin, "v1-binary", { mode: 0o755 });

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    const feedBase = "https://releases.avioos.test";
    buildTestRelease(relDir, "2.0.0", "v2-binary", rk, fk, feedBase);

    const downloaded: string[] = [];
    const fetchBytes = async (url: string): Promise<Uint8Array> => {
      downloaded.push(url);
      if (url.endsWith("/stable/release.json")) return new Uint8Array(readFileSync(join(relDir, "release.json")));
      if (url.endsWith("/stable/release.json.sig")) return new Uint8Array(readFileSync(join(relDir, "release.json.sig")));
      if (url.endsWith("/stable/fresh.json")) return new Uint8Array(readFileSync(join(relDir, "fresh.json")));
      if (url.endsWith("/stable/fresh.json.sig")) return new Uint8Array(readFileSync(join(relDir, "fresh.json.sig")));
      throw new Error(`unexpected archive download: ${url}`);
    };

    const env = { HOME: home, USER: "alice" };
    const plist15 = join(tmpRoot, "SystemVersion-15.4.plist");
    writeFileSync(
      plist15,
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>ProductVersion</key><string>15.4</string></dict></plist>',
    );
    const plist27 = join(tmpRoot, "SystemVersion-27.3.plist");
    writeFileSync(
      plist27,
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>ProductVersion</key><string>27.3</string></dict></plist>',
    );

    // 1. Daily check on macOS 15.4 (plist) returns available: null + notice: "system.too_old".
    const checkedOld = await checkForUpdate({
      env,
      platform: "darwin",
      arch: "arm64",
      target: "darwin-arm64",
      plistPath: plist15,
      currentVersion: "1.0.0",
      binaryChannel: "stable",
      roots,
      fetchBytes,
      force: true,
    });
    expect(checkedOld.available).toBeNull();
    expect(checkedOld.verified).toBeNull();
    expect(checkedOld.notice).toBe("system.too_old");
    expect(checkedOld.message).toBe("avioos 2.0.0 needs macOS 26 or later. This Mac has macOS 15.4, so avioos stays at 1.0.0.");

    // 2. Fallback when plist is absent: Darwin 24.6.0 -> macOS 15.6.
    const checkedFallback = await checkForUpdate({
      env,
      platform: "darwin",
      arch: "arm64",
      target: "darwin-arm64",
      plistPath: join(tmpRoot, "missing-sysver.plist"),
      kernel: "24.6.0",
      currentVersion: "1.0.0",
      binaryChannel: "stable",
      roots,
      fetchBytes,
      force: true,
    });
    expect(checkedFallback.available).toBeNull();
    expect(checkedFallback.notice).toBe("system.too_old");
    expect(checkedFallback.message).toBe("avioos 2.0.0 needs macOS 26 or later. This Mac has macOS 15.6, so avioos stays at 1.0.0.");

    // 3. `avioos update` CLI (plain text & --json) keeps 1.0.0, prints the person's sentence, and never downloads `.zip`.
    const baseCtx: DispatchContext = {
      env,
      platform: "darwin",
      arch: "arm64",
      target: "darwin-arm64",
      plistPath: plist15,
      execPath: appBin,
      uid: 501,
      version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
      runner: mockRunner().runner,
      roots,
      fetchBytes,
      isHomebrew: false,
      isManaged: false,
    };
    const cliText = await dispatch(["update"], { ...baseCtx, writeStderr: () => {} });
    expect(cliText.exitCode).toBe(EXIT_OK);
    expect(cliText.stdout.trim()).toBe("avioos 2.0.0 needs macOS 26 or later. This Mac has macOS 15.4, so avioos stays at 1.0.0.");
    const cliJson = await dispatch(["update", "--json"], baseCtx);
    expect(cliJson.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(cliJson.stdout)).toEqual({
      updated: false,
      from: "1.0.0",
      to: "1.0.0",
      notice: "system.too_old",
      message: "avioos 2.0.0 needs macOS 26 or later. This Mac has macOS 15.4, so avioos stays at 1.0.0.",
    });
    expect(downloaded.some(u => u.endsWith(".zip"))).toBe(false);
    expect(readFileSync(appBin, "utf8")).toBe("v1-binary");

    // 4. macOS 27.3 satisfies min_os "26.0" and sees the update as available.
    const checkedNew = await checkForUpdate({
      env,
      platform: "darwin",
      arch: "arm64",
      target: "darwin-arm64",
      plistPath: plist27,
      currentVersion: "1.0.0",
      binaryChannel: "stable",
      roots,
      fetchBytes,
      force: true,
    });
    expect(checkedNew.available?.version).toBe("2.0.0");
    expect(checkedNew.notice).toBeUndefined();
  });

  test("DI1, DI10 (#285): rollback --store --yes --json names every restored profile with its copy date and omits stores_put_back when kept", async () => {
    const home = join(tmpRoot, "json-stores-285");
    const env = { HOME: home, XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config") };
    const binDir = join(home, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    const execPath = join(binDir, "avioos");
    writeFileSync(join(binDir, "avioos.previous"), "older", { mode: 0o755 });
    const resetBin = () => {
      rmSync(execPath, { force: true });
      writeFileSync(execPath, "newer", { mode: 0o755 });
    };
    const ctx: DispatchContext = {
      env,
      platform: "linux",
      execPath,
      uid: 1000,
      version: { version: "2.0.0", channel: "stable", commit: "def5678" },
      runner: mockRunner((cmd, args) => ({ exitCode: 0, stdout: cmd === "systemctl" && args[1] === "show" ? "ActiveState=inactive\nMainPID=0\n" : "" })).runner,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      probeVersion: () => "1.0.0",
      previousMaxFormat: FORMAT,
    };
    const storeOf = (name: string) => join(profileDir(name, env, "linux"), "atom.db");
    const writeDb = (path: string, format: number) => {
      for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
      const db = new Database(path);
      db.run(`PRAGMA user_version = ${format}`);
      db.close();
    };
    for (const name of ["alpha", "beta", "kept"]) {
      expect((await dispatch(["profile", "create", name, "--json"], ctx)).exitCode).toBe(EXIT_OK);
    }

    resetBin();
    writeDb(storeOf("alpha"), FORMAT + 1);
    writeDb(storeOf("beta"), FORMAT + 1);
    writeDb(storeOf("kept"), FORMAT);
    const alphaCopy = `${storeOf("alpha")}.format-${FORMAT}.copy`;
    const betaCopy = `${storeOf("beta")}.format-${FORMAT}.copy`;
    writeDb(alphaCopy, FORMAT);
    writeDb(betaCopy, FORMAT);
    writeDb(`${storeOf("kept")}.format-${FORMAT - 1}.copy`, FORMAT - 1);
    const tAlpha = new Date("2026-12-20T10:15:00.000Z");
    const tBeta = new Date("2026-12-21T18:45:00.000Z");
    utimesSync(alphaCopy, tAlpha, tAlpha);
    utimesSync(betaCopy, tBeta, tBeta);

    const restored = await dispatch(["rollback", "--store", "--yes", "--json"], ctx);
    expect(restored.exitCode).toBe(EXIT_OK);
    const parsedRestored = JSON.parse(restored.stdout) as Record<string, unknown>;
    expect(parsedRestored).toEqual({
      from: "2.0.0",
      to: "1.0.0",
      store: "put back",
      stores_put_back: [
        { profile: "alpha", copied: statSync(alphaCopy).mtime.toISOString() },
        { profile: "beta", copied: statSync(betaCopy).mtime.toISOString() },
      ],
      stopped: ["alpha", "beta", "kept"],
    });
    expect(restored.stdout).not.toContain(home);

    // When all stores are already readable (`store: "kept"`), `stores_put_back` is omitted.
    resetBin();
    const keptRun = await dispatch(["rollback", "--store", "--yes", "--json"], ctx);
    expect(keptRun.exitCode).toBe(EXIT_OK);
    const parsedKept = JSON.parse(keptRun.stdout) as Record<string, unknown>;
    expect(parsedKept.store).toBe("kept");
    expect("stores_put_back" in parsedKept).toBe(false);
  });

  test("DI10 (#285): rollback refuses before prompting or stopping any profile when started from inside a service it stops", async () => {
    // 1. Unit checks for exact Linux cgroup unit matching (v2, v1, nested sub-cgroups, deleted suffix, no prefix collisions).
    expect(isInSystemdUnitCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/avioos@work.service\n", "avioos@work.service")).toBe(true);
    expect(isInSystemdUnitCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/avioos@work.service/flow-1\n", "avioos@work.service")).toBe(true);
    expect(isInSystemdUnitCgroup("1:name=systemd:/user.slice/user-1000.slice/avioos@work.service\n", "avioos@work.service")).toBe(true);
    expect(isInSystemdUnitCgroup("0::/user.slice/avioos@work.service (deleted)\n", "avioos@work.service")).toBe(true);
    expect(isInSystemdUnitCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/avioos@work-2.service\n", "avioos@work.service")).toBe(false);
    expect(isInSystemdUnitCgroup("0::/user.slice/user-1000.slice/session-1.scope\n", "avioos@work.service")).toBe(false);
    expect(isInSystemdUnitCgroup(null, "avioos@work.service")).toBe(false);

    const home = join(tmpRoot, "inside-self-285");
    const env = { HOME: home, XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config") };
    const binDir = join(home, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    const execPath = join(binDir, "avioos");
    writeFileSync(execPath, "newer", { mode: 0o755 });
    writeFileSync(join(binDir, "avioos.previous"), "older", { mode: 0o755 });

    const stoppedUnits: string[] = [];
    const pids = new Map<string, number>([
      ["avioos@alpha.service", 40100],
      ["avioos@work.service", 40200],
    ]);
    const linuxRunner = mockRunner((cmd, args) => {
      const unit = args.at(-1)!;
      if (cmd === "systemctl" && args[1] === "stop") {
        stoppedUnits.push(unit);
        pids.delete(unit);
      }
      if (cmd === "systemctl" && args[1] === "show") {
        const pid = pids.get(unit);
        return { exitCode: 0, stdout: pid !== undefined ? `ActiveState=active\nMainPID=${pid}\n` : "ActiveState=inactive\nMainPID=0\n" };
      }
      return { exitCode: 0, stdout: "" };
    }).runner;

    const baseCtx: DispatchContext = {
      env,
      platform: "linux",
      execPath,
      uid: 1000,
      version: { version: "2.0.0", channel: "stable", commit: "def5678" },
      runner: linuxRunner,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      probeVersion: () => "1.0.0",
      previousMaxFormat: FORMAT,
      writeStderr: () => {},
    };
    for (const name of ["alpha", "work"]) {
      expect((await dispatch(["profile", "create", name, "--json"], baseCtx)).exitCode).toBe(EXIT_OK);
      const db = new Database(join(profileDir(name, env, "linux"), "atom.db"));
      db.run(`PRAGMA user_version = ${FORMAT + 1}`);
      db.close();
      const copy = new Database(`${join(profileDir(name, env, "linux"), "atom.db")}.format-${FORMAT}.copy`);
      copy.run(`PRAGMA user_version = ${FORMAT}`);
      copy.close();
    }

    // 2. Linux detached flow child (not in `ancestors`, still in `avioos@work.service` cgroup):
    //    refused BEFORE prompting and BEFORE stopping `alpha` or `work`, both interactively and with `--json --yes`.
    let prompted = false;
    const noPromptIO: PromptIO = {
      ...scriptedIO(["rollback"]),
      readLine: async () => {
        prompted = true;
        return "rollback";
      },
    };
    const detachedCgroupCaller = {
      selfPid: 55000,
      ancestors: new Set<number>([1]),
      cgroupText: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/avioos@work.service\n",
    };
    const interactiveRefused = await dispatch(["rollback", "--store"], {
      ...baseCtx,
      io: noPromptIO,
      caller: detachedCgroupCaller,
    });
    expect(interactiveRefused.exitCode).toBe(EXIT_FAIL);
    expect(interactiveRefused.stdout).toBe("");
    expect(interactiveRefused.stderr).toContain("started from inside avioos (work), which it would stop, so nothing was changed.");
    expect(interactiveRefused.stderr).toContain("Run avioos rollback --store from a shell of your own, outside avioos.");
    expect(prompted).toBe(false);
    expect(stoppedUnits).toEqual([]);
    expect(readFileSync(execPath, "utf8")).toBe("newer");

    const jsonRefused = await dispatch(["rollback", "--store", "--yes", "--json"], {
      ...baseCtx,
      caller: detachedCgroupCaller,
    });
    expect(jsonRefused.exitCode).toBe(EXIT_FAIL);
    expect(jsonRefused.stdout).toBe("");
    expect(JSON.parse(jsonRefused.stderr).error).toBe("server.failed");
    expect(JSON.parse(jsonRefused.stderr).message).toContain("avioos (work)");
    expect(stoppedUnits).toEqual([]);

    // 3. Plain `avioos rollback` (without `--store`) also refuses when the caller's profile has a too-new store that rollback would stop.
    const plainRefused = await dispatch(["rollback"], {
      ...baseCtx,
      caller: detachedCgroupCaller,
    });
    expect(plainRefused.exitCode).toBe(EXIT_FAIL);
    expect(plainRefused.stderr).toContain("Run avioos rollback from a shell of your own, outside avioos.");
    expect(stoppedUnits).toEqual([]);

    // 3b. Linux cgroup caller with NO systemd user bus (`unsure`: installed unit + `systemctl show` non-zero)
    //     or with `MainPID=0` / `ActiveState=inactive` STILL refuses with `rollbackFromInside` (never `serviceUnknown`)!
    mkdirSync(dirname(systemdUnitPath("work", env)), { recursive: true });
    writeFileSync(systemdUnitPath("work", env), "[Unit]\n");
    const noBusRunner = mockRunner((cmd, args) => {
      if (cmd === "systemctl" && args[1] === "stop") stoppedUnits.push(args.at(-1)!);
      if (cmd === "systemctl" && args[1] === "show") return { exitCode: 1, stderr: "Failed to connect to bus" };
      return { exitCode: 0, stdout: "" };
    }).runner;
    const noBusJsonRefused = await dispatch(["rollback", "--store", "--yes", "--json"], {
      ...baseCtx,
      runner: noBusRunner,
      caller: detachedCgroupCaller,
    });
    expect(noBusJsonRefused.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(noBusJsonRefused.stderr).message).toContain("started from inside avioos (work)");
    expect(stoppedUnits).toEqual([]);

    const noBusPlainRefused = await dispatch(["rollback"], {
      ...baseCtx,
      runner: noBusRunner,
      caller: detachedCgroupCaller,
    });
    expect(noBusPlainRefused.exitCode).toBe(EXIT_FAIL);
    expect(noBusPlainRefused.stderr).toContain("started from inside avioos (work)");
    expect(stoppedUnits).toEqual([]);

    const inactiveRunner = mockRunner((cmd, args) => {
      if (cmd === "systemctl" && args[1] === "stop") stoppedUnits.push(args.at(-1)!);
      if (cmd === "systemctl" && args[1] === "show") return { exitCode: 0, stdout: "ActiveState=inactive\nMainPID=0\n" };
      return { exitCode: 0, stdout: "" };
    }).runner;
    const inactiveCgroupRefused = await dispatch(["rollback", "--store", "--yes", "--json"], {
      ...baseCtx,
      runner: inactiveRunner,
      caller: detachedCgroupCaller,
    });
    expect(inactiveCgroupRefused.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(inactiveCgroupRefused.stderr).message).toContain("started from inside avioos (work)");
    expect(stoppedUnits).toEqual([]);
    rmSync(systemdUnitPath("work", env), { force: true });

    // 4. Real OS `readSelfAncestors` path (no injected `caller`): mocking `work` with `process.ppid` refuses on Linux,
    //    while PID 1 is never treated as an avioos service root.
    if (process.platform === "linux" && process.ppid > 1) {
      const liveParentRunner = mockRunner((cmd, args) => {
        const unit = args.at(-1)!;
        if (cmd === "systemctl" && args[1] === "stop") stoppedUnits.push(unit);
        if (cmd === "systemctl" && args[1] === "show") {
          return {
            exitCode: 0,
            stdout: unit === "avioos@work.service" ? `ActiveState=active\nMainPID=${process.ppid}\n` : "ActiveState=active\nMainPID=1\n",
          };
        }
        return { exitCode: 0, stdout: "" };
      }).runner;
      const liveRefused = await dispatch(["rollback", "--store", "--yes", "--json"], {
        ...baseCtx,
        runner: liveParentRunner,
      });
      expect(liveRefused.exitCode).toBe(EXIT_FAIL);
      expect(JSON.parse(liveRefused.stderr).message).toContain("avioos (work)");
      expect(stoppedUnits).toEqual([]);
    }

    // 5. Process ancestry refusal on Linux & macOS (including live macOS `readSelfAncestors` walk with `process.ppid`).
    const ancestorsRefused = await dispatch(["rollback", "--store", "--yes", "--json"], {
      ...baseCtx,
      caller: {
        selfPid: 55000,
        ancestors: new Set<number>([54000, 40200, 1]),
        cgroupText: null,
      },
    });
    expect(ancestorsRefused.exitCode).toBe(EXIT_FAIL);
    expect(stoppedUnits).toEqual([]);

    const macBundleDir = join(tmpRoot, "mac-inside-285");
    const macAppBin = join(macBundleDir, "avioos.app", "Contents", "MacOS", "avioos");
    const macPrevBin = join(macBundleDir, ".avioos.previous", "Contents", "MacOS", "avioos");
    mkdirSync(dirname(macAppBin), { recursive: true });
    mkdirSync(dirname(macPrevBin), { recursive: true });
    writeFileSync(macAppBin, "newer", { mode: 0o755 });
    writeFileSync(macPrevBin, "older", { mode: 0o755 });
    const macHome = join(tmpRoot, "mac-home-285");
    const macEnv = { HOME: macHome };
    const macStopped: string[] = [];
    const macRunner = mockRunner((cmd, args) => {
      if (cmd === "/usr/bin/codesign") return { exitCode: 0, stdout: "", stderr: "" };
      if (cmd === "/bin/launchctl" && args[0] === "bootout") macStopped.push(args[1] ?? "");
      if (cmd === "/bin/launchctl" && args[0] === "print") {
        const target = args[1] ?? "";
        const pid = target.endsWith("com.avioos.work") ? 40200 : target.endsWith("com.avioos.alpha") ? 40100 : 0;
        return pid > 0 ? { exitCode: 0, stdout: `\tstate = running\n\tpid = ${pid}\n` } : { exitCode: 113, stdout: "" };
      }
      return { exitCode: 0, stdout: "" };
    }).runner;
    const macCtx: DispatchContext = {
      env: macEnv,
      platform: "darwin",
      execPath: macAppBin,
      uid: 501,
      version: { version: "2.0.0", channel: "dev", commit: "def5678" },
      runner: macRunner,
      isHomebrew: false,
      isManaged: false,
      isPortFree: async () => true,
      probeVersion: () => "1.0.0",
      previousMaxFormat: FORMAT,
      writeStderr: () => {},
    };
    for (const name of ["alpha", "work"]) {
      expect((await dispatch(["profile", "create", name, "--json"], macCtx)).exitCode).toBe(EXIT_OK);
    }
    const macAncestorsRefused = await dispatch(["rollback", "--store", "--yes", "--json"], {
      ...macCtx,
      caller: {
        selfPid: 55000,
        ancestors: new Set<number>([40200, 1]),
      },
    });
    expect(macAncestorsRefused.exitCode).toBe(EXIT_FAIL);
    expect(JSON.parse(macAncestorsRefused.stderr).message).toContain("avioos (work)");
    expect(macStopped).toEqual([]);

    // Real macOS `readSelfAncestors` live walk with `process.ppid` when running on darwin.
    if (process.platform === "darwin" && process.ppid > 1) {
      const liveMacRunner = mockRunner((cmd, args) => {
        if (cmd === "/usr/bin/codesign") return { exitCode: 0, stdout: "", stderr: "" };
        if (cmd === "/bin/launchctl" && args[0] === "bootout") macStopped.push(args[1] ?? "");
        if (cmd === "/bin/launchctl" && args[0] === "print") {
          const target = args[1] ?? "";
          if (target.endsWith("com.avioos.work")) return { exitCode: 0, stdout: `\tstate = running\n\tpid = ${process.ppid}\n` };
          if (target.endsWith("com.avioos.alpha")) return { exitCode: 0, stdout: `\tstate = running\n\tpid = 1\n` };
          return { exitCode: 113, stdout: "" };
        }
        return { exitCode: 0, stdout: "" };
      }).runner;
      const liveMacRefused = await dispatch(["rollback", "--store", "--yes", "--json"], {
        ...macCtx,
        runner: liveMacRunner,
      });
      expect(liveMacRefused.exitCode).toBe(EXIT_FAIL);
      expect(JSON.parse(liveMacRefused.stderr).message).toContain("avioos (work)");
      expect(macStopped).toEqual([]);
    }

    // 6. Plain `avioos rollback` with compatible store (`!tooNew`) does NOT stop `work` -> does NOT trigger `rollbackFromInside`;
    //    and a `byHand` profile (not stopped by rollback) whose store stays does NOT trigger `rollbackFromInside`.
    for (const name of ["alpha", "work"]) {
      const db = new Database(join(profileDir(name, env, "linux"), "atom.db"));
      db.run(`PRAGMA user_version = ${FORMAT}`);
      db.close();
    }
    const plainCompatible = await dispatch(["rollback", "--json"], {
      ...baseCtx,
      caller: detachedCgroupCaller,
    });
    expect(plainCompatible.exitCode).toBe(EXIT_OK);
    expect(stoppedUnits).toEqual([]);

    // Re-create newer binary and test `byHand` exclusion via `performRollback`: `work` is in `byHand` so it is not stopped.
    rmSync(execPath, { force: true });
    writeFileSync(execPath, "newer", { mode: 0o755 });
    const byHandOutcome = performRollback({
      env,
      platform: "linux",
      execPath,
      currentVersion: "2.0.0",
      binaryChannel: "stable",
      serviceCtx: { env, platform: "linux", execPath, uid: 1000, user: "alice", runner: linuxRunner },
      profileEnv: { env, platform: "linux", channel: "stable" },
      restoreStore: true,
      byHand: new Set(["work"]),
      probeVersion: () => "1.0.0",
      previousMaxFormat: FORMAT,
      isHomebrew: false,
      isManaged: false,
      caller: detachedCgroupCaller,
    });
    expect(byHandOutcome.off.byHand).toEqual(["work"]);

    // 7. PID 1 in service status never causes a false refusal, and outside caller proceeds cleanly.
    rmSync(execPath, { force: true });
    writeFileSync(execPath, "newer", { mode: 0o755 });
    for (const name of ["alpha", "work"]) {
      const db = new Database(join(profileDir(name, env, "linux"), "atom.db"));
      db.run(`PRAGMA user_version = ${FORMAT + 1}`);
      db.close();
    }
    pids.set("avioos@alpha.service", 1);
    pids.delete("avioos@work.service");
    const outsideOk = await dispatch(["rollback", "--store", "--yes", "--json"], {
      ...baseCtx,
      caller: {
        selfPid: 55000,
        ancestors: new Set<number>([1]),
        cgroupText: "0::/user.slice/user-1000.slice/session-1.scope\n",
      },
    });
    expect(outsideOk.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(outsideOk.stdout).store).toBe("put back");
  });
});
