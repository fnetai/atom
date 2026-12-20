# Local Linux preflight image (`atom-preflight:bun1.5.0`) matching `.bun-version` and CI's full tier:
# Bun 1.5.0 on Debian with git, curl, procps, and headless Chromium so every test file
# (including all Chrome shell-* suites, CLI release/git tests, all 10 store format legs,
# bench/targets.ts, single-binary build, and check-idle.ts) runs identically to ubuntu-latest CI.
FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      curl \
      fonts-dejavu-core \
      git \
      procps \
 && rm -rf /var/lib/apt/lists/*

ENV CHROME_BIN=/usr/bin/chromium
