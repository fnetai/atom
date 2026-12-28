// SC4, SC5 (and Sites' SC1 to SC3 in the-shell-screens.md): Sites lists the hosts under
// `gateway` that the one who signed in may get, a page at a time; an open host shows its
// addresses as a tree by their names, what each says it serves, what `GET /api/v1/gateway/served`
// answers now, and a link to open the site in another tab (never framed). In CI the browser must
// be there; elsewhere, without one, the test says so and is skipped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Asker } from "./asker";
import { askerOf } from "./signin/who";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, openChrome, requireChromeInCi, resize, showPasswordSignIn, signOut, type Page } from "./testing/chrome";
import { LINK_GONE, SAID } from "../shell/words";

const chrome = chromeOf();
requireChromeInCi(chrome, "SC4: CI has no Chrome to check Sites with");
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own password" };
const FLOW_FILE = "package/dist/host.mjs";
const FLOW_CODE = "export async function main() { return { ok: true }; }\n";

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
const ids: Record<string, Id> = {};

const tested = async (req: Request): Promise<Asker> => {
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  const cookie = req.headers.get("cookie") ?? "";
  if (cookie.includes("as=guest")) return { user: (await atom!.kernel.byUrn("user/guest"))!.id, how: "guest" };
  if (cookie.includes("as=nobody")) return { user: ids.nobody!, how: "session", session: "n-session" };
  if (cookie.includes("as=partial")) return { user: ids.partial!, how: "session", session: "p-session" };
  if (cookie.includes("avioos-session")) return askerOf(atom!.gate, req);
  return { user: (await atom!.kernel.byUrn("user/root"))!.id, how: "session", session: "a-session" };
};

