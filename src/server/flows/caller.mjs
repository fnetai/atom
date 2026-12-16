// Atom's caller (F5, F7, F9, F10, F12 of the-flows-atom-runs.md; RN1, RN2 of the-runs-that-wait.md;
// AS1 to AS3 of the-asks.md): the small program that runs inside a flow's process. It loads the one
// file Atom was let run, says so, and runs a flow each time Atom asks. What it sends is all Atom
// takes from the process: one message when the file is loaded, and one for each run.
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
const PROP_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LONGEST_SAID = { keep: 256 * 1024, tell: 64 * 1024 };
const SAID = ["for", "until", "keep", "tell", "ask"];
const BANNED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff]/;
const RAW_URI_BAD = /[\u0000-\u0020\u007f-\u009f\s]/;
const BAD_URI_SCHEMES = new Set(["javascript:", "data:", "vbscript:"]);
const EMAIL_LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_LABEL = /^[A-Za-z0-9-]+$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const FORMATS = ["email", "uri", "date", "date-time"];
const ASK_BYTES = 32 * 1024;
const FORM_BYTES = 16 * 1024;
/** RN2: what each call of `wait` gave, with the run it was given in and what it said. Only the caller makes one: no value a flow makes of data is taken for a wait. */
const waits = new WeakMap();

