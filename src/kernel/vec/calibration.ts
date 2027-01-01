// SM3: self-calibration of `sure` thresholds (`high`, `middling`) from 24 public everyday
// question/passage pairs embedded once when an unmeasured model is turned on.
//
// - Known, measured models keep their shipped thresholds with zero extra requests.
// - Any other model embeds the 24 prefixed questions and 24 prefixed passages (sent after
//   consent, like any text). `M` = median of the 24 right pairs, `N` = median of the 552 wrong
//   pairs, `p99` = 99th percentile of the 552 wrong pairs.
// - When the set separates (`M > p99` and `M > N`): `sureHigh = M`, `sureMid = N + 0.85 * (M - N)`,
//   `calibrated = true`. Otherwise `calibrated = false` and meaning-only hits stay `"low"`.

import { embedOnce, FILLER_TIMEOUT_MS, type EmbedderEndpoint, type EmbedderError } from "./embedder";
import { applyModelPrefix, resolveModelSpec } from "./models";
import { cosineSimilarity } from "./quantize";

/**
 * SM3: 24 everyday public question/passage pairs sent once at turn-on for unmeasured models.
 * Zero private or Atom-internal text.
 */
export const CALIBRATION_PAIRS: readonly (readonly [question: string, passage: string])[] = Object.freeze([
  ["How long do I boil an egg so the yolk stays soft?", "Lower the eggs into boiling water and take them out after six minutes. Cool them in iced water. The white is set and the yolk still runs."],
  ["Why does my bicycle chain keep falling off?", "A chain that drops is usually worn or too long, or the limit screws of the derailleur are set wrong. Measure the wear first, then adjust the screws."],
  ["What is the best time to plant tomatoes outside?", "Put young tomato plants into the garden after the last frost, when the nights stay above ten degrees. Harden them off for a week beforehand."],
  ["Can I get my money back if the train is late?", "Passengers whose train arrives an hour or more after the planned time can claim a refund of a quarter of the fare, and half of it after two hours."],
  ["How do I undo my last commit but keep the changes?", "Use a soft reset to the commit before. The branch moves back by one while the files stay staged exactly as you left them."],
  ["Who decides what goes into the yearly budget?", "Each department sends its wishes by October. The finance team merges them, and the board approves the final figures in December."],
  ["My laptop gets hot and loud, what can I do?", "Clean the fan and the vents with compressed air, keep the machine on a hard surface, and close programs that use a lot of the processor."],
  ["How do we rotate the database password?", "Create a second user with the new secret, switch the service to it, check that connections are fine, then remove the old user."],
  ["What should I pack for a winter hike?", "Take layers of wool, a windproof jacket, gloves, a head torch, hot tea in a flask, and spikes for icy paths."],
  ["Why did the customer cancel their subscription?", "In the call they said the reports arrived too late to be useful and that a competitor offered daily exports at the same price."],
  ["How can I learn to read sheet music?", "Begin with the names of the lines and spaces, clap simple rhythms, and play five minutes a day from an easy piece you already know by ear."],
  ["What happens when the disk of the server is full?", "Writes are refused and the service turns read only. An alert is sent at ninety percent, and old logs are deleted first to free space."],
  ["Is it safe to give my dog grapes?", "Grapes and raisins can damage a dog's kidneys even in small amounts. Call a vet at once if yours has eaten some."],
  ["How do I ask my landlord to fix the heating?", "Write a dated letter that describes the fault, ask for the repair within fourteen days, and keep a copy. Add photographs of the thermometer."],
  ["Which meeting decided to drop the old mobile app?", "On the product review of 12 March we agreed to stop work on the previous phone application and to point its users to the web version."],
  ["How do I make text easier to read on a screen?", "Use dark letters on a light ground, lines of sixty to seventy characters, generous space between lines, and a size of at least sixteen pixels."],
  ["Why are leaves green?", "Chlorophyll in the cells absorbs red and blue light for photosynthesis and reflects the green part of the spectrum, which is what we see."],
  ["How do I test code that depends on the current time?", "Pass a clock into the function instead of calling the system one. In the test you hand over a fake that returns a fixed moment."],
  ["What do I need to open a bank account abroad?", "Bring your passport, proof of your address, and your tax number. Some branches also want a work contract or a letter from your university."],
  ["How can I sleep better at night?", "Go to bed at the same hour, keep the room cool and dark, avoid coffee after noon, and put the phone away an hour before."],
  ["How do we onboard a new colleague?", "Before the first day order the machine and the accounts. In week one they meet the team, read the handbook, and ship one small change with a buddy."],
  ["Why is my sourdough bread so dense?", "The dough was probably not proofed long enough or the starter was weak. Let it rise until it has grown by half and feels airy."],
  ["How do I stop two jobs from running at the same time?", "Take a lock with a lease before the work begins. A second worker that finds it held waits or leaves, and the lease runs out if the first one dies."],
  ["What is covered by the warranty of the washing machine?", "The maker repairs faults in parts and labour for two years. Damage from limescale, moving, or wrong use is not included."],
] as const).map(([q, p]) => Object.freeze([q, p] as const));

