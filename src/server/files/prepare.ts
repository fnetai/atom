// FL5, FL6, FL7, FL8: shared write-path preparation for `atom.file` and its subtypes
// (`atom.file.markdown`, `atom.file.text`, `atom.file.json`, `atom.file.yaml`, plus user subtypes
// extending them). Runs inside Atom's shared `createAtom` / `updateAtom` write path in `W2` order
// (after `W3`/`W4` visibility and permission checks, before `typesOnCreate`/`typesOnUpdate` and commit).

import { AtomError, DOC_LIMIT, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { chainOf, typeNamed } from "../types/read";
import { schemaInvalid } from "./refusal";
import { validateSchemaDefinition, validateValueAgainstSchema } from "./schema";
import { parseJsonFile, parseMarkdownFrontmatter, parseYamlFile } from "./yaml";

export type FileKind = "file" | "markdown" | "text" | "json" | "yaml";

const DEFAULT_CONTENT_TYPE: Record<FileKind, string> = {
  file: "text/plain",
  markdown: "text/markdown",
  text: "text/plain",
  json: "application/json",
  yaml: "application/yaml",
};

/** FL6(c): strict lowercase ASCII media type (`<= 129` chars, no parameters or control characters). */
const MEDIA_TYPE_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/;

/** Resolves a type name (including user subtypes via `extends`) to its built-in file kind, or `null`. */
export async function fileKindOf(kernel: KernelReader, typeName: string): Promise<FileKind | null> {
  if (typeName === "atom.file.markdown") return "markdown";
  if (typeName === "atom.file.text") return "text";
  if (typeName === "atom.file.json") return "json";
  if (typeName === "atom.file.yaml") return "yaml";
  if (typeName === "atom.file") return "file";

  const def = await typeNamed(kernel, typeName);
  if (def === null) return null;
  const chain = await chainOf(kernel, def);
  for (const link of chain) {
    if (link.name === "atom.file.markdown") return "markdown";
    if (link.name === "atom.file.text") return "text";
    if (link.name === "atom.file.json") return "json";
    if (link.name === "atom.file.yaml") return "yaml";
    if (link.name === "atom.file") return "file";
  }
  return null;
}

/**
 * Clears inapplicable derived fields when an atom is retyped OUT of an `atom.file*` type (FL6(f)).
 * Returns a shallow copy with stale derived keys removed, or `doc` unchanged when none apply.
 */
export function clearDerivedFieldsOnRetypeOut(doc: JsonObject, fromKind: FileKind): JsonObject {
  const out: JsonObject = { ...doc };
  if (fromKind === "markdown") {
    delete out.fields;
    delete out.frontmatter_error;
  } else if (fromKind === "json" || fromKind === "yaml") {
    delete out.parse_error;
  }
  return out;
}

function assertFileFitsDocLimit(doc: JsonObject): void {
  let json: string;
  try {
    json = JSON.stringify(doc);
  } catch {
    throw new AtomError("input.invalid", "doc: only what JSON can hold as it is");
  }
  if (typeof json !== "string") throw new AtomError("input.invalid", "doc: only what JSON can hold as it is");
  if (Buffer.byteLength(json, "utf8") > DOC_LIMIT) {
    throw new AtomError("file.too_large", `doc: inline file exceeds ${DOC_LIMIT} bytes`);
  }
}

function schemaFromConfig(config: JsonObject | null): { present: boolean; schema: JsonObject | null } {
  if (config === null || !Object.hasOwn(config, "schema") || config.schema === undefined) {
    return { present: false, schema: null };
  }
  return { present: true, schema: validateSchemaDefinition(config.schema) };
}

/**
 * FL6–FL8: validates and normalizes a `doc` for an `atom.file*` create or update (when `doc` is written).
 * Returns a fresh `JsonObject` with canonical `text`, `encoding`, `content_type`, server-computed
 * `size`/`sha256`, and derived `fields`/`frontmatter_error` or `parse_error` — never mutating `rawDoc`.
 */
export function prepareFileDoc(kind: FileKind, rawDoc: JsonObject, effectiveConfig: JsonObject | null): JsonObject {
  // FL6: blobs are reserved for a later chapter — any write setting `doc.blob` fails closed.
  if (Object.hasOwn(rawDoc, "blob") && rawDoc.blob !== undefined) {
    throw new AtomError("file.blob_unsupported", "doc.blob is not supported yet");
  }

  // FL6(a): `doc.text` defaults to `""` when omitted; when present must be well-formed UTF-16 string.
  let text: string;
  if (!Object.hasOwn(rawDoc, "text") || rawDoc.text === undefined) {
    text = "";
  } else {
    if (typeof rawDoc.text !== "string" || !rawDoc.text.isWellFormed()) {
      throw new AtomError("input.invalid", "doc.text: must be a well-formed UTF-8 string");
    }
    text = rawDoc.text;
  }

  // Early size guard before hashing/parsing huge payloads.
  const size = Buffer.byteLength(text, "utf8");
  if (size > DOC_LIMIT) {
    throw new AtomError("file.too_large", `doc.text: exceeds ${DOC_LIMIT} bytes`);
  }

  // FL6(b): `doc.encoding` defaults to `"utf-8"`; only `"utf-8"` is accepted.
  let encoding: string;
  if (!Object.hasOwn(rawDoc, "encoding") || rawDoc.encoding === undefined) {
    encoding = "utf-8";
  } else if (rawDoc.encoding === "utf-8") {
    encoding = "utf-8";
  } else {
    throw new AtomError("input.invalid", 'doc.encoding: must be "utf-8"');
  }

  // FL6(c): `doc.content_type` defaults from subtype; when supplied must be strict lowercase ASCII media type.
  let contentType: string;
  if (!Object.hasOwn(rawDoc, "content_type") || rawDoc.content_type === undefined) {
    contentType = DEFAULT_CONTENT_TYPE[kind];
  } else if (typeof rawDoc.content_type === "string" && MEDIA_TYPE_RE.test(rawDoc.content_type)) {
    contentType = rawDoc.content_type;
  } else {
    throw new AtomError("input.invalid", "doc.content_type: must be a lowercase ASCII media type");
  }

  // FL6(d): server computes `size` and `sha256`; client mismatch is refused with `400 input.invalid`.
  const sha256 = new Bun.CryptoHasher("sha256").update(text, "utf8").digest("hex");
  if (Object.hasOwn(rawDoc, "size") && rawDoc.size !== undefined) {
    if (typeof rawDoc.size !== "number" || Object.is(rawDoc.size, -0) || rawDoc.size !== size) {
      throw new AtomError("input.invalid", "doc.size: does not match doc.text byte length");
    }
  }
  if (Object.hasOwn(rawDoc, "sha256") && rawDoc.sha256 !== undefined) {
    if (typeof rawDoc.sha256 !== "string" || rawDoc.sha256 !== sha256) {
      throw new AtomError("input.invalid", "doc.sha256: does not match doc.text digest");
    }
  }

  // Build normalized doc copy, stripping derived fields from inapplicable subtypes (FL6(f)).
  const out: JsonObject = { ...rawDoc };
  delete out.blob;
  delete out.fields;
  delete out.frontmatter_error;
  delete out.parse_error;

  out.text = text;
  out.encoding = encoding;
  out.content_type = contentType;
  out.size = size;
  out.sha256 = sha256;

  // FL7: Markdown frontmatter extraction (unconditionally overwrites `fields` and `frontmatter_error`).
  if (kind === "markdown") {
    const fm = parseMarkdownFrontmatter(text);
    out.fields = fm.fields;
    out.frontmatter_error = fm.frontmatter_error;
  }

  // FL8: JSON/YAML bounded parsing (`parse_error`) and optional fail-closed `config.schema` validation.
  if (kind === "json" || kind === "yaml") {
    const { present: hasSchema, schema } = schemaFromConfig(effectiveConfig);
    const parsed = kind === "json" ? parseJsonFile(text) : parseYamlFile(text);
    if (parsed.ok) {
      out.parse_error = null;
      if (hasSchema && schema !== null) {
        validateValueAgainstSchema(parsed.value, schema);
      }
    } else {
      out.parse_error = parsed.error;
      if (hasSchema) {
        throw schemaInvalid("$", "parse");
      }
    }
  }

  // FL6(e): enforce `DOC_LIMIT` (`1 MiB`) on the final serialized `doc` JSON with `413 file.too_large`.
  assertFileFitsDocLimit(out);
  return out;
}

/**
 * FL8: validates `effectiveConfig.schema` (when present) against an existing `atom.file.json` or
 * `atom.file.yaml` atom's `doc.text` when a `PATCH` updates `config` without sending `doc`.
 */
export function validateFileConfigOnly(kind: FileKind, existingDoc: JsonObject, effectiveConfig: JsonObject | null): void {
  if (kind !== "json" && kind !== "yaml") return;
  const { present: hasSchema, schema } = schemaFromConfig(effectiveConfig);
  if (!hasSchema || schema === null) return;
  const text = typeof existingDoc.text === "string" ? existingDoc.text : "";
  const parsed = kind === "json" ? parseJsonFile(text) : parseYamlFile(text);
  if (!parsed.ok) throw schemaInvalid("$", "parse");
  validateValueAgainstSchema(parsed.value, schema);
}
