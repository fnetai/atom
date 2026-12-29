// W24, P11, P20: listing fairness gate and per-answer bounds.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asModel, Kernel } from "../kernel/kernel";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { start } from "./start";
import { LIST_SUB_WAIT_MAX, LIST_WAIT_MAX, ListAborted, ListingGate, listingGateConcurrency, listingGateParams } from "./list-gate";
import { recordAsker } from "./asker";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";
import { testSettings } from "./testing/settings";

const seedFile = Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url));
const log = { info: () => {}, error: () => {} };

async function mcpInit(base: string, port: number, token: string): Promise<string> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      host: `localhost:${port}`,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "w24-test", version: "1.0" } },
    }),
  });
  expect(res.status).toBe(200);
  await res.text();
  return res.headers.get("mcp-session-id")!;
}

describe("listing fairness and bounds", () => {
  test("P11: childrenAs, childrenAsLight, and subtreeAs look at at most 2,000 atoms per answer", async () => {
    const k = await Kernel.open(":memory:");
    try {
      await loadSnapshot(asModel(k), await readSnapshot(seedFile));
      const rootUser = (await k.byUrn("user/root"))!.id;
      const users = (await k.byUrn("users"))!.id;
      const rbac = (await k.byUrn("rbac"))!.id;
      const role = (await k.byUrn("role/owner"))!.id;
      const alice = (await k.create({ parent_id: users, doc: { name: "alice-2k", type: "atom.user" } }, rootUser)).id;
      const box = (await k.create({ parent_id: null, doc: { name: "Closed2500", type: "atom.folder" } }, rootUser)).id;
      const boxRbac = (await k.create({ parent_id: rbac, doc: { name: box, type: "atom.rbac" } }, rootUser)).id;
      await k.create({ parent_id: boxRbac, doc: { name: alice, type: "atom.rbac.user", role_id: role } }, rootUser);

      for (let startIdx = 0; startIdx < 2_500; startIdx += 500) {
        await k.transaction(async tx => {
          for (let i = startIdx; i < startIdx + 500; i++) {
            const child = await tx.create({ parent_id: box, doc: { name: `h-${String(i).padStart(4, "0")}`, type: "atom" } });
            await tx.create({ parent_id: rbac, doc: { name: child.id, type: "atom.rbac" } });
          }
        }, rootUser);
      }

      const full1 = await k.childrenAs(alice, "atom.list", box, { limit: 1000 });
      expect(full1.atoms).toEqual([]);
      expect(full1.next).not.toBeNull();
      const full2 = await k.childrenAs(alice, "atom.list", box, { limit: 1000, after: full1.next! });
      expect(full2.atoms).toEqual([]);
      expect(full2.next).toBeNull();

      const light1 = await k.childrenAsLight(alice, "atom.list", box, { limit: 1000 });
      expect(light1.atoms).toEqual([]);
      expect(light1.next).not.toBeNull();
      const light2 = await k.childrenAsLight(alice, "atom.list", box, { limit: 1000, after: light1.next! });
      expect(light2.atoms).toEqual([]);
      expect(light2.next).toBeNull();

      const sub1 = await k.subtreeAs(alice, "atom.list", box, { limit: 1000 });
      expect(sub1.atoms.map(a => a.id)).toEqual([box]);
      expect(sub1.next).not.toBeNull();
      const sub2 = await k.subtreeAs(alice, "atom.list", box, { limit: 1000, after: sub1.next! });
      expect(sub2.atoms).toEqual([]);
      expect(sub2.next).toBeNull();
    } finally {
      await k.close();
    }
  });

  test("W24: injected held gate enforces 1 + 100 across every gated HTTP route and MCP listing method", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-w24-"));
    const listGate = new ListingGate({ concurrency: 1, waitMax: LIST_WAIT_MAX, turnMs: 0 });
    const atom = await start(
      testSettings({ AVIOOS_STORE: join(dir, "atom.db"), AVIOOS_PORT: "0" }),
      log,
      { listGate, testPeerIp: req => req.headers.get("x-test-ip") ?? "127.0.0.1" },
    );
    const base = `http://127.0.0.1:${atom.port}`;
    try {
      const k = atom.kernel;
      const rootUser = (await k.byUrn("user/root"))!.id;
      const users = (await k.byUrn("users"))!.id;
      const rbac = (await k.byUrn("rbac"))!.id;
      const role = (await k.byUrn("role/owner"))!.id;
      const alice = (await k.create({ parent_id: users, doc: { name: "alice-w24", type: "atom.user" } }, rootUser)).id;
      const bob = (await k.create({ parent_id: users, doc: { name: "bob-w24", type: "atom.user" } }, rootUser)).id;
      const box = (await k.create({ parent_id: null, doc: { name: "W24Box", type: "atom.folder" } }, rootUser)).id;
      const boxRbac = (await k.create({ parent_id: rbac, doc: { name: box, type: "atom.rbac" } }, rootUser)).id;
      await k.create({ parent_id: boxRbac, doc: { name: alice, type: "atom.rbac.user", role_id: role } }, rootUser);

      const aliceSess = await makeSession(k, alice, "password");
      const bobSess = await makeSession(k, bob, "password");
      const { token: aliceTok } = await makeToken(k, alice, { label: "w24-tok", permissions: ["atom.get", "atom.list"], atoms: null, days: 1 });
      const mcpSessionId = await mcpInit(base, atom.port, aliceTok);

      const withHold = async (fn: (waitForQueued: (n: number) => Promise<void>) => Promise<void>) => {
        let release!: () => void;
        let started!: () => void;
        const startedP = new Promise<void>(r => { started = r; });
        const hold = listGate.run(alice, undefined, () => new Promise<void>(r => {
          started();
          release = r;
        }));
        await startedP;
        const waitForQueued = async (n: number) => {
          const deadline = Date.now() + 2000;
          while (listGate.queued(alice) < n && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 2));
          }
          expect(listGate.queued(alice)).toBe(n);
        };
        try {
          await fn(waitForQueued);
        } finally {
          release();
          await hold;
        }
      };

      const httpHeaders = (tok: string) => ({
        host: `localhost:${atom.port}`,
        cookie: `avioos-session-${atom.port}=${tok}`,
        "x-atom-passive": "1",
      });
      const mcpCall = (method: string, params: unknown, id = 2) =>
        fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            host: `localhost:${atom.port}`,
            authorization: `Bearer ${aliceTok}`,
            "mcp-session-id": mcpSessionId,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        });

      const fillOwner = async (waitForQueued: (n: number) => Promise<void>) => {
        const queued: Promise<void>[] = [];
        for (let i = 0; i < LIST_WAIT_MAX; i++) {
          queued.push(listGate.run(alice, undefined, async () => {}));
        }
        await waitForQueued(LIST_WAIT_MAX);
        return queued;
      };

      const assertBusy = async (res: Response, label: string) => {
        const body = await res.text();
        expect(res.status, `${label}: ${body}`).toBe(503);
        expect(res.headers.get("retry-after"), label).toBe("1");
        expect(JSON.parse(body), label).toEqual({ error: "store.busy" });
      };

      const cases: Array<{ name: string; req: () => Promise<Response>; checkOk: (r: Response) => Promise<void> }> = [
        {
          name: "GET /api/v1/atoms/:id/children",
          req: () => fetch(`${base}/api/v1/atoms/${box}/children`, { headers: httpHeaders(aliceSess.token) }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "GET /api/v1/roots",
          req: () => fetch(`${base}/api/v1/roots`, { headers: httpHeaders(aliceSess.token) }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "GET /api/v1/atoms/:id/subtree",
          req: () => fetch(`${base}/api/v1/atoms/${box}/subtree`, { headers: httpHeaders(aliceSess.token) }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "POST /api/v1/search",
          req: () => fetch(`${base}/api/v1/search`, {
            method: "POST",
            headers: {
              host: `localhost:${atom.port}`,
              authorization: `Bearer ${aliceTok}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ q: "W24Box" }),
          }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "GET /api/v1/me/shares",
          req: () => fetch(`${base}/api/v1/me/shares`, { headers: httpHeaders(aliceSess.token) }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "MCP atom_search",
          req: () => mcpCall("tools/call", { name: "atom_search", arguments: { q: "W24Box" } }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "MCP atom_list_roots",
          req: () => mcpCall("tools/call", { name: "atom_list_roots", arguments: {} }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "MCP atom_list_children",
          req: () => mcpCall("tools/call", { name: "atom_list_children", arguments: { id: box } }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "MCP tree",
          req: () => mcpCall("tools/call", { name: "tree", arguments: { id: box } }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "MCP grep",
          req: () => mcpCall("tools/call", { name: "grep", arguments: { pattern: "W24Box", id: box } }),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
        {
          name: "MCP resources/list",
          req: () => mcpCall("resources/list", {}),
          checkOk: async r => { expect(r.status).toBe(200); await r.text(); },
        },
      ];

      for (const c of cases) {
        let queued: Promise<void>[] = [];
        await withHold(async waitForQueued => {
          queued = await fillOwner(waitForQueued);
          const overflow = await c.req();
          await assertBusy(overflow, c.name);
          // Another user is unaffected while Alice's queue is full.
          const bobRes = await fetch(`${base}/api/v1/roots`, { headers: httpHeaders(bobSess.token) });
          expect(bobRes.status).toBe(200);
          await bobRes.text();
        });
        await Promise.all(queued);
        // Once drained, the same route succeeds normally.
        await c.checkOk(await c.req());
      }

      // Personal token cap (20 waiting) over HTTP and /mcp while owner session still gets 200.
      const tokMeta = await makeToken(k, alice, { label: "w24-cap-tok", permissions: ["atom.get", "atom.list"], atoms: null, days: 1 });
      const tokCapMcpSess = await mcpInit(base, atom.port, tokMeta.token);
      const tokSubKey = `token:${tokMeta.atom.id}`;
      const scopedMeta = await makeToken(k, alice, { label: "w24-places-tok", permissions: ["atom.get", "atom.list"], atoms: [box], days: 1 });
      const scopedMcpSess = await mcpInit(base, atom.port, scopedMeta.token);
      const scopedSubKey = `token:${scopedMeta.atom.id}`;
      let subQueued: Promise<void>[] = [];
      let scopedQueued: Promise<void>[] = [];
      let ownerReq: Promise<Response> | null = null;
      await withHold(async () => {
        subQueued = [];
        for (let i = 0; i < LIST_SUB_WAIT_MAX; i++) {
          subQueued.push(listGate.run(alice, undefined, async () => {}, { subKey: tokSubKey, subWaitMax: LIST_SUB_WAIT_MAX }));
        }
        const subDeadline = Date.now() + 2000;
        while (listGate.queued(alice, tokSubKey) < LIST_SUB_WAIT_MAX && Date.now() < subDeadline) {
          await new Promise(r => setTimeout(r, 2));
        }
        expect(listGate.queued(alice, tokSubKey)).toBe(LIST_SUB_WAIT_MAX);
        const httpOver = await fetch(`${base}/api/v1/roots`, {
          headers: { host: `localhost:${atom.port}`, authorization: `Bearer ${tokMeta.token}` },
        });
        await assertBusy(httpOver, "personal-token-http-21st");
        const mcpOver = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            host: `localhost:${atom.port}`,
            authorization: `Bearer ${tokMeta.token}`,
            "mcp-session-id": tokCapMcpSess,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "atom_list_roots", arguments: {} } }),
        });
        await assertBusy(mcpOver, "personal-token-mcp-21st");
        const treeOver = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            host: `localhost:${atom.port}`,
            authorization: `Bearer ${tokMeta.token}`,
            "mcp-session-id": tokCapMcpSess,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tree", arguments: { id: box } } }),
        });
        await assertBusy(treeOver, "personal-token-mcp-tree-21st");
        const grepOver = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            host: `localhost:${atom.port}`,
            authorization: `Bearer ${tokMeta.token}`,
            "mcp-session-id": tokCapMcpSess,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "grep", arguments: { id: box, pattern: "x" } } }),
        });
        await assertBusy(grepOver, "personal-token-mcp-grep-21st");
        // Owner session still fits in the remaining 80 slots and returns 200 once the hold releases.
        ownerReq = fetch(`${base}/api/v1/roots`, { headers: httpHeaders(aliceSess.token) });
        const ownerDeadline = Date.now() + 2000;
        while (listGate.queued(alice) < LIST_SUB_WAIT_MAX + 1 && Date.now() < ownerDeadline) {
          await new Promise(r => setTimeout(r, 2));
        }
        expect(listGate.queued(alice)).toBe(LIST_SUB_WAIT_MAX + 1);
        // Also check atom_list_roots with a token limited to places goes through the gate.
        scopedQueued = [];
        for (let i = 0; i < LIST_SUB_WAIT_MAX; i++) {
          scopedQueued.push(listGate.run(alice, undefined, async () => {}, { subKey: scopedSubKey, subWaitMax: LIST_SUB_WAIT_MAX }));
        }
        const scopedDeadline = Date.now() + 2000;
        while (listGate.queued(alice, scopedSubKey) < LIST_SUB_WAIT_MAX && Date.now() < scopedDeadline) {
          await new Promise(r => setTimeout(r, 2));
        }
        expect(listGate.queued(alice, scopedSubKey)).toBe(LIST_SUB_WAIT_MAX);
        const scopedOver = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            host: `localhost:${atom.port}`,
            authorization: `Bearer ${scopedMeta.token}`,
            "mcp-session-id": scopedMcpSess,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "atom_list_roots", arguments: {} } }),
        });
        await assertBusy(scopedOver, "scoped-token-atom_list_roots");
      });
      await Promise.all([...subQueued, ...scopedQueued]);
      const ownerRes = await ownerReq!;
      expect(ownerRes.status).toBe(200);
      await ownerRes.text();

      // Guest isolation by client address: filling one guest IP queue does not block another guest IP.
      const guestUser = (await k.byUrn("user/guest"))!.id;
      const ipA = "127.0.0.2";
      const ipB = "127.0.0.3";
      const keyA = `${guestUser}@${ipA}`;
      let releaseGuest!: () => void;
      let guestStarted!: () => void;
      const guestStartedP = new Promise<void>(r => { guestStarted = r; });
      const guestHold = listGate.run(keyA, undefined, () => new Promise<void>(r => {
        guestStarted();
        releaseGuest = r;
      }));
      await guestStartedP;
      const guestQueued: Promise<void>[] = [];
      for (let i = 0; i < LIST_WAIT_MAX; i++) {
        guestQueued.push(listGate.run(keyA, undefined, async () => {}));
      }
      const deadline = Date.now() + 2000;
      while (listGate.queued(keyA) < LIST_WAIT_MAX && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 2));
      }
      expect(listGate.queued(keyA)).toBe(LIST_WAIT_MAX);
      try {
        const guestARes = await fetch(`${base}/api/v1/roots`, {
          headers: { host: `localhost:${atom.port}`, "x-test-ip": ipA },
        });
        await assertBusy(guestARes, "guest-ipA");
        const guestBRes = await fetch(`${base}/api/v1/roots`, {
          headers: { host: `localhost:${atom.port}`, "x-test-ip": ipB },
        });
        expect(guestBRes.status).toBe(200);
        await guestBRes.text();
      } finally {
        releaseGuest();
        await guestHold;
        await Promise.all(guestQueued);
      }
    } finally {
      await atom.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("W24: ListingGate enforces waitMax=100, agent/token subWaitMax=20, and guest address keys", async () => {
    const gate = new ListingGate({ concurrency: 1, waitMax: LIST_WAIT_MAX, turnMs: 0 });
    let release!: () => void;
    const active = gate.run("cap-user", undefined, () => new Promise<string>(r => { release = () => r("active"); }));
    const waiters = Array.from({ length: LIST_WAIT_MAX }, (_, i) => gate.run("cap-user", undefined, async () => `w-${i}`));
    expect(gate.queued("cap-user")).toBe(LIST_WAIT_MAX);
    await expect(gate.run("cap-user", undefined, async () => "overflow")).rejects.toMatchObject({
      code: "store.busy",
      about: "1",
    });
    expect(await gate.run("other-user", undefined, async () => "ok")).toBe("ok");
    release();
    expect(await active).toBe("active");
    expect((await Promise.all(waiters)).length).toBe(LIST_WAIT_MAX);

    // An agent or personal token gets at most 20 of its owner's 100 waiting slots.
    let releaseOwner!: () => void;
    const ownerActive = gate.run("owner-1", undefined, () => new Promise<string>(r => { releaseOwner = () => r("done"); }));
    const agentWaiters = Array.from({ length: LIST_SUB_WAIT_MAX }, (_, i) =>
      gate.run("owner-1", undefined, async () => `a-${i}`, { subKey: "agent:ag1", subWaitMax: LIST_SUB_WAIT_MAX }),
    );
    expect(gate.queued("owner-1", "agent:ag1")).toBe(LIST_SUB_WAIT_MAX);
    await expect(
      gate.run("owner-1", undefined, async () => "a-over", { subKey: "agent:ag1", subWaitMax: LIST_SUB_WAIT_MAX }),
    ).rejects.toMatchObject({ code: "store.busy", about: "1" });
    // Owner's own session still has 80 waiting slots available.
    const ownerWaiter = gate.run("owner-1", undefined, async () => "owner-ok");
    expect(gate.queued("owner-1")).toBe(LIST_SUB_WAIT_MAX + 1);
    releaseOwner();
    await ownerActive;
    await Promise.all(agentWaiters);
    expect(await ownerWaiter).toBe("owner-ok");
    expect(gate.queued("owner-1", "agent:ag1")).toBe(0);

    // Guest keying keeps distinct client addresses separate; agents/tokens keep owner key with subWaitMax=20.
    const guestA = recordAsker({ user: "user/guest", how: "guest" });
    expect(listingGateParams(guestA)).toEqual({ key: "user/guest@guest" });

    const agentAsker = recordAsker({
      user: "user/alice",
      how: "token",
      agent: { id: "ag1", owner: "user/alice" },
      scope: { token: "tok-ag", permissions: ["atom.get"], atoms: null },
    });
    expect(listingGateParams(agentAsker)).toEqual({
      key: "user/alice",
      subKey: "agent:ag1",
      subWaitMax: LIST_SUB_WAIT_MAX,
    });
  });

  test("W24: ListingGate removes aborted waiters immediately and yields only after ~4 ms of work", async () => {
    const gate = new ListingGate({ concurrency: 1, waitMax: 2, turnMs: 4 });
    let releaseFirst!: () => void;
    const first = gate.run("u1", undefined, () => new Promise<string>(resolve => { releaseFirst = () => resolve("first"); }));

    const ac = new AbortController();
    let abortedRan = false;
    const abortedWaiter = gate.run(
      "u1",
      ac.signal,
      async () => {
        abortedRan = true;
        return "should-not-run";
      },
      { subKey: "agent:x", subWaitMax: 1 },
    );
    expect(gate.queued("u1")).toBe(1);
    expect(gate.queued("u1", "agent:x")).toBe(1);
    ac.abort();
    await expect(abortedWaiter).rejects.toBeInstanceOf(ListAborted);
    expect(gate.queued("u1")).toBe(0);
    expect(gate.queued("u1", "agent:x")).toBe(0);

    const w2 = gate.run("u1", undefined, async () => "second");
    const w3 = gate.run("u1", undefined, async () => "third");
    expect(gate.queued("u1")).toBe(2);

    releaseFirst();
    expect(await first).toBe("first");
    expect(await w2).toBe("second");
    expect(await w3).toBe("third");
    expect(abortedRan).toBe(false);
    expect(gate.queued("u1")).toBe(0);

    // Fast work (< 4 ms) hands off in a microtask without waiting for a timer tick.
    let timerFired = false;
    setTimeout(() => { timerFired = true; }, 0);
    const fastOrder: string[] = [];
    await Promise.all([
      gate.run("u2", undefined, async () => { fastOrder.push("a"); }),
      gate.run("u2", undefined, async () => { fastOrder.push("b"); }),
      gate.run("u2", undefined, async () => { fastOrder.push("c"); }),
    ]);
    expect(fastOrder).toEqual(["a", "b", "c"]);
    expect(timerFired).toBe(false);

    // Work >= 4 ms yields across a setTimeout(0) turn before running the next waiter.
    let yieldedBeforeSecond = false;
    const slow1 = gate.run("u3", undefined, async () => {
      const end = performance.now() + 6;
      while (performance.now() < end) {
        // burn ~6 ms so workedMs >= turnMs
      }
      setTimeout(() => { yieldedBeforeSecond = true; }, 0);
      return "slow1";
    });
    const slow2 = gate.run("u3", undefined, async () => {
      return yieldedBeforeSecond;
    });
    expect(await slow1).toBe("slow1");
    expect(await slow2).toBe(true);
  });

  test("W24: store concurrency helper, start() default, and concurrency: 3 gate wake all free slots after a yield", async () => {
    expect(listingGateConcurrency(false)).toBe(1);
    expect(listingGateConcurrency(true)).toBe(3);

    const sqlDir = mkdtempSync(join(tmpdir(), "atom-w24-sql-"));
    const sqlAtom = await start(testSettings({ AVIOOS_STORE: join(sqlDir, "db.sqlite"), AVIOOS_PORT: "0" }), log);
    try {
      expect(sqlAtom.listGate.concurrency).toBe(1);
    } finally {
      await sqlAtom.stop();
      rmSync(sqlDir, { recursive: true, force: true });
    }

    const gate = new ListingGate({ concurrency: 3, waitMax: 10, turnMs: 4 });
    // With concurrency: 3 and four runs held open, three start at once and one stays queued.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started = 0;
    const heldRuns = Array.from({ length: 4 }, () =>
      gate.run("u", undefined, async () => {
        started++;
        await held;
      }),
    );
    expect(started).toBe(3);
    expect(gate.queued("u")).toBe(1);
    release();
    await Promise.all(heldRuns);

    // Trigger a macrotask yield via one run that burns >= turnMs, then queue 6 runs in the same turn.
    let activeNow = 0;
    let maxActive = 0;
    await gate.run("pg-user", undefined, async () => {
      const end = performance.now() + 6;
      while (performance.now() < end) {
        // burn ~6 ms so workedMs >= turnMs
      }
    });
    const runs = Array.from({ length: 6 }, () =>
      gate.run("pg-user", undefined, async () => {
        activeNow++;
        if (activeNow > maxActive) maxActive = activeNow;
        await new Promise(r => setTimeout(r, 15));
        activeNow--;
      }),
    );
    await Promise.all(runs);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(maxActive).toBe(3);
  });

  test.skipIf(!process.env.AVIOOS_TEST_POSTGRES)("W24: start() on PostgreSQL selects listingGate concurrency 3", async () => {
    const { randomBytes } = await import("node:crypto");
    const { SQL } = await import("bun");
    const baseUrl = process.env.AVIOOS_TEST_POSTGRES!.trim();
    const dbName = `atom_w24_${randomBytes(6).toString("hex")}`;
    const admin = new SQL(baseUrl);
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
    } finally {
      await admin.close();
    }
    const u = new URL(baseUrl);
    u.pathname = `/${dbName}`;
    try {
      const pgAtom = await start(
        testSettings({
          AVIOOS_STORE: u.toString(),
          AVIOOS_PORT: "0",
          AVIOOS_KEY: Buffer.alloc(32, 7).toString("hex"),
          AVIOOS_UPDATES: "no",
        }),
        log,
      );
      try {
        expect(pgAtom.listGate.concurrency).toBe(3);
      } finally {
        await pgAtom.stop();
      }
    } finally {
      const cleanup = new SQL(baseUrl);
      try {
        await cleanup.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
        await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      } finally {
        await cleanup.close();
      }
    }
  }, 30_000);
});
