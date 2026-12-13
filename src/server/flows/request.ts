// F7: what a request says to a flow: what is left of the path after the address, the query,
// and, of a `POST`, a `PUT` or a `PATCH`, a JSON object as its body, which is the flow's
// params. Each is held to a length before anything is run.

import { AtomError, type JsonObject } from "../../../contract/model";
import { bodyOf } from "../changes";
import { isPart } from "../gateway/names";
import { read } from "../gateway/walk";

/** F7: what is left of the path is at most so many parts. */
export const PARTS_AT_MOST = 32;
/** F7: the query is at most so many names, each of so many bytes, with a value of so many. */
export const NAMES_AT_MOST = 64;
export const NAME_BYTES = 256;
export const VALUE_BYTES = 1024;
/** F7: the longest body, in bytes. */
export const BODY_BYTES = 64 * 1024;
/** F7: the methods that carry a body. */
const WITH_BODY = ["POST", "PUT", "PATCH"];

/** The parts left of the path as they read (GW5), a `/` at its end adding none; or null where one is no part, or they are too many. */
export function pathOf(left: readonly string[]): string[] | null {
  const parts = left.length > 0 && left.at(-1) === "" ? left.slice(0, -1) : left;
  if (parts.length > PARTS_AT_MOST) return null;
  const names = parts.map(read);
  return names.every(name => name !== null && isPart(name)) ? (names as string[]) : null;
}

/** The query as an object of texts: at most 64 names, each of 1 to 256 bytes and said once, with a value of at most 1,024 bytes. */
export function queryOf(search: string): Record<string, string> {
  const pairs = [...new URLSearchParams(search)];
  const wrong = new AtomError("input.invalid", `the query: at most ${NAMES_AT_MOST} names of 1 to ${NAME_BYTES} bytes, each once, with a value of at most ${VALUE_BYTES} bytes`);
  if (pairs.length > NAMES_AT_MOST) throw wrong;
  const names = new Set<string>();
  for (const [name, value] of pairs) {
    if (name === "" || Buffer.byteLength(name) > NAME_BYTES || Buffer.byteLength(value) > VALUE_BYTES || names.has(name)) throw wrong;
    names.add(name);
  }
  // Made of its pairs, not set name by name: a name such as `__proto__` is a name like any other.
  return Object.fromEntries(pairs);
}

/** The params: the JSON object of the body, said as `Content-Type: application/json`, of at most 64 KiB; `{}` where the method carries none. */
export async function paramsOf(req: Request): Promise<JsonObject> {
  return WITH_BODY.includes(req.method) ? bodyOf(req, BODY_BYTES, "request.too_large") : {};
}
