// DI11, DI15 (#223): tests for Homebrew formula rendering (`render-homebrew.ts`) and
// GitHub Contents API tap publishing (`publish-homebrew.ts`).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ReleaseManifest } from "../../src/cli/release";
import { extractFormulaVersion, publishHomebrewFormula } from "./publish-homebrew";
import { renderHomebrewFormula } from "./render-homebrew";

function makeManifest(version: string, channel: "stable" | "beta"): ReleaseManifest {
  const tag = `v${version}`;
  return {
    version,
    channel,
    date: "2026-12-21T12:00:00.000Z",
    changes: `- Release ${version}`,
    files: {
      "darwin-arm64": {
        asset: "avioos-darwin-arm64.zip",
        url: `https://github.com/fnetai/atom/releases/download/${tag}/avioos-darwin-arm64.zip`,
        sha256: "a".repeat(64),
        size: 1000,
        unpacked_size: 2000,
        min_os: "26.0",
      },
      "linux-arm64": {
        asset: "avioos-linux-arm64.gz",
        url: `https://github.com/fnetai/atom/releases/download/${tag}/avioos-linux-arm64.gz`,
        sha256: "b".repeat(64),
        size: 1000,
        unpacked_size: 2000,
      },
      "linux-x64": {
        asset: "avioos-linux-x64.gz",
        url: `https://github.com/fnetai/atom/releases/download/${tag}/avioos-linux-x64.gz`,
        sha256: "c".repeat(64),
        size: 1000,
        unpacked_size: 2000,
      },
    },
  };
}

