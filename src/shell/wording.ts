// UX6, UX17: a program's name written as words until a label says it: `budget-planner` is
// "Budget planner", `updated_by` "Updated by", `pageCount` "Page count", `URLPath` "URL path";
// a known abbreviation in capitals. One list of abbreviations, here.

const ABBREVIATIONS = new Set(["id", "url", "uri", "html", "json", "yaml", "api"]);

/** `name` as words: its parts split at `_`, `-`, `.`, a space and a change of case, the first in capitals. */
export function asWords(name: string): string {
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s._-]+/)
    .filter(Boolean)
    .map(part => (ABBREVIATIONS.has(part.toLowerCase()) ? part.toUpperCase() : part.toLowerCase()));
  if (parts.length === 0) return name;
  const [first, ...rest] = parts;
  return [first!.charAt(0).toLocaleUpperCase("en") + first!.slice(1), ...rest].join(" ");
}
