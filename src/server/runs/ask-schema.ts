// AS1, AS2, AS8: structural validation of `context.wait({ ..., ask })`, MCP elicitation's
// flat primitive JSON Schema, and transactional answer-data validation (`422 ask.invalid`).

import { NAME_LIMIT, type Id, type Json, type JsonObject } from "../../../contract/model";
import { BANNED_KEYS, isRoleName, isTargetSyntax } from "./roles";

/** AS1, AS2: byte and count bounds. */
export const ASK_BYTES = 32 * 1024;
export const FORM_BYTES = 16 * 1024;
export const OF_AT_MOST = 16;
export const ANSWERS_AT_MOST = 8;
export const PROPERTIES_AT_MOST = 32;
export const CHOICES_AT_MOST = 64;
export const STRING_MAX_DEFAULT = 4096;
export const ISSUES_AT_MOST = 64;

const MESSAGE_NAME = /^[a-z0-9._-]{1,64}$/;
const PROP_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff]/;
const RAW_URI_BAD = /[\u0000-\u0020\u007f-\u009f\s]/;
const BAD_URI_SCHEMES = new Set(["javascript:", "data:", "vbscript:"]);

const EMAIL_LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_LABEL = /^[A-Za-z0-9-]+$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

export type StringFormat = "email" | "uri" | "date" | "date-time";
const FORMATS: readonly StringFormat[] = ["email", "uri", "date", "date-time"];

export interface AskAnswer {
  name: string;
  label: string;
  form?: false;
}

export interface AskOneOf {
  const: string;
  title: string;
}

export interface AskStringProperty {
  type: "string";
  title?: string;
  description?: string;
  default?: string;
  minLength?: number;
  maxLength?: number;
  format?: StringFormat;
  enum?: string[];
  enumNames?: string[];
  oneOf?: AskOneOf[];
}

export interface AskNumberProperty {
  type: "number" | "integer";
  title?: string;
  description?: string;
  default?: number;
  minimum?: number;
  maximum?: number;
}

export interface AskBooleanProperty {
  type: "boolean";
  title?: string;
  description?: string;
  default?: boolean;
}

export type AskProperty = AskStringProperty | AskNumberProperty | AskBooleanProperty;

export interface AskForm {
  type: "object";
  properties: Record<string, AskProperty>;
  required?: string[];
  additionalProperties?: false;
}

export interface Ask {
  of: string[];
  say: string;
  form?: AskForm;
  answers?: AskAnswer[];
  about?: Id;
}

export type AskIssueCode =
  | "required"
  | "type"
  | "unknown"
  | "minLength"
  | "maxLength"
  | "minimum"
  | "maximum"
  | "format"
  | "enum"
  | "unexpected";

export interface AskIssue {
  path: string;
  code: AskIssueCode;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const cpLength = (s: string): number => [...s].length;

/** AS1: plain-text restriction (non-empty trimmed, no C0/C1 controls, no lone surrogates, no BiDi chars). */
export function isPlainText(v: unknown, minCp: number, maxCp: number, maxBytes?: number): v is string {
  if (typeof v !== "string" || v.trim().length === 0 || !v.isWellFormed()) return false;
  if (CONTROL.test(v) || BIDI.test(v)) return false;
  const len = cpLength(v);
  if (len < minCp || len > maxCp) return false;
  if (maxBytes !== undefined && Buffer.byteLength(v) > maxBytes) return false;
  return true;
}

/** AS1, AS5: atom ID syntax for `ask.about` and `?about=`. */
export function isAboutId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.isWellFormed() && Buffer.byteLength(v) <= NAME_LIMIT && !CONTROL.test(v) && !v.includes("/");
}

