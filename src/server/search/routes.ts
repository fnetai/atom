// SC8, SR6: the request of search by name and text. Each path maps to its handler; what it does is in find.ts.

import type { Kernel } from "../../kernel/kernel";
import type { AskerOf } from "../atoms";
import type { Guard } from "../changes";
import type { Routes } from "../serve";
import { search, type SearchRate } from "./find";

export function searchRoutes(kernel: Kernel, askerOf: AskerOf, guard: Guard, now?: () => number, sharedRate?: SearchRate): Routes {
  return {
    "/api/v1/search": { POST: search(kernel, askerOf, guard, now, sharedRate) },
  };
}
