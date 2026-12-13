// G18: what a path in an archive may be, and which paths are one. Text is judged here, and
// nothing is written anywhere by it.

/** G18: a path is at most this long, and this many folders deep; a part of it, at most this long. */
export const PATH_BYTES = 1024;
export const FOLDERS_DEEP = 32;
export const PART_BYTES = 255;

/** The device names of Windows, which name no file there, with an extension or without; asked of a part in NFKC, so that `com¹` is `com1`. */
const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(\.|$)/i;
/** What is written and not seen, which some file systems leave out of a name. */
export const UNSEEN = /\p{Default_Ignorable_Code_Point}/u;
/** The control characters, C0 and C1, and DEL. */
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** G18: the parts of a path that an archive may hold, or null. A folder's path may end with one `/`. */
export function partsOf(path: string, folder: boolean): string[] | null {
  if (path === "" || Buffer.byteLength(path) > PATH_BYTES) return null;
  // UTF-8 as it was read (the reader refuses what is not), and in NFC.
  if (!path.isWellFormed() || path !== path.normalize("NFC")) return null;
  if (CONTROL.test(path) || UNSEEN.test(path) || path.includes("\\") || path.includes(":")) return null;
  const whole = folder && path.endsWith("/") ? path.slice(0, -1) : path;
  const parts = whole.split("/");
  if (parts.length > FOLDERS_DEEP + (folder ? 0 : 1)) return null;
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || Buffer.byteLength(part) > PART_BYTES) return null;
    if (part.endsWith(" ") || part.endsWith(".") || DEVICE.test(part.normalize("NFKC"))) return null;
  }
  return parts;
}

/**
 * G18: two paths are one when they are the same once each is put in NFKC, made upper case,
 * then lower case, and put in NFKC again: what a file system that folds letters takes for
 * one path is one here too, and a little more is.
 */
export function folded(path: string): string {
  return path.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");
}