/**
 * SM13: 24 everyday public short door phrasings aligned 1-to-1 with `CALIBRATION_PAIRS`,
 * used to measure separate max-of-K door thresholds for unknown models. Zero private text.
 */
export const CALIBRATION_DOORS: readonly string[] = Object.freeze([
  "soft boiled egg timing minutes",
  "bicycle chain keeps slipping off derailleur",
  "when to transplant tomato seedlings outdoors",
  "train delay compensation refund policy",
  "git soft reset keep staged files",
  "annual department budget approval timeline",
  "laptop overheating noisy fan fix",
  "database password rotation without downtime",
  "winter hiking gear packing checklist",
  "reasons customer ended subscription",
  "beginner tips for reading music notes",
  "server out of disk space behavior",
  "are grapes toxic to dogs",
  "landlord heating repair notice letter",
  "decision to retire legacy mobile app",
  "readable typography font size line length",
  "why plant leaves appear green chlorophyll",
  "unit testing clock dependent code fake time",
  "documents required to open foreign bank account",
  "better sleep hygiene habits bedtime",
  "first week checklist new employee onboarding",
  "dense sourdough loaf proofing starter issue",
  "prevent concurrent job runs distributed lock lease",
  "washing machine two year warranty exclusions",
]);

export interface CalibrationLevels {
  readonly calibrated: boolean;
  readonly sureHigh: number;
  readonly sureMid: number;
  readonly sureMarginFloor?: number | null;
  readonly sureMarginGap?: number | null;
  readonly doorMid?: number | null;
  readonly doorSpread?: number | null;
  readonly matchMedian: number;
  readonly wrongMedian: number;
  readonly wrongP99: number;
}

export type CalibrateModelResult =
  | { readonly ok: true; readonly source: "known" | "measured"; readonly levels: CalibrationLevels }
  | { readonly ok: false; readonly error: EmbedderError };

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * Computes SM3 certainty thresholds from precomputed right (`i === j`) and wrong (`i !== j`)
 * cosine similarity distributions. Returns `calibrated: false` whenever `M <= p99` or `M <= N`.
 */
