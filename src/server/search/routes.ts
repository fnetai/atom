// SC8, SR6: the request of search by name and text. Each path maps to its handler; what it does is in find.ts.

import type { Kernel } from "../../kernel/kernel";
import type { AgentReads } from "../agents/reads";
import type { AskerOf } from "../atoms";
import type { Guard } from "../changes";
import type { ListingGate } from "../list-gate";
import type { Routes } from "../serve";
import { search, type SearchRate } from "./find";

export function searchRoutes(
  kernel: Kernel,
  askerOf: AskerOf,
  guard: Guard,
  now?: () => number,
  sharedRate?: SearchRate,
  agentReads?: AgentReads,
  listGate?: ListingGate,
): Routes {
  return {
    "/api/v1/search": { POST: search(kernel, askerOf, guard, now, sharedRate, agentReads, listGate) },
  };
}
