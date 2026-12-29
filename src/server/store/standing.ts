// A28: a request may take its time between who asks and what it writes; what it asks
// with is asked again where it writes.

import { AtomError } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { sessionStandsByDigest } from "./sessions";
import { tokenStandsById } from "./tokens";

/**
 * A28, A32, AG11: asked within a write: the session or the token of the one who asks still
 * stands, or `session.ended`, `token.ended`. Of a held call its owner allowed (AG12), the key
 * that asked for it was asked when the owner allowed it.
 */
export async function stillStands(kernel: KernelReader, asker: Asker): Promise<void> {
  if (asker.agent?.allowed_by !== undefined) return;
  if (asker.session !== undefined && !(await sessionStandsByDigest(kernel, asker.session))) throw new AtomError("session.ended");
  if (asker.scope !== undefined && !(await tokenStandsById(kernel, asker.scope.token))) throw new AtomError("token.ended");
}
