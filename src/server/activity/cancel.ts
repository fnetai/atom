// AC3: `POST /api/v1/runs/<id>/cancel` — administrator-only atomic cancellation with
// cooperative in-flight abort (`{ stop }`, never killing shared flow processes).

import { AtomError, type Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { within, writingAs } from "../asker";
import type { AskerOf } from "../atoms";
import { readBodyStep, type Guard } from "../changes";
import type { Runs } from "../runs/open";
import { runOf } from "../runs/places";
import { docOf, ended, isOver, runIn } from "../runs/said";
import { answer, type Handler } from "../serve";
import { isActiveAdministrator } from "./access";

const CANCEL_BODY_LIMIT = 1024;
const iso = (ms: number): string => new Date(ms).toISOString();

export interface CancelDeps {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
  runs: Runs;
  now(): number;
}

/** AC3, W9: reads a 0-byte body (with or without Content-Type) or a `{}` JSON body (requiring Content-Type: application/json) within 1 KiB. */
async function readCancelBody(req: Request): Promise<void> {
  const said = req.headers.get("content-length");
  if (said !== null && Number(said) > CANCEL_BODY_LIMIT) throw new AtomError("request.too_large");
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (req.body !== null) {
    const reader = req.body.getReader();
    for (;;) {
      const step = await readBodyStep(reader);
      if (step.done) break;
      length += step.value.byteLength;
      if (length > CANCEL_BODY_LIMIT) {
        await reader.cancel().catch(() => undefined);
        throw new AtomError("request.too_large");
      }
      chunks.push(step.value);
    }
  }
  if (length === 0) return;
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new AtomError("input.invalid", "Content-Type: application/json");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new AtomError("input.invalid", "the body is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length !== 0) {
    throw new AtomError("input.invalid", "cancel takes an empty body or {}");
  }
}

/** AC3: `POST /api/v1/runs/<id>/cancel`. */
export function cancelRun(at: CancelDeps): Handler {
  return async (req, params) => {
    // 1. Auth (plain HTTP A43, session/token lookup W10/A8).
    const asker = await at.askerOf(req);
    // 2. Session W11 Origin/Sec-Fetch-Site and constant-time X-Atom-Guard.
    at.guard(req, asker);
    // 3. Administrator pre-check before touching `<id>` (zero existence oracle, no A27 proof).
    if (asker.how === "guest") throw new AtomError("permission.denied", "flow.run");
    if (asker.how === "token" && (asker.scope === undefined || !asker.scope.permissions.includes("flow.run"))) {
      throw new AtomError("permission.denied", "flow.run");
    }
    if (!(await at.kernel.reading(tx => isActiveAdministrator(tx, asker)))) {
      throw new AtomError("permission.denied", "flow.run");
    }

    // 4. Body size & shape (W9).
    await readCancelBody(req);
    const id = params.id!;

    // 5. Atomic cancellation inside `writingAs` (C3, ST1).
    const result: { atom: Atom; over: number } = await writingAs(at.kernel, asker, async tx => {
      // Step (0): re-verify active administrator standing inside the transaction (closes TOCTOU demotion window).
      if (!(await isActiveAdministrator(tx, asker))) {
        throw new AtomError("permission.denied", "flow.run");
      }
      // Step (1): read run directly from SQLite.
      const found = await runOf(tx, id);
      if (found === null) throw new AtomError("atom.not_found");
      const run = runIn(found.run);
      const now = at.now();
      // Step (2): verify source still exists and token scope reaches source (W3, A33).
      const source = await tx.get(run.source);
      if (source === null || (asker.scope !== undefined && !(await within(tx, asker.scope, "flow.run", source)))) {
        throw new AtomError("atom.not_found");
      }
      // Step (3): already over or past `ends` -> `409 run.over` (not logged, W5).
      if (isOver(run.state) || run.ends <= now) {
        throw new AtomError("run.over");
      }
      // Step (4): write terminal `cancelled` state atomically with `expecting: revision` (R12).
      const next = ended(run, "cancelled", now);
      const atom = await tx.update(found.run.id, { doc: docOf(next), expecting: found.run.revision });
      return { atom, over: now };
    });

    // 6. Strictly post-commit: update Runs Memory and cooperatively abort any local in-flight leg.
    at.runs.wrote(result.atom);
    at.runs.abortLocal(id);
    return answer({ run: { id }, state: "cancelled", over: iso(result.over) }, 200);
  };
}
