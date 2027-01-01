// SC12, SR1, SR2, SR4, SR5, SR7, SR10: SQLite name, body-text, and type-search index upkeep.
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { Database, Statement } from "bun:sqlite";
import { PAGE_LIMIT, type Id, type JsonObject } from "../../../contract/model";
import { delKeysOfName, fold, FOLDING, nameIndexText, strip } from "../fold";
import type { Place } from "../kernel";
import { isAtOrUnder } from "../rules";
import { nameIndexKeysOf } from "../search-rank";
import { extractFrontmatterTags, type ParsedTag } from "../tags";
import {
  extractText,
  fingerprintOfPaths,
  isNonSearchableBuiltinTypeUrn,
  searchPathsOfTypeAtom,
  SWEEP_ATOMS_LIMIT,
  SWEEP_DOC_BYTES,
  SWEEP_TEXT_BYTES,
  TYPE_CHAIN_MAX,
  type SearchPath,
} from "../text";

const ATOM_TYPE = "atom.type";
const BASE_TYPE = "atom";

/** SC12: what `store` keeps of the index of names: the folders kept out of it, and the folding its keys were made with. */
export interface SqliteNameIndex {
  folders: string[];
  fold: string;
}

export interface SqliteSweepCursor {
  type: string;
  fingerprint: string;
  updated_at: string;
  id: string;
}

export interface SqliteWriteOps {
  textOps: Id[];
  bodyOps: Id[];
}

export interface SqliteWordsHost {
  db: Database;
  getUnindexed: () => readonly string[];
  setUnindexed: (folders: readonly string[]) => void;
  getListRead: () => { text: string | null; list: readonly string[] };
  setListRead: (next: { text: string | null; list: readonly string[] }) => void;
  placeByUrn: { get: (urn: string) => Place | null };
  stmts: {
    nameIndex: string;
    setNameIndex: string;
  };
  q: {
    nameIndexNow: Statement<{ value: string }, []>;
    nameKeyPut: Statement<unknown, [number, string, string]>;
    nameKeyDrop: Statement<unknown, [number, string, string]>;
    nameDelPut: Statement<unknown, [string, string]>;
    nameDelDrop: Statement<unknown, [string, string]>;
    nameRowOf: Statement<{ row: number }, [string]>;
    nameRowPut: Statement<unknown, [string, number]>;
    nameRowDrop: Statement<unknown, [string]>;
    nameTextPut: Statement<unknown, [string, string]>;
    nameTextDrop: Statement<unknown, [number]>;
    textedBelow: Statement<{ id: string }, [string, string, string]>;
    bodyTextedBelow: Statement<{ id: string }, [string, string, string]>;
    subtreeNames: Statement<{ id: string; path: string; name: string; urn: string | null }, [string, string, string]>;
    nameOf: Statement<{ id: string; path: string; name: string; urn: string | null }, [string]>;
    atomTextRowOf: Statement<{ row: number }, [string]>;
    atomTextPut: Statement<unknown, [string]>;
    atomTextDrop: Statement<unknown, [number]>;
    atomTextRowPut: Statement<unknown, [string, number]>;
    atomTextRowDrop: Statement<unknown, [string]>;
    bodyOf: Statement<{ id: string; path: string; type: string; doc: string; urn: string | null }, [string]>;
    typeChild: Statement<{ id: string; name: string; type: string; doc: string; urn: string | null }, [string, string]>;
    typeChildren: Statement<{ id: string; name: string; type: string; doc: string; urn: string | null }, [string, string, number]>;
    typeSearchPut: Statement<unknown, [string, string]>;
    typeSearchDrop: Statement<unknown, [string]>;
    typeSearchList: Statement<{ type: string; fingerprint: string }, [string, number]>;
    sweepSlice: Statement<{ id: string; revision: number; path: string; urn: string | null; doc: string; updated_at: string }, [string, string, string, number]>;
    sweepCheck: Statement<{ revision: number; path: string; urn: string | null; type: string }, [string]>;
  };
}

/**
 * SC12: the folders kept out of the index of names, as the store has them now: read at each
 * write, so that an Atom that opened the store with another list writes by the store's.
 */
export function listedSqlite(host: SqliteWordsHost): readonly string[] {
  const row = host.q.nameIndexNow.get();
  const text = row ? row.value : null;
  const cur = host.getListRead();
  if (text !== cur.text) {
    const kept = text === null ? null : (JSON.parse(text) as SqliteNameIndex | string[]);
    const next = { text, list: kept === null ? host.getUnindexed() : Array.isArray(kept) ? kept : kept.folders };
    host.setListRead(next);
    return next.list;
  }
  return cur.list;
}

