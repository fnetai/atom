#!/bin/sh
# Ensures the pinned rustc version is ready for CI/release native vector-scan builds.
# - On macOS: NEVER installs or downloads a toolchain; fails loudly if missing or wrong version.
# - On Linux: uses existing pinned rustc if present, otherwise installs only that exact version.
set -eu

REQUIRED="$(bun scripts/native/build-vec.ts --print-rustc-version)"
if [ -z "${REQUIRED}" ]; then
  echo "Failed to read PINNED_RUSTC_VERSION from scripts/native/build-vec.ts" >&2
  exit 1
fi

add_cargo_bin_to_path() {
  if [ -d "${HOME}/.cargo/bin" ]; then
    case ":${PATH}:" in
      *":${HOME}/.cargo/bin:"*) ;;
      *) PATH="${HOME}/.cargo/bin:${PATH}"; export PATH ;;
    esac
    if [ -n "${GITHUB_PATH:-}" ]; then
      printf '%s\n' "${HOME}/.cargo/bin" >> "${GITHUB_PATH}"
    fi
  fi
}

add_cargo_bin_to_path

export RUSTUP_AUTO_INSTALL=0

current_rustc_version() {
  if ! command -v rustc >/dev/null 2>&1; then
    return 1
  fi
  rustc --version 2>/dev/null | awk '{ print $2 }'
}

FOUND="$(current_rustc_version || true)"
if [ "${FOUND}" = "${REQUIRED}" ]; then
  echo "rustc ${FOUND} matches PINNED_RUSTC_VERSION."
  exit 0
fi

OS="$(uname -s)"
if [ "${OS}" = "Darwin" ]; then
  if [ -z "${FOUND}" ]; then
    echo "rustc is not installed on this macOS runner (expected ${REQUIRED}). Refusing to install automatically; install ${REQUIRED} on the runner or update PINNED_RUSTC_VERSION in scripts/native/build-vec.ts and RUST_VERSION in Dockerfile." >&2
  else
    echo "Expected rustc ${REQUIRED} on macOS runner, found ${FOUND}. Refusing to install automatically; update PINNED_RUSTC_VERSION in scripts/native/build-vec.ts and RUST_VERSION in Dockerfile (or update the runner)." >&2
  fi
  exit 1
fi

if [ "${OS}" != "Linux" ]; then
  echo "Unsupported OS for ensure-ci-rustc.sh: ${OS}" >&2
  exit 1
fi

if ! command -v rustup >/dev/null 2>&1; then
  echo "Installing rustup + rustc ${REQUIRED} on ephemeral Linux runner..."
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain "${REQUIRED}"
  add_cargo_bin_to_path
else
  echo "Installing rustc ${REQUIRED} via rustup on ephemeral Linux runner (found: ${FOUND:-none})..."
  rustup toolchain install "${REQUIRED}" --profile minimal --no-self-update
  rustup default "${REQUIRED}"
fi

FOUND_AFTER="$(current_rustc_version || true)"
if [ "${FOUND_AFTER}" != "${REQUIRED}" ]; then
  echo "Expected rustc ${REQUIRED} after install, found ${FOUND_AFTER:-none}." >&2
  exit 1
fi
echo "Ready with rustc ${FOUND_AFTER}."
