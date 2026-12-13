// The requests of the flows Atom runs (the-flows-atom-runs.md): each path, and the function that answers it.

import type { Routes } from "../serve";
import { letRun, type Letting } from "./let";

export function flowRoutes(at: Letting): Routes {
  return {
    "/api/v1/registry/:scope/:name/:version/runs": { PUT: letRun(at) },
  };
}
