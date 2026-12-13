// RN4, RN5: what a request whose first leg waits is answered: `202` with the run's id, what
// it waits for and what the flow told; or, where the run could not be kept, a failure,
// though the leg ran. None of it is logged (W5): asking often does not fill the log.

import type { Waits } from "../flows/pool";
import { failure } from "../serve";
import type { Unkept } from "./open";

/** F9, W22: as the API answers what nothing keeps. */
const KEPT_BY_NOBODY = { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/** RN4: `{ run: { id }, waits: { for, until }, tell }`, and where the run is asked. `tell` is the flow's own, as JSON wrote it. */
export function waiting(id: string, waits: Waits): Response {
  const said = JSON.stringify({ run: { id }, waits: { ...(waits.for === undefined ? {} : { for: waits.for }), ...(waits.until === undefined ? {} : { until: waits.until }) } });
  const body = waits.tell === undefined ? said : `${said.slice(0, -1)},"tell":${waits.tell}}`;
  return new Response(body, { status: 202, headers: { ...KEPT_BY_NOBODY, Location: `/api/v1/runs/${id}` } });
}

/** RN5: where a run cannot be kept, its first leg has failed. No answer says `Retry-After`: asking again runs the first leg again. */
export function unkept(why: Unkept): Response {
  return failure(why === "too_many" ? "run.too_many" : "flow.failed");
}
