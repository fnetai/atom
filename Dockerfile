# DI12: distroless nonroot container image for avioos (`ghcr.io/fnetai/avioos`).
# Runs strictly as distroless `nonroot` (uid 65532) with no shell, `/data` owned by 65532 (mode 0700),
# `AVIOOS_UPDATES=no`, `AVIOOS_KEY_IN_ENVIRONMENT=no`, and NO listen/plain_http/origin defaults
# so the container starts only with settings A42 and A43 accept.

# All three base images (rust, oven/bun, distroless) are pinned by digest, so a re-run of the
# release's `container` job rebuilds the same image (DI12). BUN_VERSION must equal `.bun-version`,
# and BUN_IMAGE_DIGEST is the digest of `oven/bun:<BUN_VERSION>-debian` (checked by release.test.ts):
# change them together. Keep RUST_VERSION and the `FROM ... rust:` tag+digest in sync with
# PINNED_RUSTC_VERSION in scripts/native/build-vec.ts (checked by workflows.test.ts).
ARG BUN_VERSION=1.5.0
ARG BUN_IMAGE_DIGEST=sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709
ARG RUST_VERSION=1.100.1

# Compile the zero-crate #![no_std] vector-scan library natively per $TARGETPLATFORM.
FROM --platform=$TARGETPLATFORM rust:1.100.1-slim-bookworm@sha256:47145dcd375f5f2a29b245a79009b5a341c6001cf42e9bff5f5e5ab9f4abf16a AS vec-builder
ARG RUST_VERSION
ARG TARGETARCH
WORKDIR /src
COPY native/vec/scan.rs native/vec/scan.rs
RUN set -eu; \
    RUSTC_VER="$(rustc --version)"; \
    case "${RUSTC_VER}" in \
      "rustc ${RUST_VERSION} "*) ;; \
      *) echo "Expected rustc ${RUST_VERSION}, got: ${RUSTC_VER}" >&2; exit 1 ;; \
    esac; \
    case "${TARGETARCH:-}" in \
      arm64) RUST_TARGET="aarch64-unknown-linux-gnu"; EXTRA_RUSTC_FLAGS="" ;; \
      amd64|"") RUST_TARGET="x86_64-unknown-linux-gnu"; EXTRA_RUSTC_FLAGS="-C link-self-contained=no" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH:-}" >&2; exit 1 ;; \
    esac; \
    SYSROOT="$(rustc --print sysroot)"; \
    HOST="$(rustc -vV | awk '/^host:/ { print $2 }')"; \
    LLD="${SYSROOT}/lib/rustlib/${HOST}/bin/rust-lld"; \
    test -x "${LLD}"; \
    mkdir -p /out; \
    rustc native/vec/scan.rs \
      --crate-name avioos_vec \
      --crate-type=cdylib \
      --edition=2021 \
      --target "${RUST_TARGET}" \
      -C opt-level=3 \
      -C lto=fat \
      -C codegen-units=1 \
      -C panic=abort \
      -D warnings \
      -C "linker=${LLD}" \
      -C linker-flavor=ld.lld \
      ${EXTRA_RUSTC_FLAGS} \
      -C default-linker-libraries=no \
      -C relocation-model=pic \
      -C link-arg=-znoexecstack \
      -C link-arg=-zrelro \
      -C link-arg=-znow \
      -o /out/libavioos_vec.so.unstripped; \
    rustc native/vec/scan.rs \
      --crate-name avioos_vec \
      --crate-type=cdylib \
      --edition=2021 \
      --target "${RUST_TARGET}" \
      -C opt-level=3 \
      -C lto=fat \
      -C codegen-units=1 \
      -C panic=abort \
      -D warnings \
      -C "linker=${LLD}" \
      -C linker-flavor=ld.lld \
      ${EXTRA_RUSTC_FLAGS} \
      -C default-linker-libraries=no \
      -C relocation-model=pic \
      -C link-arg=-znoexecstack \
      -C link-arg=-zrelro \
      -C link-arg=-znow \
      -C strip=symbols \
      -o /out/libavioos_vec.so; \
    UNDEF="$(nm -D --undefined-only /out/libavioos_vec.so)"; \
    if [ -n "${UNDEF}" ]; then echo "Unexpected undefined symbols: ${UNDEF}" >&2; exit 1; fi; \
    ALL_SYMS="$(nm /out/libavioos_vec.so.unstripped)"; \
    if printf '%s\n' "${ALL_SYMS}" | grep -Eq 'panicking|rust_begin_unwind|libc|memcpy|memmove|memset'; then \
      echo "Forbidden symbol in unstripped libavioos_vec.so" >&2; exit 1; \
    fi; \
    DYN_SEC="$(readelf -d /out/libavioos_vec.so)"; \
    if printf '%s\n' "${DYN_SEC}" | grep -Eq 'NEEDED|TEXTREL|EXECSTACK'; then \
      echo "Unexpected ELF dynamic entries: ${DYN_SEC}" >&2; exit 1; \
    fi; \
    PH_SEC="$(readelf -lW /out/libavioos_vec.so)"; \
    if printf '%s\n' "${PH_SEC}" | grep -Eq 'GNU_STACK.*RWE'; then \
      echo "Executable GNU_STACK in libavioos_vec.so" >&2; exit 1; \
    fi; \
    rm -f /out/libavioos_vec.so.unstripped; \
    chmod 0755 /out/libavioos_vec.so

