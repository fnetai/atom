// The triggers' one request of the API (TR10, TR23). A trigger itself is written by the requests about atoms.

import type { Kernel } from "../../kernel/kernel";
import type { AskerOf } from "../atoms";
import type { Routes } from "../serve";
import { firing } from "./asked";

export function triggerRoutes(kernel: Kernel, askerOf: AskerOf, now: () => number, longest: number): Routes {
  return {
    "/api/v1/triggers/:id/firing": { GET: firing(kernel, askerOf, now, longest) },
  };
}
