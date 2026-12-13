// The requests of the apps (the-shell-and-its-apps.md): each path, and the function that answers it.

import type { Letting } from "../flows/let";
import type { Routes } from "../serve";
import { appIcon, listApps } from "./list";
import { letOpen } from "./mark";

export function appRoutes(at: Letting): Routes {
  return {
    "/api/v1/registry/:scope/:name/:version/app": { PUT: letOpen(at) },
    "/api/v1/apps": { GET: listApps(at.kernel, at.askerOf) },
    "/api/v1/apps/:id/icon": { GET: appIcon(at.kernel, at.askerOf, at.unpacked) },
  };
}
