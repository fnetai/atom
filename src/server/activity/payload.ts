// AC2 (#205): bounded, key-redacted, prototype-safe run input & result previews for
// `GET /api/v1/activity/runs/<id>` (strictly gated to `canCancelAsReader(asker, admin) && getsEntry`).
// Never alters raw `RN15` `value`, never exposes forbidden run fields (`kept`, `key`, `waited`,
// `ask`, `asked`, `by`, `message.by`, `message.asked`, `change.number`, `change.by`, `change.path`,
// HTTP headers, or vault secrets), and guarantees <= 8 KiB serialized per section in single-pass O(budget).

import type { Id, Json, JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Run } from "../runs/said";
import { saidOf } from "../triggers/said";
import type { BudgetedAccess } from "./access";

export const PAYLOAD_MAX_DEPTH = 6;
export const PAYLOAD_MAX_ITEMS = 32;
export const PAYLOAD_MAX_STRING = 512;
export const PAYLOAD_MAX_NODES = 256;
export const PAYLOAD_MAX_BYTES = 8 * 1024;
export const PAYLOAD_CHANGES_AT_MOST = 20;

const REDACTED = "[redacted]";
const ELLIPSIS = "…";

const SENSITIVE_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "apikey",
  "accesskey",
  "privatekey",
  "clientsecret",
  "signingsecret",
  "webhooksecret",
  "authorization",
  "cookie",
  "credential",
  "credentials",
  "bearer",
  "jwt",
  "sessionid",
  "csrf",
  "xsrf",
  "signature",
  "sig",
  "hmac",
]);

const QUERY_EXTRA_SENSITIVE = new Set(["key", "auth"]);

const SENSITIVE_PAIRS = new Set([
  "api_key",
  "access_key",
  "private_key",
  "client_secret",
  "signing_secret",
  "webhook_secret",
  "session_id",
]);

/** Splits a key on camelCase boundaries and punctuation in strict O(N) time, returning lowercase word segments. */
function keySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Returns true if an object key (or query param key) looks like a credential or secret. */
export function isSensitiveKey(key: string, extraQuery = false): boolean {
  const segs = keySegments(key);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (SENSITIVE_WORDS.has(seg)) return true;
    if (extraQuery && QUERY_EXTRA_SENSITIVE.has(seg)) return true;
    if (i + 1 < segs.length && SENSITIVE_PAIRS.has(`${seg}_${segs[i + 1]!}`)) return true;
  }
  return false;
}

/** Linear-time check for unmistakable PEM private keys or HTTP Bearer credential strings. */
export function isSensitiveString(value: string): boolean {
  return value.includes("-----BEGIN ") || /^Bearer\s+\S/i.test(value);
}

/** Surrogate-pair-safe code-point truncation (matching `agents.ts`). */
export function truncateCodePoints(text: string, max: number): { text: string; truncated: boolean } {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (count >= max) return { text: `${text.slice(0, i)}${ELLIPSIS}`, truncated: true };
    count++;
    i += step;
  }
  return { text, truncated: false };
}

export interface PayloadPreview {
  value: Json;
  truncated?: true;
  redacted?: true;
}

interface Budget {
  nodes: number;
  bytes: number;
  maxBytes: number;
  truncated: boolean;
  redacted: boolean;
}

