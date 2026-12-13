// GW3, GW15: what a request that comes under a host of the gateway is answered, in order:
// who asks (GW7), the address that serves for the one who asks (GW4), and what it serves.

import { AtomError } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import type { Hosting } from "../serve";
import type { Names } from "./names";
import { goesTo, redirected } from "./redirect";
import { gatewayOf } from "./places";
import { hostNamed, partsOf, servingOf, unopened } from "./walk";

export interface Answering {
  kernel: Kernel;
  /** GW2: the names the start settings let. */
  names: Names;
  /** GW7: who asks on a host: the user of a token, else the guest. */
  asking: (req: Request) => Asker;
}

const unknown = () => new AtomError("address.unknown");

/** GW3: the gateway as the server asks it. */
export function hostingOf(at: Answering): Hosting {
  return {
    lets: name => at.names.lets(name),
    answer(req, name) {
      // GW7, W10: who asks is found first; a token that ended or is unknown is answered so.
      const asker = at.asking(req);
      return at.kernel.reading(() => answered(at.kernel, asker, req, name));
    },
  };
}

/** GW15: the address that serves for the one who asks, and then what it serves. */
function answered(kernel: Kernel, asker: Asker, req: Request, name: string): Response {
  // The path only: the rest of `req.url` is made of the `Host` the request sent.
  if (!URL.canParse(req.url)) throw unknown();
  const url = new URL(req.url);
  const host = hostNamed(kernel, name);
  // A name without a host is asked as a host that may not be opened: one permission, of `gateway`.
  const gateway = gatewayOf(kernel);
  if (host === null && gateway !== null) unopened(kernel, asker, gateway);
  const serving = host === null ? null : servingOf(kernel, asker, host, partsOf(url.pathname));
  if (serving === null) throw unknown();
  if (serving.serves.kind === "redirect") {
    const location = goesTo(serving.serves, name, serving.left, url.search);
    if (location === null) throw unknown();
    return redirected(serving.serves, location);
  }
  // GW10 to GW12: the files of a version are not answered yet.
  throw unknown();
}