async function ask(method: string, path: string, body?: unknown, as?: Id): Promise<{ status: number; body: any }> {
  const who = as ?? (await atom!.kernel.byUrn("user/root"))!.id;
  const raw = body instanceof Uint8Array;
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, "x-test-as": who };
  if (body !== undefined && !raw) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom!.port}${path}`, { method, headers, body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

const at = () => page!.evaluate<string>("location.pathname");
const within = (path: string) => page!.evaluate(`history.pushState(null, "", ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent("popstate"))`);
const as = (who: "guest" | "nobody" | "partial" | "root") =>
  page!.evaluate(who === "root" ? `document.cookie = "as=; max-age=0; path=/"` : `document.cookie = "as=${who}; path=/"`);

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    askedBy: tested as unknown as (req: Request) => Asker,
    askedOnHost: tested as unknown as (req: Request) => Asker,
  });
  origin = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;
  const rootId = (await kernel.byUrn("user/root"))!.id;
  const gatewayId = (await kernel.byUrn("gateway"))!.id;

  // An administrator who can sign in by password (SC3) and let a flow run (F2).
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  expect((await fetch(`${origin}/api/v1/setup`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ code, ...ADMIN }) })).status).toBe(201);
  // Two non-admin users: `nobody` has no access to gateway; `partial` may list/get gateway, get `alpha.localhost`, and only list `beta.localhost`.
  ids.nobody = (await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "nobody@atom.test", type: "atom.user" } })).id;
  ids.partial = (await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "partial@atom.test", type: "atom.user" } })).id;
  // A non-host atom to test `/sites/<non-host-id>` refusal.
  ids.folder = (await kernel.create({ parent_id: (await kernel.child((await kernel.byUrn("userdirs"))!.id, rootId))!.id, doc: { name: "not-a-host", type: "atom.folder" } })).id;

  // Publish packages: `@sites/web` 1.2.0 (files), `@sites/gone` 1.0.0 (withdrawn), and `@sites/api` 1.0.0 (runnable flow).
  const webArchive = archive([{ path: "package/dist/app/esm/index.html", content: "<!doctype html><title>Web</title>" }]);
  expect((await ask("PUT", `/api/v1/registry/@sites/web/files/${webArchive.digest}`, webArchive.bytes)).status).toBeLessThan(202);
  expect((await ask("PUT", "/api/v1/registry/@sites/web/1.2.0", { kind: "fnet.flow", files: { build: webArchive.digest } })).status).toBe(201);

  expect((await ask("PUT", `/api/v1/registry/@sites/gone/files/${webArchive.digest}`, webArchive.bytes)).status).toBeLessThan(202);
  expect((await ask("PUT", "/api/v1/registry/@sites/gone/1.0.0", { kind: "fnet.flow", files: { build: webArchive.digest } })).status).toBe(201);
  expect((await ask("PUT", "/api/v1/registry/@sites/gone/1.0.0/withdrawn", { withdrawn: true })).status).toBe(200);

  const flowArchive = archive([{ path: FLOW_FILE, content: FLOW_CODE }]);
  expect((await ask("PUT", `/api/v1/registry/@sites/api/files/${flowArchive.digest}`, flowArchive.bytes)).status).toBeLessThan(202);
  expect((await ask("PUT", "/api/v1/registry/@sites/api/1.0.0", { kind: "fnet.flow", files: { build: flowArchive.digest } })).status).toBe(201);
  // Let `@sites/api` 1.0.0 run (F2: real admin session + password proof).
  const signedIn = await fetch(`${origin}/api/v1/sign-in/password`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(ADMIN) });
  expect(signedIn.status).toBe(200);
  const { guard } = (await signedIn.json()) as { guard: string };
  const adminCookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
  const letRun = await fetch(`${origin}/api/v1/registry/@sites/api/1.0.0/runs`, {
    method: "PUT",
    headers: { "content-type": "application/json", origin, cookie: adminCookie, "x-atom-guard": guard },
    body: JSON.stringify({ runs: true, file: FLOW_FILE, flows: ["main", "ask"], current: ADMIN.password }),
  });
  expect(letRun.status).toBe(200);

  // Create `beta.localhost` BEFORE `alpha.localhost` to prove hosts are listed by name, not creation order (SC4).
  // Host `alpha.localhost`: root serves `@sites/web` ^1.0.0, plus out-of-order children:
  // `zebra` (redirect), `api` (container without serves) -> `v1` (private flow), `broken` (unmatched version ^9.0.0),
  // `withdrawn` (withdrawn version), and `ışık` (Unicode path segment).
  await kernel.transaction(async tx => {
    // Host `beta.localhost`: empty host (no serves, no children).
    ids.beta = (await tx.create({ parent_id: gatewayId, doc: { name: "beta.localhost", type: "gateway.host" } })).id;

    ids.alpha = (
      await tx.create({
        parent_id: gatewayId,
        doc: { name: "alpha.localhost", type: "gateway.host", serves: { files: { of: "@sites/web", version: "^1.0.0", folder: "package/dist/app/esm" } } },
      })
    ).id;
    await tx.create({ parent_id: ids.alpha, doc: { name: "zebra", type: "gateway.address", serves: { redirect: { to: "/docs/", status: 301 } } } });
    const apiDir = await tx.create({ parent_id: ids.alpha, doc: { name: "api", type: "gateway.address" } });
    const v1 = await tx.create({ parent_id: apiDir.id, doc: { name: "v1", type: "gateway.address", serves: { flow: { of: "@sites/api", version: "1.0.0", flow: "main" } } } });
    await tx.create({ parent_id: apiDir.id, doc: { name: "review", type: "gateway.address", serves: { flow: { of: "@sites/api", version: "^1.0.0", flow: "ask" } } } });
    // Make `v1` private (only administrators hold owner; no visitor role).
    const v1List = await tx.create({ parent_id: (await tx.byUrn("rbac"))!.id, doc: { name: v1.id, type: "atom.rbac" } });
    await tx.create({ parent_id: v1List.id, doc: { name: (await tx.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await tx.byUrn("role/owner"))!.id } });
    await tx.create({ parent_id: ids.alpha, doc: { name: "broken", type: "gateway.address", serves: { files: { of: "@sites/web", version: "^9.0.0" } } } });
    await tx.create({ parent_id: ids.alpha, doc: { name: "withdrawn", type: "gateway.address", serves: { files: { of: "@sites/gone", version: "1.0.0" } } } });
    await tx.create({ parent_id: ids.alpha, doc: { name: "ışık", type: "gateway.address", serves: { files: { of: "@sites/web", version: "1.2.0" } } } });
  }, rootId);

  // Permissions for `partial`:
  // - `reader` role holds `atom.get` + `atom.list`; `lister` holds `atom.list` alone (no `atom.get`).
  const permGet = (await kernel.byUrn("permission/atom.get"))!.id;
  const permList = (await kernel.byUrn("permission/atom.list"))!.id;
  const readerRole = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "site-reader", type: "atom.role" } });
  await kernel.create({ parent_id: readerRole.id, doc: { name: permGet, type: "atom.role.permission" } });
  await kernel.create({ parent_id: readerRole.id, doc: { name: permList, type: "atom.role.permission" } });
  const lister = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "lister", type: "atom.role" } });
  await kernel.create({ parent_id: lister.id, doc: { name: permList, type: "atom.role.permission" } });
  // - Grant `partial` `site-reader` on `gateway` (preserving existing grants on gateway's rbac list).
  const gwList = (await kernel.child((await kernel.byUrn("rbac"))!.id, gatewayId))!;
  await kernel.create({ parent_id: gwList.id, doc: { name: ids.partial, type: "atom.rbac.user", role_id: readerRole.id } });
  // - Override `beta.localhost` so `partial` holds `lister` (`atom.list` only, NOT `atom.get`), while administrators keep `role/owner`.
  const betaList = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: ids.beta!, type: "atom.rbac" } });
  await kernel.create({ parent_id: betaList.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
  await kernel.create({ parent_id: betaList.id, doc: { name: ids.partial, type: "atom.rbac.user", role_id: lister.id } });

  page = await openChrome(chrome);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.go(origin);
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

/** Two drawings and what they put off until after them. */
const DRAWN_TWICE = `new Promise(done => requestAnimationFrame(() => setTimeout(() => requestAnimationFrame(() => setTimeout(done, 0)), 0)))`;

describe.skipIf(chrome === null)("Sites (SC4, SC5, and Sites' SC1 to SC3)", () => {
  test("SC4 an administrator sees all hosts by name; a user with no access sees the empty message with Sites still in the navigation; a user who may get only one host sees only that one", async () => {
    await as("root");
    await page!.go(`${origin}/sites`);
    expect(await page!.until(`document.querySelector(".sites-columns") && [...document.querySelectorAll(".sites-list-pane .ld-entry-title")].length >= 2`)).toBe(true);
    const adminHosts = await page!.evaluate<string[]>(`[...document.querySelectorAll(".sites-list-pane .ld-entry-title")].map(el => el.textContent.trim())`);
    expect(adminHosts).toEqual(["alpha.localhost", "beta.localhost"]);
    // No raw type names shown on host rows (UX6).
    expect(await page!.evaluate<string>(`document.querySelector(".sites-list-pane").textContent`)).not.toContain("gateway.host");

    // User with no access to gateway (GET /api/v1/urn/gateway returns 404): sees whole-pane empty message, no error banner, Sites still on the side.
    await as("nobody");
    await page!.go(`${origin}/sites`);
    expect(await page!.until(`document.querySelector(".ld-whole-pane .empty-view .empty-title")?.textContent === "No sites" && document.querySelector(".ld-whole-pane .empty-view")?.textContent?.includes("avioos serves no site to you")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".banner")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".side-place")].some(b => b.textContent.trim() === "Sites")`)).toBe(true);

    // User who may get `alpha.localhost` and only list `beta.localhost` (W7, no doc): sees only `alpha.localhost`.
    await as("partial");
    await page!.go(`${origin}/sites`);
    expect(await page!.until(`[...document.querySelectorAll(".sites-list-pane .ld-entry-title")].length === 1`)).toBe(true);
    const partialHosts = await page!.evaluate<string[]>(`[...document.querySelectorAll(".sites-list-pane .ld-entry-title")].map(el => el.textContent.trim())`);
    expect(partialHosts).toEqual(["alpha.localhost"]);
  }, 30_000);

  test("SC5 an open host shows its addresses as a tree by name, configured serves, live served status (or why none), and new-tab links with Atom's scheme and port (never framed)", async () => {
    await as("root");
    await page!.go(`${origin}/sites/${ids.alpha}`);
    expect(await page!.until(`document.querySelector(".address-tree") && !document.querySelector(".waiting")`)).toBe(true);
    expect(await page!.evaluate<string>("document.title")).toBe("alpha.localhost – avioos");

    // Tree order: root `/`, then direct children in H14 order (`api`, `broken`, `ışık`, `withdrawn`, `zebra`), with `v1` nested under `api`.
    const directChildren = await page!.evaluate<string[]>(
      `[...document.querySelectorAll(".address-tree > .address-item > .address-children > .address-item > .address-row .address-name")].map(el => el.textContent.trim())`,
    );
    expect(directChildren).toEqual(["api", "broken", "ışık", "withdrawn", "zebra"]);
    const nestedUnderApi = await page!.evaluate<string[]>(
      `[...document.querySelectorAll(".address-tree > .address-item > .address-children > .address-item:first-child > .address-children > .address-item > .address-row .address-name")].map(el => el.textContent.trim())`,
    );
    expect(nestedUnderApi).toEqual(["review", "v1"]);

    const rows = await page!.evaluate<Array<{ name: string; configured: string; live: string; problem: boolean; href: string | null; target: string | null; rel: string | null }>>(`
      [...document.querySelectorAll(".address-row")].map(row => {
        const a = row.querySelector("a.site-open");
        const live = row.querySelector(".address-live");
        return {
          name: row.querySelector(".address-name")?.textContent?.trim() ?? "",
          configured: row.querySelector(".address-configured")?.textContent?.trim() ?? "",
          live: live?.textContent?.trim() ?? "",
          problem: !!live?.classList.contains("problem"),
          href: a?.getAttribute("href") ?? null,
          target: a?.getAttribute("target") ?? null,
          rel: a?.getAttribute("rel") ?? null,
        };
      })
    `);
    const byLabel = Object.fromEntries(rows.map(r => [r.name, r]));
    const port = atom!.port;

    // Root `/`: healthy files keep asked range when it differs from served version (`^1.0.0` vs `1.2.0`).
    expect(byLabel["/"]!.configured).toBe("From @sites/web, version 1.0.0 or newer · folder package/dist/app/esm");
    expect(byLabel["/"]!.configured).not.toContain("Files");
    expect(byLabel["/"]!.configured).not.toContain("^1.0.0");
    expect(byLabel["/"]!.live).toContain("Serving version 1.2.0");
    expect(byLabel["/"]!.live).toContain("Public");
    expect(byLabel["/"]!.problem).toBe(false);
    expect(byLabel["/"]!.href).toBe(`http://alpha.localhost:${port}/`);
    expect(byLabel["/"]!.target).toBe("_blank");
    expect(byLabel["/"]!.rel).toContain("noopener");

    // `api` container: no serves, no open link.
    expect(byLabel["api"]!.href).toBeNull();

    // `v1` nested default flow: healthy flow mentions package source once; live line carries running status and version.
    expect(byLabel["v1"]!.configured).toBe("From @sites/api");
    expect(byLabel["v1"]!.configured).not.toContain("Runs");
    expect(byLabel["v1"]!.configured).not.toContain("version 1.0.0");
    expect(byLabel["v1"]!.configured).not.toContain("main");
    expect(byLabel["v1"]!.live).toContain("Running version 1.0.0");
    expect(byLabel["v1"]!.live).not.toContain("(main)");
    expect(byLabel["v1"]!.live).toContain("Private");
    expect(byLabel["v1"]!.problem).toBe(false);
    expect(byLabel["v1"]!.href).toBe(`http://alpha.localhost:${port}/api/v1`);

    // `review` nested named flow (`ask`, `^1.0.0`): keeps asked range because `^1.0.0` != literal served `1.0.0`.
    expect(byLabel["review"]!.configured).toBe("From @sites/api, version 1.0.0 or newer");
    expect(byLabel["review"]!.configured).not.toContain("Ask flow");
    expect(byLabel["review"]!.configured).not.toContain("^1.0.0");
    expect(byLabel["review"]!.configured).not.toContain("ask");
    expect(byLabel["review"]!.live).toContain("Running Ask flow, version 1.0.0");
    expect(byLabel["review"]!.live).not.toContain("(ask)");
    expect(byLabel["review"]!.problem).toBe(false);
    expect(byLabel["review"]!.href).toBe(`http://alpha.localhost:${port}/api/review`);

    // `broken`: files with unmatched range -> why none (`nothing: "version"`) and keeps full configured detail.
    expect(byLabel["broken"]!.problem).toBe(true);
    expect(byLabel["broken"]!.live).toContain("no matching version");
    expect(byLabel["broken"]!.configured).toContain("Files from @sites/web");
    expect(byLabel["broken"]!.configured).not.toContain("^9.0.0");

    // `withdrawn`: withdrawn version -> why none (`nothing: "archive"`).
    expect(byLabel["withdrawn"]!.problem).toBe(true);
    expect(byLabel["withdrawn"]!.live).toContain("withdrawn");

    // `zebra`: redirect 301 -> /docs/ in people's words (no raw HTTP status code).
    expect(byLabel["zebra"]!.configured).toContain("Redirects to /docs/");
    expect(byLabel["zebra"]!.live).toContain("Permanent redirect");
    expect(byLabel["zebra"]!.live).not.toContain("301");
    expect(byLabel["zebra"]!.live).toContain("Public");
    expect(byLabel["zebra"]!.problem).toBe(false);
    expect(byLabel["zebra"]!.href).toBe(`http://alpha.localhost:${port}/zebra`);

    // `ışık`: Unicode path segment percent-encoded cleanly in both served query and href.
    expect(byLabel["ışık"]!.live).toContain("Serving version 1.2.0");
    expect(byLabel["ışık"]!.href).toBe(`http://alpha.localhost:${port}/${encodeURIComponent("ışık")}`);

    // Nested address lists are flat hairline-divided rows (no card-in-card borders or fill) with contained links.
    const cardGeometry = await page!.evaluate<{ insetLeft: boolean; flatNested: boolean; hasTopHairline: boolean; rootHasBorder: boolean; linksContained: boolean }>(`(() => {
      const rootCard = document.querySelector(".address-tree");
      const nested = [...document.querySelectorAll(".address-children")];
      const insetLeft = nested.length >= 2 && nested.every(el => {
        const parent = el.parentElement.closest(".address-children, .address-tree").getBoundingClientRect();
        return el.getBoundingClientRect().left > parent.left + 4 || parseFloat(getComputedStyle(el).paddingInlineStart) > 4;
      });
      const flatNested = nested.length >= 2 && nested.every(el => {
        const s = getComputedStyle(el);
        return (
          s.backgroundColor === "rgba(0, 0, 0, 0)" &&
          s.borderRadius === "0px" &&
          parseFloat(s.borderRightWidth) === 0 &&
          parseFloat(s.borderBottomWidth) === 0 &&
          parseFloat(s.borderLeftWidth) === 0
        );
      });
      const hasTopHairline = nested.length >= 2 && nested.every(el => parseFloat(getComputedStyle(el).borderTopWidth) > 0);
      const rs = getComputedStyle(rootCard);
      const rootHasBorder = parseFloat(rs.borderTopWidth) > 0 && parseFloat(rs.borderRightWidth) > 0 && parseFloat(rs.borderBottomWidth) > 0 && parseFloat(rs.borderLeftWidth) > 0;
      const links = [...document.querySelectorAll(".address-tree a.site-open")];
      const linksContained = links.length > 0 && links.every(a => {
        const b = a.getBoundingClientRect();
        const box = a.closest(".address-children, .address-tree").getBoundingClientRect();
        return b.right <= box.right + 0.5 && b.left >= box.left - 0.5;
      });
      return { insetLeft, flatNested, hasTopHairline, rootHasBorder, linksContained };
    })()`);
    expect(cardGeometry).toEqual({ insetLeft: true, flatNested: true, hasTopHairline: true, rootHasBorder: true, linksContained: true });

    // The shell never frames a site.
    expect(await page!.evaluate<number>(`document.querySelectorAll("iframe").length`)).toBe(0);

    // Wildcard and omitted version spellings say "always the newest version"; exact pinned version matching live omits it.
    const tmpAddrIds: Id[] = [];
    const rootId = (await atom!.kernel.byUrn("user/root"))!.id;
    try {
      await atom!.kernel.transaction(async tx => {
        for (const [name, serves] of [
          ["files-star", { files: { of: "@sites/web", version: "*" } }],
          ["files-x", { files: { of: "@sites/web", version: "x" } }],
          ["files-omitted", { files: { of: "@sites/web" } }],
          ["files-pinned", { files: { of: "@sites/web", version: "1.2.0" } }],
          ["flow-star", { flow: { of: "@sites/api", version: "*", flow: "main" } }],
          ["flow-x", { flow: { of: "@sites/api", version: "x", flow: "main" } }],
          ["flow-omitted", { flow: { of: "@sites/api", flow: "main" } }],
          ["flow-pinned", { flow: { of: "@sites/api", version: "1.0.0", flow: "main" } }],
        ] as const) {
          tmpAddrIds.push((await tx.create({ parent_id: ids.beta!, doc: { name, type: "gateway.address", serves } })).id);
        }
      }, rootId);
      // Empty string version is not valid in gateway readOf, so check healthy files/flow configured lines directly via UI on beta.localhost.
      await page!.go(`${origin}/sites/${encodeURIComponent(ids.beta!)}`);
      expect(await page!.until(`document.querySelector(".address-tree") !== null && document.querySelectorAll(".address-row").length >= 9`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".address-live")].every(el => !el.textContent.includes("Checking"))`)).toBe(true);
      const betaRows = await page!.evaluate<Array<{ name: string; configured: string; live: string }>>(`(() =>
        [...document.querySelectorAll(".address-row")].map(row => ({
          name: row.querySelector(".address-name")?.textContent?.trim() ?? "",
          configured: row.querySelector(".address-configured")?.textContent?.trim() ?? "",
          live: row.querySelector(".address-live")?.textContent?.trim() ?? "",
        }))
      )()`);
      const byBeta = Object.fromEntries(betaRows.map(r => [r.name, r]));
      for (const name of ["files-star", "files-x", "files-omitted"]) {
        expect(byBeta[name]!.configured).toBe("From @sites/web, always the newest version");
        expect(byBeta[name]!.live).toContain("Serving version 1.2.0");
      }
      expect(byBeta["files-pinned"]!.configured).toBe("From @sites/web");
      for (const name of ["flow-star", "flow-x", "flow-omitted"]) {
        expect(byBeta[name]!.configured).toBe("From @sites/api, always the newest version");
        expect(byBeta[name]!.live).toContain("Running version 1.0.0");
      }
      expect(byBeta["flow-pinned"]!.configured).toBe("From @sites/api");

      // Also verify an empty-string version directly via an atom with a raw doc (simulating unvalidated/legacy empty version).
      const emptyId = (await atom!.kernel.create({
        parent_id: ids.beta!,
        doc: { name: "files-empty", type: "gateway.address", serves: { files: { of: "@sites/web", version: "" } } },
      }, rootId)).id;
      tmpAddrIds.push(emptyId);
      await page!.go(`${origin}/sites/${encodeURIComponent(ids.beta!)}`);
      expect(await page!.until(`[...document.querySelectorAll(".address-name")].some(el => el.textContent?.trim() === "files-empty")`)).toBe(true);
      const emptyCfg = await page!.evaluate<string>(`(() => {
        const row = [...document.querySelectorAll(".address-row")].find(r => r.querySelector(".address-name")?.textContent?.trim() === "files-empty");
        return row?.querySelector(".address-configured")?.textContent?.trim() ?? "";
      })()`);
      expect(emptyCfg).toBe("Files from @sites/web, always the newest version");
    } finally {
      await atom!.kernel.transaction(async tx => {
        for (const id of tmpAddrIds) await tx.remove(id);
      }, rootId);
    }

    // Empty host says so.
    expect(await page!.press("beta.localhost")).toBe(true);
    expect(await page!.until(`location.pathname === "/sites/${ids.beta}" && document.querySelector(".sites-detail-pane .empty")?.textContent?.includes("serves nothing yet")`)).toBe(true);
  }, 30_000);

  test("SC1 SC2 SC3 addresses, history, missing/forbidden links, sign-in keeping /sites/<id>, offline retry, and phone stack", async () => {
    // SC3: opening `/sites/<id>` as guest shows sign-in, keeps the address, and signing in opens that host.
    await as("guest");
    await page!.go(`${origin}/sites/${ids.alpha}`);
    expect(await page!.until(`document.querySelector(".sign-in")`)).toBe(true);
    expect(await at()).toBe(`/sites/${ids.alpha}`);
    await as("root");
    await showPasswordSignIn(page!);
    await page!.evaluate(`(() => {
      const form = document.querySelector(".sign-in form");
      form.querySelector('input[name="name"]').value = ${JSON.stringify(ADMIN.name)};
      form.querySelector('input[name="password"]').value = ${JSON.stringify(ADMIN.password)};
      form.requestSubmit();
    })()`);
    expect(await page!.until(`document.querySelector(".address-tree") && location.pathname === "/sites/${ids.alpha}"`)).toBe(true);

    // History: click the first crumb (the design system's `Crumbs`, UX22) -> `/sites` (auto-selects first host), back -> `/sites/<alpha>`, forward -> `/sites`.
    expect(await page!.evaluate<boolean>(`(() => { const b = document.querySelector(".main .crumbs button.crumb"); if (!b) return false; b.click(); return true; })()`)).toBe(true);
    expect(await page!.until(`location.pathname === "/sites" && document.querySelector(".ld-detail-title")?.textContent?.trim() === "alpha.localhost"`)).toBe(true);
    await page!.evaluate("history.back()");
    expect(await page!.until(`location.pathname === "/sites/${ids.alpha}" && document.querySelector(".address-tree")`)).toBe(true);
    await page!.evaluate("history.forward()");
    expect(await page!.until(`location.pathname === "/sites" && document.querySelector(".ld-detail-title")?.textContent?.trim() === "alpha.localhost"`)).toBe(true);

    // SC3: signing out from `/sites/<alpha>` forgets `site` for the next user in the same tab.
    await page!.go(`${origin}/sites/${ids.alpha}`);
    expect(await page!.until(`document.querySelector(".address-tree")`)).toBe(true);
    expect(await signOut(page!)).toBe(true);
    expect(await page!.until(`document.querySelector(".sign-in") && location.pathname === "/"`)).toBe(true);
    await as("nobody");
    await showPasswordSignIn(page!);
    await page!.evaluate(`(() => {
      const form = document.querySelector(".sign-in form");
      form.querySelector('input[name="name"]').value = ${JSON.stringify(ADMIN.name)};
      form.querySelector('input[name="password"]').value = ${JSON.stringify(ADMIN.password)};
      form.requestSubmit();
    })()`);
    expect(await page!.until(`document.querySelector(".home") && location.pathname === "/"`)).toBe(true);
    await within(`/sites/${ids.alpha}`);
    expect(await page!.until(`document.querySelector(".banner .banner-text")?.textContent === ${JSON.stringify(LINK_GONE)} && location.pathname === "/sites"`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".address-tree")`)).toBe(true);
    await as("root");

    // SC2: unknown id, non-host atom id, and host the user may not get all show `/sites` with the exact same LINK_GONE banner.
    const gone = async () => {
      expect(await page!.until(`document.querySelector(".banner")`)).toBe(true);
      return [await page!.evaluate<string>(`document.querySelector(".banner .banner-text").textContent`), await at()];
    };
    await page!.go(`${origin}/sites/${"0".repeat(26)}`);
    const unknown = await gone();
    expect(unknown).toEqual([LINK_GONE, "/sites"]);
    await page!.go(`${origin}/sites/${ids.folder}`);
    expect(await gone()).toEqual(unknown);
    await as("partial");
    await page!.go(`${origin}/sites/${ids.beta}`);
    expect(await gone()).toEqual(unknown);

    // Offline `/sites/<id>`: shows failure banner once, keeps address, leaves nothing waiting, Try again recovers.
    await as("root");
    await page!.go(`${origin}/sites`);
    expect(await page!.until(`document.querySelector(".sites-list-pane .ld-entry-title")`)).toBe(true);
    await page!.send("Network.enable");
    await page!.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    try {
      await within(`/sites/${ids.alpha}`);
      expect(await page!.until(`document.querySelector(".banner.failure .banner-text")?.textContent === ${JSON.stringify(SAID["network.failed"])}`)).toBe(true);
      expect(await at()).toBe(`/sites/${ids.alpha}`);
      expect(await page!.until(`!document.querySelector(".waiting")`)).toBe(true);
      // UX5: offline failure is said once, never repeated.
      expect(await page!.evaluate<number>(`[...document.querySelectorAll(".main *")].filter(e => e.children.length === 0 && e.textContent === ${JSON.stringify(SAID["network.failed"])}).length`)).toBe(1);
    } finally {
      await page!.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    expect(await page!.press("Try again")).toBe(true);
    expect(await page!.until(`document.querySelector(".address-tree") && !document.querySelector(".banner")`)).toBe(true);

    // Phone stack: Back to Sites takes the browser's back step without growing history (forward returns to alpha).
    await resize(page!, { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
    try {
      await page!.go(`${origin}/sites`);
      expect(await page!.until(`document.querySelector(".sites.ld-phone-list-pane .ld-entry-title")`)).toBe(true);
      expect(await page!.press("alpha.localhost")).toBe(true);
      expect(await page!.until(`location.pathname === "/sites/${ids.alpha}" && document.querySelector(".address-tree")`)).toBe(true);
      const length = await page!.evaluate<number>("history.length");
      expect(await page!.press("Back to Sites")).toBe(true);
      expect(await page!.until(`location.pathname === "/sites" && document.querySelector(".sites.ld-phone-list-pane .ld-entry-title")`)).toBe(true);
      expect(await page!.evaluate<number>("history.length")).toBe(length);
      await page!.evaluate("history.forward()");
      expect(await page!.until(`location.pathname === "/sites/${ids.alpha}" && document.querySelector(".address-tree")`)).toBe(true);
    } finally {
      await resize(page!, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    }
  }, 30_000);

  test("SC4 H15 hosts are loaded a page at a time with Load more", async () => {
    const kernel = atom!.kernel;
    const gatewayId = (await kernel.byUrn("gateway"))!.id;
    const rootId = (await kernel.byUrn("user/root"))!.id;
    // Create 105 hosts so the first page (100) has `next` and Load more fetches the remainder.
    const extra: Id[] = [];
    await kernel.transaction(async tx => {
      for (let i = 1; i <= 105; i++) {
        extra.push((await tx.create({ parent_id: gatewayId, doc: { name: `site-${String(i).padStart(3, "0")}.localhost`, type: "gateway.host" } })).id);
      }
    }, rootId);
    try {
      await as("root");
      await page!.go(`${origin}/sites`);
      expect(await page!.until(`document.querySelectorAll(".sites-list-pane .ld-entry-title").length === 100`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Load more")`)).toBe(true);
      expect(await page!.press("Load more")).toBe(true);
      expect(await page!.until(`document.querySelectorAll(".sites-list-pane .ld-entry-title").length === 107`)).toBe(true);
      // Wait for Load more check to finish before cleanup
      expect(await page!.evaluate<boolean>(`![...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Load more")`)).toBe(true);

      // Direct deep link to a host past page 1 opens that host immediately without pressing Load more.
      const page2HostId = extra[extra.length - 1]!;
      await page!.go(`${origin}/sites/${page2HostId}`);
      expect(await page!.until(`location.pathname === "/sites/${page2HostId}" && document.querySelector(".ld-detail-title")?.textContent?.includes("site-105.localhost") && document.querySelector(".sites-list-pane .ld-entry-title") !== null`)).toBe(true);
    } finally {
      await kernel.transaction(async tx => {
        for (const id of extra) await tx.remove(id);
      }, rootId);
    }
  }, 30_000);

  test("UX5: a list a person scrolled as soon as its rows were drawn stays where they put it", async () => {
    const kernel = atom!.kernel;
    const gatewayId = (await kernel.byUrn("gateway"))!.id;
    const rootId = (await kernel.byUrn("user/root"))!.id;
    const extra: Id[] = [];
    await kernel.transaction(async tx => {
      for (let i = 1; i <= 30; i++) {
        extra.push((await tx.create({ parent_id: gatewayId, doc: { name: `early-${String(i).padStart(2, "0")}.localhost`, type: "gateway.host" } })).id);
      }
    }, rootId);
    let script: string | null = null;
    try {
      await as("root");
      // A slow machine: what the page put off until after the drawing waits here from the moment the
      // rows are drawn, and the person scrolls first.
      script = (await page!.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
        const held = [];
        let holding = false;
        const later = f => (...a) => { if (holding) held.push(() => f(...a)); else f(...a); };
        const frame = window.requestAnimationFrame.bind(window), timer = window.setTimeout.bind(window);
        window.requestAnimationFrame = f => frame(later(f));
        window.setTimeout = (f, ms, ...a) => timer(typeof f === "function" ? later(f) : f, ms, ...a);
        window.__scrolledTo = null;
        window.__heldCount = () => held.length;
        window.__letGo = () => { holding = false; for (const run of held.splice(0)) run(); };
        new MutationObserver((_, watch) => {
          const pane = document.querySelector(".sites-list-pane");
          if (pane === null || pane.querySelectorAll(".ld-entry").length < 30) return;
          watch.disconnect();
          holding = true;
          pane.scrollTop = 180;
          window.__scrolledTo = pane.scrollTop;
        }).observe(document, { childList: true, subtree: true });
      })()` })).identifier as string;
      await page!.go(`${origin}/sites`);
      expect(await page!.until(`window.__scrolledTo !== null && window.__heldCount() > 0`)).toBe(true);
      const put = await page!.evaluate<number>(`window.__scrolledTo`);
      expect(put).toBeGreaterThan(0);
      await page!.evaluate(`window.__letGo()`);
      expect(await page!.until(`document.querySelector('.sites-list-pane .ld-entry[aria-current]') !== null`)).toBe(true);
      await page!.evaluate(DRAWN_TWICE);
      expect(await page!.evaluate<number>(`document.querySelector(".sites-list-pane").scrollTop`)).toBe(put);
    } finally {
      if (script !== null) await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: script });
      await kernel.transaction(async tx => { for (const id of extra) await tx.remove(id); }, rootId);
    }
  }, 60_000);

  test("UX5: on a wide screen Back shows the hosts where they were scrolled, also with the chosen one out of sight", async () => {
    const kernel = atom!.kernel;
    const gatewayId = (await kernel.byUrn("gateway"))!.id;
    const rootId = (await kernel.byUrn("user/root"))!.id;
    const extra: Id[] = [];
    await kernel.transaction(async tx => {
      for (let i = 1; i <= 40; i++) {
        extra.push((await tx.create({ parent_id: gatewayId, doc: { name: `back-${String(i).padStart(2, "0")}.localhost`, type: "gateway.host" } })).id);
      }
    }, rootId);
    try {
      await as("root");
      for (const at of ["/sites", `/sites/${extra[39]!}`]) {
        await page!.go(`${origin}${at}`);
        expect(await page!.until(`document.querySelectorAll(".sites-list-pane .ld-entry").length >= 40 && document.querySelector(".sites-list-pane .ld-entry[aria-current]") !== null`)).toBe(true);
        const put = await page!.evaluate<number>(`(() => { const pane = document.querySelector(".sites-list-pane"); pane.scrollTop = 180; return pane.scrollTop; })()`);
        expect(put).toBe(180);
        await page!.evaluate(`[...document.querySelectorAll(".side-bar button")].find(b => b.textContent.trim() === "Home").click()`);
        expect(await page!.until(`location.pathname === "/" && document.querySelector(".sites-list-pane") === null`)).toBe(true);
        // The chosen host's own answer comes after the list, the order that would bring its row into view last.
        await page!.evaluate(`(() => {
          const real = window.fetch.bind(window);
          window.__realFetch = real;
          window.__letHostCome = null;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/api/v1/atoms/${extra[39]!}")) await new Promise(come => { window.__letHostCome = come; });
            return real(input, init);
          };
          history.back();
        })()`);
        const chosen = at === "/sites" ? null : extra[39]!;
        expect(await page!.until(`location.pathname === ${JSON.stringify(at)} && document.querySelectorAll(".sites-list-pane .ld-entry").length >= 40`)).toBe(true);
        if (chosen !== null) {
          expect(await page!.until(`window.__letHostCome !== null`)).toBe(true);
          await page!.evaluate(`window.__letHostCome()`);
        }
        await page!.evaluate(`window.fetch = window.__realFetch`);
        expect(await page!.until(`document.querySelector('.sites-list-pane ${chosen === null ? ".ld-entry" : `[data-entry-id="${chosen}"]`}[aria-current]') !== null`)).toBe(true);
        await page!.evaluate(DRAWN_TWICE);
        expect([at, await page!.evaluate<number>(`document.querySelector(".sites-list-pane").scrollTop`)]).toEqual([at, 180]);
      }
    } finally {
      await kernel.transaction(async tx => { for (const id of extra) await tx.remove(id); }, rootId);
    }
  }, 60_000);

  test("UX5: a chosen host whose row comes with Load more does not move the list a person scrolled", async () => {
    const kernel = atom!.kernel;
    const gatewayId = (await kernel.byUrn("gateway"))!.id;
    const rootId = (await kernel.byUrn("user/root"))!.id;
    const extra: Id[] = [];
    await kernel.transaction(async tx => {
      for (let i = 1; i <= 140; i++) {
        extra.push((await tx.create({ parent_id: gatewayId, doc: { name: `more-${String(i).padStart(3, "0")}.localhost`, type: "gateway.host" } })).id);
      }
    }, rootId);
    try {
      await as("root");
      const chosen = `.sites-list-pane .ld-entry[data-entry-id="${extra[139]!}"]`;
      await page!.go(`${origin}/sites/${extra[139]!}`);
      expect(await page!.until(`document.querySelector(".sites-more button") !== null && document.querySelector(".sites-detail-pane")?.textContent.includes("more-140") === true`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector('${chosen}') === null`)).toBe(true);
      const put = await page!.evaluate<number>(`(() => { const pane = document.querySelector(".sites-list-pane"); pane.scrollTop = pane.scrollHeight; return pane.scrollTop; })()`);
      expect(put).toBeGreaterThan(0);
      await page!.evaluate(`document.querySelector(".sites-more button").click()`);
      expect(await page!.until(`document.querySelector('${chosen}') !== null`)).toBe(true);
      await page!.evaluate(DRAWN_TWICE);
      expect(await page!.evaluate<number>(`document.querySelector(".sites-list-pane").scrollTop`)).toBe(put);
    } finally {
      await kernel.transaction(async tx => { for (const id of extra) await tx.remove(id); }, rootId);
    }
  }, 60_000);

  test("UX4, UX5: wide Sites keeps host list mounted, scrolled, and focused when choosing a site with a held answer", async () => {
    const kernel = atom!.kernel;
    const gatewayId = (await kernel.byUrn("gateway"))!.id;
    const rootId = (await kernel.byUrn("user/root"))!.id;
    const extra: Id[] = [];
    await kernel.transaction(async tx => {
      for (let i = 1; i <= 30; i++) {
        extra.push((await tx.create({ parent_id: gatewayId, doc: { name: `keep-${String(i).padStart(2, "0")}.localhost`, type: "gateway.host" } })).id);
      }
    }, rootId);
    try {
      await as("root");
      await page!.go(`${origin}/sites`);
      expect(await page!.until(`document.querySelectorAll(".sites-list-pane .ld-entry").length >= 30`)).toBe(true);
      await page!.evaluate(`(() => {
        const pane = document.querySelector(".sites-list-pane");
        pane.scrollTop = 180;
        window.__siteRowsBefore = [...document.querySelectorAll(".sites-list-pane .ld-entry")];
        window.__siteListSawWaiting = false;
        window.__releaseSite = null;
        window.__siteFetchHits = 0;
        const obs = new MutationObserver(() => {
          if (document.querySelector(".sites-list-pane .waiting") || document.querySelector(".focus-sheet > .waiting")) {
            window.__siteListSawWaiting = true;
          }
        });
        obs.observe(document.querySelector(".main"), { childList: true, subtree: true });
        window.__stopSiteObs = () => obs.disconnect();
        const orig = window.fetch.bind(window);
        window.__origFetch = orig;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/atoms/${extra[10]!}")) {
            window.__siteFetchHits++;
            await new Promise(r => { window.__releaseSite = r; });
          }
          return orig(input, init);
        };
      })()`);
      const beforeScroll = await page!.evaluate<number>(`document.querySelector(".sites-list-pane").scrollTop`);
      expect(beforeScroll).toBeGreaterThan(0);
      await page!.evaluate(`(() => {
        const btn = document.querySelector('.sites-list-pane [data-live-id="${extra[10]!}"]');
        btn.focus();
        btn.click();
      })()`);
      // Wait deterministically for the held navigation request and the detail pane's waiting state.
      expect(await page!.until(`window.__siteFetchHits >= 1 && typeof window.__releaseSite === "function"`)).toBe(true);
      expect(await page!.until(`document.querySelector(".sites-detail-pane .waiting") !== null`)).toBe(true);
      const mid = await page!.evaluate<{ sameNodes: boolean; scrollTop: number; focusedId: string | null; listWaiting: boolean }>(`(() => {
        const now = [...document.querySelectorAll(".sites-list-pane .ld-entry")];
        const sameNodes = now.length === window.__siteRowsBefore.length && now.every((el, i) => el === window.__siteRowsBefore[i]);
        return {
          sameNodes,
          scrollTop: document.querySelector(".sites-list-pane").scrollTop,
          focusedId: document.activeElement?.getAttribute("data-live-id") ?? null,
          listWaiting: window.__siteListSawWaiting,
        };
      })()`);
      expect(mid.sameNodes).toBe(true);
      expect(mid.scrollTop).toBe(beforeScroll);
      expect(mid.focusedId).toBe(extra[10]!);
      expect(mid.listWaiting).toBe(false);
      await page!.evaluate(`window.__releaseSite(); window.fetch = window.__origFetch; window.__stopSiteObs();`);
      expect(await page!.until(`location.pathname === "/sites/${extra[10]!}" && document.querySelector(".sites-detail-pane .waiting") === null`)).toBe(true);
      const after = await page!.evaluate<{ sameNodes: boolean; scrollTop: number; focusedId: string | null; listWaiting: boolean }>(`(() => {
        const now = [...document.querySelectorAll(".sites-list-pane .ld-entry")];
        const sameNodes = now.length === window.__siteRowsBefore.length && now.every((el, i) => el === window.__siteRowsBefore[i]);
        return {
          sameNodes,
          scrollTop: document.querySelector(".sites-list-pane").scrollTop,
          focusedId: document.activeElement?.getAttribute("data-live-id") ?? null,
          listWaiting: window.__siteListSawWaiting,
        };
      })()`);
      expect(after.sameNodes).toBe(true);
      expect(after.scrollTop).toBe(beforeScroll);
      expect(after.focusedId).toBe(extra[10]!);
      expect(after.listWaiting).toBe(false);
    } finally {
      await page!.evaluate(`if (window.__origFetch) window.fetch = window.__origFetch; window.__stopSiteObs?.();`);
      await kernel.transaction(async tx => {
        for (const id of extra) await tx.remove(id);
      }, rootId);
    }
  }, 30_000);
});
