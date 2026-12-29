// Shared test settings helper: gives tests a short 1 s shutdown drain so a stalled
// request cannot blow past bun test's default 5 s afterAll timeout (CL14 keeps 25 s in production),
// and defaults `AVIOOS_UPDATES` to `"no"` so tests never touch the network for updates unless opted in.

import { readSettings, type StartSettings } from "../settings";

export const TEST_SHUTDOWN_SECONDS = "1";

/** Reads server settings for tests with `AVIOOS_SHUTDOWN_SECONDS=1` and `AVIOOS_UPDATES="no"` defaults. */
export function testSettings(
  values: Record<string, string | undefined> = {},
  options?: Parameters<typeof readSettings>[1],
): StartSettings {
  return readSettings({ AVIOOS_SHUTDOWN_SECONDS: TEST_SHUTDOWN_SECONDS, AVIOOS_UPDATES: "no", ...values }, options);
}
