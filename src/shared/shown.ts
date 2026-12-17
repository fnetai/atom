// MK13, MC9: zero-dependency BiDi, control-character, and RFC 8259 UTF-16 wire-escaping helpers
// shared across the shell, server, and CLI without coupling them.

/** MK13: replaces C0/C1 control and BiDi override/isolate marks with visible glyphs, without outer FSI/PDI (for use inside `<bdi dir="auto">`). */
export function plainShown(name: string): string {
  const signs = name.replace(/[\u0000-\u001f\u007f]/g, char => String.fromCodePoint(char === "\u007f" ? 0x2421 : 0x2400 + char.codePointAt(0)!));
  return signs.replace(/[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, char => `\u2039U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}\u203a`);
}

/**
 * MC9: escapes C1 controls (U+007F-U+009F), BiDi controls (U+061C, U+200E, U+200F, U+202A-U+202E,
 * U+2066-U+2069, U+FEFF), and supplementary-plane Tag characters (U+E0000-U+E007F) using valid
 * RFC 8259 UTF-16 `\uXXXX` / surrogate-pair escapes (`\uDB40\uDC00`-`\uDB40\uDC7F`) so raw wire
 * bytes never carry unescaped invisible injection characters.
 */
export function escapeWireJson(json: string): string {
  return json.replace(/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]|[\u{E0000}-\u{E007F}]/gu, char => {
    const cp = char.codePointAt(0)!;
    if (cp <= 0xffff) {
      return `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`;
    }
    const hi = 0xd800 + ((cp - 0x10000) >> 10);
    const lo = 0xdc00 + ((cp - 0x10000) & 0x3ff);
    return `\\u${hi.toString(16).toUpperCase()}\\u${lo.toString(16).toUpperCase()}`;
  });
}
