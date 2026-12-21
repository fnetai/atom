// FL8: fail-closed `config.schema` self-validator and iterative JSON/YAML instance validator.
// Enforces schema bounds (<= 64 KiB, depth <= 16, total nodes <= 1,000, own-key prototype safety)
// and a strict keyword allowlist. Refuses unsupported keywords (including `$ref`, `$defs`,
// `pattern`, `patternProperties`, `allOf`, `anyOf`, `oneOf`, `not`) and value mismatches with
// `400 file.schema_invalid` naming only the offending path and rule.

import type { Json, JsonObject } from "../../../contract/model";
import { schemaInvalid } from "./refusal";

export const SCHEMA_MAX_BYTES = 64 * 1024;
export const SCHEMA_MAX_DEPTH = 16;
export const SCHEMA_MAX_NODES = 1_000;

export const ALLOWED_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "required",
  "properties",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "title",
  "description",
]);

const ALLOWED_SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const MAX_PATH_CHARS = 256;

function joinPath(base: string, key: string): string {
  const seg = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
  const full = `${base}${seg}`;
  return full.length <= MAX_PATH_CHARS ? full : `${full.slice(0, MAX_PATH_CHARS - 1)}…`;
}

/** Counts Unicode code points without allocating a character array (safe for 1 MiB strings). */
function codePointLength(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

/** Iterative JSON equality without relying on object prototype or key insertion order. */
function jsonEquals(a: Json, b: Json): boolean {
  const stack: Array<[Json, Json]> = [[a, b]];
  while (stack.length > 0) {
    const [x, y] = stack.pop()!;
    if (x === y) continue;
    if (typeof x !== typeof y || x === null || y === null) return false;
    if (Array.isArray(x)) {
      if (!Array.isArray(y) || x.length !== y.length) return false;
      for (let i = x.length - 1; i >= 0; i--) stack.push([x[i]!, y[i]!]);
      continue;
    }
    if (Array.isArray(y)) return false;
    if (typeof x === "object" && typeof y === "object") {
      const kx = Object.keys(x);
      const ky = Object.keys(y);
      if (kx.length !== ky.length) return false;
      for (const k of kx) {
        if (!Object.hasOwn(y, k)) return false;
        stack.push([(x as JsonObject)[k]!, (y as JsonObject)[k]!]);
      }
      continue;
    }
    return false;
  }
  return true;
}

/**
 * FL8: fail-closed self-validation of `config.schema` (iterative, zero recursion).
 * Throws `FileRefusal("file.schema_invalid", { path, rule })` on any violation.
 */
export function validateSchemaDefinition(raw: unknown): JsonObject {
  if (!isPlainObject(raw)) throw schemaInvalid("config.schema", "type");

  let jsonBytes: number;
  try {
    jsonBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
  } catch {
    throw schemaInvalid("config.schema", "type");
  }
  if (jsonBytes > SCHEMA_MAX_BYTES) throw schemaInvalid("config.schema", "size");

  let nodes = 0;
  const checkDataBounds = (val: unknown, startDepth: number, path: string, rule: string): void => {
    const dataStack: Array<{ v: unknown; depth: number }> = [{ v: val, depth: startDepth }];
    while (dataStack.length > 0) {
      const { v, depth } = dataStack.pop()!;
      nodes += 1;
      if (nodes > SCHEMA_MAX_NODES) throw schemaInvalid(path, "nodes");
      if (depth > SCHEMA_MAX_DEPTH) throw schemaInvalid(path, "depth");
      if (typeof v === "number") {
        if (!Number.isFinite(v)) throw schemaInvalid(path, rule);
        continue;
      }
      if (Array.isArray(v)) {
        for (let i = v.length - 1; i >= 0; i--) dataStack.push({ v: v[i], depth: depth + 1 });
      } else if (isPlainObject(v)) {
        for (const k of Object.getOwnPropertyNames(v)) {
          if (DANGEROUS_KEYS.has(k)) throw schemaInvalid(path, "key");
          dataStack.push({ v: v[k], depth: depth + 1 });
        }
      } else if (v !== null && typeof v !== "string" && typeof v !== "boolean") {
        throw schemaInvalid(path, rule);
      }
    }
  };

  const stack: Array<{ node: unknown; depth: number; path: string }> = [{ node: raw, depth: 0, path: "config.schema" }];
  while (stack.length > 0) {
    const { node, depth, path } = stack.pop()!;
    nodes += 1;
    if (nodes > SCHEMA_MAX_NODES) throw schemaInvalid(path, "nodes");
    if (depth > SCHEMA_MAX_DEPTH) throw schemaInvalid(path, "depth");
    if (!isPlainObject(node)) throw schemaInvalid(path, "type");

    const keys = Object.getOwnPropertyNames(node);
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) throw schemaInvalid(path, "key");
      if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) throw schemaInvalid(joinPath(path, key), "keyword");

      const val = node[key];
      const keyPath = joinPath(path, key);
      switch (key) {
        case "type": {
          if (typeof val === "string") {
            if (!ALLOWED_SCHEMA_TYPES.has(val)) throw schemaInvalid(keyPath, "type");
          } else if (Array.isArray(val) && val.length > 0) {
            for (const item of val) {
              nodes += 1;
              if (nodes > SCHEMA_MAX_NODES) throw schemaInvalid(keyPath, "nodes");
              if (typeof item !== "string" || !ALLOWED_SCHEMA_TYPES.has(item)) throw schemaInvalid(keyPath, "type");
            }
          } else {
            throw schemaInvalid(keyPath, "type");
          }
          break;
        }
        case "required": {
          if (!Array.isArray(val)) throw schemaInvalid(keyPath, "required");
          for (const item of val) {
            nodes += 1;
            if (nodes > SCHEMA_MAX_NODES) throw schemaInvalid(keyPath, "nodes");
            if (typeof item !== "string" || DANGEROUS_KEYS.has(item)) throw schemaInvalid(keyPath, "required");
          }
          break;
        }
        case "properties": {
          if (!isPlainObject(val)) throw schemaInvalid(keyPath, "properties");
          const propKeys = Object.getOwnPropertyNames(val);
          for (let i = propKeys.length - 1; i >= 0; i--) {
            const pk = propKeys[i]!;
            if (DANGEROUS_KEYS.has(pk)) throw schemaInvalid(keyPath, "key");
            stack.push({ node: val[pk], depth: depth + 1, path: joinPath(keyPath, pk) });
          }
          break;
        }
        case "additionalProperties": {
          if (typeof val === "boolean") break;
          if (!isPlainObject(val)) throw schemaInvalid(keyPath, "additionalProperties");
          stack.push({ node: val, depth: depth + 1, path: keyPath });
          break;
        }
        case "items": {
          if (!isPlainObject(val)) throw schemaInvalid(keyPath, "items");
          stack.push({ node: val, depth: depth + 1, path: keyPath });
          break;
        }
        case "enum": {
          if (!Array.isArray(val) || val.length === 0) throw schemaInvalid(keyPath, "enum");
          checkDataBounds(val, depth + 1, keyPath, "enum");
          break;
        }
        case "const": {
          checkDataBounds(val, depth + 1, keyPath, "const");
          break;
        }
        case "minimum":
        case "maximum": {
          if (typeof val !== "number" || !Number.isFinite(val)) throw schemaInvalid(keyPath, key);
          break;
        }
        case "minLength":
        case "maxLength":
        case "minItems":
        case "maxItems": {
          if (typeof val !== "number" || !Number.isInteger(val) || val < 0) throw schemaInvalid(keyPath, key);
          break;
        }
        case "title":
        case "description": {
          if (typeof val !== "string") throw schemaInvalid(keyPath, key);
          break;
        }
      }
    }
  }
  return raw;
}

