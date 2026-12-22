// PT16: in-process local OS capability probe for `avioos status` (zero unauthenticated HTTP
// exposure). Reports structured `process_tracking` in `--json` and triggers the plain human
// fallback sentence in text output when degraded.

import { bindLinuxLibc, type LinuxLibc } from "./linux-reaper";
import { bindMacLibSystem, probeMacFlavor17, type MacLibSystem } from "./macos-proc";

export type ProcessTrackingDetail =
  | "flavor17_unavailable"
  | "subreaper_unavailable"
  | "waitpid_unavailable";

export type ProcessTrackingMode =
  | "macos.uniqueid_notefork"
  | "macos.uniqueid"
  | "macos.pid_starttime"
  | "linux.subreaper"
  | "linux.pid1"
  | "linux.pid_starttime";

export interface ProcessTrackingStatus {
  platform: "darwin" | "linux";
  mode: ProcessTrackingMode;
  degraded: boolean;
  detail?: ProcessTrackingDetail;
}

export interface ProbeTrackingOptions {
  platform?: NodeJS.Platform;
  selfPid?: number;
  running: boolean;
  servicePid?: number;
  /** Injectable Linux libc binding for cross-platform unit tests. */
  linuxLibc?: LinuxLibc | null;
  /** Injectable macOS libSystem binding for cross-platform unit tests. */
  macLib?: MacLibSystem | null;
}

/**
 * PT16: probes the local OS tracking capability for `avioos status` across both macOS and Linux.
 * macOS reports `macos.uniqueid` (upgraded to `macos.uniqueid_notefork` if PR (f) adds PT15) or
 * `macos.pid_starttime` (`flavor17_unavailable`); Linux reports `linux.subreaper`, `linux.pid1`,
 * or `linux.pid_starttime` (`waitpid_unavailable` / `subreaper_unavailable`).
 */
export function probeProcessTracking(opts: ProbeTrackingOptions): ProcessTrackingStatus | null {
  const platform = opts.platform ?? process.platform;
  const selfPid = opts.selfPid ?? process.pid;

  if (platform === "darwin") {
    const lib = opts.macLib !== undefined ? opts.macLib : bindMacLibSystem(platform);
    if (probeMacFlavor17(lib, selfPid)) {
      return {
        platform: "darwin",
        mode: "macos.uniqueid",
        degraded: false,
      };
    }
    return {
      platform: "darwin",
      mode: "macos.pid_starttime",
      degraded: true,
      detail: "flavor17_unavailable",
    };
  }

  if (platform !== "linux") return null;

  const libc = opts.linuxLibc !== undefined ? opts.linuxLibc : bindLinuxLibc(platform);
  if (libc === null) {
    return {
      platform: "linux",
      mode: "linux.pid_starttime",
      degraded: true,
      detail: "waitpid_unavailable",
    };
  }

  if (selfPid === 1 || (opts.running && opts.servicePid === 1)) {
    return {
      platform: "linux",
      mode: "linux.pid1",
      degraded: false,
    };
  }

  // Probe whether PR_SET_CHILD_SUBREAPER is permitted in this OS/seccomp context without leaving
  // the CLI process's subreaper flag mutated if it was originally 0.
  const prior = libc.getChildSubreaper();
  if (prior !== null && prior !== 0) {
    return {
      platform: "linux",
      mode: "linux.subreaper",
      degraded: false,
    };
  }
  const setRes = libc.setChildSubreaper(1);
  if (setRes === 0) {
    if (prior === 0) libc.setChildSubreaper(0);
    return {
      platform: "linux",
      mode: "linux.subreaper",
      degraded: false,
    };
  }

  return {
    platform: "linux",
    mode: "linux.pid_starttime",
    degraded: true,
    detail: "subreaper_unavailable",
  };
}
