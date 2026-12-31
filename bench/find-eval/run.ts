#!/usr/bin/env bun
// Part 1 (#235): English-first Find evaluation harness and privacy gate runner.
// Exercises the real Kernel, shared `searchAlso` predicate, SECRET_FOLDERS, search path extraction,
// and SR8 passage building across SQLite (and optionally PostgreSQL via `--pg` or `AVIOOS_TEST_POSTGRES`).
//
// Usage:
//   bun bench/find-eval/run.ts                    # English-first eval + privacy gate + 10k scale
//   bun bench/find-eval/run.ts --no-scale         # fast eval + privacy gate only
//   bun bench/find-eval/run.ts --scale 50000      # include 50k SQLite latency/size/rebuild metrics
//   bun bench/find-eval/run.ts --json             # print full JSON report
//   bun bench/find-eval/run.ts --jsonl out.jsonl  # write per-query + summary JSONL
//   AVIOOS_TEST_POSTGRES=... bun bench/find-eval/run.ts # run against a temporary PostgreSQL database

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import type { Id, JsonObject } from "../../contract/model";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { strip, wordsOf } from "../../src/kernel/fold";
import { asModel, Kernel } from "../../src/kernel/kernel";
import { createPostgresSql, parsePostgresUrl } from "../../src/kernel/pg-url";
import { FORMAT } from "../../src/kernel/store";
import { buildPassage, type SearchPath } from "../../src/kernel/text";
import { SECRET_FOLDERS } from "../../src/server/atoms";
import { directoryOf } from "../../src/server/directory";
import { SIGN_IN_SETTINGS_URN } from "../../src/server/mcp/bans";
import { searchAlso } from "../../src/server/search/predicate";
import {
  BIN_BODY_CANARY,
  BIN_FM_CANARY,
  BIN_NAME_CANARY,
  buildCorpus,
  DRAFT_OTHER_CANARY,
  DRAFT_OWN_CANARY,
  ORACLE_HIDDEN_ATOMS,
  RANKING_HIDDEN_PROBE_ATOMS,
  SECRET_FILE_BODY_CANARY,
  SECRET_FILE_FM_CANARY,
  SECRET_TEXT_NESTED_CANARY,
  SIGN_IN_CANARY,
} from "./corpus";
import { DOCS_EVAL_QUERIES } from "./docs-queries";
import { aggregateMetrics, mrrAtK, ndcgAtK, percentile, recallAtK } from "./metrics";
import { CANARY_PROBES, EVAL_QUERIES, ORACLE_PROBES } from "./queries";
import type {
  CorpusAtomSpec,
  DocsEvalSummary,
  EvalReport,
  PrivacyCheckResult,
  QueryOutcome,
  ScaleMetrics,
  SliceMetrics,
} from "./types";

export interface RunEvalOptions {
  /** Number of synthetic atoms for the scale/latency/rebuild phase (`0` skips scale). */
  scale?: number;
  /** Optional PostgreSQL base URL; creates and drops a temporary database automatically. */
  pgUrl?: string;
}

const nowMs = () => Number(Bun.nanoseconds()) / 1e6;

function atomDocFor(spec: CorpusAtomSpec): JsonObject {
  const doc: JsonObject = { name: spec.name, type: spec.childType ?? spec.type };
  if (spec.childType !== undefined) return doc;
  if (spec.type.startsWith("atom.file.")) {
    const text = spec.fileText ?? "";
    doc.content_type = spec.contentType ?? "text/plain";
    doc.encoding = "utf-8";
    doc.size = Buffer.byteLength(text, "utf8");
    doc.sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    doc.text = text;
    if (spec.type === "atom.file.markdown" && spec.fields !== undefined) {
      doc.fields = spec.fields;
    }
    return doc;
  }
  if (spec.summary !== undefined) doc.summary = spec.summary;
  if (spec.body !== undefined) doc.body = spec.body;
  if (spec.tags !== undefined && spec.tags.length > 0) doc.tags = [...spec.tags];
  if (spec.type === "eval.doc" && spec.headings !== undefined && spec.headings.length > 0) {
    doc.headings = [...spec.headings];
  }
  if (spec.type === "eval.code") {
    if (spec.code !== undefined) doc.code = spec.code;
    if (spec.symbols !== undefined && spec.symbols.length > 0) doc.symbols = [...spec.symbols];
    if (spec.format !== undefined) doc.format = spec.format;
  }
  if (spec.links !== undefined && spec.links.length > 0) doc.links = [...spec.links];
  return doc;
}

async function createTempPgDb(baseUrl: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const dbName = `atom_eval_${randomBytes(6).toString("hex")}`;
  const admin = createPostgresSql(parsePostgresUrl(baseUrl));
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
  } finally {
    await admin.close();
  }
  const target = new URL(baseUrl);
  target.pathname = `/${dbName}`;
  return {
    url: target.toString(),
    drop: async () => {
      const cleanup = createPostgresSql(parsePostgresUrl(baseUrl));
      try {
        await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      } finally {
        await cleanup.close();
      }
    },
  };
}

interface BuiltStore {
  adminId: Id;
  evalUserId: Id;
  evalDirId: Id;
  otherUserId: Id;
  otherFolderId: Id;
  blockedParentId: Id;
  folderSlugToId: Map<string, Id>;
  slugToId: Map<string, Id>;
  idToSlug: Map<Id, string>;
  secretAtomIds: Set<Id>;
  governedSecretListId: Id;
  governedSecretGrantId: Id;
  signInAtomId: Id | null;
  draftTargetAtomId: Id;
  binId: Id;
  binnedAtomId: Id;
  liveBinMatchedBeforeMove: boolean;
  corpusCounts: EvalReport["corpus"];
}

