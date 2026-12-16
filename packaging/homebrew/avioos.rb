# Template Homebrew formula for `brew install fnetai/tap/avioos` (DI11).
# Regenerated automatically per stable release by `scripts/release/render-homebrew.ts`
# from the signed `release.json` manifest.
class Avioos < Formula
  desc "Small home cloud OS powered by Atom"
  homepage "https://github.com/fnetai/atom"
  version "0.0.0-unreleased"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/fnetai/atom/releases/download/v0.0.0-unreleased/avioos-darwin-arm64.gz"
      sha256 "0000000000000000000000000000000000000000000000000000000000000000"
    end
    on_intel do
      url "https://github.com/fnetai/atom/releases/download/v0.0.0-unreleased/avioos-darwin-x64.gz"
      sha256 "0000000000000000000000000000000000000000000000000000000000000000"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/fnetai/atom/releases/download/v0.0.0-unreleased/avioos-linux-arm64.gz"
      sha256 "0000000000000000000000000000000000000000000000000000000000000000"
    end
    on_intel do
      url "https://github.com/fnetai/atom/releases/download/v0.0.0-unreleased/avioos-linux-x64.gz"
      sha256 "0000000000000000000000000000000000000000000000000000000000000000"
    end
  end

  def install
    # Homebrew's UnpackStrategy::Gzip automatically gunzips avioos-<target>.gz into avioos-<target>.
    binary = Dir["avioos-*"].reject { |f| f.end_with?(".gz") }.first
    odie "expected unpacked avioos binary" unless binary
    chmod 0755, binary
    bin.install binary => "avioos"
  end

  def caveats
    <<~EOS
      avioos does not start a background service automatically.
      Start your default profile when ready:
        avioos start

      Updates for Homebrew-installed avioos are managed by Homebrew:
        brew upgrade fnetai/tap/avioos
    EOS
  end

  test do
    out = shell_output("#{bin}/avioos --version --json")
    assert_match version.to_s, out
  end
end
