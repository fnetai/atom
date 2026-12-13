// The two requests of a run (RN6, RN15). A run itself is made by Atom, when a first leg waits.

import type { Routes } from "../serve";
import { asked } from "./asked";
import { message, type Messaging } from "./message";

export function runRoutes(at: Messaging): Routes {
  return {
    "/api/v1/runs/:id": { GET: asked(at.kernel, at.askerOf, at.now) },
    "/api/v1/runs/:id/message": { POST: message(at) },
  };
}
