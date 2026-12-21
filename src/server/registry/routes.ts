// The requests of the registry (the-registry.md): each path, and the function that answers it.

import type { Kernel } from "../../kernel/kernel";
import type { AskerOf } from "../atoms";
import type { Guard } from "../changes";
import type { Log, Routes } from "../serve";
import type { Archives, Registry } from "./asked";
import { canPublish } from "./can";
import { download } from "./download";
import { publish } from "./publish";
import { seeEntry, seeVersion } from "./read";
import { makeScope } from "./scope";
import { withdraw, yank } from "./taken";
import { upload } from "./upload";

export function registryRoutes(kernel: Kernel, askerOf: AskerOf, archives: Archives, guard: Guard = () => {}, log?: Log): Routes {
  const at: Registry = { kernel, askerOf, guard, archives, log };
  return {
    "/api/v1/registry/:scope": { PUT: makeScope(at) },
    "/api/v1/registry/:scope/:name": { GET: seeEntry(at) },
    "/api/v1/registry/:scope/:name/can": { GET: canPublish(at) },
    "/api/v1/registry/:scope/:name/:what": { GET: seeVersion(at), PUT: publish(at) },
    "/api/v1/registry/:scope/:name/files/:digest": { PUT: upload(at) },
    "/api/v1/registry/:scope/:name/:version/files/:file": { GET: download(at) },
    "/api/v1/registry/:scope/:name/:version/yanked": { PUT: yank(at) },
    "/api/v1/registry/:scope/:name/:version/withdrawn": { PUT: withdraw(at) },
  };
}
