# DI12: distroless nonroot container image for avioos (`ghcr.io/fnetai/avioos`).
# Runs strictly as distroless `nonroot` (uid 65532) with no shell, `/data` owned by 65532 (mode 0700),
# `AVIOOS_UPDATES=no`, `AVIOOS_KEY_IN_ENVIRONMENT=no`, and NO listen/plain_http/origin defaults
# so the container starts only with settings A42 and A43 accept.

# Both base images are pinned by digest, so a re-run of the release's `container` job rebuilds the
# same image (DI12). BUN_VERSION must equal `.bun-version`, and BUN_IMAGE_DIGEST is the digest of
# `oven/bun:<BUN_VERSION>-debian` (checked by release.test.ts): change them together.
ARG BUN_VERSION=1.5.0
ARG BUN_IMAGE_DIGEST=sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709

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
