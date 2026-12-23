// F9 to F11, F13: what a run came to, as the answer to its request. None of it is a failure
// of Atom's own, and none is logged (F14): asking often does not fill the log.

import { failure, waitSeconds } from "../serve";
import type { Outcome } from "./pool";

/** F9: as the API answers what nothing keeps (W22). */
const KEPT_BY_NOBODY = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export function answerTo(outcome: Outcome): Response {
  switch (outcome.kind) {
    // F9: the value as JSON writes it; nothing where the flow returned nothing.
    case "value":
      return new Response(outcome.text, { status: 200, headers: { "Content-Type": "application/json", ...KEPT_BY_NOBODY } });
    case "nothing":
      return new Response(null, { status: 204, headers: KEPT_BY_NOBODY });
    // F9: a failure of the flow that says a status of its own: that status, and the failure's name. `flow.refused` has no status of its own, and is written here alone.
    case "refused":
      return new Response(JSON.stringify(outcome.name === undefined ? { error: "flow.refused" } : { error: "flow.refused", name: outcome.name }), { status: outcome.status, headers: { "Content-Type": "application/json", ...KEPT_BY_NOBODY } });
    case "failed":
    // RN5: a wait that nothing kept: who runs a flow for a request keeps the run, and answers `202` itself (`runs/answer.ts`).
    case "wait":
      return failure("flow.failed");
    // F9, F11: a file that does not load, has no such flow, or whose process is not started again yet.
    case "unknown":
    case "unloadable":
      return failure("flow.unloadable");
    case "timeout":
      return failure("flow.timeout");
    // F6, F11: one more run than a process has places, or one more process than Atom keeps.
    case "busy":
      return failure("flow.busy", { "Retry-After": "1" }, { wait: 1 });
    // GW12: what unpacking answers.
    case "files.busy": {
      const wait = waitSeconds(outcome.retry);
      return failure("files.busy", { "Retry-After": String(wait) }, { wait });
    }
    case "files.no_space":
      return failure("files.no_space");
    // F4, F6: its version may run no more: the address gives nothing.
    case "gone":
      return failure("address.unknown");
  }
}
