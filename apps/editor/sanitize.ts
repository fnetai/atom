// FL16, FL18 (Threat 3): Markdown CommonMark rendering + strict DOMPurify sanitization.
// Four-layer Markdown XSS defense — Layer 1:
// - Explicit tag & attribute allowlist (forbidding script, iframe, object, embed, form, input,
//   button, style, svg, math, inline on*, `style` attr, `download` attr, data-*, aria-*).
// - Strict URI validation:
//   * `<a href>`: ONLY `http:`, `https:`, `mailto:`, or `#` fragments (never javascript:/vbscript:/data:/blob:).
//   * `<img src>`: ONLY raster `data:image/(png|jpeg|gif|webp);` URIs (explicitly excluding
//     `data:image/svg+xml` and external tracking pixels).

import createDOMPurify, { type WindowLike } from "dompurify";
import { Marked } from "marked";

const ALLOWED_TAGS = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "blockquote",
  "pre",
  "code",
  "em",
  "strong",
  "del",
  "s",
  "ul",
  "ol",
  "li",
  "a",
  "img",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "span",
  "sup",
  "sub",
  "details",
  "summary",
  "dl",
  "dt",
  "dd",
];

const ALLOWED_ATTR = ["href", "src", "alt", "title", "align", "colspan", "rowspan", "class", "start", "rel"];

const FORBID_TAGS = [
  "script",
  "iframe",
  "object",
  "embed",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "style",
  "svg",
  "math",
  "link",
  "meta",
  "base",
  "template",
  "noscript",
  "audio",
  "video",
  "source",
  "canvas",
  "portal",
];

const FORBID_ATTR = ["style", "download", "srcdoc", "srcset", "formaction", "ping", "xlink:href", "xmlns"];

const RASTER_DATA_URI_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_CLASS_RE = /^(?:md-check|language-[a-z0-9_-]{1,32})$/i;

/** Strips ASCII whitespace/control characters that browsers ignore inside URI schemes. */
function cleanUri(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
}

/** FL16: `<a href>` allows strictly `http:`, `https:`, `mailto:`, or `#` fragments. */
export function isAllowedLinkHref(raw: string): boolean {
  const uri = cleanUri(raw);
  if (uri === "") return false;
  if (uri.startsWith("#")) return true;
  if (uri.startsWith("//")) return false;
  const colon = uri.indexOf(":");
  if (colon <= 0) return false;
  const scheme = uri.slice(0, colon).toLowerCase();
  return scheme === "http" || scheme === "https" || scheme === "mailto";
}

/** Prefix for generated preview heading IDs so they can never clash with app DOM IDs. */
export const HEADING_ID_PREFIX = "md-h-";

const OVER_MARK_LIMIT = /\p{General_Category=M}{31}/u;
const CAP_MARK_RUN = /(\p{General_Category=M}{30})\p{General_Category=M}+/gu;

/** Produces a deterministic URL-safe slug for a Markdown heading or `#fragment`. */
export function slugifyHeading(raw: string): string {
  const safe = OVER_MARK_LIMIT.test(raw) ? raw.replace(CAP_MARK_RUN, "$1") : raw;
  const slug = safe
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "section";
}

/** Escapes any character outside printable ASCII (`0x20..0x7E`) in MK13 form (`‹U+XXXX›`). */
export function escapeNonPrintableAscii(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x20 && cp <= 0x7e) {
      out += ch;
    } else {
      out += `\u2039U+${cp.toString(16).toUpperCase().padStart(4, "0")}\u203A`;
    }
  }
  return out;
}

/**
 * FL16 / MK13: canonicalizes an allowed `http:`, `https:`, or `mailto:` link via `new URL()`
 * so IDN hosts appear in punycode (`xn--...`), paths are percent-encoded, and any remaining
 * non-ASCII or direction/control characters (such as `U+202E` in `mailto:`) render as `‹U+XXXX›`.
 */
