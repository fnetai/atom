// The proof of the one who asks (A27), and a code tried that is not a proof (A22), counted as A15 says.

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import { addressOf } from "../serve";
import type { Gate } from "../signin/gate";
import { nameKey } from "../signin/mark";
import { passwordHolds, passwordOf } from "../store/passwords";
import { secondStepOf, takeStep } from "../store/second-step";
import { addressKey, triesOf } from "../throttle";

/**
 * A27: the proof that the one who asks is who it says, in the same request: what signs it in,
 * its current password and, when it has a second step, a code of it (`code`). Without it,
 * `sign_in.again`; a wrong one counts under A15, by the user and by the address.
 */
export async function proven(gate: Gate, req: Request, user: Id, body: JsonObject): Promise<void> {
  const current = body.current;
  const { kernel } = gate;
  const tries = triesOf(kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc));
  const byAddress = `address ${addressKey(addressOf(req))}`;
  // Counted with the tries of signing in as that user: guessing its password one way or the other is one count.
  const byUser = kernel.reading(() => nameKey(gate, req, kernel.get(user)?.name ?? user, user));
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  const hash = kernel.reading(() => passwordOf(kernel, user));
  const held = await gate.atOnce.run(() => passwordHolds(gate.key, hash, typeof current === "string" ? current : ""));
  if (!held) throw new AtomError("sign_in.again");
  // A27, A21: for a user with a second step, the proof is what signs it in: the step too.
  if (kernel.reading(() => secondStepOf(kernel, user)) !== null) {
    const code = typeof body.code === "string" ? body.code : "";
    if (kernel.transaction(() => takeStep(kernel, gate.key, user, code)) === null) throw new AtomError("sign_in.again");
  }
  gate.names.clear(byUser);
  gate.addresses.succeeded(byAddress);
}

/**
 * A22, A15: a try of a code that is not a proof of A27, counted as one: by the user and by
 * the address. What it gives clears the user's count once the try held.
 */
export function countTry(gate: Gate, req: Request, user: Id): () => void {
  const { kernel } = gate;
  const tries = triesOf(kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc));
  const byAddress = `address ${addressKey(addressOf(req))}`;
  const byUser = kernel.reading(() => nameKey(gate, req, kernel.get(user)?.name ?? user, user));
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  return () => {
    gate.names.clear(byUser);
    gate.addresses.succeeded(byAddress);
  };
}