/** SC12: whether an atom at `path` with `urn` is in the index of names: at or below none of the folders kept out of it. */
export function isIndexedSqlite(host: SqliteWordsHost, path: string, urn: string | null): boolean {
  const listed = listedSqlite(host);
  if (listed.length === 0) return true;
  if (urn !== null && listed.includes(urn)) return false;
  for (const folder of listed) {
    const place = host.placeByUrn.get(folder);
    if (place && isAtOrUnder(path, place.path)) return false;
  }
  return true;
}

/** SC12, SR1, SR2: name keys, deletion keys, and `name_text` row of an atom into the index. */
export function indexNameSqlite(host: SqliteWordsHost, ws: SqliteWriteOps, id: Id, name: string): void {
  for (const [word, key] of nameIndexKeysOf(name)) host.q.nameKeyPut.run(word, key, id);
  for (const del of delKeysOfName(name)) host.q.nameDelPut.run(del, id);
  // Its row in the full-text table is written when the outermost transaction ends: SQLite's
  // full-text table writes what it holds at every savepoint, which each operation is.
  ws.textOps.push(id);
}

/** SR5, SR7: marks an atom's body text dirty in append-only order to preserve last-written order across savepoints. */
export function touchBodyTextSqlite(ws: SqliteWriteOps, id: Id): void {
  ws.bodyOps.push(id);
}

/** SC12, SR5: name and body text of an atom into the index. */
export function indexAtomSqlite(host: SqliteWordsHost, ws: SqliteWriteOps, id: Id, name: string): void {
  indexNameSqlite(host, ws, id, name);
  touchBodyTextSqlite(ws, id);
}

/** SC12, SR1, SR2: name keys, deletion keys, and `name_text` row of an atom out of the index. */
export function unindexNameSqlite(host: SqliteWordsHost, ws: SqliteWriteOps, id: Id, name: string): void {
  for (const [word, key] of nameIndexKeysOf(name)) host.q.nameKeyDrop.run(word, key, id);
  for (const del of delKeysOfName(name)) host.q.nameDelDrop.run(del, id);
  ws.textOps.push(id);
}

/** SC12, SR5: the names and body texts of an atom and everything below it out of the index, before they go. */
export function unindexBelowSqlite(host: SqliteWordsHost, ws: SqliteWriteOps, path: string, lower: string, upper: string): void {
  for (const { id } of host.q.textedBelow.iterate(path, lower, upper)) ws.textOps.push(id);
  for (const { id } of host.q.bodyTextedBelow.iterate(path, lower, upper)) ws.bodyOps.push(id);
  for (const atom of host.q.subtreeNames.iterate(path, lower, upper)) {
    for (const [word, key] of nameIndexKeysOf(atom.name)) host.q.nameKeyDrop.run(word, key, atom.id);
    for (const del of delKeysOfName(atom.name)) host.q.nameDelDrop.run(del, atom.id);
  }
}

/**
 * SC12: the rows of `name_text` of the atoms marked, written as the store has them now, at the
 * end of the outermost transaction: what was undone inside it is not written.
 */
export function writeTextsSqlite(host: SqliteWordsHost, ws: SqliteWriteOps, clear = true): void {
  if (ws.textOps.length === 0) return;
  const unique = new Set(ws.textOps);
  for (const id of unique) {
    const found = host.q.nameRowOf.get(id);
    if (found) {
      host.q.nameTextDrop.run(found.row);
      host.q.nameRowDrop.run(id);
    }
    const atom = host.q.nameOf.get(id);
    if (atom && isIndexedSqlite(host, atom.path, atom.urn)) {
      // Folded (SC9) and accent-stripped (SR1) separator-normalized forms.
      const put = host.q.nameTextPut.run(nameIndexText(fold(atom.name)), nameIndexText(strip(atom.name))) as { lastInsertRowid: number | bigint };
      host.q.nameRowPut.run(id, Number(put.lastInsertRowid));
    }
  }
  if (clear) ws.textOps.length = 0;
}

/**
 * SR5, SR7: the rows of `atom_text` of the atoms marked, written in last-written order at the
 * end of the outermost transaction (savepoint-safe like `writeTextsSqlite`).
 */
