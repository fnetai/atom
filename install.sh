#!/bin/sh
# DI11, DI15: installs avioos from a pinned versioned release tag (never a moving tag).
# - On macOS: installs ~/Applications/avioos.app (verified SHA-256 + designated Developer ID signature)
#   and links ~/.local/bin/avioos to ~/Applications/avioos.app/Contents/MacOS/avioos.
# - On Linux: installs ~/.local/bin/avioos (verified SHA-256).
# Entire installer is one function called on its last line so a download cut short runs nothing.

main() {
  set -eu

  REPO="${AVIOOS_REPO:-fnetai/atom}"
  VERSION="${AVIOOS_VERSION:-}"
  CHANNEL="${AVIOOS_CHANNEL:-}"
  RELEASE_HOST="${AVIOOS_RELEASE_HOST:-https://github.com}"
  BASE_URL="${AVIOOS_DOWNLOAD_BASE:-}"
  INSTALL_DIR="${AVIOOS_INSTALL_DIR:-$HOME/.local/bin}"
  APP_DIR="${AVIOOS_APP_DIR:-$HOME/Applications}"

  # DI15: pinned Apple Developer ID Team ID (10 uppercase alphanumeric chars), set by maintainer
  # alongside the Ed25519 public keys per `.justai/expert/how/set-up-releases.md` Step 5.
  APPLE_TEAM_ID="MWDNLBPYH3"

  need_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
      printf 'avioos install: "%s" is needed to install avioos, but was not found on your PATH.\n' "$1" >&2
      exit 1
    fi
  }

  need_cmd curl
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

  # Strip trailing slashes from a path (unless it is "/").
  strip_slashes() {
    p="$1"
    while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do
      p="${p%/}"
    done
    printf '%s\n' "$p"
  }

  INSTALL_DIR="$(strip_slashes "$INSTALL_DIR")"

  # Detect OS and architecture (including Rosetta -> darwin-arm64 and Linux musl -> -musl).
  OS="$(uname -s)"
  ARCH="$(uname -m)"

  case "$OS" in
    Darwin)
      PLATFORM="darwin"
      if [ "$ARCH" = "x86_64" ] && [ "$(/usr/sbin/sysctl -in sysctl.proc_translated 2>/dev/null || printf 0)" = "1" ]; then
        ARCH="arm64"
      fi
      if [ "$ARCH" != "arm64" ]; then
        printf 'avioos install: avioos runs on Macs with Apple silicon.\n' >&2
        exit 1
      fi
      DARWIN_REL="$(uname -r)"
      DARWIN_MAJOR="${DARWIN_REL%%.*}"
      case "$DARWIN_MAJOR" in
        ''|*[!0-9]*) DARWIN_MAJOR=0 ;;
      esac
      if [ "$DARWIN_MAJOR" -lt 25 ]; then
        printf 'avioos install: avioos needs macOS 26 or later.\n' >&2
        exit 1
      fi
      need_cmd unzip
      need_cmd ditto
      ;;
    Linux)
      PLATFORM="linux"
      need_cmd gzip
      ;;
    *)
      printf 'avioos install: %s is not supported yet. avioos runs on macOS 26+ (Apple silicon) and Linux.\n' "$OS" >&2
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
  if [ "$PLATFORM" = "darwin" ]; then
    ASSET="avioos-${TARGET}.zip"
    APP_DIR="$(strip_slashes "$APP_DIR")"
    if ! match_re "$APP_DIR" '^/[^[:cntrl:]]+$'; then
      printf 'avioos install: AVIOOS_APP_DIR must be an absolute path without control characters.\n' >&2
      exit 1
    fi
    LSREGISTER="${AVIOOS_LSREGISTER:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}"
    if ! match_re "$LSREGISTER" '^/[^[:cntrl:]]+$'; then
      printf 'avioos install: AVIOOS_LSREGISTER must be an absolute path without control characters.\n' >&2
      exit 1
    fi
  else
    ASSET="avioos-${TARGET}.gz"
  fi

  # Prepare temp directory before any network request so cleanup always removes temp files and staging dirs.
  TMP_BASE="${TMPDIR:-/tmp}"
  TMP_BASE="${TMP_BASE%/}"
  TMP_DIR="$(mktemp -d "${TMP_BASE}/avioos-install.XXXXXX")"
  TMP_BIN=""
  STAGE_DIR=""
  TMP_LINK=""
  cleanup() {
    [ -n "$TMP_BIN" ] && rm -rf "$TMP_BIN"
    [ -n "$STAGE_DIR" ] && rm -rf "$STAGE_DIR"
    [ -n "$TMP_LINK" ] && rm -f "$TMP_LINK"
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

  # Validate a target installation directory (refuse symlinks, require user ownership & no group/other write).
  ensure_safe_dir() {
    dir="$1"
    if [ -L "$dir" ]; then
      printf 'avioos install: won'\''t install into %s because it is a symlink directory.\n' "$dir" >&2
      exit 1
    fi
    if [ ! -d "$dir" ]; then
      (umask 022 && mkdir -p "$dir")
      chmod 0755 "$dir"
    fi
    if [ ! -w "$dir" ]; then
      printf 'avioos install: cannot write to %s.\n' "$dir" >&2
      exit 1
    fi
    check="$dir"
    case "$check" in
      /*) ;;
      *) check="./$check" ;;
    esac
    safe="$(find "$check" -prune -type d -user "$(id -u)" ! -perm -0020 ! -perm -0002 2>/dev/null || true)"
    if [ "$safe" != "$check" ]; then
      printf 'avioos install: won'\''t install into %s because it is not owned by you or is writable by others (fix with: chmod 0755 "%s").\n' "$dir" "$dir" >&2
      exit 1
    fi
  }

  # Pin a specific versioned tag (vMAJOR.MINOR.PATCH[-beta.N]), never a moving channel tag.
  USED_BETA_FALLBACK=0
  if [ -z "$BASE_URL" ]; then
    if ! match_re "$REPO" '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
      printf 'avioos install: "%s" is not a valid repository name.\n' "$REPO" >&2
      exit 1
    fi
    RELEASE_HOST="$(strip_slashes "$RELEASE_HOST")"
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
      printf 'Looking for the newest avioos.\n'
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
    BASE_URL="$(strip_slashes "$BASE_URL")"
    if ! match_re "$BASE_URL" '^https://[^[:space:]@]+$'; then
      printf 'avioos install: download base must be an https:// URL: %s\n' "$BASE_URL" >&2
      exit 1
    fi
  fi

  ensure_safe_dir "$INSTALL_DIR"
  if [ "$PLATFORM" = "darwin" ]; then
    ensure_safe_dir "$APP_DIR"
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
  # At a terminal curl shows how far it is; a download that gets no byte for 30 seconds is given up, as `avioos update` does.
  PROGRESS="-sS"
  if [ -t 2 ] && [ "${TERM:-dumb}" != "dumb" ]; then
    PROGRESS="--progress-bar"
  fi
  if ! curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 5 --connect-timeout 30 --speed-limit 1 --speed-time 30 -fL "$PROGRESS" "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"; then
    printf 'avioos install: could not download %s from %s. Check your connection and try again.\n' "$ASSET" "$BASE_URL" >&2
    exit 1
  fi

  printf 'Checking the download.\n'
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

  if [ "$PLATFORM" = "darwin" ]; then
    # DI15: pre-extract ZIP safety audit (<= 64 entries, avioos.app/... only, no .., no symlinks/suid,
    # no exact or APFS case-insensitive duplicates, total uncompressed <= 512 MiB).
    ZIP_LIST_FILE="${TMP_DIR}/zip-list.txt"
    ZIP_PATHS_FILE="${TMP_DIR}/zip-paths.txt"
    if ! /usr/bin/unzip -Z -l "${TMP_DIR}/${ASSET}" > "$ZIP_LIST_FILE" 2>/dev/null; then
      printf 'avioos install: could not inspect %s before unpacking. Nothing was installed.\n' "$ASSET" >&2
      exit 1
    fi
    if ! awk '
      /^Archive:[[:space:]]/ { next }
      /^Zip file size:[[:space:]]/ { next }
      /^[0-9]+ files?, [0-9]+ bytes uncompressed,/ { summary++; next }
      /^[d-][rwx-]{9}[[:space:]]/ {
        size = $4
        count++
        if (count > 64) { exit 2 }
        if (size !~ /^[0-9]+$/) { exit 4 }
        total += size
        if (total > 536870912) { exit 5 }
        next
      }
      { exit 6 }
      END { if (count == 0 || summary != 1) exit 7 }
    ' "$ZIP_LIST_FILE"; then
      printf 'avioos install: %s failed safety checks before unpacking. Nothing was installed.\n' "$ASSET" >&2
      exit 1
    fi

    if ! /usr/bin/unzip -Z1 "${TMP_DIR}/${ASSET}" > "$ZIP_PATHS_FILE" 2>/dev/null; then
      printf 'avioos install: could not list paths in %s. Nothing was installed.\n' "$ASSET" >&2
      exit 1
    fi
    if ! awk '
      {
        count++
        if (count > 64) { exit 2 }
        p = $0
        if (p == "" || p ~ /[[:cntrl:]\\]/ || p ~ /^\// || p ~ /(^|\/)\.\.?(\/|$)/) { exit 3 }
        if (p !~ /^avioos\.app(\/|$)/ || p ~ /__MACOSX/ || p ~ /(^|\/)\._/) { exit 4 }
        sub(/\/$/, "", p)
        lo = tolower(p)
        if (lo in seen) { exit 5 }
        seen[lo] = 1
      }
      END { if (count == 0) exit 6 }
    ' "$ZIP_PATHS_FILE"; then
      printf 'avioos install: %s contains unsafe or duplicate paths. Nothing was installed.\n' "$ASSET" >&2
      exit 1
    fi

    STAGE_DIR="$(mktemp -d "${APP_DIR}/.avioos.install.XXXXXX")"
    chmod 0700 "$STAGE_DIR"
    if ! /usr/bin/ditto -x -k "${TMP_DIR}/${ASSET}" "$STAGE_DIR"; then
      printf 'avioos install: could not unpack %s. Nothing was installed; please try again.\n' "$ASSET" >&2
      exit 1
    fi

    # Post-extract filesystem audit: only regular files & dirs, zero symlinks/FIFOs/devices/sockets/suid/sgid/group-world-writable.
    BAD_NODES="$(find "$STAGE_DIR" \( ! -type f ! -type d \) -o -perm -4000 -o -perm -2000 -o -perm -1000 -o -perm -0020 -o -perm -0002 2>/dev/null | head -n 1 || true)"
    if [ -n "$BAD_NODES" ] || [ ! -f "${STAGE_DIR}/avioos.app/Contents/MacOS/avioos" ] || [ ! -f "${STAGE_DIR}/avioos.app/Contents/Info.plist" ]; then
      printf 'avioos install: unpacked avioos.app failed integrity checks. Nothing was installed.\n' >&2
      exit 1
    fi
    chmod 0755 "${STAGE_DIR}/avioos.app" "${STAGE_DIR}/avioos.app/Contents/MacOS/avioos"
    if [ -f "${STAGE_DIR}/avioos.app/Contents/Helpers/avioos-notify.app/Contents/MacOS/avioos-notify" ]; then
      chmod 0755 "${STAGE_DIR}/avioos.app/Contents/Helpers/avioos-notify.app/Contents/MacOS/avioos-notify"
    fi

    # DI15: verify designated Apple Developer ID code signature via absolute /usr/bin/codesign (no CLT needed).
    if ! match_re "$APPLE_TEAM_ID" '^[A-Z0-9]{10}$'; then
      printf 'avioos install: Apple Developer ID Team ID is not configured in install.sh. Nothing was installed.\n' >&2
      exit 1
    fi
    CODESIGN_REQ='=anchor apple generic and identifier "com.avioos.avioos" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "'"$APPLE_TEAM_ID"'"'
    if ! /usr/bin/codesign --verify --deep --strict -R "$CODESIGN_REQ" "${STAGE_DIR}/avioos.app" >/dev/null 2>&1; then
      printf 'avioos install: avioos.app failed macOS code-signature verification. Nothing was installed.\n' >&2
      exit 1
    fi
    HELPERS_STAGE="${STAGE_DIR}/avioos.app/Contents/Helpers"
    HELPER_STAGE="${HELPERS_STAGE}/avioos-notify.app"
    if [ -L "$HELPERS_STAGE" ] || { [ -e "$HELPERS_STAGE" ] && [ ! -d "$HELPERS_STAGE" ]; }; then
      printf 'avioos install: avioos.app Contents/Helpers failed integrity checks. Nothing was installed.\n' >&2
      exit 1
    fi
    if [ -L "$HELPER_STAGE" ] || { [ -e "$HELPER_STAGE" ] && [ ! -d "$HELPER_STAGE" ]; }; then
      printf 'avioos install: avioos-notify.app failed integrity checks. Nothing was installed.\n' >&2
      exit 1
    fi
    if [ -d "$HELPER_STAGE" ]; then
      HELPER_CODESIGN_REQ='=anchor apple generic and identifier "com.avioos.avioos.notify" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "'"$APPLE_TEAM_ID"'"'
      if ! /usr/bin/codesign --verify --strict -R "$HELPER_CODESIGN_REQ" "$HELPER_STAGE" >/dev/null 2>&1; then
        printf 'avioos install: avioos-notify.app failed macOS code-signature verification. Nothing was installed.\n' >&2
        exit 1
      fi
    fi

    APP_PATH="${APP_DIR}/avioos.app"
    if [ -L "$APP_PATH" ] || { [ -e "$APP_PATH" ] && [ ! -d "$APP_PATH" ]; }; then
      printf 'avioos install: %s exists and is not a real avioos.app folder. Nothing was installed.\n' "$APP_PATH" >&2
      exit 1
    fi
    if [ -d "${INSTALL_DIR}/avioos" ] && [ ! -L "${INSTALL_DIR}/avioos" ]; then
      printf 'avioos install: %s/avioos is a directory; refusing to overwrite it.\n' "$INSTALL_DIR" >&2
      exit 1
    fi

    printf 'Putting it in place.\n'
    # Safely replace any existing avioos.app without POSIX `mv` nesting inside the old folder.
    if [ -d "$APP_PATH" ]; then
      SAFE_OLD="$(find "$APP_PATH" -prune -type d -user "$(id -u)" 2>/dev/null || true)"
      if [ "$SAFE_OLD" != "$APP_PATH" ]; then
        printf 'avioos install: existing %s is not owned by you. Nothing was installed.\n' "$APP_PATH" >&2
        exit 1
      fi
      mv "$APP_PATH" "${STAGE_DIR}/old.app"
      if ! mv "${STAGE_DIR}/avioos.app" "$APP_PATH"; then
        mv "${STAGE_DIR}/old.app" "$APP_PATH" 2>/dev/null || true
        printf 'avioos install: could not place avioos.app into %s.\n' "$APP_DIR" >&2
        exit 1
      fi
    else
      mv "${STAGE_DIR}/avioos.app" "$APP_PATH"
    fi
    rm -rf "$STAGE_DIR"
    STAGE_DIR=""

    # Remove any legacy pre-bundle `~/.local/bin/avioos.previous` regular file (never following symlinks).
    if [ -f "${INSTALL_DIR}/avioos.previous" ] && [ ! -L "${INSTALL_DIR}/avioos.previous" ]; then
      rm -f "${INSTALL_DIR}/avioos.previous"
    fi

    # Best-effort LaunchServices registration so Login Items immediately recognizes `com.avioos.avioos`
    # and Notification Center recognizes nested `com.avioos.avioos.notify` (AG15, DI15).
    if [ -f "$LSREGISTER" ] && [ -x "$LSREGISTER" ]; then
      "$LSREGISTER" -f "$APP_PATH" >/dev/null 2>&1 || true
      if [ -d "${APP_PATH}/Contents/Helpers/avioos-notify.app" ] && [ ! -L "${APP_PATH}/Contents/Helpers/avioos-notify.app" ]; then
        "$LSREGISTER" -f "${APP_PATH}/Contents/Helpers/avioos-notify.app" >/dev/null 2>&1 || true
      fi
    fi

    # Atomically place the CLI symlink `~/.local/bin/avioos -> ~/Applications/avioos.app/Contents/MacOS/avioos`.
    TMP_LINK="${INSTALL_DIR}/.avioos.link.$$"
    rm -f "$TMP_LINK"
    ln -s "${APP_PATH}/Contents/MacOS/avioos" "$TMP_LINK"
    mv -f "$TMP_LINK" "${INSTALL_DIR}/avioos"
    TMP_LINK=""

    if [ -n "$VERSION" ]; then
      printf 'Installed avioos %s to %s\n' "$VERSION" "$APP_PATH"
    else
      printf 'Installed avioos to %s\n' "$APP_PATH"
    fi
    printf 'Command-line tool: %s/avioos\n' "$INSTALL_DIR"

    case ":${PATH:-}:" in
      *":${INSTALL_DIR}:"*) ;;
      *)
        printf '\n%s is not in your PATH. Add it to ~/.zshrc:\n' "$INSTALL_DIR"
        printf '  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
        ;;
    esac

    # If existing launchd agents are present (e.g. migrating from a pre-bundle install), guide the user to switch them.
    EXISTING_PLISTS="$(find "${HOME}/Library/LaunchAgents" -maxdepth 1 -type f -name 'com.avioos.*.plist' 2>/dev/null || true)"
    if [ -n "$EXISTING_PLISTS" ]; then
      printf '\nTo switch your running avioos to the new app, run:\n  avioos start\n'
      EXTRA_PROFILES="$(printf '%s\n' "$EXISTING_PLISTS" | grep -v '/com\.avioos\.default\.plist$' || true)"
      if [ -n "$EXTRA_PROFILES" ]; then
        printf 'For any other profiles, run: avioos --profile <name> start\n'
      fi
    else
      printf '\nStart avioos when ready with:\n  avioos start\n'
    fi
  else
    printf 'Putting it in place.\n'
    # Linux: unpack into a sibling temp file inside INSTALL_DIR and atomically rename into place.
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
  fi
}

main "$@"
