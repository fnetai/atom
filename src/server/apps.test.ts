// SH5 to SH7, SH12, SH19 (the-shell-and-its-apps.md): what a version says it would be as an
// app, the administrator's mark that lets it open atoms, the list of apps and the order in
// which an atom opens in them, and an app's icon.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AtomError, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Asker, Scope } from "./asker";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { guardOf } from "./secrets";
import { askerOf } from "./signin/who";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";
import { APP_TOKENS_AT_MOST, OPEN_MS } from "./apps/tokens";
import { digestOf } from "./secrets";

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

const tested = (async (req: Request): Promise<Asker> => {
  // A real token, an app's among them, is asked as Atom asks it.
  if (req.headers.get("authorization") !== null) return await askerOf(atom.gate, req);
  const as = req.headers.get("x-test-as");
  if (as === null) return { user: (await kernel.byUrn("user/guest"))!.id, how: "guest" };
  const session = req.headers.get("x-test-session");
  if (session !== null) return { user: as, how: "session", session };
  const token = req.headers.get("x-test-token");
  if (token === null) return { user: as, how: "token" };
  const said = JSON.parse(token) as Partial<Scope>;
  return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null } };
}) as unknown as (req: Request) => Asker;

async function ask(method: string, path: string, more: { as?: Id; body?: unknown; token?: Partial<Scope>; session?: string; guard?: boolean; headers?: Record<string, string> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, ...more.headers };
  if (more.session !== undefined) {
    headers["x-test-session"] = more.session;
    if (more.guard !== false) headers["x-atom-guard"] = guardOf(atom.gate.key, more.session);
  }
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
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: standingAskers(() => atom.kernel, tested), askedOnHost: standingAskers(() => atom.kernel, tested) });
  kernel = atom.kernel;
  root = (await kernel.byUrn("user/root"))!.id;
  alice = (await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "alice@atom.test", type: "atom.user" } })).id;
  // A type `order`, which extends `atom.folder`.
  const types = (await kernel.byUrn("types"))!.id;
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
    expect((await kernel.byUrn("permission/app.grant"))?.name).toBe("app.grant");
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
    const entry = (await kernel.child((await kernel.child((await kernel.byUrn("registry"))!.id, "@sh6"))!.id, "orders"))!;
    expect((await kernel.child(entry.id, "app:1.0.0"))?.doc).toMatchObject({ opens: ["order"], grants: ["atom.get", "atom.edit"], defaults: ["order"] });
    // Taken back.
    expect((await letOpen("@sh6/orders", "1.0.0", { app: false })).status).toBe(200);
    expect(await kernel.child(entry.id, "app:1.0.0")).toBeNull();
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
    const directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, root))!.id;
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
    expect((await ask("GET", `/api/v1/apps?for=${(await kernel.byUrn("sessions"))!.id}`, { as: root })).status).toBe(404);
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
    expect((await ask("GET", `/api/v1/apps/${(await kernel.byUrn("registry"))!.id}/icon`, { as: root })).status).toBe(404);
  });
});

/** A session of a user, as signing in makes one: the digest a request of it carries. */
const sessionFor = async (user: Id): Promise<string> => digestOf((await kernel.transaction(tx => makeSession(tx, user, "password"))).token);