export function writeBodyTextsSqlite(host: SqliteWordsHost, ws: SqliteWriteOps, clear = true): void {
  if (ws.bodyOps.length === 0) return;
  // Deduplicate keeping each atom at its LAST touched position so SR7 newest-written-first order is exact.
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
  const pathsByType = new Map<string, SearchPath[]>();
  const pathsFor = (typeName: string): SearchPath[] => {
    let cached = pathsByType.get(typeName);
    if (cached === undefined) {
      cached = searchPathsOfSqlite(host, typeName);
      pathsByType.set(typeName, cached);
    }
    return cached;
  };
  for (const id of ordered) {
    const found = host.q.atomTextRowOf.get(id);
    if (found) {
      host.q.atomTextDrop.run(found.row);
      host.q.atomTextRowDrop.run(id);
    }
    const atom = host.q.bodyOf.get(id);
    if (atom && isIndexedSqlite(host, atom.path, atom.urn)) {
      const paths = pathsFor(atom.type);
      if (paths.length > 0) {
        const body = strip(extractText(JSON.parse(atom.doc) as JsonObject, paths));
        if (body.length > 0) {
          const put = host.q.atomTextPut.run(body) as { lastInsertRowid: number | bigint };
          host.q.atomTextRowPut.run(id, Number(put.lastInsertRowid));
        }
      }
    }
  }
  if (clear) ws.bodyOps.length = 0;
}

/** SR5: whether an atom change could affect any type's search paths. */
export function touchesTypesSqlite(host: SqliteWordsHost, parent_id: Id | null, type: string, urn: string | null): boolean {
  if (urn === "types") return true;
  if (type !== ATOM_TYPE || parent_id === null) return false;
  const types = host.placeByUrn.get("types");
  return types !== null && parent_id === types.id;
}