/** AS8: strict calendar date validation (rejects e.g. `2026-02-30`; supports years `0000`–`9999`). */
function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** AS8: linear-time email format check. */
export function isEmail(v: string): boolean {
  if (v.length > 254) return false;
  const at = v.indexOf("@");
  if (at <= 0 || at !== v.lastIndexOf("@")) return false;
  const local = v.slice(0, at);
  const domain = v.slice(at + 1);
  if (local.length < 1 || local.length > 64 || domain.length < 1 || domain.length > 253) return false;
  if (!EMAIL_LOCAL.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length < 1 || label.length > 63 || !EMAIL_LABEL.test(label) || label.startsWith("-") || label.endsWith("-")) return false;
  }
  return true;
}

/** AS8: strict `YYYY-MM-DD` real calendar date. */
export function isDate(v: string): boolean {
  const m = DATE_RE.exec(v);
  if (m === null) return false;
  return isRealCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** AS8: strict RFC 3339 date-time with real calendar date check. */
export function isDateTime(v: string): boolean {
  const m = DATETIME_RE.exec(v);
  if (m === null) return false;
  const [, y, mo, d, h, mi, s, sign, oh, om] = m;
  if (!isRealCalendarDate(Number(y), Number(mo), Number(d))) return false;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return false;
  if (sign !== undefined && (Number(oh) > 23 || Number(om) > 59)) return false;
  return true;
}

/** AS8: strict URI check — rejects C0/C1 controls/whitespace on raw input before `new URL`, and dangerous schemes. */
export function isUri(v: string): boolean {
  if (v.length === 0 || RAW_URI_BAD.test(v)) return false;
  let parsed: URL;
  try {
    parsed = new URL(v);
  } catch {
    return false;
  }
  return !BAD_URI_SCHEMES.has(parsed.protocol.toLowerCase());
}

/** AS8: checks one format value. */
export function matchesFormat(format: StringFormat, v: string): boolean {
  switch (format) {
    case "email":
      return isEmail(v);
    case "uri":
      return isUri(v);
    case "date":
      return isDate(v);
    case "date-time":
      return isDateTime(v);
  }
}

/** AS8: validates a single value against a property schema; returns the first issue code or `null`. */
export function checkPropertyValue(prop: AskProperty, v: unknown): AskIssueCode | null {
  if (prop.type === "boolean") {
    return typeof v === "boolean" ? null : "type";
  }
  if (prop.type === "number" || prop.type === "integer") {
    if (typeof v !== "number" || !Number.isFinite(v)) return "type";
    if (prop.type === "integer" && !Number.isSafeInteger(v)) return "type";
    if (prop.minimum !== undefined && v < prop.minimum) return "minimum";
    if (prop.maximum !== undefined && v > prop.maximum) return "maximum";
    return null;
  }
  // string
  if (prop.type !== "string" || typeof v !== "string" || !v.isWellFormed()) return "type";
  if (prop.enum !== undefined) {
    return prop.enum.includes(v) ? null : "enum";
  }
  if (prop.oneOf !== undefined) {
    return prop.oneOf.some(item => item.const === v) ? null : "enum";
  }
  const len = cpLength(v);
  const max = prop.maxLength ?? STRING_MAX_DEFAULT;
  if (prop.minLength !== undefined && len < prop.minLength) return "minLength";
  if (len > max) return "maxLength";
  if (prop.format !== undefined && !matchesFormat(prop.format, v)) return "format";
  return null;
}

/** Helper to check that an object has only allowed keys (unknown/forbidden keys are always refused, even if `undefined`). */
function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) return false;
  }
  return true;
}

