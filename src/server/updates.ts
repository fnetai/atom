// DI9, DI10: `/api/v1/system/update` routes and daily installation-wide update checker.
// - `GET /api/v1/system/update`: active administrator (session or unbound token naming `system.get`)
//   receives `{ current, can_update, available: null | { version, channel, changes } }` (plus optional
//   `notice`/`message`/`managed`); non-administrator sessions receive strictly `{ current, can_update: false }`
//   without triggering a feed check; guests and other tokens are refused (`403`). Honors `X-Atom-Passive: 1`.
//   Never exposes version or update status on `/health`.
// - `POST /api/v1/system/update`: active administrator session ONLY (no tokens), with `X-Atom-Guard`
//   and A27 proof in the same request; refused with `409 update.homebrew`, `409 update.managed`, or
//   `409 update.remote` when not a self-updatable loopback-only installation; answers `202` and
//   triggers asynchronous restart so Atom closes its store cleanly on SIGTERM.

import { userInfo } from "node:os";
import { AtomError, type Id, type JsonObject } from "../../contract/model";
import { CliError } from "../cli/errors";
import { trustRootsForChannel, type TrustRoots } from "../cli/keys";
import type { EnvMap } from "../cli/paths";
import { listProfiles, type LocalProfile, type ProfileEnv } from "../cli/profiles";
import type { ReleaseTarget } from "../cli/release";
import { defaultCommandRunner, type CommandRunner, type ServiceContext } from "../cli/service";
import { isHomebrewPath, isManagedInstall, isUnbundledMacBinary, performUpdate, restartRunningService } from "../cli/update";
import {
  checkForUpdate,
  readInstallChannel,
  readUpdatesEnabled,
  UPDATE_CHECK_INTERVAL_MS,
  type UpdateCheckResult,
} from "../cli/updates";
import { versionInfo, type VersionInfo } from "../cli/version";
import type { Kernel, KernelReader } from "../kernel/kernel";
import { isActiveAdministrator } from "./activity/access";
import type { Asker } from "./asker";
import type { AskerOf } from "./atoms";
import { bodyOf, OTHER_BODY_LIMIT, type Guard } from "./changes";
import { onlyKeys } from "./registry/asked";
import { answer, type Log, type Routes } from "./serve";
import { LOOPBACK, type StartSettings } from "./settings";

const PROOF_KEYS = ["current", "code", "proof"] as const;

export interface UpdatesOptions {
  env?: EnvMap;
  platform?: NodeJS.Platform;
  arch?: string;
  target?: ReleaseTarget;
  /** Optional OS version override (e.g. `"15.4"`) for deterministic tests. */
  osVersion?: string;
  /** Optional Darwin kernel release override for deterministic tests. */
  kernel?: string;
  /** Optional `SystemVersion.plist` path override for deterministic tests. */
  plistPath?: string;
  execPath?: string;
  uid?: number;
  user?: string;
  version?: VersionInfo;
  roots?: TrustRoots;
  ca?: string;
  now?: () => Date;
  runner?: CommandRunner;
  fetchBytes?: (url: string, maxBytes: number) => Promise<Uint8Array>;
  isHomebrew?: boolean;
  isManaged?: boolean;
  /** Override daily schedule delay in tests. */
  scheduleMs?: number;
  /** Override async restart callback in tests. */
  onRestart?: () => void;
  /** Override pinned Apple Developer ID Team ID in tests (DI15). */
  appleTeamId?: string;
}

export interface UpdatesController {
  check(): Promise<UpdateCheckResult>;
  hasTimer(): boolean;
  stop(): void;
}

/**
 * DI10: returns true ONLY when Atom's start settings answer this machine alone:
 * loopback listen addresses only, no `front`, no `hosts`, and no `origin`.
 */
export function isLocalOnlySettings(settings: StartSettings): boolean {
  const loopbackOnly = settings.listen.length > 0 && settings.listen.every(addr => (LOOPBACK as readonly string[]).includes(addr));
  return loopbackOnly && settings.front.length === 0 && settings.hosts.length === 0 && settings.origin === null;
}