/** Single-pass O(budget) recursive sanitizer with key/value redaction and prototype-safe objects. */
export function sanitizePayloadValue(
  raw: Json,
  opts: { extraQueryKeys?: boolean; maxBytes?: number } = {},
): PayloadPreview {
  const maxBytes = Math.max(64, Math.min(PAYLOAD_MAX_BYTES, opts.maxBytes ?? PAYLOAD_MAX_BYTES));
  const extraQuery = opts.extraQueryKeys === true;
  // Reserve wrapper overhead (`{"value":,"truncated":true,"redacted":true}` <= 48 bytes) so the
  // entire serialized PayloadPreview strictly obeys `<= maxBytes`.
  const WRAPPER_RESERVE = 48;
  const valueBudget = Math.max(32, maxBytes - WRAPPER_RESERVE);
  const budget: Budget = {
    nodes: 0,
    bytes: 0,
    maxBytes: valueBudget,
    truncated: false,
    redacted: false,
  };

  const walk = (val: Json, depth: number): Json => {
    if (budget.nodes >= PAYLOAD_MAX_NODES || budget.bytes >= budget.maxBytes) {
      budget.truncated = true;
      return ELLIPSIS;
    }
    budget.nodes++;

    if (val === null || typeof val === "boolean") {
      budget.bytes += val === null ? 4 : val ? 4 : 5;
      return val;
    }
    if (typeof val === "number") {
      const safe = Number.isFinite(val) ? val : null;
      budget.bytes += safe === null ? 4 : String(safe).length;
      return safe;
    }
    if (typeof val === "string") {
      if (isSensitiveString(val)) {
        budget.redacted = true;
        budget.bytes += REDACTED.length + 2;
        return REDACTED;
      }
      const clipped = truncateCodePoints(val, PAYLOAD_MAX_STRING);
      if (clipped.truncated) budget.truncated = true;
      const strBytes = Buffer.byteLength(clipped.text) + 2;
      if (budget.bytes + strBytes > budget.maxBytes) {
        budget.truncated = true;
        const room = Math.max(16, budget.maxBytes - budget.bytes - 8);
        const shorter = truncateCodePoints(clipped.text, Math.min(PAYLOAD_MAX_STRING, Math.floor(room / 2)));
        budget.bytes += Buffer.byteLength(shorter.text) + 2;
        return shorter.text;
      }
      budget.bytes += strBytes;
      return clipped.text;
    }

    if (depth >= PAYLOAD_MAX_DEPTH) {
      budget.truncated = true;
      budget.bytes += 5;
      return ELLIPSIS;
    }

    if (Array.isArray(val)) {
      budget.bytes += 2;
      const out: Json[] = [];
      const limit = Math.min(val.length, PAYLOAD_MAX_ITEMS);
      if (val.length > PAYLOAD_MAX_ITEMS) budget.truncated = true;
      for (let i = 0; i < limit; i++) {
        if (budget.nodes >= PAYLOAD_MAX_NODES || budget.bytes + 4 >= budget.maxBytes) {
          budget.truncated = true;
          break;
        }
        budget.bytes += 1;
        out.push(walk(val[i]!, depth + 1));
      }
      return out;
    }

    // Plain JSON object: build prototype-safe object so `"__proto__"` stays an ordinary own key.
    budget.bytes += 2;
    const out = Object.create(null) as Record<string, Json>;
    const keys = Object.keys(val);
    const limit = Math.min(keys.length, PAYLOAD_MAX_ITEMS);
    if (keys.length > PAYLOAD_MAX_ITEMS) budget.truncated = true;
    for (let i = 0; i < limit; i++) {
      if (budget.nodes >= PAYLOAD_MAX_NODES || budget.bytes + 8 >= budget.maxBytes) {
        budget.truncated = true;
        break;
      }
      const key = keys[i]!;
      const clippedKey = truncateCodePoints(key, PAYLOAD_MAX_STRING);
      if (clippedKey.truncated) budget.truncated = true;
      const keyBytes = Buffer.byteLength(clippedKey.text) + 4;
      if (budget.bytes + keyBytes >= budget.maxBytes) {
        budget.truncated = true;
        break;
      }
      budget.bytes += keyBytes;
      if (isSensitiveKey(key, extraQuery)) {
        budget.redacted = true;
        budget.nodes++;
        budget.bytes += REDACTED.length + 2;
        out[clippedKey.text] = REDACTED;
      } else {
        out[clippedKey.text] = walk((val as Record<string, Json>)[key]!, depth + 1);
      }
    }
    return out;
  };

  let value = walk(raw, 0);
  // Hard post-serialization byte guarantee on the full wrapped PayloadPreview.
  const makeOut = (v: Json): PayloadPreview => {
    const out = Object.create(null) as Record<string, Json>;
    out.value = v;
    if (budget.truncated) out.truncated = true;
    if (budget.redacted) out.redacted = true;
    return out as unknown as PayloadPreview;
  };
  let preview = makeOut(value);
  if (Buffer.byteLength(JSON.stringify(preview)) > maxBytes) {
    budget.truncated = true;
    preview = makeOut(ELLIPSIS);
  }
  return preview;
}