export function computeCalibrationLevels(
  rightCosines: readonly number[],
  wrongCosines: readonly number[],
): CalibrationLevels {
  const right = rightCosines.filter(Number.isFinite).toSorted((a, b) => a - b);
  const wrong = wrongCosines.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (right.length === 0 || wrong.length === 0) {
    return {
      calibrated: false,
      sureHigh: 0,
      sureMid: 0,
      sureMarginFloor: null,
      sureMarginGap: null,
      matchMedian: 0,
      wrongMedian: 0,
      wrongP99: 0,
    };
  }
  const matchMedian = quantile(right, 0.5);
  const wrongMedian = quantile(wrong, 0.5);
  const wrongP99 = quantile(wrong, 0.99);
  const separated = matchMedian > wrongP99 && matchMedian > wrongMedian;
  if (!separated) {
    return {
      calibrated: false,
      sureHigh: 0,
      sureMid: 0,
      sureMarginFloor: null,
      sureMarginGap: null,
      matchMedian,
      wrongMedian,
      wrongP99,
    };
  }
  return {
    calibrated: true,
    sureHigh: matchMedian,
    sureMid: wrongMedian + 0.85 * (matchMedian - wrongMedian),
    sureMarginFloor: null,
    sureMarginGap: null,
    matchMedian,
    wrongMedian,
    wrongP99,
  };
}

/** Computes SM3 calibration levels from aligned question and passage embedding vectors. */
export function computeCalibrationFromVectors(
  queryVecs: readonly Float32Array[],
  docVecs: readonly Float32Array[],
): CalibrationLevels {
  if (queryVecs.length !== docVecs.length || queryVecs.length < 2) {
    throw new Error("Calibration requires equal-length question and passage vector arrays (>= 2 pairs)");
  }
  const right: number[] = [];
  const wrong: number[] = [];
  for (let i = 0; i < queryVecs.length; i++) {
    const q = queryVecs[i]!;
    for (let j = 0; j < docVecs.length; j++) {
      const d = docVecs[j]!;
      if (q.length !== d.length) {
        throw new Error("Calibration vector dimensions do not match");
      }
      const s = cosineSimilarity(q, d);
      if (i === j) right.push(s);
      else wrong.push(s);
    }
  }
  return computeCalibrationLevels(right, wrong);
}

/**
 * SM13: computes public base door threshold (`doorMid`) and wrong-door spread (`doorSpread`)
 * from aligned question and short-door embedding vectors. Fails closed (`null, null`) when
 * body calibration fails or when right/wrong door distributions do not cleanly separate.
 */
export function computeDoorCalibrationFromVectors(
  queryVecs: readonly Float32Array[],
  doorVecs: readonly Float32Array[],
  bodyLevels: Pick<CalibrationLevels, "calibrated" | "sureMid" | "wrongMedian">,
): { readonly doorMid: number | null; readonly doorSpread: number | null } {
  if (!bodyLevels.calibrated) return { doorMid: null, doorSpread: null };
  if (queryVecs.length !== doorVecs.length || queryVecs.length < 2) {
    throw new Error("Door calibration requires equal-length question and door vector arrays (>= 2 pairs)");
  }
  const right: number[] = [];
  const wrong: number[] = [];
  for (let i = 0; i < queryVecs.length; i++) {
    const q = queryVecs[i]!;
    for (let j = 0; j < doorVecs.length; j++) {
      const d = doorVecs[j]!;
      if (q.length !== d.length) {
        throw new Error("Door calibration vector dimensions do not match");
      }
      const s = cosineSimilarity(q, d);
      if (i === j) right.push(s);
      else wrong.push(s);
    }
  }
  const rightSorted = right.filter(Number.isFinite).toSorted((a, b) => a - b);
  const wrongSorted = wrong.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (rightSorted.length === 0 || wrongSorted.length === 0) {
    return { doorMid: null, doorSpread: null };
  }
  const doorMatchMedian = quantile(rightSorted, 0.5);
  const doorWrongMedian = quantile(wrongSorted, 0.5);
  const doorWrongP99 = quantile(wrongSorted, 0.99);
  const wrongMean = wrongSorted.reduce((acc, v) => acc + v, 0) / wrongSorted.length;
  const wrongVar = wrongSorted.reduce((acc, v) => acc + (v - wrongMean) ** 2, 0) / wrongSorted.length;
  const doorStd = Math.sqrt(wrongVar);
  const separated =
    doorMatchMedian > doorWrongP99 &&
    doorMatchMedian > doorWrongMedian &&
    Number.isFinite(doorStd) &&
    doorStd >= 0;
  if (!separated) return { doorMid: null, doorSpread: null };

  const baseDoorMid = Math.max(
    bodyLevels.sureMid,
    bodyLevels.sureMid + Math.max(0, doorWrongMedian - bodyLevels.wrongMedian),
    doorWrongP99,
  );
  if (!Number.isFinite(baseDoorMid) || baseDoorMid > 1 || doorStd > 1 || baseDoorMid >= doorMatchMedian) {
    return { doorMid: null, doorSpread: null };
  }
  return { doorMid: baseDoorMid, doorSpread: doorStd };
}

