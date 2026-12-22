// AG15, DI14: macOS local notification controller for `avioos.app`.
//
// Invariants:
// - Strict recipient boundary: ONLY macOS, local SQLite profile, loopback-only, and ONLY the
//   profile's recorded owner (never cluster/PG, never remote, never another user, never ambiguous).
// - Fixed wording enforced in the helper (`avioos`, `1 request is waiting` / `N requests are waiting`,
//   group `waiting`), carrying ONLY the profile slug in userInfo — zero names, reasons, IDs, or URLs.
// - Rate cap: at most 1 alerting delivery per 10 seconds (coalesced; last count wins).
//   Count-lowering updates (`silent: true`) and `clear` go out immediately.
// - Switch off (`You › Notifications`): `clear-all` once and zero helper spawns thereafter.
// - Logs: count and fixed outcome enum ONLY — never IDs, profile names, agent names, or free text.
// - DI14: zero timers and zero helper spawns at idle.

import type { Id } from "../../../contract/model";
import { resolveSafeNotifyExec } from "../../cli/bundle";
import { spawn, type SpawnedProcess } from "../../process/spawn";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { isPostgresUrl } from "../../kernel/pg-url";
import { PROFILE_NAME_RE } from "../keychain";
import { countWaitingForUser } from "../runs/asks";
import type { Runs } from "../runs/open";
import type { Log } from "../serve";
import { isLoopback, type StartSettings } from "../settings";
import { soleActiveAdministrator } from "../store/users";
import {
  readNotificationProfileState,
  writeNotificationProfileState,
  type NotificationProfileState,
} from "./profile";

export type NotificationPermission = "allowed" | "not_asked" | "denied";

export type HelperRequest =
  | { op: "status" }
  | { op: "request" }
  | { op: "notify"; count: number; profile: string; silent: boolean }
  | { op: "clear" }
  | { op: "clear-all" };

export interface HelperResult {
  ok: boolean;
  status?: NotificationPermission;
  outcome: string;
}

export type HelperRunner = (req: HelperRequest) => Promise<HelperResult>;

export interface NotificationsOptions {
  /** Override platform detection in tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override `process.execPath` when resolving `Contents/Helpers/avioos-notify.app`. */
  execPath?: string;
  /** Override helper invocation in tests (bypasses `Bun.spawn` and macOS Notification Center). */
  runner?: HelperRunner;
  /** Override rate-cap window in ms for deterministic tests (default `10_000`). */
  rateCapMs?: number;
  /** Override helper process timeout in ms (default `5_000`). */
  timeoutMs?: number;
  /** Override monotonic clock in tests (defaults to `Date.now`). */
  now?: () => number;
}

export interface NotificationStatusView {
  supported: boolean;
  enabled?: boolean;
  permission?: NotificationPermission;
  /** True when macOS failed to process a permission request (`AG15`, #188). */
  request_failed?: true;
}

export interface MacNotifications {
  /** Whether this server process satisfies platform + local SQLite + profile + helper eligibility. */
  readonly eligible: boolean;
  /** Records the initial local owner on first setup completion (post-commit hook). */
  recordOwner(userId: Id): void;
  /** Returns status for `GET /api/v1/system/notifications` for `callerId`. */
  statusFor(callerId: Id): Promise<NotificationStatusView>;
  /** Updates the in-app switch (`POST /api/v1/system/notifications`) for `callerId`. */
  setEnabledFor(callerId: Id, enabled: boolean): Promise<NotificationStatusView | null>;
  /** Forces an immediate reconciliation of the owner's waiting count (used by tests & enable flow). */
  syncNow(): Promise<void>;
  /** Cancels timers, unsubscribes commit hooks, kills any in-flight helper, and awaits drain. */
  stop(): Promise<void>;
}

const DEFAULT_RATE_CAP_MS = 10_000;
const DEFAULT_HELPER_TIMEOUT_MS = 5_000;
const MAX_HELPER_STDOUT_BYTES = 2048;

const KNOWN_OUTCOMES = new Set([
  "ok",
  "invalid_input",
  "unknown_op",
  "unexpected_field",
  "invalid_notify",
  "invalid_count",
  "invalid_silent",
  "request_failed",
  "deliver_failed",
  "timeout",
  "spawn_failed",
  "non_zero",
  "invalid_response",
]);

function sanitizeOutcome(raw: unknown): string {
  return typeof raw === "string" && KNOWN_OUTCOMES.has(raw) ? raw : "unknown_error";
}