describe("apps: opening an atom in an app (SH8 to SH11, SH13, SH14)", () => {
  /** An app let open `order` and `atom.folder`, with the grants said. */
  async function app(name: string, grants: string[]): Promise<Id> {
    expect((await publish(name, "1.0.0", said())).status).toBe(201);
    expect((await letOpen(name, "1.0.0", { app: true, opens: ["order", "atom.folder"], grants })).status).toBe(200);
    return (await ask("GET", "/api/v1/apps", { as: root })).body.apps.find((one: any) => `${one.scope}/${one.name}` === name).id;
  }
  const directory = async () => (await kernel.child((await kernel.byUrn("userdirs"))!.id, root))!.id;
  const made = async (parent: Id, name: string, type: string): Promise<Id> => (await ask("POST", A, { as: root, body: { parent_id: parent, doc: { name, type } } })).body.id;
  const open = (id: Id, body: unknown, session: string, guard = true) => ask("POST", `/api/v1/apps/${id}/open`, { as: root, session, guard, body });

  test("SH10 SH13 opening needs a session with its guard; reading a leaf needs no consent; more, or a folder, needs it, for the atom or its parent", async () => {
    const reader = await app("@sh10/reader", ["atom.get"]);
    const editor = await app("@sh10/editor", ["atom.get", "atom.list", "atom.edit"]);
    const session = await sessionFor(root);
    const shop = await made(await directory(), "shop10", "atom.folder");
    const order = await made(shop, "o-1", "order");
    // A token, no guard, and what is not there.
    expect((await ask("POST", `/api/v1/apps/${reader}/open`, { as: root, body: { atom: order } })).status).toBe(401);
    expect((await open(reader, { atom: order }, session, false)).body).toEqual({ error: "request.forged" });
    expect((await open(reader, { atom: (await kernel.byUrn("sessions"))!.id }, session)).status).toBe(404);
    expect((await open((await kernel.byUrn("registry"))!.id, { atom: order }, session)).status).toBe(404);
    expect((await open(reader, { atom: order, more: 1 }, session)).status).toBe(400);
    // A reader on a leaf: no consent, a token that reads that atom alone.
    const read = await open(reader, { atom: order }, session);
    expect(read.status).toBe(200);
    // Read before it is matched: Bun's toMatchObject writes its matchers into what it was given.
    const { frame, token, ends } = read.body;
    expect([/^\/api\/v1\/apps\/[^/]+\/frames\/[A-Za-z0-9_-]{22}\/$/.test(frame), /^atom_/.test(token), typeof ends]).toEqual([true, true, "string"]);
    expect((await ask("GET", `${A}/${order}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect((await ask("GET", `${A}/${shop}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    // An editor needs consent; a folder, which holds atoms, needs it for a reader too.
    expect((await open(editor, { atom: order }, session)).body).toEqual({ error: "app.unconsented" });
    expect((await open(reader, { atom: shop }, session)).body).toEqual({ error: "app.unconsented" });
    // Consent for a place that is neither the atom nor its parent.
    expect((await open(editor, { atom: order, consent: await directory(), grants: ["atom.get", "atom.list", "atom.edit"] }, session)).body).toEqual({ error: "app.unconsented" });
    // Consent without grants is 400 input.invalid.
    expect((await open(editor, { atom: order, consent: shop }, session)).status).toBe(400);
    // For the parent: pending until POST /api/v1/apps/keep, then covers the order and every order below it after.
    const given = await open(editor, { atom: order, consent: shop, grants: ["atom.get", "atom.list", "atom.edit"] }, session);
    expect(given.status).toBe(200);
    expect((await ask("POST", "/api/v1/apps/keep", { as: root, session, body: { frame: given.body.frame } })).status).toBe(200);
    const other = await made(shop, "o-2", "order");
    expect((await open(editor, { atom: other }, session)).status).toBe(200);
    // The edit the token names, on that atom.
    expect((await ask("PATCH", `${A}/${order}`, { headers: { authorization: `Bearer ${given.body.token}` }, body: { doc: { name: "o-1", type: "order", note: "x" } } })).status).toBe(200);
    // SH15: the consent lies in the user's folder of signing in, where no token reaches.
    expect((await ask("GET", "/api/v1/me/apps", { as: root, session })).body.consents).toEqual([expect.objectContaining({ app: editor, place: shop, grants: ["atom.get", "atom.list", "atom.edit"] })]);
  });

  test("SH8 SH9 SH11 the frame's address answers Atom's frame page and the app's files, sandboxed, to who holds the key", async () => {
    const id = await app("@sh8/frame", ["atom.get"]);
    const session = await sessionFor(root);
    const order = await made(await directory(), "o-8", "order");
    const { frame } = (await open(id, { atom: order }, session)).body;
    const page = await fetch(`http://127.0.0.1:${atom.port}${frame}`, { headers: { host: `localhost:${atom.port}` } });
    const text = await page.text();
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toStartWith("text/html");
    // UX19: the frame's page asks no scheme of its own: the light, unless the app's stylesheet asks the dark.
    expect(text).not.toMatch(/color-scheme/);
    const here = `${atom.origin}${frame}`;
    expect(page.headers.get("content-security-policy")).toBe(
      `sandbox allow-scripts allow-downloads; default-src 'none'; script-src ${here} ${atom.origin}/api/v1/apps/frame.js; style-src ${here} 'unsafe-inline'; img-src ${here} blob: data:; connect-src ${atom.origin}; form-action 'none'; base-uri 'none'; frame-ancestors ${atom.origin}`,
    );
    // A refusal says a policy of its own, fixed: nothing of the path goes into it.
    const odd = await fetch(`http://127.0.0.1:${atom.port}/api/v1/apps/x/frames/a,sandbox/`, { headers: { host: `localhost:${atom.port}` } });
    expect([odd.status, odd.headers.get("content-security-policy")]).toEqual([404, "sandbox; default-src 'none'; frame-ancestors 'none'"]);
    expect([page.headers.get("access-control-allow-origin"), page.headers.get("referrer-policy")]).toEqual(["*", "no-referrer"]);
    expect(text).toContain('src="/api/v1/apps/frame.js"');
    expect(text).toContain(`data-entry="${ENTRY}"`);
    // The script after the element it draws in, so that it finds it where it runs.
    expect(text.indexOf('id="atom-app"')).toBeLessThan(text.indexOf("/api/v1/apps/frame.js"));
    // The module, from a page of no origin, without a token.
    const module = await fetch(`http://127.0.0.1:${atom.port}${frame}${ENTRY}`, { headers: { host: `localhost:${atom.port}`, origin: "null" } });
    expect([module.status, module.headers.get("access-control-allow-origin"), await module.text()]).toEqual([200, "*", MODULE]);
    expect((await fetch(`http://127.0.0.1:${atom.port}${frame}no/such.js`, { headers: { host: `localhost:${atom.port}` } })).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${atom.port}/api/v1/apps/${id}/frames/AAAAAAAAAAAAAAAAAAAAAA/`, { headers: { host: `localhost:${atom.port}` } })).status).toBe(404);
    // Asked by a page of no origin, as a sandboxed frame asks it.
    const script = await fetch(`http://127.0.0.1:${atom.port}/api/v1/apps/frame.js`, { headers: { host: `localhost:${atom.port}`, origin: "null" } });
    expect([script.status, script.headers.get("content-type")]).toEqual([200, "text/javascript; charset=utf-8"]);
    expect(await script.text()).toContain("new MessageChannel()");

    // SH6 / SH8 / GW12 (#297): files.busy says its wait and Retry-After on both app marking and frame file serving.
    const origUnpack = atom.unpacked.of;
    try {
      atom.unpacked.of = () => Promise.reject(new AtomError("files.busy", "14"));
      const busyMark = await letOpen("@sh8/frame", "1.0.0", { app: true, opens: ["order"], grants: ["atom.get"], defaults: [] });
      expect([busyMark.status, busyMark.body, busyMark.headers.get("retry-after")]).toEqual([429, { error: "files.busy", wait: 14 }, "14"]);

      const busyFrame = await fetch(`http://127.0.0.1:${atom.port}${frame}${ENTRY}`, { headers: { host: `localhost:${atom.port}`, origin: "null" } });
      expect([busyFrame.status, await busyFrame.json(), busyFrame.headers.get("retry-after")]).toEqual([429, { error: "files.busy", wait: 14 }, "14"]);
    } finally {
      atom.unpacked.of = origUnpack;
    }
  });

  test("SH14 a page of no origin is answered for an app's token alone, and never with the cookie", async () => {
    const id = await app("@sh14/app", ["atom.get"]);
    const session = await sessionFor(root);
    const order = await made(await directory(), "o-14", "order");
    const { token } = (await open(id, { atom: order }, session)).body;
    const fromNowhere = (headers: Record<string, string>, method = "GET") => fetch(`http://127.0.0.1:${atom.port}${A}/${order}`, { method, headers: { host: `localhost:${atom.port}`, origin: "null", ...headers } });
    const read = await fromNowhere({ authorization: `Bearer ${token}` });
    expect([read.status, read.headers.get("access-control-allow-origin"), read.headers.get("access-control-allow-credentials")]).toEqual([200, "null", null]);
    // The guest, and a program's token, from no origin: refused before anything else, whatever the method.
    const guest = await fromNowhere({});
    expect([guest.status, guest.headers.get("access-control-allow-origin")]).toEqual([403, null]);
    expect(await guest.json()).toEqual({ error: "request.forged" });
    expect((await fromNowhere({ "content-type": "application/json" }, "POST")).status).toBe(403);
    const program = (await kernel.transaction(tx => makeToken(tx, root, { label: "p", permissions: ["atom.get"], atoms: null, days: 1 }))).token;
    expect((await ask("GET", `${A}/${order}`, { headers: { authorization: `Bearer ${program}` } })).status).toBe(200);
    expect((await fromNowhere({ authorization: `Bearer ${program}` })).status).toBe(403);
    // A browser's question before such a request is answered.
    const asked = await fromNowhere({ "access-control-request-method": "GET", "access-control-request-headers": "authorization" }, "OPTIONS");
    expect([asked.status, asked.headers.get("access-control-allow-origin"), asked.headers.get("access-control-allow-headers")]).toEqual([204, "null", "authorization, content-type, if-match"]);
  });

  test("SH10 SH15 SH16 the same app on the same atom ends the token before; the user's choice comes first; taking the app back ends its tokens, its frames and every consent", async () => {
    const id = await app("@sh16/app", ["atom.get", "atom.edit"]);
    const session = await sessionFor(root);
    const order = await made(await directory(), "o-16", "order");
    const firstRes = await open(id, { atom: order, consent: order, grants: ["atom.get", "atom.edit"] }, session);
    expect((await ask("POST", "/api/v1/apps/keep", { as: root, session, body: { frame: firstRes.body.frame } })).status).toBe(200);
    const first = firstRes.body;
    const second = (await open(id, { atom: order }, session)).body;
    const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
    expect((await ask("GET", `${A}/${order}`, bearer(first.token))).status).toBe(401);
    expect((await ask("GET", `${A}/${order}`, bearer(second.token))).status).toBe(200);
    // The user's own choice for `order`, first in the list; a type it does not open is refused.
    expect((await ask("PUT", `/api/v1/me/apps/${id}`, { as: root, session, body: { default_for: ["page"] } })).body).toEqual({ error: "app.refused", field: "default_for" });
    expect((await ask("PUT", `/api/v1/me/apps/${id}`, { as: root, session, body: { default_for: ["order"] } })).status).toBe(200);
    expect((await ask("PUT", `/api/v1/me/apps/${id}`, { as: root, session, guard: false, body: { default_for: ["order"] } })).status).toBe(403);
    expect((await ask("PUT", `/api/v1/me/apps/${id}`, { as: root, body: { default_for: ["order"] } })).status).toBe(401);
    expect((await ask("GET", `/api/v1/apps?for=${order}`, { as: root })).body.apps[0].id).toBe(id);
    // Taken back: its token ends, its frame is gone, and every consent and choice of it.
    expect((await letOpen("@sh16/app", "1.0.0", { app: false })).status).toBe(200);
    expect((await ask("GET", `${A}/${order}`, bearer(second.token))).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${atom.port}${second.frame}`, { headers: { host: `localhost:${atom.port}` } })).status).toBe(404);
    const mine = (await ask("GET", "/api/v1/me/apps", { as: root, session })).body;
    expect([mine.chosen.filter((one: any) => one.app === id), mine.consents.filter((one: any) => one.app === id)]).toEqual([[], []]);
    expect((await ask("DELETE", `/api/v1/me/apps/${id}`, { as: root, session })).status).toBe(404);
  });
});

describe("apps: what bounds an opening, and what ends it (SH10, SH13, SH15, SH16)", () => {
  async function app(name: string, grants: string[]): Promise<Id> {
    expect((await publish(name, "1.0.0", said())).status).toBe(201);
    expect((await letOpen(name, "1.0.0", { app: true, opens: ["order", "atom.folder"], grants })).status).toBe(200);
    return (await ask("GET", "/api/v1/apps", { as: root })).body.apps.find((one: any) => `${one.scope}/${one.name}` === name).id;
  }
  const directory = async () => (await kernel.child((await kernel.byUrn("userdirs"))!.id, root))!.id;
  const leaf = async (parent: Id, name: string): Promise<Id> => (await kernel.create({ parent_id: parent, doc: { name, type: "order" } })).id;
  const open = (id: Id, body: unknown, session: string) => ask("POST", `/api/v1/apps/${id}/open`, { as: root, session, body });
  const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

  test("SH10 an opening ends in twelve hours at most; a user holds a hundred tokens of apps, the oldest ending to make room", async () => {
    const id = await app("@sh10b/app", ["atom.get"]);
    const session = await sessionFor(root);
    const place = (await kernel.create({ parent_id: await directory(), doc: { name: "many", type: "atom.folder" } })).id;
    const first = (await open(id, { atom: await leaf(place, "o-0") }, session)).body;
    expect(Math.abs(Date.parse(first.ends) - (Date.now() + OPEN_MS))).toBeLessThan(60_000);
    // A millisecond apart: which was made longest ago is told by the time it was made.
    for (let i = 1; i <= APP_TOKENS_AT_MOST; i++) {
      await Bun.sleep(2);
      expect((await open(id, { atom: await leaf(place, `o-${i}`) }, session)).status).toBe(200);
    }
    // The hundred and first ended the first.
    expect((await ask("GET", `${A}/${(await kernel.child(place, "o-0"))!.id}`, bearer(first.token))).status).toBe(401);
    const tokens = (await kernel.children((await kernel.child((await kernel.byUrn("tokens"))!.id, root))!.id, { limit: 1000 })).atoms.filter(atom => atom.type === "atom.user.token" && typeof atom.doc.app === "string" && atom.doc.app === id);
    expect(tokens).toHaveLength(APP_TOKENS_AT_MOST);
  });

  test("SH13 a consent keeps the permissions it was given for: the mark said again with more asks again", async () => {
    // The version asks for removing too; the administrator grants less at first.
    expect((await publish("@sh13b/app", "1.0.0", said(["order", "atom.folder"], ["atom.get", "atom.edit", "atom.delete"]))).status).toBe(201);
    expect((await letOpen("@sh13b/app", "1.0.0", { app: true, opens: ["order"], grants: ["atom.get", "atom.edit"] })).status).toBe(200);
    const id = (await ask("GET", "/api/v1/apps", { as: root })).body.apps.find((one: any) => one.scope === "@sh13b").id;
    const session = await sessionFor(root);
    const order = await leaf(await directory(), "o-13b");
    const open13 = await open(id, { atom: order, consent: order, grants: ["atom.get", "atom.edit"] }, session);
    expect(open13.status).toBe(200);
    expect((await ask("POST", "/api/v1/apps/keep", { as: root, session, body: { frame: open13.body.frame } })).status).toBe(200);
    expect((await open(id, { atom: order }, session)).status).toBe(200);
    // The same mark said again with more: the consent does not cover it.
    expect((await letOpen("@sh13b/app", "1.0.0", { app: true, opens: ["order"], grants: ["atom.get", "atom.edit", "atom.delete"] })).status).toBe(200);
    expect((await open(id, { atom: order }, session)).body).toEqual({ error: "app.unconsented" });
    const open13b = await open(id, { atom: order, consent: order, grants: ["atom.get", "atom.edit", "atom.delete"] }, session);
    expect(open13b.status).toBe(200);
    expect((await ask("POST", "/api/v1/apps/keep", { as: root, session, body: { frame: open13b.body.frame } })).status).toBe(200);
  });

  test("SH15 SH16 the user takes back an app's choices and consents; a consent whose place is gone covers nothing; a version taken back forgets them all", async () => {
    const id = await app("@sh15b/app", ["atom.get", "atom.edit"]);
    const session = await sessionFor(root);
    const place = (await kernel.create({ parent_id: await directory(), doc: { name: "p-15", type: "atom.folder" } })).id;
    const order = await leaf(place, "o-15");
    const open15a = await open(id, { atom: order, consent: place, grants: ["atom.get", "atom.edit"] }, session);
    expect(open15a.status).toBe(200);
    expect((await ask("POST", "/api/v1/apps/keep", { as: root, session, body: { frame: open15a.body.frame } })).status).toBe(200);
    expect((await ask("PUT", `/api/v1/me/apps/${id}`, { as: root, session, body: { default_for: ["order"] } })).status).toBe(200);
    expect((await ask("PUT", `/api/v1/me/apps/${(await kernel.byUrn("registry"))!.id}`, { as: root, session, body: { default_for: ["order"] } })).status).toBe(404);
    // Taken back by the user, while the app is one.
    expect((await ask("DELETE", `/api/v1/me/apps/${id}`, { as: root, session })).status).toBe(200);
    let mine = (await ask("GET", "/api/v1/me/apps", { as: root, session })).body;
    expect([mine.chosen.filter((one: any) => one.app === id), mine.consents.filter((one: any) => one.app === id)]).toEqual([[], []]);
    // A consent whose place is gone is listed with no place.
    const open15b = await open(id, { atom: order, consent: place, grants: ["atom.get", "atom.edit"] }, session);
    expect(open15b.status).toBe(200);
    expect((await ask("POST", "/api/v1/apps/keep", { as: root, session, body: { frame: open15b.body.frame } })).status).toBe(200);
    await kernel.remove(place);
    mine = (await ask("GET", "/api/v1/me/apps", { as: root, session })).body;
    expect(mine.consents.filter((one: any) => one.app === id)).toEqual([expect.objectContaining({ place: null })]);
    // A version taken back: every choice of it and consent to it goes.
    const again = await leaf(await directory(), "o-15b");
    const open15c = await open(id, { atom: again, consent: again, grants: ["atom.get", "atom.edit"] }, session);
    expect(open15c.status).toBe(200);
    expect((await ask("POST", "/api/v1/apps/keep", { as: root, session, body: { frame: open15c.body.frame } })).status).toBe(200);
    expect((await ask("PUT", `${R}/@sh15b/app/1.0.0/yanked`, { as: root, body: { yanked: true } })).status).toBeLessThan(300);
    mine = (await ask("GET", "/api/v1/me/apps", { as: root, session })).body;
    expect(mine.consents.filter((one: any) => one.app === id)).toEqual([]);
    // The user's list of ways shows none of it.
    expect(((await ask("GET", "/api/v1/me/ways", { as: root, session })).body.ways ?? []).filter((way: any) => way.kind === "atom.folder")).toEqual([]);
  });

  test("W18 frame/ is a urn of Atom's", async () => {
    expect((await ask("POST", A, { as: root, body: { parent_id: await directory(), urn: "frame/abc", doc: { name: "f", type: "atom.folder" } } })).status).toBe(400);
  });
});

