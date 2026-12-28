// How `bun run test:cluster` runs its test files: each in a process of its own, one after the other.

/** The files and the options of a command line: from the first `-` on, all goes to every file's run. */
export function splitTestArgs(args: readonly string[]): { files: string[]; options: string[] } {
  const first = args.findIndex(arg => arg.startsWith("-"));
  return first === -1 ? { files: [...args], options: [] } : { files: args.slice(0, first), options: args.slice(first) };
}

/**
 * Runs each test file in a process of its own and answers the first exit code that is not 0. In
 * Bun 1.5.0 a query of `Bun.SQL` in the second file of one process is never answered when the
 * files have modules of their own (`--isolate=modules`). Once `stopping` says so, no other file
 * starts: who stops the run kills the one that runs, and the next would be left behind.
 */
export async function runEach<P extends { exited: Promise<number> }>(
  files: readonly string[],
  start: (file: string) => P,
  stopping: () => boolean,
): Promise<number> {
  const failed: string[] = [];
  let code = 0;
  for (const file of files) {
    if (stopping()) break;
    const exited = await start(file).exited;
    if (exited === 0) continue;
    failed.push(file);
    code ||= exited;
  }
  if (failed.length > 0) console.error(`Failed: ${failed.join(", ")}`);
  return code;
}