# Run the builder natively on $BUILDPLATFORM and cross-compile via `bun build --target`
# so multi-arch arm64 builds never execute Bun's JSC engine under QEMU emulation.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION}-debian@${BUN_IMAGE_DIGEST} AS builder
WORKDIR /src

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .

ARG AVIOOS_VERSION=0.0.0-dev
ARG AVIOOS_CHANNEL=dev
ARG AVIOOS_COMMIT=unknown
ARG TARGETARCH

RUN set -eu; \
    case "${TARGETARCH:-}" in \
      arm64) BUN_TARGET="bun-linux-arm64" ;; \
      amd64|"") BUN_TARGET="bun-linux-x64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH:-}" >&2; exit 1 ;; \
    esac; \
    mkdir -p /rootfs/usr/local/bin /rootfs/data/files; \
    bun build --compile --target="${BUN_TARGET}" \
      --splitting --minify-whitespace --minify-syntax --public-path / \
      --no-compile-autoload-dotenv \
      --no-compile-autoload-bunfig \
      --no-compile-autoload-tsconfig \
      --no-compile-autoload-package-json \
      --define "__AVIOOS_VERSION__=\"${AVIOOS_VERSION}\"" \
      --define "__AVIOOS_CHANNEL__=\"${AVIOOS_CHANNEL}\"" \
      --define "__AVIOOS_COMMIT__=\"${AVIOOS_COMMIT}\"" \
      src/cli/main.ts --outfile /rootfs/usr/local/bin/avioos; \
    chmod 0755 /rootfs/usr/local/bin/avioos; \
    chown -R 65532:65532 /rootfs/data; \
    chmod 0700 /rootfs/data /rootfs/data/files

COPY --from=vec-builder /out/libavioos_vec.so /rootfs/usr/local/lib/avioos/libavioos_vec.so
RUN chmod 0755 /rootfs/usr/local/lib/avioos/libavioos_vec.so

# Distroless Debian 12 nonroot (glibc + dynamic loader, no shell, uid 65532).
# Copying `/rootfs` into `/` preserves mode 0700 and uid/gid 65532 on `/data` and `/data/files`.
FROM gcr.io/distroless/base-debian12:nonroot@sha256:7f0c72cd138b442ae0deeb69c08b1acf5525439ba251a49ad93c320a061567e5

COPY --from=builder /rootfs /

ENV AVIOOS_STORE=/data/atom.db \
    AVIOOS_FILES=/data/files \
    AVIOOS_UPDATES=no \
    AVIOOS_KEY_IN_ENVIRONMENT=no

VOLUME ["/data"]
EXPOSE 4280

USER nonroot:nonroot
ENTRYPOINT ["/usr/local/bin/avioos"]
CMD ["serve"]
