// The requests of the apps (the-shell-and-its-apps.md): each path, and the function that answers it.
// What lies under an app's frame, at any depth, is answered by `frames.ts` (start.ts hands it to the server).

import type { Letting } from "../flows/let";
import type { Routes } from "../serve";
import { frameScript } from "./frames";
import { appIcon, listApps } from "./list";
import { letOpen } from "./mark";
import { chooseApp, forgetMine, myApps } from "./mine";
import { keepApp, leaveApp, openApp, spareApp } from "./open";
import type { OpenedTracker } from "./opened";

export function appRoutes(at: Letting & { now?: () => number; opened?: OpenedTracker }): Routes {
  return {
    "/api/v1/registry/:scope/:name/:version/app": { PUT: letOpen(at) },
    "/api/v1/apps": { GET: listApps(at.kernel, at.askerOf) },
    "/api/v1/apps/frame.js": { GET: () => frameScript() },
    "/api/v1/apps/keep": { POST: keepApp(at) },
    "/api/v1/apps/leave": { POST: leaveApp(at) },
    "/api/v1/apps/:id/icon": { GET: appIcon(at.kernel, at.askerOf, at.unpacked) },
    "/api/v1/apps/:id/open": { POST: openApp(at) },
    "/api/v1/apps/:id/spare": { POST: spareApp(at) },
    "/api/v1/me/apps": { GET: myApps(at) },
    "/api/v1/me/apps/:id": { PUT: chooseApp(at), DELETE: forgetMine(at) },
  };
}
