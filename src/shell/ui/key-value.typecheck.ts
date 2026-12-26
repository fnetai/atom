// Compile-time check for KeyValueEntry's mutually exclusive label union and non-string value (MK13).
// Checked by `bun check -p src/shell`; never imported at runtime (0 bytes in bundles).

import type { KeyValueContent, KeyValueEntry } from "./key-value";

const node: KeyValueContent = null;

export const _keyValueChecks: readonly KeyValueEntry[] = [
  { key: "a", label: "Kind", value: node },
  { key: "b", labelContent: node, value: node },
  // @ts-expect-error raw string value is forbidden (MK13)
  { key: "c", label: "Kind", value: "File" },
  // @ts-expect-error raw string labelContent is forbidden (MK13)
  { key: "d", labelContent: "Kind", value: node },
  // @ts-expect-error label and labelContent are mutually exclusive (MK13)
  { key: "e", label: "Kind", labelContent: node, value: node },
];
