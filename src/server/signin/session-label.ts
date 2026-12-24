// #297 (Part 6a): short, privacy-preserving browser/system display hint computed at sign-in
// from the request's User-Agent header: family and OS only (no version, no IP/address, no
// location, and the raw header is never stored). Pure display hint, never used for decisions.

function browserFamily(ua: string): string | null {
  if (/\b(Edg|EdgiOS|EdgA)\//i.test(ua)) return "Edge";
  if (/\b(OPR|OPT)\//i.test(ua)) return "Opera";
  if (/\b(Firefox|FxiOS)\//i.test(ua)) return "Firefox";
  if (/\bBrave\b/i.test(ua)) return "Brave";
  if (/\b(Chrome|CriOS)\//i.test(ua)) return "Chrome";
  if (/\bChromium\//i.test(ua)) return "Chromium";
  if (/\bSafari\//i.test(ua)) return "Safari";
  return null;
}

function systemName(ua: string): string | null {
  if (/\biPhone\b/i.test(ua)) return "iPhone";
  if (/\biPad\b/i.test(ua)) return "iPad";
  if (/\bAndroid\b/i.test(ua)) return "Android";
  if (/\bCrOS\b/i.test(ua)) return "ChromeOS";
  if (/\b(Macintosh|Mac OS X)\b/i.test(ua)) return "macOS";
  if (/\bWindows\b/i.test(ua)) return "Windows";
  if (/\bLinux\b/i.test(ua)) return "Linux";
  return null;
}

/**
 * Extracts a short family-and-system display hint from a User-Agent header (e.g. `"Safari on iPhone"`,
 * `"Chrome on macOS"`). Returns `undefined` when nothing recognizable is present so callers omit the
 * field and display `"A browser"`.
 */
export function sessionLabelFromUserAgent(ua: string | null | undefined): string | undefined {
  if (typeof ua !== "string") return undefined;
  const trimmed = ua.trim();
  if (trimmed === "") return undefined;
  // Cap inspection length to avoid scanning adversarial multi-kilobyte headers.
  const sample = trimmed.slice(0, 512);
  const family = browserFamily(sample);
  const system = systemName(sample);
  // iPadOS Safari sends a Macintosh User-Agent by default, so Safari + macOS cannot tell a Mac from an iPad.
  if (family === "Safari" && system === "macOS") return "Safari on a Mac or iPad";
  if (family !== null && system !== null) return `${family} on ${system}`;
  if (family !== null) return family;
  if (system !== null) return `Browser on ${system}`;
  return undefined;
}
