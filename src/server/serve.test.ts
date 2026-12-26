// A40 to A43, A52, W5, W19: Atom over HTTP, as far as it answers before anyone signs in.

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { asModel, Kernel, SqliteKernel } from "../kernel/kernel";
import { answer, goesWithout, openStartingServer, serve, type Log } from "./serve";
import { testSettings } from "./testing/settings";
import { SEED, start, type Started } from "./start";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "atom-serve-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** Whether this system has ::1: CI and Docker do, a system with IPv6 turned off does not. */
const ipv6 = Object.values(networkInterfaces()).some(addresses => addresses?.some(address => address.address === "::1"));

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

async function running(env: Record<string, string> = {}, routes?: Parameters<typeof start>[2]): Promise<Started> {
  return start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", ...env }), log, routes);
}

/** A request to `address` that says `host` in its Host header. */
function ask(atom: Started, path: string, host = `localhost:${atom.port}`, init: RequestInit = {}, address = "127.0.0.1"): Promise<Response> {
  const at = address.includes(":") ? `[${address}]` : address;
  return fetch(`http://${at}:${atom.port}${path}`, { ...init, headers: { ...init.headers, host } });
}

describe("server: listening and answering", () => {
  test("W19 /health says that Atom is up and that its store answers, and nothing else", async () => {
    const atom = await running();
    const answer = await ask(atom, "/health");
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ up: true, store: true });
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.headers.get("content-type")).toStartWith("application/json");
    expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    await atom.stop();
  });

  test("W22 every answer, a failure too, is JSON that nothing keeps", async () => {
    const atom = await running();
    for (const [path, host, method] of [["/health", `localhost:${atom.port}`, "GET"], ["/api/v1/nowhere", `localhost:${atom.port}`, "GET"], ["/health", `localhost:${atom.port}`, "DELETE"], ["/health", "evil.test", "GET"]] as const) {
      const answer = await ask(atom, path, host, { method });
      expect(answer.headers.get("content-type")).toStartWith("application/json");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    }
    await atom.stop();
  });

  test("W19 when the store does not answer, /health says so", async () => {
    const atom = await running();
    await atom.kernel.close();
    const answer = await ask(atom, "/health");
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ up: true, store: false });
    await atom.stop();
  });

  test("A41 without a certificate Atom listens on both loopback addresses, on one port", async () => {
    const atom = await running();
    if (ipv6) {
      expect(atom.urls).toEqual([`http://127.0.0.1:${atom.port}/`, `http://[::1]:${atom.port}/`]);
      expect((await ask(atom, "/health", `localhost:${atom.port}`, {}, "::1")).status).toBe(200);
    } else {
      expect(atom.urls).toEqual([`http://127.0.0.1:${atom.port}/`]);
    }
    await atom.stop();
  });

  test("A41 a port that is taken stops Atom, on either address, also when another Atom has it", async () => {
    const first = await running();
    const second = await running({ AVIOOS_PORT: String(first.port) }).then(() => null, error => error);
    expect((second as AtomError).code).toBe("settings.invalid");
    await first.stop();

    // Who holds [::1] on Atom's port would get what a browser sends to localhost.
    if (!ipv6) return;
    const holder = Bun.serve({ hostname: "::1", port: 0, reusePort: false, fetch: () => new Response("another") });
    try {
      const refused = await running({ AVIOOS_PORT: String(holder.port) }).then(() => null, error => error);
      expect((refused as AtomError).code).toBe("settings.invalid");
      // Nothing of Atom stays listening on 127.0.0.1 behind it.
      expect(await fetch(`http://127.0.0.1:${holder.port}/health`).then(() => "answered", () => "refused")).toBe("refused");
    } finally {
      holder.stop(true);
    }
  });

  test("A41 only a system without IPv6, and only when nothing else was said, lets Atom go on without ::1", () => {
    const missing = Object.assign(new Error("address not available"), { code: "EADDRNOTAVAIL" });
    const taken = Object.assign(new Error("in use"), { code: "EADDRINUSE" });
    expect(goesWithout("::1", missing, { listenDefault: true })).toBe(true);
    expect(goesWithout("::1", Object.assign(new Error(), { code: "EAFNOSUPPORT" }), { listenDefault: true })).toBe(true);
    expect(goesWithout("::1", taken, { listenDefault: true })).toBe(false);
    expect(goesWithout("::1", missing, { listenDefault: false })).toBe(false);
    expect(goesWithout("127.0.0.1", missing, { listenDefault: true })).toBe(false);
  });

  test("A40 with a certificate and its key Atom speaks https", async () => {
    const fixtures = join(import.meta.dir, "fixtures");
    const atom = await running({ AVIOOS_CERT: join(fixtures, "localhost.cert.pem"), AVIOOS_CERT_KEY: join(fixtures, "localhost.key.pem") });
    expect(atom.urls[0]).toStartWith("https://");
    expect(atom.origin).toBe(`https://localhost:${atom.port}`);
    const answer = await fetch(`https://127.0.0.1:${atom.port}/health`, { headers: { host: `localhost:${atom.port}` }, tls: { rejectUnauthorized: false } });
    expect(await answer.json()).toEqual({ up: true, store: true });
    expect(await fetch(`http://127.0.0.1:${atom.port}/health`, { headers: { host: `localhost:${atom.port}` } }).then(() => "plain answered", () => "refused")).toBe("refused");
    await atom.stop();
  });

  test("A41 a Host that is not a loopback name with Atom's port, nor a name the settings give, gets nothing", async () => {
    const atom = await running({ AVIOOS_HOSTS: "atom.test" });
    for (const host of [`localhost:${atom.port}`, `127.0.0.1:${atom.port}`, `[::1]:${atom.port}`, `LOCALHOST:${atom.port}`, "atom.test"]) {
      expect((await ask(atom, "/health", host)).status).toBe(200);
    }
    for (const host of ["evil.test", `evil.test:${atom.port}`, "localhost", `localhost:${atom.port + 1}`, "127.0.0.1", `atom.test:${atom.port}`, `localhost:${atom.port}.evil.test`]) {
      const answer = await ask(atom, "/health", host);
      expect(answer.status).toBe(421);
      expect(await answer.json()).toEqual({ error: "request.misdirected" });
    }
    // Before anything else: also a path or a method that is not there.
    expect((await ask(atom, "/nothing", "evil.test")).status).toBe(421);
    expect((await ask(atom, "/health", "evil.test", { method: "POST" })).status).toBe(421);
    await atom.stop();
  });

  test("A41 a request without a Host gets nothing", async () => {
    const atom = await running();
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: atom.port,
      socket: { data(socket, data) { said += new TextDecoder().decode(data); }, open() {} },
    });
    let said = "";
    socket.write("GET /health HTTP/1.0\r\n\r\n");
    for (let i = 0; i < 50 && !said.includes("\r\n\r\n"); i++) await Bun.sleep(10);
    socket.end();
    expect(said).toStartWith("HTTP/1.1 421");
    await atom.stop();
  });

  test("W5 W1 a path that is not there, or a method a path does not take, is answered by its name; a path is taken as a browser makes it plain", async () => {
    const atom = await running();
    const nowhere = await ask(atom, "/api/v1/nowhere");
    expect(nowhere.status).toBe(404);
    expect(await nowhere.json()).toEqual({ error: "path.unknown" });
    const posted = await ask(atom, "/health", undefined, { method: "POST" });
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET, HEAD");
    expect(await posted.json()).toEqual({ error: "method.unknown" });
    expect((await ask(atom, "/health", undefined, { method: "HEAD" })).status).toBe(200);
    // W1: a path that is made plain first is answered as the plain one.
    const socket = await Bun.connect({ hostname: "127.0.0.1", port: atom.port, socket: { data(_, data) { said += new TextDecoder().decode(data); } } });
    let said = "";
    socket.write(`GET /x/../health HTTP/1.1\r\nHost: localhost:${atom.port}\r\nConnection: close\r\n\r\n`);
    for (let i = 0; i < 50 && !said.includes("}"); i++) await Bun.sleep(10);
    socket.end();
    expect(said).toStartWith("HTTP/1.1 200");
    expect(said).toContain('{"up":true,"store":true}');
    await atom.stop();
  });

  test("W5 a route that Bun did not answer is found again as Bun finds it: a part written out before a :name, and a :name decoded as Bun decodes it", async () => {
    const atom = await running({}, {
      routes: {
        "/t/:id": { GET: (_, params) => answer({ id: params.id }), PUT: () => answer({}) },
        "/t/batch": { POST: () => answer({}) },
      },
    });
    // Bun chooses a route for each method apart: on /t/batch, POST is its own and GET and PUT are /t/:id's.
    for (const path of ["/t/batch", "/q/../t/batch"]) {
      const socket = await Bun.connect({ hostname: "127.0.0.1", port: atom.port, socket: { data(_, data) { said += new TextDecoder().decode(data); } } });
      let said = "";
      socket.write(`DELETE ${path} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nConnection: close\r\n\r\n`);
      for (let i = 0; i < 50 && !said.includes("}"); i++) await Bun.sleep(10);
      socket.end();
      expect(said).toStartWith("HTTP/1.1 405");
      expect(said.toLowerCase()).toContain("allow: post, get, put, head");
      const got = await Bun.connect({ hostname: "127.0.0.1", port: atom.port, socket: { data(_, data) { answered += new TextDecoder().decode(data); } } });
      let answered = "";
      got.write(`GET ${path} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nConnection: close\r\n\r\n`);
      for (let i = 0; i < 50 && !answered.includes("}"); i++) await Bun.sleep(10);
      got.end();
      expect(answered).toContain('{"id":"batch"}');
    }
    for (const [sent, meant] of [["%E2%9C%93", "✓"], ["%zz", "\uFFFD"], ["x%zzy", "x\uFFFDy"], ["a%", "a\uFFFD"], ["%E0%A4%A", "\uFFFD\uFFFDA"], ["%C0%80", "\uFFFD"], ["%ED%A0%80", "\uFFFD"], ["%F4%90%80%80", "\uFFFD"], ["%F0%9F%98%80", "😀"]] as const) {
      // As Bun's route gives it, and as the server's own finding gives it for a path made plain.
      expect(((await (await ask(atom, `/t/${sent}`)).json()) as { id: string }).id).toBe(meant);
      const socket = await Bun.connect({ hostname: "127.0.0.1", port: atom.port, socket: { data(_, data) { said += new TextDecoder().decode(data); } } });
      let said = "";
      socket.write(`GET /q/../t/${sent} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nConnection: close\r\n\r\n`);
      for (let i = 0; i < 50 && !said.includes("}"); i++) await Bun.sleep(10);
      socket.end();
      expect(JSON.parse(said.slice(said.indexOf("{"))).id).toBe(meant);
    }
    await atom.stop();
  });

  test("W5 a failure is answered with its name, and nothing of what it was about", async () => {
    const atom = await running({}, {
      routes: {
        "/named": { GET: () => { throw new AtomError("store.busy", "/a/path/of/the/store.db"); } },
        "/unnamed": { GET: () => { throw new Error("a secret path /home/someone"); } },
        "/theirs": { GET: () => { throw new AtomError("input.invalid", "name\natom: listening on evil"); } },
      },
    });
    const named = await ask(atom, "/named");
    expect(named.status).toBe(503);
    expect(await named.text()).toBe(JSON.stringify({ error: "store.busy" }));
    const unnamed = await ask(atom, "/unnamed");
    expect(unnamed.status).toBe(500);
    expect(await unnamed.text()).toBe(JSON.stringify({ error: "server.failed" }));

    // A failure of Atom's goes to the log on one line; what the request did wrong does not go there at all.
    lines.length = 0;
    expect((await ask(atom, "/theirs")).status).toBe(400);
    expect(lines).toEqual([]);
    await ask(atom, "/named");
    expect(lines).toEqual([`a request failed: ${JSON.stringify("store.busy: /a/path/of/the/store.db")}`]);
    await atom.stop();
  });
});

