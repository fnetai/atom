#!/bin/sh
# DI11: installs avioos into ~/.local/bin/avioos from a pinned versioned release tag (never a moving tag).
# Entire installer is one function called on the last line so a download cut short runs nothing.

main() {
  set -eu

  REPO="${AVIOOS_REPO:-fnetai/atom}"
  VERSION="${AVIOOS_VERSION:-}"
  CHANNEL="${AVIOOS_CHANNEL:-}"
  RELEASE_HOST="${AVIOOS_RELEASE_HOST:-https://github.com}"
  BASE_URL="${AVIOOS_DOWNLOAD_BASE:-}"
  INSTALL_DIR="${AVIOOS_INSTALL_DIR:-$HOME/.local/bin}"

  need_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
      printf 'avioos install: "%s" is needed to install avioos, but was not found on your PATH.\n' "$1" >&2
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
  need_cmd head
  need_cmd wc
  need_cmd tr

  if command -v sha256sum >/dev/null 2>&1; then
    sha256_of() { sha256sum "$1" | awk '{print $1}'; }
  elif command -v shasum >/dev/null 2>&1; then
    sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
  else
    printf 'avioos install: need sha256sum or shasum to verify the download.\n' >&2
    exit 1
  fi

  # Reject newlines and match a single line against a POSIX ERE (guards against line-by-line grep bypass).
  match_re() {
    case "$1" in
      *"
"*) return 1 ;;
    esac
    printf '%s\n' "$1" | LC_ALL=C grep -Eq "$2"
  }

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
      printf 'avioos install: %s is not supported yet. avioos runs on macOS 15+ and Linux.\n' "$OS" >&2
      exit 1
      ;;
  esac

  case "$ARCH" in
    arm64|aarch64) ARCH_NAME="arm64" ;;
    x86_64|amd64)  ARCH_NAME="x64" ;;
    *)
      printf 'avioos install: %s is not supported yet (supported: arm64, x86_64).\n' "$ARCH" >&2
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

  # Prepare temp directory before any network request so cleanup always removes temp files.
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

  # Fetch a channel pointer's release.json (<= 64 KiB) and extract its pinned `v<version>` tag.
  fetch_channel_version() {
    ch="$1"
    rel_file="${TMP_DIR}/release-${ch}.json"
    rm -f "$rel_file"
    if ! curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 --connect-timeout 30 --max-time 60 --max-filesize 65536 -fsSL \
      "${RELEASE_HOST}/${REPO}/releases/download/${ch}/release.json" 2>/dev/null | head -c 65537 > "$rel_file"; then
      rm -f "$rel_file"
      return 1
    fi
    sz="$(wc -c < "$rel_file" | tr -d '[:space:]')"
    if [ -z "$sz" ] || [ "$sz" -eq 0 ] || [ "$sz" -gt 65536 ]; then
      rm -f "$rel_file"
      return 1
    fi
    parsed="$(awk '
      { buf = buf "\n" $0 }
      END {
        v = ""; c = ""
        if (match(buf, /"version"[[:space:]]*:[[:space:]]*"[^"\r\n]*"/)) {
          s = substr(buf, RSTART, RLENGTH)
          sub(/^"version"[[:space:]]*:[[:space:]]*"/, "", s)
          sub(/"$/, "", s)
          v = s
        }
        if (match(buf, /"channel"[[:space:]]*:[[:space:]]*"[^"\r\n]*"/)) {
          s = substr(buf, RSTART, RLENGTH)
          sub(/^"channel"[[:space:]]*:[[:space:]]*"/, "", s)
          sub(/"$/, "", s)
          c = s
        }
        printf "%s %s\n", v, c
      }
    ' "$rel_file")"
    raw_ver="${parsed%% *}"
    raw_ch="${parsed#* }"
    if [ "$raw_ch" != "$ch" ]; then
      return 1
    fi
    if [ "$ch" = "stable" ]; then
      if ! match_re "$raw_ver" '^[0-9]+\.[0-9]+\.[0-9]+$'; then
        return 1
      fi
    elif [ "$ch" = "beta" ]; then
      if ! match_re "$raw_ver" '^[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$'; then
        return 1
      fi
    else
      return 1
    fi
    printf 'v%s\n' "$raw_ver"
  }

  # Pin a specific versioned tag (vMAJOR.MINOR.PATCH[-beta.N]), never a moving channel tag.
  USED_BETA_FALLBACK=0
  if [ -z "$BASE_URL" ]; then
    if ! match_re "$REPO" '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
      printf 'avioos install: "%s" is not a valid repository name.\n' "$REPO" >&2
      exit 1
    fi
    while [ "${RELEASE_HOST%/}" != "$RELEASE_HOST" ]; do
      RELEASE_HOST="${RELEASE_HOST%/}"
    done
    if ! match_re "$RELEASE_HOST" '^https://[^[:space:]@]+$'; then
      printf 'avioos install: release host must be an https:// URL: %s\n' "$RELEASE_HOST" >&2
      exit 1
    fi
    if [ -n "$CHANNEL" ] && [ "$CHANNEL" != "stable" ] && [ "$CHANNEL" != "beta" ]; then
      printf 'avioos install: unknown channel "%s" (use stable or beta, or pass AVIOOS_VERSION=v0.1.0-beta.1).\n' "$CHANNEL" >&2
      exit 1
    fi

    if [ -n "$VERSION" ]; then
      if ! match_re "$VERSION" '^v[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$'; then
        printf 'avioos install: "%s" is not a pinned release version (expected e.g. AVIOOS_VERSION=v0.1.0-beta.1).\n' "$VERSION" >&2
        exit 1
      fi
    else
      if [ -z "$CHANNEL" ] || [ "$CHANNEL" = "stable" ]; then
        LATEST_URL="$(curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 --connect-timeout 30 --max-time 60 -fsSLI -o /dev/null -w '%{url_effective}' "${RELEASE_HOST}/${REPO}/releases/latest" 2>/dev/null || true)"
        case "$LATEST_URL" in
          "${RELEASE_HOST}/${REPO}/releases/tag/"*)
            CANDIDATE="${LATEST_URL##*/}"
            if match_re "$CANDIDATE" '^v[0-9]+\.[0-9]+\.[0-9]+$'; then
              VERSION="$CANDIDATE"
            fi
            ;;
        esac
        if [ -z "$VERSION" ]; then
          VERSION="$(fetch_channel_version stable || true)"
        fi
        if [ -z "$VERSION" ] && [ -z "$CHANNEL" ]; then
          VERSION="$(fetch_channel_version beta || true)"
          if [ -n "$VERSION" ]; then
            USED_BETA_FALLBACK=1
          fi
        fi
      elif [ "$CHANNEL" = "beta" ]; then
        VERSION="$(fetch_channel_version beta || true)"
      fi

      if [ -z "$VERSION" ]; then
        printf 'avioos install: could not find a published avioos release for %s. Check %s/%s/releases or pass a version, for example: AVIOOS_VERSION=v0.1.0-beta.1\n' "$REPO" "$RELEASE_HOST" "$REPO" >&2
        exit 1
      fi
    fi

    if ! match_re "$VERSION" '^v[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$'; then
      printf 'avioos install: "%s" is not a pinned release version (expected e.g. AVIOOS_VERSION=v0.1.0-beta.1).\n' "$VERSION" >&2
      exit 1
    fi
    if [ "$USED_BETA_FALLBACK" -eq 1 ]; then
      printf 'No stable release yet — installing latest beta (%s).\n' "$VERSION"
    fi
    BASE_URL="${RELEASE_HOST}/${REPO}/releases/download/${VERSION}"
  else
    while [ "${BASE_URL%/}" != "$BASE_URL" ]; do
      BASE_URL="${BASE_URL%/}"
    done
    if ! match_re "$BASE_URL" '^https://[^[:space:]@]+$'; then
      printf 'avioos install: download base must be an https:// URL: %s\n' "$BASE_URL" >&2
      exit 1
    fi
  fi

  # Check symlink BEFORE mkdir -p, then verify directory is owned by this user and not writable by group/others (fail-closed, DI11).
  if [ -L "$INSTALL_DIR" ]; then
    printf 'avioos install: won'\''t install into %s because it is a symlink directory.\n' "$INSTALL_DIR" >&2
    exit 1
  fi
  if [ ! -d "$INSTALL_DIR" ]; then
    (umask 022 && mkdir -p "$INSTALL_DIR")
    chmod 0755 "$INSTALL_DIR"
  fi
  if [ ! -w "$INSTALL_DIR" ]; then
    printf 'avioos install: cannot write to %s.\n' "$INSTALL_DIR" >&2
    exit 1
  fi
  CHECK_DIR="$INSTALL_DIR"
  case "$CHECK_DIR" in
    /*) ;;
    *) CHECK_DIR="./$CHECK_DIR" ;;
  esac
  SAFE_DIR="$(find "$CHECK_DIR" -prune -type d -user "$(id -u)" ! -perm -0020 ! -perm -0002 2>/dev/null || true)"
  if [ "$SAFE_DIR" != "$CHECK_DIR" ]; then
    printf 'avioos install: won'\''t install into %s because it is not owned by you or is writable by others (fix with: chmod 0755 "%s").\n' "$INSTALL_DIR" "$INSTALL_DIR" >&2
    exit 1
  fi

  if [ -n "$VERSION" ]; then
    printf 'Downloading %s (%s)...\n' "$ASSET" "$VERSION"
  else
    printf 'Downloading %s...\n' "$ASSET"
  fi
  if ! curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 --connect-timeout 30 --max-time 60 --max-filesize 65536 -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS"; then
    printf 'avioos install: could not download SHA256SUMS from %s. Check your connection or pass AVIOOS_VERSION=v0.1.0-beta.1.\n' "$BASE_URL" >&2
    exit 1
  fi
  if ! curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 --connect-timeout 30 -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"; then
    printf 'avioos install: could not download %s from %s. Check your connection and try again.\n' "$ASSET" "$BASE_URL" >&2
    exit 1
  fi

  EXPECTED_SHA="$(awk -v asset="$ASSET" '$2 == asset { print $1; exit }' "${TMP_DIR}/SHA256SUMS")"
  if ! match_re "$EXPECTED_SHA" '^[0-9a-f]{64}$'; then
    printf 'avioos install: %s is missing a valid SHA-256 checksum in SHA256SUMS.\n' "$ASSET" >&2
    exit 1
  fi
  ACTUAL_SHA="$(sha256_of "${TMP_DIR}/${ASSET}")"
  if ! match_re "$ACTUAL_SHA" '^[0-9a-f]{64}$' || [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    printf 'avioos install: download verification failed for %s (SHA-256 mismatch: expected %s, got %s). Nothing was installed; please try again.\n' "$ASSET" "$EXPECTED_SHA" "$ACTUAL_SHA" >&2
    exit 1
  fi

  # Unpack into a sibling temp file inside INSTALL_DIR and atomically rename into place.
  TMP_BIN="$(mktemp "${INSTALL_DIR}/.avioos.new.XXXXXX")"
  if ! gzip -dc "${TMP_DIR}/${ASSET}" > "$TMP_BIN"; then
    printf 'avioos install: could not unpack %s. Nothing was installed; please try again.\n' "$ASSET" >&2
    exit 1
  fi
  chmod 0755 "$TMP_BIN"
  mv -f "$TMP_BIN" "${INSTALL_DIR}/avioos"
  TMP_BIN=""

  if [ -n "$VERSION" ]; then
    printf 'Installed avioos %s to %s/avioos\n' "$VERSION" "$INSTALL_DIR"
  else
    printf 'Installed avioos to %s/avioos\n' "$INSTALL_DIR"
  fi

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
