// The gateway's one request of the API (GW14). What comes under a host is not a route:
// it is answered by `answers.ts`, whatever its path.

import type { Kernel } from "../../kernel/kernel";
import type { AskerOf } from "../atoms";
import type { Flows } from "../flows/pool";
import type { Routes } from "../serve";
import { served } from "./served";
import type { Unpacked } from "./unpacked";

export function gatewayRoutes(kernel: Kernel, askerOf: AskerOf, unpacked: Unpacked, flows: Flows): Routes {
  return {
    "/api/v1/gateway/served": { GET: served(kernel, askerOf, unpacked, flows) },
  };
}