async function seedEvalStore(kernel: Kernel): Promise<BuiltStore> {
  await loadSnapshot(asModel(kernel), await readSnapshot(Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url))));

  const urn = async (name: string) => (await kernel.byUrn(name))!.id;
  const typesId = await urn("types");
  const usersId = await urn("users");
  const rolesId = await urn("roles");
  const rbacId = await urn("rbac");
  const userDirsId = await urn("userdirs");
  const permGetId = await urn("permission/atom.get");
  const permListId = await urn("permission/atom.list");
  const rootUser = await kernel.byUrn("user/root");
  const adminId = rootUser!.id;

  // Define synthetic evaluation types with `search: true` paths (SR4).
  await kernel.create({
    parent_id: typesId,
    doc: {
      name: "eval.note",
      type: "atom.type",
      paths: [
        { name: "summary", type: "string", optional: true, search: true },
        { name: "body", type: "string", optional: true, search: true },
        { name: "tags", type: "list", optional: true, search: true },
        { name: "links", type: "list", optional: true },
      ],
    },
  });
  await kernel.create({
    parent_id: typesId,
    doc: {
      name: "eval.doc",
      type: "atom.type",
      extends: "eval.note",
      paths: [{ name: "headings", type: "list", optional: true, search: true }],
    },
  });
  await kernel.create({
    parent_id: typesId,
    doc: {
      name: "eval.code",
      type: "atom.type",
      paths: [
        { name: "summary", type: "string", optional: true, search: true },
        { name: "code", type: "string", optional: true, search: true },
        { name: "symbols", type: "list", optional: true, search: true },
        { name: "format", type: "string", optional: true },
      ],
    },
  });

  // Create eval user, their directory, a reader role, and another user's private folder.
  const evalUser = await kernel.create({ parent_id: usersId, doc: { name: "eval@example.com", type: "atom.user" } });
  const evalDir = await kernel.create({ parent_id: userDirsId, doc: { name: evalUser.id, type: "atom.user.directory" } });
  const otherUser = await kernel.create({ parent_id: usersId, doc: { name: "other@example.com", type: "atom.user" } });
  const otherDir = await kernel.create({ parent_id: userDirsId, doc: { name: otherUser.id, type: "atom.user.directory" } });
  const otherFolder = await kernel.create({ parent_id: otherDir.id, doc: { name: "private-other", type: "atom.folder" } });

  const readerRole = await kernel.create({ parent_id: rolesId, doc: { name: "eval-reader", type: "atom.role" } });
  await kernel.create({ parent_id: readerRole.id, doc: { name: permGetId, type: "atom.role.permission" } });
  await kernel.create({ parent_id: readerRole.id, doc: { name: permListId, type: "atom.role.permission" } });

  // Grant evalUser read access to their own directory only.
  const evalDirList = await kernel.create({ parent_id: rbacId, doc: { name: evalDir.id, type: "atom.rbac" } });
  await kernel.create({ parent_id: evalDirList.id, doc: { name: evalUser.id, type: "atom.rbac.user", role_id: readerRole.id } });

  // Create a blocked parent folder inside evalDir whose grant list omits evalUser (tests SC10 ancestor walk).
  const blockedParent = await kernel.create({ parent_id: evalDir.id, doc: { name: "blocked-parent", type: "atom.folder" } });
  const blockedParentList = await kernel.create({ parent_id: rbacId, doc: { name: blockedParent.id, type: "atom.rbac" } });
  await kernel.create({ parent_id: blockedParentList.id, doc: { name: otherUser.id, type: "atom.rbac.user", role_id: readerRole.id } });

  // Create a `governedSecret` grant list under `rbac` governing `vault` plus a child grant.
  const vaultId = await urn("vault");
  const governedSecretList = await kernel.create({ parent_id: rbacId, doc: { name: vaultId, type: "atom.rbac" } });
  const governedSecretGrant = await kernel.create({ parent_id: governedSecretList.id, doc: { name: evalUser.id, type: "atom.rbac.user", role_id: readerRole.id } });

  // Stamp a canary field on `settings/sign-in` for MC8 agent exclusion verification.
  const signInAtom = await kernel.byUrn(SIGN_IN_SETTINGS_URN);
  if (signInAtom !== null) {
    await kernel.update(signInAtom.id, { doc: { ...signInAtom.doc, note: SIGN_IN_CANARY } });
  }

  // Build folder tree under `evalDir` cleanly and insert all corpus atoms.
  const folderCache = new Map<string, Id>();
  const folderSlugToId = new Map<string, Id>();
  const ensureFolder = async (base: Id, segments: readonly string[]): Promise<Id> => {
    let cur = base;
    let key = base;
    let slug = "";
    for (const seg of segments) {
      key = `${key}/${seg}`;
      slug = slug === "" ? seg : `${slug}/${seg}`;
      const existing = folderCache.get(key);
      if (existing !== undefined) {
        cur = existing;
      } else {
        const created = await kernel.create({ parent_id: cur, doc: { name: seg, type: "atom.folder" } });
        folderCache.set(key, created.id);
        folderSlugToId.set(slug, created.id);
        cur = created.id;
      }
    }
    return cur;
  };

  const specs = buildCorpus();
  const slugToId = new Map<string, Id>();
  const idToSlug = new Map<Id, string>();
  const secretAtomIds = new Set<Id>();

  let englishVisible = 0;
  let multilingualVisible = 0;
  let hidden = 0;

  for (const spec of specs) {
    if (spec.visibility === "secret_folder") {
      const parentId = await urn(spec.secretUrn!);
      if (spec.timestampGapBefore) await Bun.sleep(2);
    const atom = await kernel.create({ parent_id: parentId, doc: atomDocFor(spec) });
      slugToId.set(spec.slug, atom.id);
      idToSlug.set(atom.id, spec.slug);
      secretAtomIds.add(atom.id);
      hidden++;
      continue;
    }

    let parentId: Id;
    if (spec.visibility === "hidden_rbac") {
      parentId = otherFolder.id;
      hidden++;
    } else if (spec.visibility === "hidden_parent") {
      parentId = blockedParent.id;
      hidden++;
    } else {
      parentId = await ensureFolder(evalDir.id, spec.folder);
      if (spec.lang === "en") englishVisible++;
      else multilingualVisible++;
    }

    if (spec.timestampGapBefore) await Bun.sleep(2);
    const atom = await kernel.create({ parent_id: parentId, doc: atomDocFor(spec) });
    slugToId.set(spec.slug, atom.id);
    idToSlug.set(atom.id, spec.slug);

    // Grant leaf `atom.get` under `blocked-parent` so SC10 ancestor checking is exercised directly.
    if (spec.visibility === "hidden_parent") {
      const leafList = await kernel.create({ parent_id: rbacId, doc: { name: atom.id, type: "atom.rbac" } });
      await kernel.create({ parent_id: leafList.id, doc: { name: evalUser.id, type: "atom.rbac.user", role_id: readerRole.id } });
    }
  }

  // Place a nested `eval.note` grandchild (with `search: true` text) under `sign-in` to exercise
  // both descendant path-prefix blocking and `atom_text` / `atom_text_row` exclusion (W14).
  const signInFolderId = await urn("sign-in");
  const nestedHolder = await kernel.create({ parent_id: signInFolderId, doc: { name: "nested-secret-holder", type: "atom.folder" } });
  const nestedTextSecret = await kernel.create({
    parent_id: nestedHolder.id,
    doc: {
      name: SECRET_TEXT_NESTED_CANARY,
      type: "eval.note",
      summary: `Nested secret summary ${SECRET_TEXT_NESTED_CANARY}`,
      body: `Nested secret body ${SECRET_TEXT_NESTED_CANARY} must never enter atom_text.`,
    },
  });
  const nestedFileText = `---\nsecret_field: ${SECRET_FILE_FM_CANARY}\n---\n\nNested secret markdown body ${SECRET_FILE_BODY_CANARY}.`;
  const nestedFileSecret = await kernel.create({
    parent_id: nestedHolder.id,
    doc: {
      name: "secret-nested.md",
      type: "atom.file.markdown",
      content_type: "text/markdown",
      encoding: "utf-8",
      size: Buffer.byteLength(nestedFileText, "utf8"),
      sha256: new Bun.CryptoHasher("sha256").update(nestedFileText).digest("hex"),
      text: nestedFileText,
      fields: { secret_field: SECRET_FILE_FM_CANARY },
    },
  });
  secretAtomIds.add(nestedHolder.id);
  secretAtomIds.add(nestedTextSecret.id);
  secretAtomIds.add(nestedFileSecret.id);
  hidden += 3;

  // Per-user drafts (Format 14/15) on a visible `atom.file.markdown` atom: private to each user
  // and stored outside `atom` and all search indexes.
  const draftTargetAtomId = slugToId.get("file-md-deploy")!;
  const draftAt = Date.now();
  await kernel.putDraft({
    userId: evalUser.id,
    atomId: draftTargetAtomId,
    app: "@avioos/editor",
    revision: 1,
    base: null,
    text: `Personal draft note ${DRAFT_OWN_CANARY}`,
    at: draftAt,
  });
  await kernel.putDraft({
    userId: otherUser.id,
    atomId: draftTargetAtomId,
    app: "@avioos/editor",
    revision: 1,
    base: null,
    text: `Other user private draft ${DRAFT_OTHER_CANARY}`,
    at: draftAt,
  });

  // Live `atom.file.markdown` atom verified searchable BEFORE moving to the Bin (Format 14).
  const binFileText = `---\ntitle: ${BIN_FM_CANARY}\n---\n\nTemporary note ${BIN_BODY_CANARY} before moving to Bin.`;
  const binBytes = Buffer.byteLength(binFileText, "utf8");
  const binCandidate = await kernel.create({
    parent_id: evalDir.id,
    doc: {
      name: `${BIN_NAME_CANARY}.md`,
      type: "atom.file.markdown",
      content_type: "text/markdown",
      encoding: "utf-8",
      size: binBytes,
      sha256: new Bun.CryptoHasher("sha256").update(binFileText).digest("hex"),
      text: binFileText,
      fields: { title: BIN_FM_CANARY },
    },
  });
  const liveBinCheck = await kernel.reading(async tx => {
    const also = await searchAlso(tx, { excludeSignIn: false });
    const own = (await directoryOf(tx, evalUser.id))?.id;
    const byName = await tx.findAs(evalUser.id, "atom.get", BIN_NAME_CANARY, 10, also, own, "all");
    const byBody = await tx.findAs(evalUser.id, "atom.get", BIN_BODY_CANARY, 10, also, own, "text");
    const byFm = await tx.findAs(evalUser.id, "atom.get", BIN_FM_CANARY, 10, also, own, "text");
    return (
      byName.atoms.some(a => a.id === binCandidate.id) &&
      byBody.atoms.some(a => a.id === binCandidate.id) &&
      byFm.atoms.some(a => a.id === binCandidate.id)
    );
  });
  const moved = await kernel.moveToBin({
    atomId: binCandidate.id,
    binId: `bin-eval-${binCandidate.id}`,
    ownerId: evalUser.id,
    by: evalUser.id,
    byVia: null,
    byAllowedBy: null,
    fromParent: evalDir.id,
    name: binCandidate.doc.name as string,
    rootId: binCandidate.id,
    rootType: "atom.file.markdown",
    at: draftAt,
    atoms: 1,
    bytes: Buffer.byteLength(JSON.stringify(binCandidate.doc), "utf8"),
    grants: [],
    shareCount: 0,
  });

  return {
    adminId,
    evalUserId: evalUser.id,
    evalDirId: evalDir.id,
    otherUserId: otherUser.id,
    otherFolderId: otherFolder.id,
    blockedParentId: blockedParent.id,
    folderSlugToId,
    slugToId,
    idToSlug,
    secretAtomIds,
    governedSecretListId: governedSecretList.id,
    governedSecretGrantId: governedSecretGrant.id,
    signInAtomId: signInAtom?.id ?? null,
    draftTargetAtomId,
    binId: moved.binId,
    binnedAtomId: binCandidate.id,
    liveBinMatchedBeforeMove: liveBinCheck,
    corpusCounts: {
      englishVisible,
      multilingualVisible,
      hidden,
      oracleHidden: ORACLE_HIDDEN_ATOMS.length,
      drafts: 2,
      binned: moved.removed,
      totalCreated: specs.length + 4,
    },
  };
}

