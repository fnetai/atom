// Atom's caller (F5, F7, F9, F10, F12 of the-flows-atom-runs.md; RN1, RN2 of the-runs-that-wait.md): the small program that runs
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

/** RN2: a name of a message, a time as `toISOString` writes one, and the longest `keep` and the longest `tell`, as JSON writes them, in bytes. */
const MESSAGE = /^[a-z0-9._-]{1,64}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LONGEST_SAID = { keep: 256 * 1024, tell: 64 * 1024 };
const SAID = ["for", "until", "keep", "tell"];
/** RN2: what each call of `wait` gave, with the run it was given in and what it said. Only the caller makes one: no value a flow makes of data is taken for a wait. */
const waits = new WeakMap();

/** RN2: `context.wait` of one run: it fails, inside the flow, where what it is given is none of what a wait says. */
function waiting(id, ends) {
  return function wait(said) {
    if (said === null || typeof said !== "object" || Array.isArray(said)) throw new TypeError("wait: what a wait says is an object: for, until, keep, tell");
    for (const key of Object.keys(said)) if (!SAID.includes(key)) throw new TypeError("wait: " + key + " is nothing a wait says");
    const wait = {};
    if (said.for !== undefined) {
      const names = typeof said.for === "string" ? [said.for] : said.for;
      if (!Array.isArray(names) || names.length < 1 || names.length > 8 || !names.every(name => typeof name === "string" && MESSAGE.test(name)) || new Set(names).size !== names.length)
        throw new TypeError("wait: for is a name, or one to eight names, each once, of 1 to 64 of a-z 0-9 . _ -");
      wait.for = [...names];
    }
    if (said.until !== undefined) {
      const at = typeof said.until === "string" && TIME.test(said.until) ? Date.parse(said.until) : NaN;
      if (Number.isNaN(at) || new Date(at).toISOString() !== said.until) throw new TypeError("wait: until is a time as toISOString writes it");
      if (at > ends) throw new RangeError("wait: until is after the end of the run");
      wait.until = said.until;
    }
    if (wait.for === undefined && wait.until === undefined) throw new TypeError("wait: one of for and until is said, or both");
    for (const key of ["keep", "tell"]) {
      // Not said, and said as `undefined`, are the same: nothing.
      if (said[key] === undefined) continue;
      let text;
      try {
        text = JSON.stringify(said[key]);
      } catch {
        text = undefined;
      }
      if (typeof text !== "string") throw new TypeError("wait: " + key + " is a value that JSON can write");
      // The failure says how long it was and how long it may be: an author learns what to drop.
      if (Buffer.byteLength(text) > LONGEST_SAID[key]) throw new RangeError("wait: " + key + " is " + Buffer.byteLength(text) + " bytes as JSON writes it, and may be " + LONGEST_SAID[key] + " at most");
      wait[key] = text;
    }
    const given = Object.freeze({});
    waits.set(given, { id, wait });
    return given;
  };
}

/** RN2: what the flow returned, where that is what `wait` gave: the wait of this run, or, given in another, a failure. */
function waited(id, value) {
  const given = typeof value === "object" && value !== null ? waits.get(value) : undefined;
  if (given === undefined) return null;
  return given.id === id ? { id, kind: "wait", ...given.wait } : { id, kind: "failed" };
}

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

/**
 * F7: what a flow asks of a secret, answered by Atom alone: nothing, until Atom keeps secrets. A
 * flow then never reads one from where its process happens to be (an env, a `.fnet` folder).
 */
async function secret() {
  return undefined;
}

/** F7, TR8, RN1: one `new Engine(context)` and one `flow(name).run(params)`; `context` holds what the run was asked by, a request or a trigger, the signal, the run this leg is of, the way to wait, and `secret`. */
async function run({ id, flow, params, request, trigger, run, ends }) {
  const stopping = new AbortController();
  runs.set(id, stopping);
  let answer;
  try {
    const wait = waiting(id, ends);
    const engine = new Engine(trigger === undefined ? { request, signal: stopping.signal, run, wait, secret } : { trigger, signal: stopping.signal, run, wait, secret });
    let asked;
    try {
      asked = engine.flow(flow);
    } catch {
      asked = undefined;
    }
    // F9: a file that gives no flow of the name asked.
    if (asked === null || asked === undefined || typeof asked.run !== "function") answer = { id, kind: "unknown" };
    else {
      const value = await asked.run(params);
      answer = waited(id, value) ?? valued(id, value);
    }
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
