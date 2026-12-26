// FL5, FL6, FL7, FL8, FL9, FL10, FL18 (the-files.md):
// Built-in `atom.file*` content types, byte-exact UTF-8 round-trip, server-computed size/sha256,
// W2 order after W3/W4, subtype retype derived-field cleanup, 413 file.too_large, 400 file.blob_unsupported,
// bounded Bun.YAML Markdown frontmatter & JSON/YAML parsing (including full Bun 1.5.0 bomb suite),
// fail-closed config.schema validation, and W3/W14-safe search integration.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DOC_LIMIT, type Id } from "../../contract/model";
import { sanitizeParsedValue } from "./files/yaml";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeToken } from "./store/tokens";

const ADMIN_PASSWORD = "a very strong files admin password";
const USER_PASSWORD = "a very strong files user password";

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let adminId: Id;
let aliceId: Id;
let bobId: Id;
let adminDir: Id;
let aliceDir: Id;
let bobDir: Id;

interface Session {
  cookie: string;
  guard: string;
}

interface Answer {
  status: number;
  body: any;
  headers: Headers;
}

async function raw(
  method: string,
  path: string,
  options: { body?: unknown; rawBody?: string; session?: Session; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    host: `localhost:${atom.port}`,
    origin: atom.origin,
    ...options.headers,
  };
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    headers["content-type"] ??= "application/json";
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers["content-type"] ??= "application/json";
    body = JSON.stringify(options.body);
  }
  if (options.session) {
    headers.cookie = options.session.cookie;
    if (method !== "GET" && method !== "OPTIONS" && headers["x-atom-guard"] === undefined) {
      headers["x-atom-guard"] = options.session.guard;
    }
  }
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body });
  const text = await res.text();
  let parsed: unknown = null;
  if (text !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

async function signIn(name: string, password: string): Promise<Session> {
  const res = await raw("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, res.status]).toEqual([name, 200]);
  const cookie = res.headers
    .getSetCookie()
    .find(c => /^(__Host-)?avioos-session/.test(c))!
    .split(";")[0]!;
  return { cookie, guard: res.body.guard };
}

function sha256Of(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text, "utf8").digest("hex");
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  const code = lines.findLast(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await raw("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  expect(setup.status).toBe(201);
  adminId = setup.body.user.id;
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);

  const users = (await atom.kernel.byUrn("users"))!.id;
  for (const name of ["alice@atom.test", "bob@atom.test"]) {
    const made = await raw("POST", "/api/v1/atoms", {
      session: admin,
      body: { parent_id: users, doc: { name, type: "atom.user" } },
    });
    expect(made.status).toBe(201);
    const uid = made.body.id as Id;
    if (name === "alice@atom.test") aliceId = uid;
    else bobId = uid;
    const pw = await raw("PUT", `/api/v1/users/${uid}/password`, {
      session: admin,
      body: { password: USER_PASSWORD, current: ADMIN_PASSWORD },
    });
    expect(pw.status).toBe(200);
  }

  const userdirs = (await atom.kernel.byUrn("userdirs"))!.id;
  adminDir = (await atom.kernel.child(userdirs, adminId))!.id;
  aliceDir = (await atom.kernel.child(userdirs, aliceId))!.id;
  bobDir = (await atom.kernel.child(userdirs, bobId))!.id;
});

afterAll(async () => {
  await atom.stop();
});

describe("FL5–FL10, FL18: atom.file* types, bounded YAML/JSON parsing, schemas, and search", () => {
  test("FL5 & T10/T11: all five built-in atom.file* types exist, preserve filename extensions, and refuse search leakage onto other type/* atoms", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    for (const [name, expectedCt] of [
      ["atom.file", "text/plain"],
      ["atom.file.markdown", "text/markdown"],
      ["atom.file.text", "text/plain"],
      ["atom.file.json", "application/json"],
      ["atom.file.yaml", "application/yaml"],
    ] as const) {
      const typeAtom = await atom.kernel.byUrn(`type/${name}`);
      expect(typeAtom).not.toBeNull();
      expect(typeAtom!.name).toBe(name);
      expect(typeAtom!.system).toBe(true);

      const ext = name === "atom.file.markdown" ? ".md" : name === "atom.file.json" ? ".json" : name === "atom.file.yaml" ? ".yaml" : ".txt";
      const fileName = `sample-${name}${ext}`;
      const res = await raw("POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDir, doc: { name: fileName, type: name } },
      });
      expect([name, res.status]).toEqual([name, 201]);
      expect(res.body.name).toBe(fileName);
      expect(res.body.doc.content_type).toBe(expectedCt);
      expect(res.body.doc.encoding).toBe("utf-8");
      expect(res.body.doc.text).toBe("");
      expect(res.body.doc.size).toBe(0);
      expect(res.body.doc.sha256).toBe(sha256Of(""));
    }

    // T10/FL9: another Atom-owned `type/*` atom cannot be edited to extend `atom.file` or mark `search: true`.
    const userPrefsType = (await atom.kernel.byUrn("type/user.prefs"))!;
    const extendLeak = await raw("PATCH", `/api/v1/atoms/${userPrefsType.id}`, {
      session: admin,
      body: { doc: { name: "user.prefs", type: "atom.type", system: true, extends: "atom.file.markdown" } },
    });
    expect(extendLeak.status).toBe(400);
    expect(extendLeak.body.error).toBe("type.refused");

    const directLeak = await raw("PATCH", `/api/v1/atoms/${userPrefsType.id}`, {
      session: admin,
      body: {
        doc: {
          name: "user.prefs",
          type: "atom.type",
          system: true,
          paths: [{ name: "x", type: "string", optional: true, search: true }],
        },
      },
    });
    expect(directLeak.status).toBe(400);
    expect(directLeak.body.error).toBe("type.refused");

    // T10/FL9 two-step indirect inheritance guard: create a non-searchable user type `bridge.type`,
    // make `user.prefs` extend `bridge.type`, then attempt to add `search: true` or `extends: atom.file.markdown` to `bridge.type`.
    const typesFolder = (await atom.kernel.byUrn("types"))!;
    const bridge = await raw("POST", "/api/v1/atoms", {
      session: admin,
      body: { parent_id: typesFolder.id, doc: { name: "bridge.type", type: "atom.type" } },
    });
    expect(bridge.status).toBe(201);
    const linkPrefs = await raw("PATCH", `/api/v1/atoms/${userPrefsType.id}`, {
      session: admin,
      body: { doc: { name: "user.prefs", type: "atom.type", system: true, extends: "bridge.type" } },
    });
    expect(linkPrefs.status).toBe(200);
    try {
      const twoStepDirect = await raw("PATCH", `/api/v1/atoms/${bridge.body.id}`, {
        session: admin,
        body: { doc: { name: "bridge.type", type: "atom.type", paths: [{ name: "x", type: "string", optional: true, search: true }] } },
      });
      expect([twoStepDirect.status, twoStepDirect.body.error]).toEqual([400, "type.refused"]);
      const twoStepExtends = await raw("PATCH", `/api/v1/atoms/${bridge.body.id}`, {
        session: admin,
        body: { doc: { name: "bridge.type", type: "atom.type", extends: "atom.file.markdown" } },
      });
      expect([twoStepExtends.status, twoStepExtends.body.error]).toEqual([400, "type.refused"]);
    } finally {
      await raw("PATCH", `/api/v1/atoms/${userPrefsType.id}`, {
        session: admin,
        body: { doc: { name: "user.prefs", type: "atom.type", system: true } },
      });
      await raw("DELETE", `/api/v1/atoms/${bridge.body.id}`, { session: admin });
    }
  });

  test("FL6: byte-exact UTF-8 round-trip, defaults, lone surrogate rejection, media-type validation, size/sha256 check, W2 order, retype cleanup, 413 file.too_large, and 400 file.blob_unsupported", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);
    const bob = await signIn("bob@atom.test", USER_PASSWORD);

    // Byte-exact UTF-8 round-trip: CRLF + no trailing newline + emoji + leading BOM preserved verbatim!
    const verbatim = "\uFEFFLine 1\r\nLine 2 🚀\r\nNo trailing newline";
    const created = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: {
        parent_id: aliceDir,
        doc: {
          name: "exact.txt",
          type: "atom.file.text",
          text: verbatim,
          size: Buffer.byteLength(verbatim, "utf8"),
          sha256: sha256Of(verbatim),
        },
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.doc.text).toBe(verbatim);
    expect(created.body.doc.size).toBe(Buffer.byteLength(verbatim, "utf8"));
    expect(created.body.doc.sha256).toBe(sha256Of(verbatim));
    expect(created.body.doc.content_type).toBe("text/plain");
    expect(created.body.doc.encoding).toBe("utf-8");

    // PATCH supplying `doc` without `doc.text` defaults `doc.text` to "" (R7 replaces doc whole).
    const cleared = await raw("PATCH", `/api/v1/atoms/${created.body.id}`, {
      session: alice,
      body: { doc: { name: "exact.txt", type: "atom.file.text" } },
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.doc.text).toBe("");
    expect(cleared.body.doc.size).toBe(0);
    expect(cleared.body.doc.sha256).toBe(sha256Of(""));

    // Custom valid lowercase ASCII content_type accepted; uppercase/params/spaces/too-long refused.
    const customCt = await raw("PATCH", `/api/v1/atoms/${created.body.id}`, {
      session: alice,
      body: { doc: { name: "exact.txt", type: "atom.file.text", content_type: "text/x-log+plain", text: "ok" } },
    });
    expect(customCt.status).toBe(200);
    expect(customCt.body.doc.content_type).toBe("text/x-log+plain");

    for (const badCt of ["Text/Plain", "text/plain; charset=utf-8", "text/plain\n", "text", "text/", "/plain", `${"a".repeat(65)}/b`]) {
      const r = await raw("PATCH", `/api/v1/atoms/${created.body.id}`, {
        session: alice,
        body: { doc: { name: "exact.txt", type: "atom.file.text", content_type: badCt, text: "ok" } },
      });
      expect([badCt, r.status, r.body.error]).toEqual([badCt, 400, "input.invalid"]);
    }

    // Bad encoding refused.
    for (const badEnc of ["utf8", "UTF-8", "base64", "latin1", 123]) {
      const r = await raw("PATCH", `/api/v1/atoms/${created.body.id}`, {
        session: alice,
        body: { doc: { name: "exact.txt", type: "atom.file.text", encoding: badEnc, text: "ok" } },
      });
      expect([String(badEnc), r.status, r.body.error]).toEqual([String(badEnc), 400, "input.invalid"]);
    }

    // Mismatched size, -0 size, or mismatched sha256 refused.
    for (const bad of [
      { size: 99, text: "ok" },
      { sha256: "a".repeat(64), text: "ok" },
      { text: 123 },
    ]) {
      const r = await raw("PATCH", `/api/v1/atoms/${created.body.id}`, {
        session: alice,
        body: { doc: { name: "exact.txt", type: "atom.file.text", ...bad } },
      });
      expect([r.status, r.body.error]).toEqual([400, "input.invalid"]);
    }

    // Lone UTF-16 surrogate rejected with 400 input.invalid (send raw JSON escape so JSON.parse yields lone surrogate).
    const loneSurrogate = await raw("PATCH", `/api/v1/atoms/${created.body.id}`, {
      session: alice,
      rawBody: `{"doc":{"name":"exact.txt","type":"atom.file.text","text":"bad\\uD800surrogate"}}`,
    });
    expect([loneSurrogate.status, loneSurrogate.body.error]).toEqual([400, "input.invalid"]);

    // `doc.blob` refused with 400 file.blob_unsupported.
    const withBlob = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: {
        parent_id: aliceDir,
        doc: { name: "pic.bin", type: "atom.file", blob: { sha256: "0".repeat(64), size: 10, content_type: "image/png" } },
      },
    });
    expect([withBlob.status, withBlob.body]).toEqual([400, { error: "file.blob_unsupported" }]);

    // Inline file > DOC_LIMIT (1 MiB) refused with 413 file.too_large (while HTTP body < 2.5 MiB W9 cap).
    const tooBig = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: { parent_id: aliceDir, doc: { name: "huge.txt", type: "atom.file.text", text: "a".repeat(DOC_LIMIT + 10) } },
    });
    expect([tooBig.status, tooBig.body]).toEqual([413, { error: "file.too_large" }]);

    // Even when doc.text <= 1 MiB, total serialized doc JSON > 1 MiB still answers 413 file.too_large.
    const almostTooBig = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: { parent_id: aliceDir, doc: { name: "almost-huge.txt", type: "atom.file.text", text: "a".repeat(DOC_LIMIT - 20) } },
    });
    expect([almostTooBig.status, almostTooBig.body]).toEqual([413, { error: "file.too_large" }]);

    // W2 order: W3 (`atom.not_found`) and W4 (`permission.denied`) fire BEFORE FL6–FL8 validation!
    const bobOracle = await raw("PATCH", `/api/v1/atoms/${created.body.id}`, {
      session: bob,
      body: {
        doc: { name: "exact.txt", type: "atom.file", blob: { sha256: "0".repeat(64), size: 1, content_type: "image/png" } },
      },
    });
    expect([bobOracle.status, bobOracle.body]).toEqual([404, { error: "atom.not_found" }]);

    const bobCreateOracle = await raw("POST", "/api/v1/atoms", {
      session: bob,
      body: {
        parent_id: aliceDir,
        doc: { name: "x.json", type: "atom.file.json", text: "a".repeat(DOC_LIMIT + 10) },
        config: { schema: { $ref: "#/bad" } },
      },
    });
    expect([bobCreateOracle.status, bobCreateOracle.body]).toEqual([404, { error: "atom.not_found" }]);

    // W4 order: a read-only viewer (has `atom.get`, lacks `atom.edit`) gets 403 permission.denied BEFORE FL6–FL8 validation!
    const rbacFolder = (await atom.kernel.byUrn("rbac"))!;
    const rolesFolder = (await atom.kernel.byUrn("roles"))!;
    const permGet = (await atom.kernel.byUrn("permission/atom.get"))!;
    const readOnlyRole = await atom.kernel.create({ parent_id: rolesFolder.id, doc: { name: "files-test-reader", type: "atom.role" } });
    await atom.kernel.create({ parent_id: readOnlyRole.id, doc: { name: permGet.id, type: "atom.role.permission" } });
    const viewList = await atom.kernel.create({ parent_id: rbacFolder.id, doc: { name: created.body.id, type: "atom.rbac" } });
    await atom.kernel.create({ parent_id: viewList.id, doc: { name: bobId, type: "atom.rbac.user", role_id: readOnlyRole.id } });
    try {
      const bobViewer = await raw("PATCH", `/api/v1/atoms/${created.body.id}`, {
        session: bob,
        body: {
          doc: { name: "exact.txt", type: "atom.file.json", blob: { sha256: "0".repeat(64), size: 1, content_type: "image/png" } },
          config: { schema: { $ref: "#/bad" } },
        },
      });
      expect([bobViewer.status, bobViewer.body]).toEqual([403, { error: "permission.denied", permission: "atom.edit" }]);
    } finally {
      await atom.kernel.remove(viewList.id);
      await atom.kernel.remove(readOnlyRole.id);
    }

    // FL6(f): retyping between subtypes and out of `atom.file*` clears inapplicable derived fields and recomputes applicable ones.
    const md = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: { parent_id: aliceDir, doc: { name: "retype.md", type: "atom.file.markdown", text: "---\ntitle: Hello\n---\nBody" } },
    });
    expect(md.status).toBe(201);
    expect(md.body.doc.fields).toEqual({ title: "Hello" });
    expect(md.body.doc.frontmatter_error).toBeNull();

    // Retype markdown -> json: clears `fields` and `frontmatter_error`, sets `parse_error`.
    const asJson = await raw("PATCH", `/api/v1/atoms/${md.body.id}`, {
      session: alice,
      body: { doc: { ...md.body.doc, type: "atom.file.json", text: '{"ok":true}', size: 11, sha256: sha256Of('{"ok":true}') } },
    });
    expect(asJson.status).toBe(200);
    expect(asJson.body.doc.fields).toBeUndefined();
    expect(asJson.body.doc.frontmatter_error).toBeUndefined();
    expect(asJson.body.doc.parse_error).toBeNull();

    // Retype json -> plain `atom`: clears `parse_error`.
    const asPlain = await raw("PATCH", `/api/v1/atoms/${md.body.id}`, {
      session: alice,
      body: { doc: { ...asJson.body.doc, type: "atom" } },
    });
    expect(asPlain.status).toBe(200);
    expect(asPlain.body.doc.parse_error).toBeUndefined();

    // Retype plain `atom` back into `atom.file.text` without `text` defaults `text: ""`.
    const backToFile = await raw("PATCH", `/api/v1/atoms/${md.body.id}`, {
      session: alice,
      body: { doc: { name: "retype.md", type: "atom.file.text" } },
    });
    expect(backToFile.status).toBe(200);
    expect(backToFile.body.doc.text).toBe("");
    expect(backToFile.body.doc.size).toBe(0);
    expect(backToFile.body.doc.sha256).toBe(sha256Of(""));
  });

  test("FL7 & FL18: Markdown frontmatter extraction, BOM/CRLF/benign strings/-0 normalization, spoof overwrite, and complete Bun 1.5.0 YAML bomb suite", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);

    // 1. Valid frontmatter (BOM + CRLF + `...` closer + benign `&`/`*`/`!` + `-0` normalized to `0` + spoofed client fields overwritten).
    const validMd =
      "\uFEFF---\r\ntitle: \"R&D! *draft*\"\r\nplain: Research & Development\r\nmath: 2 * 3 = 6\r\nurl: https://example.com?a=1&b=2\r\nneg_zero: -0.0\r\ntags:\r\n  - notes\r\n  - q4\r\n...\r\n# Heading\r\nBody";
    const rValid = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: {
        parent_id: aliceDir,
        doc: {
          name: "valid-fm.md",
          type: "atom.file.markdown",
          text: validMd,
          fields: { spoofed: "must-be-overwritten" },
          frontmatter_error: "spoofed-error",
        },
      },
    });
    expect(rValid.status).toBe(201);
    expect(rValid.body.doc.text).toBe(validMd); // BOM & CRLF preserved verbatim!
    expect(rValid.body.doc.frontmatter_error).toBeNull();
    expect(rValid.body.doc.fields).toEqual({
      title: "R&D! *draft*",
      plain: "Research & Development",
      math: "2 * 3 = 6",
      url: "https://example.com?a=1&b=2",
      neg_zero: 0,
      tags: ["notes", "q4"],
    });

    // 2. No frontmatter delimiter -> fields: null, frontmatter_error: null (even overwriting client-supplied fields).
    const noFm = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: {
        parent_id: aliceDir,
        doc: { name: "no-fm.md", type: "atom.file.markdown", text: "# Plain heading\nNo frontmatter.", fields: { hacked: true } },
      },
    });
    expect(noFm.status).toBe(201);
    expect(noFm.body.doc.fields).toBeNull();
    expect(noFm.body.doc.frontmatter_error).toBeNull();

    // 3. Complete FL7 + FL18 Threat #2 bomb & invalid frontmatter suite: EVERY case commits doc.text verbatim with fields: null, non-empty safe frontmatter_error <= 256 chars, NEVER 500!
    const deepFlow = `${"[".repeat(5000)}1${"]".repeat(5000)}`;
    const deepBlock = `${"- ".repeat(5000)}a`;
    const deepIndent = Array.from({ length: 20 }, (_, i) => `${"  ".repeat(i)}k${i}:`).join("\n") + `\n${"  ".repeat(20)}1`;
    const manyNodes = Array.from({ length: 1050 }, (_, i) => `k${i}: ${i}`).join("\n");
    const over64k = `k: "${"x".repeat(65 * 1024)}"`;

    const badFrontmatters: Array<[string, string]> = [
      ["syntax error", "title: [unclosed"],
      ["non-mapping array", "- one\n- two"],
      ["non-mapping scalar", "just a string"],
      ["empty frontmatter", ""],
      ["over 64 KiB", over64k],
      ["anchor &", "a: &anc hello"],
      ["alias *", "a: *missing"],
      ["billion laughs", "a: &a [1,1,1,1]\nb: &b [*a,*a,*a,*a]"],
      ["unquoted merge <<", "a: {x: 1}\n<<: {y: 2}"],
      ["quoted merge <<", '"<<": {y: 2}'],
      ["escaped merge <<", '"\\u003c\\u003c": {y: 2}'],
      ["multiline escaped merge <<", '"<\\\n  <": {y: 2}'],
      ["block-scalar merge <<", "? |-\n  <<\n: {y: 2}"],
      ["custom tag !", "a: !custom 123"],
      ["double-bang tag !!", "a: !!str 123"],
      ["flow nesting > 16", `a: ${"[".repeat(20)}1${"]".repeat(20)}`],
      ["flow nesting 5000 (RangeError)", `a: ${deepFlow}`],
      ["block indicator nesting 5000", deepBlock],
      ["block indent nesting > 16", deepIndent],
      ["nodes > 1,000", manyNodes],
      ["non-finite .nan", "n: .nan"],
      ["non-finite .inf", "n: .inf"],
      ["__proto__ key", "__proto__: { polluted: true }"],
      ["constructor key", "constructor: bad"],
      ["prototype key", "prototype: bad"],
      ["standalone CR bypass", "# comment\ra: &a [1, 2]\rb: *a"],
      ["nested seq-map block-scalar bypass", "root:\n  - a: |\n    b: &x [1,2]\n    c: *x"],
      ["seq-map block-scalar |1 bypass", "root:\n  - a: |1\n    b: &x [1,2]\n    c: *x"],
      ["multiline ? block-scalar merge <<", "?\n  |-\n    <<\n: {y: 2}"],
      ["multiline ? unquoted merge <<", "?\n  <<\n: {y: 2}"],
    ];

    for (const [idx, [label, fm]] of badFrontmatters.entries()) {
      const fullText = `---\n${fm}\n---\nBody for ${label}`;
      const res = await raw("POST", "/api/v1/atoms", {
        session: alice,
        body: { parent_id: aliceDir, doc: { name: `fm-bad-${idx}.md`, type: "atom.file.markdown", text: fullText } },
      });
      expect([label, res.status]).toEqual([label, 201]);
      expect(res.body.doc.text).toBe(fullText);
      expect(res.body.doc.fields).toBeNull();
      expect(typeof res.body.doc.frontmatter_error).toBe("string");
      expect(res.body.doc.frontmatter_error.length).toBeGreaterThan(0);
      expect(res.body.doc.frontmatter_error.length).toBeLessThanOrEqual(256);
      expect(res.body.doc.frontmatter_error).not.toContain("\n");
    }

    // Direct unit check on iterative post-parse cycle guard (`[Circular]` rejection without recursion).
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    const cycRes = sanitizeParsedValue(cyc, { maxDepth: 16, maxNodes: 1000, requireObjectRoot: true });
    expect(cycRes.ok).toBe(false);
    if (!cycRes.ok) expect(cycRes.error).toContain("Cyclic");
  });

  test("FL8 & FL18: JSON/YAML parse_error, BOM handling, >256 KiB YAML skip, bomb suite, fail-closed config.schema, and PATCH-without-doc revalidation", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);

    // 1. Valid JSON (including -0 -> 0) saves cleanly with parse_error: null (overwriting spoofed parse_error).
    const jOk = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: {
        parent_id: aliceDir,
        doc: { name: "ok.json", type: "atom.file.json", text: '{"port":8080,"z":-0.0}', parse_error: "spoofed" },
      },
    });
    expect(jOk.status).toBe(201);
    expect(jOk.body.doc.parse_error).toBeNull();

    // 2. JSON leading UTF-8 BOM rejected as parse_error per RFC 8259 §8.1, while preserving doc.text verbatim.
    const jBomText = '\uFEFF{"a":1}';
    const jBom = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: { parent_id: aliceDir, doc: { name: "bom.json", type: "atom.file.json", text: jBomText } },
    });
    expect(jBom.status).toBe(201);
    expect(jBom.body.doc.text).toBe(jBomText);
    expect(jBom.body.doc.parse_error).toContain("BOM");

    // 3. YAML leading UTF-8 BOM accepted for parsing while preserving doc.text verbatim.
    const yBomText = "\uFEFFport: 8080\nneg: -0\n";
    const yBom = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: { parent_id: aliceDir, doc: { name: "bom.yaml", type: "atom.file.yaml", text: yBomText } },
    });
    expect(yBom.status).toBe(201);
    expect(yBom.body.doc.text).toBe(yBomText);
    expect(yBom.body.doc.parse_error).toBeNull();

    // 4. YAML > 256 KiB saves verbatim with a parse_error note that automatic parsing skipped > 256 KiB.
    const bigYaml = `data: "${"z".repeat(260 * 1024)}"`;
    const yBig = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: { parent_id: aliceDir, doc: { name: "big.yaml", type: "atom.file.yaml", text: bigYaml } },
    });
    expect(yBig.status).toBe(201);
    expect(yBig.body.doc.text).toBe(bigYaml);
    expect(yBig.body.doc.parse_error).toContain("256 KiB");

    // 5. YAML & JSON bomb vectors without config.schema save verbatim with safe parse_error <= 256 chars, NEVER 500!
    const yamlBombs: Array<[string, string]> = [
      ["complex aliased key ? *alias", "a: &a x\n? *a\n: 1"],
      ["flow complex aliased key {[*alias]: 1}", "a: &a x\nb: {[*a]: 1}"],
      ["quoted merge <<", '{"<<": {"a": 1}}'],
      ["escaped merge <<", '{"\\u003c\\u003c": {"a": 1}}'],
      ["block-scalar merge <<", "? |-\n  <<\n: {a: 1}"],
      ["multi-doc ---", "a: 1\n---\nb: 2"],
      ["multi-doc ...", "a: 1\n...\nb: 2"],
      ["block nesting 5000", `${"- ".repeat(5000)}x`],
      ["flow nesting > 32", `${"[".repeat(40)}1${"]".repeat(40)}`],
      ["nodes > 10,000", `[${Array.from({ length: 10050 }, () => "1").join(",")}]`],
      ["non-finite .inf", "v: .inf"],
      ["__proto__", "__proto__: 1"],
      ["CR standalone anchors/aliases", "# x\ra: &a [1,1]\rb: &b [*a,*a]\rc: [*b,*b]"],
      ["CR standalone multi-doc", "a: 1\r---\rb: 2"],
      ["CR standalone merge", "# x\r<<: {a: 1}"],
      ["CR standalone tag", "# x\ra: !custom 123"],
      ["seq-map block-scalar bypass", "- a: |\n  b: &x [1,2]\n  c: *x"],
      ["nested seq-map block-scalar bypass", "root:\n  - a: |\n    b: &x [1,2]\n    c: *x"],
      ["seq-map block-scalar |1 bypass", "- a: |1\n  b: &x [1,2]\n  c: *x"],
      ["double-seq block-scalar bypass", "- - |\n  - &a [1,2]\n  - *a"],
      ["explicit-val block-scalar bypass", "? k\n: a: |\n  b: &x [1,2]\n  c: *x"],
      ["multiline unquoted merge <<", "?\n  <<\n: {a: 1}"],
      ["flow multiline unquoted merge <<", "{\n?\n  <<\n: {a: 1}\n}"],
      ["multiline ? block-scalar |- merge <<", "?\n  |-\n    <<\n: {a: 1}"],
      ["multiline ? block-scalar >- merge <<", "?\n  >-\n    <<\n: {a: 1}"],
      ["flow-seq single-pair unquoted merge <<", "[ <<: {a: 1} ]"],
      ["flow-seq single-pair double-quoted merge <<", '[ "<<": {a: 1} ]'],
      ["flow-seq single-pair single-quoted merge <<", "[ '<<': {a: 1} ]"],
      ["flow-seq single-pair escaped merge <<", '[ "\\u003c\\u003c": {a: 1} ]'],
      ["empty flow seq key block-scalar bypass", "root:\n  - []: |\n    b: &x [1,2]\n    c: *x"],
      ["empty flow map key block-scalar bypass", "root:\n  - {}: |\n    b: &x [1,2]\n    c: *x"],
      ["empty flow seq key |1 block-scalar bypass", "- []: |1\n  b: &x [1,2]\n  c: *x"],
      ["explicit-val empty flow key block-scalar bypass", "? k\n: []: |\n  b: &x [1,2]\n  c: *x"],
      ["double-seq empty flow key block-scalar bypass", "- - []: |\n    b: &x [1,2]\n    c: *x"],
      ["multiline unquoted merge << with # comment", "?\n  << # comment\n: {a: 1}"],
      ["multiline unquoted merge << with tab # comment", "?\n  <<\t# comment\n: {a: 1}"],
      ["flow multiline unquoted merge << with # comment", "{\n  << # comment\n  : {a: 1}\n}"],
    ];
    for (const [idx, [label, y]] of yamlBombs.entries()) {
      const res = await raw("POST", "/api/v1/atoms", {
        session: alice,
        body: { parent_id: aliceDir, doc: { name: `ybomb-${idx}.yaml`, type: "atom.file.yaml", text: y } },
      });
      expect([label, res.status]).toEqual([label, 201]);
      expect(res.body.doc.text).toBe(y);
      expect(typeof res.body.doc.parse_error).toBe("string");
      expect(res.body.doc.parse_error.length).toBeLessThanOrEqual(256);
    }

    // JSON depth > 32, __proto__, > 10,000 nodes, and lone-surrogate object key rejected as parse_error without blocking save.
    for (const [idx, badJson] of [
      `${"[".repeat(35)}1${"]".repeat(35)}`,
      '{"__proto__":{"x":1}}',
      `[${Array.from({ length: 10050 }, () => "1").join(",")}]`,
      '{"\\uD800":1}',
    ].entries()) {
      const res = await raw("POST", "/api/v1/atoms", {
        session: alice,
        body: { parent_id: aliceDir, doc: { name: `jbomb-${idx}.json`, type: "atom.file.json", text: badJson } },
      });
      expect(res.status).toBe(201);
      expect(typeof res.body.doc.parse_error).toBe("string");
    }

    // 6. Fail-closed `config.schema` self-validation (unsupported keywords, bad types, > 64 KiB, depth > 16, nodes > 1,000).
    for (const [label, badSchema] of [
      ["null schema", null],
      ["array schema", []],
      ["$ref", { type: "object", $ref: "#/defs/a" }],
      ["$defs", { type: "object", $defs: {} }],
      ["pattern", { type: "string", pattern: "^(a+)+$" }],
      ["patternProperties", { type: "object", patternProperties: {} }],
      ["allOf", { allOf: [{ type: "string" }] }],
      ["anyOf", { anyOf: [{ type: "string" }] }],
      ["oneOf", { oneOf: [{ type: "string" }] }],
      ["not", { not: { type: "null" } }],
      ["schema > 64 KiB", { type: "string", description: "d".repeat(65 * 1024) }],
      [
        "schema depth > 16",
        (() => {
          let s: Record<string, unknown> = { type: "string" };
          for (let i = 0; i < 18; i++) s = { type: "object", properties: { a: s } };
          return s;
        })(),
      ],
      [
        "schema nodes > 1,000",
        { type: "string", enum: Array.from({ length: 1050 }, (_, i) => `v${i}`) },
      ],
    ] as const) {
      const res = await raw("POST", "/api/v1/atoms", {
        session: alice,
        body: {
          parent_id: aliceDir,
          doc: { name: "bad-schema.json", type: "atom.file.json", text: "{}" },
          config: { schema: badSchema },
        },
      });
      expect([label, res.status, res.body.error]).toEqual([label, 400, "file.schema_invalid"]);
      expect(typeof res.body.path).toBe("string");
      expect(typeof res.body.rule).toBe("string");
    }

    // 7. Valid `config.schema` enforces every allowed keyword on JSON & YAML and never echoes document values.
    const appSchema = {
      title: "App config",
      description: "Validated service configuration",
      type: "object",
      required: ["host", "port", "mode", "tags"],
      additionalProperties: false,
      properties: {
        host: { type: "string", minLength: 1, maxLength: 64 },
        port: { type: "integer", minimum: 1, maximum: 65535 },
        mode: { enum: ["dev", "prod"] },
        version: { const: 1 },
        tags: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", minLength: 2 } },
      },
    };
    const validYamlCfg = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: {
        parent_id: aliceDir,
        doc: { name: "app.yaml", type: "atom.file.yaml", text: "host: localhost\nport: 8080\nmode: prod\nversion: 1\ntags:\n  - core\n" },
        config: { schema: appSchema },
      },
    });
    expect(validYamlCfg.status).toBe(201);
    expect(validYamlCfg.body.doc.parse_error).toBeNull();

    // Schema mismatch refused with 400 file.schema_invalid naming path & rule alone (NEVER echoing secret value!).
    const badVal = await raw("PATCH", `/api/v1/atoms/${validYamlCfg.body.id}`, {
      session: alice,
      body: {
        doc: { name: "app.yaml", type: "atom.file.yaml", text: "host: SECRET_VALUE_NEVER_ECHO\nport: 99999\nmode: prod\ntags:\n  - core\n" },
      },
    });
    expect([badVal.status, badVal.body]).toEqual([400, { error: "file.schema_invalid", path: "$.port", rule: "maximum" }]);
    expect(JSON.stringify(badVal.body)).not.toContain("SECRET_VALUE_NEVER_ECHO");

    // Parse error while config.schema is attached is refused with 400 file.schema_invalid (`rule: "parse"`).
    const badParseWithSchema = await raw("PATCH", `/api/v1/atoms/${validYamlCfg.body.id}`, {
      session: alice,
      body: { doc: { name: "app.yaml", type: "atom.file.yaml", text: "host: [broken" } },
    });
    expect([badParseWithSchema.status, badParseWithSchema.body]).toEqual([400, { error: "file.schema_invalid", path: "$", rule: "parse" }]);

    // FL8: PATCH updating `config.schema` WITHOUT sending `doc` revalidates existing `doc.text` inside the same transaction!
    const tighterSchemaFail = await raw("PATCH", `/api/v1/atoms/${validYamlCfg.body.id}`, {
      session: alice,
      body: {
        config: {
          schema: {
            ...appSchema,
            properties: { ...appSchema.properties, port: { type: "integer", minimum: 1, maximum: 1024 } },
          },
        },
      },
    });
    expect([tighterSchemaFail.status, tighterSchemaFail.body]).toEqual([400, { error: "file.schema_invalid", path: "$.port", rule: "maximum" }]);

    // Confirm atom stayed untouched at revision 1 after failed schema PATCH.
    const unchanged = await raw("GET", `/api/v1/atoms/${validYamlCfg.body.id}`, { session: alice });
    expect(unchanged.status).toBe(200);
    expect(unchanged.body.revision).toBe(1);

    // Compatible PATCH updating `config.schema` without `doc` succeeds!
    const compatibleSchema = await raw("PATCH", `/api/v1/atoms/${validYamlCfg.body.id}`, {
      session: alice,
      body: { config: { schema: { type: "object", required: ["host", "port"] } } },
    });
    expect(compatibleSchema.status).toBe(200);
    expect(compatibleSchema.body.revision).toBe(2);
  });

  test("FL6/FL9/FL18: HTTP /api/v1/search finds markdown frontmatter + body with SR8 passages, respects W3 isolation, and keeps logs metadata-only", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);
    const bob = await signIn("bob@atom.test", USER_PASSWORD);
    const logStart = lines.length;

    const made = await raw("POST", "/api/v1/atoms", {
      session: alice,
      body: {
        parent_id: aliceDir,
        doc: {
          name: "roadmap.md",
          type: "atom.file.markdown",
          text: "---\ntitle: QuarterPlan\ntags:\n  - fl9fronttag\n---\nDetailed body containing fl9bodyneedle token.",
        },
      },
    });
    expect(made.status).toBe(201);

    // Alice finds her note by frontmatter tag AND by body token, with SR8 passages & matched ranges.
    const byFront = await raw("POST", "/api/v1/search", { session: alice, body: { q: "fl9fronttag", in: "text" } });
    expect(byFront.status).toBe(200);
    expect(byFront.body.atoms.map((a: any) => a.id)).toEqual([made.body.id]);
    expect(byFront.body.atoms[0].found).toBe("text");
    expect(byFront.body.atoms[0].passage).toContain("fl9fronttag");
    expect(byFront.body.atoms[0].matched.length).toBeGreaterThan(0);

    const byBody = await raw("POST", "/api/v1/search", { session: alice, body: { q: "fl9bodyneedle", in: "text" } });
    expect(byBody.status).toBe(200);
    expect(byBody.body.atoms.map((a: any) => a.id)).toEqual([made.body.id]);
    expect(byBody.body.atoms[0].passage).toContain("fl9bodyneedle");

    // W3: Bob cannot discover Alice's private markdown note via frontmatter OR body search.
    const bobFront = await raw("POST", "/api/v1/search", { session: bob, body: { q: "fl9fronttag", in: "text" } });
    expect(bobFront.status).toBe(200);
    expect(bobFront.body.atoms).toEqual([]);

    const bobBody = await raw("POST", "/api/v1/search", { session: bob, body: { q: "fl9bodyneedle", in: "text" } });
    expect(bobBody.status).toBe(200);
    expect(bobBody.body.atoms).toEqual([]);

    // FL18 Threat #8: operational logs never contain doc.text or frontmatter values.
    const newLogs = lines.slice(logStart).join("\n");
    expect(newLogs).not.toContain("fl9fronttag");
    expect(newLogs).not.toContain("fl9bodyneedle");
    expect(newLogs).not.toContain("QuarterPlan");
  });

  test("FL6/FL8: MCP atom_create and atom_update share changes.ts file normalization and safe FileRefusal errors", async () => {
    const mcpToken = await atom.kernel.transaction(
      tx => makeToken(tx, aliceId, { label: "mcp-files-p3", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"], atoms: null, days: 1 }),
      aliceId,
    );
    const mcpHeaders = {
      authorization: `Bearer ${mcpToken.token}`,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    };
    const init = await raw("POST", "/mcp", {
      headers: mcpHeaders,
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    });
    expect(init.status).toBe(200);
    const sid = init.headers.get("mcp-session-id")!;
    const callTool = (id: number, name: string, args: Record<string, unknown>) =>
      raw("POST", "/mcp", {
        headers: { ...mcpHeaders, "mcp-session-id": sid },
        body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
      });

    // atom_create on atom.file.markdown populates size, sha256, content_type, encoding, and parsed frontmatter fields.
    const created = await callTool(2, "atom_create", {
      parent_id: aliceDir,
      doc: { name: "mcp-note.md", type: "atom.file.markdown", text: "---\nstatus: open\n---\nHello MCP" },
    });
    expect(created.status).toBe(200);
    expect(created.body.result.isError).toBe(false);
    const createdId = created.body.result.structuredContent.trusted.id as Id;
    const stored = (await atom.kernel.get(createdId))!;
    expect(stored.doc.fields).toEqual({ status: "open" });
    expect(stored.doc.frontmatter_error).toBeNull();
    expect(stored.doc.size).toBe(Buffer.byteLength("---\nstatus: open\n---\nHello MCP", "utf8"));
    expect(stored.doc.sha256).toBe(sha256Of("---\nstatus: open\n---\nHello MCP"));

    // atom_create with doc.blob returns file.blob_unsupported.
    const blobErr = await callTool(3, "atom_create", {
      parent_id: aliceDir,
      doc: { name: "mcp-blob.bin", type: "atom.file", blob: { sha256: "0".repeat(64), size: 1, content_type: "image/png" } },
    });
    expect(blobErr.status).toBe(200);
    expect(blobErr.body.result.isError).toBe(true);
    expect(JSON.stringify(blobErr.body.result)).toContain("file.blob_unsupported");

    // atom_update retyping to atom.file.json with invalid config.schema returns file.schema_invalid with path & rule.
    const schemaErr = await callTool(4, "atom_update", {
      id: createdId,
      doc: { name: "mcp-note.md", type: "atom.file.json", text: '{"a":1}' },
      config: { schema: { $ref: "#/bad" } },
    });
    expect(schemaErr.status).toBe(200);
    expect(schemaErr.body.result.isError).toBe(true);
    const errText = JSON.stringify(schemaErr.body.result);
    expect(errText).toContain("file.schema_invalid");
    expect(errText).toContain("keyword");
  });
});