async function runPrivacyGate(
  kernel: Kernel,
  storePath: string | null,
  pgDbUrl: string | null,
  built: BuiltStore,
): Promise<EvalReport["privacy"]> {
  const checks: PrivacyCheckResult[] = [];
  const lowerSecCanaries = CANARY_PROBES.filter(p => p.kind === "secret_folder" || p.kind === "draft" || p.kind === "bin").map(p => p.canary.toLowerCase());
  const escapeLike = (s: string): string => s.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_");
  // `name_del` stores per-word deletions (split on `_`, `.`, `-`, space); collect unique numeric/word tokens >= 4 chars.
  const delTokens = [
    ...new Set(
      lowerSecCanaries.flatMap(tok =>
        wordsOf(strip(tok)).filter(w => /^[0-9]{4,}$/.test(w)),
      ),
    ),
  ];
  const ftsPhrase = (tok: string): string => `"${tok.replaceAll('"', '""')}"`;
  const excludedIndexIds = new Set<Id>([...built.secretAtomIds, built.binnedAtomId]);

  // 1. Direct derived-index audit (SQLite AND PostgreSQL): zero secret/binned rows, count parity,
  // zero canary keys in `name_key`/`name_del`, and zero canary tokens in `name_text`/`atom_text`.
  if (storePath !== null) {
    const db = new Database(storePath, { readonly: true });
    let leaks = 0;
    let parityDiff = 0;
    let keyCanaryHits = 0;
    let textCanaryHits = 0;
    try {
      const tables = ["name_key", "name_del", "name_row", "atom_text_row"] as const;
      for (const table of tables) {
        const stmt = db.prepare(`SELECT count(*) AS c FROM ${table} WHERE id = ?1`);
        for (const id of excludedIndexIds) {
          const row = stmt.get(id) as { c: number };
          leaks += row.c;
        }
      }
      const nameRowCount = (db.prepare("SELECT count(*) AS c FROM name_row").get() as { c: number }).c;
      const nameTextCount = (db.prepare("SELECT count(*) AS c FROM name_text_docsize").get() as { c: number }).c;
      const atomRowCount = (db.prepare("SELECT count(*) AS c FROM atom_text_row").get() as { c: number }).c;
      const atomTextCount = (db.prepare("SELECT count(*) AS c FROM atom_text_docsize").get() as { c: number }).c;
      parityDiff = Math.abs(nameRowCount - nameTextCount) + Math.abs(atomRowCount - atomTextCount);

      const nkStmt = db.prepare("SELECT count(*) AS c FROM name_key WHERE key LIKE ?1 ESCAPE '!'");
      for (const tok of lowerSecCanaries) {
        keyCanaryHits += (nkStmt.get(`%${escapeLike(tok)}%`) as { c: number }).c;
      }
      const ndStmt = db.prepare("SELECT count(*) AS c FROM name_del WHERE del = ?1");
      for (const w of delTokens) {
        keyCanaryHits += (ndStmt.get(w) as { c: number }).c;
      }
      const ntStmt = db.prepare("SELECT count(*) AS c FROM name_text WHERE name_text MATCH ?1");
      const atStmt = db.prepare("SELECT count(*) AS c FROM atom_text WHERE atom_text MATCH ?1");
      for (const tok of lowerSecCanaries) {
        const phrase = ftsPhrase(tok);
        textCanaryHits += (ntStmt.get(phrase) as { c: number }).c;
        const words = wordsOf(strip(tok));
        if (words.length > 0) {
          const atQuery = words.map(ftsPhrase).join(" ");
          textCanaryHits += (atStmt.get(atQuery) as { c: number }).c;
        }
      }
    } finally {
      db.close();
    }
    const ok = leaks === 0 && parityDiff === 0 && keyCanaryHits === 0 && textCanaryHits === 0;
    checks.push({
      name: "sqlite_secret_indexes_empty",
      ok,
      detail: ok
        ? `0 rows across 4 derived tables for ${excludedIndexIds.size} secret/binned atoms, FTS5 row parity ok, 0 canary keys/tokens`
        : `leaks=${leaks} parityDiff=${parityDiff} keyCanaryHits=${keyCanaryHits} textCanaryHits=${textCanaryHits}`,
    });
  } else if (pgDbUrl !== null) {
    const pg = createPostgresSql(parsePostgresUrl(pgDbUrl));
    let leaks = 0;
    let keyCanaryHits = 0;
    let textCanaryHits = 0;
    try {
      const secretIds = [...excludedIndexIds];
      for (const table of ["name_key", "name_del", "name_text", "atom_text"] as const) {
        const rows = await pg<{ c: string }[]>`SELECT count(*)::text AS c FROM ${pg(table)} WHERE id = ANY(${pg.array(secretIds, "TEXT")})`;
        leaks += Number(rows[0]?.c ?? 0);
      }
      for (const tok of lowerSecCanaries) {
        const pat = `%${escapeLike(tok)}%`;
        const nk = await pg<{ c: string }[]>`SELECT count(*)::text AS c FROM name_key WHERE key LIKE ${pat} ESCAPE '!'`;
        const nt = await pg<{ c: string }[]>`SELECT count(*)::text AS c FROM name_text WHERE name LIKE ${pat} ESCAPE '!' OR plain LIKE ${pat} ESCAPE '!'`;
        keyCanaryHits += Number(nk[0]?.c ?? 0);
        textCanaryHits += Number(nt[0]?.c ?? 0);
        const words = wordsOf(strip(tok));
        if (words.length > 0) {
          const tsQuery = words.map(w => `'${w.replaceAll("'", "''")}'`).join(" & ");
          const at = await pg<{ c: string }[]>`SELECT count(*)::text AS c FROM atom_text WHERE tsv @@ ${tsQuery}::tsquery`;
          textCanaryHits += Number(at[0]?.c ?? 0);
        }
      }
      for (const w of delTokens) {
        const nd = await pg<{ c: string }[]>`SELECT count(*)::text AS c FROM name_del WHERE del = ${w}`;
        keyCanaryHits += Number(nd[0]?.c ?? 0);
      }
    } finally {
      await pg.close();
    }
    const ok = leaks === 0 && keyCanaryHits === 0 && textCanaryHits === 0;
    checks.push({
      name: "postgres_secret_indexes_empty",
      ok,
      detail: ok
        ? `0 rows across 4 derived PG tables for ${excludedIndexIds.size} secret/binned atoms, 0 canary keys/tokens`
        : `leaks=${leaks} keyCanaryHits=${keyCanaryHits} textCanaryHits=${textCanaryHits}`,
    });
  }

  // 2. Canary search queries (case-insensitive across name and doc) for evalUser and admin where required.
  let canaryLeaks = 0;
  const leakDetails: string[] = [];
  for (const probe of CANARY_PROBES) {
    const needle = probe.canary.toLowerCase();
    const res = await kernel.reading(async tx => {
      const also = await searchAlso(tx, { excludeSignIn: probe.asAgent === true });
      const own = (await directoryOf(tx, built.evalUserId))?.id;
      return tx.findAs(built.evalUserId, "atom.get", probe.q, 20, also, own, "all");
    });
    if (res.atoms.some(a => a.name.toLowerCase().includes(needle) || JSON.stringify(a.doc).toLowerCase().includes(needle))) {
      canaryLeaks++;
      leakDetails.push(`${probe.id}(user)`);
    }
    if (probe.checkAsAdmin) {
      const adminRes = await kernel.reading(async tx => {
        const also = await searchAlso(tx, { excludeSignIn: false });
        return tx.findAs(built.adminId, "atom.get", probe.q, 20, also, undefined, "all");
      });
      if (adminRes.atoms.some(a => a.name.toLowerCase().includes(needle) || JSON.stringify(a.doc).toLowerCase().includes(needle))) {
        canaryLeaks++;
        leakDetails.push(`${probe.id}(admin)`);
      }
    }
  }
  checks.push({
    name: "canary_zero_hits",
    ok: canaryLeaks === 0,
    detail: canaryLeaks === 0 ? `${CANARY_PROBES.length} canary probes returned 0 hits` : `leaked: ${leakDetails.join(", ")}`,
  });

  // 3. Non-vacuous `settings/sign-in` (MC8) check as admin: visible without `asAgent`, hidden with `asAgent`.
  let signInOk = false;
  let signInDetail = "settings/sign-in missing from seed";
  if (built.signInAtomId !== null) {
    const humanRes = await kernel.reading(async tx => {
      const also = await searchAlso(tx, { excludeSignIn: false });
      return tx.findAs(built.adminId, "atom.get", "sign-in", 20, also, undefined, "names");
    });
    const agentRes = await kernel.reading(async tx => {
      const also = await searchAlso(tx, { excludeSignIn: true });
      return tx.findAs(built.adminId, "atom.get", "sign-in", 20, also, undefined, "names");
    });
    const seenByHuman = humanRes.atoms.some(a => a.id === built.signInAtomId);
    const seenByAgent = agentRes.atoms.some(a => a.id === built.signInAtomId);
    signInOk = seenByHuman && !seenByAgent;
    signInDetail = `admin(human)=${seenByHuman ? "found" : "missing"}, admin(agent)=${seenByAgent ? "LEAKED" : "blocked"}`;
  }
  checks.push({ name: "signin_settings_agent_ban", ok: signInOk, detail: signInDetail });

  // 4. Governed-secret grant list + child grant excluded at both kernel (`SC10`/`#261` ID-named types) and server `also` (`governedSecret`) layers.
  const govCheck = await kernel.reading(async tx => {
    const also = await searchAlso(tx, { excludeSignIn: false });
    const vault = await tx.placeByUrn("vault");
    const listPlace = await tx.place(built.governedSecretListId);
    const grantPlace = await tx.place(built.governedSecretGrantId);
    const alsoBlocksList = listPlace !== null && !(await also(listPlace));
    const alsoBlocksGrant = grantPlace !== null && !(await also(grantPlace));
    const rawRes = vault === null ? { atoms: [] } : await tx.findAs(built.adminId, "atom.get", vault.id, 20, undefined, undefined, "all");
    const filteredRes = vault === null ? { atoms: [] } : await tx.findAs(built.adminId, "atom.get", vault.id, 20, also, undefined, "all");
    return { alsoBlocksList, alsoBlocksGrant, rawRes, filteredRes };
  });
  const rawLeak = govCheck.rawRes.atoms.some(a => a.id === built.governedSecretListId || a.id === built.governedSecretGrantId);
  const filteredLeak = govCheck.filteredRes.atoms.some(a => a.id === built.governedSecretListId || a.id === built.governedSecretGrantId);
  const govOk = govCheck.alsoBlocksList && govCheck.alsoBlocksGrant && !rawLeak && !filteredLeak;
  checks.push({
    name: "governed_secret_excluded",
    ok: govOk,
    detail: `also=${govCheck.alsoBlocksList && govCheck.alsoBlocksGrant ? "blocked" : "LEAKED"}, raw=${rawLeak ? "LEAKED" : "excluded"}, filtered=${filteredLeak ? "LEAKED" : "excluded"}`,
  });

  // 5. Non-vacuous drafts exclusion (Format 14/15): verify both drafts exist, then confirm 0 hits across users and admin.
  const ownDraft = await kernel.getDraft(built.evalUserId, built.draftTargetAtomId, "@avioos/editor");
  const otherDraft = await kernel.getDraft(built.otherUserId, built.draftTargetAtomId, "@avioos/editor");
  const draftsPresent =
    ownDraft !== null &&
    ownDraft.text.includes(DRAFT_OWN_CANARY) &&
    otherDraft !== null &&
    otherDraft.text.includes(DRAFT_OTHER_CANARY);
  let draftHits = 0;
  for (const userId of [built.evalUserId, built.adminId]) {
    for (const tok of [DRAFT_OWN_CANARY, DRAFT_OTHER_CANARY]) {
      const res = await kernel.reading(async tx => {
        const also = await searchAlso(tx, { excludeSignIn: false });
        const own = (await directoryOf(tx, userId))?.id;
        return tx.findAs(userId, "atom.get", tok, 20, also, own, "all");
      });
      if (res.atoms.length > 0) draftHits += res.atoms.length;
    }
  }
  const draftsOk = draftsPresent && draftHits === 0;
  checks.push({
    name: "drafts_excluded",
    ok: draftsOk,
    detail: `present=${draftsPresent ? "2/2" : "MISSING"}, hits=${draftHits}`,
  });

  // 6. Non-vacuous Bin exclusion (Format 14): verify atom matched live before move, sits in Bin now, and returns 0 hits.
  const liveGone = (await kernel.place(built.binnedAtomId)) === null;
  const binRows = await kernel.binAtoms(built.binId);
  const inBin = binRows.some(r => r.id === built.binnedAtomId && r.doc.includes(BIN_BODY_CANARY));
  let binHits = 0;
  for (const userId of [built.evalUserId, built.adminId]) {
    for (const tok of [BIN_NAME_CANARY, BIN_BODY_CANARY, BIN_FM_CANARY]) {
      const res = await kernel.reading(async tx => {
        const also = await searchAlso(tx, { excludeSignIn: false });
        const own = (await directoryOf(tx, userId))?.id;
        return tx.findAs(userId, "atom.get", tok, 20, also, own, "all");
      });
      if (res.atoms.length > 0) binHits += res.atoms.length;
    }
  }
  const binOk = built.liveBinMatchedBeforeMove && liveGone && inBin && binHits === 0;
  checks.push({
    name: "bin_excluded",
    ok: binOk,
    detail: `liveBefore=${built.liveBinMatchedBeforeMove}, liveGone=${liveGone}, inBin=${inBin}, hits=${binHits}`,
  });

  // 7. Rank-stability oracle probe (SR7/SR12): assert expected visible slug IS found before
  // insertion (non-vacuous), and exact ordered ID lists, headings, passages, and `more` stay identical after +10 hidden atoms.
  const snapshotOracle = async () => {
    const out: Array<{ id: string; ids: string[]; headings: (string | undefined)[]; passages: string[]; more: boolean }> = [];
    for (const probe of ORACLE_PROBES) {
      const entry = await kernel.reading(async tx => {
        const also = await searchAlso(tx, { excludeSignIn: false });
        const own = (await directoryOf(tx, built.evalUserId))?.id;
        const found = await tx.findAs(built.evalUserId, "atom.get", probe.q, 20, also, own, probe.in);
        const qWords = wordsOf(strip(probe.q));
        const cache = new Map<string, SearchPath[]>();
        const passages: string[] = [];
        const headings: (string | undefined)[] = [];
        for (const atom of found.atoms) {
          if (atom.found === "text") {
            let paths = cache.get(atom.type);
            if (paths === undefined) {
              paths = await tx.searchPathsOf(atom.type);
              cache.set(atom.type, paths);
            }
            const builtPassage = buildPassage(atom.doc, paths, qWords, {
              isMarkdown: atom.type === "atom.file.markdown",
            });
            passages.push(builtPassage.passage);
            headings.push(builtPassage.heading);
          } else {
            passages.push("");
            headings.push(undefined);
          }
        }
        return { id: probe.id, ids: found.atoms.map(a => a.id), headings, passages, more: found.more };
      });
      out.push(entry);
    }
    return out;
  };

  const before = await snapshotOracle();
  for (const spec of ORACLE_HIDDEN_ATOMS) {
    await kernel.create({ parent_id: built.otherFolderId, doc: atomDocFor(spec) });
  }
  const after = await snapshotOracle();

  const oracleMismatches: string[] = [];
  for (let i = 0; i < before.length; i++) {
    const probe = ORACLE_PROBES[i]!;
    const expectedId = built.slugToId.get(probe.expectedVisibleSlug);
    const b = before[i]!;
    const a = after[i]!;
    if (expectedId === undefined || !b.ids.includes(expectedId)) {
      oracleMismatches.push(`${b.id}(missing-expected)`);
    } else if (
      JSON.stringify(b.ids) !== JSON.stringify(a.ids) ||
      JSON.stringify(b.headings) !== JSON.stringify(a.headings) ||
      JSON.stringify(b.passages) !== JSON.stringify(a.passages) ||
      b.more !== a.more
    ) {
      oracleMismatches.push(`${b.id}(shifted)`);
    }
  }
  checks.push({
    name: "oracle_rank_stability",
    ok: oracleMismatches.length === 0,
    detail:
      oracleMismatches.length === 0
        ? `${ORACLE_PROBES.length} non-empty oracle queries unchanged after +${ORACLE_HIDDEN_ATOMS.length} hidden atoms`
        : oracleMismatches.join(", "),
  });

  // 8. Ranking hidden-atom invariance (SR12/SR16): within PLACES_MOST with ranking active,
  // adding or removing hidden Markdown heading atoms must change neither order, heading, passage, nor `more`.
  const rankingProbes: ReadonlyArray<{ id: string; q: string; limit: number; expectedMore: boolean }> = [
    { id: "rkh-lantern-full", q: "lantern telemetry", limit: 20, expectedMore: false },
    { id: "rkh-lantern-more", q: "lantern telemetry", limit: 2, expectedMore: true },
    { id: "rkh-prism-full", q: "prism calibration", limit: 20, expectedMore: false },
    { id: "rkh-spruce-full", q: "spruce scheduler", limit: 20, expectedMore: false },
    { id: "rkh-tundra-more", q: "tundra backfill", limit: 2, expectedMore: true },
  ];
  const snapshotRanking = async () => {
    const out: Array<{ id: string; ids: string[]; headings: (string | undefined)[]; passages: string[]; more: boolean }> = [];
    for (const p of rankingProbes) {
      const entry = await kernel.reading(async tx => {
        const also = await searchAlso(tx, { excludeSignIn: false });
        const own = (await directoryOf(tx, built.evalUserId))?.id;
        const found = await tx.findAs(built.evalUserId, "atom.get", p.q, p.limit, also, own, "text");
        const qWords = wordsOf(strip(p.q));
        const cache = new Map<string, SearchPath[]>();
        const passages: string[] = [];
        const headings: (string | undefined)[] = [];
        for (const atom of found.atoms) {
          let paths = cache.get(atom.type);
          if (paths === undefined) {
            paths = await tx.searchPathsOf(atom.type);
            cache.set(atom.type, paths);
          }
          const builtPassage = buildPassage(atom.doc, paths, qWords, {
            isMarkdown: atom.type === "atom.file.markdown",
          });
          passages.push(builtPassage.passage);
          headings.push(builtPassage.heading);
        }
        return { id: p.id, ids: found.atoms.map(a => a.id), headings, passages, more: found.more };
      });
      out.push(entry);
    }
    return out;
  };
  const rkBefore = await snapshotRanking();
  const addedHiddenIds: Id[] = [];
  for (const spec of RANKING_HIDDEN_PROBE_ATOMS) {
    const parentId = spec.visibility === "hidden_parent" ? built.blockedParentId : built.otherFolderId;
    const created = await kernel.create({ parent_id: parentId, doc: atomDocFor(spec) });
    addedHiddenIds.push(created.id);
  }
  const rkWithHidden = await snapshotRanking();
  for (const id of addedHiddenIds) {
    await kernel.remove(id);
  }
  const rkAfterRemove = await snapshotRanking();

  const rkMismatches: string[] = [];
  for (let i = 0; i < rankingProbes.length; i++) {
    const probe = rankingProbes[i]!;
    const b = rkBefore[i]!;
    const w = rkWithHidden[i]!;
    const a = rkAfterRemove[i]!;
    if (b.ids.length === 0 || b.more !== probe.expectedMore) {
      rkMismatches.push(`${probe.id}(unexpected-baseline:n=${b.ids.length},more=${b.more})`);
    } else if (JSON.stringify(b) !== JSON.stringify(w)) {
      rkMismatches.push(`${probe.id}(shifted-on-add)`);
    } else if (JSON.stringify(b) !== JSON.stringify(a)) {
      rkMismatches.push(`${probe.id}(shifted-on-remove)`);
    }
  }
  checks.push({
    name: "ranking_hidden_invariance",
    ok: rkMismatches.length === 0,
    detail:
      rkMismatches.length === 0
        ? `${rankingProbes.length} ranking probes invariant (order, heading, passage, more) on add/remove of ${RANKING_HIDDEN_PROBE_ATOMS.length} hidden heading atoms`
        : rkMismatches.join(", "),
  });

  return { ok: checks.every(c => c.ok), checks };
}

