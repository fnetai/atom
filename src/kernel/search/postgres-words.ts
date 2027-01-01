// SC12, SR1, SR2, SR4, SR5, SR7, SR10, CL4: PostgreSQL name, body-text, and type-search index upkeep.
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { SQL, TransactionSQL } from "bun";
import { AtomError, PAGE_LIMIT, type Id, type JsonObject } from "../../../contract/model";
import { nameOf } from "../failures";
import { delKeysOfName, fold, FOLDING, nameIndexText, strip } from "../fold";
import type { Place } from "../kernel";
import { isAtOrUnder } from "../rules";
import { nameIndexKeysOf } from "../search-rank";
import { extractFrontmatterTags, type ParsedTag } from "../tags";
import {
  extractText,
  fingerprintOfPaths,
  isNonSearchableBuiltinTypeUrn,
  pgTokensOf,
  searchPathsOfTypeAtom,
  SWEEP_ATOMS_LIMIT,
  SWEEP_DOC_BYTES,
  SWEEP_TEXT_BYTES,
  trigramsOf,
  TYPE_CHAIN_MAX,
  type SearchPath,
} from "../text";

const ATOM_TYPE = "atom.type";
const BASE_TYPE = "atom";

export interface PgNameIndex {
  folders: string[];
  fold: string;
}

export interface PgSweepCursor {
  type: string;
  fingerprint: string;
  updated_at: string;
  id: string;
}

export interface PgWordsWriteState {
  textOps: Id[];
  bodyOps: Id[];
  listedFolders: readonly string[] | null;
  freshCreated: Map<Id, { type: string; doc: string; indexed: boolean }>;
  textSeq: number | null;
  textSeqDirty: boolean;
}

export interface PgWordsHost {
  getUnindexed: () => readonly string[];
  setUnindexed: (folders: readonly string[]) => void;
  getListRead: () => { text: string | null; list: readonly string[] };
  setListRead: (next: { text: string | null; list: readonly string[] }) => void;
  placeByUrnRow: (pg: TransactionSQL, urn: string) => Promise<Place | null>;
  nextTextSeq: (pg: TransactionSQL, ws: PgWordsWriteState) => Promise<number>;
}

export async function listedPg(host: PgWordsHost, pg: TransactionSQL, ws?: PgWordsWriteState): Promise<readonly string[]> {
  if (ws !== undefined && ws.listedFolders !== null) return ws.listedFolders;
  const [row] = await pg<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
  const raw = row ? row.value : null;
  const cur = host.getListRead();
  let list = cur.list;
  if (raw !== cur.text) {
    const keptIdx = raw === null ? null : (JSON.parse(raw) as PgNameIndex | string[]);
    list = keptIdx === null ? host.getUnindexed() : Array.isArray(keptIdx) ? keptIdx : keptIdx.folders;
    host.setListRead({ text: raw, list });
  }
  if (ws !== undefined) ws.listedFolders = list;
  return list;
}

export async function indexedPg(host: PgWordsHost, pg: TransactionSQL, path: string, urn: string | null, ws?: PgWordsWriteState): Promise<boolean> {
  const listed = await listedPg(host, pg, ws);
  if (listed.length === 0) return true;
  if (urn !== null && listed.includes(urn)) return false;
  for (const folder of listed) {
    const place = await host.placeByUrnRow(pg, folder);
    if (place && isAtOrUnder(path, place.path)) return false;
  }
  return true;
}

export async function indexNamePg(pg: TransactionSQL, ws: PgWordsWriteState, id: Id, name: string): Promise<void> {
  const keys = nameIndexKeysOf(name);
  if (keys.length > 0) {
    await pg`
      INSERT INTO name_key (word, key, id)
      SELECT w, k, ${id}
      FROM UNNEST(${pg.array(keys.map(x => x[0]), "INT2")}::smallint[], ${pg.array(keys.map(x => x[1]), "TEXT")}::text[]) AS t(w, k)
      ON CONFLICT DO NOTHING
    `;
  }
  const dels = delKeysOfName(name);
  if (dels.length > 0) {
    await pg`
      INSERT INTO name_del (del, id)
      SELECT d, ${id}
      FROM UNNEST(${pg.array(dels, "TEXT")}::text[]) AS t(d)
      ON CONFLICT DO NOTHING
    `;
  }
  ws.textOps.push(id);
}

export async function indexPg(pg: TransactionSQL, ws: PgWordsWriteState, id: Id, name: string): Promise<void> {
  await indexNamePg(pg, ws, id, name);
  ws.bodyOps.push(id);
}