/** AS2: validates and normalizes `ask.form`. Returns `null` if invalid. */
export function parseAskForm(raw: unknown): AskForm | null {
  if (!isPlainObject(raw)) return null;
  if (!hasOnlyKeys(raw, ["type", "properties", "required", "additionalProperties"])) return null;
  if (raw.type !== "object") return null;
  if (raw.additionalProperties !== undefined && raw.additionalProperties !== false) return null;
  if (!isPlainObject(raw.properties)) return null;
  const propEntries = Object.entries(raw.properties);
  if (propEntries.length < 1 || propEntries.length > PROPERTIES_AT_MOST) return null;

  const properties: Record<string, AskProperty> = {};
  for (const [key, spec] of propEntries) {
    if (!PROP_NAME.test(key) || BANNED_KEYS.has(key) || !isPlainObject(spec)) return null;
    const parsed = parseProperty(spec);
    if (parsed === null) return null;
    properties[key] = parsed;
  }

  let required: string[] | undefined;
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required)) return null;
    const seen = new Set<string>();
    required = [];
    for (const r of raw.required) {
      if (typeof r !== "string" || !Object.hasOwn(properties, r) || seen.has(r)) return null;
      seen.add(r);
      required.push(r);
    }
  }

  const form: AskForm = {
    type: "object",
    properties,
    ...(required !== undefined ? { required } : {}),
    ...(raw.additionalProperties === false ? { additionalProperties: false } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(form)) > FORM_BYTES) return null;
  return form;
}

function parseProperty(spec: Record<string, unknown>): AskProperty | null {
  const type = spec.type;
  if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") return null;
  if (spec.title !== undefined && !isPlainText(spec.title, 1, 100)) return null;
  if (spec.description !== undefined && !isPlainText(spec.description, 1, 300)) return null;
  const common = {
    ...(spec.title !== undefined ? { title: spec.title as string } : {}),
    ...(spec.description !== undefined ? { description: spec.description as string } : {}),
  };

  if (type === "boolean") {
    if (!hasOnlyKeys(spec, ["type", "title", "description", "default"])) return null;
    if (spec.default !== undefined && typeof spec.default !== "boolean") return null;
    return { type: "boolean", ...common, ...(spec.default !== undefined ? { default: spec.default as boolean } : {}) };
  }

  if (type === "number" || type === "integer") {
    if (!hasOnlyKeys(spec, ["type", "title", "description", "default", "minimum", "maximum"])) return null;
    const checkNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && (type === "number" || Number.isSafeInteger(n));
    if (spec.minimum !== undefined && !checkNum(spec.minimum)) return null;
    if (spec.maximum !== undefined && !checkNum(spec.maximum)) return null;
    if (spec.minimum !== undefined && spec.maximum !== undefined && (spec.minimum as number) > (spec.maximum as number)) return null;
    const prop: AskNumberProperty = {
      type,
      ...common,
      ...(spec.minimum !== undefined ? { minimum: Object.is(spec.minimum, -0) ? 0 : (spec.minimum as number) } : {}),
      ...(spec.maximum !== undefined ? { maximum: Object.is(spec.maximum, -0) ? 0 : (spec.maximum as number) } : {}),
    };
    if (spec.default !== undefined) {
      if (checkPropertyValue(prop, spec.default) !== null) return null;
      prop.default = Object.is(spec.default, -0) ? 0 : (spec.default as number);
    }
    return prop;
  }

  // string
  const hasEnum = spec.enum !== undefined;
  const hasEnumNames = spec.enumNames !== undefined;
  const hasOneOf = spec.oneOf !== undefined;
  const hasBoundsOrFormat = spec.minLength !== undefined || spec.maxLength !== undefined || spec.format !== undefined;
  if (hasEnumNames && !hasEnum) return null;
  if ((hasEnum && hasOneOf) || ((hasEnum || hasOneOf) && hasBoundsOrFormat)) return null;

  let prop: AskStringProperty;
  if (hasEnum) {
    if (!hasOnlyKeys(spec, ["type", "title", "description", "default", "enum", "enumNames"])) return null;
    if (!Array.isArray(spec.enum) || spec.enum.length < 1 || spec.enum.length > CHOICES_AT_MOST) return null;
    const seen = new Set<string>();
    const values: string[] = [];
    for (const item of spec.enum) {
      if (!isPlainText(item, 1, 200) || seen.has(item)) return null;
      seen.add(item);
      values.push(item);
    }
    let enumNames: string[] | undefined;
    if (hasEnumNames) {
      if (!Array.isArray(spec.enumNames) || spec.enumNames.length !== values.length) return null;
      enumNames = [];
      for (const label of spec.enumNames) {
        if (!isPlainText(label, 1, 100)) return null;
        enumNames.push(label);
      }
    }
    prop = { type: "string", ...common, enum: values, ...(enumNames !== undefined ? { enumNames } : {}) };
  } else if (hasOneOf) {
    if (!hasOnlyKeys(spec, ["type", "title", "description", "default", "oneOf"])) return null;
    if (!Array.isArray(spec.oneOf) || spec.oneOf.length < 1 || spec.oneOf.length > CHOICES_AT_MOST) return null;
    const seen = new Set<string>();
    const items: AskOneOf[] = [];
    for (const entry of spec.oneOf) {
      if (!isPlainObject(entry) || !hasOnlyKeys(entry, ["const", "title"])) return null;
      if (!isPlainText(entry.const, 1, 200) || !isPlainText(entry.title, 1, 100) || seen.has(entry.const)) return null;
      seen.add(entry.const);
      items.push({ const: entry.const, title: entry.title });
    }
    prop = { type: "string", ...common, oneOf: items };
  } else {
    if (!hasOnlyKeys(spec, ["type", "title", "description", "default", "minLength", "maxLength", "format"])) return null;
    if (spec.minLength !== undefined && (!Number.isInteger(spec.minLength) || (spec.minLength as number) < 0 || (spec.minLength as number) > STRING_MAX_DEFAULT)) return null;
    if (spec.maxLength !== undefined && (!Number.isInteger(spec.maxLength) || (spec.maxLength as number) < 1 || (spec.maxLength as number) > STRING_MAX_DEFAULT)) return null;
    if (spec.minLength !== undefined && spec.maxLength !== undefined && (spec.minLength as number) > (spec.maxLength as number)) return null;
    if (spec.format !== undefined && (typeof spec.format !== "string" || !(FORMATS as readonly string[]).includes(spec.format))) return null;
    prop = {
      type: "string",
      ...common,
      ...(spec.minLength !== undefined ? { minLength: Object.is(spec.minLength, -0) ? 0 : (spec.minLength as number) } : {}),
      ...(spec.maxLength !== undefined ? { maxLength: spec.maxLength as number } : {}),
      ...(spec.format !== undefined ? { format: spec.format as StringFormat } : {}),
    };
  }

  if (spec.default !== undefined) {
    if (checkPropertyValue(prop, spec.default) !== null) return null;
    prop.default = spec.default as string;
  }
  return prop;
}

