// FL12, MK3: single source of truth for inferring an atom.file.* subtype from a filename extension,
// shared between MCP file tools (`src/server/mcp/files.ts`) and the shell's New file sheet.

export type InferredFileType = "atom.file.markdown" | "atom.file.json" | "atom.file.yaml" | "atom.file.text";

/** Infers the file subtype from `filename`'s extension (unknown or missing ending -> plain text). */
export function inferFileType(filename: string): InferredFileType {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "atom.file.markdown";
  if (lower.endsWith(".json")) return "atom.file.json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "atom.file.yaml";
  return "atom.file.text";
}

/** Human-readable description shown under the New file name input as the user types. */
export function inferredFileKindWords(filename: string): string {
  switch (inferFileType(filename)) {
    case "atom.file.markdown":
      return "Markdown";
    case "atom.file.json":
      return "JSON";
    case "atom.file.yaml":
      return "YAML";
    case "atom.file.text":
      return "Plain text";
  }
}
