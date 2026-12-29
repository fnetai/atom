// GW3, GW15, F13: what a request that comes under a host of the gateway is answered, in
// order: who asks (GW7), the address that serves for the one who asks (GW4), and what it
// serves: a redirect (GW13), a file of a version, read out of its archive (GW9 to GW12), or
// a flow of a version, run in the process of its file (F7 to F12).

import { keepHeldCall, parseHeldMeta } from "../agents/held";
import { matchesHold } from "../agents/holds";
import type { AgentReads } from "../agents/reads";
import { AtomError, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { type Asker, askedBy, writingAs } from "../asker";
import { answerTo } from "../flows/answer";
import { fromElsewhere } from "../flows/origin";
import type { Flows, Outcome } from "../flows/pool";
import { unkept, waiting } from "../runs/answer";
import { stillStands } from "../store/standing";
import type { Runs, Unkept } from "../runs/open";
import { askConfigOf } from "../runs/roles";
import { paramsOf, pathOf, queryOf } from "../flows/request";
import { answer, failure, waitSeconds, type Hosting } from "../serve";
import { givenBy, namedBy, type Given } from "./files";
import { ranBy, type Ran } from "./flow";
import { isHostName, type Names } from "./names";
import { gatewayOf } from "./places";
import { goesTo, redirected } from "./redirect";
import { sent } from "./sent";
import type { Files, Flow } from "./serves";
import type { Unpacked } from "./unpacked";
import { hostNamed, partsOf, servingOf } from "./walk";

export interface Answering {
  kernel: Kernel;
  /** GW2: the names the start settings let. */
  names: Names;
  /** GW7: who asks on a host: the user of a token, else the guest. */
  asking: (req: Request) => Asker | Promise<Asker>;
  /** GW12: the archives, unpacked. */
  unpacked: Unpacked;
  /** F5: the processes of the flows Atom runs. */
  flows: Flows;
  /** RN3: the runs that wait: a request whose leg waits is kept as one. */
  runs: Runs;
  /** F10: how long a run may take, in seconds. */
  flowSeconds: number;
  /** F8: whether Atom holds a certificate itself (A40). */
  tls: boolean;
  /** Optional clock for deterministic held-call timestamps. */
  now?: () => number;
  /** AG13: approximate daily agent read counter. */
  agentReads?: AgentReads;
}

/**
 * F10: how long a connection is kept for a run: its time, and what unpacking the file and
 * loading it may take before (ten seconds to load, F6). Together never more than the 255
 * seconds the server keeps one for at most: a run's time is at most 240 (F14).
 */
export const BEFORE_A_RUN_SECONDS = 15;

/** The flow an address runs now, found in one reading of the store; it is run after it. */
export interface RunningFlow {
  /** The address that serves it. */
  atom: Id;
  serves: Flow;
  ran: Ran;
  /** What is left of the path, as it reads. */
  path: string[];
}

export interface FlowExecutorContext {
  kernel: Kernel;
  names: Names;
  flows: Flows;
  runs: Runs;
  flowSeconds: number;
}

export type GatewayFlowExecution =
  | { kind: "outcome"; outcome: Exclude<Outcome, { kind: "wait" }> }
  | { kind: "waiting"; runId: Id; waits: { for?: string[]; until?: string }; tell?: string }
  | { kind: "unkept"; why: Unkept };

/**
 * GW2, GW4, GW7, F1, F4, MC5: internal gateway flow resolver shared with MCP `flow_run`.
 * Never invokes browser `F8` `fromElsewhere` or synthesizes an HTTP `Request`.
 * Refuses non-flow addresses (`files`, `redirect`), disallowed hosts, and unopenable addresses
 * identically with `AtomError("address.unknown")`.
 */
export async function resolveGatewayFlow(
  kernel: KernelReader,
  names: Names,
  asker: Asker,
  host: string,
  pathname: string,
  method: string,
): Promise<RunningFlow | { refusal: "method.unknown"; allow: string }> {
  if (!isHostName(host) || !names.lets(host)) throw unknown();
  const gateway = await gatewayOf(kernel);
  const serving = gateway === null ? null : await servingOf(kernel, asker, gateway, await hostNamed(kernel, host), partsOf(pathname));
  if (serving === null) throw unknown();
  const { atom, serves, left, covered } = serving;
  if (serves.kind !== "flow") throw unknown();
  if (!(serves.methods as readonly string[]).includes(method)) {
    return { refusal: "method.unknown", allow: serves.methods.join(", ") };
  }
  const path = covered ? null : pathOf(left);
  if (path === null) throw unknown();
  const ran = await ranBy(kernel, atom, serves);
  if ("nothing" in ran) throw unknown();
  return { atom: atom.id, serves, ran, path };
}

/**
 * F4, F6, F7, F10, RN1–RN5, MC5: executes an already-resolved gateway flow directly via `flows.run`,
 * holding the connection for `flowSeconds + 15` and recording waiting runs under `asker.user`.
 */
export async function runGatewayFlow(
  ctx: FlowExecutorContext,
  asker: Asker,
  host: string,
  pathname: string,
  method: string,
  running: RunningFlow,
  query: Record<string, string>,
  params: JsonObject,
  hold: (seconds: number) => void,
): Promise<GatewayFlowExecution> {
  const { serves, ran, path } = running;
  hold(ctx.flowSeconds + BEFORE_A_RUN_SECONDS);
  const still = async (): Promise<boolean> => {
    try {
      const again = await ctx.kernel.reading(tx => resolveGatewayFlow(tx, ctx.names, asker, host, pathname, method));
      return (
        !("refusal" in again) &&
        again.atom === running.atom &&
        (["digest", "file", "flow", "version", "entry"] as const).every(key => again.ran[key] === ran[key])
      );
    } catch {
      return false;
    }
  };
  const request = { method, path, query };
  const first = ctx.runs.first();
  const ask = await ctx.kernel.reading(async tx => {
    // A28: the body took its time: who asks still stands, or nothing is run.
    await stillStands(tx, asker);
    return askConfigOf(tx, ran.entry, ran.version);
  });
  const outcome = await ctx.flows.run(
    {
      digest: ran.digest,
      file: ran.file,
      scope: serves.scope,
      entry: ran.entry,
      version: ran.version,
      allowedBy: ran.allowedBy,
      first: { kind: "address", id: running.atom },
      still,
    },
    { flow: ran.flow, params, request, run: first.run, ends: first.ends, ask },
  );
  if (outcome.kind !== "wait") {
    return { kind: "outcome", outcome };
  }
  const why = await ctx.runs.keep(
    {
      first,
      source: running.atom,
      how: "address",
      ran,
      scope: serves.scope,
      params,
      request,
      by: askedBy(asker),
      ...(asker.agent?.allowed_by !== undefined ? { allowedAgent: asker.agent.id } : {}),
      still,
    },
    outcome,
  );
  if (why !== null) return { kind: "unkept", why };
  return {
    kind: "waiting",
    runId: first.run.id,
    waits: {
      ...(outcome.for === undefined ? {} : { for: outcome.for }),
      ...(outcome.until === undefined ? {} : { until: outcome.until }),
    },
    ...(outcome.tell === undefined ? {} : { tell: outcome.tell }),
  };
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
    async answer(req, name, hold) {
      // GW7, W10: who asks is found first; a token that ended or is unknown is answered so.
      const asker = await at.asking(req);
      if (!URL.canParse(req.url)) throw unknown();
      // The path only: the rest of `req.url` is made of the `Host` the request sent.
      const url = new URL(req.url);
      const found = await at.kernel.reading(tx => answered(tx, at, asker, req, name, url));
      if (found instanceof Response) {
        if (found.status >= 300 && found.status < 400) at.agentReads?.record(asker);
        return found;
      }
      // GW12: an archive is unpacked, and a flow run, while the store is not held.
      if (!("ran" in found)) return file(at, asker, req, url, found);
      // F7: parse query and body before holding so invalid/oversized inputs fail before anything is held.
      const query = queryOf(url.search);
      const params = await paramsOf(req);
      // AG7, AG8, AG9: an agent's run that its hold rules match is kept in one transaction and answered `202` waiting, after F13's own refusals.
      let running = found;
      if (asker.agent !== undefined && asker.agent.allowed_by === undefined) {
        const now = (at.now ?? (() => Date.now()))();
        const meta = parseHeldMeta(undefined, req.headers, now);
        const checked = await writingAs(at.kernel, asker, async tx => {
          const again = await answered(tx, at, asker, req, name, url);
          if (again instanceof Response) return { kind: "response" as const, res: again };
          if (!("ran" in again)) return { kind: "file" as const, giving: again };
          const entryName = `${again.serves.scope}/${again.serves.name}`;
          if ((await matchesHold(tx, asker, { action: "run", entry: entryName })) === null) {
            return { kind: "run" as const, running: again };
          }
          const addr = await tx.get(again.atom);
          if (addr === null) throw unknown();
          const notice = await keepHeldCall(
            tx,
            asker,
            {
              door: "gateway",
              action: "run",
              args: { host: name, pathname: url.pathname, method: req.method, query, params },
              snapshot: {
                address_id: again.atom,
                address_revision: addr.revision,
                entry_id: again.ran.entry,
                entry_name: entryName,
                scope: again.serves.scope,
                version: again.ran.version,
                digest: again.ran.digest,
                file: again.ran.file,
                flow: again.ran.flow,
              },
              meta,
            },
            now,
          );
          return { kind: "held" as const, notice };
        });
        if (checked.kind === "held") return answer(checked.notice, 202);
        if (checked.kind === "response") return checked.res;
        if (checked.kind === "file") return file(at, asker, req, url, checked.giving);
        running = checked.running;
      }
      // F4, F6: asked again as it was asked at first, of the store as it is then: the same address serving the same flow of the same version, for the one who asks.
      const still = async (): Promise<boolean> => {
        try {
          const again = await at.kernel.reading(tx => answered(tx, at, asker, req, name, url));
          return !(again instanceof Response) && "ran" in again && again.atom === running.atom && (["digest", "file", "flow", "version", "entry"] as const).every(key => again.ran[key] === running.ran[key]);
        } catch {
          return false;
        }
      };
      return run(at, asker, req, url, running, hold, still, query, params);
    },
  };
}

