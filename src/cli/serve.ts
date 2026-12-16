// DI1, DI2, DI5, DI8: `avioos serve` — runs Atom as a server from its start settings (A47),
// writing daily rotated logs when `settings.logs` is configured (DI5).

import { AtomError } from "../../contract/model";
import { dailyLogger } from "../server/logs";
import type { Log } from "../server/serve";
import { readSettings } from "../server/settings";
import { start } from "../server/start";
import { systemRefusal } from "../server/system";

function consoleLogger(prefix = "avioos"): Log {
  return {
    info: line => console.log(`${prefix}: ${line}`),
    // One line, whatever a failure says: its stack escaped, as the line before it is.
    error: (line, error) => console.error(`${prefix}: ${line}${error instanceof Error ? ` ${JSON.stringify(error.stack ?? error.message)}` : ""}`),
  };
}

/** Runs `avioos serve` until SIGINT or SIGTERM. */
export async function runServe(env: Record<string, string | undefined> = process.env): Promise<number> {
  // A56: not on a system Atom does not run on.
  const refused = systemRefusal();
  if (refused !== null) {
    console.error(`avioos: system.unsupported: ${refused}`);
    return 1;
  }

  let log: Log = consoleLogger("avioos");
  let echoedToStderr = true;
  try {
    const settings = readSettings(env);
    if (settings.logs !== null) {
      echoedToStderr = Boolean(process.stdout.isTTY);
      log = dailyLogger(settings.logs, { echo: echoedToStderr, prefix: "avioos" });
    }
    const atom = await start(settings, log);
    log.info(`listening on ${atom.urls.join(", ")}${atom.socket !== null ? ` (unix:${atom.socket})` : ""}`);
    log.info(`open ${atom.origin}`);

    await new Promise<void>(resolve => {
      let stopping = false;
      const stop = async () => {
        if (stopping) return;
        stopping = true;
        await atom.stop();
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
    return 0;
  } catch (error) {
    // What stops Atom from starting is said by its name, and what it was about: this is the
    // owner's terminal, not an answer to a request.
    const line = error instanceof AtomError ? error.message : String(error);
    log.error(line);
    if (!echoedToStderr) {
      // Ensure startup errors also reach stderr when non-TTY (e.g. direct spawn / CI).
      console.error(`avioos: ${line}`);
    }
    return 1;
  }
}