export async function unindexNamePg(pg: TransactionSQL, ws: PgWordsWriteState, id: Id, name: string): Promise<void> {
  const keys = nameIndexKeysOf(name);
  if (keys.length > 0) {
    await pg`
      DELETE FROM name_key
      WHERE id = ${id} AND (word, key) IN (
        SELECT w, k FROM UNNEST(${pg.array(keys.map(x => x[0]), "INT2")}::smallint[], ${pg.array(keys.map(x => x[1]), "TEXT")}::text[]) AS t(w, k)
      )
    `;
  }
  const dels = delKeysOfName(name);
  if (dels.length > 0) {
    await pg`DELETE FROM name_del WHERE id = ${id} AND del = ANY(${pg.array(dels, "TEXT")})`;
  }
  ws.textOps.push(id);
}

export async function unindexRowsPg(pg: TransactionSQL, ws: PgWordsWriteState, atoms: readonly { id: string; name: string }[]): Promise<void> {
  if (atoms.length === 0) return;
  const BATCH_IDS = 1000;
  const BATCH_TUPLES = 2500;

  // Delete `name_text` and `atom_text` directly in batched `ANY(...)` queries (rolled back automatically on savepoint).
  for (let i = 0; i < atoms.length; i += BATCH_IDS) {
    const slice = atoms.slice(i, i + BATCH_IDS);
    const ids = slice.map(a => a.id);
    for (const id of ids) ws.freshCreated.delete(id);
    const idArr = pg.array(ids, "TEXT");
    await pg`
      WITH del_nt AS (DELETE FROM name_text WHERE id = ANY(${idArr}))
      DELETE FROM atom_text WHERE id = ANY(${idArr})
    `;
  }

  // Batch-delete `name_key` and `name_del` via `USING UNNEST(...)` so removing large subtrees stays O(batches) RTTs.
  let kWords: number[] = [];
  let kKeys: string[] = [];
  let kIds: string[] = [];
  const flushKeys = async () => {
    if (kIds.length === 0) return;
    await pg`
      DELETE FROM name_key nk
      USING UNNEST(
        ${pg.array(kWords, "INT2")}::smallint[],
        ${pg.array(kKeys, "TEXT")}::text[],
        ${pg.array(kIds, "TEXT")}::text[]
      ) AS t(w, k, id)
      WHERE nk.word = t.w AND nk.key = t.k AND nk.id = t.id
    `;
    kWords = [];
    kKeys = [];
    kIds = [];
  };

  let dDels: string[] = [];
  let dIds: string[] = [];
  const flushDels = async () => {
    if (dIds.length === 0) return;
    await pg`
      DELETE FROM name_del nd
      USING UNNEST(
        ${pg.array(dDels, "TEXT")}::text[],
        ${pg.array(dIds, "TEXT")}::text[]
      ) AS t(d, id)
      WHERE nd.del = t.d AND nd.id = t.id
    `;
    dDels = [];
    dIds = [];
  };

  for (const atom of atoms) {
    for (const [w, k] of nameIndexKeysOf(atom.name)) {
      kWords.push(w);
      kKeys.push(k);
      kIds.push(atom.id);
    }
    if (kIds.length >= BATCH_TUPLES) await flushKeys();
    for (const d of delKeysOfName(atom.name)) {
      dDels.push(d);
      dIds.push(atom.id);
    }
    if (dIds.length >= BATCH_TUPLES) await flushDels();
  }
  await flushKeys();
  await flushDels();
}

export async function unindexBelowPg(pg: TransactionSQL, ws: PgWordsWriteState, path: string, lower: string, upper: string): Promise<void> {
  const atoms = await pg<{ id: string; name: string }[]>`
    SELECT id, name FROM atom WHERE path = ${path} OR (path > ${lower} AND path < ${upper})
  `;
  await unindexRowsPg(pg, ws, atoms);
}

export async function writeTextsPg(host: PgWordsHost, pg: TransactionSQL, ws: PgWordsWriteState, clear = true): Promise<void> {
  if (ws.textOps.length === 0) return;
  const unique = [...new Set(ws.textOps)];
  for (const id of unique) {
    const [atom] = await pg<{ name: string; path: string; urn: string | null }[]>`SELECT name, path, urn FROM atom WHERE id = ${id}`;
    if (atom && (await indexedPg(host, pg, atom.path, atom.urn))) {
      const folded = nameIndexText(fold(atom.name));
      const plain = nameIndexText(strip(atom.name));
      const nameTrgm = trigramsOf(folded);
      const plainTrgm = trigramsOf(plain);
      await pg`
        INSERT INTO name_text (id, name, plain, name_trgm, plain_trgm)
        VALUES (${id}, ${folded}, ${plain}, ${pg.array(nameTrgm, "TEXT")}, ${pg.array(plainTrgm, "TEXT")})
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          plain = EXCLUDED.plain,
          name_trgm = EXCLUDED.name_trgm,
          plain_trgm = EXCLUDED.plain_trgm
      `;
    } else {
      await pg`DELETE FROM name_text WHERE id = ${id}`;
    }
  }
  if (clear) ws.textOps.length = 0;
}

