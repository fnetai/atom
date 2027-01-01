// SH21 (the-shell-and-its-apps.md): Atom built as one program (`bun run build`, run here as package.json says it) starts in a
// folder that holds nothing of the repository: the seed and the shell are inside it, and a
// flow's process, which Atom starts as `bun`, is the program itself: a version published,
// let run and asked at an address runs its flow there.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel } from "../kernel/kernel";
import { packQuantizedVec, quantizeInt8 } from "../kernel/vec/quantize";
import { archive } from "./registry/files/testing";
import { buildProgram } from "./testing/build-program";

const ROOT = join(import.meta.dir, "..", "..");
let folder: string;
let defaultCache: string;
let program: string;
let atom: ReturnType<typeof Bun.spawn> | undefined;
let origin: string;
const said: string[] = [];
const errors: string[] = [];

/** Continuously drains a stream into `lines` so the child never blocks on a full pipe and error logs are readable. */
async function drain(stream: ReadableStream<Uint8Array>, lines: string[]): Promise<void> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const piece of stream) {
    text += decoder.decode(piece, { stream: true });
    const parts = text.split("\n");
    lines.push(...parts.slice(0, -1));
    text = parts.at(-1) ?? "";
  }
  if (text.length > 0) lines.push(text);
}

/** Reads what the program writes until it says that it listens, and returns the origin it says to open. */
async function listening(out: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const piece of out) {
    text += decoder.decode(piece, { stream: true });
    said.push(...text.split("\n").slice(0, -1));
    text = text.slice(text.lastIndexOf("\n") + 1);
    const line = said.find(line => line.startsWith("avioos: listening on "));
    const open = said.find(line => line.startsWith("avioos: open "));
    if (line !== undefined && open !== undefined) return open.slice("avioos: open ".length);
  }
  throw new Error(`Atom ended before it listened: ${said.join("\n")}`);
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "atom-one-"));
  defaultCache = join(folder, "cache");
  mkdirSync(defaultCache, { recursive: true, mode: 0o700 });
  program = join(folder, "avioos");
  // The build script as package.json says it, run by this Bun, into this folder.
  buildProgram(program);
  // Files that Bun reads where a program it built starts, unless it was built not to: here, the one would stop Atom (`AVIOOS_RUNS` is
  // no number) and the other would run a file of the folder inside it. Atom reads neither.
  writeFileSync(join(folder, ".env"), "AVIOOS_RUNS=none\n");
  writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./before.js"]\n');
  writeFileSync(join(folder, "before.js"), 'require("node:fs").writeFileSync("ran-before", "");\n');
  // Started from a folder of its own, with nothing of the repository's environment: what it reads is inside it.
  atom = Bun.spawn([program, "serve"], {
    cwd: folder,
    env: { AVIOOS_STORE: join(folder, "atom.db"), AVIOOS_KEY_FILE: join(folder, "atom.key"), AVIOOS_PORT: "0", AVIOOS_CACHE: defaultCache },
    stdout: "pipe",
    stderr: "pipe",
  });
  void drain(atom.stderr as ReadableStream<Uint8Array>, errors);
  try {
    origin = new URL(await listening(atom.stdout as ReadableStream<Uint8Array>)).origin;
  } catch (error) {
    throw new Error(`${(error as Error).message}\n${errors.join("\n")}`);
  }
}, 120_000);

afterAll(async () => {
  atom?.kill("SIGTERM");
  await atom?.exited;
  rmSync(folder, { recursive: true, force: true });
});

