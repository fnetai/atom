// Another user's sign-in, for the administrators (W4, A27 to A30): seen, its sessions and tokens
// ended, its app or passkey removed, its password set, with proof of the one who asks.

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
export const seeTheirSignIn = (gate: Gate): Handler => (req, { id }) => {
  const { kernel } = gate;
  // A34: what is in the folders of signing in is seen with a session, as one's own is.
  const asker = withSession(gate, req, false);
  return kernel.reading(() => {
    const user = userFor(kernel, asker, id!);
    mayOn(kernel, asker, "system.get", "sign-in");
    mayOn(kernel, asker, "system.get", "sessions");
    mayOn(kernel, asker, "system.get", "tokens");
    return answer({ ways: waysOf(kernel, user.id), sessions: sessionsOf(kernel, user.id, asker.session), tokens: tokensOf(kernel, user.id) });
  });
};

/** A30, W4: another's sessions ended, with system.edit on sessions. */
export const endTheirSessions = (gate: Gate): Handler => (req, { id }) => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  const ended = writingAs(kernel, asker, () => {
    const user = userFor(kernel, asker, id!);
    mayOn(kernel, asker, "system.edit", "sessions");
    return endAll(kernel, user.id, user.id === asker.user ? (asker.session ?? null) : null, "ended by an administrator");
  });
  return answer({ ended });
};

/** A30, W4: another's tokens ended, with system.edit on tokens. */
export const endTheirTokens = (gate: Gate): Handler => (req, { id }) => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  const ended = writingAs(kernel, asker, () => {
    const user = userFor(kernel, asker, id!);
    mayOn(kernel, asker, "system.edit", "tokens");
    return endTokens(kernel, user.id, "ended by an administrator");
  });
  return answer({ ended });
};

/** A21, A18, A27, W4: another's app or passkey removed, with system.edit on sign-in and proof. */
export const removeTheirWay = (gate: Gate): Handler => async (req, { id, way }) => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  // A38, A44: an administrator acting on itself keeps a way of its own, as one acting as itself does.
  const keeps = (user: string) => {
    if (user === asker.user) keepsAWay(gate, user, waysOn(kernel), { way: way! });
  };
  const user = kernel.reading(() => {
    const user = userFor(kernel, asker, id!);
    mayOn(kernel, asker, "system.edit", "sign-in");
    appOf(kernel, user.id, way!);
    keeps(user.id);
    return user.id;
  });
  // A27: proof of the one who asks.
  await proven(gate, req, asker.user, body);
  return answer({ removed: writingAs(kernel, asker, () => {
    keeps(user);
    return removeWay(kernel, user, way!);
  }) });
};

/** A27, A28, W4: another's password set, with system.edit on sign-in and proof of the one who asks. */
export const setTheirPassword = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  kernel.reading(() => {
    userFor(kernel, asker, id!);
    mayOn(kernel, asker, "system.edit", "sign-in");
  });
  const password = checkPassword(body.password);
  // A27: proof of the one who asks, not of the user whose password it is.
  await proven(gate, req, asker.user, body);
  const hash = await hashOf(gate.key, password);
  return answer(
    writingAs(kernel, asker, () => {
      const user = userFor(kernel, asker, id!);
      mayOn(kernel, asker, "system.edit", "sign-in");
      return newPassword(kernel, user.id, hash, user.id === asker.user ? (asker.session ?? null) : null);
    }),
  );
};

