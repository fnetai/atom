// The requests of a run (RN6, RN15, AS5 to AS8). A run itself is made by Atom, when a first leg waits.

import type { OpenedTracker } from "../apps/opened";
import type { Routes } from "../serve";
import { getMyHome } from "../yours/home";
import { asked } from "./asked";
import { answerAsk, getAsk, listAsks, type Asking } from "./asks";
import { message, type Messaging } from "./message";

export type RunRouting = Messaging & Asking & { opened?: OpenedTracker };

export function runRoutes(at: RunRouting): Routes {
  return {
    "/api/v1/runs/:id": { GET: asked(at.kernel, at.askerOf, at.now) },
    "/api/v1/runs/:id/message": { POST: message(at) },
    "/api/v1/runs/:id/answer": { POST: answerAsk(at) },
    "/api/v1/me/asks": { GET: listAsks(at) },
    "/api/v1/me/asks/:id": { GET: getAsk(at) },
    "/api/v1/me/home": { GET: getMyHome(at) },
  };
}
