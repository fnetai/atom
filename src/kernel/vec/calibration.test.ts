// SM3: tests for self-calibrating `sure` thresholds from 24 public everyday pairs.
// Uses precomputed cosines (`fixtures/calibration-cosines.json`) — zero model calls or vectors in CI.

import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import cosinesFixture from "./fixtures/calibration-cosines.json";
import {
  CALIBRATION_PAIRS,
  calibrateEndpointModel,
  computeCalibrationFromVectors,
  computeCalibrationLevels,
} from "./calibration";
import { classifySure } from "./models";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("vec/calibration (SM3)", () => {
  test("ships 24 public everyday pairs and agrees within 0.03 between Set 1 and independent Set 2 across 3 models", () => {
    expect(CALIBRATION_PAIRS.length).toBe(24);
    for (const [q, p] of CALIBRATION_PAIRS) {
      expect(q.trim().length).toBeGreaterThan(10);
      expect(p.trim().length).toBeGreaterThan(20);
      // No Atom-internal or private words in shipped everyday sentences.
      expect(`${q} ${p}`).not.toMatch(/avioos|atom_vec|vec_queue|rbac/i);
    }

    const entries = Object.entries(cosinesFixture) as [
      string,
      { set1: { right: number[]; wrong: number[] }; set2: { right: number[]; wrong: number[] } },
    ][];
    expect(entries.length).toBe(3);

    for (const [model, data] of entries) {
      expect(data.set1.right.length).toBe(24);
      expect(data.set1.wrong.length).toBe(552);
      expect(data.set2.right.length).toBe(24);
      expect(data.set2.wrong.length).toBe(552);

      const l1 = computeCalibrationLevels(data.set1.right, data.set1.wrong);
      const l2 = computeCalibrationLevels(data.set2.right, data.set2.wrong);
      expect(l1.calibrated).toBe(true);
      expect(l2.calibrated).toBe(true);
      expect(l1.sureHigh).toBeGreaterThan(l1.sureMid);
      expect(l2.sureHigh).toBeGreaterThan(l2.sureMid);
      expect(l1.matchMedian).toBeGreaterThan(l1.wrongP99);
      expect(l2.matchMedian).toBeGreaterThan(l2.wrongP99);

      // Independent blind sets stay within 0.03 on both thresholds.
      expect(Math.abs(l2.sureHigh - l1.sureHigh)).toBeLessThanOrEqual(0.03);
      expect(Math.abs(l2.sureMid - l1.sureMid)).toBeLessThanOrEqual(0.03);
      void model;
    }
  });

  test("unseparated cosines fail closed to calibrated: false and classifySure returns low at any score", () => {
    const right = new Array<number>(24).fill(0.5);
    const wrong = new Array<number>(552).fill(0.55);
    const res = computeCalibrationLevels(right, wrong);
    expect(res.calibrated).toBe(false);
    expect(res.sureHigh).toBe(0);
    expect(res.sureMid).toBe(0);
    expect(classifySure(0.95, res)).toBe("low");
    expect(classifySure(0.99, res)).toBe("low");

    const empty = computeCalibrationLevels([], []);
    expect(empty.calibrated).toBe(false);
    expect(classifySure(0.9, empty)).toBe("low");

    // Equal medians (M === N === p99) also stay uncalibrated.
    const flat = computeCalibrationLevels([0.5, 0.5], [0.5, 0.5]);
    expect(flat.calibrated).toBe(false);
  });

  test("computeCalibrationFromVectors produces exact levels from synthetic orthonormal vectors", () => {
    const q: Float32Array[] = [];
    const d: Float32Array[] = [];
    for (let i = 0; i < 4; i++) {
      const qv = new Float32Array(4);
      qv[i] = 1;
      const dv = new Float32Array(4);
      dv[i] = 0.8;
      dv[(i + 1) % 4] = 0.6;
      q.push(qv);
      d.push(dv);
    }
    const levels = computeCalibrationFromVectors(q, d);
    expect(levels.calibrated).toBe(true);
    expect(levels.matchMedian).toBeCloseTo(0.8, 5);
    expect(levels.sureHigh).toBeCloseTo(0.8, 5);
    expect(levels.wrongMedian).toBeCloseTo(0, 5);
    expect(levels.sureMid).toBeCloseTo(0.68, 5);
  });

  test("calibrateEndpointModel skips HTTP for known models, applies family prefixes for unknown models, and fails closed", async () => {
    const receivedInputs: string[][] = [];
    let status = 200;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c as Buffer));
      req.on("end", () => {
        if (status !== 200) {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "boom" }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string[] };
        receivedInputs.push(body.input);
        const embeddings = body.input.map((_, i) => {
          const v = new Array<number>(24).fill(0);
          v[i % 24] = 1;
          return v;
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ embeddings }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(async () => {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const port = (server.address() as { port: number }).port;
    const endpoint = {
      protocol: "ollama" as const,
      url: `http://127.0.0.1:${port}`,
      model: "qwen3-embedding:0.6b",
      allowPrivateHttp: false,
      allowRemoteHttps: false,
    };

    // Known calibrated model makes zero HTTP calls.
    const known = await calibrateEndpointModel(endpoint, "qwen3-embedding:0.6b");
    expect(known.ok).toBe(true);
    if (known.ok) {
      expect(known.source).toBe("known");
      expect(known.levels.calibrated).toBe(true);
      expect(known.levels.sureHigh).toBe(0.6);
      expect(known.levels.sureMid).toBe(0.55);
      expect(known.levels.sureMarginFloor).toBe(0.35);
      expect(known.levels.sureMarginGap).toBe(0.15);
    }
    expect(receivedInputs.length).toBe(0);

    // Unknown nomic family model inherits query/doc prefixes and calibrates cleanly without margin lift.
    const measured = await calibrateEndpointModel(endpoint, "nomic-embed-custom:latest");
    expect(measured.ok).toBe(true);
    if (measured.ok) {
      expect(measured.source).toBe("measured");
      expect(measured.levels.calibrated).toBe(true);
      expect(measured.levels.sureHigh).toBeCloseTo(1, 5);
      expect(measured.levels.sureMid).toBeCloseTo(0.85, 5);
      expect(measured.levels.sureMarginFloor).toBeNull();
      expect(measured.levels.sureMarginGap).toBeNull();
    }
    expect(receivedInputs.length).toBe(2);
    expect(receivedInputs[0]![0]!.startsWith("search_query: ")).toBe(true);
    expect(receivedInputs[1]![0]!.startsWith("search_document: ")).toBe(true);

    // HTTP error fails closed cleanly.
    status = 503;
    const failed = await calibrateEndpointModel(endpoint, "unknown-embed-model");
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.kind).toBe("http_status");
      expect(failed.error.status).toBe(503);
    }
  });
});
