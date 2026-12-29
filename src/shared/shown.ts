// MK13, MC9: zero-dependency BiDi, control-character, and RFC 8259 UTF-16 wire-escaping helpers
// shared across the shell, server, and CLI without coupling them.

const BIDI_AND_C1 = /[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const INVISIBLE_NAME = /[\u0000-\u001f\u007f-\u009f\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029\ufff9-\ufffb]/gu;

/** Strips control, BiDi, and default-ignorable/blank filler marks and trims; empty means nothing visible in the name. */
export const visibleChars = (s: string): string => s.replace(INVISIBLE_NAME, "").trim();

/** Returns `name`, or `"Untitled"` when it contains no visible characters. */
export const nameOrUntitled = (name: string): string => (visibleChars(name) === "" ? "Untitled" : name);

const controlPicture = (char: string): string =>
  String.fromCodePoint(char === "\u007f" ? 0x2421 : 0x2400 + char.codePointAt(0)!);

const visibleCodePoint = (char: string): string =>
  `\u2039U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}\u203a`;

/** MK13: replaces C0/C1 control and BiDi override/isolate marks with visible glyphs, without outer FSI/PDI (for use inside `<bdi dir="auto">`). */
export function plainShown(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, controlPicture).replace(BIDI_AND_C1, visibleCodePoint);
}

/**
 * MC9 (#200): like `plainShown`, but preserves benign multiline whitespace (`\n` U+000A and `\t` U+0009)
 * for JSON-encoded content values so multiline atoms round-trip cleanly without `␊` corruption, while still
 * neutralizing dangerous C0 controls (including `\r`, NUL, BEL, BS, ESC), DEL, C1 controls, and BiDi marks.
 */
export function plainTextShown(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, controlPicture).replace(BIDI_AND_C1, visibleCodePoint);
}

/**
 * MC9: escapes C1 controls (U+007F-U+009F), soft-hyphen / zero-width / word-joiner invisibles
 * (U+00AD, U+200B-U+200D, U+2060), BiDi controls (U+061C, U+200E, U+200F, U+202A-U+202E,
 * U+2066-U+2069, U+FEFF), and supplementary-plane Tag characters (U+E0000-U+E007F) using valid
 * RFC 8259 UTF-16 `\uXXXX` / surrogate-pair escapes (`\uDB40\uDC00`-`\uDB40\uDC7F`) so raw wire
 * bytes never carry unescaped invisible injection characters.
 */
export function escapeWireJson(json: string): string {
  return json.replace(/[\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]|[\u{E0000}-\u{E007F}]/gu, char => {
    const cp = char.codePointAt(0)!;
    if (cp <= 0xffff) {
      return `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`;
    }
    const hi = 0xd800 + ((cp - 0x10000) >> 10);
    const lo = 0xdc00 + ((cp - 0x10000) & 0x3ff);
    return `\\u${hi.toString(16).toUpperCase()}\\u${lo.toString(16).toUpperCase()}`;
  });
}