/** SR4, SR5: effective `search: true` paths of `typeName` and its `extends` chain, in order. */
export function searchPathsOfSqlite(host: SqliteWordsHost, typeName: string): SearchPath[] {
  const types = host.placeByUrn.get("types");
  if (!types) return [];
  const collected: SearchPath[] = [];
  const seenPaths = new Set<string>();
  const seenTypes = new Set<string>();
  let currentName: string | null = typeName;
  for (let depth = 0; currentName !== null && depth <= TYPE_CHAIN_MAX; depth++) {
    if (seenTypes.has(currentName)) break;
    seenTypes.add(currentName);
    const row = host.q.typeChild.get(types.id, currentName);
    if (!row) break;
    // SR4, SR5, FL9: Atom's own types outside the closed 5-URN `type/atom.file*` allowlist mark none and inherit none.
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

/** SR5: effective search paths of every type currently under `types`. */
export function allTypeSearchPathsSqlite(host: SqliteWordsHost): Map<string, SearchPath[]> {
  const result = new Map<string, SearchPath[]>();
  const types = host.placeByUrn.get("types");
  if (!types) return result;
  const rawByName = new Map<string, { urn: string | null; doc: JsonObject }>();
  let after = "";
  for (;;) {
    const batch = host.q.typeChildren.all(types.id, after, PAGE_LIMIT);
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

/** SR5: types whose current effective search-path fingerprint differs from `type_search`. */
export function pendingSweepTypesSqlite(host: SqliteWordsHost): { type: string; paths: SearchPath[]; fingerprint: string }[] {
  const current = allTypeSearchPathsSqlite(host);
  const stored = new Map<string, string>();
  let after = "";
  for (;;) {
    const batch = host.q.typeSearchList.all(after, PAGE_LIMIT);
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
    const kept = stored.get(name) ?? "";
    if (fp !== kept) pending.push({ type: name, paths, fingerprint: fp });
  }
  return pending;
}

/**
 * SC12, SC13, SR10. The indexes of names and text as the store keeps them, for the folders kept
 * out and the current folding/accent-stripping fingerprint: built anew, holding the store, where
 * never built (an upgraded store) or built for other folders or another folding.
 */
export function settleNamesSqlite(host: SqliteWordsHost, said: readonly string[] | undefined): void {
  const stored = (): SqliteNameIndex | null => {
    const row = host.db.prepare<{ value: string }, []>(host.stmts.nameIndex).get();
    return row ? (JSON.parse(row.value) as SqliteNameIndex) : null;
  };
  const foldersOf = (now: SqliteNameIndex | string[] | null): string[] | undefined => (Array.isArray(now) ? now : now?.folders);
  const want = (now: SqliteNameIndex | null): SqliteNameIndex => ({ folders: said === undefined ? (foldersOf(now) ?? []) : [...new Set(said)].sort(), fold: FOLDING });
  const same = (a: SqliteNameIndex | null, b: SqliteNameIndex) => a !== null && JSON.stringify(a.folders) === JSON.stringify(b.folders) && a.fold === b.fold;
  const before = stored();
  host.setUnindexed(want(before).folders);
  if (same(before, want(before))) return;
  host.db
    .transaction(() => {
      const now = stored();
      const next = want(now);
      host.setUnindexed(next.folders);
      if (same(now, next)) return;
      rebuildSearchIndexesSqlite(host, next.folders);
    })
    .immediate();
}

/** SC12, SR5, CL6: clears and rebuilds all derived search tables inside the current write transaction. */
export function rebuildSearchIndexesSqlite(host: SqliteWordsHost, folders: readonly string[]): void {
  const next: SqliteNameIndex = { folders: [...new Set(folders)].sort(), fold: FOLDING };
  host.setUnindexed(next.folders);
  host.setListRead({ text: null, list: next.folders });
  host.db.prepare(host.stmts.setNameIndex).run(JSON.stringify(next));
  host.db.run("delete from name_key");
  host.db.run("delete from name_del");
  // The whole full-text tables at once: a row at a time, a million take seconds.
  host.db.run("insert into name_text (name_text) values ('delete-all')");
  host.db.run("delete from name_row");
  host.db.run("insert into atom_text (atom_text) values ('delete-all')");
  host.db.run("delete from atom_text_row");
  host.db.run("delete from type_search");
  host.db.run("delete from atom_tag where source = 'frontmatter'");

  const pathsByType = allTypeSearchPathsSqlite(host);
  for (const [typeName, paths] of pathsByType) {
    const fp = fingerprintOfPaths(paths);
    if (fp !== "") host.q.typeSearchPut.run(typeName, fp);
  }

  const tagPut = host.db.prepare<unknown, [string, string, string]>(
    "insert or replace into atom_tag (atom_id, tag_key, display, source) values (?1, ?2, ?3, 'frontmatter')",
  );
  const ws: SqliteWriteOps = { textOps: [], bodyOps: [] };
  // SR5: build the word table in oldest-first order so the last written stays the last changed.
  for (const row of host.db
    .query<{ id: string; path: string; name: string; type: string; doc: string; urn: string | null }, []>(
      "select id, path, name, type, doc, urn from atom order by updated_at asc, id asc",
    )
    .iterate()) {
    if (!isIndexedSqlite(host, row.path, row.urn)) continue;
    indexNameSqlite(host, ws, row.id, row.name);
    const paths = pathsByType.get(row.type);
    const isMd = row.type === "atom.file.markdown" || Boolean(paths?.some(p => p.kind === "fields"));
    let parsedDoc: JsonObject | null = null;
    if (paths && paths.length > 0) {
      parsedDoc = JSON.parse(row.doc) as JsonObject;
      const body = strip(extractText(parsedDoc, paths));
      if (body.length > 0) {
        const put = host.q.atomTextPut.run(body) as { lastInsertRowid: number | bigint };
        host.q.atomTextRowPut.run(row.id, Number(put.lastInsertRowid));
      }
    }
    if (isMd && row.doc.includes('"tags"')) {
      const docForTags = parsedDoc ?? (JSON.parse(row.doc) as JsonObject);
      for (const tag of extractFrontmatterTags(docForTags)) {
        tagPut.run(row.id, tag.tag_key, tag.display);
      }
    }
  }
  writeTextsSqlite(host, ws);
  ws.bodyOps.length = 0;
}

/**
 * SR5: runs one bounded sweep batch (<= 1,000 atoms, <= 4 MiB of text, <= 64 MiB of docs read
 * before the write transaction begins, oldest first). Skips atoms whose revision changed, that
 * were removed, retyped, or moved below a secret folder between read and write. Updates
 * `type_search` with the fingerprint the text was read with once the type's end is reached.
 */
export async function sweepBatchSqlite(
  host: SqliteWordsHost,
  cursor: { get: () => SqliteSweepCursor | null; set: (next: SqliteSweepCursor | null) => void },
  ops: {
    readOp: <T>(fn: () => T) => Promise<T>;
    writeOp: <T>(fn: (ws: unknown) => T) => Promise<T>;
    sweepPending: () => Promise<string[]>;
    onSwept?: (items: readonly { id: Id; updatedAt: number }[], ws?: unknown) => void;
  },
  options?: { beforeWrite?: () => void | Promise<void> },
): Promise<{ type: string | null; swept: number; more: boolean }> {
  // Phase 1: read candidate batch and prepare folded/stripped text outside any write lock.
  const plan = await ops.readOp(() => {
    const pending = pendingSweepTypesSqlite(host);
    if (pending.length === 0) {
      cursor.set(null);
      return null;
    }
    const prev = cursor.get();
    // Continue the type we already have a cursor for if it is still pending with the same fingerprint.
    const chosen =
      prev !== null
        ? pending.find(entry => entry.type === prev.type && entry.fingerprint === prev.fingerprint) ?? pending[0]!
        : pending[0]!;
    const active =
      prev === null || prev.type !== chosen.type || prev.fingerprint !== chosen.fingerprint
        ? { type: chosen.type, fingerprint: chosen.fingerprint, updated_at: "", id: "" }
        : prev;
    cursor.set(active);

    const isMarkdownType = chosen.type === "atom.file.markdown" || chosen.paths.some(p => p.kind === "fields");
    const prepared: { id: string; revision: number; folded: string; tags: ParsedTag[]; updatedAt: number }[] = [];
    let scanned = 0;
    let docBytes = 0;
    let textBytes = 0;
    let lastAt = active.updated_at;
    let lastId = active.id;
    let reachedEnd = true;

    // Stream rows with `.iterate()` so SQLite stops as soon as 1,000 atoms, 64 MiB of docs, or 4 MiB of text is reached.
    for (const row of host.q.sweepSlice.iterate(chosen.type, active.updated_at, active.id, SWEEP_ATOMS_LIMIT + 1)) {
      if (scanned >= SWEEP_ATOMS_LIMIT) {
        reachedEnd = false;
        break;
      }
      const docSize = Buffer.byteLength(row.doc, "utf8");
      if (scanned > 0 && docBytes + docSize > SWEEP_DOC_BYTES) {
        reachedEnd = false;
        break;
      }
      const indexedNow = isIndexedSqlite(host, row.path, row.urn);
      if (!indexedNow) {
        // SR12: never queue secret-folder rows into `prepared` (if the folder is un-secreted before Phase 2,
        // `update()` indexes its real text without bumping revision, and Phase 2 must not overwrite it with empty text).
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
      prepared.push({ id: row.id, revision: row.revision, folded, tags, updatedAt: Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0 });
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

  // Phase 2: short immediate write transaction applying only unchanged, still-indexed atoms.
  let swept = 0;
  await ops.writeOp(ws => {
    const tagDel = host.db.prepare<unknown, [string]>("delete from atom_tag where atom_id = ?1 and source = 'frontmatter'");
    const tagPut = host.db.prepare<unknown, [string, string, string]>(
      "insert or replace into atom_tag (atom_id, tag_key, display, source) values (?1, ?2, ?3, 'frontmatter')",
    );
    const accepted: { id: Id; updatedAt: number }[] = [];
    for (const item of plan.prepared) {
      const now = host.q.sweepCheck.get(item.id);
      if (!now || now.revision !== item.revision || now.type !== plan.type || !isIndexedSqlite(host, now.path, now.urn)) continue;
      const existing = host.q.atomTextRowOf.get(item.id);
      if (existing) {
        host.q.atomTextDrop.run(existing.row);
        host.q.atomTextRowDrop.run(item.id);
      }
      if (item.folded.length > 0) {
        const put = host.q.atomTextPut.run(item.folded) as { lastInsertRowid: number | bigint };
        host.q.atomTextRowPut.run(item.id, Number(put.lastInsertRowid));
      }
      tagDel.run(item.id);
      if (plan.isMarkdownType) {
        for (const tag of item.tags) tagPut.run(item.id, tag.tag_key, tag.display);
      }
      accepted.push({ id: item.id, updatedAt: item.updatedAt });
      swept++;
    }
    if (accepted.length > 0 && ops.onSwept) ops.onSwept(accepted, ws);
    if (plan.reachedEnd) {
      // Record the exact fingerprint the swept text was read with: if the type changed again
      // while this sweep ran, the stored fingerprint will differ from the new one and trigger another sweep.
      if (plan.fingerprint === "") host.q.typeSearchDrop.run(plan.type);
      else host.q.typeSearchPut.run(plan.type, plan.fingerprint);
    }
  });

  // Advance/clear cursor only after Phase 2's transaction has committed cleanly.
  cursor.set(plan.reachedEnd ? null : { type: plan.type, fingerprint: plan.fingerprint, updated_at: plan.lastAt, id: plan.lastId });

  const more = !plan.reachedEnd || plan.otherPending || (await ops.sweepPending()).length > 0;
  return { type: plan.type, swept, more };
}

/** SR5: sweeps all pending types in bounded transactions, yielding between each so other requests run. */
export async function sweepSqlite(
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
