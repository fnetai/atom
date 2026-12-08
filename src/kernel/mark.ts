// The mark of a page: where the next one begins. It is sealed with a key the store keeps,
// so that it can be read only by an Atom on that store and only for the list it was made
// for. What it holds (a name, a path) may be something the one who carries it may not see.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { AtomError } from "../../contract/model";

const IV = 12;
const TAG = 16;

export class Marks {
  readonly #key: Buffer;

  /** `key`: 32 bytes as 64 hex digits. */
  constructor(key: string) {
    this.#key = Buffer.from(key, "hex");
    if (this.#key.length !== 32) throw new AtomError("store.failed", "the key of the marks is not 32 bytes");
  }

  /** A mark for `place` in the list named by `list`. */
  seal(list: string, place: string): string {
    const iv = randomBytes(IV);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(list, "utf8"));
    const sealed = Buffer.concat([cipher.update(place, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
  }

  /** The place a mark stands for, when Atom made it for this list; `page.invalid` otherwise. */
  open(list: string, mark: string): string {
    try {
      const raw = Buffer.from(mark, "base64url");
      if (raw.length < IV + TAG) throw new Error("too short");
      const decipher = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, IV));
      decipher.setAAD(Buffer.from(list, "utf8"));
      decipher.setAuthTag(raw.subarray(IV, IV + TAG));
      return Buffer.concat([decipher.update(raw.subarray(IV + TAG)), decipher.final()]).toString("utf8");
    } catch {
      throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
    }
  }
}
