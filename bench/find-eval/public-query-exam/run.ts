// SM17: deterministic offline runner for the public-docs query exam.
// Loads the frozen 16 public docs + precomputed `vectors.bin` into an in-memory SQLite Kernel
// and executes every query through the real `runQuery` code path (zero network, zero model in CI).

import fs from "node:fs";
import path from "node:path";
import type { Id } from "../../../contract/model";
import { snapshotOf } from "../../../contract/snapshot";
import seedText from "../../../seed/system.yaml" with { type: "text" };
import { Kernel } from "../../../src/kernel/kernel";
import { cutPassages, PASSAGE_MAX_CP, PASSAGE_TEXT_BYTES_MAX, QUERIES_MAX_PER_ATOM } from "../../../src/kernel/passages";
import { cutUtf8, projectFieldsText } from "../../../src/kernel/text";
import { cosineSimilarity, quantizeInt8, unpackQuantizedVec } from "../../../src/kernel/vec/quantize";
import type { VecModelState, VecRowInput } from "../../../src/kernel/vec-store";
import { prepareFileDoc } from "../../../src/server/files/prepare";
import { runQuery } from "../../../src/server/search/query";
import { loadSeedFresh } from "../../../src/server/seed/upgrade";
import type { VecRuntime } from "../../../src/server/vec/runtime";
import {
  decodeVectorsFixture,
  slicePackedRecord,
  type ExamDocRecord,
  type ExamMetaEntry,
  type ExamQueryRecord,
} from "./format";

const HERE = import.meta.dir;
const DOCS_PATH = path.join(HERE, "docs.json");
const QUERIES_PATH = path.join(HERE, "queries.json");
const VECTORS_PATH = path.join(HERE, "vectors.bin");

export interface PublicExamRegisterSummary {
  readonly n: number;
  readonly first: number | null;
  readonly top3: number | null;
  readonly top5: number | null;
  readonly nothing_sure: number;
  readonly cw_top1: number;
  readonly any_cw: number;
}

export interface PublicExamQueryResult {
  readonly id: string;
  readonly register: string;
  readonly answerable: boolean;
  readonly rank: number | null;
  readonly top1_sure: string | null;
  readonly top1_head: boolean;
  readonly nothing_sure: boolean;
  readonly cw_top1: boolean;
  readonly any_cw: boolean;
  readonly distinct_notes: number;
  readonly head_slots: number;
}

