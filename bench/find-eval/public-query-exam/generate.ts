// SM17: regenerates the frozen public `.justai/expert/` snapshot (`docs.json`) and quantized
// `Int8 + float32 scale` fixture (`vectors.bin`) for the offline CI query exam.
// Usage:
//   bun bench/find-eval/public-query-exam/generate.ts [--from-repo] [--ollama http://127.0.0.1:11434] [--model embeddinggemma-2:latest]
// Zero private notes or credentials are ever read or written.

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cutPassages, PASSAGE_TEXT_BYTES_MAX } from "../../../src/kernel/passages";
import { cutUtf8, projectFieldsText } from "../../../src/kernel/text";
import { CALIBRATION_PAIRS, computeCalibrationFromVectors } from "../../../src/kernel/vec/calibration";
import { buildEmbeddedInput, computePrefixId, sha256Bytes } from "../../../src/kernel/vec/filler";
import { applyModelPrefix, PROBE_SENTENCE, resolveModelSpec } from "../../../src/kernel/vec/models";
import { packQuantizedVec, quantizeInt8 } from "../../../src/kernel/vec/quantize";
import { prepareFileDoc } from "../../../src/server/files/prepare";
import {
  encodeVectorsFixture,
  type ExamDocRecord,
  type ExamManifest,
  type ExamMetaEntry,
  type ExamQueryRecord,
} from "./format";

const HERE = import.meta.dir;
const bytesToHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const REPO_ROOT = path.resolve(HERE, "../../..");
const DOCS_PATH = path.join(HERE, "docs.json");
const QUERIES_PATH = path.join(HERE, "queries.json");
const VECTORS_PATH = path.join(HERE, "vectors.bin");

const args = process.argv.slice(2);
const fromRepo = args.includes("--from-repo");
const optValue = (flag: string, fallback: string): string => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1]! : fallback;
};
const ollamaUrl = optValue("--ollama", "http://127.0.0.1:11434").replace(/\/+$/, "");
const model = optValue("--model", "embeddinggemma-2:latest");
const resolved = resolveModelSpec(model);

const queriesFile = JSON.parse(fs.readFileSync(QUERIES_PATH, "utf8")) as {
  corpus_commit?: string;
  questions: ExamQueryRecord[];
};

