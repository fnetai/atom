// The requests of signing in (the-api.md): each path, and the function that answers it.

import type { AskerOf } from "../atoms";
import type { Routes } from "../serve";
import { allowApproval, createApproval, denyApproval, inspectApproval, pollApproval } from "./approvals";
import type { Gate } from "./gate";
import { challengeForPasskey, signInWithPasskey } from "./passkey";
import { signInWithPassword } from "./password";
import { backFromProvider, goToProvider } from "./provider";
import { signOut } from "./session";
import { setUp } from "./setup";
import { signInWithStep } from "./step";
import { checkWelcome, createWelcome, takeWelcome, welcomePasskeyOptions } from "./welcome";
import { askerOf, whoAsks } from "./who";

/** `asking` is who asks `/api/v1/me`: Atom's own way, or the one the tests choose. */
export function signInRoutes(gate: Gate, asking: AskerOf = req => askerOf(gate, req), build?: string | (() => string)): Routes {
  return {
    "/api/v1/sign-in/password": { POST: signInWithPassword(gate) },
    "/api/v1/sign-in/step": { POST: signInWithStep(gate) },
    "/api/v1/sign-in/passkey/challenge": { POST: challengeForPasskey(gate) },
    "/api/v1/sign-in/passkey": { POST: signInWithPasskey(gate) },
    "/api/v1/sign-in/provider/:id": { GET: goToProvider(gate) },
    "/api/v1/sign-in/provider/:id/return": { GET: backFromProvider(gate) },
    "/api/v1/setup": { POST: setUp(gate) },
    "/api/v1/welcome": { POST: createWelcome(gate) },
    "/api/v1/welcome/check": { POST: checkWelcome(gate) },
    "/api/v1/welcome/passkey/options": { POST: welcomePasskeyOptions(gate) },
    "/api/v1/welcome/take": { POST: takeWelcome(gate) },
    "/api/v1/approvals": { POST: createApproval(gate) },
    "/api/v1/approvals/:id": { GET: inspectApproval(gate) },
    "/api/v1/approvals/:id/allow": { POST: allowApproval(gate) },
    "/api/v1/approvals/:id/deny": { POST: denyApproval(gate) },
    "/api/v1/approvals/:id/poll": { POST: pollApproval(gate) },
    "/api/v1/sign-out": { POST: signOut(gate) },
    "/api/v1/me": { GET: whoAsks(gate, asking, build) },
  };
}
