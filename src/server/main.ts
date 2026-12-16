// `bun --no-env-file src/server/main.ts`: direct server entrypoint delegating to `avioos serve` (DI1).
// See .justai/expert/how-do-i-start-atom.md and .justai/expert/contract/the-distribution.md.

import { runServe } from "../cli/serve";

const exitCode = await runServe(process.env);
process.exit(exitCode);
