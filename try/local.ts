// `bun try/local.ts <folder> [port]`: an Atom to try things against, on this machine alone.
//
// It keeps everything in the folder it is given: the store, its key, and, made at the first
// start, an administrator with a password and three tokens for programs: one to publish and
// to write addresses with, one that also lets Atom run what was published (`flow.run`), and
// one that reads the record of changes and nothing else (`changes.read`). The password and
// the tokens are written to files only their owner can read, and never shown: a program
// reads a token from its file. Started again on the same folder, it goes on with
// what is there.
//
// Not how Atom is installed: see .justai/expert/how-do-i-start-atom.md.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AtomError } from "../contract/model";
import type { Log } from "../src/server/serve";
import { readSettings } from "../src/server/settings";
import { start } from "../src/server/start";

const NAME = "dev@atom.test";
/**
 * What publishing into the registry, reading it and taking a version back ask for (G8, G11,
 * G15; withdrawing asks for more), which is also what making a host or an address of the
 * gateway asks; and what opening an address asks (GW7).
 */
const PERMISSIONS = ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open"];
/**
 * What letting a version run and writing an address that runs a flow ask of an
 * administrator's token (F1, F2): whoever holds it can have this Atom run what they publish,
 * as the account it was started as. It is kept apart, so that the token to publish with is
 * no more than that.
 */
const RUNS = [...PERMISSIONS, "flow.run"];
/** What reading the record of changes asks of an administrator's token, which then names no atoms (C8). */
const READS = ["changes.read"];

const [folderSaid, portSaid = "4280"] = process.argv.slice(2);
if (folderSaid === undefined || !/^\d{1,5}$/.test(portSaid)) {
  console.error("usage: bun try/local.ts <folder> [port]");
  process.exit(2);
}
const folder = resolve(folderSaid);
// The folder holds a key, a password and a token: never one inside the repository, where a commit could take them.
const repository = resolve(import.meta.dir, "..");
if (folder === repository || folder.startsWith(`${repository}/`)) {
  console.error(`atom: ${folder} is inside the repository: give a folder elsewhere, as ~/atom-try`);
  process.exit(2);
}
mkdirSync(folder, { recursive: true, mode: 0o700 });
const files = { store: join(folder, "atom.db"), key: join(folder, "atom.key"), password: join(folder, "password"), token: join(folder, "token"), runs: join(folder, "token-that-runs"), reads: join(folder, "token-that-reads") };

const log: Log = {
  // The setup code is used here and is of no use after: it is not repeated.
  info: line => {
    if (!line.startsWith("the setup code: ")) console.log(`atom: ${line}`);
  },
  error: (line, error) => console.error(`atom: ${line}${error instanceof Error ? ` ${JSON.stringify(error.stack ?? error.message)}` : ""}`),
};

/** A file only its owner can read. */
function keep(file: string, value: string): void {
  writeFileSync(file, `${value}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

async function ask(origin: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const answer = await fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: JSON.stringify(body) });
  if (!answer.ok) throw new Error(`${path}: ${answer.status} ${await answer.text()}`);
  return answer;
}

/** A38, A39: the first administrator, by the setup code; then a token of its own (A31). */
async function setUp(origin: string): Promise<void> {
  const code = readFileSync(`${files.store}.setup`, "utf8").trim();
  const password = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  keep(files.password, password);
  const session = await ask(origin, "/api/v1/setup", { code, name: NAME, password });
  const cookie = session.headers.getSetCookie().map(set => set.split(";")[0]!).join("; ");
  const { guard } = (await session.json()) as { guard: string };
  const made = await ask(origin, "/api/v1/me/tokens", { name: "try", permissions: PERMISSIONS, current: password }, { cookie, "x-atom-guard": guard });
  keep(files.token, ((await made.json()) as { token: string }).token);
}

/** One more token of the administrator, kept in a file of its own; made by signing in with the password kept here. */
async function another(origin: string, file: string, name: string, permissions: string[]): Promise<void> {
  const password = readFileSync(files.password, "utf8").trim();
  const session = await ask(origin, "/api/v1/sign-in/password", { name: NAME, password });
  const cookie = session.headers.getSetCookie().map(set => set.split(";")[0]!).join("; ");
  const { guard } = (await session.json()) as { guard: string };
  const made = await ask(origin, "/api/v1/me/tokens", { name, permissions, current: password }, { cookie, "x-atom-guard": guard });
  keep(file, ((await made.json()) as { token: string }).token);
}

try {
  const atom = await start(readSettings({ AVIOOS_STORE: files.store, AVIOOS_KEY_FILE: files.key, AVIOOS_PORT: portSaid, AVIOOS_UPDATES: process.env.AVIOOS_UPDATES ?? "no" }), log, { terminal: false });
  // A store that is set up gives no setup code: without its token file, a token is made by signing in.
  if (!existsSync(files.token) && existsSync(`${files.store}.setup`)) await setUp(atom.origin);
  // A folder that was set up before one of these tokens was made gets it now, where the password is still kept.
  // F1, F2: one that also names `flow.run`. C8: one that names `changes.read` alone (older stores gain it on start via SU5/SU9; only if removed does token creation fail `permission.unknown`).
  for (const [file, name, permissions, what] of [
    [files.runs, "try, and run", RUNS, "runs"],
    [files.reads, "try, and read what changed", READS, "reads what changed"],
  ] as const) {
    if (existsSync(file) || !existsSync(files.password)) continue;
    try {
      await another(atom.origin, file, name, [...permissions]);
    } catch (error) {
      console.error(`atom: no token that ${what} was made: ${String(error instanceof Error ? error.message : error)}`);
    }
  }
  console.log(`atom: ${atom.origin}`);
  console.log(`atom: the administrator is ${NAME}; its password is in ${files.password}`);
  if (existsSync(files.token)) {
    console.log(`atom: a token for programs is in ${files.token}`);
    console.log(`atom: try it: curl -s -H "Authorization: Bearer $(cat ${files.token})" ${atom.origin}/api/v1/me`);
    if (existsSync(files.runs)) console.log(`atom: a token that also lets a version run (flow.run) is in ${files.runs}: what it lets in runs as this account`);
    if (existsSync(files.reads)) console.log(`atom: a token that reads the record of changes (changes.read) is in ${files.reads}`);
  } else {
    console.log(`atom: ${files.token} is gone: sign in as the administrator and make a token (POST /api/v1/me/tokens), or start on a new folder`);
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await atom.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} catch (error) {
  console.error(`atom: ${error instanceof AtomError ? error.message : String(error)}`);
  process.exit(1);
}