describe("server: starting", () => {
  test("A52 a store no server has started gets the seed; one that has a fingerprint is not given it again", async () => {
    const store = join(folder, "seeded.db");
    const env = { AVIOOS_STORE: store, XDG_CONFIG_HOME: join(folder, "config") };
    const first = await running(env);
    expect(await first.kernel.byUrn("settings/sign-in")).not.toBeNull();
    expect(first.keyFrom).toBe("made");
    // What an administrator removes of the seed stays removed.
    const settings = (await first.kernel.byUrn("settings/sign-in"))!;
    await first.kernel.remove(settings.id);
    await first.stop();

    const second = await running(env);
    expect(second.keyFrom).toBe("file");
    expect(await second.kernel.byUrn("settings/sign-in")).toBeNull();
    await second.stop();
  });

  test("A52 SU2 the seed is loaded before the key on a new store; a fingerprintless store with sealed data is not given the seed whole", async () => {
    // 1. New store (nothing sealed): a start stopped by the key still loaded the seed first (A52).
    const fresh = join(folder, "before-key-fresh.db");
    const refusedFresh = await running({ AVIOOS_STORE: fresh, AVIOOS_KEY: "not-a-valid-key" }).then(() => null, error => error);
    expect((refusedFresh as AtomError).code).toBe("store.key");
    const afterFresh = await Kernel.open(fresh);
    expect(await afterFresh.byUrn("settings/sign-in")).not.toBeNull();
    await afterFresh.close();

    // 2. Fingerprintless store holding something sealed (SU2, SU6): never given the seed whole; key mismatch stops before upgrade.
    const store = join(folder, "before-key.db");
    const kernel = await Kernel.open(store);
    await loadSnapshot(asModel(kernel), await readSnapshot(SEED));
    await kernel.remove((await kernel.byUrn("settings/sign-in"))!.id);
    await kernel.create({ parent_id: (await kernel.byUrn("sign-in"))!.id, doc: { name: "a-password", type: "atom.user.password" } });
    await kernel.close();

    const refused = await running({ AVIOOS_STORE: store, XDG_CONFIG_HOME: join(folder, "config-before-key") }).then(() => null, error => error);
    expect((refused as AtomError).code).toBe("store.key");
    const after = await Kernel.open(store);
    expect(await after.byUrn("settings/sign-in")).toBeNull();
    await after.close();
  });

  test("A52 the kernel opened alone does not load the seed", async () => {
    const kernel = await Kernel.open(":memory:");
    expect((await kernel.children(null)).atoms).toEqual([]);
    await kernel.close();
  });

  test("A52 a start stopped half way through the seed is finished by the next", async () => {
    const store = join(folder, "half.db");
    const half = await Kernel.open(store);
    // As far as the root `system` and nothing more.
    await half.create({ parent_id: null, doc: { name: "system", type: "atom.folder", system: true } });
    await half.close();

    const atom = await running({ AVIOOS_STORE: store, XDG_CONFIG_HOME: join(folder, "config-half") });
    expect(await atom.kernel.byUrn("rbac")).not.toBeNull();
    expect(await atom.kernel.byUrn("settings/sign-in")).not.toBeNull();
    await atom.stop();
  });

  test("A45 a store whose key does not match does not start, and nothing listens", async () => {
    const store = join(folder, "keyed.db");
    const env = { AVIOOS_STORE: store, XDG_CONFIG_HOME: join(folder, "config-keyed") };
    await (await running(env)).stop();
    const closed = spyOn(SqliteKernel.prototype, "close");
    try {
      const refused = await running({ ...env, AVIOOS_KEY: "44".repeat(32) }).then(
        () => null,
        error => error,
      );
      expect(refused).toBeInstanceOf(AtomError);
      expect((refused as AtomError).code).toBe("store.key");
      // The store was closed behind it.
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      closed.mockRestore();
    }
  });

  test("CL14, GW3: /health/live & /health/ready enforce GET/HEAD Host-exemption, zero CORS, 421/405 on other methods, and GW3 gateway precedence in starting and active modes", async () => {
    const allowedOrigin = "https://console.example";
    const settings = testSettings({
      AVIOOS_STORE: ":memory:",
      AVIOOS_PORT: "0",
      AVIOOS_ORIGINS: allowedOrigin,
      AVIOOS_GATEWAY_HOSTS: "*.localhost",
    });
    const starting = openStartingServer(settings, log);
    const k = await Kernel.open(":memory:");
    try {
      const probe = (path: string, host: string, method = "GET", extraHeaders: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${starting.port}${path}`, {
          method,
          headers: { host, origin: allowedOrigin, ...extraHeaders },
        });

      // 1. Starting mode (`active === null`):
      // GET & HEAD on /health/live -> 200 Host-exempt, zero CORS even with allowed Origin.
      const liveStarting = await probe("/health/live", `10.0.0.5:${starting.port}`);
      expect(liveStarting.status).toBe(200);
      expect(await liveStarting.json()).toEqual({ up: true });
      expect(liveStarting.headers.get("access-control-allow-origin")).toBeNull();

      const headLive = await probe("/health/live", `10.0.0.5:${starting.port}`, "HEAD");
      expect(headLive.status).toBe(200);
      expect(headLive.headers.get("access-control-allow-origin")).toBeNull();

      // GET & HEAD on /health/ready -> 503 Host-exempt, zero CORS.
      const readyStarting = await probe("/health/ready", `10.0.0.5:${starting.port}`);
      expect(readyStarting.status).toBe(503);
      expect(await readyStarting.json()).toEqual({ ready: false, store: false });
      expect(readyStarting.headers.get("access-control-allow-origin")).toBeNull();

      const headReady = await probe("/health/ready", `10.0.0.5:${starting.port}`, "HEAD");
      expect(headReady.status).toBe(503);
      expect(headReady.headers.get("access-control-allow-origin")).toBeNull();

      // Non-GET/HEAD with spoofed Host -> 421 request.misdirected; with valid Host -> 405 Allow: GET, HEAD, zero CORS.
      const postBadHost = await probe("/health/live", "evil.example", "POST");
      expect(postBadHost.status).toBe(421);
      expect(((await postBadHost.json()) as { error: string }).error).toBe("request.misdirected");

      const postGoodHost = await probe("/health/live", `localhost:${starting.port}`, "POST");
      expect(postGoodHost.status).toBe(405);
      expect(postGoodHost.headers.get("allow")).toBe("GET, HEAD");
      expect(postGoodHost.headers.get("access-control-allow-origin")).toBeNull();

      // GW3 precedence in starting mode: gateway host `app.localhost` NEVER answers Atom's `/health/live` 200 `{ up: true }`.
      const gwStartingLive = await probe("/health/live", `app.localhost:${starting.port}`);
      expect(gwStartingLive.status).toBe(503);
      expect(((await gwStartingLive.json()) as { error: string }).error).toBe("store.busy");
      expect(gwStartingLive.headers.get("access-control-allow-origin")).toBeNull();

      // 2. Active mode with gateway handler:
      let gatewaySeen = 0;
      starting.activate(k, {
        gateway: {
          lets: name => name === "app.localhost",
          answer: () => {
            gatewaySeen++;
            return answer({ from: "gateway" }, 200);
          },
        },
      });

      const readyActive = await probe("/health/ready", `10.0.0.5:${starting.port}`);
      expect(readyActive.status).toBe(200);
      expect(await readyActive.json()).toEqual({ ready: true, store: true });
      expect(readyActive.headers.get("access-control-allow-origin")).toBeNull();

      // GW3 precedence in active mode: gateway host routes to gateway even for `/health/live` and `/health/ready`.
      const gwActiveLive = await probe("/health/live", `app.localhost:${starting.port}`);
      expect(gwActiveLive.status).toBe(200);
      expect(await gwActiveLive.json()).toEqual({ from: "gateway" });
      const gwActiveReady = await probe("/health/ready", `app.localhost:${starting.port}`);
      expect(gwActiveReady.status).toBe(200);
      expect(await gwActiveReady.json()).toEqual({ from: "gateway" });
      expect(gatewaySeen).toBe(2);

      // `markTooNew()` immediately flips BOTH `/health/ready` and `/health` to 503.
      starting.markTooNew();
      const readyTooNew = await probe("/health/ready", `10.0.0.5:${starting.port}`);
      expect(readyTooNew.status).toBe(503);
      const healthTooNew = await probe("/health", `localhost:${starting.port}`);
      expect(healthTooNew.status).toBe(503);
      expect(await healthTooNew.json()).toEqual({ up: true, store: false });
    } finally {
      await starting.stop();
      await k.close();
    }
  });

  test("W5: client disconnect while reading a JSON request body logs zero server errors", async () => {
    const { bodyOf, ClientDisconnected, OTHER_BODY_LIMIT } = await import("./changes");
    const brokenReq = new Request("http://localhost/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('{"partial":'));
        },
        pull(ctrl) {
          ctrl.error(new Error("socket reset by peer"));
        },
      }),
    });
    let caught: unknown = null;
    try {
      await bodyOf(brokenReq, OTHER_BODY_LIMIT, "request.too_large");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ClientDisconnected);

    const { connect } = await import("node:net");
    const errors: string[] = [];
    const k = await Kernel.open(":memory:");
    const s = serve(
      k,
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }),
      { info: () => {}, error: (line: string) => errors.push(line) },
      {
        routes: {
          "/api/v1/echo": {
            POST: async (req: Request) => answer(await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large")),
          },
        },
      },
    );
    try {
      await new Promise<void>(resolve => {
        const sock = connect({ host: "127.0.0.1", port: s.port }, () => {
          sock.write(
            `POST /api/v1/echo HTTP/1.1\r\nHost: localhost:${s.port}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"a":`,
          );
          setTimeout(() => {
            sock.destroy();
            resolve();
          }, 40);
        });
        sock.on("error", () => resolve());
      });
      await Bun.sleep(60);
      expect(errors).toEqual([]);
      const healthy = await fetch(`${s.origin}/api/v1/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true }),
      });
      expect(healthy.status).toBe(200);
      expect(await healthy.json()).toEqual({ ok: true });
      expect(errors).toEqual([]);

      // Also verify cancelRun, endActivityProcess, and chunked Content-Type-less vault DELETE map body disconnects to ClientDisconnected (0 log errors).
      const { loadSnapshot, readSnapshot } = await import("../../contract/snapshot");
      const { seedFile } = await import("../../contract/rules/snapshot");
      const { asModel } = await import("../kernel/kernel");
      const { cancelRun } = await import("./activity/cancel");
      const { endActivityProcess } = await import("./activity/processes");
      const { vaultRoutes } = await import("./vault/routes");
      const { recordAsker } = await import("./asker");
      const seededK = await Kernel.open(":memory:");
      try {
        await loadSnapshot(asModel(seededK), await readSnapshot(seedFile));
        const rootUser = (await seededK.byUrn("user/root"))!;
        if ((await seededK.byUrn("vault")) === null) {
          const sys = (await seededK.byUrn("system"))!;
          await seededK.create({ parent_id: sys.id, doc: { name: "vault", type: "atom.folder", system: true }, urn: "vault" });
        }
        const adminAsker = recordAsker({ how: "session" as const, user: rootUser.id, session: "s-digest", who: { kind: "user" as const, id: rootUser.id } });
        const askerOf = async () => adminAsker;
        const guard = () => {};
        const brokenStream = (contentType?: string) =>
          new Request("http://localhost/test", {
            method: "POST",
            ...(contentType ? { headers: { "content-type": contentType } } : {}),
            body: new ReadableStream<Uint8Array>({
              pull(ctrl) {
                ctrl.error(new Error("socket reset by peer"));
              },
            }),
          });
        const handlers: Array<[string, () => Promise<Response>]> = [
          ["cancelRun", () => cancelRun({ kernel: seededK, askerOf, guard, runs: {} as never, now: () => Date.now() })(brokenStream("application/json"), { id: "run-1" })],
          ["endActivityProcess", () => endActivityProcess({ kernel: seededK, askerOf, guard, flows: {} as never })(brokenStream("application/json"), { id: "00000000-0000-4000-8000-000000000001" })],
          [
            "vaultDeleteNoContentType",
            () =>
              (vaultRoutes({ kernel: seededK, key: new Uint8Array(32), askerOf, guard, proof: async () => {}, now: () => Date.now(), log: { info: () => {}, error: () => {} } })["/api/v1/vault/:name"] as any).DELETE(
                brokenStream(),
                { name: "my_secret" },
              ),
          ],
        ];
        for (const [label, call] of handlers) {
          let err: unknown = null;
          try {
            await call();
          } catch (e) {
            err = e;
          }
          expect([label, err instanceof ClientDisconnected]).toEqual([label, true]);
        }
      } finally {
        await seededK.close();
      }
    } finally {
      await s.stop();
      await k.close();
    }
  });
});
