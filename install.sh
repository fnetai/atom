#!/bin/sh
# DI11: installs avioos into ~/.local/bin/avioos from a pinned versioned release tag (never a moving tag).
# Entire installer is one function called on the last line so a download cut short runs nothing.

main() {
  set -eu

  REPO="${AVIOOS_REPO:-fnetai/atom}"
  VERSION="${AVIOOS_VERSION:-}"
  BASE_URL="${AVIOOS_DOWNLOAD_BASE:-}"
  INSTALL_DIR="${AVIOOS_INSTALL_DIR:-$HOME/.local/bin}"

  need_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
      printf 'avioos install: required command not found: %s\n' "$1" >&2
      exit 1
    fi
  }

  need_cmd curl
  need_cmd gzip
  need_cmd mktemp
  need_cmd find
  need_cmd id
  need_cmd awk
  need_cmd grep

  if command -v sha256sum >/dev/null 2>&1; then
    sha256_of() { sha256sum "$1" | awk '{print $1}'; }
  elif command -v shasum >/dev/null 2>&1; then
    sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
  else
    printf 'avioos install: need sha256sum or shasum to verify download\n' >&2
    exit 1
  fi

  # Strip trailing slashes from INSTALL_DIR (unless it is "/").
  while [ "$INSTALL_DIR" != "/" ] && [ "${INSTALL_DIR%/}" != "$INSTALL_DIR" ]; do
    INSTALL_DIR="${INSTALL_DIR%/}"
  done

  # Detect OS and architecture (including Rosetta -> darwin-arm64 and Linux musl -> -musl).
  OS="$(uname -s)"
  ARCH="$(uname -m)"

  case "$OS" in
    Darwin)
      PLATFORM="darwin"
      if [ "$ARCH" = "x86_64" ] && [ "$(/usr/sbin/sysctl -in sysctl.proc_translated 2>/dev/null || printf 0)" = "1" ]; then
        ARCH="arm64"
      fi
      ;;
    Linux)
      PLATFORM="linux"
      ;;
    *)
      printf 'avioos install: unsupported operating system: %s (macOS 15+ and Linux only)\n' "$OS" >&2
      exit 1
      ;;
  esac

  case "$ARCH" in
    arm64|aarch64) ARCH_NAME="arm64" ;;
    x86_64|amd64)  ARCH_NAME="x64" ;;
    *)
      printf 'avioos install: unsupported architecture: %s\n' "$ARCH" >&2
      exit 1
      ;;
  esac

  LIBC_SUFFIX=""
  if [ "$PLATFORM" = "linux" ]; then
    LDD_OUT="$(ldd --version 2>&1 || true)"
    if printf '%s\n' "$LDD_OUT" | grep -qi musl; then
      LIBC_SUFFIX="-musl"
    elif ! printf '%s\n' "$LDD_OUT" | grep -Eqi 'glibc|gnu libc'; then
      if ls /lib/ld-musl-*.so.1 >/dev/null 2>&1; then
        LIBC_SUFFIX="-musl"
      fi
    fi
  fi

  TARGET="${PLATFORM}-${ARCH_NAME}${LIBC_SUFFIX}"
  ASSET="avioos-${TARGET}.gz"

  # Pin a specific versioned tag (vMAJOR.MINOR.PATCH[-beta.N]), never a moving channel tag.
  if [ -z "$BASE_URL" ]; then
    if ! printf '%s\n' "$REPO" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
      printf 'avioos install: invalid repository name: %s\n' "$REPO" >&2
      exit 1
    fi
    if [ -z "$VERSION" ]; then
      LATEST_URL="$(curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 --connect-timeout 30 -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")"
      VERSION="${LATEST_URL##*/}"
    fi
    if ! printf '%s\n' "$VERSION" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$'; then
      printf 'avioos install: refusing unpinned release tag: %s\n' "$VERSION" >&2
      exit 1
    fi
    BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
  else
    BASE_URL="${BASE_URL%/}"
    if ! printf '%s\n' "$BASE_URL" | grep -Eq '^https://[^[:space:]]+$'; then
      printf 'avioos install: download base must be an https:// URL: %s\n' "$BASE_URL" >&2
      exit 1
    fi
  fi

  # Check symlink BEFORE mkdir -p, then verify directory is owned by this user and not writable by group/others (fail-closed, DI11).
  if [ -L "$INSTALL_DIR" ]; then
    printf 'avioos install: refusing to write into symlink directory: %s\n' "$INSTALL_DIR" >&2
    exit 1
  fi
  if [ ! -d "$INSTALL_DIR" ]; then
    (umask 022 && mkdir -p "$INSTALL_DIR")
    chmod 0755 "$INSTALL_DIR"
  fi
  if [ ! -w "$INSTALL_DIR" ]; then
    printf 'avioos install: cannot write to %s\n' "$INSTALL_DIR" >&2
    exit 1
  fi
  CHECK_DIR="$INSTALL_DIR"
  case "$CHECK_DIR" in
    /*) ;;
    *) CHECK_DIR="./$CHECK_DIR" ;;
  esac
  SAFE_DIR="$(find "$CHECK_DIR" -prune -type d -user "$(id -u)" ! -perm -0020 ! -perm -0002 2>/dev/null || true)"
  if [ "$SAFE_DIR" != "$CHECK_DIR" ]; then
    printf 'avioos install: refusing to write into directory not owned by you or writable by others: %s (fix with: chmod 0755 "%s")\n' "$INSTALL_DIR" "$INSTALL_DIR" >&2
    exit 1
  fi

  TMP_BASE="${TMPDIR:-/tmp}"
  TMP_BASE="${TMP_BASE%/}"
  TMP_DIR="$(mktemp -d "${TMP_BASE}/avioos-install.XXXXXX")"
  TMP_BIN=""
  cleanup() {
    [ -n "$TMP_BIN" ] && rm -f "$TMP_BIN"
    rm -rf "$TMP_DIR"
  }
  trap cleanup EXIT
  trap 'cleanup; exit 130' INT
  trap 'cleanup; exit 143' TERM

  printf 'Downloading %s...\n' "$ASSET"
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 --connect-timeout 30 -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS"
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 --connect-timeout 30 -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"

  EXPECTED_SHA="$(awk -v asset="$ASSET" '$2 == asset { print $1; exit }' "${TMP_DIR}/SHA256SUMS")"
  if ! printf '%s\n' "$EXPECTED_SHA" | grep -Eq '^[0-9a-f]{64}$'; then
    printf 'avioos install: %s missing or invalid SHA-256 in SHA256SUMS\n' "$ASSET" >&2
    exit 1
  fi
  ACTUAL_SHA="$(sha256_of "${TMP_DIR}/${ASSET}")"
  if ! printf '%s\n' "$ACTUAL_SHA" | grep -Eq '^[0-9a-f]{64}$' || [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    printf 'avioos install: SHA-256 mismatch for %s (expected %s, got %s)\n' "$ASSET" "$EXPECTED_SHA" "$ACTUAL_SHA" >&2
    exit 1
  fi

  # Unpack into a sibling temp file inside INSTALL_DIR and atomically rename into place.
  TMP_BIN="$(mktemp "${INSTALL_DIR}/.avioos.new.XXXXXX")"
  if ! gzip -dc "${TMP_DIR}/${ASSET}" > "$TMP_BIN"; then
    printf 'avioos install: failed to unpack %s\n' "$ASSET" >&2
    exit 1
  fi
  chmod 0755 "$TMP_BIN"
  mv -f "$TMP_BIN" "${INSTALL_DIR}/avioos"
  TMP_BIN=""

  printf 'Installed avioos to %s/avioos\n' "$INSTALL_DIR"

  # Never edit shell profile files; print the exact line to add if INSTALL_DIR is not in PATH.
  case ":${PATH:-}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
      printf '\n%s is not in your PATH. Add it to your shell profile:\n' "$INSTALL_DIR"
      printf '  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
      ;;
  esac

  printf '\nStart avioos when ready with:\n  avioos start\n'
}

main "$@"
