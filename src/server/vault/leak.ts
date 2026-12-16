// VT8: leak guard outside the flow process. For every secret value of at least 8 characters
// given to a leg, checks up to four forms (raw, trimmed, JSON-escaped raw, JSON-escaped trimmed)
// across everything the leg tries to send back through Atom (answer, refusal name, wait for/keep/tell, ask).

import { LEAK_MIN_CHARS } from "./places";

export interface GivenSecret {
  /** Vault secret name (for Atom's error log alone, never the value). */
  name: string;
  /** Distinct needle strings derived from the secret value (at most 4 forms). */
  forms: string[];
}

/** VT8: builds the up-to-four leak detection forms for one secret value; empty when shorter than 8 characters. */
export function leakForms(value: string): string[] {
  if ([...value].length < LEAK_MIN_CHARS) return [];
  const forms = new Set<string>();
  const add = (candidate: string) => {
    if ([...candidate].length < LEAK_MIN_CHARS) return;
    forms.add(candidate);
    // JSON-escaped string body (without surrounding quotes) so values containing newlines,
    // quotes, or backslashes match inside JSON-serialized answer/keep/tell/ask payloads.
    forms.add(JSON.stringify(candidate).slice(1, -1));
  };
  add(value);
  const trimmed = value.trim();
  if (trimmed !== value) add(trimmed);
  return [...forms];
}

/** VT8: returns the vault secret name of the first leaked value found across `texts`, or null if clean. */
export function findLeakedSecret(given: readonly GivenSecret[], texts: readonly string[]): string | null {
  if (given.length === 0 || texts.length === 0) return null;
  for (const secret of given) {
    for (const form of secret.forms) {
      for (const text of texts) {
        if (text.includes(form)) return secret.name;
      }
    }
  }
  return null;
}
