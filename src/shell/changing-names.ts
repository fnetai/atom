// Pure synchronous name helpers for atom sheets, kept separate from `changing-actions.ts`
// so sheets validate and prefill names without statically importing the lazy mutation chunk (SH4).

/** A name as it is sent: white space at its ends taken off. */
export const trimmed = (name: string): string => name.trim();

/** What is wrong with a name before it is sent, or null. */
export function nameWrong(name: string): string | null {
  const value = trimmed(name);
  if (value === "") return "A name is needed.";
  if (new TextEncoder().encode(value).length > 255) return "This name is too long.";
  return null;
}

/** MK3: "New folder", or the first of "New folder 2", "New folder 3" and on that no name of `taken` is. */
export function newFolderName(taken: readonly string[]): string {
  const names = new Set(taken);
  if (!names.has("New folder")) return "New folder";
  for (let n = 2; ; n++) if (!names.has(`New folder ${n}`)) return `New folder ${n}`;
}
