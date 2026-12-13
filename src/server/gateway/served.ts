// GW14: an address can be asked what it serves: a request of the API, for who may get the
// atom, which says what the address gives now, or why it gives nothing. It changes nothing
// and unpacks nothing: of an archive it says only what is known of it unpacked now.

import { AtomError, type Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { guest, may, type Asker } from "../asker";
import { readable, type AskerOf } from "../atoms";
import { answer, type Handler } from "../serve";
import { givenBy } from "./files";
import { ranBy } from "./flow";
import { isHostName } from "./names";
import { gatewayOf, OPEN } from "./places";
import { servesOf } from "./serves";
import type { Flows } from "../flows/pool";
import type { Unpacked } from "./unpacked";
import { deepest, hostNamed, partsOf } from "./walk";

/** `at` is a name and a path: `docs.example.com/guide/start`. */
function placeOf(at: string | null): { name: string; parts: string[] } {
  const slash = at === null ? -1 : at.indexOf("/");
  const name = at === null ? "" : slash === -1 ? at : at.slice(0, slash);
  const path = at === null || slash === -1 ? "/" : at.slice(slash);
  // The path as a request's would reach Atom: `.` and `..` taken out, a `\` a `/`; what follows a `?` or a `#` is none of it.
  const whole = `http://${name}${path}`;
  if (!isHostName(name) || !URL.canParse(whole)) throw new AtomError("input.invalid", "at: a name and a path");
  return { name, parts: partsOf(new URL(whole).pathname) };
}

/** `GET /api/v1/gateway/served?at=<host and path>`. */
export function served(kernel: Kernel, askerOf: AskerOf, unpacked: Unpacked, flows: Flows): Handler {
  return req => {
    const asker = askerOf(req);
    const place = placeOf(new URL(req.url).searchParams.get("at"));
    return kernel.reading(() => answer(saidOf(kernel, asker, unpacked, flows, place)));
  };
}

/**
 * The deepest atom on the way that says `serves` and that the one who asks may get; one that
 * may not be got is passed over as if it were not there. As many are asked as of a request
 * under a host (GW4), and as much of what is not there as of what may not be got.
 */
function saidOf(kernel: Kernel, asker: Asker, unpacked: Unpacked, flows: Flows, place: { name: string; parts: string[] }): Record<string, unknown> {
  const got = (atom: Atom): boolean => readable(kernel, asker, atom) !== null;
  const gateway = gatewayOf(kernel);
  const found = gateway === null ? null : deepest(kernel, gateway, hostNamed(kernel, place.name), place.parts, got);
  if (found === null) throw new AtomError("address.unknown");
  const { atom, serves } = found;
  const said = { address: { id: atom.id }, serves: serves.kind, open: { guest: kernel.can(guest(kernel).user, OPEN, atom.id) } };
  if (serves.kind === "redirect") return { ...said, to: serves.to, status: serves.status };
  // The version it gives is said to who may get the entry (G11).
  const registry = kernel.byUrn("registry");
  const scope = registry === null ? null : kernel.child(registry.id, serves.scope);
  const entry = scope === null ? null : kernel.child(scope.id, serves.name);
  const gets = entry !== null && may(kernel, asker, "atom.get", entry.id);
  if (serves.kind === "flow") {
    // F13: the version that runs now and the flow, or why nothing runs; it starts nothing.
    const ran = ranBy(kernel, atom, serves);
    // Why is said to who may get the entry: it tells of the entry's versions and of what was let run of them.
    if ("nothing" in ran) return { ...said, nothing: gets ? ran.nothing : "entry" };
    // F11: a file whose process is not started again yet, for as long as that holds.
    if (flows.held(ran)) return { ...said, nothing: gets ? "unloadable" : "entry" };
    return gets ? { ...said, version: ran.version, flow: ran.flow } : said;
  }
  const given = givenBy(kernel, atom, serves);
  if ("nothing" in given) return { ...said, nothing: given.nothing };
  if (!gets) return said;
  // A folder that is none of the archive: known where the archive is unpacked now, as it is once a file of it was asked for.
  const opened = unpacked.peek(given.digest);
  const missing = opened !== null && serves.folder.length > 0 && !opened.folders.has(serves.folder.join("/"));
  return { ...said, version: given.version, ...(missing ? { nothing: "folder" } : {}) };
}
