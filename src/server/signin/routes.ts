// The requests of signing in (the-api.md): each path, and the function that answers it.

import type { Asker } from "../asker";
import type { Routes } from "../serve";
import type { Gate } from "./gate";
import { challengeForPasskey, signInWithPasskey } from "./passkey";
import { signInWithPassword } from "./password";
import { signOut } from "./session";
import { setUp } from "./setup";
import { signInWithStep } from "./step";
import { askerOf, me } from "./who";

/** `asking` is who asks `/api/v1/me`: Atom's own way, or the one the tests choose. */
export function signInRoutes(gate: Gate, asking: (req: Request) => Asker = req => askerOf(gate, req)): Routes {
  return {
    "/api/v1/sign-in/password": { POST: signInWithPassword(gate) },
    "/api/v1/sign-in/step": { POST: signInWithStep(gate) },
    "/api/v1/sign-in/passkey/challenge": { POST: challengeForPasskey(gate) },
    "/api/v1/sign-in/passkey": { POST: signInWithPasskey(gate) },
    "/api/v1/setup": { POST: setUp(gate) },
    "/api/v1/sign-out": { POST: signOut(gate) },
    // W15: who asks.
    "/api/v1/me": {
      GET: req => {
        // Who asks is found first, and may write when a session was last used (A30); then one reading.
        const asker = asking(req);
        return gate.kernel.reading(() => me(gate, asker));
      },
    },
  };
}
