// UX7, MK12, AS13, SH4: labelled form input field with inline error, loaded lazily with views that use forms.

import type { ComponentChildren, InputHTMLAttributes } from "preact";
import { AlertIcon } from "./components";

/** A field with its label, optional caption/description, and inline error with icon (MK12, AS13). */
export function Field({
  label,
  hidden,
  error,
  reserveError,
  description,
  optional,
  hint,
  id,
  ...input
}: {
  label: ComponentChildren;
  hidden?: boolean;
  error?: string;
  /** Keeps the previous error's height invisibly while retrying so the sheet does not jump (UX5). */
  reserveError?: string;
  description?: ComponentChildren;
  optional?: boolean;
  hint?: string;
} & InputHTMLAttributes<HTMLInputElement>) {
  const own = id ?? `field-${String(label).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  const descIds = [description ? `${own}-desc` : null, hint ? `${own}-hint` : null, error ? `${own}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div class="field" hidden={hidden}>
      <div class="field-head">
        <label class="field-label" for={own}>
          {label}
        </label>
        {optional ? <span class="field-optional">Optional</span> : null}
      </div>
      {description ? (
        <p class="field-desc" id={`${own}-desc`}>
          {description}
        </p>
      ) : null}
      <input class="field-input" id={own} aria-invalid={error ? "true" : undefined} aria-describedby={descIds} {...input} />
      {hint ? (
        <span class="field-hint" id={`${own}-hint`}>
          {hint}
        </span>
      ) : null}
      <span class="field-error" id={`${own}-error`} role="status" aria-live="polite">
        {error ? (
          <>
            <AlertIcon small />
            <span>{error}</span>
          </>
        ) : reserveError ? (
          <span class="field-error-held" aria-hidden="true">
            <AlertIcon small />
            <span>{reserveError}</span>
          </span>
        ) : null}
      </span>
    </div>
  );
}
