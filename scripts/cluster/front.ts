// Local reverse-proxy front strictly for the 3-replica rehearsal fixture (`scripts/cluster/`).
// Round-robins incoming requests across ready Atom replicas and appends `X-Forwarded-For` /
// `X-Forwarded-Proto` so `AVIOOS_FRONT` CIDR trust and `A39`/`A41`/`A43` boundaries are exercised.

import type { Server } from "bun";

export interface FrontTarget {
  readonly id: string;
  readonly port: number;
  active: boolean;
}

export interface StartedFront {
  readonly port: number;
  readonly url: string;
  readonly targets: FrontTarget[];
  readonly hitsByTarget: Map<string, number>;
  stop(): Promise<void>;
}

export function startLocalFront(
  targets: Array<{ id: string; port: number }>,
  opts: { defaultClientIp?: string; forwardedProto?: "http" | "https" } = {},
): StartedFront {
  const list: FrontTarget[] = targets.map(t => ({ ...t, active: true }));
  const hitsByTarget = new Map<string, number>(list.map(t => [t.id, 0]));
  const defaultClientIp = opts.defaultClientIp ?? "203.0.113.10";
  const proto = opts.forwardedProto ?? "https";
  let cursor = 0;

  const server: Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const ready = list.filter(t => t.active);
      if (ready.length === 0) {
        return new Response(JSON.stringify({ error: "server.unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      const chosen = ready[cursor++ % ready.length]!;
      hitsByTarget.set(chosen.id, (hitsByTarget.get(chosen.id) ?? 0) + 1);

      const incoming = new URL(req.url);
      const upstreamUrl = `http://127.0.0.1:${chosen.port}${incoming.pathname}${incoming.search}`;

      const headers = new Headers(req.headers);
      const existingXff = headers.get("x-forwarded-for");
      const clientIp = headers.get("x-rehearsal-client-ip") ?? defaultClientIp;
      headers.delete("x-rehearsal-client-ip");
      headers.set("x-forwarded-for", existingXff ? `${existingXff}, ${clientIp}` : clientIp);
      headers.set("x-forwarded-proto", proto);

      const method = req.method;
      const body = method === "GET" || method === "HEAD" ? undefined : await req.arrayBuffer();
      const upstream = await fetch(upstreamUrl, {
        method,
        headers,
        body,
        redirect: "manual",
      });

      const outHeaders = new Headers(upstream.headers);
      outHeaders.set("x-rehearsal-replica", chosen.id);
      return new Response(upstream.body, {
        status: upstream.status,
        headers: outHeaders,
      });
    },
  });

  const port = server.port!;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    targets: list,
    hitsByTarget,
    async stop() {
      await server.stop(true);
    },
  };
}
