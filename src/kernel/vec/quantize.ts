// SM9: vector validation, symmetric per-vector Int8 scalar quantization (matching `vec-scan.ts`
// layout: signed `Int8Array` in `[-127, 127]` + `Float32` scale), compact `dim + 4` byte packing,
// and `probe_vec` cosine similarity drift checking.

/** Maximum embedding dimension accepted from any server (`SM9`). */
export const MAX_EMBED_DIM = 4_096;

/** Minimum L2 norm accepted for an embedding vector (rejects zero / degenerate outputs). */
export const ZERO_NORM_EPS = 1e-12;

/** SM9: minimum cosine similarity for `probe_vec` before triggering an index rebuild. */
export const PROBE_MIN_COSINE = 0.99;

export type VectorValidationErrorKind = "dim_mismatch" | "non_finite" | "zero_norm";

export type VectorValidationResult =
  | { readonly ok: true; readonly dim: number; readonly norm: number }
  | { readonly ok: false; readonly kind: VectorValidationErrorKind };

export interface QuantizedVec {
  readonly values: Int8Array;
  readonly scale: number;
}

/** Validates dimension bounds (`1..4096`), expected dimension, finiteness, and non-zero L2 norm. */
export function validateVector(vec: ArrayLike<number>, expectedDim?: number | null): VectorValidationResult {
  const dim = vec.length;
  if (!Number.isInteger(dim) || dim < 1 || dim > MAX_EMBED_DIM) {
    return { ok: false, kind: "dim_mismatch" };
  }
  if (expectedDim !== undefined && expectedDim !== null && dim !== expectedDim) {
    return { ok: false, kind: "dim_mismatch" };
  }
  let sumSq = 0;
  for (let i = 0; i < dim; i++) {
    const v = vec[i]!;
    if (typeof v !== "number" || !Number.isFinite(v) || !Number.isFinite(Math.fround(v))) {
      return { ok: false, kind: "non_finite" };
    }
    sumSq += v * v;
  }
  if (!Number.isFinite(sumSq)) {
    return { ok: false, kind: "non_finite" };
  }
  const norm = Math.sqrt(sumSq);
  if (norm <= ZERO_NORM_EPS || !Number.isFinite(norm)) {
    return { ok: false, kind: "zero_norm" };
  }
  return { ok: true, dim, norm };
}

/**
 * L2-normalizes `vec` and quantizes symmetrically into signed `Int8Array` (`[-127, 127]`) with a
 * single per-vector `Float32` scale so `dot(a, b) * a.scale * b.scale` approximates cosine
 * similarity directly (`vec-scan.ts` layout).
 */
export function quantizeInt8(vec: ArrayLike<number>): QuantizedVec {
  const check = validateVector(vec);
  if (!check.ok) {
    throw new Error(`Invalid vector for Int8 quantization: ${check.kind}`);
  }
  const { dim, norm } = check;
  const invNorm = 1 / norm;
  let maxAbs = 0;
  for (let i = 0; i < dim; i++) {
    const abs = Math.abs(vec[i]! * invNorm);
    if (abs > maxAbs) maxAbs = abs;
  }
  const rawScale = maxAbs / 127;
  const scale = Math.fround(rawScale);
  const values = new Int8Array(dim);
  if (scale > 0) {
    const invScale = 1 / scale;
    for (let i = 0; i < dim; i++) {
      const q = Math.round(vec[i]! * invNorm * invScale);
      values[i] = q > 127 ? 127 : q < -127 ? -127 : q;
    }
  }
  return { values, scale };
}

/** Packs a quantized vector into `dim + 4` bytes (`dim` signed int8 bytes + LE float32 scale). */
export function packQuantizedVec(q: QuantizedVec): Uint8Array {
  const dim = q.values.length;
  const out = new Uint8Array(dim + 4);
  out.set(new Uint8Array(q.values.buffer, q.values.byteOffset, q.values.byteLength), 0);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setFloat32(dim, q.scale, true);
  return out;
}

/** Unpacks a `dim + 4` byte blob produced by `packQuantizedVec`. */
export function unpackQuantizedVec(bytes: Uint8Array, dim: number): QuantizedVec | null {
  if (!Number.isInteger(dim) || dim < 1 || dim > MAX_EMBED_DIM) return null;
  if (bytes.byteLength !== dim + 4) return null;
  const values = new Int8Array(dim);
  for (let i = 0; i < dim; i++) {
    values[i] = (bytes[i]! << 24) >> 24;
  }
  const scale = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat32(dim, true);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  return { values, scale };
}

/** Reconstructs approximate unit-length float32 components from a quantized vector. */
export function dequantizeInt8(q: QuantizedVec): Float32Array {
  const dim = q.values.length;
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    out[i] = Math.fround(q.values[i]! * q.scale);
  }
  return out;
}

/** Exact cosine similarity between two equal-length float vectors. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return Number.NaN;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return Number.NaN;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= ZERO_NORM_EPS || !Number.isFinite(denom)) return Number.NaN;
  return dot / denom;
}

/** SM9: true when two `probe_vec` vectors agree within `minCosine` (default `0.99`). */
export function isProbeMatch(
  probeA: ArrayLike<number>,
  probeB: ArrayLike<number>,
  minCosine: number = PROBE_MIN_COSINE,
): boolean {
  const sim = cosineSimilarity(probeA, probeB);
  return Number.isFinite(sim) && sim >= minCosine;
}
