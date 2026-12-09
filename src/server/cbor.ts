// What a passkey's answer is written in (RFC 8949, CBOR): only what WebAuthn uses — whole
// numbers, bytes, text, arrays, maps, and false, true and null — and no more than is sent.

import { AtomError } from "../../contract/model";

export type Cbor = number | Uint8Array | string | Cbor[] | Map<Cbor, Cbor> | boolean | null;

/** At most this deep: an answer is a map of maps, not a tree that runs a stack out. */
const DEPTH = 8;

/** The value at the start of `bytes`, and how many bytes it took. What is not CBOR as WebAuthn writes it is `input.invalid`. */
export function decode(bytes: Uint8Array, at = 0, depth = 0): { value: Cbor; next: number } {
  if (depth > DEPTH) throw bad("nested too deep");
  if (at >= bytes.length) throw bad("cut short");
  const first = bytes[at]!;
  const major = first >> 5;
  const info = first & 31;
  let next = at + 1;
  let length: number;
  if (info < 24) length = info;
  else if (info <= 27) {
    const size = 1 << (info - 24);
    if (next + size > bytes.length) throw bad("cut short");
    length = 0;
    for (let i = 0; i < size; i++) length = length * 256 + bytes[next + i]!;
    if (!Number.isSafeInteger(length)) throw bad("a number too large");
    next += size;
  } else throw bad("a length that is not said");
  switch (major) {
    case 0:
      return { value: length, next };
    case 1:
      return { value: -1 - length, next };
    case 2:
    case 3: {
      if (next + length > bytes.length) throw bad("cut short");
      const piece = bytes.subarray(next, next + length);
      if (major === 2) return { value: new Uint8Array(piece), next: next + length };
      try {
        return { value: new TextDecoder("utf-8", { fatal: true }).decode(piece), next: next + length };
      } catch {
        throw bad("text that is not UTF-8");
      }
    }
    case 4: {
      const items: Cbor[] = [];
      for (let i = 0; i < length; i++) {
        const item = decode(bytes, next, depth + 1);
        items.push(item.value);
        next = item.next;
      }
      return { value: items, next };
    }
    case 5: {
      const map = new Map<Cbor, Cbor>();
      for (let i = 0; i < length; i++) {
        const key = decode(bytes, next, depth + 1);
        const value = decode(bytes, key.next, depth + 1);
        map.set(key.value, value.value);
        next = value.next;
      }
      return { value: map, next };
    }
    case 7:
      if (info === 20) return { value: false, next };
      if (info === 21) return { value: true, next };
      if (info === 22) return { value: null, next };
      throw bad("a simple value WebAuthn does not use");
    default:
      throw bad("a tag WebAuthn does not use");
  }
}

/** The one value that is all of `bytes`. */
export function decodeAll(bytes: Uint8Array): Cbor {
  const { value, next } = decode(bytes);
  if (next !== bytes.length) throw bad("more after its end");
  return value;
}

function bad(what: string): AtomError {
  return new AtomError("input.invalid", `a passkey's answer: ${what}`);
}
