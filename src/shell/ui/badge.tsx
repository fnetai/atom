// UX7, SH4: shared short status word (`quiet`, `strong`, `notice`, `notice-accent`), loaded lazily with its stylesheet.
// Leaves `.tab-badge` / `.side-badge` (bar counts), `.home-draft-mark` (plain text on Home), dots, `.col-row-tag`, and `.phone-edit-pill` untouched.

import type { ComponentChildren } from "preact";

export type BadgeTone = "quiet" | "strong" | "notice" | "notice-accent";

export function Badge({
  tone = "quiet",
  mono = false,
  padded = false,
  class: cls,
  children,
}: {
  tone?: BadgeTone;
  mono?: boolean;
  padded?: boolean;
  class?: string;
  children: ComponentChildren;
}) {
  const classes = [
    "badge",
    tone === "strong"
      ? "badge-strong"
      : tone === "notice"
        ? "badge-notice"
        : tone === "notice-accent"
          ? "badge-notice-accent"
          : "",
    mono ? "badge-mono" : "",
    padded ? "badge-padded" : "",
    cls ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return <span class={classes}>{children}</span>;
}
