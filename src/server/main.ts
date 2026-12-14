// `bun --no-env-file src/server/main.ts`, or the program `bun run build` makes (SH21): Atom as a server, set by its environment (A47). See
// .justai/expert/how-do-i-start-atom.md.

import { AtomError } from "../../contract/model";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start } from "./start";
import { systemRefusal } from "./system";

const log: Log = {
  info: line => console.log(`atom: ${line}`),
  // One line, whatever a failure says: its stack escaped, as the line before it is.
  error: (line, error) => console.error(`atom: ${line}${error instanceof Error ? ` ${JSON.stringify(error.stack ?? error.message)}` : ""}`),
};

// A56: not on a system Atom does not run on.
const refused = systemRefusal();
if (refused !== null) {
  console.error(`atom: system.unsupported: ${refused}`);
  process.exit(1);
}

try {
  const atom = await start(readSettings(), log);
  log.info(`listening on ${atom.urls.join(", ")}`);
  log.info(`open ${atom.origin}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await atom.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} catch (error) {
  // What stops Atom from starting is said by its name, and what it was about: this is the
  // owner's terminal, not an answer to a request.
  console.error(`atom: ${error instanceof AtomError ? error.message : String(error)}`);
  process.exit(1);
}
