// SM3, SM8c, SM9, SM11: tests for model table, Int8 quantization, hostile-server embedder client,
// proxy bypass, address classification/DNS pinning, bounded bisection, and fair turn queue.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
  BYTES_PER_VECTOR_NUMBER,
  classifyIpAddress,
  embedBatchBisected,
  embedOnce,
  maxResponseBytesFor,
  type EmbedderErrorKind,
} from "./embedder";
import { EmbedQueueError, FairEmbedQueue } from "./embed-queue";
import {
  applyModelPrefix,
  classifySure,
  KNOWN_MODELS,
  PROBE_SENTENCE,
  resolveModelSpec,
} from "./models";
import {
  cosineSimilarity,
  dequantizeInt8,
  isProbeMatch,
  packQuantizedVec,
  quantizeInt8,
  unpackQuantizedVec,
  validateVector,
} from "./quantize";

function makeUnitVec(dim: number, seed: number): number[] {
  let s = seed >>> 0;
  const raw: number[] = [];
  let sumSq = 0;
  for (let i = 0; i < dim; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const v = (s / 0xffffffff) * 2 - 1;
    raw.push(v);
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  return raw.map(v => v / norm);
}

describe("vec/models (SM3, SM9)", () => {
  test("only qwen3-embedding:0.6b is calibrated (0.60 / 0.48); nomic and e5 carry prefixes uncalibrated", () => {
    const qwen = resolveModelSpec("qwen3-embedding:0.6b");
    expect(qwen.calibrated).toBe(true);
    expect(qwen.dim).toBe(1024);
    expect(qwen.sureHigh).toBe(0.60);
    expect(qwen.sureMid).toBe(0.48);
    expect(applyModelPrefix(qwen, "query", "how?")).toContain("Query: how?");
    expect(applyModelPrefix(qwen, "document", "body")).toBe("body");

    for (const id of ["nomic-embed-text-v2-moe:latest", "nomic-embed-text", "nomic-embed-text-v1.5", "multilingual-e5-small"]) {
      const m = resolveModelSpec(id);
      expect(m.calibrated).toBe(false);
      expect(m.sureHigh).toBeNull();
      expect(m.sureMid).toBeNull();
      expect(m.queryPrefix.length).toBeGreaterThan(0);
      expect(m.docPrefix.length).toBeGreaterThan(0);
    }

    // No non-OSI / non-commercial models in table.
    for (const key of Object.keys(KNOWN_MODELS)) {
      expect(key).not.toMatch(/gemma|jina/i);
    }

    // classifySure caps uncalibrated models strictly at middling.
    expect(classifySure(0.65, qwen)).toBe("high");
    expect(classifySure(0.55, qwen)).toBe("middling");
    expect(classifySure(0.40, qwen)).toBe("low");
    const nomic = resolveModelSpec("nomic-embed-text");
    expect(classifySure(0.99, nomic)).toBe("middling");
    expect(classifySure(0.24, nomic)).toBe("low");
    expect(classifySure(null, qwen)).toBe("low");
    expect(PROBE_SENTENCE).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe("vec/quantize (SM9)", () => {
  test("Int8 quantization round-trips unit vectors closely and rejects bad vectors", () => {
    const a = makeUnitVec(1024, 1);
    const b = makeUnitVec(1024, 2);
    const qa = quantizeInt8(a);
    const qb = quantizeInt8(b);
    expect(qa.values.length).toBe(1024);

    const packed = packQuantizedVec(qa);
    expect(packed.byteLength).toBe(1028);
    const unpacked = unpackQuantizedVec(packed, 1024);
    expect(unpacked).not.toBeNull();
    expect(unpacked!.scale).toBe(qa.scale);
    expect(Array.from(unpacked!.values)).toEqual(Array.from(qa.values));

    const exactCos = cosineSimilarity(a, b);
    const qCos = cosineSimilarity(dequantizeInt8(qa), dequantizeInt8(qb));
    expect(Math.abs(exactCos - qCos)).toBeLessThan(0.005);

    expect(isProbeMatch(a, a)).toBe(true);
    const perturbed = a.map((v, i) => (i < 50 ? -v : v));
    expect(isProbeMatch(a, perturbed)).toBe(false);
    expect(isProbeMatch(a, a.map(v => v + 0.001))).toBe(true);

    expect(validateVector([], 4)).toEqual({ ok: false, kind: "dim_mismatch" });
    expect(validateVector([1, 2, 3], 4)).toEqual({ ok: false, kind: "dim_mismatch" });
    expect(validateVector(new Array(4097).fill(1))).toEqual({ ok: false, kind: "dim_mismatch" });
    expect(validateVector([1, Number.NaN, 0])).toEqual({ ok: false, kind: "non_finite" });
    expect(validateVector([1, Number.POSITIVE_INFINITY, 0])).toEqual({ ok: false, kind: "non_finite" });
    expect(validateVector([1e150, 0])).toEqual({ ok: false, kind: "non_finite" });
    expect(validateVector([0, 0, 0])).toEqual({ ok: false, kind: "zero_norm" });
    expect(unpackQuantizedVec(packed, 768)).toBeNull();
  });
});

describe("vec/embedder address classification, DNS pinning, and proxy bypass (SM11)", () => {
  test("classifies IPv4, IPv6, and IPv4-mapped IPv6 strictly", () => {
    expect(classifyIpAddress("127.0.0.1")).toBe("loopback");
    expect(classifyIpAddress("127.5.6.7")).toBe("loopback");
    expect(classifyIpAddress("::1")).toBe("loopback");
    expect(classifyIpAddress("::ffff:127.0.0.1")).toBe("loopback");
    expect(classifyIpAddress("::ffff:7f00:1")).toBe("loopback");

    expect(classifyIpAddress("10.0.0.1")).toBe("private");
    expect(classifyIpAddress("172.16.0.1")).toBe("private");
    expect(classifyIpAddress("172.31.255.255")).toBe("private");
    expect(classifyIpAddress("192.168.1.5")).toBe("private");
    expect(classifyIpAddress("fc00::1")).toBe("private");
    expect(classifyIpAddress("fd12:3456::1")).toBe("private");
    expect(classifyIpAddress("::ffff:10.0.0.5")).toBe("private");

    expect(classifyIpAddress("0.0.0.0")).toBe("forbidden");
    expect(classifyIpAddress("::")).toBe("forbidden");
    expect(classifyIpAddress("010.0.0.1")).toBe("forbidden");
    expect(classifyIpAddress("100.100.100.200")).toBe("forbidden");
    expect(classifyIpAddress("169.254.169.254")).toBe("forbidden");
    expect(classifyIpAddress("::ffff:169.254.169.254")).toBe("forbidden");
    expect(classifyIpAddress("::169.254.169.254")).toBe("forbidden");
    expect(classifyIpAddress("64:ff9b::169.254.169.254")).toBe("forbidden");
    expect(classifyIpAddress("2002::1")).toBe("forbidden");
    expect(classifyIpAddress("2001:0000::1")).toBe("forbidden");
    expect(classifyIpAddress("fec0::1")).toBe("forbidden");
    expect(classifyIpAddress("fd00:ec2::254")).toBe("forbidden");
    expect(classifyIpAddress("fe80::1")).toBe("forbidden");
    expect(classifyIpAddress("fe80::1%en0")).toBe("forbidden");
    expect(classifyIpAddress("224.0.0.1")).toBe("forbidden");
    expect(classifyIpAddress("ff02::1")).toBe("forbidden");
    expect(classifyIpAddress("255.255.255.255")).toBe("forbidden");
    expect(classifyIpAddress("240.0.0.1")).toBe("forbidden");

    expect(classifyIpAddress("1.1.1.1")).toBe("public");
    expect(classifyIpAddress("172.32.0.1")).toBe("public");
    expect(classifyIpAddress("2606:4700:4700::1111")).toBe("public");
  });

  test("rejects forbidden DNS answers, plain public HTTP, and unapproved private HTTP", async () => {
    const rLink = await embedOnce(
      { protocol: "ollama", url: "http://evil.local:11434", model: "m", lookup: async () => ["169.254.169.254"] },
      ["hi"],
    );
    expect(rLink).toEqual({ ok: false, error: { kind: "forbidden_address" } });

    const rMixed = await embedOnce(
      { protocol: "ollama", url: "http://dual.local:11434", model: "m", lookup: async () => ["127.0.0.1", "fe80::1"] },
      ["hi"],
    );
    expect(rMixed).toEqual({ ok: false, error: { kind: "forbidden_address" } });

    const rPubHttp = await embedOnce(
      { protocol: "openai", url: "http://api.example.com", model: "m", lookup: async () => ["93.184.216.34"] },
      ["hi"],
    );
    expect(rPubHttp).toEqual({ ok: false, error: { kind: "policy_denied" } });

    const rPrivHttp = await embedOnce(
      { protocol: "ollama", url: "http://ollama.internal:11434", model: "m", lookup: async () => ["10.0.0.5"] },
      ["hi"],
    );
    expect(rPrivHttp).toEqual({ ok: false, error: { kind: "policy_denied" } });

    const rRemHttps = await embedOnce(
      { protocol: "openai", url: "https://api.example.com", model: "m", lookup: async () => ["93.184.216.34"] },
      ["hi"],
    );
    expect(rRemHttps).toEqual({ ok: false, error: { kind: "policy_denied" } });

    // Malformed unix URLs and non-ASCII apiKeys return invalid_endpoint cleanly (never throw).
    expect(await embedOnce({ protocol: "ollama", url: "unix:///tmp/%ZZ.sock", model: "m" }, ["hi"])).toEqual({
      ok: false,
      error: { kind: "invalid_endpoint" },
    });
    expect(await embedOnce({ protocol: "ollama", url: "unix://evil.com/tmp/a.sock", model: "m" }, ["hi"])).toEqual({
      ok: false,
      error: { kind: "invalid_endpoint" },
    });
    expect(await embedOnce({ protocol: "ollama", url: "http://127.0.0.1:11434", model: "m", apiKey: "sk-\u010d\u010a" }, ["hi"])).toEqual({
      ok: false,
      error: { kind: "invalid_endpoint" },
    });

    // Hanging DNS lookup respects both timeoutMs and AbortSignal.
    const slowDns = () => new Promise<string[]>(r => setTimeout(() => r(["127.0.0.1"]), 500));
    const tDns = performance.now();
    const rDnsTimeout = await embedOnce(
      { protocol: "ollama", url: "http://slow.local:11434", model: "m", lookup: slowDns },
      ["hi"],
      { timeoutMs: 40 },
    );
    expect(rDnsTimeout).toEqual({ ok: false, error: { kind: "timeout" } });
    expect(performance.now() - tDns).toBeLessThan(350);

    const dnsAc = new AbortController();
    setTimeout(() => dnsAc.abort(), 25);
    const rDnsAbort = await embedOnce(
      { protocol: "ollama", url: "http://slow.local:11434", model: "m", lookup: slowDns },
      ["hi"],
      { timeoutMs: 5_000, signal: dnsAc.signal },
    );
    expect(rDnsAbort).toEqual({ ok: false, error: { kind: "aborted" } });
  });

  test("never routes loopback or Unix socket requests through HTTP_PROXY / HTTPS_PROXY / ALL_PROXY", async () => {
    let proxyHits = 0;
    const proxy = Bun.serve({
      port: 0,
      fetch() {
        proxyHits++;
        return new Response("proxy should never be hit", { status: 500 });
      },
    });
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        expect(req.headers.get("accept-encoding")).toBe("identity");
        const body = (await req.json()) as { input: string[]; truncate?: boolean };
        expect(body.truncate).toBe(false);
        return Response.json({ embeddings: body.input.map(() => [0.6, 0.8]) });
      },
    });

    const prevHttp = process.env.HTTP_PROXY;
    const prevHttps = process.env.HTTPS_PROXY;
    const prevAll = process.env.ALL_PROXY;
    const prevLower = process.env.http_proxy;
    process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.port}`;
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`;
    process.env.ALL_PROXY = `http://127.0.0.1:${proxy.port}`;
    process.env.http_proxy = `http://127.0.0.1:${proxy.port}`;

    try {
      const res = await embedOnce(
        {
          protocol: "ollama",
          url: `http://localhost:${srv.port}`,
          model: "test-model",
          lookup: async () => ["127.0.0.1"],
        },
        ["hello"],
      );
      expect(res.ok).toBe(true);
      expect(proxyHits).toBe(0);
      if (res.ok) expect(res.leavesMachine).toBe(false);

      // Unix socket transport also bypasses proxy env vars (POSIX only).
      if (process.platform !== "win32") {
        const dir = mkdtempSync(join(tmpdir(), "vec-unix-"));
        const sockPath = join(dir, "embed.sock");
        let unixSrv: ReturnType<typeof Bun.serve> | null = null;
        try {
          unixSrv = Bun.serve({
            unix: sockPath,
            async fetch(req) {
              const body = (await req.json()) as { input: string[] };
              return Response.json({ embeddings: body.input.map(() => [0.6, 0.8]) });
            },
          });
          const uRes = await embedOnce(
            { protocol: "ollama", url: `unix://${sockPath}`, model: "test-model" },
            ["via-unix"],
          );
          expect(uRes.ok).toBe(true);
          expect(proxyHits).toBe(0);
          if (uRes.ok) expect(uRes.leavesMachine).toBe(false);
        } finally {
          unixSrv?.stop(true);
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      if (prevHttp === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttp;
      if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttps;
      if (prevAll === undefined) delete process.env.ALL_PROXY;
      else process.env.ALL_PROXY = prevAll;
      if (prevLower === undefined) delete process.env.http_proxy;
      else process.env.http_proxy = prevLower;
      srv.stop(true);
      proxy.stop(true);
    }
  });
});

describe("vec/embedder hostile server bounds, OpenAI index ordering, bisection, and abort (SM8c, SM9, SM11)", () => {
  test("accepts full-length double strings for dim=1024, batch=64 within 32-byte budget", async () => {
    expect(BYTES_PER_VECTOR_NUMBER).toBe(32);
    expect(maxResponseBytesFor(64, 1024)).toBe(64 * 1024 * 32 + 65_536);

    const row = Array.from({ length: 1024 }, (_, i) => ((i % 2 === 0 ? 1 : -1) * 0.12345678901234567));
    const fullDoubleJson = `{"embeddings":[${Array.from({ length: 64 }, () => `[${row.map(n => n.toString()).join(",")}]`).join(",")}]}`;
    expect(Buffer.byteLength(fullDoubleJson, "utf8")).toBeGreaterThan(64 * 1024 * 16);
    expect(Buffer.byteLength(fullDoubleJson, "utf8")).toBeLessThan(maxResponseBytesFor(64, 1024));

    const srv = Bun.serve({
      port: 0,
      fetch: () => new Response(fullDoubleJson, { headers: { "Content-Type": "application/json; charset=utf-8" } }),
    });
    try {
      const res = await embedOnce(
        { protocol: "ollama", url: `http://127.0.0.1:${srv.port}`, model: "qwen3-embedding:0.6b", expectedDim: 1024 },
        Array.from({ length: 64 }, (_, i) => `doc ${i}`),
        { timeoutMs: 10_000 },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.vectors.length).toBe(64);
        expect(res.dim).toBe(1024);
      }
    } finally {
      srv.stop(true);
    }
  });

  test("rejects redirects, gzip bombs, bad content-type/encoding, bad vectors, and leaks zero bodies/keys", async () => {
    let seenAuth: string | null = null;
    const secret = "sk-super-secret-never-log";
    let mode = "redirect";

    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        seenAuth = req.headers.get("authorization");
        if (mode === "redirect") return new Response("", { status: 302, headers: { Location: "http://127.0.0.1:1/steal" } });
        if (mode === "gzip-bomb") {
          const big = Buffer.from(`{"embeddings":[${"[0.1,".repeat(50_000)}0.1]]}`);
          return new Response(gzipSync(big), {
            headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
          });
        }
        if (mode === "deflate-bomb") {
          const big = Buffer.from(`{"embeddings":[${"[0.1,".repeat(50_000)}0.1]]}`);
          return new Response(deflateSync(big), {
            headers: { "Content-Type": "application/json", "Content-Encoding": "deflate" },
          });
        }
        if (mode === "br-bomb") {
          const big = Buffer.from(`{"embeddings":[${"[0.1,".repeat(50_000)}0.1]]}`);
          return new Response(brotliCompressSync(big), {
            headers: { "Content-Type": "application/json", "Content-Encoding": "br" },
          });
        }
        if (mode === "400-redos") {
          return Response.json({ error: "exceeds ".repeat(10_000) }, { status: 400 });
        }
        if (mode === "bad-enc") {
          return new Response("{}", { headers: { "Content-Type": "application/json", "Content-Encoding": "zstd" } });
        }
        if (mode === "bad-ct") {
          return new Response(`secret-body-text`, { headers: { "Content-Type": "text/plain" } });
        }
        if (mode === "bad-json") {
          return new Response(`not-json ${secret}`, { headers: { "Content-Type": "application/json" } });
        }
        if (mode === "count") return Response.json({ embeddings: [[1, 0], [0, 1]] });
        if (mode === "dim") return Response.json({ embeddings: [[1, 0, 0]] });
        if (mode === "non-finite") return new Response(`{"embeddings":[[1e309,0]]}`, { headers: { "Content-Type": "application/json" } });
        if (mode === "zero-norm") return Response.json({ embeddings: [[0, 0]] });
        if (mode === "429") {
          return new Response(`rate limit ${secret}`, {
            status: 429,
            headers: { "Content-Type": "text/plain", "Retry-After": "12" },
          });
        }
        return Response.json({ embeddings: [[1, 0]] });
      },
    });

    try {
      const base = { protocol: "ollama" as const, url: `http://127.0.0.1:${srv.port}`, model: "m", expectedDim: 2 };
      const cases: [string, EmbedderErrorKind, number?][] = [
        ["redirect", "redirect", 302],
        ["gzip-bomb", "body_too_large", 200],
        ["deflate-bomb", "body_too_large", 200],
        ["br-bomb", "body_too_large", 200],
        ["400-redos", "http_status", 400],
        ["bad-enc", "bad_content_encoding", 200],
        ["bad-ct", "bad_content_type", 200],
        ["bad-json", "invalid_response", undefined],
        ["count", "count_mismatch", undefined],
        ["dim", "dim_mismatch", undefined],
        ["non-finite", "non_finite", undefined],
        ["zero-norm", "zero_norm", undefined],
      ];
      for (const [m, expectedKind, expectedStatus] of cases) {
        mode = m;
        const r = await embedOnce(base, ["sample"]);
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error.kind).toBe(expectedKind);
          if (expectedStatus !== undefined) expect(r.error.status).toBe(expectedStatus);
          expect(JSON.stringify(r)).not.toContain(secret);
          expect(JSON.stringify(r)).not.toContain("secret-body-text");
        }
      }

      mode = "429";
      const r429 = await embedOnce({ ...base, apiKey: secret }, ["sample"]);
      expect(r429).toEqual({ ok: false, error: { kind: "http_status", status: 429, retryAfterMs: 12_000 } });
      expect<string | null>(seenAuth).toBe(`Bearer ${secret}`);

      // Origin-mismatched apiKey is never attached.
      seenAuth = null;
      mode = "ok";
      const rMismatch = await embedOnce({ ...base, apiKey: secret, apiKeyOrigin: "https://other.example" }, ["sample"]);
      expect(rMismatch.ok).toBe(true);
      expect(seenAuth).toBeNull();
    } finally {
      srv.stop(true);
    }
  });

  test("OpenAI-compatible orders data by index and rejects missing/duplicate/out-of-range indices", async () => {
    let payload: unknown;
    const srv = Bun.serve({
      port: 0,
      fetch: () => Response.json(payload),
    });
    try {
      const ep = { protocol: "openai" as const, url: `http://127.0.0.1:${srv.port}/v1`, model: "m", expectedDim: 2 };
      // Out-of-order response is reordered cleanly by `index`.
      payload = { data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] };
      const ok = await embedOnce(ep, ["first", "second"]);
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.vectors[0]![0]).toBe(1);
        expect(ok.vectors[1]![1]).toBe(1);
      }

      for (const bad of [
        { data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] }, // duplicate
        { data: [{ index: 0, embedding: [1, 0] }, { index: 2, embedding: [0, 1] }] }, // out-of-range
        { data: [{ index: 0, embedding: [1, 0] }, { index: 0.5, embedding: [0, 1] }] }, // non-integer
        { data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] }, // missing index
      ]) {
        payload = bad;
        const res = await embedOnce(ep, ["a", "b"]);
        expect(res).toEqual({ ok: false, error: { kind: "invalid_response" } });
      }
    } finally {
      srv.stop(true);
    }
  });

  test("embedBatchBisected isolates 1 bad text, stops early on 2 identical single-item 400s, and never reports strikes on server fault", async () => {
    let mode = "one-bad";
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { input: string[] };
        if (mode === "one-bad") {
          if (body.input.some(s => s === "BAD")) {
            return Response.json({ error: "input length exceeds context length" }, { status: 400 });
          }
          return Response.json({ embeddings: body.input.map(() => [0.6, 0.8]) });
        }
        // Wrong model / config fault: every request returns 400.
        return Response.json({ error: "model not found" }, { status: 400 });
      },
    });
    try {
      const ep = { protocol: "ollama" as const, url: `http://127.0.0.1:${srv.port}`, model: "m", expectedDim: 2 };
      const inputs = ["a", "b", "c", "BAD", "e", "f", "g", "h"];
      const isolated = await embedBatchBisected(ep, inputs);
      expect(isolated.ok).toBe(true);
      if (isolated.ok) {
        expect(isolated.refusedIndices).toEqual([3]);
        expect(isolated.vectors[3]).toBeNull();
        expect(isolated.vectors.filter(v => v !== null).length).toBe(7);
        expect(isolated.requestsMade).toBeLessThanOrEqual(2 * inputs.length);
      }

      mode = "server-400";
      const fault = await embedBatchBisected(ep, inputs);
      expect(fault.ok).toBe(false);
      if (!fault.ok) {
        expect(fault.fault).toBe("server");
        expect(fault.error).toEqual({ kind: "http_status", status: 400 });
        // Stops early once the first two single items fail with the same status.
        expect(fault.requestsMade).toBeLessThan(2 * inputs.length);
      }
    } finally {
      srv.stop(true);
    }
  });

  test("cold-load timeout returns timeout cleanly and subsequent warm call succeeds; AbortSignal cancels immediately", async () => {
    let call = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch() {
        call++;
        if (call === 1) {
          // Simulate cold model load exceeding the interactive deadline.
          await Bun.sleep(400);
        }
        return Response.json({ embeddings: [[0.6, 0.8]] });
      },
    });
    try {
      const ep = { protocol: "ollama" as const, url: `http://127.0.0.1:${srv.port}`, model: "m", expectedDim: 2 };
      const cold = await embedOnce(ep, ["first question"], { timeoutMs: 120 });
      expect(cold).toEqual({ ok: false, error: { kind: "timeout" } });

      const warm = await embedOnce(ep, ["second question"], { timeoutMs: 1_000 });
      expect(warm.ok).toBe(true);

      call = 0;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      const t0 = performance.now();
      const aborted = await embedOnce(ep, ["cancelled"], { timeoutMs: 5_000, signal: ac.signal });
      expect(aborted).toEqual({ ok: false, error: { kind: "aborted" } });
      expect(performance.now() - t0).toBeLessThan(1_000);
    } finally {
      srv.stop(true);
    }
  });
});