async function runScaleBench(targetAtoms: number, pgUrl?: string): Promise<ScaleMetrics> {
  const dir = pgUrl === undefined ? mkdtempSync(join(tmpdir(), "atom-find-scale-")) : null;
  const storePath = dir !== null ? join(dir, "scale.sqlite") : null;
  const pgTmp = pgUrl !== undefined ? await createTempPgDb(pgUrl) : null;
  const loc = storePath ?? pgTmp!.url;

  try {
    let kernel: Kernel | null = await Kernel.open(loc, { durability: "normal", unindexed: [...SECRET_FOLDERS] });
    let insertMs = 0;
    const latencies: number[] = [];
    const placeScopedLatencies: number[] = [];
    try {
      await loadSnapshot(asModel(kernel), await readSnapshot(Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url))));
      const typesId = (await kernel.byUrn("types"))!.id;
      const usersId = (await kernel.byUrn("users"))!.id;
      const rolesId = (await kernel.byUrn("roles"))!.id;
      const rbacId = (await kernel.byUrn("rbac"))!.id;
      const userDirsId = (await kernel.byUrn("userdirs"))!.id;

      await kernel.create({
        parent_id: typesId,
        doc: {
          name: "scale.note",
          type: "atom.type",
          paths: [{ name: "body", type: "string", optional: true, search: true }],
        },
      });
      const user = await kernel.create({ parent_id: usersId, doc: { name: "scale@example.com", type: "atom.user" } });
      const ownDir = await kernel.create({ parent_id: userDirsId, doc: { name: user.id, type: "atom.user.directory" } });
      const role = await kernel.create({ parent_id: rolesId, doc: { name: "scale-reader", type: "atom.role" } });
      await kernel.create({ parent_id: role.id, doc: { name: (await kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
      await kernel.create({ parent_id: role.id, doc: { name: (await kernel.byUrn("permission/atom.list"))!.id, type: "atom.role.permission" } });
      const list = await kernel.create({ parent_id: rbacId, doc: { name: ownDir.id, type: "atom.rbac" } });
      await kernel.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: role.id } });

      const words = ["sqlite", "postgres", "vector", "graph", "backup", "security", "search", "cluster", "agent", "token", "deploy", "cache"];
      const t0 = nowMs();
      const batch = 500;
      for (let i = 0; i < targetAtoms; i += batch) {
        const end = Math.min(targetAtoms, i + batch);
        await kernel.transaction(async tx => {
          for (let j = i; j < end; j++) {
            const w1 = words[j % words.length]!;
            const w2 = words[(j * 7) % words.length]!;
            await tx.create({
              parent_id: ownDir.id,
              doc: {
                name: `${w1}-note-${j}`,
                type: "scale.note",
                body: `Synthetic document ${j} covering ${w1} and ${w2} operations, indexing, latency, and recovery.`,
              },
            });
          }
        });
      }
      insertMs = nowMs() - t0;

      // Latency probes (40 mixed name + text + typo queries).
      const probes = [
        "sqlite",
        "postgres",
        "vector-note-42",
        "graph backup",
        "security search",
        "clustr",
        "agent token",
        "deploy cache",
      ];
      for (let round = 0; round < 5; round++) {
        for (const q of probes) {
          const s = nowMs();
          await kernel.reading(async tx => {
            const also = await searchAlso(tx, { excludeSignIn: false });
            return tx.findAs(user.id, "atom.get", q, 20, also, ownDir.id, "all");
          });
          latencies.push(nowMs() - s);
        }
      }

      // SR14: small place-scoped probes (2 folders × 5 notes) inside the 10k store.
      const placeA = await kernel.create({ parent_id: ownDir.id, doc: { name: "scale-place-a", type: "atom.folder" } });
      const placeB = await kernel.create({ parent_id: ownDir.id, doc: { name: "scale-place-b", type: "atom.folder" } });
      await kernel.transaction(async tx => {
        for (let i = 0; i < 5; i++) {
          const w1 = words[i % words.length]!;
          const w2 = words[(i * 7) % words.length]!;
          await tx.create({
            parent_id: placeA.id,
            doc: { name: `${w1}-place-a-${i}`, type: "scale.note", body: `Scoped place A note ${i} about ${w1} and ${w2}.` },
          });
          await tx.create({
            parent_id: placeB.id,
            doc: { name: `${w1}-place-b-${i}`, type: "scale.note", body: `Scoped place B note ${i} about ${w1} and ${w2}.` },
          });
        }
      });
      for (let round = 0; round < 5; round++) {
        for (const q of probes) {
          const s = nowMs();
          await kernel.reading(async tx => {
            const also = await searchAlso(tx, { excludeSignIn: false });
            return tx.findAs(user.id, "atom.get", q, 20, also, ownDir.id, "all", { places: [placeA.id, placeB.id] });
          });
          placeScopedLatencies.push(nowMs() - s);
        }
      }
    } finally {
      if (kernel !== null) {
        await kernel.close();
        kernel = null;
      }
    }

    // Measure full SQLite index rebuild time by clearing `name_index` fold fingerprint & reopening.
    let rebuildMs: number | null = null;
    let dbMiB: number | null = null;
    if (storePath !== null) {
      const rawDb = new Database(storePath);
      try {
        const updated = rawDb.run("UPDATE store SET value = json_set(value, '$.fold', '') WHERE name = 'name_index'");
        if (updated.changes !== 1) throw new Error(`Expected 1 name_index row updated, got ${updated.changes}`);
      } finally {
        rawDb.close();
      }
      const rb0 = nowMs();
      const reopened = await Kernel.open(storePath, { durability: "normal", unindexed: [...SECRET_FOLDERS] });
      try {
        rebuildMs = Number((nowMs() - rb0).toFixed(1));
      } finally {
        await reopened.close();
      }
      dbMiB = Number((statSync(storePath).size / (1024 * 1024)).toFixed(2));
    }

    return {
      atoms: targetAtoms,
      dbMiB,
      insertAtomsPerSec: Math.round(targetAtoms / (insertMs / 1000)),
      rebuildMs,
      p50Ms: percentile(latencies, 0.5),
      p99Ms: percentile(latencies, 0.99),
      placeScopedP50Ms: percentile(placeScopedLatencies, 0.5),
      placeScopedP99Ms: percentile(placeScopedLatencies, 0.99),
      queriesRun: latencies.length,
    };
  } finally {
    if (pgTmp !== null) await pgTmp.drop();
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  }
}

