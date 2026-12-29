// Another user's sign-in, for the administrators (W4, A27 to A30): seen, its sessions and tokens
// ended, its app or passkey removed, its password set, with proof of the one who asks.

import type { KernelReader } from "../../kernel/kernel";
import { writingAs } from "../asker";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { checkPassword, hashOf } from "../store/passwords";
import { newPassword } from "./password";
import { proven } from "./proof";
import { endAll, sessionsOf } from "./sessions";
import { mayOn, userFor, withSession } from "./shared";
import { keepsAWay, waysOn } from "./kept";
import { endTokens, tokensOf } from "./tokens";
import { appOf, removeWay, waysOf } from "./ways";

/** A30, A35, W4: another's ways, sessions and tokens, with system.get on their folders. */
export const seeTheirSignIn = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  // A34: what is in the folders of signing in is seen with a session, as one's own is.
  const asker = await withSession(gate, req, false);
  return kernel.reading(async tx => {
    const user = await userFor(tx, asker, id!);
    await mayOn(tx, asker, "system.get", "sign-in");
    await mayOn(tx, asker, "system.get", "sessions");
    await mayOn(tx, asker, "system.get", "tokens");
    return answer({ ways: await waysOf(tx, user.id), sessions: await sessionsOf(tx, user.id, asker.session), tokens: await tokensOf(tx, user.id, true) });
  });
};

/** A30, W4: another's sessions ended, with system.edit on sessions. */
export const endTheirSessions = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const ended = await writingAs(kernel, asker, async tx => {
    const user = await userFor(tx, asker, id!);
    await mayOn(tx, asker, "system.edit", "sessions");
    return endAll(tx, user.id, user.id === asker.user ? (asker.session ?? null) : null, "ended by an administrator");
  });
  return answer({ ended });
};

/** A30, W4: another's tokens ended, with system.edit on tokens. */
export const endTheirTokens = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const ended = await writingAs(kernel, asker, async tx => {
    const user = await userFor(tx, asker, id!);
    await mayOn(tx, asker, "system.edit", "tokens");
    return endTokens(tx, user.id, "ended by an administrator");
  });
  return answer({ ended });
};

/** A21, A18, A27, W4: another's app or passkey removed, with system.edit on sign-in and proof. */
export const removeTheirWay = (gate: Gate): Handler => async (req, { id, way }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  // A38, A44: an administrator acting on itself keeps a way of its own, as one acting as itself does.
  const keeps = async (tx: KernelReader, user: string) => {
    if (user === asker.user) await keepsAWay(gate, user, await waysOn(tx), { way: way! }, false, tx);
  };
  await kernel.reading(async tx => {
    const user = await userFor(tx, asker, id!);
    await mayOn(tx, asker, "system.edit", "sign-in");
    await appOf(tx, user.id, way!);
    await keeps(tx, user.id);
  });
  // A27: proof of the one who asks.
  await proven(gate, req, asker.user, body);
  return answer({
    removed: await writingAs(kernel, asker, async tx => {
      const freshUser = await userFor(tx, asker, id!);
      await mayOn(tx, asker, "system.edit", "sign-in");
      await keeps(tx, freshUser.id);
      return removeWay(tx, freshUser.id, way!);
    }),
  });
};

/** A27, A28, W4: another's password set, with system.edit on sign-in and proof of the one who asks. */
export const setTheirPassword = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  await kernel.reading(async tx => {
    await userFor(tx, asker, id!);
    await mayOn(tx, asker, "system.edit", "sign-in");
  });
  const password = checkPassword(body.password);
  // A27: proof of the one who asks, not of the user whose password it is.
  await proven(gate, req, asker.user, body);
  const hash = await hashOf(gate.key, password);
  return answer(
    await writingAs(kernel, asker, async tx => {
      const user = await userFor(tx, asker, id!);
      await mayOn(tx, asker, "system.edit", "sign-in");
      return newPassword(tx, user.id, hash, user.id === asker.user ? (asker.session ?? null) : null);
    }),
  );
};

