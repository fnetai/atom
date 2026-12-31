// DI9: verifies `useSystemUpdateState` subscribes to `cachedStatus` and `cachedUpdate` signals on
// the very first render for a user so views update as soon as `/api/v1/system/update` resolves.

import { describe, expect, test } from "bun:test";
import { installShellGlobals } from "./testing/shell-globals";

const STATE_MOD = "../shell/state";
const UPDATE_DATA_MOD = "../shell/update-data";
const ANNOUNCE_MOD = "../shell/announce";

describe("useSystemUpdateState signal subscription (DI9)", () => {
  test("subscribes on the first render for a user so the update row appears by itself", async () => {
    const rafs: Array<() => void> = [];
    const node = (): Record<string, unknown> => ({
      childNodes: [],
      firstChild: null,
      nodeType: 1,
      localName: "div",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      insertBefore() {},
      removeChild() {},
      contains: () => false,
      addEventListener() {},
    });
    const restoreGlobals = installShellGlobals({
      document: {
        createElement: node,
        createElementNS: node,
        createTextNode: node,
        documentElement: node(),
        addEventListener() {},
      },
      window: {
        requestAnimationFrame: (cb: () => void) => {
          rafs.push(cb);
          return rafs.length;
        },
        cancelAnimationFrame: () => {},
      },
    });
    const origFetch = globalThis.fetch;
    const g = globalThis as { requestAnimationFrame?: (cb: () => void) => number; cancelAnimationFrame?: () => void };
    const origRaf = g.requestAnimationFrame;
    const origCaf = g.cancelAnimationFrame;
    g.requestAnimationFrame = cb => {
      rafs.push(cb);
      return rafs.length;
    };
    g.cancelAnimationFrame = () => {};
    const preactPath: string = "preact";
    const { h, render } = (await import(preactPath)) as {
      h: (part: () => null, props: null) => unknown;
      render: (what: unknown, root: unknown) => void;
    };
    const state = (await import(STATE_MOD)) as {
      me: { value: { id: string; name: string; directory: string | null; admin: boolean } | null };
    };
    const announce = (await import(ANNOUNCE_MOD)) as { forgetShellNotices: () => void };
    const updateData = (await import(UPDATE_DATA_MOD)) as {
      useSystemUpdateState: (enabled?: boolean) => {
        status: string;
        data: { available?: { version: string } | null } | null;
      };
    };

    let resolveFetch!: (res: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>(res => {
        resolveFetch = res;
      })) as unknown as typeof fetch;

    const seen: Array<{ status: string; version: string | null }> = [];
    const root = node();
    try {
      announce.forgetShellNotices();
      state.me.value = { id: "admin-sub-1", name: "Ada", directory: "dir-1", admin: true };
      render(
        h(() => {
          const st = updateData.useSystemUpdateState(true);
          seen.push({ status: st.status, version: st.data?.available?.version ?? null });
          return null;
        }, null),
        root,
      );
      // Flush Preact effects so fetchSystemUpdate starts.
      for (let i = 0; i < 4 && !resolveFetch; i++) {
        while (rafs.length > 0) rafs.shift()!();
        await new Promise(r => setTimeout(r, 5));
      }
      expect(seen[0]).toEqual({ status: "loading", version: null });
      expect(typeof resolveFetch).toBe("function");

      resolveFetch(
        new Response(
          JSON.stringify({
            current: "0.4.0",
            can_update: true,
            available: { version: "0.5.0", channel: "stable", changes: "notes" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await new Promise(r => setTimeout(r, 20));
      while (rafs.length > 0) rafs.shift()!();

      expect(seen.at(-1)).toEqual({ status: "loaded", version: "0.5.0" });
    } finally {
      render(null, root);
      while (rafs.length > 0) rafs.shift()!();
      globalThis.fetch = origFetch;
      if (origRaf === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = origRaf;
      if (origCaf === undefined) delete g.cancelAnimationFrame;
      else g.cancelAnimationFrame = origCaf;
      announce.forgetShellNotices();
      state.me.value = null;
      restoreGlobals();
    }
  });
});
