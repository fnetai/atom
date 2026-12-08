// The mark of a page: where the next one begins. It is sealed, so that it can be read
// only by an Atom on the same store and only for the list it was made for. What it holds
// (a name, a path) may be something the one who carries it may not see.

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { AtomError } from "../../contract/model";

const IV = 12;
const TAG = 16;
/**
 * What a mark holds is filled up to a whole number of blocks before it is sealed, so that
 * the length of a mark does not tell the length of a name. A name is at most 255 bytes:
 * every mark of a list of children has the same length. The mark of a subtree holds a
 * path, and is one, two or three blocks long with the depth of the atom it stands for,
 * which whoever reads the subtree is shown anyway.
 */
const BLOCK = 320;
/**
 * The longest thing a mark holds is the path of an atom at the deepest level: 64 ids of 12
 * characters and the separators between them, 831 bytes, which is three blocks. What is
 * longer than a mark of three blocks was not made by Atom, and is refused before any of
 * it is read.
 */
const MOST_BLOCKS = 3;
const LONGEST = Math.ceil(((IV + TAG + MOST_BLOCKS * BLOCK) * 4) / 3);
const NO_SALT = Buffer.alloc(0);

export class Marks {
  readonly #key: Buffer;

  /** `key`: the key of the store, 32 bytes as 64 hex digits. */
  constructor(key: string) {
    this.#key = Buffer.from(key, "hex");
    if (this.#key.length !== 32) throw new AtomError("store.failed", "the key of the marks is not 32 bytes");
  }

  /** A mark for `place` in the list named by `list`. */
  seal(list: string, place: string): string {
    const text = Buffer.from(place, "utf8");
    const blocks = Math.ceil((2 + text.length) / BLOCK);
    // Atom gives no mark that it would refuse.
    if (blocks > MOST_BLOCKS) throw new AtomError("store.failed", "a place that is longer than a mark can hold");
    const filled = Buffer.alloc(blocks * BLOCK);
    filled.writeUInt16BE(text.length, 0);
    text.copy(filled, 2);

    const iv = randomBytes(IV);
    const cipher = createCipheriv("aes-256-gcm", this.#keyOf(list), iv);
    const sealed = Buffer.concat([cipher.update(filled), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
  }

  /** The place a mark stands for, when Atom made it for this list; `page.invalid` otherwise. */
  open(list: string, mark: string): string {
    try {
      if (mark.length > LONGEST) throw new Error("longer than a mark");
      const raw = Buffer.from(mark, "base64url");
      if (raw.length < IV + TAG + BLOCK || (raw.length - IV - TAG) % BLOCK !== 0) throw new Error("not the size of a mark");
      const decipher = createDecipheriv("aes-256-gcm", this.#keyOf(list), raw.subarray(0, IV));
      decipher.setAuthTag(raw.subarray(IV, IV + TAG));
      const filled = Buffer.concat([decipher.update(raw.subarray(IV + TAG)), decipher.final()]);
      const length = filled.readUInt16BE(0);
      if (2 + length > filled.length) throw new Error("not the size it says");
      return filled.subarray(2, 2 + length).toString("utf8");
    } catch {
      throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
    }
  }

  /**
   * Each list has a key of its own, made from the key of the store and the name of the
   * list. So a mark of one list is nothing to another, and the number of marks that one
   * key seals, which this way of sealing bounds, is counted for each list alone. The name
   * goes in as its digest: a name of any length makes a key.
   */
  #keyOf(list: string): Buffer {
    const name = createHash("sha256").update(list, "utf8").digest();
    return Buffer.from(hkdfSync("sha256", this.#key, NO_SALT, name, 32));
  }
}

/** A key for the marks of a store, from the system's generator. */
export function newKey(): string {
  return randomBytes(32).toString("hex");
}
