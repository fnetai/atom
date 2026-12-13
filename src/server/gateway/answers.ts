// GW3, GW15: what a request that comes under a host of the gateway is answered, in order:
// who asks (GW7), the address that serves for the one who asks (GW4), and what it serves: a
// redirect (GW13), or a file of a version, read out of its archive (GW9 to GW12).

import { AtomError, type Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { failure, type Hosting } from "../serve";
import { givenBy, namedBy, type Given } from "./files";
import type { Names } from "./names";
import { gatewayOf } from "./places";
import { goesTo, redirected } from "./redirect";
import { sent } from "./sent";
import type { Files } from "./serves";
import type { Unpacked } from "./unpacked";
import { hostNamed, partsOf, servingOf } from "./walk";

export interface Answering {
  kernel: Kernel;
  /** GW2: the names the start settings let. */
  names: Names;
  /** GW7: who asks on a host: the user of a token, else the guest. */
  asking: (req: Request) => Asker;
  /** GW12: the archives, unpacked. */
  unpacked: Unpacked;
}

/** The files an address gives now, found in one reading of the store; the file itself is read after it. */
interface Giving {
  atom: Atom;
  serves: Files;
  given: Given;
  left: string[];
  covered: boolean;
}

const unknown = () => new AtomError("address.unknown");

/** GW3: the gateway as the server asks it. */
export function hostingOf(at: Answering): Hosting {
  return {
    lets: name => at.names.lets(name),
    answer(req, name) {
      // GW7, W10: who asks is found first; a token that ended or is unknown is answered so.
      const asker = at.asking(req);
      if (!URL.canParse(req.url)) throw unknown();
      // The path only: the rest of `req.url` is made of the `Host` the request sent.
      const url = new URL(req.url);
      const found = at.kernel.reading(() => answered(at.kernel, asker, req, name, url));
      // GW12: an archive is unpacked while the store is not held.
      return found instanceof Response ? found : file(at, asker, req, url, found);
    },
  };
}

/** GW15: the address that serves for the one who asks; a redirect is answered there, and of files, which archive they are of now. */
function answered(kernel: Kernel, asker: Asker, req: Request, name: string, url: URL): Response | Giving {
  // A name without a host is asked as much as a host that may not be opened.
  const gateway = gatewayOf(kernel);
  const serving = gateway === null ? null : servingOf(kernel, asker, gateway, hostNamed(kernel, name), partsOf(url.pathname));
  if (serving === null) throw unknown();
  const { atom, serves, left, covered } = serving;
  if (serves.kind === "redirect") {
    const location = goesTo(serves, name, left, url.search);
    if (location === null) throw unknown();
    return redirected(serves, location);
  }
  // F1: an address that runs a flow is written and asked about (`served`); running it is not built yet, and it answers nothing.
  if (serves.kind === "flow") throw unknown();
  // GW10: files are answered to `GET` and `HEAD`, asked after who may: a method tells nothing of an address that may not be opened.
  if (req.method !== "GET" && req.method !== "HEAD") return failure("method.unknown", { Allow: "GET, HEAD" });
  // GW9, GW10: what it gives now.
  const given = givenBy(kernel, atom, serves);
  if ("nothing" in given) throw unknown();
  return { atom, serves, given, left, covered };
}

/** GW10 to GW12: the file a path names in the archive, answered from where it lies. */
async function file(at: Answering, asker: Asker, req: Request, url: URL, giving: Giving): Promise<Response> {
  let opened;
  try {
    opened = await at.unpacked.of(giving.given.digest, giving.serves.scope);
  } catch (error) {
    // GW12: no more can be unpacked now, or the disk has not the room: each an answer, and not a fault of Atom's to log.
    if (error instanceof AtomError && error.code === "files.busy") return failure("files.busy", { "Retry-After": error.about ?? "1" });
    if (error instanceof AtomError && error.code === "files.no_space") return failure("files.no_space");
    throw error;
  }
  const named = namedBy(opened, giving.serves, giving.left, giving.covered);
  if (named === null) throw unknown();
  // A folder asked without its `/`: the same path with it, so that what a page names beside itself is found.
  if ("slash" in named) return new Response(null, { status: 308, headers: { Location: `${url.pathname}/${url.search}`, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" } });
  return sent(req, asker, giving.atom, giving.given, opened, named.file);
}
