// Atom's caller (F5, F7, F9, F10, F12 of the-flows-atom-runs.md): the small program that runs
// inside a flow's process. It loads the one file Atom was let run, says so, and runs a flow
// each time Atom asks. What it sends is all Atom takes from the process: one message when
// the file is loaded, and one for each run.
//
//   bun --no-install --no-env-file --config=<an empty file> caller.mjs <the file>
//
// It is written as plain JavaScript and kept as text in Atom (`process.ts`), which writes it
// beside the file it starts.

/** F9: the longest value, as JSON writes it, in bytes. */
const LONGEST = 1024 * 1024;
/** F9: the statuses a flow's failure may say for itself. */
const REFUSED = [400, 403, 404, 409, 410, 422];
/** F9: a failure's name that is said: so no name of Atom's own is. */
const NAME = /^[a-z0-9._-]{1,64}$/;

let Engine;
try {
  Engine = (await import(process.argv[2])).default;
} catch {
  // F9: a file that does not load: the process ends before it said that it loaded.
}
// F9: the default export is what `new` makes an engine of.
if (typeof Engine !== "function" || Engine.prototype === undefined) process.exit(1);

/** The runs on their way: what tells each to stop (F10). */
const runs = new Map();
let gone = false;
/** F6: a process whose Atom is gone ends itself when it has nothing on its way. */
const rest = () => {
  if (gone && runs.size === 0) process.exit(0);
};

/** F9: what the flow returned, as JSON writes it; nothing when it returned nothing. */
function valued(id, value) {
  if (value === undefined) return { id, kind: "nothing" };
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    return { id, kind: "failed" };
  }
  // What JSON cannot write (a function, a symbol), and what is too long.
  if (typeof text !== "string" || Buffer.byteLength(text) > LONGEST) return { id, kind: "failed" };
  return { id, kind: "value", text };
}

/** F9: a failure that says one of six statuses is answered with it and with its name; any other says nothing. */
function failed(id, error) {
  try {
    const status = error?.status;
    if (!REFUSED.includes(status)) return { id, kind: "failed" };
    const name = error.name;
    return typeof name === "string" && NAME.test(name) ? { id, kind: "refused", status, name } : { id, kind: "refused", status };
  } catch {
    return { id, kind: "failed" };
  }
}

/** F7, TR8: one `new Engine(context)` and one `flow(name).run(params)`; `context` holds what the run was asked by, a request or a trigger, and the signal. */
async function run({ id, flow, params, request, trigger }) {
  const stopping = new AbortController();
  runs.set(id, stopping);
  let answer;
  try {
    const engine = new Engine(trigger === undefined ? { request, signal: stopping.signal } : { trigger, signal: stopping.signal });
    let asked;
    try {
      asked = engine.flow(flow);
    } catch {
      asked = undefined;
    }
    // F9: a file that gives no flow of the name asked.
    if (asked === null || asked === undefined || typeof asked.run !== "function") answer = { id, kind: "unknown" };
    else answer = valued(id, await asked.run(params));
  } catch (error) {
    answer = failed(id, error);
  }
  runs.delete(id);
  process.send(answer);
  rest();
}

process.on("disconnect", () => {
  gone = true;
  rest();
});
process.on("message", message => {
  if (message === null || typeof message !== "object") return;
  // F10: a run is told to stop.
  if (message.stop !== undefined) runs.get(message.stop)?.abort();
  else void run(message);
});
process.send({ ready: true });
