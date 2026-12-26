import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { MCP_PROTOCOL_VERSION } from "../shared/mcp";
import { frameAtomPayload } from "./mcp/frame";
import { TRUST_BOUNDARY } from "./mcp/frame";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeToken } from "./store/tokens";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function makeEnv(opts: { mcpRateLimit?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "atom-agent-door-"));
  dirs.push(dir);
  const atom: Started = await start(
    testSettings({
      AVIOOS_STORE: join(dir, "store.sqlite"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_KEY_FILE: join(dir, "key"),
      AVIOOS_PORT: "0",
    }),
    { info: () => {}, error: () => {} },
    { mcp: { rateLimit: opts.mcpRateLimit ?? 500 } },
  );

  const req = async (method: string, path: string, ropts: { token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (ropts.token) headers.authorization = `Bearer ${ropts.token}`;
    let body: string | undefined;
    if (ropts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(ropts.body);
    }
    const res = await fetch(`${atom.origin}${path}`, { method, headers, body });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, headers: res.headers, body: parsed, text };
  };

  const openMcp = async (token: string) => {
    const initRes = await fetch(`${atom.origin}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id")!;
    let seq = 2;
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`${atom.origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          "mcp-session-id": sid,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: seq++, method, params }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as any;
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const out = await rpc("tools/call", { name, arguments: args });
      expect(out.error).toBeUndefined();
      return out.result as { isError?: boolean; structuredContent: any };
    };
    return { rpc, call };
  };

  const fixture = await atom.kernel.transaction(async tx => {
    const users = (await tx.byUrn("users"))!;
    const rbac = (await tx.byUrn("rbac"))!;
    const roles = (await tx.byUrn("roles"))!;
    const perms = (await tx.byUrn("permissions"))!;
    const getPerm = (await tx.child(perms.id, "atom.get"))!;
    const listPerm = (await tx.child(perms.id, "atom.list"))!;
    const editPerm = (await tx.child(perms.id, "atom.edit"))!;
    const createPerm = (await tx.child(perms.id, "atom.create"))!;
    const deletePerm = (await tx.child(perms.id, "atom.delete"))!;
    const rEdit = await tx.create({ parent_id: roles.id, doc: { name: "door-editor", type: "atom.role" } });
    for (const p of [getPerm, listPerm, editPerm, createPerm, deletePerm]) {
      await tx.create({ parent_id: rEdit.id, doc: { name: p.id, type: "atom.role.permission" } });
    }
    const alice = await tx.create({ parent_id: users.id, doc: { name: "alice", type: "atom.user" } });
    const grantAlice = async (targetId: Id) => {
      const existing = await tx.child(rbac.id, targetId);
      const list = existing ?? (await tx.create({ parent_id: rbac.id, doc: { name: targetId, type: "atom.rbac", system: true } }));
      await tx.create({ parent_id: list.id, doc: { name: alice.id, type: "atom.rbac.user", role_id: rEdit.id, system: true } });
    };
    const lock = async (targetId: Id) => {
      await tx.create({ parent_id: rbac.id, doc: { name: targetId, type: "atom.rbac", system: true } });
    };

    const topRoot = await tx.create({ parent_id: null, doc: { name: "Alpha", type: "atom.folder" } });
    const topFile = await tx.create({ parent_id: topRoot.id, doc: { name: "a.md", type: "atom.file.markdown", text: "needle one" } });
    const secretOuter = await tx.create({ parent_id: null, doc: { name: "PrivateOuter", type: "atom.folder" } });
    const secretMid = await tx.create({ parent_id: secretOuter.id, doc: { name: "PrivateMid", type: "atom.folder" } });
    const nestedPlace = await tx.create({ parent_id: secretMid.id, doc: { name: "Beta", type: "atom.folder" }, urn: "custom/beta" });
    const nestedChild = await tx.create({ parent_id: nestedPlace.id, doc: { name: "b.md", type: "atom.file.markdown", text: "needle two" } });
    const nestedGrandChild = await tx.create({ parent_id: nestedPlace.id, doc: { name: "sub", type: "atom.folder" } });
    const deepFile = await tx.create({ parent_id: nestedGrandChild.id, doc: { name: "c.md", type: "atom.file.markdown", text: "needle three" } });
    const bigFile = await tx.create({
      parent_id: nestedPlace.id,
      doc: { name: "big.md", type: "atom.file.markdown", text: "x".repeat(140_000) },
    });
    const slashOuter = await tx.create({ parent_id: null, doc: { name: "SlashOuter", type: "atom.folder" } });
    const slashPlace = await tx.create({ parent_id: slashOuter.id, doc: { name: "Q1/2026", type: "atom.folder" } });
    const dupOuter = await tx.create({ parent_id: null, doc: { name: "DupOuter", type: "atom.folder" } });
    const dupBeta = await tx.create({ parent_id: dupOuter.id, doc: { name: "Beta", type: "atom.folder" } });
    const orphanOuter = await tx.create({ parent_id: null, doc: { name: "OrphanOuter", type: "atom.folder" } });
    const orphanLeaf = await tx.create({ parent_id: orphanOuter.id, doc: { name: "OrphanLeaf", type: "atom.folder" } });

    await lock(secretOuter.id);
    await lock(slashOuter.id);
    await lock(dupOuter.id);
    await lock(orphanOuter.id);

    for (const id of [topRoot.id, nestedPlace.id, slashPlace.id, dupBeta.id, orphanLeaf.id]) {
      await grantAlice(id);
    }

    // Create 3 extra unrelated roots initially (later we add 297 more for root-count non-oracle).
    for (let i = 0; i < 3; i++) {
      await tx.create({ parent_id: null, doc: { name: `Unrelated-${i}`, type: "atom.folder" } });
    }

    return {
      alice: alice.id,
      topRoot: topRoot.id,
      topFile: topFile.id,
      secretOuter: secretOuter.id,
      secretMid: secretMid.id,
      nestedPlace: nestedPlace.id,
      nestedChild: nestedChild.id,
      nestedGrandChild: nestedGrandChild.id,
      deepFile: deepFile.id,
      bigFile: bigFile.id,
      slashPlace: slashPlace.id,
      dupBeta: dupBeta.id,
      orphanOuter: orphanOuter.id,
      orphanLeaf: orphanLeaf.id,
    };
  });

  const makeScopedToken = async (
    name: string,
    atoms: readonly Id[] | null,
    permissions: readonly string[] = ["atom.get", "atom.list", "atom.edit", "atom.create"],
    opts: { exact?: boolean } = {},
  ) => {
    const made = await atom.kernel.transaction(async tx => {
      const created = await makeToken(tx, fixture.alice, {
        label: name,
        permissions: [...permissions],
        atoms: atoms === null ? null : [...atoms],
        days: 30,
      });
      if (opts.exact) {
        await tx.update(created.atom.id, { doc: { ...created.atom.doc, exact: true } });
      }
      return created;
    });
    return made.token;
  };

  return { atom, req, openMcp, fixture, makeScopedToken };
}