export function formatDisplayLinkUrl(rawHref: string): { ok: true; href: string } | { ok: false } {
  const cleaned = cleanUri(rawHref);
  if (!isAllowedLinkHref(cleaned) || cleaned.startsWith("#")) return { ok: false };
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "mailto:") {
    return { ok: false };
  }
  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname === "") {
    return { ok: false };
  }
  return { ok: true, href: escapeNonPrintableAscii(parsed.href) };
}

/** FL16: `<img src>` allows strictly raster `data:image/(png|jpeg|gif|webp);base64,...` (never SVG or remote tracking pixels). */
export function isAllowedImageSrc(raw: string): boolean {
  const uri = cleanUri(raw);
  return RASTER_DATA_URI_RE.test(uri);
}

const markedInstance = new Marked({
  gfm: true,
  breaks: false,
  async: false,
  renderer: {
    // Render GFM task-list checkboxes as inert spans so `<input>` stays 100% forbidden in DOMPurify.
    checkbox({ checked }: { checked: boolean }) {
      return checked ? `<span class="md-check">&#9745;</span> ` : `<span class="md-check">&#9744;</span> `;
    },
  },
});

export interface MarkdownRenderer {
  /** Renders Markdown body (without frontmatter) into strictly sanitized HTML safe for `innerHTML`. */
  render(markdownBody: string): string;
}

/**
 * Creates a DOMPurify-backed CommonMark renderer bound to a browser `Window` (including an
 * origin-less `sandbox="allow-scripts allow-downloads"` iframe window).
 */
export function createMarkdownRenderer(win: WindowLike): MarkdownRenderer {
  const purify = createDOMPurify(win);

  purify.addHook("uponSanitizeAttribute", (node, data) => {
    const attr = data.attrName.toLowerCase();
    const tag = node.tagName.toLowerCase();

    if (attr === "href") {
      if (tag !== "a" || !isAllowedLinkHref(data.attrValue)) {
        data.keepAttr = false;
      } else {
        const cleaned = cleanUri(data.attrValue);
        const colon = cleaned.indexOf(":");
        data.attrValue =
          !cleaned.startsWith("#") && colon > 0
            ? `${cleaned.slice(0, colon).toLowerCase()}${cleaned.slice(colon)}`
            : cleaned;
      }
      return;
    }

    if (attr === "src") {
      if (tag !== "img" || !isAllowedImageSrc(data.attrValue)) {
        data.keepAttr = false;
      } else {
        data.attrValue = cleanUri(data.attrValue);
      }
      return;
    }

    if (attr === "class") {
      const kept = data.attrValue
        .split(/\s+/)
        .filter(tok => SAFE_CLASS_RE.test(tok))
        .join(" ");
      if (kept === "") {
        data.keepAttr = false;
      } else {
        data.attrValue = kept;
      }
      return;
    }

    if (attr === "target" || attr === "rel") {
      // Controlled strictly in `afterSanitizeAttributes` for safe external links only.
      data.keepAttr = false;
    }
  });

  purify.addHook("afterSanitizeAttributes", node => {
    if (node.tagName.toLowerCase() === "a") {
      const href = node.getAttribute("href");
      // No `target` attribute: SH8's sandbox intentionally omits `allow-popups`, so clicks are
      // handled in-app (showing the full address with Copy/Close rather than promising a new tab).
      node.removeAttribute("target");
      if (href !== null && /^https?:/i.test(href)) {
        node.setAttribute("rel", "noopener noreferrer");
      } else {
        node.removeAttribute("rel");
      }
      // Belt-and-suspenders: ensure `download` never survives.
      node.removeAttribute("download");
    }
    // Belt-and-suspenders: ensure `style` never survives on any element.
    node.removeAttribute("style");
  });

  return {
    render(markdownBody: string): string {
      const rawHtml = markedInstance.parse(markdownBody, { async: false });
      return purify.sanitize(rawHtml, {
        ALLOWED_TAGS,
        ALLOWED_ATTR,
        FORBID_TAGS,
        FORBID_ATTR,
        ALLOW_DATA_ATTR: false,
        ALLOW_ARIA_ATTR: false,
        RETURN_TRUSTED_TYPE: false,
      });
    },
  };
}