/** AS1, AS2: structurally validates `ask` (and checks alignment with `forNames`). Returns normalized `Ask` or `null`. */
export function parseAsk(raw: unknown, forNames: readonly string[] | undefined): { ask: Ask; for: string[] } | null {
  if (!isPlainObject(raw)) return null;
  if (!hasOnlyKeys(raw, ["of", "say", "form", "answers", "about"])) return null;

  // of
  const rawOf = typeof raw.of === "string" ? [raw.of] : raw.of;
  if (!Array.isArray(rawOf) || rawOf.length < 1 || rawOf.length > OF_AT_MOST) return null;
  const seenOf = new Set<string>();
  const of: string[] = [];
  for (const item of rawOf) {
    if (typeof item !== "string" || seenOf.has(item)) return null;
    if (item.includes(":") || item.includes("/")) {
      if (!isTargetSyntax(item)) return null;
    } else if (!isRoleName(item)) {
      return null;
    }
    seenOf.add(item);
    of.push(item);
  }

  // say
  if (!isPlainText(raw.say, 1, 200, 800)) return null;

  // about
  let about: Id | undefined;
  if (raw.about !== undefined) {
    if (!isAboutId(raw.about)) return null;
    about = raw.about;
  }

  // form
  let form: AskForm | undefined;
  if (raw.form !== undefined) {
    const parsedForm = parseAskForm(raw.form);
    if (parsedForm === null) return null;
    form = parsedForm;
  }

  // answers
  let answers: AskAnswer[] | undefined;
  if (raw.answers !== undefined) {
    if (!Array.isArray(raw.answers) || raw.answers.length < 1 || raw.answers.length > ANSWERS_AT_MOST) return null;
    const seenNames = new Set<string>();
    answers = [];
    for (const entry of raw.answers) {
      if (!isPlainObject(entry) || !hasOnlyKeys(entry, ["name", "label", "form"])) return null;
      if (typeof entry.name !== "string" || !MESSAGE_NAME.test(entry.name) || seenNames.has(entry.name)) return null;
      if (!isPlainText(entry.label, 1, 64)) return null;
      if (entry.form !== undefined) {
        if (entry.form !== false || form === undefined) return null;
      }
      seenNames.add(entry.name);
      answers.push({ name: entry.name, label: entry.label, ...(entry.form === false ? { form: false } : {}) });
    }
  }

  // for / answers alignment
  let effectiveFor: string[];
  if (forNames === undefined) {
    if (answers === undefined) return null;
    effectiveFor = answers.map(a => a.name);
  } else {
    if (answers !== undefined && !answers.every(a => forNames.includes(a.name))) return null;
    effectiveFor = [...forNames];
  }
  if (effectiveFor.length < 1 || effectiveFor.length > ANSWERS_AT_MOST) return null;

  const ask: Ask = {
    of,
    say: raw.say,
    ...(form !== undefined ? { form } : {}),
    ...(answers !== undefined ? { answers } : {}),
    ...(about !== undefined ? { about } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(ask)) > ASK_BYTES) return null;
  return { ask, for: effectiveFor };
}