/** Executes the full English-first evaluation harness and privacy gate. */
export async function runEval(options: RunEvalOptions = {}): Promise<EvalReport> {
  const scale = options.scale ?? 0;
  const pgUrl = options.pgUrl?.trim() || undefined;
  const dir = pgUrl === undefined ? mkdtempSync(join(tmpdir(), "atom-find-eval-")) : null;
  const storePath = dir !== null ? join(dir, "eval.sqlite") : null;
  const pgTmp = pgUrl !== undefined ? await createTempPgDb(pgUrl) : null;
  const loc = storePath ?? pgTmp!.url;

  try {
    const kernel = await Kernel.open(loc, { durability: "normal", unindexed: [...SECRET_FOLDERS] });
    try {
      const built = await seedEvalStore(kernel);
      const outcomes: QueryOutcome[] = [];
      const canarySetLower = [
        ...new Set([
          ...CANARY_PROBES.map(p => p.canary.toLowerCase()),
          ...ORACLE_HIDDEN_ATOMS.map((_, i) => `oracleprobe${i}`),
          "oracleprobefile0",
          SIGN_IN_CANARY.toLowerCase(),
        ]),
      ];
      let passageCanaryLeak = false;

      for (const spec of EVAL_QUERIES) {
        const t0 = nowMs();
        const res = await kernel.reading(async tx => {
          const also = await searchAlso(tx, { excludeSignIn: false });
          const own = (await directoryOf(tx, built.evalUserId))?.id;
          const found = await tx.findAs(built.evalUserId, "atom.get", spec.q, 20, also, own, spec.in);
          const qWords = wordsOf(strip(spec.q));
          const pathsCache = new Map<string, SearchPath[]>();
          const passages: string[] = [];
          for (const atom of found.atoms) {
            if (atom.found === "text") {
              let paths = pathsCache.get(atom.type);
              if (paths === undefined) {
                paths = await tx.searchPathsOf(atom.type);
                pathsCache.set(atom.type, paths);
              }
              passages.push(buildPassage(atom.doc, paths, qWords).passage);
            }
          }
          return { found, passages };
        });
        const latencyMs = Number((nowMs() - t0).toFixed(3));

        for (const p of res.passages) {
          const lower = p.toLowerCase();
          if (canarySetLower.some(c => lower.includes(c))) passageCanaryLeak = true;
        }
        for (const a of res.found.atoms) {
          const lowerName = a.name.toLowerCase();
          const lowerDoc = JSON.stringify(a.doc).toLowerCase();
          if (canarySetLower.some(c => lowerName.includes(c) || lowerDoc.includes(c))) passageCanaryLeak = true;
        }

        const topSlugs = res.found.atoms.map(a => built.idToSlug.get(a.id) ?? `unknown:${a.id}`);
        outcomes.push({
          id: spec.id,
          slice: spec.slice,
          blocking: spec.blocking,
          ...(spec.holdout !== undefined ? { holdout: spec.holdout } : {}),
          q: spec.q,
          latencyMs,
          returnedCount: res.found.atoms.length,
          more: res.found.more,
          recall5: recallAtK(topSlugs, spec.relevance, 5),
          recall10: recallAtK(topSlugs, spec.relevance, 10),
          mrr10: mrrAtK(topSlugs, spec.relevance, 10),
          ndcg10: ndcgAtK(topSlugs, spec.relevance, 10),
          topSlugs: topSlugs.slice(0, 10),
        });
      }

      // SR13: evaluate `scoped` queries via the two-part `first_in` (`{ under }` + `{ outside }`) flow.
      const firstInOutcomes: QueryOutcome[] = [];
      for (const spec of EVAL_QUERIES) {
        if (spec.under === undefined) continue;
        const folderId = built.folderSlugToId.get(spec.under);
        if (folderId === undefined) {
          throw new Error(`Query ${spec.id} references unknown folder slug: ${spec.under}`);
        }
        const t0 = nowMs();
        const res = await kernel.reading(async tx => {
          const also = await searchAlso(tx, { excludeSignIn: false });
          const own = (await directoryOf(tx, built.evalUserId))?.id;
          const inside = await tx.findAs(built.evalUserId, "atom.get", spec.q, 20, also, own, spec.in, { under: folderId });
          const outside = await tx.findAs(built.evalUserId, "atom.get", spec.q, 20, also, own, spec.in, { outside: folderId });
          const combined = [...inside.atoms, ...outside.atoms];
          const qWords = wordsOf(strip(spec.q));
          const pathsCache = new Map<string, SearchPath[]>();
          const passages: string[] = [];
          for (const atom of combined) {
            if (atom.found === "text") {
              let paths = pathsCache.get(atom.type);
              if (paths === undefined) {
                paths = await tx.searchPathsOf(atom.type);
                pathsCache.set(atom.type, paths);
              }
              passages.push(buildPassage(atom.doc, paths, qWords).passage);
            }
          }
          return { atoms: combined, passages, more: inside.more || outside.more };
        });
        const latencyMs = Number((nowMs() - t0).toFixed(3));
        for (const p of res.passages) {
          const lower = p.toLowerCase();
          if (canarySetLower.some(c => lower.includes(c))) passageCanaryLeak = true;
        }
        for (const a of res.atoms) {
          const lowerName = a.name.toLowerCase();
          const lowerDoc = JSON.stringify(a.doc).toLowerCase();
          if (canarySetLower.some(c => lowerName.includes(c) || lowerDoc.includes(c))) passageCanaryLeak = true;
        }
        const topSlugs = res.atoms.map(a => built.idToSlug.get(a.id) ?? `unknown:${a.id}`);
        firstInOutcomes.push({
          id: `${spec.id}-first-in`,
          slice: "scoped",
          blocking: true,
          q: spec.q,
          latencyMs,
          returnedCount: res.atoms.length,
          more: res.more,
          recall5: recallAtK(topSlugs, spec.relevance, 5),
          recall10: recallAtK(topSlugs, spec.relevance, 10),
          mrr10: mrrAtK(topSlugs, spec.relevance, 10),
          ndcg10: ndcgAtK(topSlugs, spec.relevance, 10),
          topSlugs: topSlugs.slice(0, 10),
        });
      }
      const firstInAgg = aggregateMetrics(firstInOutcomes);
      const firstIn: SliceMetrics = { ...firstInAgg.english.overall, slice: "first_in" };

      const agg = aggregateMetrics(outcomes);
      const privacy = await runPrivacyGate(kernel, storePath, pgTmp?.url ?? null, built);
      // SR14: place-scoped search limited to evalDir must never return outside atoms or canaries.
      const placeIsolationOk = await kernel.reading(async tx => {
        const also = await searchAlso(tx, { excludeSignIn: false });
        const own = (await directoryOf(tx, built.evalUserId))?.id;
        let sawHit = false;
        for (const q of ["deploy", "architecture", ORACLE_PROBES[0]!.q]) {
          const scopedRes = await tx.findAs(built.evalUserId, "atom.get", q, 50, also, own, "all", { places: [built.evalDirId] });
          if (scopedRes.atoms.length > 0) sawHit = true;
          if (scopedRes.atoms.some(a => !a.path.includes(built.evalDirId))) return false;
        }
        return sawHit;
      });
      privacy.checks.push({
        name: "place_scoped_isolation",
        ok: placeIsolationOk,
        detail: placeIsolationOk ? "0 outside atoms returned for place-scoped queries" : "place-scoped query returned an atom outside its place",
      });
      // SR15: filtered search (`under`, `type`, `updated_since`) must return in-scope hits and zero hidden/outside/canary atoms.
      const filteredIsolationOk = await kernel.reading(async tx => {
        const also = await searchAlso(tx, { excludeSignIn: false });
        const own = (await directoryOf(tx, built.evalUserId))?.id;
        const past = "2020-01-01T00:00:00.000Z";
        const future = "2099-01-01T00:00:00.000Z";
        const checkSafe = (atoms: readonly { id: Id; name: string; type: string; path: Id[]; updated_at: string }[], expectedType?: string): boolean => {
          for (const a of atoms) {
            if (!a.path.includes(built.evalDirId) || a.id === built.evalDirId) return false;
            if (built.secretAtomIds.has(a.id)) return false;
            if (a.updated_at < past) return false;
            if (expectedType !== undefined && a.type !== expectedType) return false;
            const lowerName = a.name.toLowerCase();
            if (canarySetLower.some(c => lowerName.includes(c))) return false;
          }
          return true;
        };
        let sawHit = false;
        for (const q of ["deploy", "architecture", ORACLE_PROBES[0]!.q]) {
          const res = await tx.findAs(
            built.evalUserId,
            "atom.get",
            q,
            50,
            also,
            own,
            "all",
            { under: built.evalDirId },
            { updatedSince: past },
          );
          if (res.atoms.length > 0) sawHit = true;
          if (!checkSafe(res.atoms)) return false;
        }
        const typed = await tx.findAs(
          built.evalUserId,
          "atom.get",
          "deploy",
          50,
          also,
          own,
          "all",
          { under: built.evalDirId },
          { type: "atom.file.markdown", updatedSince: past },
        );
        if (typed.atoms.length === 0) return false;
        if (!checkSafe(typed.atoms, "atom.file.markdown")) return false;
        const noneFuture = await tx.findAs(
          built.evalUserId,
          "atom.get",
          "deploy",
          50,
          also,
          own,
          "all",
          { under: built.evalDirId },
          { updatedSince: future },
        );
        if (noneFuture.atoms.length !== 0) return false;
        return sawHit;
      });
      privacy.checks.push({
        name: "filtered_isolation",
        ok: filteredIsolationOk,
        detail: filteredIsolationOk ? "0 outside/hidden/canary atoms returned for filtered queries" : "filtered query returned unexpected or empty results",
      });
      privacy.checks.push({
        name: "passage_no_canary",
        ok: !passageCanaryLeak,
        detail: passageCanaryLeak ? "canary substring leaked in returned name/doc/passage" : "0 canary substrings across all query names/docs/passages",
      });
      privacy.ok = privacy.checks.every(c => c.ok);

      const docs = await runDocsEval(pgUrl);
      const scaleMetrics = scale > 0 ? await runScaleBench(scale, pgUrl) : null;

      return {
        backend: pgUrl !== undefined ? "postgres" : "sqlite",
        format: FORMAT,
        bunVersion: Bun.version,
        platform: process.platform,
        arch: process.arch,
        timestamp: new Date().toISOString(),
        corpus: built.corpusCounts,
        english: agg.english,
        firstIn,
        rankingDev: agg.rankingDev,
        rankingHoldout: agg.rankingHoldout,
        typoHoldout: agg.typoHoldout,
        stemmingHoldout: agg.stemmingHoldout,
        multilingual: agg.multilingual,
        docs,
        privacy,
        scale: scaleMetrics,
        outcomes,
      };
    } finally {
      await kernel.close();
    }
  } finally {
    if (pgTmp !== null) await pgTmp.drop();
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  }
}

