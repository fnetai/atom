// SH5 to SH7, SH12, SH19 (the-shell-and-its-apps.md): what a version says it would be as an
// app, the administrator's mark that lets it open atoms, the list of apps and the order in
// which an atom opens in them, and an app's icon.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Asker, Scope } from "./asker";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const ENTRY = "dist/app/esm/index.js";
const ICON = "dist/app/esm/icon.svg";
const MODULE = "export function createApp({ container }) { return { run(props) { container.textContent = props.atom.id; return { dispose() {} }; } }; }\n";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>';

type Answer = { status: number; headers: Headers; body: any };

let atom: Started;
let kernel: Kernel;
let root: Id;
let alice: Id;

const tested = (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as === null) return { user: kernel.byUrn("user/guest")!.id, how: "guest" };
  const token = req.headers.get("x-test-token");
  if (token === null) return { user: as, how: "token" };
  const said = JSON.parse(token) as Partial<Scope>;
  return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null } };
};

async function ask(method: string, path: string, more: { as?: Id; body?: unknown; token?: Partial<Scope> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}` };
  if (more.as !== undefined) headers["x-test-as"] = more.as;
  if (more.token !== undefined) headers["x-test-token"] = JSON.stringify(more.token);
  const raw = more.body instanceof Uint8Array;
  if (more.body !== undefined && !raw) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: more.body === undefined ? undefined : raw ? (more.body as never) : JSON.stringify(more.body) });
  const text = await answer.text();
  let body: unknown = text;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {}
  return { status: answer.status, headers: answer.headers, body };
}

/** A version published with an archive that holds an app module and an icon, and what its doc says. */
async function publish(name: string, version: string, app: unknown, files: { path: string; content: string }[] = [{ path: `package/${ENTRY}`, content: MODULE }, { path: `package/${ICON}`, content: SVG }]): Promise<Answer> {
  const sent = archive(files);
  expect((await ask("PUT", `${R}/${name}/files/${sent.digest}`, { as: root, body: sent.bytes })).status).toBeLessThan(202);
  return ask("PUT", `${R}/${name}/${version}`, { as: root, body: { kind: "fnet.flow", doc: app === undefined ? {} : { app }, files: { build: sent.digest } } });
}

const said = (opens: string[] = ["order", "atom.folder"], asks: string[] = ["atom.get", "atom.list", "atom.edit"]) => ({ entry: ENTRY, opens, asks, icon: ICON });
const letOpen = (name: string, version: string, body: unknown, more: { as?: Id; token?: Partial<Scope> } = {}) => ask("PUT", `${R}/${name}/${version}/app`, { as: root, ...more, body });

beforeAll(async () => {
  atom = await start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0" }), log, { askedBy: tested, askedOnHost: tested });
  kernel = atom.kernel;
  root = kernel.byUrn("user/root")!.id;
  alice = kernel.create({ parent_id: kernel.byUrn("users")!.id, doc: { name: "alice@atom.test", type: "atom.user" } }).id;
  // A type `order`, which extends `atom.folder`.
  const types = kernel.byUrn("types")!.id;
  expect((await ask("POST", A, { as: root, body: { parent_id: types, doc: { name: "order", type: "atom.type", extends: "atom.folder" } } })).status).toBe(201);
});

afterAll(async () => {
  await atom.stop();
});

describe("apps: what a version says, and the mark that lets it (SH5, SH6, SH19)", () => {
  test("SH5 a version's doc may say app, as its shape says; anything else is refused by its field when it is published", async () => {
    expect((await publish("@sh5/ok", "1.0.0", said())).status).toBe(201);
    expect((await publish("@sh5/none", "1.0.0", undefined)).status).toBe(201);
    const refused = async (app: unknown) => (await publish("@sh5/bad", "1.0.0", app)).body;
    const cases: [unknown, string][] = [
      ["x", "app"],
      [{ ...said(), more: 1 }, "app"],
      [{ ...said(), entry: "/abs.js" }, "app.entry"],
      [{ ...said(), entry: 5 }, "app.entry"],
      [{ ...said(), opens: [] }, "app.opens"],
      [{ ...said(), opens: ["order", "order"] }, "app.opens"],
      [{ ...said(), asks: ["atom.share"] }, "app.asks"],
      [{ ...said(), asks: [] }, "app.asks"],
      [{ ...said(), icon: "icon.gif" }, "app.icon"],
    ];
    for (const [app, field] of cases) expect([app, await refused(app)]).toEqual([app, { error: "app.refused", field }]);
  });

  test("SH6 SH19 an administrator lets a version open atoms, with app.grant on a token; what is let is among what the version says", async () => {
    expect((await publish("@sh6/orders", "1.0.0", said())).status).toBe(201);
    expect(kernel.byUrn("permission/app.grant")?.name).toBe("app.grant");
    // Not an administrator; a token without app.grant.
    expect((await letOpen("@sh6/orders", "1.0.0", { app: true, opens: ["order"], grants: ["atom.get"] }, { as: alice })).status).toBeGreaterThanOrEqual(403);
    expect((await letOpen("@sh6/orders", "1.0.0", { app: true, opens: ["order"], grants: ["atom.get"] }, { token: { permissions: ["flow.run", "atom.get"] } })).body).toEqual({ error: "permission.denied", permission: "app.grant" });
    // What the version does not say, a type that is not there, a default it does not open.
    const field = async (body: unknown) => (await letOpen("@sh6/orders", "1.0.0", body)).body;
    expect(await field({ app: true, opens: ["page"], grants: [] })).toEqual({ error: "app.refused", field: "opens" });
    expect(await field({ app: true, opens: [], grants: [] })).toEqual({ error: "app.refused", field: "opens" });
    expect(await field({ app: true, opens: ["order"], grants: ["atom.delete"] })).toEqual({ error: "app.refused", field: "grants" });
    expect(await field({ app: true, opens: ["order"], grants: [], defaults: ["atom.folder"] })).toEqual({ error: "app.refused", field: "defaults" });
    expect(await field({ app: "yes" })).toEqual({ error: "input.invalid" });
    // A version that says no app; one whose archive has no entry.
    expect((await publish("@sh6/plain", "1.0.0", undefined)).status).toBe(201);
    expect(await (async () => (await letOpen("@sh6/plain", "1.0.0", { app: true, opens: ["order"], grants: [] })).body)()).toEqual({ error: "app.refused", field: "app" });
    expect((await publish("@sh6/empty", "1.0.0", said(), [{ path: "package/other.js", content: "1" }])).status).toBe(201);
    expect((await letOpen("@sh6/empty", "1.0.0", { app: true, opens: ["order"], grants: [] })).body).toEqual({ error: "app.refused", field: "app.entry" });
    // Let, with a token that names app.grant; the mark lies beside the version.
    const let_ = await letOpen("@sh6/orders", "1.0.0", { app: true, opens: ["order"], grants: ["atom.get", "atom.edit"], defaults: ["order"] }, { token: { permissions: ["app.grant", "atom.get"] } });
    expect(let_.status).toBe(200);
    const entry = kernel.child(kernel.child(kernel.byUrn("registry")!.id, "@sh6")!.id, "orders")!;
    expect(kernel.child(entry.id, "app:1.0.0")?.doc).toMatchObject({ opens: ["order"], grants: ["atom.get", "atom.edit"], defaults: ["order"] });
    // Taken back.
    expect((await letOpen("@sh6/orders", "1.0.0", { app: false })).status).toBe(200);
    expect(kernel.child(entry.id, "app:1.0.0")).toBeNull();
  });
});

describe("apps: listed, and in which an atom opens (SH7, SH12)", () => {
  test("SH7 SH12 the apps are listed to who signed in; for an atom, the nearest type's first, the administrator's choice first among them, then the one let first", async () => {
    for (const [name, opens] of [["@sh7/folders", ["atom.folder"]], ["@sh7/orders", ["order"]], ["@sh7/more", ["order"]]] as const) {
      expect((await publish(name, "1.0.0", said([...opens]))).status).toBe(201);
      expect((await letOpen(name, "1.0.0", { app: true, opens: [...opens], grants: ["atom.get"] })).status).toBe(200);
    }
    expect((await ask("GET", "/api/v1/apps")).status).toBe(401);
    const all = (await ask("GET", "/api/v1/apps", { as: root })).body.apps;
    expect(all.map((app: any) => `${app.scope}/${app.name}`)).toEqual(expect.arrayContaining(["@sh7/folders", "@sh7/orders", "@sh7/more"]));
    const one = all.find((app: any) => app.name === "orders");
    expect(one).toMatchObject({ scope: "@sh7", version: "1.0.0", opens: ["order"], grants: ["atom.get"], icon: `/api/v1/apps/${one.id}/icon` });
    // An order: the apps of `order` first (let first, then the other), then those of `atom.folder`, which it extends.
    const directory = kernel.child(kernel.byUrn("userdirs")!.id, root)!.id;
    const order = (await ask("POST", A, { as: root, body: { parent_id: directory, doc: { name: "o1", type: "order" } } })).body.id;
    const names = async () => (await ask("GET", `/api/v1/apps?for=${order}`, { as: root })).body.apps.map((app: any) => app.name).filter((name: string) => ["folders", "orders", "more"].includes(name));
    expect(await names()).toEqual(["orders", "more", "folders"]);
    // The administrator's choice for `order`.
    expect((await letOpen("@sh7/more", "1.0.0", { app: true, opens: ["order"], grants: ["atom.get"], defaults: ["order"] })).status).toBe(200);
    expect(await names()).toEqual(["more", "orders", "folders"]);
    // Made the choice of another, it is taken from the first, in the same transaction.
    expect((await letOpen("@sh7/orders", "1.0.0", { app: true, opens: ["order"], grants: ["atom.get"], defaults: ["order"] })).status).toBe(200);
    expect(await names()).toEqual(["orders", "more", "folders"]);
    // An atom that may not be got, one of a secret folder among them, is not there.
    expect((await ask("GET", `/api/v1/apps?for=${order}`, { as: alice })).status).toBe(404);
    expect((await ask("GET", `/api/v1/apps?for=${kernel.byUrn("sessions")!.id}`, { as: root })).status).toBe(404);
    // A version taken back is no app.
    expect((await ask("PUT", `${R}/@sh7/more/1.0.0/yanked`, { as: root, body: { yanked: true } })).status).toBeLessThan(300);
    expect(await names()).toEqual(["orders", "folders"]);
  });

  test("SH7 an app's icon is answered as a picture, never as a page", async () => {
    const all = (await ask("GET", "/api/v1/apps", { as: root })).body.apps;
    const app = all.find((one: any) => one.name === "orders");
    const icon = await ask("GET", app.icon, { as: root });
    expect([icon.status, icon.headers.get("content-type"), icon.headers.get("x-content-type-options")]).toEqual([200, "image/svg+xml", "nosniff"]);
    expect(icon.headers.get("content-security-policy")).toStartWith("sandbox");
    expect(icon.body).toBe(SVG);
    expect((await ask("GET", `/api/v1/apps/${kernel.byUrn("registry")!.id}/icon`, { as: root })).status).toBe(404);
  });
});
