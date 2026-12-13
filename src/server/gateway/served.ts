// GW14: an address can be asked what it serves: a request of the API, for who may get the
// atom, which says what the address gives now, or why it gives nothing. It changes nothing
// and unpacks nothing.

import { AtomError } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { guest, may, type Asker } from "../asker";
import { readable, type AskerOf } from "../atoms";
import { answer, type Handler } from "../serve";
import { givenBy } from "./files";
import { isHostName } from "./names";
import { OPEN } from "./places";
import { servesOf } from "./serves";
import { hostNamed, partsOf, wayOf } from "./walk";

/** `at` is a name and a path: `docs.example.com/guide/start`. */
function placeOf(at: string | null): { name: string; parts: string[] } {
  const slash = at === null ? -1 : at.indexOf("/");
  const name = at === null ? "" : slash === -1 ? at : at.slice(0, slash);
  const path = at === null || slash === -1 ? "/" : at.slice(slash);
  // The path as a request's would reach Atom: `.` and `..` taken out, a `\` a `/`.
  const base = "http://atom.invalid";
  if (!isHostName(name) || !URL.canParse(path, base)) throw new AtomError("input.invalid", "at: a name and a path");
  const url = new URL(path, base);
  if (url.origin !== base) throw new AtomError("input.invalid", "at: a name and a path");
  return { name, parts: partsOf(url.pathname) };
}

/** `GET /api/v1/gateway/served?at=<host and path>`. */
export function served(kernel: Kernel, askerOf: AskerOf): Handler {
  return req => {
    const asker = askerOf(req);
    const place = placeOf(new URL(req.url).searchParams.get("at"));
    return kernel.reading(() => answer(saidOf(kernel, asker, place)));
  };
}

/** The deepest atom on the way that says `serves` and that the one who asks may get; one that may not be got is passed over as if it were not there. */
function saidOf(kernel: Kernel, asker: Asker, place: { name: string; parts: string[] }): Record<string, unknown> {
  const host = hostNamed(kernel, place.name);
  const way = host === null ? [] : wayOf(kernel, host, place.parts).way;
  for (let depth = way.length - 1; depth >= 0; depth--) {
    const atom = way[depth]!;
    const serves = servesOf(atom.doc);
    if (serves === null || readable(kernel, asker, atom) === null) continue;
    const said = { address: { id: atom.id }, serves: serves.kind, open: { guest: kernel.can(guest(kernel).user, OPEN, atom.id) } };
    if (serves.kind === "redirect") return { ...said, to: serves.to, status: serves.status };
    const given = givenBy(kernel, atom, serves);
    if ("nothing" in given) return { ...said, nothing: given.nothing };
    // The version it gives is said to who may get the entry (G11).
    const registry = kernel.byUrn("registry");
    const scope = registry === null ? null : kernel.child(registry.id, serves.scope);
    const entry = scope === null ? null : kernel.child(scope.id, serves.name);
    return entry !== null && may(kernel, asker, "atom.get", entry.id) ? { ...said, version: given.version } : said;
  }
  throw new AtomError("address.unknown");
}
