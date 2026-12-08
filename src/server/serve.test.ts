// A40 to A43, A52, W5, W19: Atom over HTTP, as far as it answers before anyone signs in.

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { Kernel } from "../kernel/kernel";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "atom-serve-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

async function running(env: Record<string, string> = {}, routes?: Parameters<typeof start>[2]): Promise<Started> {
  return start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0", ...env }), log, routes);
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

  test("W19 when the store does not answer, /health says so", async () => {
    const atom = await running();
    atom.kernel.close();
    const answer = await ask(atom, "/health");
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ up: true, store: false });
    await atom.stop();
  });

  test("A41 without a certificate Atom listens on both loopback addresses, on one port", async () => {
    const atom = await running();
    expect(atom.urls).toEqual([`http://127.0.0.1:${atom.port}/`, `http://[::1]:${atom.port}/`]);
    expect((await ask(atom, "/health", `localhost:${atom.port}`, {}, "::1")).status).toBe(200);
    await atom.stop();
  });

  test("A41 a Host that is not a loopback name with Atom's port, nor a name the settings give, gets nothing", async () => {
    const atom = await running({ ATOM_HOSTS: "atom.test" });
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

  test("W5 a path that is not there, or a method a path does not take, is answered by its name", async () => {
    const atom = await running();
    const nowhere = await ask(atom, "/nowhere");
    expect(nowhere.status).toBe(404);
    expect(await nowhere.json()).toEqual({ error: "path.unknown" });
    const posted = await ask(atom, "/health", undefined, { method: "POST" });
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET, HEAD");
    expect(await posted.json()).toEqual({ error: "method.unknown" });
    expect((await ask(atom, "/health", undefined, { method: "HEAD" })).status).toBe(200);
    await atom.stop();
  });

  test("W5 a failure is answered with its name, and nothing of what it was about", async () => {
    const atom = await running({}, {
      routes: {
        "/named": { GET: () => { throw new AtomError("store.busy", "/a/path/of/the/store.db"); } },
        "/unnamed": { GET: () => { throw new Error("a secret path /home/someone"); } },
      },
    });
    const named = await ask(atom, "/named");
    expect(named.status).toBe(503);
    expect(await named.text()).toBe(JSON.stringify({ error: "store.busy" }));
    const unnamed = await ask(atom, "/unnamed");
    expect(unnamed.status).toBe(500);
    expect(await unnamed.text()).toBe(JSON.stringify({ error: "server.failed" }));
    await atom.stop();
  });
});

describe("server: starting", () => {
  test("A52 a store no server has started gets the seed; one that has a fingerprint is not given it again", async () => {
    const store = join(folder, "seeded.db");
    const env = { ATOM_STORE: store, XDG_CONFIG_HOME: join(folder, "config") };
    const first = await running(env);
    expect(first.kernel.byUrn("settings/sign-in")).not.toBeNull();
    expect(first.keyFrom).toBe("made");
    // What an administrator removes of the seed stays removed.
    const settings = first.kernel.byUrn("settings/sign-in")!;
    first.kernel.remove(settings.id);
    await first.stop();

    const second = await running(env);
    expect(second.keyFrom).toBe("file");
    expect(second.kernel.byUrn("settings/sign-in")).toBeNull();
    await second.stop();
  });

  test("A52 a start stopped half way through the seed is finished by the next", async () => {
    const store = join(folder, "half.db");
    const half = Kernel.open(store);
    // As far as the root `system` and nothing more.
    half.create({ parent_id: null, doc: { name: "system", type: "atom.folder", system: true } });
    half.close();

    const atom = await running({ ATOM_STORE: store, XDG_CONFIG_HOME: join(folder, "config-half") });
    expect(atom.kernel.byUrn("rbac")).not.toBeNull();
    expect(atom.kernel.byUrn("settings/sign-in")).not.toBeNull();
    await atom.stop();
  });

  test("A45 a store whose key does not match does not start, and nothing listens", async () => {
    const store = join(folder, "keyed.db");
    const env = { ATOM_STORE: store, XDG_CONFIG_HOME: join(folder, "config-keyed") };
    await (await running(env)).stop();
    const closed = spyOn(Kernel.prototype, "close");
    try {
      const refused = await running({ ...env, ATOM_KEY: "44".repeat(32) }).then(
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
});