function matchesType(value: Json, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

/**
 * FL8: iterative validation of a parsed JSON/YAML value against a pre-validated `config.schema`.
 * Throws `FileRefusal("file.schema_invalid", { path, rule })` naming only the offending path and rule.
 */
export function validateValueAgainstSchema(rootValue: Json, rootSchema: JsonObject): void {
  const stack: Array<{ value: Json; schema: JsonObject; path: string }> = [
    { value: rootValue, schema: rootSchema, path: "$" },
  ];

  while (stack.length > 0) {
    const { value, schema, path } = stack.pop()!;

    // `type`
    if (Object.hasOwn(schema, "type")) {
      const t = schema.type;
      if (typeof t === "string") {
        if (!matchesType(value, t)) throw schemaInvalid(path, "type");
      } else if (Array.isArray(t)) {
        if (!t.some(one => typeof one === "string" && matchesType(value, one))) {
          throw schemaInvalid(path, "type");
        }
      }
    }

    // `const`
    if (Object.hasOwn(schema, "const")) {
      if (!jsonEquals(value, schema.const as Json)) throw schemaInvalid(path, "const");
    }

    // `enum`
    if (Object.hasOwn(schema, "enum") && Array.isArray(schema.enum)) {
      if (!schema.enum.some(candidate => jsonEquals(value, candidate as Json))) {
        throw schemaInvalid(path, "enum");
      }
    }

    // Numeric bounds
    if (typeof value === "number") {
      if (typeof schema.minimum === "number" && value < schema.minimum) throw schemaInvalid(path, "minimum");
      if (typeof schema.maximum === "number" && value > schema.maximum) throw schemaInvalid(path, "maximum");
    }

    // String bounds (Unicode code points per JSON Schema, zero-allocation loop)
    if (typeof value === "string") {
      if (typeof schema.minLength === "number" || typeof schema.maxLength === "number") {
        const len = codePointLength(value);
        if (typeof schema.minLength === "number" && len < schema.minLength) throw schemaInvalid(path, "minLength");
        if (typeof schema.maxLength === "number" && len > schema.maxLength) throw schemaInvalid(path, "maxLength");
      }
    }

    // Array bounds and `items`
    if (Array.isArray(value)) {
      if (typeof schema.minItems === "number" && value.length < schema.minItems) throw schemaInvalid(path, "minItems");
      if (typeof schema.maxItems === "number" && value.length > schema.maxItems) throw schemaInvalid(path, "maxItems");
      if (isPlainObject(schema.items)) {
        const itemSchema = schema.items;
        for (let i = value.length - 1; i >= 0; i--) {
          stack.push({ value: value[i]!, schema: itemSchema, path: `${path}[${i}]` });
        }
      }
    }

    // Object `required`, `properties`, and `additionalProperties`
    if (isPlainObject(value)) {
      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          if (typeof reqKey === "string" && !Object.hasOwn(value, reqKey)) {
            throw schemaInvalid(joinPath(path, reqKey), "required");
          }
        }
      }

      const props = isPlainObject(schema.properties) ? schema.properties : null;
      const addl = schema.additionalProperties;
      const valueKeys = Object.keys(value);

      // Push in reverse key order so popping checks keys deterministically in forward order.
      for (let i = valueKeys.length - 1; i >= 0; i--) {
        const k = valueKeys[i]!;
        const childPath = joinPath(path, k);
        if (props !== null && Object.hasOwn(props, k) && isPlainObject(props[k])) {
          stack.push({ value: value[k]!, schema: props[k] as JsonObject, path: childPath });
        } else if (addl === false) {
          throw schemaInvalid(childPath, "additionalProperties");
        } else if (isPlainObject(addl)) {
          stack.push({ value: value[k]!, schema: addl, path: childPath });
        }
      }
    }
  }
}
