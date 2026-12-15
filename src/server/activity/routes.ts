// AC1 to AC5: HTTP routes for Activity and manual run cancellation.

import type { Routes } from "../serve";
import { cancelRun, type CancelDeps } from "./cancel";
import { listActivityProcesses, type ProcessesActivityDeps } from "./processes";
import { getActivityRun, listActivityRuns, type RunsActivityDeps } from "./runs";
import { getActivityTrigger, listActivityTriggers, type TriggersActivityDeps } from "./triggers";

export type ActivityRouting = RunsActivityDeps & CancelDeps & TriggersActivityDeps & ProcessesActivityDeps;

export function activityRoutes(at: ActivityRouting): Routes {
  return {
    "/api/v1/activity/runs": { GET: listActivityRuns(at) },
    "/api/v1/activity/runs/:id": { GET: getActivityRun(at) },
    "/api/v1/runs/:id/cancel": { POST: cancelRun(at) },
    "/api/v1/activity/triggers": { GET: listActivityTriggers(at) },
    "/api/v1/activity/triggers/:id": { GET: getActivityTrigger(at) },
    "/api/v1/activity/processes": { GET: listActivityProcesses(at) },
  };
}
