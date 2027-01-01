// SM17: compact binary format for the offline public-docs query exam (`vectors.bin`).
// Layout: "AVQE\x01" (5 bytes) | uint32 LE manifestLen | UTF-8 JSON manifest | packed Int8+f32 records.
// Zero private text, zero external dependencies.

export const AVQE_MAGIC = new Uint8Array([0x41, 0x56, 0x51, 0x45, 0x01]);

export interface ExamDocRecord {
  readonly rel: string;
  readonly name: string;
  readonly text: string;
}

export interface ExamQueryRecord {
  readonly id: string;
  readonly bucket: string;
  readonly register: string;
  readonly query: string;
  readonly expect_docs: readonly string[];
  readonly expect_answerable: boolean;
  readonly expect_anchors?: readonly string[];
}

export interface ExamMetaEntry {
  readonly docIdx: number;
  readonly pathKey: "fields" | "text";
  readonly kind: "passage" | "question";
  readonly chunkIdx: number; // per-(doc, pathKey, kind) 0-based order matching extractAtomChunks/cutPassages
  readonly startU16: number;
  readonly endU16: number;
  readonly headingU16: number;
  readonly contentHashHex: string;
  readonly inputHashHex: string;
}

export interface ExamCalibrationStats {
  readonly calibrated: boolean;
  readonly sureHigh: number;
  readonly sureMid: number;
  readonly doorMid?: number | null;
  readonly doorSpread?: number | null;
  readonly matchMedian: number;
  readonly wrongMedian: number;
  readonly wrongP99: number;
}

export interface ExamManifest {
  readonly version: 1;
  readonly model_id: string;
  readonly dim: number;
  readonly prefix_id: string;
  readonly corpus_commit: string;
  readonly doc_sha256: string;
  readonly query_count: number;
  readonly entry_count: number;
  readonly record_bytes: number;
  readonly calibration: ExamCalibrationStats;
  readonly probe_vec_index: number;
  readonly query_texts: readonly string[];
  readonly entries: readonly ExamMetaEntry[];
}

export interface LoadedVectorsFixture {
  readonly manifest: ExamManifest;
  readonly recordsOffset: number;
  readonly raw: Uint8Array;
}

export function encodeVectorsFixture(manifest: ExamManifest, packedRecords: readonly Uint8Array[]): Uint8Array {
  const expectedRecordBytes = manifest.dim + 4;
  if (manifest.record_bytes !== expectedRecordBytes) {
    throw new Error(`record_bytes mismatch: ${manifest.record_bytes} !== ${expectedRecordBytes}`);
  }
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const totalBytes = AVQE_MAGIC.byteLength + 4 + manifestBytes.byteLength + packedRecords.length * expectedRecordBytes;
  const out = new Uint8Array(totalBytes);
  out.set(AVQE_MAGIC, 0);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(AVQE_MAGIC.byteLength, manifestBytes.byteLength, true);
  out.set(manifestBytes, AVQE_MAGIC.byteLength + 4);
  let offset = AVQE_MAGIC.byteLength + 4 + manifestBytes.byteLength;
  for (const rec of packedRecords) {
    if (rec.byteLength !== expectedRecordBytes) {
      throw new Error(`packed record byteLength ${rec.byteLength} !== ${expectedRecordBytes}`);
    }
    out.set(rec, offset);
    offset += expectedRecordBytes;
  }
  return out;
}

export function decodeVectorsFixture(raw: Uint8Array): LoadedVectorsFixture {
  if (raw.byteLength < AVQE_MAGIC.byteLength + 4) {
    throw new Error("vectors.bin truncated before header");
  }
  for (let i = 0; i < AVQE_MAGIC.byteLength; i++) {
    if (raw[i] !== AVQE_MAGIC[i]) throw new Error("vectors.bin invalid magic header");
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const manifestLen = dv.getUint32(AVQE_MAGIC.byteLength, true);
  const recordsOffset = AVQE_MAGIC.byteLength + 4 + manifestLen;
  if (recordsOffset > raw.byteLength) throw new Error("vectors.bin truncated manifest");
  const manifest = JSON.parse(new TextDecoder().decode(raw.subarray(AVQE_MAGIC.byteLength + 4, recordsOffset))) as ExamManifest;
  if (manifest.version !== 1) {
    throw new Error(`vectors.bin unsupported version: ${String(manifest.version)}`);
  }
  if (!Number.isSafeInteger(manifest.dim) || manifest.dim <= 0) {
    throw new Error(`vectors.bin invalid dim: ${String(manifest.dim)}`);
  }
  if (!Number.isSafeInteger(manifest.record_bytes) || manifest.record_bytes !== manifest.dim + 4) {
    throw new Error(`vectors.bin invalid record_bytes: ${String(manifest.record_bytes)}`);
  }
  if (!Number.isSafeInteger(manifest.entry_count) || manifest.entry_count < 0) {
    throw new Error(`vectors.bin invalid entry_count: ${String(manifest.entry_count)}`);
  }
  if (!Number.isSafeInteger(manifest.query_count) || manifest.query_count < 0) {
    throw new Error(`vectors.bin invalid query_count: ${String(manifest.query_count)}`);
  }
  if (!Array.isArray(manifest.entries) || manifest.entries.length !== manifest.entry_count) {
    throw new Error("vectors.bin entries length mismatch");
  }
  if (!Array.isArray(manifest.query_texts) || manifest.query_texts.length !== manifest.query_count) {
    throw new Error("vectors.bin query_texts length mismatch");
  }
  if (manifest.probe_vec_index !== manifest.entry_count + manifest.query_count) {
    throw new Error("vectors.bin probe_vec_index mismatch");
  }
  const totalRecords = manifest.entry_count + manifest.query_count + 1; // +1 for probe_vec
  const expectedBytes = recordsOffset + totalRecords * manifest.record_bytes;
  if (!Number.isSafeInteger(expectedBytes) || raw.byteLength !== expectedBytes) {
    throw new Error(`vectors.bin size mismatch: got ${raw.byteLength}, expected ${expectedBytes}`);
  }
  return { manifest, recordsOffset, raw };
}

export function slicePackedRecord(fixture: LoadedVectorsFixture, index: number): Uint8Array {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError(`vectors.bin record index out of bounds: ${String(index)}`);
  }
  const start = fixture.recordsOffset + index * fixture.manifest.record_bytes;
  const end = start + fixture.manifest.record_bytes;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end > fixture.raw.byteLength) {
    throw new RangeError(`vectors.bin record index out of bounds: ${index}`);
  }
  return fixture.raw.slice(start, end);
}
