// UX7: shared key/value definition list (`look="rows"` for Inspector/Activity, `look="compact"` for held-call details).
// MK13: every entry takes either `label` (trusted shell string) or `labelContent` (caller-rendered `KeyValueContent`),
// never both and never a raw string `value`. Callers MUST isolate untrusted text themselves
// (for example `<bdi dir="auto">{plainShown(s)}</bdi>`); `KeyValue` never sanitizes or wraps text silently.

import type { VNode } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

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
  const baseClass = rows ? "fields" : "kv-compact";
  const rowBase = rows ? "field-row" : "kv-compact-row";
  const listRef = useRef<HTMLDListElement>(null);

  // UX14: a value that does not fit beside its name goes under it (single write-read-write pass).
  useLayoutEffect(() => {
    if (!rows) return;
    const dl = listRef.current;
    if (dl === null) return;
    const place = () => {
      const autoRows = [...dl.querySelectorAll<HTMLElement>(".field-row")].filter(r => r.dataset.underFixed !== "1");
      for (const row of autoRows) row.classList.remove("under");
      const under = autoRows.map(row => {
        const name = row.querySelector("dt");
        const value = row.querySelector("dd");
        return name !== null && value !== null && value.offsetTop > name.offsetTop + 0.5;
      });
      autoRows.forEach((row, i) => under[i] && row.classList.add("under"));
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const watching = new ResizeObserver(place);
    watching.observe(dl);
    return () => watching.disconnect();
  });

  return (
    <dl ref={listRef} class={cls ? `${baseClass} ${cls}` : baseClass} aria-labelledby={labelledBy}>
      {entries.map(e => {
        if (!e) return null;
        const rowClass = rows
          ? `${rowBase}${e.under ? " under" : ""}${e.inside ? " inside" : ""}`
          : rowBase;
        const ddClass = [e.quiet ? "kv-quiet" : "", e.valueClass ?? ""].filter(Boolean).join(" ") || undefined;
        return (
          <div class={rowClass} key={e.key} data-under-fixed={rows && e.under ? "1" : undefined}>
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