export interface PublicExamReport {
  readonly model_id: string;
  readonly dim: number;
  readonly corpus_commit: string;
  readonly doc_sha256: string;
  readonly query_limit: number;
  readonly registers: Readonly<Record<string, PublicExamRegisterSummary>>;
  readonly answerable: PublicExamRegisterSummary;
  readonly unanswerable: PublicExamRegisterSummary;
  readonly weakest_register: { readonly register: string; readonly first: number; readonly top3: number; readonly top5: number };
  readonly distinct_mean: number;
  readonly head_slots: number;
  readonly total_slots: number;
  readonly head_at_rank1: number;
  readonly results: readonly PublicExamQueryResult[];
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error("Invalid hex digest");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function trimWholeParagraphs(text: string, maxCp = PASSAGE_MAX_CP): string {
  if ([...text].length <= maxCp) return text;
  const paras = text.split(/\n{2,}/);
  const kept: string[] = [];
  let cpUsed = 0;
  for (const para of paras) {
    const addCp = [...para].length + (kept.length > 0 ? 2 : 0);
    if (cpUsed + addCp > maxCp) break;
    kept.push(para);
    cpUsed += addCp;
  }
  if (kept.length > 0) return kept.join("\n\n");
  return [...text].slice(0, maxCp).join("");
}

export async function loadFrozenPublicExam() {
  const docsFile = JSON.parse(fs.readFileSync(DOCS_PATH, "utf8")) as { corpus_commit: string; docs: ExamDocRecord[] };
  const queriesFile = JSON.parse(fs.readFileSync(QUERIES_PATH, "utf8")) as { questions: ExamQueryRecord[] };
  const rawBin = new Uint8Array(fs.readFileSync(VECTORS_PATH));
  const fixture = decodeVectorsFixture(rawBin);
  return { docsFile, queriesFile, fixture };
}

export async function runPublicQueryExam(opts: { readonly maxQueries?: number; readonly limit?: number } = {}): Promise<PublicExamReport> {
  const maxQueries = opts.maxQueries ?? QUERIES_MAX_PER_ATOM;
  const limit = opts.limit ?? 5;
  const { docsFile, queriesFile, fixture } = await loadFrozenPublicExam();
  const { manifest } = fixture;

  const kernel = await Kernel.open(":memory:");
  try {
    const seed = snapshotOf(seedText as unknown as string, "seed/system.yaml");
    await loadSeedFresh(kernel, seed, { info() {}, error() {} });
    const rootId = (await kernel.byUrn("user/root"))!.id;
    const userdirs = (await kernel.byUrn("userdirs"))!;
    const ownerFolder = await kernel.create({ parent_id: userdirs.id, doc: { name: "public-exam", type: "atom.folder" } }, rootId);

    const idByRel = new Map<string, Id>();
    const relById = new Map<Id, string>();
    const fieldsPassagesById = new Map<Id, Set<string>>();
    const bodyPassagesById = new Map<Id, Set<string>>();
    const docIds: Id[] = [];
    for (let i = 0; i < docsFile.docs.length; i++) {
      const d = docsFile.docs[i]!;
      const doc = prepareFileDoc("markdown", { name: d.name, type: "atom.file.markdown", text: d.text }, null);
      const atom = await kernel.create({ parent_id: ownerFolder.id, doc });
      idByRel.set(d.rel, atom.id);
      relById.set(atom.id, d.rel);
      docIds.push(atom.id);

      const fieldsText = cutUtf8(projectFieldsText(doc.fields), PASSAGE_TEXT_BYTES_MAX);
      const fieldsSet = new Set<string>();
      if (fieldsText.length > 0) {
        const fCut = cutPassages(fieldsText, { markdown: false, maxBytes: PASSAGE_TEXT_BYTES_MAX });
        for (const p of fCut.passages) fieldsSet.add(trimWholeParagraphs(p.text));
      }
      const bodyText = cutUtf8(d.text, PASSAGE_TEXT_BYTES_MAX);
      const bodySet = new Set<string>();
      if (bodyText.length > 0) {
        const bCut = cutPassages(bodyText, { markdown: true, maxBytes: PASSAGE_TEXT_BYTES_MAX });
        for (const p of bCut.passages) bodySet.add(trimWholeParagraphs(p.text));
      }
      fieldsPassagesById.set(atom.id, fieldsSet);
      bodyPassagesById.set(atom.id, bodySet);
    }
    const isFrontmatterHead = (atomId: Id, heading: string, text: string): boolean => {
      if (heading !== "") return false;
      const fieldsSet = fieldsPassagesById.get(atomId);
      const bodySet = bodyPassagesById.get(atomId);
      return Boolean(fieldsSet?.has(text) && !bodySet?.has(text));
    };

    const probePacked = slicePackedRecord(fixture, manifest.probe_vec_index);
    const probeUnpacked = unpackQuantizedVec(probePacked, manifest.dim)!;
    const probeVec = Array.from(probeUnpacked.values, v => v * probeUnpacked.scale);

    const modelState: VecModelState = {
      model_id: manifest.model_id,
      dim: manifest.dim,
      quant: "int8",
      prefix_id: manifest.prefix_id,
      digest: null,
      probe_vec: probeVec,
      sure_high: manifest.calibration.calibrated ? manifest.calibration.sureHigh : null,
      sure_mid: manifest.calibration.calibrated ? manifest.calibration.sureMid : null,
      sure_margin_floor: null,
      sure_margin_gap: null,
      door_mid: manifest.calibration.calibrated ? (manifest.calibration.doorMid ?? null) : null,
      door_spread: manifest.calibration.calibrated ? (manifest.calibration.doorSpread ?? null) : null,
      calibrated: manifest.calibration.calibrated,
    };
    await kernel.vecSetModel(modelState);
    const gen = (await kernel.reading(tx => tx.vecMeta())).gen;

    // Drain backfill cursor so all 16 created docs enter `vec_queue` and `catching_up` clears.
    while (!(await kernel.vecAdvanceBackfill()).done) {}

    // Group fixture entries by docIdx and keep up to `maxQueries` door rows per doc.
    const byDoc = new Map<number, Array<{ idx: number; entry: ExamMetaEntry }>>();
    manifest.entries.forEach((entry, idx) => {
      const list = byDoc.get(entry.docIdx) ?? [];
      list.push({ idx, entry });
      byDoc.set(entry.docIdx, list);
    });

    const seqByAtom = new Map<Id, number>();
    const vecIndex: Array<{ atomId: Id; seq: number; chunkIdx: number; kind: "passage" | "question"; vec: ReturnType<typeof unpackQuantizedVec> }> = [];
    const claimed = await kernel.vecClaimQueue({ nowMs: Date.now() + 60_000, quietMs: 0, leaseMs: 30_000, limit: 100 });
    const tokenByAtom = new Map(claimed.map(c => [c.atomId, c.token]));
    for (let docIdx = 0; docIdx < docIds.length; docIdx++) {
      const atomId = docIds[docIdx]!;
      const token = tokenByAtom.get(atomId);
      if (!token) throw new Error(`Atom ${atomId} missing from vec_queue`);
      const docEntries = (byDoc.get(docIdx) ?? []).filter(e => e.entry.kind !== "question" || e.entry.chunkIdx < maxQueries);
      const rows: VecRowInput[] = docEntries.map((e, chunkNo) => {
        const packed = slicePackedRecord(fixture, e.idx);
        const unpacked = unpackQuantizedVec(packed, manifest.dim);
        vecIndex.push({ atomId, seq: 0, chunkIdx: chunkNo, kind: e.entry.kind, vec: unpacked });
        return {
          chunkNo,
          kind: e.entry.kind,
          pathKey: e.entry.pathKey,
          startU16: e.entry.startU16,
          endU16: e.entry.endU16,
          headingU16: e.entry.headingU16,
          vec: packed,
          contentHash: hexToBytes(e.entry.contentHashHex),
          inputHash: hexToBytes(e.entry.inputHashHex),
        };
      });
      const wr = await kernel.vecWriteAtom({ atomId, gen, token, rows });
      if (!wr.ok) throw new Error(`vecWriteAtom failed for ${docsFile.docs[docIdx]!.rel}: ${wr.reason}`);
      const st = (await kernel.reading(tx => tx.vecStateByAtomIds([atomId]))).get(atomId);
      seqByAtom.set(atomId, st?.seq ?? 0);
    }
    for (const v of vecIndex) v.seq = seqByAtom.get(v.atomId) ?? 0;

    // Lookup map from trimmed query text -> precomputed Int8 query vector.
    const queryVecMap = new Map<string, { values: Int8Array; scale: number }>();
    manifest.query_texts.forEach((qt, i) => {
      const packed = slicePackedRecord(fixture, manifest.entry_count + i);
      const unpacked = unpackQuantizedVec(packed, manifest.dim)!;
      queryVecMap.set(qt, { values: unpacked.values, scale: unpacked.scale });
    });

    const fakeVec: VecRuntime = {
      filler: {} as VecRuntime["filler"],
      sync: {} as VecRuntime["sync"],
      queue: {} as VecRuntime["queue"],
      start() {},
      notifyModelChanged() {},
      retryNow() {},
      async publicStatus() { return { enabled: true, disclosure: "local_ollama" }; },
      async adminStatus() { throw new Error("unused"); },
      async embedQuestion(req) {
        const qv = queryVecMap.get(req.question.trim());
        if (!qv) throw new Error(`Missing precomputed query vector for: ${req.question}`);
        return {
          ok: true,
          gen,
          modelId: modelState.model_id,
          qVec: qv,
          calibrated: modelState.calibrated,
          sureHigh: modelState.sure_high,
          sureMid: modelState.sure_mid,
          sureMarginFloor: modelState.sure_margin_floor ?? null,
          sureMarginGap: modelState.sure_margin_gap ?? null,
          doorMid: modelState.door_mid ?? null,
          doorSpread: modelState.door_spread ?? null,
          vectorScan: "TypeScript",
        };
      },
      async syncAndScan(qVec, expectedGen, scanLimit, allowedAtomIds) {
        if (expectedGen !== gen) return { ok: false, meaning: "unavailable" as const, gen };
        const hits: Array<{
          gen: number;
          atomId: Id;
          seq: number;
          chunkIdx: number;
          kind: "passage" | "question";
          score: number;
          segmentIndex: number;
          slotIndex: number;
        }> = [];
        for (let slotIndex = 0; slotIndex < vecIndex.length; slotIndex++) {
          const row = vecIndex[slotIndex]!;
          if (allowedAtomIds && !allowedAtomIds.has(row.atomId)) continue;
          if (!row.vec) continue;
          let dot = 0;
          for (let i = 0; i < qVec.values.length; i++) dot += qVec.values[i]! * row.vec.values[i]!;
          const score = dot * qVec.scale * row.vec.scale;
          hits.push({
            gen,
            atomId: row.atomId,
            seq: row.seq,
            chunkIdx: row.chunkIdx,
            kind: row.kind,
            score,
            segmentIndex: 0,
            slotIndex,
          });
        }
        hits.sort((a, b) => b.score - a.score);
        let lastSeq = 0;
        for (const s of seqByAtom.values()) if (s > lastSeq) lastSeq = s;
        return { ok: true, gen, hits: hits.slice(0, scanLimit), lastSeq };
      },
      async searchMeaning() { throw new Error("unused"); },
      scannerBackend() { return null; },
      async stop() {},
    };

    const isSure = (s: string) => s === "middling" || s === "high";
    const results: PublicExamQueryResult[] = [];
    for (const q of queriesFile.questions) {
      const outcome = await runQuery(
        kernel,
        fakeVec,
        { user: rootId, how: "session", session: "exam" },
        { query: q.query, limit, under: ownerFolder.id, excludeSignIn: false },
      );
      const expectSet = new Set(q.expect_docs);
      const passages = outcome.passages;
      const expRank = passages.findIndex(p => expectSet.has(relById.get(p.id) ?? ""));
      const p1 = passages[0];
      const p1Expected = p1 ? expectSet.has(relById.get(p1.id) ?? "") : false;
      const distinctNotes = new Set(passages.map(p => p.id)).size;
      const headSlots = passages.filter(p => isFrontmatterHead(p.id, p.heading, p.text)).length;
      results.push({
        id: q.id,
        register: q.register,
        answerable: q.expect_answerable,
        rank: expRank >= 0 ? expRank + 1 : null,
        top1_sure: p1?.sure ?? null,
        top1_head: p1 ? isFrontmatterHead(p1.id, p1.heading, p1.text) : false,
        nothing_sure: outcome.nothing_sure,
        cw_top1: Boolean(p1 && isSure(p1.sure) && !p1Expected),
        any_cw: passages.some(p => isSure(p.sure) && !expectSet.has(relById.get(p.id) ?? "")),
        distinct_notes: distinctNotes,
        head_slots: headSlots,
      });
    }

    const summarize = (rows: readonly PublicExamQueryResult[], ans: boolean): PublicExamRegisterSummary => ({
      n: rows.length,
      first: ans ? rows.filter(r => r.rank === 1).length : null,
      top3: ans ? rows.filter(r => r.rank !== null && r.rank <= 3).length : null,
      top5: ans ? rows.filter(r => r.rank !== null && r.rank <= 5).length : null,
      nothing_sure: rows.filter(r => r.nothing_sure).length,
      cw_top1: rows.filter(r => r.cw_top1).length,
      any_cw: rows.filter(r => r.any_cw).length,
    });

    const regs = ["question", "statement", "task", "symptom", "fragment", "keyword_trail", "verbatim_error"];
    const registers: Record<string, PublicExamRegisterSummary> = {};
    for (const reg of regs) {
      registers[reg] = summarize(results.filter(r => r.answerable && r.register === reg), true);
    }
    const weakest = regs
      .map(reg => ({ register: reg, first: registers[reg]!.first!, top3: registers[reg]!.top3!, top5: registers[reg]!.top5! }))
      .sort((a, b) => a.first - b.first || a.top3 - b.top3 || a.top5 - b.top5)[0]!;

    const headSlots = results.reduce((s, r) => s + r.head_slots, 0);
    const headAt1 = results.filter(r => r.top1_head).length;
    const distinctMean = Number((results.reduce((s, r) => s + r.distinct_notes, 0) / results.length).toFixed(2));

    const probeSelf = cosineSimilarity(probeVec, probeVec);
    if (!Number.isFinite(probeSelf) || probeSelf < 0.99) {
      throw new Error(`Probe vector self-similarity failed: ${probeSelf}`);
    }

    return {
      model_id: manifest.model_id,
      dim: manifest.dim,
      corpus_commit: docsFile.corpus_commit,
      doc_sha256: manifest.doc_sha256,
      query_limit: maxQueries,
      registers,
      answerable: summarize(results.filter(r => r.answerable), true),
      unanswerable: summarize(results.filter(r => !r.answerable), false),
      weakest_register: weakest,
      distinct_mean: distinctMean,
      head_slots: headSlots,
      total_slots: results.length * limit,
      head_at_rank1: headAt1,
      results,
    };
  } finally {
    await kernel.close();
  }
}

if (import.meta.main) {
  const report = await runPublicQueryExam();
  console.log(JSON.stringify(report, null, 2));
}
