// What does it cost to run a flow in a process of its own, and in a worker in this one?
// `the-flows-atom-runs.md` ("What is decided, and why") rests on what this shows.
//
//   bun bench/flow-in-a-process.ts <file for the answers> [megabytes]
//
// It writes a stand-in for the one file Atom runs (a default export with `flow(name).run(params)`)
// and a small caller for each way into a folder of the system's own for such things, then
// measures, for a process and for a worker: how long until it says it has loaded the file; a
// thousand calls one after another, each answered before the next is sent; what a run that
// never returns takes to be ended; what environment the code sees; and what `process.exit`
// inside it ends; and last, whether the system still shows a name of the environment a process
// was started with after the process took it out of its own. One line of JSON for each is
// added to the file of answers. With a number
// of megabytes, the stand-in is made that long with small functions nothing calls, as a build
// that carries its packages is: what is read and parsed before the file is loaded. The answers
// of the trials the document reports are in flow-in-a-process.answers.jsonl, beside this file.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = process.argv[2];
if (out === undefined) {
  console.error("usage: bun bench/flow-in-a-process.ts <file for the answers> [megabytes]");
  process.exit(2);
}
const megabytes = Number(process.argv[3] ?? 0);
if (!Number.isFinite(megabytes) || megabytes < 0 || megabytes > 64) {
  console.error("megabytes: a number from 0 to 64");
  process.exit(2);
}
const dir = mkdtempSync(join(tmpdir(), "atom-flow-bench-"));
/** Functions nothing calls, so many that the file is as long as was asked. */
function padding(bytes: number): string {
  const lines: string[] = [];
  for (let length = 0, i = 0; length < bytes; i++) {
    const line = `function unused${i}(a, b) { return a === b ? ${i} : String(a) + b; }\n`;
    lines.push(line);
    length += line.length;
  }
  return lines.join("");
}
const flow = `${padding(megabytes * 1024 * 1024)}export default class Engine {
  flow(name) { return { run: params => this[name](params) }; }
  async main(params) { return { hello: params?.name ?? "world" }; }
  async spin() { for (;;) {} }
  async env() { return Object.keys(process.env).length; }
  async exit() { process.exit(7); }
}
`;
writeFileSync(join(dir, "flow.mjs"), flow);
// The caller: it loads the file, says so, and answers each call with what the flow returned.
const caller = (receive: string, send: string) => `const { default: Engine } = await import(${JSON.stringify(join(dir, "flow.mjs"))});
const answer = async data => {
  try { ${send}({ id: data.id, value: await new Engine().flow(data.flow).run(data.params) }); }
  catch (error) { ${send}({ id: data.id, error: String(error) }); }
};
${receive}
${send}({ ready: true });
`;
writeFileSync(join(dir, "in-a-process.mjs"), caller('process.on("message", answer);', "process.send"));
writeFileSync(join(dir, "in-a-worker.mjs"), caller("self.onmessage = event => answer(event.data);", "postMessage"));

const ms = (from: number) => Math.round((performance.now() - from) * 100) / 100;
const base = { measured: new Date().toISOString().slice(0, 10), system: process.platform === "darwin" ? "macOS" : process.platform, bun: Bun.version, fileBytes: flow.length };
const TIMEOUT = "nothing came";
const within = <T>(promise: Promise<T>, limit: number): Promise<T | typeof TIMEOUT> => Promise.race([promise, Bun.sleep(limit).then(() => TIMEOUT as typeof TIMEOUT)]);

/** One way of running: how to send, how to hear the next message, how to end it, and how it is known to have ended. */
interface Way {
  send(message: unknown): void;
  next(): Promise<any>;
  end(): void;
  ended: Promise<unknown>;
}

async function measured(way: string, start: () => Way): Promise<void> {
  const began = performance.now();
  let it = start();
  await it.next();
  const ready = ms(began);
  const call = (flow: string, params?: unknown) => {
    const answer = it.next();
    it.send({ id: 1, flow, params });
    return answer;
  };
  const calls = performance.now();
  for (let i = 0; i < 1000; i++) await call("main", { name: "Ada" });
  const perCallMicroseconds = Math.round(ms(calls));
  const environment = (await call("env")).value as number;
  const spinning = await within(call("spin"), 300);
  const ending = performance.now();
  it.end();
  const endedAfter = (await within(it.ended, 3000)) === TIMEOUT ? null : ms(ending);
  // What `process.exit` inside it ends: this process is still here to write the line.
  it = start();
  await it.next();
  it.send({ id: 1, flow: "exit" });
  const exit = await within(it.ended, 3000);
  appendFileSync(out!, `${JSON.stringify({ ...base, way, readyAfterMs: ready, perCallMicroseconds, namesInItsEnvironment: environment, namesInAtoms: Object.keys(process.env).length, aRunThatNeverReturns: spinning === TIMEOUT ? "no answer" : "answered", endedAfterMs: endedAfter, exitInsideIt: exit === TIMEOUT ? "did not end it" : `ended it alone (${String(exit)})` })}\n`);
}

await measured("a process of its own", () => {
  let resolve: (message: unknown) => void = () => {};
  const child = Bun.spawn([process.execPath, join(dir, "in-a-process.mjs")], { cwd: dir, env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore", serialization: "json", ipc: message => resolve(message) });
  return { send: message => void child.send(message), next: () => new Promise(done => (resolve = done)), end: () => child.kill("SIGKILL"), ended: child.exited.then(() => child.signalCode ?? child.exitCode) };
});
await measured("a worker in this process", () => {
  const worker = new Worker(join(dir, "in-a-worker.mjs"));
  let resolve: (message: unknown) => void = () => {};
  worker.onmessage = event => resolve(event.data);
  return { send: message => worker.postMessage(message), next: () => new Promise(done => (resolve = done)), end: () => void worker.terminate(), ended: new Promise(done => worker.addEventListener("close", event => done((event as unknown as { code: number }).code))) };
});

// What the system still shows of the environment a process was started with, after the process
// took a name out of its own: asked of the system as any process of the same account can ask.
{
  writeFileSync(join(dir, "forgets.mjs"), 'delete process.env.ATOM_BENCH_NAME;\nprocess.send({ left: process.env.ATOM_BENCH_NAME ?? null });\nsetInterval(() => {}, 1000);\n');
  const told = Promise.withResolvers<{ left: string | null }>();
  const child = Bun.spawn([process.execPath, join(dir, "forgets.mjs")], { cwd: dir, env: { ATOM_BENCH_NAME: "given-at-start" }, stdin: "ignore", stdout: "ignore", stderr: "ignore", serialization: "json", ipc: message => told.resolve(message as { left: string | null }) });
  const inside = await told.promise;
  const shown = process.platform === "linux" ? await Bun.file(`/proc/${child.pid}/environ`).text() : await new Response(Bun.spawn(["ps", "eww", "-p", String(child.pid)], { stdout: "pipe", stderr: "ignore" }).stdout).text();
  child.kill("SIGKILL");
  await child.exited;
  appendFileSync(out, `${JSON.stringify({ measured: base.measured, system: base.system, bun: base.bun, way: "a name a process took out of its environment", insideIt: inside.left === null ? "gone" : "still there", toTheSameAccount: shown.includes("ATOM_BENCH_NAME=given-at-start") ? "still shown by the system" : "not shown" })}\n`);
}
rmSync(dir, { recursive: true, force: true });
process.exit(0);