/** AS1: which message names are answerable via `POST /api/v1/runs/<id>/answer`. */
export function answerableNames(ask: Ask, forNames: readonly string[] | undefined): string[] {
  if (ask.answers !== undefined) return ask.answers.map(a => a.name);
  return forNames ? [...forNames] : [];
}

/** AS8: validates submitted `data` against `ask.form` inside the answer transaction. Normalizes `-0` to `0`. */
export function validateAnswerData(
  ask: Ask,
  answerName: string,
  rawData: Json | undefined,
): { ok: true; data: JsonObject | undefined } | { ok: false; issues: AskIssue[] } {
  const chosen = ask.answers?.find(a => a.name === answerName);
  const formApplies = ask.form !== undefined && chosen?.form !== false;
  if (!formApplies) {
    if (rawData !== undefined) return { ok: false, issues: [{ path: "", code: "unexpected" }] };
    return { ok: true, data: undefined };
  }
  const form = ask.form!;
  if (rawData === undefined || rawData === null || typeof rawData !== "object" || Array.isArray(rawData)) {
    return { ok: false, issues: [{ path: "", code: "type" }] };
  }

  const issues: AskIssue[] = [];
  const push = (issue: AskIssue) => {
    if (issues.length < ISSUES_AT_MOST) issues.push(issue);
  };
  const input = rawData as Record<string, Json>;

  // Unknown keys (additionalProperties: false, never echoing attacker key names).
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(form.properties, key)) push({ path: "", code: "unknown" });
  }

  // Required keys.
  for (const req of form.required ?? []) {
    if (!Object.hasOwn(input, req)) push({ path: req, code: "required" });
  }

  // Present keys.
  const cleaned: JsonObject = {};
  for (const [key, prop] of Object.entries(form.properties)) {
    if (!Object.hasOwn(input, key)) continue;
    const val = input[key];
    const code = checkPropertyValue(prop, val);
    if (code !== null) {
      push({ path: key, code });
    } else {
      cleaned[key] = typeof val === "number" && Object.is(val, -0) ? 0 : (val as Json);
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, data: cleaned };
}