/** DI9: starts the daily (at most once/24h) unref'd update check when updates are enabled and keys are configured. */
export function openUpdates(settings: StartSettings, log: Log, options: UpdatesOptions = {}): UpdatesController {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const ver = options.version ?? versionInfo();
  const now = options.now ?? (() => new Date());
  const roots = options.roots ?? trustRootsForChannel(ver.channel);

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inflight: Promise<UpdateCheckResult> | null = null;
  let failedUntilMs = 0;

  const check = async (): Promise<UpdateCheckResult> => {
    if (!settings.updates || !readUpdatesEnabled(env, platform)) {
      return { available: null, verified: null, checkedAt: null, fromCache: true };
    }
    if (roots.release === "") {
      // Built-in signing keys not configured yet: never hit the network or fail loudly.
      return { available: null, verified: null, checkedAt: null, fromCache: true };
    }
    if (now().getTime() < failedUntilMs) {
      return { available: null, verified: null, checkedAt: null, fromCache: true };
    }
    if (inflight !== null) return await inflight;
    inflight = checkForUpdate({
      env,
      platform,
      arch: options.arch,
      target: options.target,
      osVersion: options.osVersion,
      kernel: options.kernel,
      plistPath: options.plistPath,
      currentVersion: ver.version,
      binaryChannel: ver.channel,
      settingEnabled: settings.updates,
      roots,
      now,
      ca: options.ca,
      fetchBytes: options.fetchBytes,
    })
      .then(res => {
        failedUntilMs = 0;
        return res;
      })
      .catch(error => {
        // Short 60s backoff on network/feed errors so offline shell loads never stall repeatedly.
        failedUntilMs = now().getTime() + 60_000;
        throw error;
      })
      .finally(() => {
        inflight = null;
      });
    return await inflight;
  };

  const scheduleNext = (delayMs: number) => {
    if (stopped || !settings.updates || !readUpdatesEnabled(env, platform) || roots.release === "") return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      void check()
        .catch(error => {
          const msg = error instanceof Error ? error.message : String(error);
          log.info(`update check skipped: ${msg}`);
        })
        .finally(() => {
          scheduleNext(options.scheduleMs ?? UPDATE_CHECK_INTERVAL_MS);
        });
    }, Math.max(10, delayMs));
    timer.unref();
  };

  // DI9, DI14: hold NO timer at all when updates are disabled or unconfigured.
  if (settings.updates && readUpdatesEnabled(env, platform) && roots.release !== "") {
    // Schedule first check slightly after startup (or immediately via `options.scheduleMs`), never blocking start().
    scheduleNext(options.scheduleMs ?? 60_000);
  }

  return {
    check,
    hasTimer: () => timer !== null,
    stop() {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export interface UpdateRoutesAt {
  kernel: Kernel;
  settings: StartSettings;
  updates: UpdatesController;
  askerOf: AskerOf;
  passiveAskerOf: AskerOf;
  guard: Guard;
  proof: (req: Request, user: Id, body: JsonObject) => Promise<void>;
  log?: Log;
  options?: UpdatesOptions;
}

/**
 * DI9 (#297 Part 6a): `GET /api/v1/system/update` access check.
 * - Guests and non-admin/bound tokens: `403 permission.denied`.
 * - Non-admin signed-in sessions: `"basic"` (returns `{ current, can_update: false }` only, never triggers a feed check).
 * - Active admin sessions and unbound active-admin tokens naming `system.get`: `"admin"`.
 */
async function updateReadRole(kernel: KernelReader, asker: Asker): Promise<"basic" | "admin"> {
  if (asker.how === "session") {
    return (await kernel.reading(async tx => await isActiveAdministrator(tx, asker))) ? "admin" : "basic";
  }
  const allowedToken =
    asker.how === "token" &&
    asker.scope !== undefined &&
    asker.scope.atoms === null &&
    asker.scope.permissions.includes("system.get");
  if (!allowedToken || !(await kernel.reading(async tx => await isActiveAdministrator(tx, asker)))) {
    throw new AtomError("permission.denied", "system.get");
  }
  return "admin";
}

/**
 * DI10: restarts every local profile that runs, the asking Atom's own last, so that its end does not cut the others' short, and
 * as its own (`self`): it must neither unload its own agent nor wait for `launchctl`. One that does not start again keeps none
 * of the others from it.
 */
export function restartProfiles(ctx: ServiceContext, locals: readonly LocalProfile[], own: { socket: string | null; store: string }, log?: Log): void {
  const isSelf = (p: LocalProfile) => (own.socket !== null && p.settings.socket === own.socket) || (own.store !== ":memory:" && p.settings.store === own.store);
  for (const p of [...locals.filter(p => !isSelf(p)), ...locals.filter(isSelf)]) {
    try {
      restartRunningService(ctx, p, isSelf(p));
    } catch (error) {
      log?.error("system update: a profile was not restarted", error);
    }
  }
}

/** DI9, DI10: `GET` and `POST /api/v1/system/update`. */
export function updateRoutes(at: UpdateRoutesAt): Routes {
  const opts = at.options ?? {};
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const ver = opts.version ?? versionInfo();
  const execPath = opts.execPath ?? process.execPath;
  const uid = opts.uid ?? (process.getuid ? process.getuid() : 0);
  const user = opts.user ?? (() => {
    try {
      return userInfo().username;
    } catch {
      return env.USER ?? "user";
    }
  })();
  const runner = opts.runner ?? defaultCommandRunner;
  let updateInFlight = false;

  return {
    "/api/v1/system/update": {
      GET: async req => {
        const passive = req.headers.get("x-atom-passive") === "1";
        const asker = await (passive ? at.passiveAskerOf : at.askerOf)(req);
        const role = await updateReadRole(at.kernel, asker);
        if (role === "basic") {
          // DI9 (#297): non-administrators see only the running version and `can_update: false`;
          // never trigger an update check or reveal `available`, `notice`, `message`, or `managed`.
          return answer({
            current: ver.version,
            can_update: false,
          });
        }
        const updatesOff = !at.settings.updates || !readUpdatesEnabled(env, platform);
        let result: UpdateCheckResult;
        if (updatesOff) {
          result = { available: null, verified: null, checkedAt: null, fromCache: true };
        } else {
          try {
            result = await at.updates.check();
          } catch {
            result = { available: null, verified: null, checkedAt: null, fromCache: true };
          }
        }
        const homebrew = opts.isHomebrew ?? isHomebrewPath(execPath, env);
        const managed = opts.isManaged ?? (isManagedInstall(env) || (!at.settings.keyInEnvironment && !at.settings.updates));
        const canUpdate =
          asker.how === "session" &&
          !homebrew &&
          !managed &&
          isLocalOnlySettings(at.settings) &&
          !isUnbundledMacBinary(platform, execPath);
        return answer({
          current: ver.version,
          can_update: canUpdate,
          available: result.available,
          checked_at: result.checkedAt,
          ...(updatesOff ? { updates_off: true } : {}),
          ...(result.notice !== undefined ? { notice: result.notice, message: result.message } : {}),
          ...(homebrew ? { managed: "homebrew" as const } : {}),
        });
      },

      POST: async req => {
        // DI10: active administrator's session ONLY (no token, A34).
        const asker = await at.askerOf(req);
        if (asker.how !== "session") throw new AtomError("session.unknown");
        at.guard(req, asker);
        if (!(await at.kernel.reading(async tx => await isActiveAdministrator(tx, asker)))) {
          throw new AtomError("permission.denied", "system.edit");
        }

        // DI10, DI15: check deployment guards before consuming A27 proof (e.g. single-use TOTP code).
        const homebrew = opts.isHomebrew ?? isHomebrewPath(execPath, env);
        if (homebrew) throw new AtomError("update.homebrew");
        const managed = opts.isManaged ?? (isManagedInstall(env) || (!at.settings.keyInEnvironment && !at.settings.updates));
        if (managed) throw new AtomError("update.managed");
        if (!isLocalOnlySettings(at.settings)) throw new AtomError("update.remote");
        if (isUnbundledMacBinary(platform, execPath)) throw new AtomError("update.reinstall");

        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        onlyKeys(body, PROOF_KEYS);
        await at.proof(req, asker.user, body);

        // Re-verify active administrator status and active session after async A27 proof (argon2id yield).
        const afterProof = await at.passiveAskerOf(req);
        if (
          afterProof.how !== "session" ||
          afterProof.user !== asker.user ||
          !(await at.kernel.reading(async tx => await isActiveAdministrator(tx, asker)))
        ) {
          throw new AtomError("permission.denied", "system.edit");
        }

        if (updateInFlight) throw new AtomError("store.busy");
        updateInFlight = true;
        let outcome;
        try {
          const channel = readInstallChannel(env, platform, ver.channel);
          const profileEnv: ProfileEnv = { env, platform, channel };
          const serviceCtx: ServiceContext = { env, platform, execPath, uid, user, runner };

          outcome = await performUpdate({
            env,
            platform,
            arch: opts.arch,
            target: opts.target,
            osVersion: opts.osVersion,
            kernel: opts.kernel,
            plistPath: opts.plistPath,
            execPath,
            currentVersion: ver.version,
            binaryChannel: ver.channel,
            serviceCtx,
            profileEnv,
            roots: opts.roots,
            ca: opts.ca,
            now: opts.now,
            fetchBytes: opts.fetchBytes,
            isHomebrew: false,
            isManaged: false,
            deferRestart: true,
            appleTeamId: opts.appleTeamId,
          });

          if (outcome.notice === "system.too_old") {
            return answer({ error: "system.unsupported", message: outcome.message }, 409);
          }

          if (outcome.updated) {
            at.log?.info(`system update: ${outcome.from} -> ${outcome.to}`);
            // DI10: start asynchronous restart without waiting for it so `202` flushes and Atom closes its store on signal.
            // Restart OTHER running local profiles first so restarting self does not cut short sibling restarts!
            const restartTimer = setTimeout(() => {
              if (opts.onRestart) {
                opts.onRestart();
                return;
              }
              restartProfiles(serviceCtx, listProfiles(profileEnv).filter(p => p.kind === "local"), at.settings, at.log);
            }, 50);
            restartTimer.unref();
          }
        } catch (err) {
          if (err instanceof CliError && err.code === "system.unsupported") {
            return answer({ error: "system.unsupported", ...(err.detail ? { message: err.detail } : {}) }, 409);
          }
          throw err;
        } finally {
          updateInFlight = false;
        }

        return answer(
          {
            updated: outcome.updated,
            from: outcome.from,
            to: outcome.to,
          },
          202,
        );
      },
    },
  };
}
