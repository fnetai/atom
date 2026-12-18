// DI1: the `avioos` program entrypoint (built by `bun run build` as `--outfile avioos`).
// `avioos serve` runs Atom as a server; every other command manages local profiles and services or speaks to an Atom.

import { dispatch } from "./dispatch";

function writeStream(stream: NodeJS.WriteStream, chunk: string): Promise<void> {
  if (chunk.length === 0) return Promise.resolve();
  if (stream.write(chunk)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      stream.off("error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      stream.off("drain", onDrain);
      reject(err);
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
  });
}

function flushStream(stream: NodeJS.WriteStream, trailing: string): Promise<void> {
  if (trailing.length === 0 && stream.writableLength === 0) return Promise.resolve();
  return new Promise<void>(resolve => {
    const onError = () => resolve();
    stream.once("error", onError);
    stream.write(trailing, () => {
      stream.off("error", onError);
      resolve();
    });
  });
}

const result = await dispatch(process.argv.slice(2), {
  writeStdout: chunk => writeStream(process.stdout, chunk),
});
await flushStream(process.stdout, result.stdout);
await flushStream(process.stderr, result.stderr);
process.exit(result.exitCode);
