// UX7, AC9 (the-activity.md): one shared SegmentedControl used by Atoms (mode="group", role="group",
// aria-pressed) and Activity (mode="tabs", role="tablist"/role="tab", roving tabindex,
// ArrowLeft/ArrowRight/Home/End; natural width with --toolbar-control beside side bar/rail, or
// fill with equal --touch parts on phone tab bar). Uses Atoms' flat switcher look (--side track,
// --segment-on active fill with faint --scrim edge, forced-colors SelectedItem last).

import type { ComponentChildren } from "preact";
import { useRef } from "preact/hooks";

export interface SegmentOption<T extends string> {
  id: T;
  label: string;
  tabId: string;
  panelId: string;
}

export interface SegmentGroupOption<T extends string> {
  id: T;
  label: string;
  icon: () => ComponentChildren;
  showLabel?: boolean;
  dataView?: string;
}

export type SegmentedControlProps<T extends string> =
  | {
      mode?: "tabs";
      label: string;
      options: readonly SegmentOption<T>[];
      value: T;
      onChange: (next: T) => void;
      fill?: boolean;
    }
  | {
      mode: "group";
      label: string;
      options: readonly SegmentGroupOption<T>[];
      value: T;
      onChange: (next: T, fromKeyboard: boolean) => void;
    };

export function SegmentedControl<T extends string>(props: SegmentedControlProps<T>) {
  const listRef = useRef<HTMLDivElement>(null);

  if (props.mode === "group") {
    return (
      <div class="segmented group" role="group" aria-label={props.label} ref={listRef}>
        {props.options.map(opt => {
          const active = opt.id === props.value;
          return (
            <button
              key={opt.id}
              type="button"
              class={active ? "segmented-btn active" : "segmented-btn"}
              data-view={opt.dataView}
              aria-label={opt.label}
              title={opt.label}
              aria-pressed={active ? "true" : "false"}
              onClick={e => props.onChange(opt.id, e.detail === 0)}
            >
              {opt.icon()}
              {opt.showLabel ? <span class="segmented-label">{opt.label}</span> : null}
            </button>
          );
        })}
      </div>
    );
  }

  const { label, options, value, onChange, fill } = props;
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
    <div class={fill ? "segmented tabs fill" : "segmented tabs"} role="tablist" aria-label={label} ref={listRef}>
      {options.map((opt, index) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            id={opt.tabId}
            type="button"
            role="tab"
            data-seg={opt.id}
            class={active ? "segmented-btn active" : "segmented-btn"}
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