describe("vec/embed-queue (SM8c, DI14)", () => {
  test("enforces maxInFlight, maxWaitingPerPerson, person-before-agent, round-robin, and filler starvation protection", async () => {
    let fakeNow = 1_000;
    const queue = new FairEmbedQueue({
      maxInFlight: 1,
      maxWaitingPerPerson: 2,
      fillerStarvationMs: 3_000,
      now: () => fakeNow,
    });
    const started: string[] = [];
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>(r => (releaseFirst = r));

    const p0 = queue.enqueue({ ownerId: "u1", lane: "person" }, async () => {
      started.push("hold");
      await firstHold;
    });
    const p1Agent = queue.enqueue({ ownerId: "u1", lane: "agent" }, async () => { started.push("u1-agent"); });
    const p1Agent2 = queue.enqueue({ ownerId: "u1", lane: "agent" }, async () => { started.push("u1-agent-2"); });
    // 3rd waiting agent for u1 is rejected immediately (maxWaitingPerPerson = 2 per lane).
    await expect(
      queue.enqueue({ ownerId: "u1", lane: "agent" }, async () => {}),
    ).rejects.toMatchObject({ kind: "queue_full" });
    // Person's own question still enters cleanly even when their agents filled the agent cap.
    const p1Person = queue.enqueue({ ownerId: "u1", lane: "person" }, async () => { started.push("u1-person"); });

    const p2 = queue.enqueue({ ownerId: "u2", lane: "person" }, async () => { started.push("u2-person"); });
    const pf = queue.enqueue({ ownerId: "filler", lane: "filler" }, async () => { started.push("filler"); });

    // Advance past fillerStarvationMs so filler gets a turn ahead of queued interactive items.
    fakeNow = 4_500;
    releaseFirst();
    await Promise.all([p0, p1Agent, p1Agent2, p1Person, p2, pf]);

    expect(started[0]).toBe("hold");
    expect(started[1]).toBe("filler");
    // Within u1, person's own question precedes their agent's.
    expect(started.indexOf("u1-person")).toBeLessThan(started.indexOf("u1-agent"));
    expect(queue.inFlight).toBe(0);
    expect(queue.waitingCount).toBe(0);
  });

  test("rejects aborted and timed-out waiters without running them", async () => {
    const queue = new FairEmbedQueue({ maxInFlight: 1 });
    let release!: () => void;
    const hold = queue.enqueue({ ownerId: "u1", lane: "person" }, () => new Promise<void>(r => (release = r)));

    const ac = new AbortController();
    const aborted = queue.enqueue({ ownerId: "u2", lane: "person", signal: ac.signal }, async () => {
      throw new Error("should not run");
    });
    ac.abort();
    await expect(aborted).rejects.toBeInstanceOf(EmbedQueueError);
    await expect(aborted).rejects.toMatchObject({ kind: "aborted" });

    const timedOut = queue.enqueue({ ownerId: "u3", lane: "person", timeoutMs: 30 }, async () => {
      throw new Error("should not run");
    });
    await expect(timedOut).rejects.toMatchObject({ kind: "timeout" });

    release();
    await hold;
    await Promise.resolve();
    expect(queue.inFlight).toBe(0);
    expect(queue.waitingCount).toBe(0);
  });
});