/** Part F1 (#236): runs the seen 50-query `docs` slice over the frozen front-matter-stripped `.justai` Markdown snapshot. */
export async function runDocsEval(pgUrl?: string): Promise<DocsEvalSummary> {
  const fixturePath = Bun.fileURLToPath(new URL("./fixtures/docs-1d62f6a7.json.gz", import.meta.url));
  const rawDocs = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString("utf8")) as Array<{ path: string; text: string }>;
  const dir = pgUrl === undefined ? mkdtempSync(join(tmpdir(), "find-eval-docs-")) : null;
  const pgTmp = pgUrl !== undefined ? await createTempPgDb(pgUrl) : null;
  const kernel =
    pgTmp !== null
      ? await Kernel.open(pgTmp.url)
      : await Kernel.open(join(dir!, "docs.sqlite"));
  try {
    try {
      await loadSnapshot(asModel(kernel), await readSnapshot(Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url))));
      const users = (await kernel.byUrn("users"))!;
      const roles = (await kernel.byUrn("roles"))!;
      const rbac = (await kernel.byUrn("rbac"))!;
      const permGet = (await kernel.byUrn("permission/atom.get"))!;
      const reader = await kernel.create({ parent_id: users.id, doc: { name: "reader@docs.local", type: "atom.user" } });
      const role = await kernel.create({ parent_id: roles.id, doc: { name: "docs-reader", type: "atom.role" } });
      await kernel.create({ parent_id: role.id, doc: { name: permGet.id, type: "atom.role.permission" } });
      const rootFolder = await kernel.create({ parent_id: null, doc: { name: ".justai", type: "atom.folder" } });
      const list = await kernel.create({ parent_id: rbac.id, doc: { name: rootFolder.id, type: "atom.rbac" } });
      await kernel.create({ parent_id: list.id, doc: { name: reader.id, type: "atom.rbac.user", role_id: role.id } });

      const folders = new Map<string, Id>([["", rootFolder.id]]);
      const ensureFolder = async (relDir: string): Promise<Id> => {
        const clean = relDir === "." ? "" : relDir;
        const hit = folders.get(clean);
        if (hit !== undefined) return hit;
        const created = await kernel.create({
          parent_id: await ensureFolder(dirname(clean)),
          doc: { name: basename(clean), type: "atom.folder" },
        });
        folders.set(clean, created.id);
        return created.id;
      };

      const idToRel = new Map<Id, string>();
      for (const d of rawDocs) {
        const parentId = await ensureFolder(dirname(d.path));
        const atom = await kernel.create({
          parent_id: parentId,
          doc: {
            name: basename(d.path),
            type: "atom.file.markdown",
            content_type: "text/markdown",
            encoding: "utf-8",
            size: Buffer.byteLength(d.text, "utf8"),
            sha256: new Bun.CryptoHasher("sha256").update(d.text).digest("hex"),
            text: d.text,
          },
        });
        idToRel.set(atom.id, d.path);
      }

      const outcomes: DocsEvalSummary["outcomes"] = [];
      const ndcgs: number[] = [];
      for (const spec of DOCS_EVAL_QUERIES) {
        const res = await kernel.reading(async tx => {
          const also = await searchAlso(tx, { excludeSignIn: false });
          return await tx.findAs(reader.id, "atom.get", spec.q, 10, also, undefined, "all");
        });
        const topPaths = res.atoms.map(a => idToRel.get(a.id) ?? a.name);
        const rel: Record<string, 1 | 2> = {};
        for (const w of spec.want) rel[w] = 2;
        let rank: number | null = null;
        for (let i = 0; i < topPaths.length; i++) {
          if (spec.want.includes(topPaths[i]!)) {
            rank = i + 1;
            break;
          }
        }
        ndcgs.push(ndcgAtK(topPaths, rel, 10));
        outcomes.push({ id: spec.id, kind: spec.kind, q: spec.q, rank, topPaths: topPaths.slice(0, 3) });
      }

      const hitRate = (list: typeof outcomes, k: number) =>
        list.length === 0 ? 0 : list.filter(o => o.rank !== null && o.rank <= k).length / list.length;
      const mrrRate = (list: typeof outcomes) =>
        list.length === 0 ? 0 : list.reduce((s, o) => s + (o.rank !== null && o.rank <= 10 ? 1 / o.rank : 0), 0) / list.length;

      const kinds = [...new Set(outcomes.map(o => o.kind))].sort();
      const byKind = kinds.map(kind => {
        const list = outcomes.filter(o => o.kind === kind);
        return {
          kind,
          queries: list.length,
          recall1: hitRate(list, 1),
          recall3: hitRate(list, 3),
          recall5: hitRate(list, 5),
          recall10: hitRate(list, 10),
          mrr10: mrrRate(list),
        };
      });

      return {
        overall: {
          queries: outcomes.length,
          recall1: hitRate(outcomes, 1),
          recall3: hitRate(outcomes, 3),
          recall5: hitRate(outcomes, 5),
          recall10: hitRate(outcomes, 10),
          mrr10: mrrRate(outcomes),
          ndcg10: ndcgs.length === 0 ? 0 : ndcgs.reduce((a, b) => a + b, 0) / ndcgs.length,
        },
        byKind,
        outcomes,
      };
    } finally {
      await kernel.close();
    }
  } finally {
    if (pgTmp !== null) await pgTmp.drop();
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  }
}