let docs: ExamDocRecord[];
let corpusCommit = queriesFile.corpus_commit ?? "unknown";
if (fromRepo) {
  const expertRoot = fs.realpathSync(path.join(REPO_ROOT, ".justai/expert"));
  const relSet = [...new Set(queriesFile.questions.flatMap(q => q.expect_docs))].sort();
  docs = relSet.map(rel => {
    if (
      !rel.startsWith(".justai/expert/") ||
      path.isAbsolute(rel) ||
      rel.includes("\\") ||
      rel.includes("\0") ||
      rel.split("/").includes("..")
    ) {
      throw new Error(`Refusing non-public doc path: ${rel}`);
    }
    const full = fs.realpathSync(path.resolve(REPO_ROOT, rel));
    if (!full.startsWith(expertRoot + path.sep)) {
      throw new Error(`Refusing doc path outside .justai/expert/: ${rel}`);
    }
    return {
      rel,
      name: path.basename(rel),
      text: fs.readFileSync(full, "utf8"),
    };
  });
  corpusCommit = execSync("git rev-parse --short HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  fs.writeFileSync(DOCS_PATH, JSON.stringify({ corpus_commit: corpusCommit, docs }, null, 2) + "\n");
  console.log(`Snapshot ${docs.length} public docs @ ${corpusCommit} -> ${DOCS_PATH}`);
} else {
  const saved = JSON.parse(fs.readFileSync(DOCS_PATH, "utf8")) as { corpus_commit: string; docs: ExamDocRecord[] };
  corpusCommit = saved.corpus_commit;
  docs = saved.docs;
}

const docsDigestHex = bytesToHex(sha256Bytes(JSON.stringify(docs)));

async function embedBatch(texts: string[], batchSize = 32): Promise<Float32Array[]> {
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const slice = texts.slice(i, i + batchSize);
    const res = await fetch(`${ollamaUrl}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: slice }),
    });
    if (!res.ok) throw new Error(`Ollama /api/embed HTTP ${res.status}: ${await res.text()}`);
    const json = (await res.json()) as { embeddings: number[][] };
    if (!Array.isArray(json.embeddings) || json.embeddings.length !== slice.length) {
      throw new Error(`Unexpected embedding batch length: got ${json.embeddings?.length}, expected ${slice.length}`);
    }
    for (const v of json.embeddings) out.push(Float32Array.from(v));
  }
  return out;
}

// 1. Cut every frozen doc identically to Filler/Ask (fields + body passages + up to 256 door rows).
const entries: ExamMetaEntry[] = [];
const entryTexts: string[] = [];
for (let docIdx = 0; docIdx < docs.length; docIdx++) {
  const d = docs[docIdx]!;
  const prepared = prepareFileDoc("markdown", { name: d.name, type: "atom.file.markdown", text: d.text }, null);
  let remainingBytes = PASSAGE_TEXT_BYTES_MAX;

  // Synthetic `fields` path (matches `searchPathsOfTypeAtom` prepending `fields` for markdown).
  const rawFields = prepared.fields;
  const fieldText = projectFieldsText(rawFields);
  if (fieldText.length > 0 && remainingBytes > 0) {
    const boundedFields = cutUtf8(fieldText, remainingBytes);
    remainingBytes -= Buffer.byteLength(boundedFields, "utf8");
    if (remainingBytes > 0) remainingBytes -= 2;
    const fCut = cutPassages(boundedFields, { markdown: false, maxBytes: PASSAGE_TEXT_BYTES_MAX });
    fCut.passages.forEach((p, chunkIdx) => {
      const embeddedInput = buildEmbeddedInput({
        atomName: d.name,
        heading: p.heading,
        text: p.text,
        docPrefix: resolved.docPrefix,
      });
      entries.push({
        docIdx,
        pathKey: "fields",
        kind: "passage",
        chunkIdx,
        startU16: p.startU16,
        endU16: p.endU16,
        headingU16: p.headingU16,
        contentHashHex: bytesToHex(p.contentHash),
        inputHashHex: bytesToHex(sha256Bytes(embeddedInput)),
      });
      entryTexts.push(embeddedInput);
    });
  }

  // Body `text` path (markdown: true, maxQueries: 256 so future query-cap increases can reuse the same fixture without regeneration).
  if (remainingBytes > 0) {
    const boundedBody = cutUtf8(d.text, remainingBytes);
    const tCut = cutPassages(boundedBody, { markdown: true, maxBytes: PASSAGE_TEXT_BYTES_MAX, maxQueries: 256 });
    tCut.questions.forEach((q, chunkIdx) => {
      const embeddedInput = buildEmbeddedInput({
        atomName: d.name,
        heading: "",
        text: q.text,
        docPrefix: resolved.docPrefix,
      });
      entries.push({
        docIdx,
        pathKey: "text",
        kind: "question",
        chunkIdx,
        startU16: q.startU16,
        endU16: q.endU16,
        headingU16: -1,
        contentHashHex: bytesToHex(q.contentHash),
        inputHashHex: bytesToHex(sha256Bytes(embeddedInput)),
      });
      entryTexts.push(embeddedInput);
    });
    tCut.passages.forEach((p, chunkIdx) => {
      const embeddedInput = buildEmbeddedInput({
        atomName: d.name,
        heading: p.heading,
        text: p.text,
        docPrefix: resolved.docPrefix,
      });
      entries.push({
        docIdx,
        pathKey: "text",
        kind: "passage",
        chunkIdx,
        startU16: p.startU16,
        endU16: p.endU16,
        headingU16: p.headingU16,
        contentHashHex: bytesToHex(p.contentHash),
        inputHashHex: bytesToHex(sha256Bytes(embeddedInput)),
      });
      entryTexts.push(embeddedInput);
    });
  }
}

console.log(`Embedding ${entryTexts.length} entries, ${queriesFile.questions.length} queries, calibration pairs, and probe via ${model}...`);
const calQ = await embedBatch(CALIBRATION_PAIRS.map(([q]) => applyModelPrefix(resolved, "query", q)));
const calD = await embedBatch(CALIBRATION_PAIRS.map(([, p]) => applyModelPrefix(resolved, "document", p)));
const calLevels = computeCalibrationFromVectors(calQ, calD);
const [probeVec] = await embedBatch([PROBE_SENTENCE]);
const queryTexts = queriesFile.questions.map(q => q.query.trim());
const queryVecs = await embedBatch(queryTexts.map(q => applyModelPrefix(resolved, "query", q)));
const entryVecs = await embedBatch(entryTexts);

const dim = probeVec!.length;
const packed: Uint8Array[] = [];
for (const v of entryVecs) packed.push(packQuantizedVec(quantizeInt8(v)));
for (const v of queryVecs) packed.push(packQuantizedVec(quantizeInt8(v)));
packed.push(packQuantizedVec(quantizeInt8(probeVec!)));

const manifest: ExamManifest = {
  version: 1,
  model_id: model,
  dim,
  prefix_id: computePrefixId(resolved),
  corpus_commit: corpusCommit,
  doc_sha256: docsDigestHex,
  query_count: queryTexts.length,
  entry_count: entries.length,
  record_bytes: dim + 4,
  calibration: {
    calibrated: calLevels.calibrated,
    sureHigh: calLevels.sureHigh,
    sureMid: calLevels.sureMid,
    matchMedian: calLevels.matchMedian,
    wrongMedian: calLevels.wrongMedian,
    wrongP99: calLevels.wrongP99,
  },
  probe_vec_index: entries.length + queryTexts.length,
  query_texts: queryTexts,
  entries,
};

const blob = encodeVectorsFixture(manifest, packed);
fs.writeFileSync(VECTORS_PATH, blob);
console.log(
  `Wrote ${VECTORS_PATH} (${(blob.byteLength / 1024).toFixed(1)} KB; dim=${dim}, entries=${entries.length}, queries=${queryTexts.length}, cal high=${calLevels.sureHigh.toFixed(4)} mid=${calLevels.sureMid.toFixed(4)})`,
);