/**
 * Returns shipped SM3/SM13 thresholds for known calibrated models (zero HTTP calls), or embeds
 * `CALIBRATION_PAIRS` and `CALIBRATION_DOORS` once (using family prefixes when recognized) to
 * measure an unknown model.
 */
export async function calibrateEndpointModel(
  endpoint: EmbedderEndpoint,
  modelId: string,
  options?: { timeoutMs?: number; signal?: AbortSignal; expectedDim?: number },
): Promise<CalibrateModelResult> {
  const resolved = resolveModelSpec(modelId);
  if (resolved.calibrated && resolved.sureHigh !== null && resolved.sureMid !== null) {
    return {
      ok: true,
      source: "known",
      levels: {
        calibrated: true,
        sureHigh: resolved.sureHigh,
        sureMid: resolved.sureMid,
        sureMarginFloor: resolved.sureMarginFloor,
        sureMarginGap: resolved.sureMarginGap,
        doorMid: resolved.doorMid,
        doorSpread: resolved.doorSpread,
        matchMedian: resolved.sureHigh,
        wrongMedian: 0,
        wrongP99: 0,
      },
    };
  }
  const questions = CALIBRATION_PAIRS.map(([q]) => applyModelPrefix(resolved, "query", q));
  const passages = CALIBRATION_PAIRS.map(([, p]) => applyModelPrefix(resolved, "document", p));
  const doors = CALIBRATION_DOORS.map(d => applyModelPrefix(resolved, "document", d));
  const timeoutMs = options?.timeoutMs ?? FILLER_TIMEOUT_MS;
  const qRes = await embedOnce(
    { ...endpoint, model: modelId, ...(options?.expectedDim !== undefined ? { expectedDim: options.expectedDim } : {}) },
    questions,
    {
      timeoutMs,
      signal: options?.signal,
    },
  );
  if (!qRes.ok) return { ok: false, error: qRes.error };
  if (qRes.vectors.length !== questions.length) {
    return { ok: false, error: { kind: "invalid_response" } };
  }
  const dRes = await embedOnce({ ...endpoint, model: modelId, expectedDim: qRes.dim }, passages, {
    timeoutMs,
    signal: options?.signal,
  });
  if (!dRes.ok) return { ok: false, error: dRes.error };
  if (dRes.vectors.length !== passages.length) {
    return { ok: false, error: { kind: "invalid_response" } };
  }
  const bodyLevels = computeCalibrationFromVectors(qRes.vectors, dRes.vectors);
  if (!bodyLevels.calibrated) {
    return {
      ok: true,
      source: "measured",
      levels: {
        ...bodyLevels,
        doorMid: null,
        doorSpread: null,
      },
    };
  }
  const doorRes = await embedOnce({ ...endpoint, model: modelId, expectedDim: qRes.dim }, doors, {
    timeoutMs,
    signal: options?.signal,
  });
  if (!doorRes.ok) return { ok: false, error: doorRes.error };
  if (doorRes.vectors.length !== doors.length) {
    return { ok: false, error: { kind: "invalid_response" } };
  }
  const doorLevels = computeDoorCalibrationFromVectors(qRes.vectors, doorRes.vectors, bodyLevels);
  return {
    ok: true,
    source: "measured",
    levels: {
      ...bodyLevels,
      doorMid: doorLevels.doorMid,
      doorSpread: doorLevels.doorSpread,
    },
  };
}