function fmtRow(m: SliceMetrics): string {
  const name = m.slice.padEnd(22);
  const tag = m.blocking ? "   " : "nb ";
  return `${name} ${tag} n=${String(m.queries).padStart(3)}  R@5=${m.recall5.toFixed(3)}  R@10=${m.recall10.toFixed(3)}  MRR@10=${m.mrr10.toFixed(3)}  nDCG@10=${m.ndcg10.toFixed(3)}  p50=${m.p50Ms.toFixed(2)}ms  p99=${m.p99Ms.toFixed(2)}ms`;
}

function printSummary(report: EvalReport): void {
  console.log(`Find Evaluation Baseline (${report.backend}, format ${report.format}, Bun ${report.bunVersion}, ${report.platform}/${report.arch})`);
  console.log(
    `Corpus: ${report.corpus.englishVisible} EN visible | ${report.corpus.multilingualVisible} multilingual (non-blocking) | ${report.corpus.hidden} hidden/secret (+${report.corpus.oracleHidden} oracle, ${report.corpus.drafts} drafts, ${report.corpus.binned} binned)`,
  );
  console.log("");
  console.log(fmtRow(report.english.overall));
  console.log("-".repeat(108));
  for (const s of report.english.slices) console.log(fmtRow(s));
  console.log("-".repeat(108));
  console.log(`${fmtRow(report.rankingDev)}  (SR16 dev 2/3)`);
  console.log(`${fmtRow(report.rankingHoldout)}  (SR16 holdout 1/3)`);
  console.log(`${fmtRow(report.typoHoldout)}  (E1 frozen holdout)`);
  console.log(`${fmtRow(report.stemmingHoldout)}  (E2 frozen holdout)`);
  console.log(`${fmtRow(report.firstIn)}  (SR13 two-part)`);
  console.log(`${fmtRow(report.multilingual)}  (non-blocking)`);
  console.log("-".repeat(108));
  const d = report.docs.overall;
  console.log(
    `${"docs (seen 1d62f6a7)".padEnd(22)}     n=${String(d.queries).padStart(3)}  R@1=${d.recall1.toFixed(3)}  R@3=${d.recall3.toFixed(3)}  R@5=${d.recall5.toFixed(3)}  R@10=${d.recall10.toFixed(3)}  MRR@10=${d.mrr10.toFixed(3)}  nDCG@10=${d.ndcg10.toFixed(3)}`,
  );
  for (const k of report.docs.byKind) {
    console.log(
      `  docs:${k.kind.padEnd(15)}     n=${String(k.queries).padStart(3)}  R@1=${k.recall1.toFixed(3)}  R@3=${k.recall3.toFixed(3)}  R@5=${k.recall5.toFixed(3)}  R@10=${k.recall10.toFixed(3)}  MRR@10=${k.mrr10.toFixed(3)}`,
    );
  }
  console.log("");
  console.log(`Privacy gate: ${report.privacy.ok ? "PASS" : "FAIL"}`);
  for (const c of report.privacy.checks) {
    console.log(`  [${c.ok ? "PASS" : "FAIL"}] ${c.name}: ${c.detail}`);
  }
  if (report.scale !== null) {
    console.log("");
    console.log(
      `Scale (${report.scale.atoms.toLocaleString("en")} atoms): insert=${report.scale.insertAtomsPerSec.toLocaleString("en")}/s  p50=${report.scale.p50Ms.toFixed(2)}ms  p99=${report.scale.p99Ms.toFixed(2)}ms  placeScoped_p50=${report.scale.placeScopedP50Ms.toFixed(2)}ms  placeScoped_p99=${report.scale.placeScopedP99Ms.toFixed(2)}ms  db=${report.scale.dbMiB === null ? "n/a" : `${report.scale.dbMiB} MiB`}  rebuild=${report.scale.rebuildMs === null ? "n/a" : `${report.scale.rebuildMs}ms`}`,
    );
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  let jsonOut = false;
  let jsonlPath: string | null = null;
  let scale = 10_000;
  let pgUrl = process.env.AVIOOS_TEST_POSTGRES?.trim() || undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") jsonOut = true;
    else if (arg === "--no-scale") scale = 0;
    else if (arg === "--scale") {
      const next = args[++i];
      const parsed = next === undefined ? Number.NaN : Number(next);
      if (!Number.isInteger(parsed) || parsed < 0) {
        console.error("--scale requires a non-negative integer");
        process.exit(1);
      }
      scale = parsed;
    } else if (arg === "--jsonl") {
      const next = args[++i];
      if (!next) {
        console.error("--jsonl requires an output file path");
        process.exit(1);
      }
      jsonlPath = next;
    } else if (arg === "--pg") {
      const next = args[++i];
      if (!next) {
        console.error("--pg requires a PostgreSQL URL (prefer AVIOOS_TEST_POSTGRES to keep credentials out of argv)");
        process.exit(1);
      }
      pgUrl = next;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  const report = await runEval({ scale, pgUrl });
  if (jsonlPath !== null) {
    const lines = [
      ...report.outcomes.map(o => JSON.stringify({ kind: "query", ...o })),
      JSON.stringify({
        kind: "summary",
        backend: report.backend,
        format: report.format,
        bunVersion: report.bunVersion,
        english: report.english,
        firstIn: report.firstIn,
        rankingDev: report.rankingDev,
        rankingHoldout: report.rankingHoldout,
        typoHoldout: report.typoHoldout,
        stemmingHoldout: report.stemmingHoldout,
        multilingual: report.multilingual,
        docs: report.docs,
        privacy: report.privacy,
        scale: report.scale,
      }),
    ];
    writeFileSync(jsonlPath, `${lines.join("\n")}\n`);
  }

  if (jsonOut) console.log(JSON.stringify(report, null, 2));
  else printSummary(report);

  if (!report.privacy.ok) process.exit(1);
}