/** AC2 (#205): builds the bounded, redacted `input` block for `GET /api/v1/activity/runs/<id>`. */
export async function buildRunInput(
  tx: KernelReader,
  access: BudgetedAccess,
  run: Run,
): Promise<JsonObject> {
  const input = Object.create(null) as Record<string, Json>;

  // 1. Gateway request metadata (no HTTP headers exist on `Run.request`, F7).
  if (run.request !== undefined) {
    const reqObj = Object.create(null) as Record<string, Json>;
    reqObj.method = run.request.method;
    reqObj.path = truncateCodePoints(`/${run.request.path.join("/")}`, PAYLOAD_MAX_STRING).text;
    if (Object.keys(run.request.query).length > 0) {
      reqObj.query = sanitizePayloadValue(run.request.query, {
        extraQueryKeys: true,
        maxBytes: 2 * 1024,
      }) as unknown as Json;
    }
    input.request = reqObj;
  }

  // 2. Trigger metadata (time: `{ kind: "time", due }`; change: W3/P18/C8-filtered changes).
  if (run.trigger !== undefined) {
    const trigObj = Object.create(null) as Record<string, Json>;
    if ("due" in run.trigger) {
      trigObj.kind = "time";
      trigObj.due = run.trigger.due;
    } else {
      trigObj.kind = "change";
      trigObj.count = run.trigger.changes.length;
      trigObj.missed = run.trigger.missed;
      // Live W3/P18/C8 check on the trigger's watched folder (`on.under`): if unreadable, omit `changes` completely.
      const triggerAtom = await tx.get(run.source);
      const says = triggerAtom !== null ? saidOf(triggerAtom.doc) : null;
      let canReadUnder = false;
      if (says !== null && "on" in says && says.on !== undefined) {
        const underPlace = await access.getPlace(says.on.under);
        if (underPlace !== null && !(await access.isSecretPlace(underPlace))) {
          canReadUnder = (await access.canPlace(underPlace, "atom.get", true)) === true;
        }
      }
      if (canReadUnder) {
        const rawChanges = run.trigger.changes;
        const limit = Math.min(rawChanges.length, PAYLOAD_CHANGES_AT_MOST);
        const list: Json[] = [];
        for (let i = 0; i < limit; i++) {
          const c = rawChanges[i]!;
          let atomSummary: Json = null;
          const livePlace = await access.getPlace(c.id);
          if (livePlace !== null) {
            if (!(await access.isSecretPlace(livePlace)) && (await access.canPlace(livePlace, "atom.get", false)) === true) {
              const a = Object.create(null) as Record<string, Json>;
              a.id = livePlace.id;
              a.name = livePlace.name;
              a.type = livePlace.type;
              atomSummary = a;
            }
          } else if (c.parent_id !== null) {
            // Atom was removed: check parent readability before showing its last recorded name/type.
            const parentPlace = await access.getPlace(c.parent_id);
            if (parentPlace !== null && !(await access.isSecretPlace(parentPlace)) && (await access.canPlace(parentPlace, "atom.get", false)) === true) {
              const a = Object.create(null) as Record<string, Json>;
              a.id = c.id;
              a.name = c.name;
              a.type = c.type;
              atomSummary = a;
            }
          }
          const entry = Object.create(null) as Record<string, Json>;
          entry.kind = c.kind;
          entry.at = c.at;
          entry.atom = atomSummary;
          list.push(entry);
        }
        trigObj.changes = list;
        if (rawChanges.length > PAYLOAD_CHANGES_AT_MOST) trigObj.truncated = true;
      }
    }
    input.trigger = trigObj;
  }

  // 3. Flow params (bounded & redacted).
  input.params = sanitizePayloadValue(run.params, { maxBytes: 4 * 1024 }) as unknown as Json;

  // 4. Current wait-ending message (if present on owed/running legs; strictly omits `by` and `asked`).
  if (run.message !== undefined) {
    const msgObj = Object.create(null) as Record<string, Json>;
    msgObj.name = run.message.name;
    msgObj.at = new Date(run.message.at).toISOString();
    if (run.message.data !== undefined) {
      msgObj.data = sanitizePayloadValue(run.message.data, { maxBytes: 2 * 1024 }) as unknown as Json;
    }
    input.message = msgObj;
  }

  // Enforce hard 8 KiB combined serialized ceiling across the entire `input` section.
  if (Buffer.byteLength(JSON.stringify(input)) > PAYLOAD_MAX_BYTES) {
    if (input.params !== undefined) {
      const prev = input.params as unknown as PayloadPreview;
      const clipped = Object.create(null) as Record<string, Json>;
      clipped.value = ELLIPSIS;
      clipped.truncated = true;
      if (prev.redacted) clipped.redacted = true;
      input.params = clipped;
    }
    if (Buffer.byteLength(JSON.stringify(input)) > PAYLOAD_MAX_BYTES && input.message !== undefined) {
      const msg = input.message as Record<string, Json>;
      if (msg.data !== undefined) {
        const prev = msg.data as unknown as PayloadPreview;
        const clipped = Object.create(null) as Record<string, Json>;
        clipped.value = ELLIPSIS;
        clipped.truncated = true;
        if (prev.redacted) clipped.redacted = true;
        msg.data = clipped;
      }
    }
    if (Buffer.byteLength(JSON.stringify(input)) > PAYLOAD_MAX_BYTES && input.request !== undefined) {
      const req = input.request as Record<string, Json>;
      if (req.query !== undefined) {
        const prev = req.query as unknown as PayloadPreview;
        const clipped = Object.create(null) as Record<string, Json>;
        clipped.value = ELLIPSIS;
        clipped.truncated = true;
        if (prev.redacted) clipped.redacted = true;
        req.query = clipped;
      }
    }
    if (Buffer.byteLength(JSON.stringify(input)) > PAYLOAD_MAX_BYTES && input.trigger !== undefined) {
      const trig = input.trigger as Record<string, Json>;
      if (Array.isArray(trig.changes)) {
        while (trig.changes.length > 0 && Buffer.byteLength(JSON.stringify(input)) > PAYLOAD_MAX_BYTES) {
          trig.changes.pop();
        }
        trig.truncated = true;
      }
    }
    if (Buffer.byteLength(JSON.stringify(input)) > PAYLOAD_MAX_BYTES && input.request !== undefined) {
      const req = input.request as Record<string, Json>;
      if (typeof req.path === "string") {
        req.path = truncateCodePoints(req.path, PAYLOAD_MAX_STRING).text;
      }
    }
  }

  return input;
}

/** AC2 (#205): builds the bounded, redacted `result` block for a finished (`returned`) run. */
export function buildRunResult(run: Run, effectiveState: Run["state"]): JsonObject | undefined {
  if (effectiveState !== "returned") return undefined;
  if (run.value === undefined) {
    const out = Object.create(null) as Record<string, Json>;
    out.empty = true;
    return out;
  }
  return sanitizePayloadValue(run.value, { maxBytes: PAYLOAD_MAX_BYTES }) as unknown as JsonObject;
}
