// CL11, CL14, DI1: `avioos runner` — runs the isolated flow runner service from its
// `AVIOOS_RUNNER_*` / `AVIOOS_FLOWS` / `AVIOOS_FLOW_SECONDS` / `AVIOOS_CACHE` settings,
// failing closed if any Atom store, key, or object-storage credentials are attached.

import { AtomError } from "../../contract/model";
import { readRunnerSettings } from "../server/runner/settings";
import { startRunner } from "../server/runner/server";
import type { Log } from "../server/serve";
import { systemRefusal } from "../server/system";

function runnerLogger(): Log {
  return {
    info: line => console.log(`avioos-runner: ${line}`),
    error: (line, error) =>
      console.error(`avioos-runner: ${line}${error instanceof Error ? ` ${JSON.stringify(error.stack ?? error.message)}` : ""}`),
  };
}

/** Runs `avioos runner` until SIGINT or SIGTERM. */
export async function runRunner(env: Record<string, string | undefined> = process.env): Promise<number> {
  const refused = systemRefusal();
  if (refused !== null) {
    console.error(`avioos: system.unsupported: ${refused}`);
    return 1;
  }

  const log = runnerLogger();
  try {
    const settings = readRunnerSettings(env);
    const runner = await startRunner(settings, log);
    log.info(`runner ${runner.runnerId} listening on ${runner.urls.join(", ")}`);

    await new Promise<void>(resolve => {
      let stopping = false;
      const stop = async () => {
        if (stopping) return;
        stopping = true;
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        await runner.stop();
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
    return 0;
  } catch (error) {
    const line = error instanceof AtomError ? error.message : String(error);
    log.error(line);
    return 1;
  }
}