/** GW15: the address that serves for the one who asks; a redirect is answered there, and of files, which archive they are of now. */
async function answered(kernel: KernelReader, at: Answering, asker: Asker, req: Request, name: string, url: URL): Promise<Response | Giving | RunningFlow> {
  // A name without a host is asked as much as a host that may not be opened.
  const gateway = await gatewayOf(kernel);
  const serving = gateway === null ? null : await servingOf(kernel, asker, gateway, await hostNamed(kernel, name), partsOf(url.pathname));
  if (serving === null) throw unknown();
  const { atom, serves, left, covered } = serving;
  if (serves.kind === "redirect") {
    const location = goesTo(serves, name, left, url.search);
    if (location === null) throw unknown();
    return redirected(serves, location);
  }
  if (serves.kind === "flow") {
    // F13: where the request comes from, before anything is run; then the method.
    if (fromElsewhere(req, at.tls)) return failure("request.forged");
    if (!(serves.methods as readonly string[]).includes(req.method)) return failure("method.unknown", { Allow: serves.methods.join(", ") });
    // What is left of the path: parts as GW5 says them, and none that an address below covers.
    const path = covered ? null : pathOf(left);
    if (path === null) throw unknown();
    // F1, F4: who answers for the address, and the version that may run.
    const ran = await ranBy(kernel, atom, serves);
    if ("nothing" in ran) throw unknown();
    return { atom: atom.id, serves, ran, path };
  }
  // GW10: files are answered to `GET` and `HEAD`, asked after who may: a method tells nothing of an address that may not be opened.
  if (req.method !== "GET" && req.method !== "HEAD") return failure("method.unknown", { Allow: "GET, HEAD" });
  // GW9, GW10: what it gives now.
  const given = await givenBy(kernel, atom, serves);
  if ("nothing" in given) throw unknown();
  return { atom, serves, given, left, covered };
}