describe("Part 2: place-scoped agent doors (#309)", () => {
  test("root count cannot be learned (3 vs 300 roots equal including next) and place shapes match", async () => {
    const env = await makeEnv();
    try {
      const f = env.fixture;
      const token = await env.makeScopedToken("places-tok", [f.topRoot, f.nestedPlace]);
      const mcp = await env.openMcp(token);

      const snapshot = async () => {
        const rest1 = await env.req("GET", "/api/v1/roots?limit=1", { token });
        expect(rest1.status).toBe(200);
        const rest2 = await env.req("GET", `/api/v1/roots?limit=1&after=${encodeURIComponent(rest1.body.next)}`, { token });
        expect(rest2.status).toBe(200);
        const light = await env.req("GET", "/api/v1/roots?fields=light", { token });
        expect(light.status).toBe(200);
        const mcpRoots1 = await mcp.call("atom_list_roots", { limit: 1 });
        const mcpRoots2 = await mcp.call("atom_list_roots", { limit: 1, after: mcpRoots1.structuredContent.untrusted_data.next });
        const resList = await mcp.rpc("resources/list", {});
        return {
          rest1: rest1.body,
          rest2: rest2.body,
          light: light.body,
          mcpRoots1: mcpRoots1.structuredContent,
          mcpRoots2: mcpRoots2.structuredContent,
          resList: resList.result,
        };
      };

      const with3 = await snapshot();

      // Add 297 more roots to bring unrelated root count past 300.
      await env.atom.kernel.transaction(async tx => {
        for (let i = 3; i < 300; i++) {
          await tx.create({ parent_id: null, doc: { name: `Unrelated-${i}`, type: "atom.folder" } });
        }
      });

      const with300 = await snapshot();
      expect(with300).toEqual(with3);

      // Verify place shape: no parent_id, root_id, urn, system; identical for real root vs nested.
      expect(with3.light.atoms).toEqual([
        { id: f.topRoot, name: "Alpha", type: "atom.folder", path: [f.topRoot], place: true },
        { id: f.nestedPlace, name: "Beta", type: "atom.folder", path: [f.nestedPlace], place: true },
      ]);
      for (const item of with3.light.atoms) {
        expect("parent_id" in item).toBe(false);
        expect("root_id" in item).toBe(false);
        expect("urn" in item).toBe(false);
        expect("system" in item).toBe(false);
      }

      // Check atom_list_roots tool description mentions file tools reach a place by / and name or by id.
      const toolsRes = await mcp.rpc("tools/list", {});
      const listRootsTool = toolsRes.result.tools.find((t: any) => t.name === "atom_list_roots");
      expect(listRootsTool.description).toContain("/");
      expect(listRootsTool.description).toContain("id");

      // Unbound token stays unchanged (no place: true).
      const unbound = await env.makeScopedToken("unbound-tok", null);
      const unboundRoots = await env.req("GET", "/api/v1/roots", { token: unbound });
      expect(unboundRoots.status).toBe(200);
      expect(unboundRoots.body.atoms.some((a: any) => a.place === true)).toBe(false);
    } finally {
      await env.atom.stop();
    }
  });

  test("whole-atom clipping across REST, roots/:name, writes, MCP, and frameAtomPayload fallback", async () => {
    const env = await makeEnv();
    try {
      const f = env.fixture;
      const token = await env.makeScopedToken("clip-tok", [f.topRoot, f.nestedPlace, f.orphanLeaf]);
      const mcp = await env.openMcp(token);

      // GET /api/v1/roots/:name returns whole atom clipped with ETag and keeps urn.
      const byName = await env.req("GET", "/api/v1/roots/Beta", { token });
      expect(byName.status).toBe(200);
      expect(byName.headers.get("etag")).toBe(`"${byName.body.revision}"`);
      expect(byName.body.id).toBe(f.nestedPlace);
      expect(byName.body.parent_id).toBeNull();
      expect(byName.body.path).toEqual([f.nestedPlace]);
      expect(byName.body.urn).toBe("custom/beta");
      expect(byName.text).not.toContain(f.secretOuter);
      expect(byName.text).not.toContain(f.secretMid);

      // Missing root name -> atom.not_found
      const missingName = await env.req("GET", "/api/v1/roots/NoSuchPlace", { token });
      expect(missingName.status).toBe(404);
      expect(missingName.body.error).toBe("atom.not_found");

      // GET /api/v1/atoms/:id on nested place, descendant, and atom below no readable place
      const nestedGet = await env.req("GET", `/api/v1/atoms/${f.nestedPlace}`, { token });
      expect(nestedGet.body.parent_id).toBeNull();
      expect(nestedGet.body.path).toEqual([f.nestedPlace]);

      const childGet = await env.req("GET", `/api/v1/atoms/${f.nestedChild}`, { token });
      expect(childGet.body.parent_id).toBe(f.nestedPlace);
      expect(childGet.body.path).toEqual([f.nestedPlace, f.nestedChild]);
      expect(childGet.text).not.toContain(f.secretOuter);

      // PATCH on nested place clips response
      const patched = await env.req("PATCH", `/api/v1/atoms/${f.nestedPlace}`, {
        token,
        body: { doc: { name: "Beta", type: "atom.folder", note: "updated" } },
      });
      expect(patched.status).toBe(200);
      expect(patched.body.parent_id).toBeNull();
      expect(patched.body.path).toEqual([f.nestedPlace]);
      expect(patched.text).not.toContain(f.secretOuter);

      // GET /api/v1/atoms/:id/children clips descendants
      const children = await env.req("GET", `/api/v1/atoms/${f.nestedPlace}/children`, { token });
      expect(children.status).toBe(200);
      expect(children.text).not.toContain(f.secretOuter);
      expect(children.text).not.toContain(f.secretMid);
      const bItem = children.body.atoms.find((a: any) => a.id === f.nestedChild);
      expect(bItem.path).toEqual([f.nestedPlace, f.nestedChild]);

      // MCP atom_get, resources/read, atom_update, and oversized truncation fallback
      const mcpGet = await mcp.call("atom_get", { id: f.nestedPlace });
      expect(mcpGet.structuredContent.untrusted_data.atom.parent_id).toBeNull();
      expect(mcpGet.structuredContent.untrusted_data.atom.path).toEqual([f.nestedPlace]);

      const mcpRead = await mcp.rpc("resources/read", { uri: `atom://${f.nestedPlace}` });
      expect(mcpRead.result.contents[0].text).not.toContain(f.secretOuter);

      const bigGet = await mcp.call("atom_get", { id: f.bigFile });
      expect(bigGet.structuredContent.untrusted_data.truncated).toBe(true);
      expect(bigGet.structuredContent.untrusted_data.atom.path).toEqual([f.nestedPlace, f.bigFile]);
      expect(JSON.stringify(bigGet.structuredContent)).not.toContain(f.secretOuter);

      const framedFallback = frameAtomPayload(mcpGet.structuredContent.untrusted_data.atom, 10);
      expect(framedFallback.truncated).toBe(true);
      expect(framedFallback.atom.parent_id).toBeNull();
      expect(framedFallback.atom.path).toEqual([f.nestedPlace]);

      // Duplicate name on GET /api/v1/roots/:name -> 400 input.invalid with hint
      const dupTok = await env.makeScopedToken("dup-tok", [f.nestedPlace, f.dupBeta]);
      const dupRes = await env.req("GET", "/api/v1/roots/Beta", { token: dupTok });
      expect(dupRes.status).toBe(400);
      expect(dupRes.body.error).toBe("input.invalid");
      expect(dupRes.body.hint).toBe("ambiguous root path; address by id");

      // MCP file tools (tree, grep, file_read, file_write) return the same fixed hint on ambiguous first name.
      const dupMcp = await env.openMcp(dupTok);
      for (const [toolName, args] of [
        ["tree", { path: "/Beta" }],
        ["grep", { pattern: "needle", path: "/Beta" }],
        ["file_read", { path: "/Beta/b.md" }],
        ["file_write", { path: "/Beta/b.md", text: "nope" }],
      ] as const) {
        const res = await dupMcp.call(toolName, args);
        expect(res.isError).toBe(true);
        expect(res.structuredContent.error).toBe("input.invalid");
        expect(res.structuredContent.hint).toBe("ambiguous root path; address by id");
      }

      // Reachable atom below no readable place (orphanLeaf granted directly, orphanOuter unreadable)
      const orphanTok = await env.makeScopedToken("orphan-tok", [f.orphanLeaf]);
      const orphanGet = await env.req("GET", `/api/v1/atoms/${f.orphanLeaf}`, { token: orphanTok });
      expect(orphanGet.status).toBe(200);
      expect(orphanGet.body.parent_id).toBeNull();
      expect(orphanGet.body.path).toEqual([f.orphanLeaf]);
      expect(orphanGet.text).not.toContain(f.orphanOuter);
    } finally {
      await env.atom.stop();
    }
  });

  test("tree and grep without path/id scan places, handle '/' in name, skip unfinished places, and charge rate once", async () => {
    const env = await makeEnv();
    try {
      const f = env.fixture;
      const token = await env.makeScopedToken("file-tok", [f.topRoot, f.nestedPlace, f.slashPlace]);
      const mcp = await env.openMcp(token);

      // tree with no path/id returns places first with place: true, no root_id, names only in untrusted_data.
      const fullTree = await mcp.call("tree", { depth: 1 });
      expect(fullTree.isError).toBeFalsy();
      expect(fullTree.structuredContent.trust_boundary).toBe(TRUST_BOUNDARY);
      expect("root_id" in fullTree.structuredContent.trusted).toBe(false);
      expect(JSON.stringify(fullTree.structuredContent.trusted)).not.toContain("Alpha");
      expect(JSON.stringify(fullTree.structuredContent.trusted)).not.toContain("Beta");
      const nodes = fullTree.structuredContent.untrusted_data.nodes as Array<any>;
      expect(nodes.slice(0, 3).map(n => [n.id, n.place, n.path])).toEqual([
        [f.topRoot, true, "/Alpha"],
        [f.nestedPlace, true, "/Beta"],
        // Name holds '/': printed as null so callers use id and are never handed an unreachable path.
        [f.slashPlace, true, null],
      ]);

      // Normal printed path "/Alpha" is reachable by tree({ path }).
      const reachAlpha = await mcp.call("tree", { path: "/Alpha", depth: 1 });
      expect(reachAlpha.isError).toBeFalsy();
      expect(reachAlpha.structuredContent.trusted.root_id).toBe(f.topRoot);

      // Place with '/' in name is reachable by its printed id.
      const reachSlash = await mcp.call("tree", { id: f.slashPlace, depth: 1 });
      expect(reachSlash.isError).toBeFalsy();
      expect(reachSlash.structuredContent.trusted.root_id).toBe(f.slashPlace);

      // limit ends inside second place (3 tops + 1 child = 4 -> truncates inside Alpha/Beta children).
      const limitedTree = await mcp.call("tree", { depth: 2, limit: 4 });
      expect(limitedTree.structuredContent.trusted.truncated).toBe(true);
      expect(limitedTree.structuredContent.untrusted_data.nodes.length).toBe(4);

      // grep with no path/id and limit: 1 stops in Alpha and names unfinished places by id.
      const grepOne = await mcp.call("grep", { pattern: "needle", limit: 1 });
      expect(grepOne.isError).toBeFalsy();
      expect("root_id" in grepOne.structuredContent.trusted).toBe(false);
      expect(grepOne.structuredContent.trusted.truncated).toBe(true);
      expect(grepOne.structuredContent.untrusted_data.matches.length).toBe(1);
      expect(grepOne.structuredContent.trusted.skipped_places).toContain(f.nestedPlace);
      expect(grepOne.structuredContent.trusted.skipped_places).toContain(f.slashPlace);
      expect(JSON.stringify(grepOne.structuredContent.trusted)).not.toContain("Alpha");
      expect(JSON.stringify(grepOne.structuredContent.trusted)).not.toContain("Beta");

      // exact: true token lists its exact atom as a place and shows nothing below it.
      const exactTok = await env.makeScopedToken("exact-tok", [f.nestedPlace], ["atom.get", "atom.list"], { exact: true });
      const exactRoots = await env.req("GET", "/api/v1/roots", { token: exactTok });
      expect(exactRoots.status).toBe(200);
      expect(exactRoots.body.atoms).toEqual([
        { id: f.nestedPlace, name: "Beta", type: "atom.folder", path: [f.nestedPlace], place: true },
      ]);
      const exactKids = await env.req("GET", `/api/v1/atoms/${f.nestedPlace}/children`, { token: exactTok });
      expect(exactKids.status).toBe(200);
      expect(exactKids.body.atoms).toEqual([]);
      const exactChildGet = await env.req("GET", `/api/v1/atoms/${f.nestedChild}`, { token: exactTok });
      expect(exactChildGet.status).toBe(404);

      // exact: true with nested atoms [A, C] where A/B/C never names A or ungranted intermediate B.
      const exactNestedTok = await env.makeScopedToken("exact-nested-tok", [f.nestedPlace, f.deepFile], ["atom.get", "atom.list"], { exact: true });
      const exactLeafGet = await env.req("GET", `/api/v1/atoms/${f.deepFile}`, { token: exactNestedTok });
      expect(exactLeafGet.status).toBe(200);
      expect(exactLeafGet.body.parent_id).toBeNull();
      expect(exactLeafGet.body.path).toEqual([f.deepFile]);
      expect(exactLeafGet.text).not.toContain(f.nestedPlace);
      expect(exactLeafGet.text).not.toContain(f.nestedGrandChild);
      const exactNestedMcp = await env.openMcp(exactNestedTok);
      const exactMcpLeaf = await exactNestedMcp.call("atom_get", { id: f.deepFile });
      expect(exactMcpLeaf.isError).toBeFalsy();
      expect(exactMcpLeaf.structuredContent.untrusted_data.atom.parent_id).toBeNull();
      expect(exactMcpLeaf.structuredContent.untrusted_data.atom.path).toEqual([f.deepFile]);
      expect(JSON.stringify(exactMcpLeaf.structuredContent)).not.toContain(f.nestedPlace);
      expect(JSON.stringify(exactMcpLeaf.structuredContent)).not.toContain(f.nestedGrandChild);

      // Duplicate place names + '/' in name: add descendants inside slashPlace and dupBeta, then prove
      // every path printed by tree resolves back to the exact same atom (and file_write matches).
      const extraFiles = await env.atom.kernel.transaction(async tx => {
        const sf = await tx.create({ parent_id: f.slashPlace, doc: { name: "q1.md", type: "atom.file.markdown", text: "slash body" } });
        const df = await tx.create({ parent_id: f.dupBeta, doc: { name: "d.md", type: "atom.file.markdown", text: "dup body" } });
        return { slashFile: sf.id, dupBetaFile: df.id };
      });
      const dupRoundTripTok = await env.makeScopedToken("dup-rt-tok", [f.topRoot, f.nestedPlace, f.dupBeta, f.slashPlace]);
      const dupRoundTripMcp = await env.openMcp(dupRoundTripTok);
      const rtTree = await dupRoundTripMcp.call("tree", { depth: 3 });
      expect(rtTree.isError).toBeFalsy();
      const rtNodes = rtTree.structuredContent.untrusted_data.nodes as Array<{ id: string; name: string; type: string; path: string | null; place?: true }>;
      // Confirm descendants under both duplicate "Beta" places and the '/' place are present and use path: null (never "/Beta" or an ID).
      for (const expectedId of [f.nestedPlace, f.dupBeta, f.slashPlace, f.nestedChild, f.deepFile, extraFiles.slashFile, extraFiles.dupBetaFile]) {
        const node = rtNodes.find(n => n.id === expectedId);
        expect(node).toBeDefined();
        expect(node!.path).toBeNull();
      }
      for (const n of rtNodes) {
        if (n.path !== null) {
          expect(n.path).not.toBe("/Beta");
          expect(n.path).not.toContain("/Beta/");
        }
      }
      // Every non-null printed path (else id) must be accepted back by file_read (for files) or tree (for folders) and return the exact same id.
      for (const n of rtNodes) {
        const arg = n.path !== null ? { path: n.path } : { id: n.id };
        if (n.type.startsWith("atom.file")) {
          const readRes = await dupRoundTripMcp.call("file_read", arg);
          expect(readRes.isError).toBeFalsy();
          expect(readRes.structuredContent.trusted.id).toBe(n.id);
          expect(readRes.structuredContent.untrusted_data.path).toBe(n.path);
        } else {
          const subTree = await dupRoundTripMcp.call("tree", { ...arg, depth: 1 });
          expect(subTree.isError).toBeFalsy();
          expect(subTree.structuredContent.trusted.root_id).toBe(n.id);
        }
      }
      // file_write on a descendant below a duplicate-named place also prints null (never "/Beta/b.md" or an ID).
      const writeRes = await dupRoundTripMcp.call("file_write", { id: f.nestedChild, text: "needle two updated" });
      expect(writeRes.isError).toBeFalsy();
      expect(writeRes.structuredContent.untrusted_data.path).toBeNull();
    } finally {
      await env.atom.stop();
    }
  });

  test("pagination across duplicate place names has no gap or repeat, and multi-place grep charges search rate once", async () => {
    const env = await makeEnv();
    try {
      const f = env.fixture;
      const expectedDupOrder = [f.nestedPlace, f.dupBeta].sort();
      const dupTok = await env.makeScopedToken("dup-page-tok", [f.topRoot, f.nestedPlace, f.dupBeta]);
      const dupMcp = await env.openMcp(dupTok);

      // REST pagination: limit=2 stops between duplicate "Beta" places; next resumes with no gap or repeat.
      const rest1 = await env.req("GET", "/api/v1/roots?limit=2", { token: dupTok });
      expect(rest1.status).toBe(200);
      expect(rest1.body.atoms.map((a: any) => a.id)).toEqual([f.topRoot, expectedDupOrder[0]!]);
      expect(rest1.body.next).not.toBeNull();
      const rest2 = await env.req("GET", `/api/v1/roots?limit=2&after=${encodeURIComponent(rest1.body.next)}`, { token: dupTok });
      expect(rest2.status).toBe(200);
      expect(rest2.body.atoms.map((a: any) => a.id)).toEqual([expectedDupOrder[1]!]);
      expect(rest2.body.next).toBeNull();

      // MCP atom_list_roots pagination: identical ordering with no gap or repeat.
      const mcp1 = await dupMcp.call("atom_list_roots", { limit: 2 });
      expect(mcp1.structuredContent.untrusted_data.atoms.map((a: any) => a.id)).toEqual([f.topRoot, expectedDupOrder[0]!]);
      expect(mcp1.structuredContent.trusted.has_next).toBe(true);
      const mcp2 = await dupMcp.call("atom_list_roots", { limit: 2, after: mcp1.structuredContent.untrusted_data.next });
      expect(mcp2.structuredContent.untrusted_data.atoms.map((a: any) => a.id)).toEqual([expectedDupOrder[1]!]);
      expect(mcp2.structuredContent.trusted.has_next).toBe(false);

      // Multi-place grep across 3 places charges SR11's 10/s rate limit once per call (10 pass, 11th -> search.too_many).
      const fileTok = await env.makeScopedToken("rate-grep-tok", [f.topRoot, f.nestedPlace, f.slashPlace]);
      const fileMcp = await env.openMcp(fileTok);
      for (let i = 0; i < 10; i++) {
        const res = await fileMcp.call("grep", { pattern: "needle", limit: 1 });
        expect(res.isError).toBeFalsy();
      }
      const eleventh = await fileMcp.call("grep", { pattern: "needle", limit: 1 });
      expect(eleventh.isError).toBe(true);
      expect(eleventh.structuredContent.error).toBe("search.too_many");
    } finally {
      await env.atom.stop();
    }
  });

  test("FL11, FL12: path round-trip property across all caller kinds (relative My Atoms, places, duplicates, hidden hole, '/')", async () => {
    const env = await makeEnv();
    try {
      const f = env.fixture;
      const extra = await env.atom.kernel.transaction(async tx => {
        const rbac = (await tx.byUrn("rbac"))!;
        const roles = (await tx.byUrn("roles"))!;
        const perms = (await tx.byUrn("permissions"))!;
        const userdirs = (await tx.byUrn("userdirs"))!;
        const aliceDir =
          (await tx.child(userdirs.id, f.alice)) ??
          (await tx.create({ parent_id: userdirs.id, doc: { name: f.alice, type: "atom.user.directory" } }));
        const getPerm = (await tx.child(perms.id, "atom.get"))!;
        const listPerm = (await tx.child(perms.id, "atom.list"))!;
        const editPerm = (await tx.child(perms.id, "atom.edit"))!;
        const rEdit = await tx.create({ parent_id: roles.id, doc: { name: "prop-editor", type: "atom.role" } });
        for (const p of [getPerm, listPerm, editPerm]) {
          await tx.create({ parent_id: rEdit.id, doc: { name: p.id, type: "atom.role.permission" } });
        }
        const grantAlice = async (id: Id) => {
          const list = (await tx.child(rbac.id, id)) ?? (await tx.create({ parent_id: rbac.id, doc: { name: id, type: "atom.rbac", system: true } }));
          await tx.create({ parent_id: list.id, doc: { name: f.alice, type: "atom.rbac.user", role_id: rEdit.id, system: true } });
        };

        // 2- and 3-level hierarchy inside My Atoms
        const work = await tx.create({ parent_id: aliceDir.id, doc: { name: "Work", type: "atom.folder" } });
        const specs = await tx.create({ parent_id: work.id, doc: { name: "Specs", type: "atom.folder" } });
        const apiFile = await tx.create({ parent_id: specs.id, doc: { name: "api.txt", type: "atom.file.text", text: "prop-token" } });
        await grantAlice(aliceDir.id);

        // Hidden hole: Place `OuterHole` -> unreadable `HiddenMid` -> readable `Gamma` -> `h.md`,
        // alongside a separate place also named `Gamma` with `h.md`.
        const outerHole = await tx.create({ parent_id: null, doc: { name: "OuterHole", type: "atom.folder" } });
        const hiddenMid = await tx.create({ parent_id: outerHole.id, doc: { name: "HiddenMid", type: "atom.folder" } });
        const holeGamma = await tx.create({ parent_id: hiddenMid.id, doc: { name: "Gamma", type: "atom.folder" } });
        const holeFile = await tx.create({ parent_id: holeGamma.id, doc: { name: "h.md", type: "atom.file.markdown", text: "prop-token" } });
        const realGamma = await tx.create({ parent_id: null, doc: { name: "Gamma", type: "atom.folder" } });
        const realFile = await tx.create({ parent_id: realGamma.id, doc: { name: "h.md", type: "atom.file.markdown", text: "prop-token" } });
        await tx.create({ parent_id: rbac.id, doc: { name: hiddenMid.id, type: "atom.rbac", system: true } });
        await grantAlice(outerHole.id);
        await grantAlice(holeGamma.id);
        await grantAlice(realGamma.id);

        // File inside slash place
        const slashFile = await tx.create({ parent_id: f.slashPlace, doc: { name: "s.md", type: "atom.file.markdown", text: "prop-token" } });
        return { aliceDir: aliceDir.id, work: work.id, specs: specs.id, apiFile: apiFile.id, outerHole: outerHole.id, holeGamma: holeGamma.id, holeFile: holeFile.id, realGamma: realGamma.id, realFile: realFile.id, slashFile: slashFile.id };
      });

      const callers = [
        { name: "unlimited", token: await env.makeScopedToken("p-unlim", null) },
        { name: "my-atoms", token: await env.makeScopedToken("p-mine", [extra.aliceDir]) },
        { name: "places", token: await env.makeScopedToken("p-places", [f.topRoot, f.nestedPlace]) },
        { name: "dup-and-slash", token: await env.makeScopedToken("p-dup", [f.nestedPlace, f.dupBeta, f.slashPlace]) },
        { name: "hole-and-gamma", token: await env.makeScopedToken("p-hole", [extra.outerHole, extra.realGamma]) },
      ];

      for (const c of callers) {
        const mcp = await env.openMcp(c.token);
        const tr = await mcp.call("tree", { depth: 4 });
        expect(tr.isError).toBeFalsy();
        const nodes = tr.structuredContent.untrusted_data.nodes as Array<{ id: string; type: string; path: string | null }>;
        for (const n of nodes) {
          if (n.path === null) continue;
          if (n.type.startsWith("atom.file")) {
            const rd = await mcp.call("file_read", { path: n.path });
            expect(rd.isError).toBeFalsy();
            expect(rd.structuredContent.trusted.id).toBe(n.id);
            const wr = await mcp.call("file_write", { path: n.path, text: "prop-token" });
            expect(wr.isError).toBeFalsy();
            expect(wr.structuredContent.trusted.id).toBe(n.id);
            expect(wr.structuredContent.untrusted_data.path).toBe(n.path);
          } else {
            const st = await mcp.call("tree", { path: n.path, depth: 1 });
            expect(st.isError).toBeFalsy();
            expect(st.structuredContent.trusted.root_id).toBe(n.id);
          }
        }
        const gr = await mcp.call("grep", { pattern: "prop-token", limit: 20 });
        expect(gr.isError).toBeFalsy();
        for (const m of gr.structuredContent.untrusted_data.matches as Array<{ id: string; path: string | null }>) {
          if (m.path === null) continue;
          const rd = await mcp.call("file_read", { path: m.path });
          expect(rd.isError).toBeFalsy();
          expect(rd.structuredContent.trusted.id).toBe(m.id);
        }
        if (c.name === "unlimited" || c.name === "my-atoms") {
          const apiNode = nodes.find(n => n.id === extra.apiFile);
          expect(apiNode?.path).toBe("Work/Specs/api.txt");
        }
        if (c.name === "unlimited") {
          const holeRead = await mcp.call("file_read", { id: extra.holeFile });
          expect(holeRead.isError).toBeFalsy();
          expect(holeRead.structuredContent.untrusted_data.path).toBeNull();
        }
        if (c.name === "hole-and-gamma") {
          const holeRead = await mcp.call("file_read", { id: extra.holeFile });
          expect(holeRead.isError).toBeFalsy();
          expect(holeRead.structuredContent.untrusted_data.path).toBeNull();
          const holeWrite = await mcp.call("file_write", { id: extra.holeFile, text: "prop-token" });
          expect(holeWrite.isError).toBeFalsy();
          expect(holeWrite.structuredContent.untrusted_data.path).toBeNull();
        }
        if (c.name === "dup-and-slash") {
          const slashRead = await mcp.call("file_read", { id: extra.slashFile });
          expect(slashRead.isError).toBeFalsy();
          expect(slashRead.structuredContent.untrusted_data.path).toBeNull();
        }
      }
    } finally {
      await env.atom.stop();
    }
  });

  test("A33, W7, MC5, MC6, FL11, FL12: get-only vs list-only places, unlistable place in tree/grep, empty 200, and exact default tree/grep", async () => {
    const env = await makeEnv();
    try {
      const f = env.fixture;
      const setup = await env.atom.kernel.transaction(async tx => {
        const rbac = (await tx.byUrn("rbac"))!;
        const roles = (await tx.byUrn("roles"))!;
        const perms = (await tx.byUrn("permissions"))!;
        const getPerm = (await tx.child(perms.id, "atom.get"))!;
        const listPerm = (await tx.child(perms.id, "atom.list"))!;
        const rGetOnly = await tx.create({ parent_id: roles.id, doc: { name: "only-get", type: "atom.role" } });
        await tx.create({ parent_id: rGetOnly.id, doc: { name: getPerm.id, type: "atom.role.permission" } });
        const noListPlace = await tx.create({ parent_id: null, doc: { name: "NoList", type: "atom.folder" } });
        await tx.create({ parent_id: noListPlace.id, doc: { name: "hidden.md", type: "atom.file.markdown", text: "needle" } });
        const list = await tx.create({ parent_id: rbac.id, doc: { name: noListPlace.id, type: "atom.rbac", system: true } });
        await tx.create({ parent_id: list.id, doc: { name: f.alice, type: "atom.rbac.user", role_id: rGetOnly.id, system: true } });
        return { noListPlace: noListPlace.id };
      });

      // get-only key sees atom_list_roots in tools/list and gets its place from REST, atom_list_roots, resources/list.
      const getOnlyTok = await env.makeScopedToken("get-only-tok", [f.topRoot], ["atom.get"]);
      const getOnlyMcp = await env.openMcp(getOnlyTok);
      const getTools = await getOnlyMcp.rpc("tools/list");
      expect(getTools.result.tools.some((t: any) => t.name === "atom_list_roots")).toBe(true);
      expect((await env.req("GET", "/api/v1/roots", { token: getOnlyTok })).body.atoms.map((a: any) => a.id)).toEqual([f.topRoot]);
      expect((await getOnlyMcp.call("atom_list_roots")).structuredContent.untrusted_data.atoms.map((a: any) => a.id)).toEqual([f.topRoot]);
      expect((await getOnlyMcp.rpc("resources/list")).result.resources.map((r: any) => r.uri)).toEqual([`atom://${f.topRoot}`]);

      // Default tree/grep without atom.list -> permission.denied naming atom.list.
      const getTree = await getOnlyMcp.call("tree");
      expect(getTree.isError).toBe(true);
      expect(getTree.structuredContent.error).toBe("permission.denied");
      expect(getTree.structuredContent.permission).toBe("atom.list");
      const getGrep = await getOnlyMcp.call("grep", { pattern: "needle" });
      expect(getGrep.isError).toBe(true);
      expect(getGrep.structuredContent.error).toBe("permission.denied");
      expect(getGrep.structuredContent.permission).toBe("atom.list");

      // list-only key gets empty list from REST, atom_list_roots, resources/list.
      const listOnlyTok = await env.makeScopedToken("list-only-tok", [f.topRoot], ["atom.list"]);
      const listOnlyMcp = await env.openMcp(listOnlyTok);
      expect((await env.req("GET", "/api/v1/roots", { token: listOnlyTok })).body.atoms).toEqual([]);
      expect((await listOnlyMcp.call("atom_list_roots")).structuredContent.untrusted_data.atoms).toEqual([]);
      expect((await listOnlyMcp.rpc("resources/list")).result.resources).toEqual([]);

      // Place with atom.get and no atom.list appears in default tree (no children) and in grep skipped_places even when not truncated.
      const mixedTok = await env.makeScopedToken("mixed-tok", [f.topRoot, setup.noListPlace]);
      const mixedMcp = await env.openMcp(mixedTok);
      const mixedTree = await mixedMcp.call("tree", { depth: 2 });
      expect(mixedTree.isError).toBeFalsy();
      const mixedNodes = mixedTree.structuredContent.untrusted_data.nodes as Array<any>;
      const noListNode = mixedNodes.find(n => n.id === setup.noListPlace);
      expect(noListNode).toBeDefined();
      expect(noListNode.place).toBe(true);
      expect(noListNode.has_children).toBe(false);
      expect(mixedNodes.filter(n => n.name === "hidden.md")).toEqual([]);
      const mixedGrep = await mixedMcp.call("grep", { pattern: "no-such-match-xyz" });
      expect(mixedGrep.isError).toBeFalsy();
      expect(mixedGrep.structuredContent.trusted.truncated).toBe(false);
      expect(mixedGrep.structuredContent.trusted.skipped_places).toContain(setup.noListPlace);

      // Place-limited key with no readable place returns empty 200 on default tree and grep.
      const emptyTok = await env.makeScopedToken("empty-tok", ["missing-atom-id"]);
      const emptyMcp = await env.openMcp(emptyTok);
      const emptyTree = await emptyMcp.call("tree");
      expect(emptyTree.isError).toBeFalsy();
      expect(emptyTree.structuredContent.untrusted_data.nodes).toEqual([]);
      const emptyGrep = await emptyMcp.call("grep", { pattern: "needle" });
      expect(emptyGrep.isError).toBeFalsy();
      expect(emptyGrep.structuredContent.untrusted_data.matches).toEqual([]);

      // exact: true token never returns descendants from default tree or grep.
      const exactTok = await env.makeScopedToken("exact-file-tok", [f.nestedPlace], ["atom.get", "atom.list"], { exact: true });
      const exactMcp = await env.openMcp(exactTok);
      const exactTree = await exactMcp.call("tree", { depth: 3 });
      expect(exactTree.isError).toBeFalsy();
      expect(exactTree.structuredContent.untrusted_data.nodes.map((n: any) => n.id)).toEqual([f.nestedPlace]);
      const exactGrep = await exactMcp.call("grep", { pattern: "needle" });
      expect(exactGrep.isError).toBeFalsy();
      expect(exactGrep.structuredContent.untrusted_data.matches).toEqual([]);
    } finally {
      await env.atom.stop();
    }
  });

  test("A33, W7, MC5, MC6, MC8, FL11, FL12: write clipping, exact resources/list, My Atoms precedence, ban filters, settings/sign-in, and grep caps", async () => {
    const env = await makeEnv();
    try {
      const f = env.fixture;
      const setup = await env.atom.kernel.transaction(async tx => {
        const userdirs = (await tx.byUrn("userdirs"))!;
        const aliceDir =
          (await tx.child(userdirs.id, f.alice)) ??
          (await tx.create({ parent_id: userdirs.id, doc: { name: f.alice, type: "atom.user.directory" } }));
        const rbac = (await tx.byUrn("rbac"))!;
        const roles = (await tx.byUrn("roles"))!;
        const perms = (await tx.byUrn("permissions"))!;
        const signIn = (await tx.placeByUrn("settings/sign-in"))!;
        const rAll = await tx.create({ parent_id: roles.id, doc: { name: "full-user", type: "atom.role" } });
        for (const pn of ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "system.get", "system.list"]) {
          const p = (await tx.child(perms.id, pn))!;
          await tx.create({ parent_id: rAll.id, doc: { name: p.id, type: "atom.role.permission" } });
        }
        const list = (await tx.child(rbac.id, aliceDir.id)) ?? (await tx.create({ parent_id: rbac.id, doc: { name: aliceDir.id, type: "atom.rbac", system: true } }));
        await tx.create({ parent_id: list.id, doc: { name: f.alice, type: "atom.rbac.user", role_id: rAll.id, system: true } });
        // Also grant alice on nestedPlace with delete for atom_move clipping test
        const nList = await tx.child(rbac.id, f.nestedPlace);
        if (nList) {
          const existingGrant = await tx.child(nList.id, f.alice);
          if (existingGrant) {
            await tx.update(existingGrant.id, { doc: { ...existingGrant.doc, role_id: rAll.id } });
          } else {
            await tx.create({ parent_id: nList.id, doc: { name: f.alice, type: "atom.rbac.user", role_id: rAll.id, system: true } });
          }
        }
        // Grant alice on settings/sign-in to prove personal key still filters it out (MC8).
        const sList = (await tx.child(rbac.id, signIn.id)) ?? (await tx.create({ parent_id: rbac.id, doc: { name: signIn.id, type: "atom.rbac", system: true } }));
        await tx.create({ parent_id: sList.id, doc: { name: f.alice, type: "atom.rbac.user", role_id: rAll.id, system: true } });
        const sys = (await tx.byUrn("system"))!;
        const sysList = (await tx.child(rbac.id, sys.id)) ?? (await tx.create({ parent_id: rbac.id, doc: { name: sys.id, type: "atom.rbac", system: true } }));
        await tx.create({ parent_id: sysList.id, doc: { name: f.alice, type: "atom.rbac.user", role_id: rAll.id, system: true } });
        const mineNote = await tx.create({ parent_id: aliceDir.id, doc: { name: "mine.md", type: "atom.file.markdown", text: "mine-needle" } });
        return { aliceDir: aliceDir.id, signIn: signIn.id, system: sys.id, mineNote: mineNote.id };
      });

      // 1. Clipping on atom_create, atom_update, atom_move, atom_copy, atom_list_children.
      const clipTok = await env.makeScopedToken(
        "write-clip-tok",
        [f.nestedPlace],
        ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      );
      const clipMcp = await env.openMcp(clipTok);
      const cr = await clipMcp.call("atom_create", { parent_id: f.nestedPlace, doc: { name: "new.md", type: "atom.file.markdown", text: "hi" } });
      expect(cr.isError).toBeFalsy();
      expect(cr.structuredContent.untrusted_data.atom.path).toEqual([f.nestedPlace, cr.structuredContent.trusted.id]);
      expect(JSON.stringify(cr.structuredContent)).not.toContain(f.secretOuter);
      const up = await clipMcp.call("atom_update", { id: cr.structuredContent.trusted.id, doc: { name: "new.md", type: "atom.file.markdown", text: "hi2" } });
      expect(up.isError).toBeFalsy();
      expect(up.structuredContent.untrusted_data.atom.path).toEqual([f.nestedPlace, cr.structuredContent.trusted.id]);
      expect(JSON.stringify(up.structuredContent)).not.toContain(f.secretOuter);
      const mv = await clipMcp.call("atom_move", { id: cr.structuredContent.trusted.id, parent_id: f.nestedGrandChild });
      expect(mv.isError).toBeFalsy();
      expect(mv.structuredContent.untrusted_data.atom.path).toEqual([f.nestedPlace, f.nestedGrandChild, cr.structuredContent.trusted.id]);
      expect(JSON.stringify(mv.structuredContent)).not.toContain(f.secretOuter);
      const cp = await clipMcp.call("atom_copy", { id: cr.structuredContent.trusted.id, parent_id: f.nestedPlace, name: "copy.md" });
      expect(cp.isError).toBeFalsy();
      expect(cp.structuredContent.untrusted_data.atom.path).toEqual([f.nestedPlace, cp.structuredContent.trusted.id]);
      expect(JSON.stringify(cp.structuredContent)).not.toContain(f.secretOuter);
      const lc = await clipMcp.call("atom_list_children", { id: f.nestedPlace });
      expect(lc.isError).toBeFalsy();
      expect(JSON.stringify(lc.structuredContent)).not.toContain(f.secretOuter);

      // 2. Exact resources/list URIs (no store roots).
      const rl = await clipMcp.rpc("resources/list");
      expect(rl.result.resources.map((r: any) => r.uri)).toEqual([`atom://${f.nestedPlace}`]);

      // 3. My Atoms before places: default tree/grep uses My Atoms (with root_id).
      const mineTok = await env.makeScopedToken("mine-first-tok", [setup.aliceDir, f.nestedPlace]);
      const mineMcp = await env.openMcp(mineTok);
      const mineTree = await mineMcp.call("tree");
      expect(mineTree.structuredContent.trusted.root_id).toBe(setup.aliceDir);
      const mineGrep = await mineMcp.call("grep", { pattern: "mine-needle" });
      expect(mineGrep.structuredContent.trusted.root_id).toBe(setup.aliceDir);
      expect(mineGrep.structuredContent.untrusted_data.matches.map((m: any) => m.id)).toEqual([setup.mineNote]);

      // 4. Ban filter & MC8 settings/sign-in ban on a person's own (non-agent) place-limited key.
      const banTok = await env.makeScopedToken(
        "ban-tok",
        [f.topRoot, setup.signIn, setup.system],
        ["atom.get", "atom.list", "system.get", "system.list"],
      );
      const banMcp = await env.openMcp(banTok);
      const banRoots = await banMcp.call("atom_list_roots");
      expect(banRoots.structuredContent.untrusted_data.atoms.map((a: any) => a.id)).toEqual([f.topRoot, setup.system]);
      const banRes = await banMcp.rpc("resources/list");
      expect(banRes.result.resources.map((r: any) => r.uri)).toEqual([`atom://${f.topRoot}`, `atom://${setup.system}`]);
      const banTree = await banMcp.call("tree", { depth: 1 });
      expect(banTree.structuredContent.untrusted_data.nodes.map((n: any) => n.id)).not.toContain(setup.signIn);
      expect(banTree.structuredContent.untrusted_data.nodes.map((n: any) => n.id)).not.toContain(setup.system);
      const banGrep = await banMcp.call("grep", { pattern: "needle" });
      expect(banGrep.structuredContent.trusted.skipped_places).not.toContain(setup.signIn);
      expect(banGrep.structuredContent.trusted.skipped_places).not.toContain(setup.system);

      // Direct sign-in ban (without `system` masking it): key naming only [topRoot, signIn].
      const signInOnlyMcp = await env.openMcp(
        await env.makeScopedToken("signin-ban-tok", [f.topRoot, setup.signIn], ["atom.get", "atom.list", "system.get", "system.list"]),
      );
      expect((await signInOnlyMcp.call("atom_list_roots")).structuredContent.untrusted_data.atoms.map((a: any) => a.id)).toEqual([f.topRoot]);
      expect((await signInOnlyMcp.rpc("resources/list")).result.resources.map((r: any) => r.uri)).toEqual([`atom://${f.topRoot}`]);

      // 5. skipped_places for (a) 1,000-visit scan cap, (b) 500-file cap (GREP_MAX_FILES), and (c) 64 KiB output cap.
      const capIds = await env.atom.kernel.transaction(async tx => {
        const rbac = (await tx.byUrn("rbac"))!;
        const roles = (await tx.byUrn("roles"))!;
        const rAll = (await tx.child(roles.id, "full-user"))!;
        const grantFull = async (id: Id) => {
          const list = await tx.create({ parent_id: rbac.id, doc: { name: id, type: "atom.rbac", system: true } });
          await tx.create({ parent_id: list.id, doc: { name: f.alice, type: "atom.rbac.user", role_id: rAll.id, system: true } });
        };

        // (a) 1,000-visit cap: 1,001 non-file folders under V1 + matching file under V2.
        const v1 = await tx.create({ parent_id: null, doc: { name: "Vis1", type: "atom.folder" } });
        const v2 = await tx.create({ parent_id: null, doc: { name: "Vis2", type: "atom.folder" } });
        for (let i = 0; i < 1001; i++) {
          await tx.create({ parent_id: v1.id, doc: { name: `d-${String(i).padStart(4, "0")}`, type: "atom.folder" } });
        }
        await tx.create({ parent_id: v2.id, doc: { name: "late.txt", type: "atom.file.text", text: "visit-word" } });
        await grantFull(v1.id);
        await grantFull(v2.id);

        // (b) 500-file cap: 499 non-matching files in C1 + 10 matching files in C2.
        // Because grep walks by random-id path, any single C2 file is read before hitting 500.
        const c1 = await tx.create({ parent_id: null, doc: { name: "Cap1", type: "atom.folder" } });
        const c2 = await tx.create({ parent_id: null, doc: { name: "Cap2", type: "atom.folder" } });
        for (let i = 0; i < 499; i++) {
          await tx.create({ parent_id: c1.id, doc: { name: `a-${String(i).padStart(3, "0")}.txt`, type: "atom.file.text", text: "nope" } });
        }
        for (let i = 0; i < 10; i++) {
          await tx.create({ parent_id: c2.id, doc: { name: `b-${String(i).padStart(2, "0")}.txt`, type: "atom.file.text", text: "cap-word" } });
        }
        await grantFull(c1.id);
        await grantFull(c2.id);

        // (c) 64 KiB output cap: deep long-named path (~1.3 KiB/match) pushing 50 matches well past 64 KiB across B1/B2.
        const b1 = await tx.create({ parent_id: null, doc: { name: "Big1", type: "atom.folder" } });
        const b2 = await tx.create({ parent_id: null, doc: { name: "Big2", type: "atom.folder" } });
        const makeDeep = async (rootId: Id, tag: string) => {
          let cur = rootId;
          for (let d = 0; d < 6; d++) {
            cur = (await tx.create({ parent_id: cur, doc: { name: `${tag}${"d".repeat(180)}-${d}`, type: "atom.folder" } })).id;
          }
          return cur;
        };
        const b1Leaf = await makeDeep(b1.id, "x");
        const b2Leaf = await makeDeep(b2.id, "y");
        const longPrefix = "p".repeat(180);
        for (let i = 0; i < 50; i++) {
          const parent = i < 25 ? b1Leaf : b2Leaf;
          await tx.create({
            parent_id: parent,
            doc: { name: `${longPrefix}-${String(i).padStart(3, "0")}.txt`, type: "atom.file.text", text: `${"q".repeat(90)} byte-word ${"r".repeat(90)}` },
          });
        }
        await grantFull(b1.id);
        await grantFull(b2.id);

        return { v1: v1.id, v2: v2.id, c1: c1.id, c2: c2.id, b1: b1.id, b2: b2.id };
      });

      const visMcp = await env.openMcp(await env.makeScopedToken("vis-tok", [capIds.v1, capIds.v2]));
      const visGrep = await visMcp.call("grep", { pattern: "visit-word", limit: 20 });
      expect(visGrep.structuredContent.trusted.truncated).toBe(true);
      expect(visGrep.structuredContent.untrusted_data.matches).toEqual([]);
      expect(visGrep.structuredContent.trusted.skipped_places).toContain(capIds.v1);
      expect(visGrep.structuredContent.trusted.skipped_places).toContain(capIds.v2);

      const capMcp = await env.openMcp(await env.makeScopedToken("cap-tok", [capIds.c1, capIds.c2]));
      const capGrep = await capMcp.call("grep", { pattern: "cap-word", limit: 50 });
      expect(capGrep.structuredContent.trusted.truncated).toBe(true);
      expect(capGrep.structuredContent.untrusted_data.matches.length).toBe(1);
      expect(capGrep.structuredContent.trusted.skipped_places).toContain(capIds.c2);

      const byteMcp = await env.openMcp(await env.makeScopedToken("byte-tok", [capIds.b1, capIds.b2]));
      const byteGrep = await byteMcp.call("grep", { pattern: "byte-word", limit: 50 });
      expect(byteGrep.structuredContent.trusted.truncated).toBe(true);
      expect(byteGrep.structuredContent.untrusted_data.matches.length).toBeGreaterThan(0);
      expect(byteGrep.structuredContent.untrusted_data.matches.length).toBeLessThan(50);
      expect(byteGrep.structuredContent.trusted.skipped_places).toContain(capIds.b2);
    } finally {
      await env.atom.stop();
    }
  });
});