export async function putAtomTextPg(host: PgWordsHost, pg: TransactionSQL, ws: PgWordsWriteState, id: Id, strippedBody: string): Promise<void> {
  const tokens = pgTokensOf(strippedBody);
  if (tokens.length === 0) {
    await pg`DELETE FROM atom_text WHERE id = ${id}`;
    return;
  }
  const seq = await host.nextTextSeq(pg, ws);
  await pg`
    INSERT INTO atom_text (id, seq, tsv)
    VALUES (${id}, ${seq}, array_to_tsvector(${pg.array(tokens, "TEXT")}))
    ON CONFLICT (id) DO UPDATE SET seq = EXCLUDED.seq, tsv = EXCLUDED.tsv
  `;
}

export async function writeBodyTextsPg(host: PgWordsHost, pg: TransactionSQL, ws: PgWordsWriteState & { typesTouched: boolean }, clear = true): Promise<void> {
  if (ws.bodyOps.length === 0 && !(ws.typesTouched && ws.freshCreated.size > 0)) return;
  const seen = new Set<Id>();
  const ordered: Id[] = [];
  for (let i = ws.bodyOps.length - 1; i >= 0; i--) {
    const id = ws.bodyOps[i]!;
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  ordered.reverse();
  if (ws.typesTouched && ws.freshCreated.size > 0) {
    for (const id of ws.freshCreated.keys()) {
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
  }
  const pathsByType = new Map<string, SearchPath[]>();
  const pathsFor = async (typeName: string): Promise<SearchPath[]> => {
    let cached = pathsByType.get(typeName);
    if (cached === undefined) {
      cached = await searchPathsOfPg(pg, typeName);
      pathsByType.set(typeName, cached);
    }
    return cached;
  };

  for (const id of ordered) {
    const fresh = ws.freshCreated.get(id);
    if (fresh !== undefined) {
      if (fresh.indexed) {
        const paths = await pathsFor(fresh.type);
        if (paths.length > 0) {
          const body = strip(extractText(JSON.parse(fresh.doc) as JsonObject, paths));
          if (body !== "") await putAtomTextPg(host, pg, ws, id, body);
        }
      }
      continue;
    }
    const [atom] = await pg<{ type: string; doc: string; path: string; urn: string | null }[]>`
      SELECT type, doc, path, urn FROM atom WHERE id = ${id}
    `;
    if (atom && (await indexedPg(host, pg, atom.path, atom.urn, ws))) {
      const paths = await pathsFor(atom.type);
      const body = paths.length > 0 ? strip(extractText(JSON.parse(atom.doc) as JsonObject, paths)) : "";
      await putAtomTextPg(host, pg, ws, id, body);
    } else {
      await pg`DELETE FROM atom_text WHERE id = ${id}`;
    }
  }
  if (clear) {
    ws.bodyOps.length = 0;
    ws.freshCreated.clear();
  }
}

export async function touchesTypesPg(host: PgWordsHost, pg: TransactionSQL, parent_id: Id | null, type: string, urn: string | null): Promise<boolean> {
  if (urn === "types") return true;
  if (type !== ATOM_TYPE || parent_id === null) return false;
  const types = await host.placeByUrnRow(pg, "types");
  return types !== null && parent_id === types.id;
}

export async function searchPathsOfPg(pg: TransactionSQL, typeName: string): Promise<SearchPath[]> {
  const collected: SearchPath[] = [];
  const seenPaths = new Set<string>();
  const seenTypes = new Set<string>();
  let currentName: string | null = typeName;
  for (let depth = 0; currentName !== null && depth <= TYPE_CHAIN_MAX; depth++) {
    if (seenTypes.has(currentName)) break;
    seenTypes.add(currentName);
    const [row] = await pg<{ urn: string | null; doc: string }[]>`
      SELECT c.urn, c.doc
      FROM atom p
      JOIN atom c ON coalesce(c.parent_id, '') = p.id
      WHERE p.urn = 'types' AND c.type = 'atom.type' AND c.name = ${currentName}
    `;
    if (!row) break;
    if (isNonSearchableBuiltinTypeUrn(row.urn)) {
      if (depth === 0) return [];
      const doc = JSON.parse(row.doc) as JsonObject;
      currentName = typeof doc.extends === "string" && doc.extends !== BASE_TYPE ? doc.extends : null;
      continue;
    }
    const doc = JSON.parse(row.doc) as JsonObject;
    for (const path of searchPathsOfTypeAtom(row.urn, doc)) {
      if (!seenPaths.has(path.name)) {
        seenPaths.add(path.name);
        collected.push(path);
      }
    }
    currentName = typeof doc.extends === "string" && doc.extends !== BASE_TYPE ? doc.extends : null;
  }
  return collected;
}

export async function allTypeSearchPathsPg(host: PgWordsHost, pg: TransactionSQL): Promise<Map<string, SearchPath[]>> {
  const result = new Map<string, SearchPath[]>();
  const types = await host.placeByUrnRow(pg, "types");
  if (!types) return result;
  const rawByName = new Map<string, { urn: string | null; doc: JsonObject }>();
  let after = "";
  for (;;) {
    const batch = await pg<{ name: string; urn: string | null; doc: string }[]>`
      SELECT name, urn, doc FROM atom
      WHERE coalesce(parent_id, '') = ${types.id} AND type = 'atom.type' AND name > ${after}
      ORDER BY name ASC
      LIMIT ${PAGE_LIMIT}
    `;
    if (batch.length === 0) break;
    for (const row of batch) {
      rawByName.set(row.name, { urn: row.urn, doc: JSON.parse(row.doc) as JsonObject });
      after = row.name;
    }
    if (batch.length < PAGE_LIMIT) break;
  }
  for (const typeName of rawByName.keys()) {
    const collected: SearchPath[] = [];
    const seenPaths = new Set<string>();
    const seenTypes = new Set<string>();
    let currentName: string | null = typeName;
    for (let depth = 0; currentName !== null && depth <= TYPE_CHAIN_MAX; depth++) {
      if (seenTypes.has(currentName)) break;
      seenTypes.add(currentName);
      const entry = rawByName.get(currentName);
      if (!entry) break;
      if (isNonSearchableBuiltinTypeUrn(entry.urn)) {
        if (depth === 0) break;
        currentName = typeof entry.doc.extends === "string" && entry.doc.extends !== BASE_TYPE ? entry.doc.extends : null;
        continue;
      }
      for (const path of searchPathsOfTypeAtom(entry.urn, entry.doc)) {
        if (!seenPaths.has(path.name)) {
          seenPaths.add(path.name);
          collected.push(path);
        }
      }
      currentName = typeof entry.doc.extends === "string" && entry.doc.extends !== BASE_TYPE ? entry.doc.extends : null;
    }
    result.set(typeName, collected);
  }
  return result;
}

export async function pendingSweepTypesPg(host: PgWordsHost, pg: TransactionSQL): Promise<{ type: string; paths: SearchPath[]; fingerprint: string }[]> {
  const current = await allTypeSearchPathsPg(host, pg);
  const stored = new Map<string, string>();
  let after = "";
  for (;;) {
    const batch = await pg<{ type: string; fingerprint: string }[]>`
      SELECT type, fingerprint FROM type_search WHERE type > ${after} ORDER BY type ASC LIMIT ${PAGE_LIMIT}
    `;
    if (batch.length === 0) break;
    for (const row of batch) {
      stored.set(row.type, row.fingerprint);
      after = row.type;
    }
    if (batch.length < PAGE_LIMIT) break;
  }
  const allNames = new Set<string>([...current.keys(), ...stored.keys()]);
  const pending: { type: string; paths: SearchPath[]; fingerprint: string }[] = [];
  for (const name of [...allNames].sort()) {
    const paths = current.get(name) ?? [];
    const fp = fingerprintOfPaths(paths);
    const keptFp = stored.get(name) ?? "";
    if (fp !== keptFp) pending.push({ type: name, paths, fingerprint: fp });
  }
  return pending;
}

export async function settleNamesPg(
  host: PgWordsHost,
  sql: SQL,
  inTransaction: (work: (pg: TransactionSQL, ws: PgWordsWriteState) => Promise<void>) => Promise<void>,
  said: readonly string[] | undefined,
): Promise<void> {
  const storedFrom = async (conn: SQL | TransactionSQL): Promise<PgNameIndex | null> => {
    const [row] = await conn<{ value: string }[]>`SELECT value FROM store WHERE name = 'name_index'`;
    return row ? (JSON.parse(row.value) as PgNameIndex) : null;
  };
  const foldersOf = (now: PgNameIndex | string[] | null): string[] | undefined => (Array.isArray(now) ? now : now?.folders);
  const want = (now: PgNameIndex | null): PgNameIndex => ({
    folders: said === undefined ? (foldersOf(now) ?? []) : [...new Set(said)].sort(),
    fold: FOLDING,
  });
  const same = (a: PgNameIndex | null, b: PgNameIndex) => a !== null && JSON.stringify(a.folders) === JSON.stringify(b.folders) && a.fold === b.fold;

  let before: PgNameIndex | null;
  try {
    before = await storedFrom(sql);
  } catch (error) {
    throw nameOf(error, "postgres");
  }
  host.setUnindexed(want(before).folders);
  if (same(before, want(before))) return;

  await inTransaction(async (pg, ws) => {
    const now = await storedFrom(pg);
    const next = want(now);
    host.setUnindexed(next.folders);
    if (same(now, next)) return;
    await rebuildSearchIndexesPg(host, pg, ws, next.folders);
  });
}

export async function rebuildSearchIndexesPg(host: PgWordsHost, pg: TransactionSQL, ws: PgWordsWriteState, folders: readonly string[]): Promise<void> {
  const next: PgNameIndex = { folders: [...new Set(folders)].sort(), fold: FOLDING };
  host.setUnindexed(next.folders);
  host.setListRead({ text: null, list: next.folders });
  ws.listedFolders = next.folders;
  await pg`
    INSERT INTO store (name, value) VALUES ('name_index', ${JSON.stringify(next)})
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
  `;
  await pg`DELETE FROM name_key`;
  await pg`DELETE FROM name_del`;
  await pg`DELETE FROM name_text`;
  await pg`DELETE FROM atom_text`;
  await pg`DELETE FROM type_search`;
  await pg`DELETE FROM atom_tag WHERE source = 'frontmatter'`;

  const pathsByType = await allTypeSearchPathsPg(host, pg);
  for (const [typeName, paths] of pathsByType) {
    const fp = fingerprintOfPaths(paths);
    if (fp !== "") {
      await pg`
        INSERT INTO type_search (type, fingerprint) VALUES (${typeName}, ${fp})
        ON CONFLICT (type) DO UPDATE SET fingerprint = EXCLUDED.fingerprint
      `;
    }
  }

  // Resolve unindexed folder paths ONCE before scanning (zero per-row RTTs inside STORE_WRITE_LOCK).
  const unindexedUrns = next.folders;
  const unindexedUrnSet = new Set(unindexedUrns);
  const unindexedPaths: string[] = [];
  if (unindexedUrns.length > 0) {
    const foundUnindexed = await pg<{ path: string }[]>`
      SELECT path FROM atom WHERE urn = ANY(${pg.array(unindexedUrns, "TEXT")})
    `;
    for (const f of foundUnindexed) unindexedPaths.push(f.path);
  }
  const isIndexedBulk = (path: string, urn: string | null): boolean => {
    if (urn !== null && unindexedUrnSet.has(urn)) return false;
    for (const p of unindexedPaths) {
      if (isAtOrUnder(path, p)) return false;
    }
    return true;
  };

  // Bounded batch buffers matching `importRows` (never pushing to `ws.textOps` / `ws.bodyOps`).
  const BATCH_TUPLES = 10_000;
  const BATCH_TEXT_ROWS = 1_500;
  const BATCH_NAME_BYTES = 4 * 1024 * 1024;
  const BATCH_BODY_BYTES = 8 * 1024 * 1024;
  const CURSOR_FETCH = 200;

  let kWords: number[] = [];
  let kKeys: string[] = [];
  let kIds: string[] = [];
  let dDels: string[] = [];
  let dIds: string[] = [];
  let nameTextBatch: Array<{ id: string; name: string; plain: string; name_trgm: string[]; plain_trgm: string[] }> = [];
  let nameTextBytes = 0;
  let bodyTextBatch: Array<{ id: string; seq: number; tokens: string[] }> = [];
  let bodyTextBytes = 0;
  let tagAtomIds: string[] = [];
  let tagKeys: string[] = [];
  let tagDisplays: string[] = [];
  let textSeq = 0;

  const flushKeys = async (): Promise<void> => {
    if (kIds.length === 0) return;
    await pg`
      INSERT INTO name_key (word, key, id)
      SELECT w, k, i
      FROM UNNEST(${pg.array(kWords, "INT2")}::smallint[], ${pg.array(kKeys, "TEXT")}::text[], ${pg.array(kIds, "TEXT")}::text[]) AS t(w, k, i)
      ON CONFLICT DO NOTHING
    `;
    kWords = [];
    kKeys = [];
    kIds = [];
  };
  const flushDels = async (): Promise<void> => {
    if (dIds.length === 0) return;
    await pg`
      INSERT INTO name_del (del, id)
      SELECT d, i
      FROM UNNEST(${pg.array(dDels, "TEXT")}::text[], ${pg.array(dIds, "TEXT")}::text[]) AS t(d, i)
      ON CONFLICT DO NOTHING
    `;
    dDels = [];
    dIds = [];
  };
  const flushNameTexts = async (): Promise<void> => {
    if (nameTextBatch.length === 0) return;
    await pg`
      INSERT INTO name_text (id, name, plain, name_trgm, plain_trgm)
      SELECT x.id, x.name, x.plain, x.name_trgm, x.plain_trgm
      FROM jsonb_to_recordset(CAST(${JSON.stringify(nameTextBatch)} AS text)::jsonb)
        AS x(id text, name text, plain text, name_trgm text[], plain_trgm text[])
    `;
    nameTextBatch = [];
    nameTextBytes = 0;
  };
  const flushBodyTexts = async (): Promise<void> => {
    if (bodyTextBatch.length === 0) return;
    await pg`
      INSERT INTO atom_text (id, seq, tsv)
      SELECT x.id, x.seq, array_to_tsvector(x.tokens)
      FROM jsonb_to_recordset(CAST(${JSON.stringify(bodyTextBatch)} AS text)::jsonb)
        AS x(id text, seq bigint, tokens text[])
    `;
    bodyTextBatch = [];
    bodyTextBytes = 0;
  };
  const flushTags = async (): Promise<void> => {
    if (tagAtomIds.length === 0) return;
    await pg`
      INSERT INTO atom_tag (atom_id, tag_key, display, source)
      SELECT v.atom_id, v.tag_key, v.display, 'frontmatter'
      FROM UNNEST(
        ${pg.array(tagAtomIds, "TEXT")}::text[],
        ${pg.array(tagKeys, "TEXT")}::text[],
        ${pg.array(tagDisplays, "TEXT")}::text[]
      ) AS v(atom_id, tag_key, display)
      ON CONFLICT (atom_id, tag_key, source) DO UPDATE SET display = EXCLUDED.display
    `;
    tagAtomIds = [];
    tagKeys = [];
    tagDisplays = [];
  };

  // Single-pass oldest-first cursor so `atom_text.seq` matches SR5/SR7 last-written order without O(N^2) keyset rescans.
  // `LEFT JOIN type_search` omits `a.doc` for non-searchable types.
  await pg.unsafe(`
    DECLARE _rb_atoms NO SCROLL CURSOR FOR
    SELECT a.id, a.path, a.name, a.type,
           CASE WHEN ts.type IS NOT NULL OR a.type = 'atom.file.markdown' THEN a.doc ELSE NULL END AS doc,
           a.urn
    FROM atom a
    LEFT JOIN type_search ts ON ts.type = a.type
    ORDER BY a.updated_at ASC, a.id ASC
  `);
  try {
    for (;;) {
      const batch = (await pg.unsafe(`FETCH ${CURSOR_FETCH} FROM _rb_atoms`)) as Array<{
        id: string;
        path: string;
        name: string;
        type: string;
        doc: string | null;
        urn: string | null;
      }>;
      if (batch.length === 0) break;
      for (const row of batch) {
        if (!isIndexedBulk(row.path, row.urn)) continue;
        for (const [w, k] of nameIndexKeysOf(row.name)) {
          kWords.push(w);
          kKeys.push(k);
          kIds.push(row.id);
          if (kIds.length >= BATCH_TUPLES) await flushKeys();
        }
        for (const d of delKeysOfName(row.name)) {
          dDels.push(d);
          dIds.push(row.id);
          if (dIds.length >= BATCH_TUPLES) await flushDels();
        }
        const folded = nameIndexText(fold(row.name));
        const plain = nameIndexText(strip(row.name));
        const nameTrgm = trigramsOf(folded);
        const plainTrgm = trigramsOf(plain);
        nameTextBatch.push({
          id: row.id,
          name: folded,
          plain,
          name_trgm: nameTrgm,
          plain_trgm: plainTrgm,
        });
        nameTextBytes += row.id.length + folded.length + plain.length + nameTrgm.length * 4 + plainTrgm.length * 4 + 32;
        if (nameTextBatch.length >= BATCH_TEXT_ROWS || nameTextBytes >= BATCH_NAME_BYTES) {
          await flushNameTexts();
        }
        if (row.doc !== null) {
          const paths = pathsByType.get(row.type);
          const isMd = row.type === "atom.file.markdown" || Boolean(paths?.some(p => p.kind === "fields"));
          let parsedDoc: JsonObject | null = null;
          if (paths && paths.length > 0) {
            parsedDoc = JSON.parse(row.doc) as JsonObject;
            const body = strip(extractText(parsedDoc, paths));
            if (body.length > 0) {
              const tokens = pgTokensOf(body);
              if (tokens.length > 0) {
                textSeq++;
                bodyTextBatch.push({ id: row.id, seq: textSeq, tokens });
                for (const tok of tokens) bodyTextBytes += tok.length + 3;
                if (bodyTextBatch.length >= BATCH_TEXT_ROWS || bodyTextBytes >= BATCH_BODY_BYTES) {
                  await flushBodyTexts();
                }
              }
            }
          }
          if (isMd && row.doc.includes('"tags"')) {
            const docForTags = parsedDoc ?? (JSON.parse(row.doc) as JsonObject);
            for (const tag of extractFrontmatterTags(docForTags)) {
              tagAtomIds.push(row.id);
              tagKeys.push(tag.tag_key);
              tagDisplays.push(tag.display);
              if (tagAtomIds.length >= BATCH_TUPLES) await flushTags();
            }
          }
        }
      }
      if (batch.length < CURSOR_FETCH) break;
    }
  } finally {
    try {
      await pg.unsafe(`CLOSE _rb_atoms`);
    } catch {
      // Ignore close error if the transaction aborted so the original error is never masked.
    }
  }

  await flushKeys();
  await flushDels();
  await flushNameTexts();
  await flushBodyTexts();
  await flushTags();
  await pg`
    INSERT INTO store (name, value) VALUES ('text_seq', ${String(textSeq)})
    ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value
  `;
  ws.textSeq = textSeq;
  ws.textSeqDirty = false;
  ws.textOps.length = 0;
  ws.bodyOps.length = 0;
}

export async function sweepBatchPg(
  host: PgWordsHost,
  cursor: { get: () => PgSweepCursor | null; set: (next: PgSweepCursor | null) => void },
  ops: {
    isClosed: () => boolean;
    readOp: <T>(fn: (pg: TransactionSQL) => Promise<T>) => Promise<T>;
    writeOp: <T>(fn: (pg: TransactionSQL, ws: PgWordsWriteState) => Promise<T>) => Promise<T>;
    sweepPending: () => Promise<string[]>;
    onSwept?: (pg: TransactionSQL, ws: PgWordsWriteState, items: readonly { id: Id; updatedAt: number }[]) => Promise<void>;
  },
  options?: { beforeWrite?: () => void | Promise<void> },
): Promise<{ type: string | null; swept: number; more: boolean }> {
  if (ops.isClosed()) throw new AtomError("store.closed");

  const plan = await ops.readOp(async pg => {
    const pending = await pendingSweepTypesPg(host, pg);
    if (pending.length === 0) {
      cursor.set(null);
      return null;
    }
    const prev = cursor.get();
    const chosen =
      prev !== null
        ? pending.find(entry => entry.type === prev.type && entry.fingerprint === prev.fingerprint) ?? pending[0]!
        : pending[0]!;
    const active =
      prev === null || prev.type !== chosen.type || prev.fingerprint !== chosen.fingerprint
        ? { type: chosen.type, fingerprint: chosen.fingerprint, updated_at: "", id: "" }
        : prev;
    cursor.set(active);

    const rows = await pg<{ id: string; path: string; type: string; doc: string; urn: string | null; revision: number; updated_at: string }[]>`
      SELECT id, path, type, doc, urn, revision, updated_at
      FROM atom
      WHERE type = ${chosen.type}
        AND (updated_at, id) > (${active.updated_at}, ${active.id})
      ORDER BY updated_at ASC, id ASC
      LIMIT ${SWEEP_ATOMS_LIMIT + 1}
    `;

    const isMarkdownType = chosen.type === "atom.file.markdown" || chosen.paths.some(p => p.kind === "fields");
    const prepared: { id: string; revision: number; folded: string; tags: ParsedTag[]; updatedAt: number }[] = [];
    let scanned = 0;
    let docBytes = 0;
    let textBytes = 0;
    let lastAt = active.updated_at;
    let lastId = active.id;
    let reachedEnd = true;

    for (const row of rows) {
      if (scanned >= SWEEP_ATOMS_LIMIT) {
        reachedEnd = false;
        break;
      }
      const docSize = Buffer.byteLength(row.doc, "utf8");
      if (scanned > 0 && docBytes + docSize > SWEEP_DOC_BYTES) {
        reachedEnd = false;
        break;
      }
      if (!(await indexedPg(host, pg, row.path, row.urn))) {
        docBytes += docSize;
        scanned++;
        lastAt = row.updated_at;
        lastId = row.id;
        continue;
      }
      const parsedDoc = chosen.paths.length > 0 ? (JSON.parse(row.doc) as JsonObject) : null;
      const folded = parsedDoc !== null ? strip(extractText(parsedDoc, chosen.paths)) : "";
      const tags = isMarkdownType && parsedDoc !== null ? extractFrontmatterTags(parsedDoc) : [];
      const textSize = Buffer.byteLength(folded, "utf8");
      if (scanned > 0 && textBytes + textSize > SWEEP_TEXT_BYTES) {
        reachedEnd = false;
        break;
      }
      docBytes += docSize;
      textBytes += textSize;
      scanned++;
      const ms = Date.parse(row.updated_at);
      prepared.push({ id: row.id, revision: Number(row.revision), folded, tags, updatedAt: Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0 });
      lastAt = row.updated_at;
      lastId = row.id;
    }

    return {
      type: chosen.type,
      fingerprint: chosen.fingerprint,
      isMarkdownType,
      prepared,
      lastAt,
      lastId,
      reachedEnd,
      otherPending: pending.length > 1,
    };
  });

  if (plan === null) return { type: null, swept: 0, more: false };
  if (options?.beforeWrite) await options.beforeWrite();

  let swept = 0;
  await ops.writeOp(async (pg, ws) => {
    const accepted: { id: Id; updatedAt: number }[] = [];
    for (const item of plan.prepared) {
      const [now] = await pg<{ revision: number; path: string; urn: string | null; type: string }[]>`
        SELECT revision, path, urn, type FROM atom WHERE id = ${item.id}
      `;
      if (!now || Number(now.revision) !== item.revision || now.type !== plan.type || !(await indexedPg(host, pg, now.path, now.urn))) continue;
      await putAtomTextPg(host, pg, ws, item.id, item.folded);
      await pg`DELETE FROM atom_tag WHERE atom_id = ${item.id} AND source = 'frontmatter'`;
      if (plan.isMarkdownType && item.tags.length > 0) {
        await pg`
          INSERT INTO atom_tag (atom_id, tag_key, display, source)
          SELECT ${item.id}, v.tag_key, v.display, 'frontmatter'
          FROM UNNEST(
            ${pg.array(item.tags.map(t => t.tag_key), "TEXT")}::text[],
            ${pg.array(item.tags.map(t => t.display), "TEXT")}::text[]
          ) AS v(tag_key, display)
          ON CONFLICT (atom_id, tag_key, source) DO UPDATE SET display = EXCLUDED.display
        `;
      }
      accepted.push({ id: item.id, updatedAt: item.updatedAt });
      swept++;
    }
    if (accepted.length > 0 && ops.onSwept) await ops.onSwept(pg, ws, accepted);
    if (plan.reachedEnd) {
      if (plan.fingerprint === "") {
        await pg`DELETE FROM type_search WHERE type = ${plan.type}`;
      } else {
        await pg`
          INSERT INTO type_search (type, fingerprint) VALUES (${plan.type}, ${plan.fingerprint})
          ON CONFLICT (type) DO UPDATE SET fingerprint = EXCLUDED.fingerprint
        `;
      }
    }
  });

  cursor.set(plan.reachedEnd ? null : { type: plan.type, fingerprint: plan.fingerprint, updated_at: plan.lastAt, id: plan.lastId });
  const more = !plan.reachedEnd || plan.otherPending || (await ops.sweepPending()).length > 0;
  return { type: plan.type, swept, more };
}

export async function sweepPg(
  isClosed: () => boolean,
  sweepBatch: () => Promise<{ type: string | null; swept: number; more: boolean }>,
): Promise<number> {
  let total = 0;
  for (;;) {
    if (isClosed()) return total;
    const step = await sweepBatch();
    total += step.swept;
    if (!step.more) return total;
    await Bun.sleep(0);
  }
}
