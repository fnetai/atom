// GW17: whether a name is one the gateway may answer (GW2): a name the start settings let, and
// none of Atom's own. It tells what a request under that name would: one under a name the
// settings do not let is `421 request.misdirected` (GW3), so it is asked of anyone.

import { AtomError } from "../../../contract/model";
import type { AskerOf } from "../atoms";
import { answer, type Handler } from "../serve";
import { isHostName, type Names } from "./names";

/** `GET /api/v1/gateway/lets?name=<name>`: `{ name, lets }`. */
export function lets(names: Names, askerOf: AskerOf): Handler {
  return async req => {
    // W10: who asks is found first: a token that ended or is unknown is answered so.
    await askerOf(req);
    const name = new URL(req.url).searchParams.get("name");
    if (name === null || !isHostName(name)) throw new AtomError("input.invalid", "name: a name as GW2 says one, in lower case and without a port");
    return answer({ name, lets: names.lets(name) });
  };
}