describe("SH21 Atom as one program", () => {
  test("SH21 DI1 it starts with nothing beside it, reports --version, and loads the seed it holds", async () => {
    expect(said.some(line => /^avioos: the seed: \d+ atoms made/.test(line))).toBe(true);
    const ver = Bun.spawnSync([program, "--version", "--json"], { cwd: folder, stdout: "pipe", stderr: "pipe" });
    expect(ver.exitCode).toBe(0);
    expect(ver.stderr.toString()).toBe("");
    const parsed = JSON.parse(ver.stdout.toString()) as { version: string; channel: string; commit: string };
    expect(typeof parsed.version).toBe("string");
    expect(["stable", "beta", "dev"]).toContain(parsed.channel);
    expect(typeof parsed.commit).toBe("string");
    const health = await fetch(`${origin}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ up: true, store: true });
  });

  test("SH21 it reads no .env and no bunfig.toml of the folder it starts in", () => {
    expect(existsSync(join(folder, "ran-before"))).toBe(false);
  });

  test("SH21 SH4 SH1 it answers the shell, its entry files within 150 KiB, and every lazily loaded chunk from inside the program", async () => {
    const page = await fetch(`${origin}/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    const files = [...html.matchAll(/(?:href|src)="(\/[a-z0-9-]+-[a-z0-9]{8}\.[a-z0-9]+)"/g)].map(found => found[1]!);
    expect(files.filter(f => f.endsWith(".js")).length).toBe(1);
    expect(files.filter(f => f.endsWith(".css")).length).toBe(1);
    expect(files.length).toBeGreaterThanOrEqual(5);
    let sent = Buffer.byteLength(html);
    const seenStatic = new Set<string>();
    const staticQueue = [...new Set(files)];
    const lazyChunks = new Set<string>();
    const lazyCssRefs = new Set<string>();
    const decoder = new TextDecoder();
    while (staticQueue.length > 0) {
      const file = staticQueue.shift()!;
      if (seenStatic.has(file)) continue;
      seenStatic.add(file);
      const answer = await fetch(`${origin}${file}`);
      expect([file, answer.status, answer.headers.get("cache-control"), answer.headers.get("x-content-type-options")]).toEqual([
        file,
        200,
        "public, max-age=31536000, immutable",
        "nosniff",
      ]);
      const body = await answer.bytes();
      expect(body.length).toBeGreaterThan(0);
      if (file.endsWith(".js")) {
        expect(answer.headers.get("content-type")).toBe("text/javascript;charset=utf-8");
        const code = decoder.decode(body);
        sent += body.length;
        // Include any statically imported shared JS chunks in Home's 150 KiB budget (SH4).
        for (const match of code.matchAll(/(?:import|export)[^"]*from\s*"([^"]+)"|import\s*"([^"]+)"/g)) {
          const dep = match[1] ?? match[2];
          if (dep !== undefined && !seenStatic.has(dep)) staticQueue.push(dep);
        }
        for (const match of code.matchAll(/import\("([^"]+)"\)/g)) lazyChunks.add(match[1]!);
        for (const match of code.matchAll(/"(\/[a-z0-9-]+-[a-z0-9]{8}\.css)"/g)) lazyCssRefs.add(match[1]!);
      } else if (file.endsWith(".css")) {
        expect(answer.headers.get("content-type")).toBe("text/css;charset=utf-8");
        expect(body.length).toBeLessThanOrEqual(32 * 1024);
        sent += body.length;
      }
    }
    // SH4: compiled single-binary Home payload (HTML + CSS + entry JS + any statically imported shared JS) stays within 150 KiB.
    expect(sent).toBeLessThanOrEqual(150 * 1024);
    // SH21 + SH3: every direct and transitive dynamic import chunk is root-absolute and embedded inside the binary (not HTML fallback).
    expect(lazyChunks.size).toBeGreaterThanOrEqual(4);
    const seenLazy = new Set<string>();
    const lazyQueue = [...lazyChunks];
    while (lazyQueue.length > 0) {
      const chunk = lazyQueue.shift()!;
      if (seenLazy.has(chunk)) continue;
      seenLazy.add(chunk);
      expect(chunk).toMatch(/^\/[a-z0-9-]+-[a-z0-9]{8}\.js$/);
      const answer = await fetch(`${origin}${chunk}`);
      expect([chunk, answer.status, answer.headers.get("content-type"), answer.headers.get("cache-control"), answer.headers.get("x-content-type-options")]).toEqual([
        chunk,
        200,
        "text/javascript;charset=utf-8",
        "public, max-age=31536000, immutable",
        "nosniff",
      ]);
      const body = await answer.bytes();
      expect(body.length).toBeGreaterThan(0);
      const code = decoder.decode(body);
      for (const match of code.matchAll(/(?:import|export)[^"]*from\s*"([^"]+)"|import\s*"([^"]+)"|import\("([^"]+)"\)/g)) {
        const dep = match[1] ?? match[2] ?? match[3];
        if (dep !== undefined && !seenStatic.has(dep) && !seenLazy.has(dep)) lazyQueue.push(dep);
      }
      for (const match of code.matchAll(/"(\/[a-z0-9-]+-[a-z0-9]{8}\.css)"/g)) lazyCssRefs.add(match[1]!);
    }
    // SH21 + SH4: every lazy view stylesheet referenced by JS is embedded inside the compiled binary with immutable CSS headers.
    expect(lazyCssRefs.size).toBeGreaterThanOrEqual(10);
    for (const css of lazyCssRefs) {
      expect(seenStatic.has(css)).toBe(false);
      const answer = await fetch(`${origin}${css}`);
      expect([css, answer.status, answer.headers.get("content-type"), answer.headers.get("cache-control"), answer.headers.get("x-content-type-options"), answer.headers.get("referrer-policy")]).toEqual([
        css,
        200,
        "text/css;charset=utf-8",
        "public, max-age=31536000, immutable",
        "nosniff",
        "no-referrer",
      ]);
      const body = await answer.bytes();
      expect(body.length).toBeGreaterThan(0);
      expect(body.length).toBeLessThanOrEqual(16 * 1024);
    }
  });

  test("SH21 started as a flow's process is, it is bun and runs the file it is given", () => {
    const file = join(folder, "said.mjs");
    writeFileSync(file, "console.log(typeof Bun, process.argv.length);");
    writeFileSync(join(folder, "empty.toml"), "");
    const ran = Bun.spawnSync([program, "--no-install", "--no-env-file", `--config=${join(folder, "empty.toml")}`, file], { cwd: folder, env: { HOME: folder, BUN_BE_BUN: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdout: "pipe", stderr: "pipe" });
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout.toString().trim()).toBe("object 2");
  });

  test("SH21 F5 a version it lets run is asked at an address, and its flow runs in a process that is the program", async () => {
    // A38, A39: the first administrator, by the setup code it wrote beside its store; then a token that may let a version run (F1, F2).
    const code = (await Bun.file(join(folder, "atom.db.setup")).text()).trim();
    const password = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
    const json = { "content-type": "application/json", origin };
    const session = await fetch(`${origin}/api/v1/setup`, { method: "POST", headers: json, body: JSON.stringify({ code, name: "dev@atom.test", password }) });
    expect(session.status).toBe(201);
    const cookie = session.headers.getSetCookie().map(set => set.split(";")[0]!).join("; ");
    const { guard } = (await session.json()) as { guard: string };
    const permissions = ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "flow.run"];
    const made = await fetch(`${origin}/api/v1/me/tokens`, { method: "POST", headers: { ...json, cookie, "x-atom-guard": guard }, body: JSON.stringify({ name: "one", permissions, current: password }) });
    expect(made.status).toBe(201);
    const as = { ...json, authorization: `Bearer ${((await made.json()) as { token: string }).token}` };
    const ask = async (method: string, path: string, body: unknown) => {
      const answer = await fetch(`${origin}${path}`, { method, headers: as, body: body instanceof Uint8Array ? body : JSON.stringify(body) });
      return { status: answer.status, body: (await answer.json()) as { id?: string; error?: string } };
    };

    const engine = `export default class Engine {
      constructor(context) { this.context = context; }
      flow(name) { return { run: async params => ({ total: (params.items ?? []).length * 3, asked: this.context.request.path, bun: typeof Bun }) }; }
    }`;
    const sent = archive([
      { path: "package/package.json", content: JSON.stringify({ name: "@acme/shop", version: "1.0.0" }) },
      { path: "package/dist/host/esm/index.js", content: engine },
    ]);
    expect((await ask("PUT", `/api/v1/registry/@acme/shop/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
    expect((await ask("PUT", "/api/v1/registry/@acme/shop/1.0.0", { kind: "fnet.flow", files: { build: sent.digest } })).status).toBe(201);
    expect((await ask("PUT", "/api/v1/registry/@acme/shop/1.0.0/runs", { runs: true, file: "package/dist/host/esm/index.js", flows: ["quote"] })).status).toBe(200);
    const gateway = await fetch(`${origin}/api/v1/urn/gateway`, { headers: as });
    const host = await ask("POST", "/api/v1/atoms", { parent_id: ((await gateway.json()) as { id: string }).id, doc: { name: "api.localhost", type: "gateway.host" } });
    expect(host.status).toBe(201);
    const address = await ask("POST", "/api/v1/atoms", { parent_id: host.body.id, doc: { name: "quote", type: "gateway.address", serves: { flow: { of: "@acme/shop", version: "^1.0.0", flow: "quote" } } } });
    expect(address.status).toBe(201);

    // Asked as a visitor asks, under the host's name: the flow runs in the process the program started of itself.
    const port = new URL(origin).port;
    const answer = await fetch(`http://127.0.0.1:${port}/quote/orders/7`, { method: "POST", headers: { host: `api.localhost:${port}`, "content-type": "application/json" }, body: JSON.stringify({ items: ["tea", "cake"] }) });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ total: 6, asked: ["orders", "7"], bun: "object" });

    // SH21 LV1 LV3: live updates over WebSocket (`GET /api/v1/watch`) work in the compiled program.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/watch`, { headers: { host: `localhost:${port}`, origin, cookie } } as unknown as string[]);
    const messages: Array<{ kind: string; atoms?: string[]; cursor: string }> = [];
    const nextMsg = () =>
      new Promise<{ kind: string; atoms?: string[]; cursor: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("watch timeout in one-program")), 3000);
        ws.onmessage = event => {
          clearTimeout(timer);
          const msg = JSON.parse(String(event.data)) as { kind: string; atoms?: string[]; cursor: string };
          messages.push(msg);
          resolve(msg);
        };
      });
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("ws open failed in one-program"));
    });
    const readyP = nextMsg();
    ws.send(JSON.stringify({ guard, watch: { atoms: [host.body.id!] } }));
    const ready = await readyP;
    expect(ready.kind).toBe("ready");
    expect(ready.cursor).toHaveLength(51);
    const changedP = nextMsg();
    expect((await ask("POST", "/api/v1/atoms", { parent_id: host.body.id, doc: { name: "live-check", type: "gateway.address" } })).status).toBe(201);
    const changed = await changedP;
    expect(changed.kind).toBe("changed");
    expect(changed.atoms).toEqual([host.body.id!]);
    // SH21 AC1 AC4 AC5: Activity Part 1 endpoints work in the compiled program and see the live flow process.
    const actProcs = await fetch(`${origin}/api/v1/activity/processes`, { headers: { cookie } });
    expect(actProcs.status).toBe(200);
    const procsBody = (await actProcs.json()) as { scope: string; processes: Array<{ state: string; sources: Array<{ entry: string; version: string }> }> };
    expect(procsBody.scope).toBe("local");
    expect(procsBody.processes.some(p => p.state === "ready" && p.sources.some(s => s.entry === "@acme/shop" && s.version === "1.0.0"))).toBe(true);
    const actRuns = await fetch(`${origin}/api/v1/activity/runs`, { headers: { cookie } });
    expect(actRuns.status).toBe(200);
    expect(((await actRuns.json()) as { can_see_processes: boolean }).can_see_processes).toBe(true);
    const actTrigs = await fetch(`${origin}/api/v1/activity/triggers`, { headers: { cookie } });
    expect(actTrigs.status).toBe(200);

    ws.close(1000);

    // FL13, FL14, FL16, SH21, DI14: built-in `@avioos/editor` is embedded in the single
    // binary, synced on startup without repo files beside the binary, and serves icon & frame assets.
    const builtinList = await fetch(`${origin}/api/v1/apps`, { headers: { cookie } });
    expect(builtinList.status).toBe(200);
    const builtinApps = ((await builtinList.json()) as { apps: Array<{ id: string; scope: string; name: string; version: string; icon: string | null }> }).apps.filter(
      a => a.scope === "@avioos",
    );
    expect(builtinApps.map(a => a.name)).toEqual(["editor"]);
    for (const app of builtinApps) {
      expect(app.icon).not.toBeNull();
      const iconRes = await fetch(`${origin}${app.icon}`, { headers: { cookie } });
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get("content-type")).toBe("image/svg+xml");
      const verRes = await fetch(`${origin}/api/v1/registry/@avioos/${app.name}/${app.version}`, { headers: { cookie } });
      expect(verRes.status).toBe(200);
      const verBody = (await verRes.json()) as { version: { files: { build: { size: number } } } };
      expect(verBody.version.files.build.size).toBeLessThanOrEqual(512 * 1024);
    }
    const meRes = await fetch(`${origin}/api/v1/me`, { headers: { cookie } });
    const meBody = (await meRes.json()) as { directory: string | { id: string } };
    const myDirId = typeof meBody.directory === "string" ? meBody.directory : meBody.directory.id;
    const textFile = await ask("POST", "/api/v1/atoms", {
      parent_id: myDirId,
      doc: { name: "hello.txt", type: "atom.file.text", text: "from compiled binary" },
    });
    expect(textFile.status).toBe(201);
    const editorApp = builtinApps.find(a => a.name === "editor")!;
    const openedText = await fetch(`${origin}/api/v1/apps/${editorApp.id}/open`, {
      method: "POST",
      headers: { ...json, cookie, "x-atom-guard": guard },
      body: JSON.stringify({ atom: textFile.body.id, mode: "read" }),
    });
    expect(openedText.status).toBe(200);
    const { frame: textFrame } = (await openedText.json()) as { frame: string };
    const bundleRes = await fetch(`${origin}${textFrame}index.js`);
    expect(bundleRes.status).toBe(200);
    expect(await bundleRes.text()).toContain("createApp");

    // Server stack traces stay readable in the compiled program (no identifier minification): trigger a 502
    // `provider.unreachable` in `src/server/oidc.ts` against Atom's own loopback port and verify the stderr
    // log line still names the server functions (`fetched` and `askDiscovery`).
    const beforeErrors = errors.length;
    const providerFail = await fetch(`${origin}/api/v1/sign-in/providers`, {
      method: "POST",
      headers: { ...json, cookie, "x-atom-guard": guard },
      body: JSON.stringify({ name: "tracecheck", label: "Trace check", issuer: `http://127.0.0.1:${port}`, client_id: "c", admits: { domains: ["atom.test"] }, current: password }),
    });
    expect(providerFail.status).toBe(502);
    expect(await providerFail.json()).toEqual({ error: "provider.unreachable" });
    // Give the stderr drain loop a tick to collect the logged line.
    const deadline = Date.now() + 2000;
    while (errors.length === beforeErrors && Date.now() < deadline) await Bun.sleep(20);
    const traceLine = errors.slice(beforeErrors).find(line => line.includes("provider.unreachable"));
    expect(traceLine).toBeDefined();
    expect(traceLine).toContain("fetched");
    expect(traceLine).toContain("askDiscovery");
  }, 30_000);

  test("e6 DI14 compiled server stays silent/lazy when off and reports exact vector scan backend when enabled (reuses build)", async () => {
    // 1. Default-off compiled server never loads or logs a vector scanner and creates no native/ cache.
    expect(said.some(line => line.includes("vector scan:"))).toBe(false);
    expect(existsSync(join(defaultCache, "native"))).toBe(false);

    // 2. Seed a tiny Format 19 store with an active model and 2 vectors so the compiled server
    //    activates `VecSync` and resolves its scanner without building the binary a second time.
    const sub = mkdtempSync(join(tmpdir(), "atom-one-vec-"));
    const seededDb = join(sub, "vec.db");
    const seededKey = join(sub, "vec.key");
    let vecAtom: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const k = await Kernel.open(seededDb, { unindexed: ["sessions", "vault", "agents", "held"] });
      const dim = 8;
      const model = {
        model_id: "fake-compiled",
        dim,
        quant: "int8" as const,
        prefix_id: "none",
        digest: null,
        probe_vec: [1, 0, 0, 0, 0, 0, 0, 0],
        sure_high: 0.6,
        sure_mid: 0.45,
        calibrated: true,
      };
      const { gen } = await k.vecSetModel(model);
      const n1 = await k.create({ parent_id: null, doc: { name: "VecOne", type: "atom", text: "alpha" } });
      const packed = packQuantizedVec(quantizeInt8(new Float32Array([1, 0, 0, 0, 0, 0, 0, 0])));
      const h = new Uint8Array(new Bun.CryptoHasher("sha256").update("alpha").digest());
      await k.vecWriteAtom({
        atomId: n1.id,
        gen,
        token: "seed-vec",
        rows: [{ chunkNo: 0, kind: "passage", pathKey: "text", startU16: 0, endU16: 5, headingU16: -1, vec: packed, contentHash: h, inputHash: h }],
      });
      await k.close();

      // Match shipped layout when the native library is built locally/CI (no second bun build!).
      const target =
        process.platform === "darwin" && process.arch === "arm64"
          ? "darwin-arm64"
          : process.platform === "linux" && process.arch === "x64"
            ? "linux-x64"
            : process.platform === "linux" && process.arch === "arm64"
              ? "linux-arm64"
              : null;
      const libName = process.platform === "darwin" ? "libavioos_vec.dylib" : "libavioos_vec.so";
      const builtLib = target ? join(ROOT, "native", "vec", "dist", target, libName) : null;
      const hasNative = builtLib !== null && existsSync(builtLib);
      let binToRun = program;
      if (hasNative && process.platform === "darwin") {
        const appDir = join(sub, "avioos.app");
        const macDir = join(appDir, "Contents", "MacOS");
        const fwDir = join(appDir, "Contents", "Frameworks");
        mkdirSync(macDir, { recursive: true });
        mkdirSync(fwDir, { recursive: true });
        const copiedBin = join(macDir, "avioos");
        const copiedLib = join(fwDir, libName);
        copyFileSync(program, copiedBin);
        copyFileSync(builtLib, copiedLib);
        chmodSync(copiedBin, 0o755);
        chmodSync(copiedLib, 0o755);
        const sLib = Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", "--identifier", "com.avioos.avioos.vec", copiedLib], { stdout: "pipe", stderr: "pipe" });
        expect([sLib.exitCode, sLib.stderr.toString()]).toEqual([0, expect.any(String)]);
        const sBin = Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", copiedBin], { stdout: "pipe", stderr: "pipe" });
        expect([sBin.exitCode, sBin.stderr.toString()]).toEqual([0, expect.any(String)]);
        binToRun = copiedBin;
      } else if (hasNative && process.platform === "linux") {
        const runDir = join(sub, "bin");
        mkdirSync(runDir, { recursive: true });
        const copiedBin = join(runDir, "avioos");
        const copiedLib = join(runDir, libName);
        copyFileSync(program, copiedBin);
        copyFileSync(builtLib, copiedLib);
        chmodSync(copiedBin, 0o755);
        chmodSync(copiedLib, 0o755);
        binToRun = copiedBin;
      }

      const cacheDir = join(sub, "cache");
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const vecLines: string[] = [];
      vecAtom = Bun.spawn([binToRun, "serve"], {
        cwd: sub,
        env: { AVIOOS_STORE: seededDb, AVIOOS_KEY_FILE: seededKey, AVIOOS_PORT: "0", AVIOOS_UPDATES: "no", AVIOOS_CACHE: cacheDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const vecErrors: string[] = [];
      void drain(vecAtom.stderr as ReadableStream<Uint8Array>, vecErrors);
      const scanLine = await (async () => {
        const decoder = new TextDecoder();
        let buf = "";
        const reader = (vecAtom!.stdout as ReadableStream<Uint8Array>).getReader();
        const deadline = Date.now() + 8_000;
        try {
          while (Date.now() < deadline) {
            const next = await Promise.race([
              reader.read(),
              Bun.sleep(50).then(() => null),
            ]);
            if (next === null) continue;
            if (next.done) break;
            buf += decoder.decode(next.value, { stream: true });
            const parts = buf.split("\n");
            buf = parts.pop() ?? "";
            for (const line of parts) {
              vecLines.push(line);
              if (line.includes("vector scan:")) return line;
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        return null;
      })();

      if (scanLine === null) {
        throw new Error(`vector scan line missing; stdout=${vecLines.join("\n")} stderr=${vecErrors.join("\n")}`);
      }
      if (hasNative || process.env.ATOM_REQUIRE_NATIVE_VEC === "1") {
        expect(scanLine).toContain("vector scan: native (");
      } else {
        expect(scanLine).toContain("vector scan: TypeScript (TypeScript)");
      }
    } finally {
      vecAtom?.kill("SIGTERM");
      await vecAtom?.exited;
      rmSync(sub, { recursive: true, force: true });
    }
  }, 20_000);
});
