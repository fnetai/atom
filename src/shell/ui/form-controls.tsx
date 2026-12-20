// AS13, AS14: form controls used by lazy views (Waiting), kept in `src/shell/ui/` so
// they stay part of the design system (UX2, UX3, UX4, UX7) without adding to Home's entry bundle (SH4).

import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { AlertIcon, Chevron, List } from "./components";
import { Sheet } from "./sheet";

export interface ChoiceOption {
  value: string;
  label: ComponentChildren;
}

/** AS13, AS14: accessible switch (`role="switch"`, >= 44 px hit target, `--control-off` / `--accent`). */
export function Toggle({
  id,
  label,
  description,
  checked,
  disabled,
  busy,
  error,
  onChange,
}: {
  id: string;
  label: ComponentChildren;
  description?: ComponentChildren;
  checked: boolean;
  disabled?: boolean;
  busy?: boolean;
  error?: string;
  onChange: (next: boolean) => void;
}) {
  const descIds = [description ? `${id}-desc` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div class="field">
      <button
        id={id}
        type="button"
        role="switch"
        class={checked ? "toggle on" : "toggle"}
        aria-checked={checked ? "true" : "false"}
        aria-labelledby={`${id}-label`}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={descIds}
        aria-disabled={busy ? "true" : undefined}
        aria-busy={busy ? "true" : undefined}
        disabled={disabled}
        onClick={() => {
          if (busy || disabled) return;
          onChange(!checked);
        }}
      >
        <span class="toggle-text">
          <span class="toggle-label" id={`${id}-label`}>
            {label}
          </span>
          {description ? (
            <span class="field-desc" id={`${id}-desc`}>
              {description}
            </span>
          ) : null}
        </span>
        <span class="toggle-track" aria-hidden="true">
          <span class="toggle-thumb" />
        </span>
      </button>
      <span class="field-error" id={`${id}-error`} role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : null}
      </span>
    </div>
  );
}

/** AS13, AS14: inset radio group (`<fieldset>`/`<legend>`, >= 44 px rows, `"None"` when optional). */
export function RadioGroup({
  id,
  name,
  label,
  description,
  optional,
  options,
  value,
  disabled,
  error,
  onChange,
}: {
  id: string;
  name: string;
  label: ComponentChildren;
  description?: ComponentChildren;
  optional?: boolean;
  options: readonly ChoiceOption[];
  value: string | undefined;
  disabled?: boolean;
  error?: string;
  onChange: (next: string | undefined) => void;
}) {
  const descIds = [description ? `${id}-desc` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <fieldset
      class="field radio-group"
      data-field={id}
      role="radiogroup"
      aria-required={!optional ? "true" : undefined}
      aria-invalid={error ? "true" : undefined}
      aria-describedby={descIds}
    >
      <legend class="field-head">
        <span class="field-label">{label}</span>
        {optional ? <span class="field-optional">Optional</span> : null}
      </legend>
      {description ? (
        <p class="field-desc" id={`${id}-desc`}>
          {description}
        </p>
      ) : null}
      <div class={error ? "radio-list invalid" : "radio-list"}>
        {optional ? (
          <label class="radio-row">
            <input
              id={`${id}-none`}
              class="radio-input"
              type="radio"
              name={name}
              checked={value === undefined}
              disabled={disabled}
              onChange={() => onChange(undefined)}
            />
            <span class="radio-dot" aria-hidden="true" />
            <span class="radio-label soft">None</span>
          </label>
        ) : null}
        {options.map((opt, idx) => (
          <label key={opt.value} class="radio-row">
            <input
              id={idx === 0 && !optional ? id : `${id}-${idx}`}
              class="radio-input"
              type="radio"
              name={name}
              checked={value === opt.value}
              disabled={disabled}
              onChange={() => onChange(opt.value)}
            />
            <span class="radio-dot" aria-hidden="true" />
            <span class="radio-label">{opt.label}</span>
          </label>
        ))}
      </div>
      <span class="field-error" id={`${id}-error`} role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : null}
      </span>
    </fieldset>
  );
}

/** AS13, AS14: choice picker (> 5 options) opening a scrollable modal `Sheet` with checkmarks (never `<select>`). */
export function PickerField({
  id,
  label,
  sheetTitle,
  description,
  optional,
  options,
  value,
  disabled,
  error,
  onChange,
}: {
  id: string;
  label: ComponentChildren;
  sheetTitle: string;
  description?: ComponentChildren;
  optional?: boolean;
  options: readonly ChoiceOption[];
  value: string | undefined;
  disabled?: boolean;
  error?: string;
  onChange: (next: string | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const selected = value === undefined ? undefined : options.find(o => o.value === value);
  const descIds = [description ? `${id}-desc` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div class="field">
      <div class="field-head">
        <span class="field-label" id={`${id}-label`}>
          {label}
        </span>
        {optional ? <span class="field-optional">Optional</span> : null}
      </div>
      {description ? (
        <p class="field-desc" id={`${id}-desc`}>
          {description}
        </p>
      ) : null}
      <button
        id={id}
        type="button"
        class={selected === undefined ? "picker-trigger placeholder" : "picker-trigger"}
        aria-haspopup="dialog"
        aria-expanded={open ? "true" : "false"}
        aria-labelledby={`${id}-label ${id}-value`}
        aria-required={!optional ? "true" : undefined}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={descIds}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <span class="picker-value" id={`${id}-value`}>
          {selected !== undefined ? selected.label : "Choose…"}
        </span>
        <Chevron />
      </button>
      <span class="field-error" id={`${id}-error`} role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : null}
      </span>
      {open ? (
        <Sheet title={<bdi dir="auto">{sheetTitle}</bdi>} label={sheetTitle} shown tall cancel="Cancel" onClose={() => setOpen(false)}>
          <List label={sheetTitle} inset>
            {optional ? (
              <li class="row-item">
                <button
                  type="button"
                  class="row"
                  aria-current={value === undefined ? "true" : undefined}
                  onClick={() => {
                    onChange(undefined);
                    setOpen(false);
                  }}
                >
                  <span class="row-text">
                    <span class="row-title picker-clear">Clear</span>
                  </span>
                  {value === undefined ? <CheckIcon /> : null}
                </button>
              </li>
            ) : null}
            {options.map(opt => (
              <li key={opt.value} class="row-item">
                <button
                  type="button"
                  class="row"
                  aria-current={value === opt.value ? "true" : undefined}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                >
                  <span class="row-text">
                    <span class="row-title">{opt.label}</span>
                  </span>
                  {value === opt.value ? <CheckIcon /> : null}
                </button>
              </li>
            ))}
          </List>
        </Sheet>
      ) : null}
    </div>
  );
}

/** AS13, AS14: checkmark icon for selected options in `PickerField`. */
export function CheckIcon() {
  return (
    <svg class="icon small check-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}
