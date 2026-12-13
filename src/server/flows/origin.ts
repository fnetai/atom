// F8: a browser's request from elsewhere is refused. A request to an address that runs a
// flow, which says where it comes from, has to come from the host it asks: read as W11
// reads a change with a session, `Origin` first, but of every request and against the host
// that is asked.

const PORTS: Record<string, string> = { "http:": "80", "https:": "443" };

/**
 * Whether the request says that it comes from elsewhere than the host it asks. `Origin`,
 * where it says one, names the name and the port the request itself names (`Host`), a port
 * left off being its scheme's own; its scheme is `https` where Atom holds a certificate
 * itself (`tls`), and is not compared elsewhere; one that names no origin (`null`) is none
 * of the host's. Where it says no `Origin`, `Sec-Fetch-Site` is `same-origin` or `none`. A
 * request that says neither is taken for a program's.
 */
export function fromElsewhere(req: Request, tls: boolean): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) {
    const site = req.headers.get("sec-fetch-site");
    return site !== null && site !== "same-origin" && site !== "none";
  }
  if (!URL.canParse(origin)) return true;
  const from = new URL(origin);
  const own = PORTS[from.protocol];
  // An origin is a scheme, a name and a port, and nothing after them.
  if (own === undefined || origin !== from.origin) return true;
  if (tls && from.protocol !== "https:") return true;
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const colon = host.lastIndexOf(":");
  const ported = colon !== -1 && /^\d+$/.test(host.slice(colon + 1));
  const name = ported ? host.slice(0, colon) : host;
  const port = ported ? String(Number(host.slice(colon + 1))) : own;
  return from.hostname !== name || (from.port === "" ? own : from.port) !== port;
}