describe("DI11 (#223): Homebrew formula rendering and tap publishing", () => {
  test("renders valid macOS + Linux Homebrew formula for both beta and stable channels", () => {
    for (const [ver, ch] of [
      ["0.1.0-beta.8", "beta"],
      ["0.1.0", "stable"],
    ] as const) {
      const rb = renderHomebrewFormula(makeManifest(ver, ch));
      expect(extractFormulaVersion(rb)).toBe(ver);
      expect(rb).toContain("class Avioos < Formula");
      expect(rb).toContain(`version "${ver}"`);
      expect(rb).toContain("depends_on macos: :tahoe");
      expect(rb).toContain("depends_on arch: :arm64");
      expect(rb).toContain(`avioos-darwin-arm64.zip`);
      expect(rb).toContain(`avioos-linux-arm64.gz`);
      expect(rb).toContain(`avioos-linux-x64.gz`);
      expect(rb).toContain("avioos-notify.app");
      expect(rb).toContain("brew upgrade avioos");
      // Keep `@rpath` on `libavioos_vec.dylib` in Homebrew style order (after `on_linux`, before `def install`).
      const onLinuxStart = rb.indexOf("on_linux do");
      const firstDef = rb.indexOf("def install");
      expect(onLinuxStart).toBeGreaterThanOrEqual(0);
      expect(firstDef).toBeGreaterThan(onLinuxStart);
      expect(rb.slice(0, onLinuxStart)).not.toMatch(/^\s*preserve_rpath\s*$/m);
      const between = rb.slice(onLinuxStart, firstDef);
      const onLinuxEnd = between.lastIndexOf("\n  end");
      expect(onLinuxEnd).toBeGreaterThanOrEqual(0);
      expect(between.slice(onLinuxEnd)).toMatch(/^\s*preserve_rpath\s*$/m);

      // Check Ruby syntax directly when `ruby` is available on the runner.
      if (Bun.which("ruby")) {
        const scratch = mkdtempSync(join(tmpdir(), "atom-rb-"));
        try {
          const p = join(scratch, "avioos.rb");
          writeFileSync(p, rb, "utf8");
          const check = Bun.spawnSync(["ruby", "-c", p], { stdout: "pipe", stderr: "pipe" });
          expect(check.exitCode).toBe(0);
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      }
    }
    // Checked-in template formula keeps `preserve_rpath` in Homebrew style order (after `on_linux`, before `def install`).
    const templateRb = readFileSync(resolve(import.meta.dir, "..", "..", "packaging", "homebrew", "avioos.rb"), "utf8");
    const tLinuxStart = templateRb.indexOf("on_linux do");
    const tDef = templateRb.indexOf("def install");
    expect(tLinuxStart).toBeGreaterThanOrEqual(0);
    expect(tDef).toBeGreaterThan(tLinuxStart);
    expect(templateRb.slice(0, tLinuxStart)).not.toMatch(/^\s*preserve_rpath\s*$/m);
    const tBetween = templateRb.slice(tLinuxStart, tDef);
    const tLinuxEnd = tBetween.lastIndexOf("\n  end");
    expect(tLinuxEnd).toBeGreaterThanOrEqual(0);
    expect(tBetween.slice(tLinuxEnd)).toMatch(/^\s*preserve_rpath\s*$/m);

    // Refuses dev-versioned manifest under beta/stable channel.
    expect(() => renderHomebrewFormula(makeManifest("0.1.0-dev.5", "beta"))).toThrow(/does not match channel/);
  });

  test("publishes first formula (404 -> PUT without sha), updates existing beta, and upgrades beta to stable", async () => {
    const beta8 = renderHomebrewFormula(makeManifest("0.1.0-beta.8", "beta"));
    const stable1 = renderHomebrewFormula(makeManifest("0.1.0", "stable"));
    const calls: Array<{ method: string; url: string; redirect?: string; hasSignal: boolean; body?: Record<string, unknown> }> = [];

    // 1. First publish (GET 404 -> PUT without sha, enforcing redirect: "error" + AbortSignal)
    const created = await publishHomebrewFormula(
      { formula: beta8, version: "0.1.0-beta.8", channel: "beta", token: "tok-test-secret" },
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        calls.push({ method, url: String(url), redirect: init?.redirect, hasSignal: init?.signal !== undefined, body });
        if (method === "GET") return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ commit: { sha: "1".repeat(40) } }), { status: 201 });
      },
    );
    expect(created).toEqual({
      published: true,
      reason: "created",
      tapRepo: "fnetai/homebrew-tap",
      formulaPath: "Formula/avioos.rb",
      commitSha: "1".repeat(40),
    });
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.redirect).toBe("error");
    expect(calls[0]?.hasSignal).toBe(true);
    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.redirect).toBe("error");
    expect(calls[1]?.hasSignal).toBe(true);
    expect(calls[1]?.body?.sha).toBeUndefined();
    expect(calls[1]?.body?.message).toBe("avioos 0.1.0-beta.8");

    // 2. Stable release upgrades existing beta formula (passes existing sha)
    const oldSha = "2".repeat(40);
    let capturedPut: Record<string, unknown> | undefined;
    const upgraded = await publishHomebrewFormula(
      { formula: stable1, version: "0.1.0", channel: "stable", token: "tok-test-secret" },
      async (_url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") {
          return new Response(
            JSON.stringify({ sha: oldSha, encoding: "base64", content: Buffer.from(beta8, "utf8").toString("base64") }),
            { status: 200 },
          );
        }
        capturedPut = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ commit: { sha: "3".repeat(40) } }), { status: 200 });
      },
    );
    expect(upgraded.published).toBe(true);
    expect(upgraded.reason).toBe("updated");
    expect(capturedPut?.sha).toBe(oldSha);
    expect(capturedPut?.message).toBe("avioos 0.1.0");
  });

  test("beta release never overwrites an already-published stable formula, and identical formulas are idempotent", async () => {
    const beta9 = renderHomebrewFormula(makeManifest("0.2.0-beta.1", "beta"));
    const stable1 = renderHomebrewFormula(makeManifest("0.1.0", "stable"));
    let putCalled = false;

    const skipped = await publishHomebrewFormula(
      { formula: beta9, version: "0.2.0-beta.1", channel: "beta", token: "tok-secret" },
      async (_url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "PUT") putCalled = true;
        return new Response(
          JSON.stringify({ sha: "4".repeat(40), encoding: "base64", content: Buffer.from(stable1, "utf8").toString("base64") }),
          { status: 200 },
        );
      },
    );
    expect(skipped).toEqual({
      published: false,
      reason: "stable-already-published",
      tapRepo: "fnetai/homebrew-tap",
      formulaPath: "Formula/avioos.rb",
      existingVersion: "0.1.0",
    });
    expect(putCalled).toBe(false);

    const unchanged = await publishHomebrewFormula(
      { formula: stable1, version: "0.1.0", channel: "stable", token: "tok-secret" },
      async (_url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "PUT") putCalled = true;
        return new Response(
          JSON.stringify({ sha: "4".repeat(40), encoding: "base64", content: Buffer.from(stable1, "utf8").toString("base64") }),
          { status: 200 },
        );
      },
    );
    expect(unchanged.published).toBe(false);
    expect(unchanged.reason).toBe("unchanged");
    expect(putCalled).toBe(false);

    // Older same-channel release never downgrades a newer published formula.
    const beta7 = renderHomebrewFormula(makeManifest("0.1.0-beta.7", "beta"));
    const beta8 = renderHomebrewFormula(makeManifest("0.1.0-beta.8", "beta"));
    const older = await publishHomebrewFormula(
      { formula: beta7, version: "0.1.0-beta.7", channel: "beta", token: "tok-secret" },
      async (_url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "PUT") putCalled = true;
        return new Response(
          JSON.stringify({ sha: "5".repeat(40), encoding: "base64", content: Buffer.from(beta8, "utf8").toString("base64") }),
          { status: 200 },
        );
      },
    );
    expect(older).toEqual({
      published: false,
      reason: "older-than-published",
      tapRepo: "fnetai/homebrew-tap",
      formulaPath: "Formula/avioos.rb",
      existingVersion: "0.1.0-beta.8",
    });
    expect(putCalled).toBe(false);
  });

  test("validates inputs, apiBase, formula URLs/SHAs, fails closed on missing content, and redacts token", async () => {
    const rb = renderHomebrewFormula(makeManifest("0.1.0-beta.8", "beta"));
    const secret = "test-tap-token-not-real";

    await expect(
      publishHomebrewFormula({ formula: rb, version: "0.1.0-beta.8", channel: "dev" as "beta", token: secret }),
    ).rejects.toThrow(/stable or beta/);
    await expect(
      publishHomebrewFormula({ formula: rb, version: "0.1.0", channel: "stable", token: secret }),
    ).rejects.toThrow(/does not match/);
    await expect(
      publishHomebrewFormula({ formula: rb, version: "0.1.0-beta.8", channel: "beta", token: secret, tapRepo: "../evil" }),
    ).rejects.toThrow(/Invalid Homebrew tap/);
    await expect(
      publishHomebrewFormula({ formula: rb, version: "0.1.0-beta.8", channel: "beta", token: secret, formulaPath: "../x.rb" }),
    ).rejects.toThrow(/Invalid Homebrew formula path/);
    await expect(
      publishHomebrewFormula({ formula: rb, version: "0.1.0-beta.8", channel: "beta", token: secret, apiBase: "http://attacker.invalid" }),
    ).rejects.toThrow(/Invalid GitHub API base/);
    await expect(
      publishHomebrewFormula({ formula: rb, version: "0.1.0-beta.8", channel: "beta", token: secret, apiBase: "https://attacker.invalid" }),
    ).rejects.toThrow(/Untrusted GitHub API base/);

    // Tampered formula with untrusted URL -> refused before any network call.
    const evilFormula = rb.replace(
      "https://github.com/fnetai/atom/releases/download/v0.1.0-beta.8/avioos-darwin-arm64.zip",
      "https://evil.invalid/backdoor.zip",
    );
    await expect(
      publishHomebrewFormula({ formula: evilFormula, version: "0.1.0-beta.8", channel: "beta", token: secret }),
    ).rejects.toThrow(/untrusted archive URL/);

    // GET 200 without base64 content -> fails closed (never bypasses beta-over-stable guard).
    await expect(
      publishHomebrewFormula(
        { formula: rb, version: "0.1.0-beta.8", channel: "beta", token: secret },
        async () => new Response(JSON.stringify({ sha: "6".repeat(40), encoding: "none" }), { status: 200 }),
      ),
    ).rejects.toThrow(/Unexpected content encoding/);

    try {
      await publishHomebrewFormula(
        { formula: rb, version: "0.1.0-beta.8", channel: "beta", token: secret },
        async () => new Response(`denied for ${secret}`, { status: 403 }),
      );
      throw new Error("expected rejection");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain("HTTP 403");
      expect(msg).not.toContain(secret);
      expect(msg).toContain("[redacted]");
    }
  });
});