/** F7, F13, RN4: the query and the body, then a process for it, and the run: answered with what the flow returned; or, where it waits, with `202` and the run that is kept. */
async function run(
  at: Answering,
  asker: Asker,
  req: Request,
  _url: URL,
  running: RunningFlow,
  hold: (seconds: number) => void,
  still: () => boolean | Promise<boolean>,
  query: Record<string, string>,
  params: JsonObject,
): Promise<Response> {
  const { serves, ran, path } = running;
  // F10: Atom keeps the connection for the time of a run.
  hold(at.flowSeconds + BEFORE_A_RUN_SECONDS);
  const request = { method: req.method, path, query };
  // RN1, AS3: every run is a first leg, given the id of its run, the key of the leg, and the version's ask role names.
  const first = at.runs.first();
  const ask = await at.kernel.reading(async tx => {
    // A28: the body took its time: who asks still stands, or nothing is run.
    await stillStands(tx, asker);
    return askConfigOf(tx, ran.entry, ran.version);
  });
  const outcome = await at.flows.run(
    {
      digest: ran.digest,
      file: ran.file,
      scope: serves.scope,
      entry: ran.entry,
      version: ran.version,
      allowedBy: ran.allowedBy,
      first: { kind: "address", id: running.atom },
      still,
    },
    { flow: ran.flow, params, request, run: first.run, ends: first.ends, ask },
  );
  if (outcome.kind !== "wait") return answerTo(outcome);
  // RN3, RN5: the run is made now, in the name of the one who asked; where it cannot be kept, the leg has failed, though it ran.
  const why = await at.runs.keep({ first, source: running.atom, how: "address", ran, scope: serves.scope, params, request, by: askedBy(asker), still }, outcome);
  return why === null ? waiting(first.run.id, outcome) : unkept(why);
}

/** GW10 to GW12: the file a path names in the archive, answered from where it lies. */
async function file(at: Answering, asker: Asker, req: Request, url: URL, giving: Giving): Promise<Response> {
  let opened;
  try {
    opened = await at.unpacked.of(giving.given.digest, giving.serves.scope);
  } catch (error) {
    // GW12: no more can be unpacked now, or the disk has not the room: each an answer, and not a fault of Atom's to log.
    if (error instanceof AtomError && error.code === "files.busy") {
      const wait = waitSeconds(error.about);
      return failure("files.busy", { "Retry-After": String(wait) }, { wait });
    }
    if (error instanceof AtomError && error.code === "files.no_space") return failure("files.no_space");
    throw error;
  }
  const named = namedBy(opened, giving.serves, giving.left, giving.covered);
  if (named === null) throw unknown();
  // A folder asked without its `/`: the same path with it, so that what a page names beside itself is found.
  if ("slash" in named) {
    at.agentReads?.record(asker);
    return new Response(null, { status: 308, headers: { Location: `${url.pathname}/${url.search}`, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" } });
  }
  const res = sent(req, asker, giving.atom, giving.given, opened, named.file);
  if (res.status < 400) at.agentReads?.record(asker);
  return res;
}
