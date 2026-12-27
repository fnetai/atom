// AG14: invisible-character marking for agent-chosen text, kept in its own module so Home's
// shared static chunk stays lean (SH4) while still sharing one rule across rows and details.

const controlPicture = (char: string): string =>
  String.fromCodePoint(char === "\u007f" ? 0x2421 : 0x2400 + char.codePointAt(0)!);

const visibleCodePoint = (char: string): string =>
  `\u2039U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}\u203a`;

const AGENT_INVISIBLE_ALWAYS =
  /[\u00ad\u034f\u115f\u1160\u200b\u2028\u2029\u2060-\u2064\u3164\uffa0]|[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const EMOJI_PICT = /\p{Extended_Pictographic}/u;
const EMOJI_MOD = /\p{Emoji_Modifier}/u;
const JOINER_SCRIPT =
  /[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Syriac}\p{Script=Thaana}]/u;

export interface AgentShownOptions {
  /** Mark U+200C and U+200D visibly even inside emoji sequences or scripts that normally use them. */
  forceJoiners?: boolean;
  /** Keep `\n` (U+000A) intact while still neutralizing other C0 controls (including `\r`). */
  keepNewlines?: boolean;
}

/**
 * AG14: neutralizes controls, BiDi overrides/isolates, and invisible/filler/variation-selector
 * characters in agent-chosen text while leaving benign emoji ZWJ sequences and script ZWNJ/ZWJ
 * intact unless `forceJoiners` is set.
 */
export function agentShown(text: string, opts?: AgentShownOptions): string {
  const forceJoiners = opts?.forceJoiners === true;
  const keepNewlines = opts?.keepNewlines === true;
  const chars = Array.from(text);
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0)!;
    if (keepNewlines && cp === 0x0a) {
      out += ch;
      continue;
    }
    if (cp <= 0x1f || cp === 0x7f) {
      out += controlPicture(ch);
      continue;
    }
    if (cp === 0x200c || cp === 0x200d) {
      if (!forceJoiners && i > 0 && i + 1 < chars.length) {
        const prev = chars[i - 1]!;
        const next = chars[i + 1]!;
        const prevPrev = i > 1 ? chars[i - 2]! : "";
        const emojiJoin =
          cp === 0x200d &&
          EMOJI_PICT.test(next) &&
          (EMOJI_PICT.test(prev) ||
            ((prev === "\ufe0f" || EMOJI_MOD.test(prev)) && EMOJI_PICT.test(prevPrev)));
        const scriptJoin = JOINER_SCRIPT.test(prev) && JOINER_SCRIPT.test(next);
        if (emojiJoin || scriptJoin) {
          out += ch;
          continue;
        }
      }
      out += visibleCodePoint(ch);
      continue;
    }
    if (cp >= 0xfe00 && cp <= 0xfe0f) {
      const prev = i > 0 ? chars[i - 1]! : "";
      const next = i + 1 < chars.length ? chars[i + 1]! : "";
      const isKeycap = cp === 0xfe0f && /[0-9#*]/.test(prev) && next === "\u20e3";
      if (EMOJI_PICT.test(prev) || isKeycap) {
        out += ch;
      } else {
        out += visibleCodePoint(ch);
      }
      continue;
    }
    if (
      (cp >= 0x80 && cp <= 0x9f) ||
      cp === 0x061c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069) ||
      cp === 0xfeff
    ) {
      out += visibleCodePoint(ch);
      continue;
    }
    AGENT_INVISIBLE_ALWAYS.lastIndex = 0;
    if (AGENT_INVISIBLE_ALWAYS.test(ch)) {
      out += visibleCodePoint(ch);
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * AG14: escapes C1 controls (U+007F-U+009F), soft-hyphen / zero-width / word-joiner / filler /
 * variation-selector / line-separator invisibles (U+00AD, U+034F, U+061C, U+115F-U+1160,
 * U+200B-U+200F, U+2028-U+202E, U+2060-U+2064, U+2066-U+2069, U+3164, U+FE00-U+FE0F, U+FEFF,
 * U+FFA0), and supplementary-plane Tag / IVS characters (U+E0000-U+E007F, U+E0100-U+E01EF)
 * using valid RFC 8259 UTF-16 `\uXXXX` / surrogate-pair escapes for raw request previews.
 */
export function escapeAgentWireJson(json: string): string {
  return json.replace(
    /[\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0]|[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu,
    char => {
      const cp = char.codePointAt(0)!;
      if (cp <= 0xffff) {
        return `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`;
      }
      const hi = 0xd800 + ((cp - 0x10000) >> 10);
      const lo = 0xdc00 + ((cp - 0x10000) & 0x3ff);
      return `\\u${hi.toString(16).toUpperCase()}\\u${lo.toString(16).toUpperCase()}`;
    },
  );
}
