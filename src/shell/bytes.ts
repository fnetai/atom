// Plain-word byte size formatter for file metadata in Info (never imported by Home entry).

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Formats a byte count in plain words (`"0 B"`, `"512 B"`, `"1.9 KB"`, `"2.4 MB"`). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  const shown = value >= 10 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, "");
  return `${shown} ${UNITS[unit]!}`;
}
