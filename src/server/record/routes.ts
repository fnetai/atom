// The record's one request of the API (C8 of the-record-of-changes.md). The record itself is
// written by the kernel, with every operation that changes an atom.

import type { Kernel } from "../../kernel/kernel";
import type { AskerOf } from "../atoms";
import type { Routes } from "../serve";
import { read } from "./read";

export function recordRoutes(kernel: Kernel, askerOf: AskerOf): Routes {
  return {
    "/api/v1/changes": { GET: read(kernel, askerOf) },
  };
}
