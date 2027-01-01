#!/usr/bin/env bun
// DI11: renders the Homebrew formula (`Formula/avioos.rb` for `fnetai/homebrew-tap`) from a verified
// `release.json` manifest. Validates all interpolated fields so no manifest value can inject Ruby syntax.
// Never starts a background service automatically (`avioos start` does).

import { readFileSync, writeFileSync } from "node:fs";
import { isStrictHttpsUrl, parseVersion, versionMatchesChannel, type ReleaseFileEntry, type ReleaseManifest } from "../../src/cli/release";

const SHA256_RE = /^[0-9a-f]{64}$/;
const UNSAFE_RUBY_STR_RE = /["#\\\r\n\0\s]/;

function assertSafeEntry(entry: ReleaseFileEntry | undefined, target: string): ReleaseFileEntry {
  if (!entry) {
    throw new Error(`release.json is missing Homebrew target ${target}`);
  }
  if (!isStrictHttpsUrl(entry.url) || UNSAFE_RUBY_STR_RE.test(entry.url)) {
    throw new Error(`unsafe URL for Homebrew target ${target}`);
  }
  if (!SHA256_RE.test(entry.sha256)) {
    throw new Error(`invalid sha256 for Homebrew target ${target}`);
  }
  return entry;
}

/** Renders `Formula/avioos.rb` for macOS (arm64, Tahoe+) and Linux (arm64/x64) from a release manifest. */
export function renderHomebrewFormula(manifest: ReleaseManifest): string {
  if (parseVersion(manifest.version) === null) {
    throw new Error(`invalid release version for Homebrew formula: ${manifest.version}`);
  }
  if (manifest.channel !== "stable" && manifest.channel !== "beta") {
    throw new Error(`Homebrew formula only supports stable or beta channels (got ${manifest.channel})`);
  }
  if (!versionMatchesChannel(manifest.version, manifest.channel)) {
    throw new Error(`release version '${manifest.version}' does not match channel '${manifest.channel}'`);
  }

  const darwinArm64 = assertSafeEntry(manifest.files["darwin-arm64"], "darwin-arm64");
  const linuxArm64 = assertSafeEntry(manifest.files["linux-arm64"], "linux-arm64");
  const linuxX64 = assertSafeEntry(manifest.files["linux-x64"], "linux-x64");

  return `# Generated from release.json for avioos ${manifest.version} (${manifest.channel}).
# Tap: brew install fnetai/tap/avioos
class Avioos < Formula
  desc "Small home cloud OS powered by Atom"
  homepage "https://github.com/fnetai/atom"
  version "${manifest.version}"
  license "MIT"

  on_macos do
    depends_on macos: :tahoe
    depends_on arch: :arm64
    url "${darwinArm64.url}"
    sha256 "${darwinArm64.sha256}"
  end

  on_linux do
    on_arm do
      url "${linuxArm64.url}"
      sha256 "${linuxArm64.sha256}"
    end
    on_intel do
      url "${linuxX64.url}"
      sha256 "${linuxX64.sha256}"
    end
  end

  # Keep \`@rpath\` in \`Contents/Frameworks/libavioos_vec.dylib\` intact: rewriting it fails when
  # the header lacks room for a Cellar path and would break/re-sign our Developer ID signature.
  preserve_rpath

  def install
    if OS.mac?
      # DI15: Homebrew's UnpackStrategy::Zip strips the single top-level avioos.app/ folder;
      # reconstruct prefix/avioos.app and symlink the binary without relocating/re-signing it.
      if File.directory?("avioos.app")
        prefix.install "avioos.app"
      else
        (prefix/"avioos.app").install Dir["*"]
      end
      bin.install_symlink prefix/"avioos.app/Contents/MacOS/avioos" => "avioos"
    else
      # Homebrew's UnpackStrategy::Gzip automatically gunzips avioos-<target>.gz into avioos-<target>.
      binary = Dir["avioos-*"].reject { |f| f.end_with?(".gz") }.first
      odie "expected unpacked avioos binary" unless binary
      chmod 0755, binary
      bin.install binary => "avioos"
    end
  end

  def post_install
    if OS.mac?
      lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
      if File.executable?(lsregister)
        quiet_system lsregister, "-f", "#{opt_prefix}/avioos.app"
        helper = "#{opt_prefix}/avioos.app/Contents/Helpers/avioos-notify.app"
        quiet_system lsregister, "-f", helper if File.directory?(helper) && !File.symlink?(helper)
      end
    end
  end

  def caveats
    <<~EOS
      avioos does not start a background service automatically.
      Start your default profile when ready:
        avioos start

      Updates for Homebrew-installed avioos are managed by Homebrew.
      Start the new version in place of the one that runs:
        brew upgrade avioos
        avioos start
    EOS
  end

  test do
    out = shell_output("#{bin}/avioos --version --json")
    assert_match version.to_s, out
  end
end
`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const manifestPath = getFlag("--manifest");
  const outPath = getFlag("--out") ?? "packaging/homebrew/avioos.rb";
  if (!manifestPath) {
    console.error("Usage: bun scripts/release/render-homebrew.ts --manifest <release.json> [--out packaging/homebrew/avioos.rb]");
    process.exit(2);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ReleaseManifest;
  const formula = renderHomebrewFormula(manifest);
  writeFileSync(outPath, formula, "utf8");
  console.log(`Rendered Homebrew formula for ${manifest.version} to ${outPath}`);
}
