// DI1, DI6: build-time version, channel, and commit metadata for `avioos --version`.
// Release builds inject these via `bun build --define`; source builds default to dev.

declare const __AVIOOS_VERSION__: string | undefined;
declare const __AVIOOS_CHANNEL__: string | undefined;
declare const __AVIOOS_COMMIT__: string | undefined;

export type ReleaseChannel = "stable" | "beta" | "dev";

export interface VersionInfo {
  version: string;
  channel: ReleaseChannel;
  commit: string;
}

function readChannel(): ReleaseChannel {
  const raw = typeof __AVIOOS_CHANNEL__ === "string" ? __AVIOOS_CHANNEL__ : "dev";
  if (raw === "stable" || raw === "beta" || raw === "dev") return raw;
  return "dev";
}

export function versionInfo(): VersionInfo {
  return {
    version: typeof __AVIOOS_VERSION__ === "string" && __AVIOOS_VERSION__ !== "" ? __AVIOOS_VERSION__ : "0.0.0-dev",
    channel: readChannel(),
    commit: typeof __AVIOOS_COMMIT__ === "string" && __AVIOOS_COMMIT__ !== "" ? __AVIOOS_COMMIT__ : "unknown",
  };
}
