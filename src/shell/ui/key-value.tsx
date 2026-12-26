// UX7: shared key/value definition list (`look="rows"` for Inspector/Activity, `look="compact"` for held-call details).
// MK13: every entry takes either `label` (trusted shell string) or `labelContent` (caller-rendered `KeyValueContent`),
// never both and never a raw string `value`. Callers MUST isolate untrusted text themselves
// (for example `<bdi dir="auto">{plainShown(s)}</bdi>`); `KeyValue` never sanitizes or wraps text silently.

import type { VNode } from "preact";

export type KeyValueContent = VNode<any> | readonly KeyValueContent[] | null | undefined | false;

type KeyValueLabel =
  | { label: string; labelContent?: never }
  | { label?: never; labelContent: KeyValueContent };

export type KeyValueEntry = KeyValueLabel & {
  key: string;
  /** Caller-rendered content (never a raw string). Wrap trusted strings in a fragment (`<>{text}</>`). */
  value: KeyValueContent;
  quiet?: boolean;
  under?: boolean;
  inside?: boolean;
  valueId?: string;
  valueClass?: string;
};

export function KeyValue({
  entries,
  look,
  class: cls,
  labelledBy,
}: {
  entries: ReadonlyArray<KeyValueEntry | null | false | undefined>;
  look: "rows" | "compact";
  class?: string;
  labelledBy?: string;
}) {
  const rows = look === "rows";
  const baseClass = rows ? "fields" : "held-kv";
  const rowBase = rows ? "field-row" : "held-kv-row";
  return (
    <dl class={cls ? `${baseClass} ${cls}` : baseClass} aria-labelledby={labelledBy}>
      {entries.map(e => {
        if (!e) return null;
        const rowClass = rows
          ? `${rowBase}${e.under ? " under" : ""}${e.inside ? " inside" : ""}`
          : rowBase;
        const ddClass = [e.quiet ? "inspector-quiet" : "", e.valueClass ?? ""].filter(Boolean).join(" ") || undefined;
        return (
          <div class={rowClass} key={e.key}>
            <dt>{e.labelContent ?? e.label}</dt>
            <dd id={e.valueId} class={ddClass}>
              {e.value}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
