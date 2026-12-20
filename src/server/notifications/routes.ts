// AG15: `GET` and `POST /api/v1/system/notifications` — session-only, loopback-only control for
// the local Mac owner's `You › Notifications` switch and contextual `Waiting` permission prompt.

import { AtomError } from "../../../contract/model";
import type { AskerOf } from "../atoms";
import { bodyOf, OTHER_BODY_LIMIT, type Guard } from "../changes";
import { addressOf, answer, isSocketRequest, peerAddressOf, type Routes } from "../serve";
import { isLoopback } from "../settings";
import { fromAtom, type Gate } from "../signin/gate";
import { rejectBearer, requireLoopbackHost } from "../signin/welcome";
import type { MacNotifications } from "./macos";

export interface NotificationRoutesDeps {
  gate: Gate;
  notifications: MacNotifications;
  askerOf: AskerOf;
  passiveAskerOf: AskerOf;
  guard: Guard;
}

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function noStoreAnswer(body: unknown, status = 200): Response {
  return answer(body, status);
}

function isLocalLoopbackRequest(req: Request): boolean {
  if (isSocketRequest(req)) return true;
  return (
    isLoopback(peerAddressOf(req)) &&
    isLoopback(addressOf(req)) &&
    LOOPBACK_HOST_RE.test(req.headers.get("host") ?? "")
  );
}

export function notificationRoutes(deps: NotificationRoutesDeps): Routes {
  return {
    "/api/v1/system/notifications": {
      GET: async req => {
        // Pre-auth `Origin: null` / cross-origin refusal (403 request.forged).
        fromAtom(deps.gate, req);
        rejectBearer(req);
        const asker = await deps.passiveAskerOf(req);
        if (asker.how !== "session") throw new AtomError("session.unknown");
        if (!deps.notifications.eligible || !isLocalLoopbackRequest(req)) {
          return noStoreAnswer({ supported: false });
        }
        const view = await deps.notifications.statusFor(asker.user);
        return noStoreAnswer(view);
      },

      POST: async req => {
        fromAtom(deps.gate, req);
        if (!isSocketRequest(req)) {
          requireLoopbackHost(req);
        }
        rejectBearer(req);
        const asker = await deps.askerOf(req);
        if (asker.how !== "session") throw new AtomError("session.unknown");
        deps.guard(req, asker);

        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const keys = Object.keys(body);
        if (keys.length !== 1 || keys[0] !== "enabled" || typeof body.enabled !== "boolean") {
          throw new AtomError("input.invalid", "expected { enabled: boolean }");
        }

        if (!deps.notifications.eligible) {
          throw new AtomError("permission.denied");
        }
        const view = await deps.notifications.setEnabledFor(asker.user, body.enabled);
        if (view === null) {
          throw new AtomError("permission.denied");
        }
        return noStoreAnswer(view);
      },
    },
  };
}
