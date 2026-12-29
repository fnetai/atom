// The requests of what is a user's own, and of another's for the administrators (the-api.md):
// each path, and the function that answers it.

import type { AskerOf } from "../atoms";
import type { Routes } from "../serve";
import type { Gate } from "../signin/gate";
import { endTheirSessions, endTheirTokens, removeTheirWay, seeTheirSignIn, setTheirPassword } from "./administrators";
import { setOwnPassword } from "./password";
import { getPrefs, putPrefs } from "./prefs";
import { passkeyProofOptions, proveWithPasskey, proveWithProvider } from "./proof";
import { changeProvider, listProviders, makeProvider, removeProvider } from "./providers";
import { dismissRecovery, listRecoveries, revokeRecovery } from "./recoveries";
import { seeSignInSettings, setSignInSettings } from "./settings";
import { endOneSession, endSessions, listSessions } from "./sessions";
import type { ListingGate } from "../list-gate";
import { listMyShares } from "./shares";
import { endAllOwnTokens, endOneToken, listTokens, makeOwnToken } from "./tokens";
import { addApp, addPasskey, confirmOwnApp, linkProvider, listWays, passkeyOptions, removeOwnWay, renameOwnWay, renewRecovery } from "./ways";

export function yourRoutes(gate: Gate, askerOf?: AskerOf, listGate?: ListingGate): Routes {
  return {
    "/api/v1/me/sessions": { GET: listSessions(gate), DELETE: endSessions(gate) },
    "/api/v1/me/sessions/:id": { DELETE: endOneSession(gate) },
    "/api/v1/me/shares": { GET: listMyShares(gate, listGate) },
    "/api/v1/me/tokens": { GET: listTokens(gate), POST: makeOwnToken(gate), DELETE: endAllOwnTokens(gate) },
    "/api/v1/me/tokens/:id": { DELETE: endOneToken(gate) },
    "/api/v1/me/recoveries": { GET: listRecoveries(gate) },
    "/api/v1/me/recoveries/:id/dismiss": { POST: dismissRecovery(gate) },
    "/api/v1/me/recoveries/:id/revoke": { POST: revokeRecovery(gate) },
    "/api/v1/me/ways": { GET: listWays(gate) },
    "/api/v1/me/ways/app": { POST: addApp(gate) },
    "/api/v1/me/ways/app/confirm": { POST: confirmOwnApp(gate) },
    "/api/v1/me/ways/recovery": { POST: renewRecovery(gate) },
    "/api/v1/me/ways/passkey/options": { POST: passkeyOptions(gate) },
    "/api/v1/me/ways/passkey": { POST: addPasskey(gate) },
    "/api/v1/me/ways/provider/:id": { POST: linkProvider(gate) },
    "/api/v1/me/ways/:id": { PATCH: renameOwnWay(gate), DELETE: removeOwnWay(gate) },
    "/api/v1/me/password": { PUT: setOwnPassword(gate) },
    "/api/v1/me/prefs": { GET: getPrefs(gate, askerOf), PUT: putPrefs(gate, askerOf) },
    "/api/v1/me/proof/passkey/options": { POST: passkeyProofOptions(gate) },
    "/api/v1/me/proof/passkey": { POST: proveWithPasskey(gate) },
    "/api/v1/me/proof/provider/:id": { POST: proveWithProvider(gate) },
    "/api/v1/users/:id/sign-in": { GET: seeTheirSignIn(gate) },
    "/api/v1/users/:id/sessions": { DELETE: endTheirSessions(gate) },
    "/api/v1/users/:id/tokens": { DELETE: endTheirTokens(gate) },
    "/api/v1/users/:id/ways/:way": { DELETE: removeTheirWay(gate) },
    "/api/v1/users/:id/password": { PUT: setTheirPassword(gate) },
    "/api/v1/sign-in/settings": { GET: seeSignInSettings(gate), PUT: setSignInSettings(gate) },
    "/api/v1/sign-in/providers": { GET: listProviders(gate), POST: makeProvider(gate) },
    "/api/v1/sign-in/providers/:id": { PUT: changeProvider(gate), DELETE: removeProvider(gate) },
  };
}
