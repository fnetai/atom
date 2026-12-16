// DI1: the `avioos` program entrypoint (built by `bun run build` as `--outfile avioos`).
// `avioos serve` runs Atom as a server; every other command manages local profiles and services or speaks to an Atom.

import { dispatch } from "./dispatch";

const result = await dispatch(process.argv.slice(2));
if (result.stdout.length > 0) process.stdout.write(result.stdout);
if (result.stderr.length > 0) process.stderr.write(result.stderr);
process.exit(result.exitCode);
