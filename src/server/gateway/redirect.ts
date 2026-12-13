// GW13: a redirect. Where it goes is the choice of who wrote the address, and nothing of
// the request but what is left of its path, and its query, is in it.

import type { Redirect } from "./serves";

/**
 * Where a request is sent, or null where it would lead away from where `to` names. With
 * `rest`, what is left of the path is added as the platform gives it, its percent-encoding
 * kept and the `/` it begins with left off, then the query. `name` is the host the request
 * came under, for a `to` that is a path.
 */
export function goesTo(serves: Redirect, name: string, left: readonly string[], search: string): string | null {
  if (!serves.rest) return serves.to;
  const rest = left.join("/");
  // What is left begins with a second `/`: `//evil.example` would name another host.
  if (rest.startsWith("/")) return null;
  const location = serves.to + rest + search;
  // Read as an address, it is of the host `to` names and below the path `to` names.
  const base = `http://${name}/`;
  if (!URL.canParse(location, base)) return null;
  const target = new URL(location, base);
  const anchor = new URL(serves.to, base);
  return target.origin === anchor.origin && target.pathname.startsWith(anchor.pathname) ? location : null;
}

/** GW13: the answer: the status with `Location`, without a body, to any method. */
export function redirected(serves: Redirect, location: string): Response {
  return new Response(null, { status: serves.status, headers: { Location: location, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" } });
}