const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
const cpLen = s => [...s].length;
const onlyKeys = (obj, allowed) => Object.keys(obj).every(k => allowed.includes(k));
const isPlainText = (v, minCp, maxCp, maxBytes) => {
  if (typeof v !== "string" || v.trim().length === 0 || !v.isWellFormed()) return false;
  if (CONTROL.test(v) || BIDI.test(v)) return false;
  const len = cpLen(v);
  if (len < minCp || len > maxCp) return false;
  if (maxBytes !== undefined && Buffer.byteLength(v) > maxBytes) return false;
  return true;
};
const isRealDate = (y, m, d) => {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
const matchesFormat = (fmt, v) => {
  if (fmt === "email") {
    if (v.length > 254) return false;
    const at = v.indexOf("@");
    if (at <= 0 || at !== v.lastIndexOf("@")) return false;
    const local = v.slice(0, at);
    const domain = v.slice(at + 1);
    if (local.length < 1 || local.length > 64 || domain.length < 1 || domain.length > 253) return false;
    if (!EMAIL_LOCAL.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
    const labels = domain.split(".");
    if (labels.length < 2) return false;
    return labels.every(l => l.length >= 1 && l.length <= 63 && EMAIL_LABEL.test(l) && !l.startsWith("-") && !l.endsWith("-"));
  }
  if (fmt === "date") {
    const m = DATE_RE.exec(v);
    return m !== null && isRealDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  if (fmt === "date-time") {
    const m = DATETIME_RE.exec(v);
    if (m === null) return false;
    if (!isRealDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
    if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) return false;
    if (m[7] !== undefined && (Number(m[8]) > 23 || Number(m[9]) > 59)) return false;
    return true;
  }
  if (fmt === "uri") {
    if (v.length === 0 || RAW_URI_BAD.test(v)) return false;
    try {
      return !BAD_URI_SCHEMES.has(new URL(v).protocol.toLowerCase());
    } catch {
      return false;
    }
  }
  return false;
};
const validDefault = (prop, v) => {
  if (prop.type === "boolean") return typeof v === "boolean";
  if (prop.type === "number" || prop.type === "integer") {
    if (typeof v !== "number" || !Number.isFinite(v)) return false;
    if (prop.type === "integer" && !Number.isSafeInteger(v)) return false;
    if (prop.minimum !== undefined && v < prop.minimum) return false;
    if (prop.maximum !== undefined && v > prop.maximum) return false;
    return true;
  }
  if (typeof v !== "string" || !v.isWellFormed()) return false;
  if (prop.enum !== undefined) return prop.enum.includes(v);
  if (prop.oneOf !== undefined) return prop.oneOf.some(item => item.const === v);
  const len = cpLen(v);
  if (prop.minLength !== undefined && len < prop.minLength) return false;
  if (len > (prop.maxLength ?? 4096)) return false;
  if (prop.format !== undefined && !matchesFormat(prop.format, v)) return false;
  return true;
};

/** AS2: validates `ask.form` synchronously inside `wait()`. */
function parseForm(raw) {
  if (!isObj(raw)) throw new TypeError("wait: ask.form must be an object");
  if (!onlyKeys(raw, ["type", "properties", "required", "additionalProperties"])) throw new TypeError("wait: ask.form contains an unsupported keyword");
  if (raw.type !== "object") throw new TypeError("wait: ask.form.type must be \"object\"");
  if (raw.additionalProperties !== undefined && raw.additionalProperties !== false) throw new TypeError("wait: ask.form.additionalProperties must be false");
  if (!isObj(raw.properties)) throw new TypeError("wait: ask.form.properties must be an object");
  const entries = Object.entries(raw.properties);
  if (entries.length < 1 || entries.length > 32) throw new TypeError("wait: ask.form.properties must have 1 to 32 properties");
  const properties = {};
  for (const [key, spec] of entries) {
    if (!PROP_NAME.test(key) || BANNED_KEYS.has(key) || !isObj(spec)) throw new TypeError("wait: ask.form invalid property " + key);
    const type = spec.type;
    if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") throw new TypeError("wait: ask.form." + key + " must be string, number, integer, or boolean");
    if (spec.title !== undefined && !isPlainText(spec.title, 1, 100)) throw new TypeError("wait: ask.form." + key + ".title invalid");
    if (spec.description !== undefined && !isPlainText(spec.description, 1, 300)) throw new TypeError("wait: ask.form." + key + ".description invalid");
    const common = {
      ...(spec.title !== undefined ? { title: spec.title } : {}),
      ...(spec.description !== undefined ? { description: spec.description } : {}),
    };
    let prop;
    if (type === "boolean") {
      if (!onlyKeys(spec, ["type", "title", "description", "default"])) throw new TypeError("wait: ask.form." + key + " has unsupported keyword");
      prop = { type: "boolean", ...common };
    } else if (type === "number" || type === "integer") {
      if (!onlyKeys(spec, ["type", "title", "description", "default", "minimum", "maximum"])) throw new TypeError("wait: ask.form." + key + " has unsupported keyword");
      const okNum = n => typeof n === "number" && Number.isFinite(n) && (type === "number" || Number.isSafeInteger(n));
      if (spec.minimum !== undefined && !okNum(spec.minimum)) throw new TypeError("wait: ask.form." + key + ".minimum invalid");
      if (spec.maximum !== undefined && !okNum(spec.maximum)) throw new TypeError("wait: ask.form." + key + ".maximum invalid");
      if (spec.minimum !== undefined && spec.maximum !== undefined && spec.minimum > spec.maximum) throw new TypeError("wait: ask.form." + key + " minimum > maximum");
      prop = {
        type,
        ...common,
        ...(spec.minimum !== undefined ? { minimum: Object.is(spec.minimum, -0) ? 0 : spec.minimum } : {}),
        ...(spec.maximum !== undefined ? { maximum: Object.is(spec.maximum, -0) ? 0 : spec.maximum } : {}),
      };
    } else {
      const hasEnum = spec.enum !== undefined;
      const hasEnumNames = spec.enumNames !== undefined;
      const hasOneOf = spec.oneOf !== undefined;
      const hasBoundsOrFormat = spec.minLength !== undefined || spec.maxLength !== undefined || spec.format !== undefined;
      if (hasEnumNames && !hasEnum) throw new TypeError("wait: ask.form." + key + ".enumNames requires enum");
      if ((hasEnum && hasOneOf) || ((hasEnum || hasOneOf) && hasBoundsOrFormat)) throw new TypeError("wait: ask.form." + key + " cannot combine choices with other constraints");
      if (hasEnum) {
        if (!onlyKeys(spec, ["type", "title", "description", "default", "enum", "enumNames"])) throw new TypeError("wait: ask.form." + key + " has unsupported keyword");
        if (!Array.isArray(spec.enum) || spec.enum.length < 1 || spec.enum.length > 64) throw new TypeError("wait: ask.form." + key + ".enum must have 1 to 64 items");
        const seen = new Set();
        const values = [];
        for (const item of spec.enum) {
          if (!isPlainText(item, 1, 200) || seen.has(item)) throw new TypeError("wait: ask.form." + key + ".enum item invalid");
          seen.add(item);
          values.push(item);
        }
        let enumNames;
        if (hasEnumNames) {
          if (!Array.isArray(spec.enumNames) || spec.enumNames.length !== values.length) throw new TypeError("wait: ask.form." + key + ".enumNames length mismatch");
          enumNames = [];
          for (const label of spec.enumNames) {
            if (!isPlainText(label, 1, 100)) throw new TypeError("wait: ask.form." + key + ".enumNames item invalid");
            enumNames.push(label);
          }
        }
        prop = { type: "string", ...common, enum: values, ...(enumNames !== undefined ? { enumNames } : {}) };
      } else if (hasOneOf) {
        if (!onlyKeys(spec, ["type", "title", "description", "default", "oneOf"])) throw new TypeError("wait: ask.form." + key + " has unsupported keyword");
        if (!Array.isArray(spec.oneOf) || spec.oneOf.length < 1 || spec.oneOf.length > 64) throw new TypeError("wait: ask.form." + key + ".oneOf must have 1 to 64 items");
        const seen = new Set();
        const items = [];
        for (const item of spec.oneOf) {
          if (!isObj(item) || !onlyKeys(item, ["const", "title"]) || !isPlainText(item.const, 1, 200) || !isPlainText(item.title, 1, 100) || seen.has(item.const)) {
            throw new TypeError("wait: ask.form." + key + ".oneOf item invalid");
          }
          seen.add(item.const);
          items.push({ const: item.const, title: item.title });
        }
        prop = { type: "string", ...common, oneOf: items };
      } else {
        if (!onlyKeys(spec, ["type", "title", "description", "default", "minLength", "maxLength", "format"])) throw new TypeError("wait: ask.form." + key + " has unsupported keyword");
        if (spec.minLength !== undefined && (!Number.isInteger(spec.minLength) || spec.minLength < 0 || spec.minLength > 4096)) throw new TypeError("wait: ask.form." + key + ".minLength invalid");
        if (spec.maxLength !== undefined && (!Number.isInteger(spec.maxLength) || spec.maxLength < 1 || spec.maxLength > 4096)) throw new TypeError("wait: ask.form." + key + ".maxLength invalid");
        if (spec.minLength !== undefined && spec.maxLength !== undefined && spec.minLength > spec.maxLength) throw new TypeError("wait: ask.form." + key + " minLength > maxLength");
        if (spec.format !== undefined && (typeof spec.format !== "string" || !FORMATS.includes(spec.format))) throw new TypeError("wait: ask.form." + key + ".format unsupported");
        prop = {
          type: "string",
          ...common,
          ...(spec.minLength !== undefined ? { minLength: Object.is(spec.minLength, -0) ? 0 : spec.minLength } : {}),
          ...(spec.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
          ...(spec.format !== undefined ? { format: spec.format } : {}),
        };
      }
    }
    if (spec.default !== undefined) {
      if (!validDefault(prop, spec.default)) throw new TypeError("wait: ask.form." + key + ".default does not satisfy property schema");
      prop.default = typeof spec.default === "number" && Object.is(spec.default, -0) ? 0 : spec.default;
    }
    properties[key] = prop;
  }
  let required;
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required)) throw new TypeError("wait: ask.form.required must be an array");
    const seen = new Set();
    required = [];
    for (const r of raw.required) {
      if (typeof r !== "string" || !Object.hasOwn(properties, r) || seen.has(r)) throw new TypeError("wait: ask.form.required contains invalid or duplicate property");
      seen.add(r);
      required.push(r);
    }
  }
  const form = {
    type: "object",
    properties,
    ...(required !== undefined ? { required } : {}),
    ...(raw.additionalProperties === false ? { additionalProperties: false } : {}),
  };
  const bytes = Buffer.byteLength(JSON.stringify(form));
  if (bytes > FORM_BYTES) throw new RangeError("wait: ask.form is " + bytes + " bytes and may be " + FORM_BYTES + " at most");
  return form;
}

/** AS1, AS2, AS3: validates `ask` inside `wait()` and returns `{ askText, forNames }`. */
function parseAsk(raw, forNames, askRoles, askDirect) {
  if (!isObj(raw)) throw new TypeError("wait: ask must be an object: of, say, form, answers, about");
  for (const key of Object.keys(raw)) {
    if (!["of", "say", "form", "answers", "about"].includes(key)) throw new TypeError("wait: ask." + key + " is nothing an ask says");
  }
  const rawOf = typeof raw.of === "string" ? [raw.of] : raw.of;
  if (!Array.isArray(rawOf) || rawOf.length < 1 || rawOf.length > 16) throw new TypeError("wait: ask.of must be a target or 1 to 16 targets");
  const seenOf = new Set();
  const of = [];
  for (const item of rawOf) {
    if (typeof item !== "string" || seenOf.has(item)) throw new TypeError("wait: ask.of targets must be unique strings");
    if (item.includes(":") || item.includes("/")) {
      if (item === "user:user/guest" || item === "group:group/unauthenticated") throw new TypeError("wait: ask.of forbids guest and unauthenticated");
      const suffix = item.startsWith("user:") ? item.slice(5) : item.startsWith("group:") ? item.slice(6) : null;
      if (suffix === null || suffix.length === 0 || !suffix.isWellFormed() || Buffer.byteLength(suffix) > 255 || CONTROL.test(suffix)) {
        throw new TypeError("wait: ask.of target must be user:<id> or group:<id|urn>");
      }
      if (!askDirect) throw new TypeError("wait: ask.of direct user/group targeting is not enabled for this version");
    } else {
      if (!MESSAGE.test(item) || BANNED_KEYS.has(item)) throw new TypeError("wait: ask.of role name invalid");
      if (!askRoles.has(item)) throw new TypeError("wait: ask.of role \"" + item + "\" is not mapped on this version");
    }
    seenOf.add(item);
    of.push(item);
  }
  if (!isPlainText(raw.say, 1, 200, 800)) throw new TypeError("wait: ask.say must be 1 to 200 plain-text code points without control or BiDi characters");
  let about;
  if (raw.about !== undefined) {
    if (typeof raw.about !== "string" || raw.about.length === 0 || !raw.about.isWellFormed() || Buffer.byteLength(raw.about) > 255 || CONTROL.test(raw.about) || raw.about.includes("/")) {
      throw new TypeError("wait: ask.about must be a valid atom id");
    }
    about = raw.about;
  }
  const form = raw.form !== undefined ? parseForm(raw.form) : undefined;
  let answers;
  if (raw.answers !== undefined) {
    if (!Array.isArray(raw.answers) || raw.answers.length < 1 || raw.answers.length > 8) throw new TypeError("wait: ask.answers must have 1 to 8 items");
    const seenNames = new Set();
    answers = [];
    for (const entry of raw.answers) {
      if (!isObj(entry) || !onlyKeys(entry, ["name", "label", "form"])) throw new TypeError("wait: ask.answers item must be { name, label, form? }");
      if (typeof entry.name !== "string" || !MESSAGE.test(entry.name) || seenNames.has(entry.name)) throw new TypeError("wait: ask.answers name invalid or duplicate");
      if (!isPlainText(entry.label, 1, 64)) throw new TypeError("wait: ask.answers label invalid");
      if (entry.form !== undefined && (entry.form !== false || form === undefined)) throw new TypeError("wait: ask.answers form may only be false when ask.form is present");
      seenNames.add(entry.name);
      answers.push({ name: entry.name, label: entry.label, ...(entry.form === false ? { form: false } : {}) });
    }
  }
  let effectiveFor;
  if (forNames === undefined) {
    if (answers === undefined) throw new TypeError("wait: ask requires for or ask.answers");
    effectiveFor = answers.map(a => a.name);
  } else {
    if (answers !== undefined && !answers.every(a => forNames.includes(a.name))) throw new TypeError("wait: every ask.answers name must appear in for");
    effectiveFor = forNames;
  }
  const ask = {
    of,
    say: raw.say,
    ...(form !== undefined ? { form } : {}),
    ...(answers !== undefined ? { answers } : {}),
    ...(about !== undefined ? { about } : {}),
  };
  const askText = JSON.stringify(ask);
  const askBytes = Buffer.byteLength(askText);
  if (askBytes > ASK_BYTES) throw new RangeError("wait: ask is " + askBytes + " bytes and may be " + ASK_BYTES + " at most");
  return { askText, forNames: effectiveFor };
}

/** RN2, AS1 to AS3: `context.wait` of one run: it fails, inside the flow, where what it is given is none of what a wait says. */
function waiting(id, ends, askRoles, askDirect) {
  return function wait(said) {
    if (said === null || typeof said !== "object" || Array.isArray(said)) throw new TypeError("wait: what a wait says is an object: for, until, keep, tell, ask");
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
    if (said.ask !== undefined) {
      const parsed = parseAsk(said.ask, wait.for, askRoles, askDirect);
      wait.for = parsed.forNames;
      wait.ask = parsed.askText;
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

/** VT6: a secret name of Flownet's declared form (`doc.secrets`). */
const SECRET_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** VT6: pending `context.secret` requests per active run id (FIFO on the single ordered IPC channel). */
const secretQueues = new Map();

/**
 * F7, VT6: what a flow asks of a secret, answered by Atom alone over IPC at the moment of the
 * read; a name not of Flownet's form or for a run not on its way answers `undefined`.
 */
function secretOf(id) {
  return function secret(name) {
    if (typeof name !== "string" || !SECRET_NAME.test(name) || !runs.has(id) || gone) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve, reject) => {
      let queue = secretQueues.get(id);
      if (queue === undefined) {
        queue = [];
        secretQueues.set(id, queue);
      }
      queue.push({ resolve, reject });
      try {
        process.send({ kind: "secret", id, name });
      } catch {
        queue.pop();
        if (queue.length === 0) secretQueues.delete(id);
        resolve(undefined);
      }
    });
  };
}

/** F7, TR8, RN1, AS3, VT6: one `new Engine(context)` and one `flow(name).run(params)`; `context` holds what the run was asked by, a request or a trigger, the signal, the run this leg is of, the way to wait, and `secret`. */
async function run({ id, flow, params, request, trigger, run, ends, ask }) {
  const stopping = new AbortController();
  runs.set(id, stopping);
  let answer;
  try {
    const askRoles = new Set(Array.isArray(ask?.roles) ? ask.roles : []);
    const askDirect = ask?.direct === true;
    const wait = waiting(id, ends, askRoles, askDirect);
    const secret = secretOf(id);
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
  const pending = secretQueues.get(id);
  if (pending !== undefined) {
    secretQueues.delete(id);
    for (const entry of pending) entry.resolve(undefined);
  }
  process.send(answer);
  rest();
}

process.on("disconnect", () => {
  gone = true;
  for (const pending of secretQueues.values()) {
    for (const entry of pending) entry.resolve(undefined);
  }
  secretQueues.clear();
  rest();
});
process.on("message", message => {
  if (message === null || typeof message !== "object") return;
  // VT6: Atom's answer to a `context.secret(name)` read.
  if (message.secret !== undefined) {
    const queue = secretQueues.get(message.secret);
    const entry = queue?.shift();
    if (queue !== undefined && queue.length === 0) secretQueues.delete(message.secret);
    if (entry !== undefined) {
      if (message.failed === true) entry.reject(new Error("secret read limit exceeded"));
      else entry.resolve(typeof message.value === "string" ? message.value : undefined);
    }
    return;
  }
  // F10: a run is told to stop.
  if (message.stop !== undefined) runs.get(message.stop)?.abort();
  else void run(message);
});
process.send({ ready: true });
