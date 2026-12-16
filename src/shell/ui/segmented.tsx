// AC9 (the-activity.md): SegmentedControl with full ARIA tablist semantics (roving tabindex,
// ArrowLeft/ArrowRight/Home/End) built strictly on design-system tokens (--ground track, --raised
// active thumb, --touch 44 px height, --text-small).

import { useRef } from "preact/hooks";

export interface SegmentOption<T extends string> {
  id: T;
  label: string;
  tabId: string;
  panelId: string;
}

export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (next: T) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  const selectAt = (index: number) => {
    const opt = options[index];
    if (!opt) return;
    if (opt.id !== value) onChange(opt.id);
    const btn = listRef.current?.querySelector<HTMLButtonElement>(`button[data-seg="${CSS.escape(opt.id)}"]`);
    btn?.focus();
  };

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    if (options.length === 0) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      selectAt((index + 1) % options.length);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      selectAt((index - 1 + options.length) % options.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      selectAt(options.length - 1);
    }
  };

  return (
    <div class="segmented" role="tablist" aria-label={label} ref={listRef}>
      {options.map((opt, index) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            id={opt.tabId}
            type="button"
            role="tab"
            data-seg={opt.id}
            class={active ? "segmented-tab active" : "segmented-tab"}
            aria-selected={active ? "true" : "false"}
            aria-controls={active ? opt.panelId : undefined}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(opt.id)}
            onKeyDown={event => onKeyDown(event, index)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