function isStrictLoopbackOrigin(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    if (u.username !== "" || u.password !== "") return false;
    if (u.pathname !== "/" || u.search !== "" || u.hash !== "") return false;
    if (u.hostname !== "localhost" && u.hostname !== "127.0.0.1") return false;
    const port = Number(u.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

function isEligibleSettings(settings: StartSettings, platform: NodeJS.Platform): boolean {
  if (platform !== "darwin") return false;
  if (isPostgresUrl(settings.store) || settings.store === ":memory:") return false;
  if (settings.profileName === null || !PROFILE_NAME_RE.test(settings.profileName)) return false;
  if (settings.profileDir === null) return false;
  if (settings.tls !== null) return false;
  if (settings.front.length > 0) return false;
  if (!settings.listen.every(isLoopback)) return false;
  if (settings.origin !== null && !isStrictLoopbackOrigin(settings.origin)) return false;
  return true;
}

async function isActiveUser(tx: KernelReader, userId: Id): Promise<boolean> {
  const atom = await tx.get(userId);
  return atom !== null && atom.type === "atom.user" && atom.doc.off !== true;
}

function parsePermission(raw: unknown): NotificationPermission | null {
  if (raw === "allowed" || raw === "not_asked" || raw === "denied") return raw;
  return null;
}

export function openMacNotifications(input: {
  kernel: Kernel;
  runs: Runs;
  settings: StartSettings;
  log: Log;
  now?: () => number;
  options?: NotificationsOptions;
}): MacNotifications {
  const opts = input.options ?? {};
  const platform = opts.platform ?? process.platform;
  const clock = opts.now ?? input.now ?? (() => Date.now());
  const rateCapMs = opts.rateCapMs ?? DEFAULT_RATE_CAP_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;

  const settingsEligible = isEligibleSettings(input.settings, platform);
  const helperExec =
    settingsEligible && opts.runner === undefined
      ? resolveSafeNotifyExec(opts.execPath ?? process.execPath)
      : null;
  const eligible = settingsEligible && (opts.runner !== undefined || helperExec !== null);

  if (!eligible) {
    return {
      eligible: false,
      recordOwner() {},
      async statusFor() {
        return { supported: false };
      },
      async setEnabledFor() {
        return null;
      },
      async syncNow() {},
      async stop() {},
    };
  }

  const profileName = input.settings.profileName!;
  const profileDir = input.settings.profileDir!;
  const execPath = opts.execPath ?? process.execPath;
  let state: NotificationProfileState = readNotificationProfileState(profileDir);
  let cachedPermission: NotificationPermission | "unknown" = "unknown";
  let lastDeliveredCount = 0;
  let lastIncreaseSentAt = Number.NEGATIVE_INFINITY;
  let rateTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingCount: number | null = null;
  let coalesceScheduled = false;
  let reconcileQueued = false;
  let stopped = false;

  let activeChild: SpawnedProcess | null = null;
  let queue: Promise<void> = Promise.resolve();

  // Cache relevant system folder paths lazily (zero startup DB overhead).
  // `runs`, `held`, `agents`, `users`, `groups` live under `system` (`1/<id>`), while `registry` is a root.
  let relevantPaths: string[] | null = null;
  async function loadRelevantPaths(tx: KernelReader): Promise<string[]> {
    if (relevantPaths !== null) return relevantPaths;
    const paths: string[] = [];
    for (const urn of ["runs", "held", "agents", "users", "groups", "registry"]) {
      const place = await tx.placeByUrn(urn);
      if (place !== null) paths.push(place.path);
    }
    relevantPaths = paths;
    return paths;
  }

  function clearRateTimer(): void {
    if (rateTimer !== null) {
      clearTimeout(rateTimer);
      rateTimer = null;
    }
    pendingCount = null;
  }

  async function spawnHelper(req: HelperRequest): Promise<HelperResult> {
    if (stopped) return { ok: false, outcome: "stopped" };
    if (opts.runner !== undefined) {
      try {
        return await opts.runner(req);
      } catch {
        return { ok: false, outcome: "spawn_failed" };
      }
    }
    // Re-validate helper path right before spawn to close post-startup tampering windows.
    const verifiedExec = resolveSafeNotifyExec(execPath);
    if (verifiedExec === null) return { ok: false, outcome: "spawn_failed" };

    // A37: explicit minimal env — never pass AVIOOS_KEY or server secrets to child processes.
    const childEnv: Record<string, string> = {
      PATH: "/usr/bin:/bin",
    };
    if (process.env.HOME !== undefined) childEnv.HOME = process.env.HOME;
    if (process.env.TMPDIR !== undefined) childEnv.TMPDIR = process.env.TMPDIR;

    let proc: SpawnedProcess;
    try {
      proc = spawn([verifiedExec, "--stdin"], {
        stdin: new Response(JSON.stringify(req)),
        stdout: "pipe",
        stderr: "ignore",
        env: childEnv,
      });
    } catch {
      return { ok: false, outcome: "spawn_failed" };
    }

    activeChild = proc;
    let timedOut = false;
    const killTimer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }, timeoutMs);
    killTimer.unref();

    try {
      const [exitCode, stdoutText] = await Promise.all([
        proc.exited,
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      ]);
      if (timedOut) return { ok: false, outcome: "timeout" };
      if (stdoutText.length > MAX_HELPER_STDOUT_BYTES) {
        return { ok: false, outcome: "invalid_response" };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdoutText.trim());
      } catch {
        return { ok: false, outcome: exitCode === 0 ? "invalid_response" : "non_zero" };
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { ok: false, outcome: "invalid_response" };
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.ok === true) {
        const perm = parsePermission(obj.status);
        return {
          ok: true,
          ...(perm !== null ? { status: perm } : {}),
          outcome: "ok",
        };
      }
      return {
        ok: false,
        outcome: sanitizeOutcome(obj.error ?? (exitCode === 0 ? "invalid_response" : "non_zero")),
      };
    } catch {
      return { ok: false, outcome: timedOut ? "timeout" : "spawn_failed" };
    } finally {
      clearTimeout(killTimer);
      if (activeChild === proc) activeChild = null;
    }
  }

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function refreshPermission(): Promise<NotificationPermission> {
    const res = await spawnHelper({ op: "status" });
    if (res.ok && res.status !== undefined) {
      cachedPermission = res.status;
      return res.status;
    }
    return cachedPermission === "unknown" ? "denied" : cachedPermission;
  }

  async function deliverCount(count: number, silent: boolean): Promise<void> {
    const res = await spawnHelper({ op: "notify", count, profile: profileName, silent });
    if (stopped) return;
    if (res.ok) {
      lastDeliveredCount = count;
      if (!silent) lastIncreaseSentAt = clock();
      input.log.info(`macOS notification delivered (count=${count}, outcome=ok)`);
    } else {
      input.log.info(`macOS notification failed (count=${count}, outcome=${sanitizeOutcome(res.outcome)})`);
    }
  }

  async function deliverClear(): Promise<void> {
    const res = await spawnHelper({ op: "clear" });
    if (stopped) return;
    if (res.ok) {
      lastDeliveredCount = 0;
      input.log.info("macOS notification cleared (count=0, outcome=ok)");
    } else {
      input.log.info(`macOS notification clear failed (count=0, outcome=${sanitizeOutcome(res.outcome)})`);
    }
  }

  async function reconcileInternal(fromRateTimer = false): Promise<void> {
    if (stopped) return;
    if (state.unsafe || !state.enabled || state.owner === null) {
      clearRateTimer();
      return;
    }
    const ownerId = state.owner;
    const count = await input.kernel.reading(async tx => {
      if (relevantPaths === null) await loadRelevantPaths(tx);
      if (!(await isActiveUser(tx, ownerId))) return -1;
      return await countWaitingForUser(tx, input.runs, ownerId, clock());
    });
    if (stopped || state.unsafe || !state.enabled || state.owner !== ownerId) return;

    // Owner was removed or deactivated: clear any delivered alert and stop notifying.
    if (count < 0) {
      clearRateTimer();
      if (lastDeliveredCount > 0) await deliverClear();
      return;
    }

    if (count === 0) {
      clearRateTimer();
      if (lastDeliveredCount > 0) await deliverClear();
      return;
    }

    if (count === lastDeliveredCount) {
      clearRateTimer();
      return;
    }

    if (cachedPermission === "unknown") {
      await refreshPermission();
      if (stopped || !state.enabled) return;
    }
    if (cachedPermission !== "allowed") {
      clearRateTimer();
      return;
    }

    // Count strictly lowered (e.g. 3 -> 1): update immediately and silently, bypassing rate cap.
    if (count < lastDeliveredCount) {
      clearRateTimer();
      await deliverCount(count, true);
      return;
    }

    // Count increased: enforce 10 s rate cap (coalesced; last count wins).
    const nowMs = clock();
    const elapsed = nowMs - lastIncreaseSentAt;
    if (elapsed >= rateCapMs || (fromRateTimer && elapsed >= rateCapMs - 25)) {
      clearRateTimer();
      await deliverCount(count, false);
      return;
    }

    pendingCount = count;
    if (rateTimer === null) {
      const delay = Math.max(1, rateCapMs - elapsed);
      rateTimer = setTimeout(() => {
        rateTimer = null;
        if (stopped || pendingCount === null) return;
        pendingCount = null;
        void enqueue(() => reconcileInternal(true));
      }, delay);
      rateTimer.unref();
    }
  }

  function scheduleReconcile(): void {
    if (stopped || state.unsafe || !state.enabled || state.owner === null) return;
    if (coalesceScheduled || reconcileQueued) return;
    coalesceScheduled = true;
    queueMicrotask(() => {
      coalesceScheduled = false;
      if (stopped || state.unsafe || !state.enabled || state.owner === null || reconcileQueued) return;
      reconcileQueued = true;
      void enqueue(async () => {
        reconcileQueued = false;
        await reconcileInternal(false);
      });
    });
  }

  const unsubCommit = input.kernel.onCommit(paths => {
    if (stopped || state.unsafe || !state.enabled || state.owner === null) return;
    if (lastDeliveredCount > 0 || relevantPaths === null) {
      scheduleReconcile();
      return;
    }
    for (const p of paths) {
      for (const root of relevantPaths) {
        if (p === root || p.startsWith(`${root}/`)) {
          scheduleReconcile();
          return;
        }
      }
    }
  });

  async function resolveCallerAccess(callerId: Id): Promise<{ allowed: boolean; recordedOwner: boolean }> {
    if (state.unsafe) return { allowed: false, recordedOwner: false };
    return await input.kernel.reading(async tx => {
      if (state.owner !== null) {
        if (callerId !== state.owner) return { allowed: false, recordedOwner: true };
        return { allowed: await isActiveUser(tx, state.owner), recordedOwner: true };
      }
      // Unrecorded owner (e.g. upgraded single-owner Mac profile): allow ONLY if strictly 1 active non-root admin exists.
      const sole = await soleActiveAdministrator(tx);
      return { allowed: sole !== null && sole === callerId, recordedOwner: false };
    });
  }

  return {
    eligible: true,

    recordOwner(userId: Id): void {
      if (stopped || state.unsafe) return;
      const next: NotificationProfileState = { owner: userId, enabled: state.enabled };
      if (writeNotificationProfileState(profileDir, next)) {
        state = next;
      }
    },

    async statusFor(callerId: Id): Promise<NotificationStatusView> {
      if (stopped) return { supported: false };
      return await enqueue(async () => {
        if (stopped) return { supported: false };
        const access = await resolveCallerAccess(callerId);
        if (!access.allowed) return { supported: false };
        // AG15: once switched off, spawn zero helpers on status reads.
        if (access.recordedOwner && !state.enabled) {
          return {
            supported: true,
            enabled: false,
            ...(cachedPermission !== "unknown" ? { permission: cachedPermission } : {}),
          };
        }
        const permission = await refreshPermission();
        // When no owner is recorded yet (legacy single-admin profile), show the switch OFF until claimed.
        return {
          supported: true,
          enabled: access.recordedOwner ? state.enabled : false,
          permission,
        };
      });
    },

    async setEnabledFor(callerId: Id, enabled: boolean): Promise<NotificationStatusView | null> {
      if (stopped) return null;
      return await enqueue(async () => {
        if (stopped) return null;
        const access = await resolveCallerAccess(callerId);
        if (!access.allowed) return null;

        const wasEnabled = access.recordedOwner && state.enabled;
        const ownerId = state.owner ?? callerId;
        const next: NotificationProfileState = { owner: ownerId, enabled };
        if (!writeNotificationProfileState(profileDir, next)) {
          return null;
        }
        state = next;

        if (!enabled) {
          clearRateTimer();
          // AG15: call clear-all once when turning off; repeated off calls spawn nothing.
          if (wasEnabled || lastDeliveredCount > 0) {
            const res = await spawnHelper({ op: "clear-all" });
            lastDeliveredCount = 0;
            if (!stopped) {
              input.log.info(`macOS notifications cleared (count=0, outcome=${sanitizeOutcome(res.outcome)})`);
            }
          }
          return {
            supported: true,
            enabled: false,
            ...(cachedPermission !== "unknown" ? { permission: cachedPermission } : {}),
          };
        }

        const reqRes = await spawnHelper({ op: "request" });
        if (stopped) return null;
        if (reqRes.ok && reqRes.status !== undefined) {
          cachedPermission = reqRes.status;
        } else {
          cachedPermission = await refreshPermission();
        }
        if (!stopped) {
          input.log.info(`macOS notification permission checked (count=0, outcome=${sanitizeOutcome(reqRes.outcome)})`);
        }

        if (!reqRes.ok && cachedPermission !== "allowed") {
          // AG15 (#188): do not silently leave the profile enabled when macOS rejected/failed the request.
          const reverted: NotificationProfileState = { owner: ownerId, enabled: false };
          writeNotificationProfileState(profileDir, reverted);
          state = reverted;
          return { supported: true, enabled: false, permission: cachedPermission, request_failed: true };
        }

        if (cachedPermission === "allowed") {
          await reconcileInternal(false);
        }
        return { supported: true, enabled: true, permission: cachedPermission };
      });
    },

    async syncNow(): Promise<void> {
      if (stopped) return;
      await enqueue(() => reconcileInternal(false));
    },

    async stop(): Promise<void> {
      stopped = true;
      unsubCommit();
      clearRateTimer();
      if (activeChild !== null) {
        try {
          activeChild.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
      await queue;
    },
  };
}
