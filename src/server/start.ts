// What happens when Atom starts as a server, in order: the store is opened, given the seed
// when it has never been started as a server (A52), its key is found (A45), and then it
// answers (A40, A41). Nothing is answered before the store and its key are known.

import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { snapshotOf, type Snapshot } from "../../contract/snapshot";
import seedText from "../../seed/system.yaml" with { type: "text" };
import { Kernel, type AgentTrailLimits } from "../kernel/kernel";
import type { BinLimits } from "../kernel/format14";
import { isPostgresUrl } from "../kernel/pg-url";
import { FORMAT, PLAN } from "../kernel/store";
import { sweepCrashLeftovers } from "../process/crash";
import { openLinuxReaper } from "../process/linux-reaper";
import { openProcessLedger, type ProcessLedger } from "../process/records";
import { openTreeFollower, type TreeFollower } from "../process/tree";
import { loadSeedFresh, upgradeSeed } from "./seed/upgrade";
import { keyOfStore, type KeyFrom } from "./key";
import type { KeychainStore } from "./keychain";
import { type Asker, recordAsker, recorded } from "./asker";
import { cookieNameOf, gateOf, guarded, overPlainHttp, type Gate } from "./signin/gate";
import { signInRoutes } from "./signin/routes";
import { setupCodeFor } from "./signin/setup";
import { askerOf, askerOnHost } from "./signin/who";
import { yourRoutes } from "./yours/routes";
import { openHeldCalls, type HeldCalls } from "./agents/held";
import { heldCallRoutes } from "./agents/held-answer";
import { openAgentReads, type AgentReads } from "./agents/reads";
import { openOpenedTracker, type OpenedTracker, type OpenedTrackerOptions } from "./apps/opened";
import { agentRoutes } from "./agents/routes";
import type { Archives } from "./registry/asked";
import { openFiles, type Files } from "./registry/files/folder";
import {
  isHttpsFilesUrl,
  isObjectFilesUrl,
  isS3FilesUrl,
  openS3Files,
  openWorkloadIdentityFiles,
  parseHttpsFilesUrl,
  parseS3FilesUrl,
} from "./registry/files/object";
import { tidy } from "./registry/files/waiting";
import { registryRoutes } from "./registry/routes";
import { atomRoutes } from "./atoms";
import { binRoutes, purgeExpiredBinOnStart } from "./bin";
import { changeRoutes } from "./changes";
import { openCopyGuard } from "./copy";
import { ListingGate, listingGateConcurrency } from "./list-gate";
import { openStartingServer, prepareSocket, serve, type Log, type Routes, type ServeOptions, type Serving, type StartingServer } from "./serve";
import { ownNames, type StartSettings } from "./settings";
import { namesOf } from "./gateway/names";
import type { Gateway } from "./gateway/written";
import { hostingOf } from "./gateway/answers";
import { gatewayRoutes } from "./gateway/routes";
import { LOOK_MS, openFlows, READY_MS, type Flows } from "./flows/pool";
import { openRemoteFlows } from "./runner/client";
import { FLOW_SECONDS_AT_MOST } from "./settings";
import { flowRoutes } from "./flows/routes";
import { appRoutes } from "./apps/routes";
import { registerBuiltinManifest, syncBuiltinApps, type BuiltinAppSpec } from "./apps/builtin";
import { protectedRoutes } from "./protected";
import { SearchRate } from "./search/find";
import { searchRoutes } from "./search/routes";
import { openSweeper, type Sweeper } from "./search/sweep";
import { openLinkDaily, type LinkDaily } from "./links/daily";
import { linkRoutes } from "./links/routes";
import { openLinkSweeper, type LinkSweeper } from "./links/sweep";
import { openLinkWaker, type LinkWaker } from "./links/wake";
import { dataDir } from "../cli/paths";
import { openVecRuntime, type VecRuntime, type VecRuntimeOptions } from "./vec/runtime";
import { createMeaningController, type MeaningController } from "./vec/meaning";
import { openMcp, type McpHub, type McpOptions } from "./mcp/server";
import { configureAgentRate, type AgentRateOptions } from "./agents/rate";
import { framed } from "./apps/frames";
import { answerOfShell, shellOf } from "./shell/files";
import { SECRET_FOLDERS } from "./atoms";
import { byApp, byAppDraft } from "./apps/tokens";
import { draftRoutes } from "./drafts";
import { allowedByOf, stillRuns } from "./gateway/flow";
import { openFires, type Fires } from "./triggers/fire";
import { openFollows, type Follows } from "./triggers/follow";
import { recordRoutes } from "./record/routes";
import { openRuns, type Runs } from "./runs/open";
import { runRoutes } from "./runs/routes";
import { activityRoutes } from "./activity/routes";
import { openProcessStateSync, type ProcessStateSync } from "./activity/process-state";
import { triggerRoutes } from "./triggers/routes";
import { openWatch, type WatchHub } from "./watch/hub";
import { hasVersionSecrets, readSecretForLeg, recordSecretRead } from "./vault/bindings";
import { vaultRoutes } from "./vault/routes";
import { openUpdates, updateRoutes, type UpdatesController, type UpdatesOptions } from "./updates";
import { openMacNotifications, type MacNotifications, type NotificationsOptions } from "./notifications/macos";
import { notificationRoutes } from "./notifications/routes";
import { proven } from "./yours/proof";
import { AT_ONCE, KEEP_MINUTES, openUnpacked, type Unpacked } from "./gateway/unpacked";

/** G17: an upload that has not ended after this many minutes is closed. */
export const UPLOAD_MINUTES = 10;

/** The seed, beside the code that loads it: a path for the tests, and its text, taken into Atom when it is built, so that Atom built as one program has it. */
export const SEED = new URL("../../seed/system.yaml", import.meta.url).pathname;
const SEED_TEXT = seedText as unknown as string;

export interface Started extends Serving {
  kernel: Kernel;
  /** How the key was had, for the log. */
  keyFrom: KeyFrom;
  /** The key of the installation, for what in the process needs it; never shown, never logged. */
  key: Buffer;
  /** What signing in keeps in the process: the setup code, the counts of tries. */
  gate: Gate;
  /** G16 to G21: where the registry's archives are kept, and what they are held to. */
  archives: Archives;
  /** GW12: what the gateway has unpacked of them. */
  unpacked: Unpacked;
  /** F5: the processes of the flows Atom runs, for tests to look at. */
  flows: Flows;
  /** TR5: the firing of triggers, for tests to read and to look with. */
  fires: Fires;
  /** TR19: the Atom's following of the record of changes, for the triggers by a change. */
  follows: Follows;
  /** RN16: the runs that wait, as this Atom looks after them. */
  runs: Runs;
  /** LV1: the live-updates WebSocket hub and follower, for tests to inspect. */
  watch: WatchHub;
  /** MC1–MC12: the MCP Streamable HTTP server and LV follower, for tests to inspect. */
  mcp: McpHub;
  /** SR5: background text-index sweeper for type search-path changes. */
  sweeper: Sweeper;
  /** GR2 (d3b), DI14: background key-based link waker (0 timers at idle). */
  linkWaker: LinkWaker;
  /** GR3 (d4), DI14: resumable background link/ref/trigger sweeper (0 timers at idle). */
  linkSweeper: LinkSweeper;
  /** GR2 (d4), DI14: once-per-day-per-database link round (0 timers while `atom_link_pending` is empty). */
  linkDaily: LinkDaily;
  /** SM6–SM12, DI14: optional meaning-search filler, lazy native scanner, and question path (0 timers/RAM/dlopen when off). */
  vec: VecRuntime;
  /** SM11, SM12: Settings › Search by meaning controller and Vault-backed endpoint resolver. */
  meaning: MeaningController;
  /** DI9: daily installation-wide update checker. */
  updates: UpdatesController;
  /** CL10: PostgreSQL `process_state` cluster sync (no-op on SQLite). */
  processStateSync: ProcessStateSync;
  /** AG9, AG10, DI14: held calls sweeper and controller. */
  heldCalls: HeldCalls;
  /** AG13, DI14: approximate daily agent read counter (0 timers at idle). */
  agentReads: AgentReads;
  /** SH22, DI14: buffered session opening recorder for Home Carry on (0 timers at idle). */
  opened: OpenedTracker;
  /** AG15, DI14: macOS local notification controller (0 timers at idle; no-op outside local Mac profiles). */
  notifications: MacNotifications;
  /** PT1: in-memory process records (live + last 100 ended; zero OS PIDs or host paths). */
  processLedger: ProcessLedger;
  /** PT2, DI14: OS process tree follower (0 timers at idle). */
  treeFollower: TreeFollower;
  /** W24: shared per-user listing fairness gate. */
  listGate: ListingGate;
}

/**
 * Starts Atom on `settings`. What stops it from starting leaves as a failure with its name
 * (`settings.invalid`, `store.key`, `store.*`), and nothing is left open behind it.
 */
export interface StartOptions extends Omit<ServeOptions, "watch" | "mcp"> {
  /** For tests: who asks a request, in place of the guest. Nothing else sets it. */
  askedBy?: (req: Request) => Asker | Promise<Asker>;
  /** For tests: who asks a request under a host of the gateway, in place of its token or the guest. Nothing else sets it. */
  askedOnHost?: (req: Request) => Asker | Promise<Asker>;
  /** For tests: the time as the flows' processes are held to it (F6, F11), how long one has to load, and how often Atom looks at them (F6). */
  flows?: { now?: () => number; readyMs?: number; lookMs?: number; graceMs?: number };
  /** For tests: how often the triggers are read and looked at (TR5); none: by hand. */
  fires?: { readMs?: number; lookMs?: number };
  /** For tests: how many changes the record of changes keeps (C6), in place of a hundred thousand. Nothing else sets it. */
  changesKept?: number;
  /** A38: whether Atom's output is a terminal, where the setup code is said; its own stdout's when not said. */
  terminal?: boolean;
  /** For tests: live-updates timing and cap overrides (LV1 to LV10, AC6, CL15). */
  watch?: { lookMs?: number; heartbeatMs?: number; batchMs?: number; activityThrottleMs?: number; guardMs?: number; stallMs?: number; maxConnsPerUser?: number; maxConnsTotal?: number };
  /** For tests: MCP timing, rate, and cap overrides (MC1 to MC12). */
  mcp?: Omit<McpOptions, "kernel" | "log" | "searchRate" | "linksRate">;
  /** For tests: AG17 agent rate clock and limit overrides. */
  agents?: AgentRateOptions;
  /** For tests: SH22 opened-tracking dwell/coalesce/cap overrides. */
  opened?: Pick<OpenedTrackerOptions, "dwellMs" | "coalesceMs" | "maxTracked">;
  /** For tests: SH22 override for the served shell entry page (simulating a server upgrade). */
  shellPage?: (page: Uint8Array) => Uint8Array;
  /** For tests: AG9/AG10 held-calls sweeper timing and interleaving hooks. */
  heldCalls?: { lookMs?: number; beforeStartRun?: (heldCallId: string) => void | Promise<void> };
  /** For tests: AG13 agent trail cap overrides and read-counter flush interval. */
  agentTrail?: { limits?: AgentTrailLimits; readsFlushMs?: number };
  /** For tests: #297 Bin per-owner entry/byte quota overrides. */
  binLimits?: BinLimits;
  /** For tests: injected listing fairness gate (W24). */
  listGate?: ListingGate;
  /** For tests: a seed snapshot in place of `seed/system.yaml` (SU1 to SU9). */
  seed?: Snapshot;
  /** For tests: injectable keychain backend so tests never touch the host's login keychain (DI3). */
  keychain?: KeychainStore;
  /** For tests: injectable update check/apply options (DI9, DI10). */
  updates?: UpdatesOptions;
  /** For tests: injectable macOS notification helper options (AG15). */
  notifications?: NotificationsOptions;
  /** For tests: injectable built-in app manifest (simulates upgrades and `avioos rollback`, FL14). */
  builtinApps?: readonly BuiltinAppSpec[];
  /** For tests: optional vector runtime overrides (endpoint, timing, scanner options). */
  vec?: Partial<Omit<VecRuntimeOptions, "kernel" | "log">>;
  /** For tests: local Ollama base URL override for Settings › Search by meaning. */
  meaning?: { localOllamaUrl?: string };
  /** For tests: callback fired right after binding starting-mode listener on PostgreSQL (CL5). */
  onStarting?: (serving: Pick<Serving, "port" | "origin" | "urls">) => void | Promise<void>;
}

/** TR10: the longest a firing may take on any Atom of the store: unpacking and loading its file, and the longest run the settings let (F6, F10, F14). */
const LONGEST_FIRING_MS = READY_MS + FLOW_SECONDS_AT_MOST * 1000 + 15_000;

export async function start(settings: StartSettings, log: Log, options: StartOptions = {}): Promise<Started> {
  // DI8: probe and clean any stale Unix socket before opening the store; an active socket stops start immediately.
  if (settings.socket !== null) await prepareSocket(settings.socket);
  const pgStore = isPostgresUrl(settings.store);

  // CL5: on PostgreSQL, bind the HTTP listener in starting mode (`200` on `/health/live`, `503` on
  // `/health/ready`, `/health`, and non-probe routes) BEFORE running startup upgrades.
  let startingServer: StartingServer | null = null;
  if (pgStore) {
    startingServer = openStartingServer(settings, log);
    try {
      await options.onStarting?.(startingServer);
    } catch (error) {
      await startingServer.stop();
      throw error;
    }
  }

  let kernel: Kernel;
  try {
    // SC12: the secret folders are kept out of the index of names: no search answers them, nor spends anything on them.
    kernel = await Kernel.open(settings.store, {
      unindexed: SECRET_FOLDERS,
      upgradeCopy: settings.upgradeCopy,
      upgradeSeconds: settings.upgradeSeconds,
      ...(options.changesKept === undefined ? {} : { plan: { ...PLAN, kept: options.changesKept } }),
    });
  } catch (error) {
    if (startingServer !== null) await startingServer.stop();
    throw error;
  }

  if (options.agents !== undefined) {
    configureAgentRate(kernel, options.agents);
  }

  let cleanup: Array<() => void | Promise<void>> = [];
  if (startingServer !== null) {
    const s = startingServer;
    cleanup.push(() => s.stop());
  }
  try {
    // ST6: a store of an earlier format was brought to this one, and a copy of it as it was lies beside it: Atom says where.
    if (kernel.copy !== null) log.info(`the store was brought to format ${FORMAT}; as it was before, it is in ${kernel.copy}: keep it as carefully as the store, and remove it when nobody will go back to it`);
    if (pgStore && settings.upgradeCopy !== null) {
      if (settings.upgradeCopy < FORMAT) {
        log.info(`AVIOOS_UPGRADE_COPY=${settings.upgradeCopy} is acknowledged (store is now at format ${FORMAT})`);
      } else {
        log.info(`AVIOOS_UPGRADE_COPY=${settings.upgradeCopy} is already satisfied (store is at format ${FORMAT}); you can unset it`);
      }
    }
    const seed = options.seed ?? snapshotOf(SEED_TEXT, "seed/system.yaml");

    // CL5: on PostgreSQL, serialize fresh seed load, key_fingerprint init, seed upgrades, and initial
    // cluster setup code minting under `UPGRADE_LOCK_KEY` (`UPGRADE_LOCK_KEY` -> `STORE_WRITE_LOCK`).
    const { key, gate } = await kernel.withUpgradeLock(async () => {
      // A52, SU2: a store that no server has started yet (no fingerprint, no seed_revision, no other users, nothing sealed)
      // gets the seed whole and its revision in one transaction.
      await loadSeedFresh(kernel, seed, log);

      const key = await keyOfStore(kernel, settings, options.keychain);
      // CL12: `AVIOOS_RUNNER_SECRET` must NEVER equal `AVIOOS_KEY` (covers file/keychain-loaded keys too).
      if (
        settings.flowRunner !== null &&
        settings.flowRunner.secret.length === key.key.length &&
        timingSafeEqual(settings.flowRunner.secret, key.key)
      ) {
        throw new AtomError("settings.invalid", "runner secret (AVIOOS_RUNNER_SECRET) must be distinct from AVIOOS_KEY");
      }
      if (key.from === "made") log.info(`a key was made for this store: ${settings.keychain !== null ? `keychain:${settings.keychain}` : settings.keyFile}`);
      if (key.from === "memory") log.info("the store is in memory, and so is its key");
      if (key.forgotten > 0) log.info(`the key was replaced: ${key.forgotten} passwords, second steps, provider secrets and vault versions are gone`);

      // SU2 to SU7: once the key is found and matches, bring a store behind the seed forward in one transaction.
      await upgradeSeed(kernel, seed, log);

      // The origin and the cookie are known once the port is: before any request is answered.
      const gate = gateOf(kernel, key.key, startingServer !== null ? startingServer.origin : "http://localhost:0", settings.plainHttp, settings.profileName, log);
      if (pgStore) {
        await setupCodeFor(gate, settings.store, log, options.terminal ?? Boolean(process.stdout.isTTY), settings.recover, settings.cache);
      }
      return { key, gate };
    });

    const asking = recordedBy(options.askedBy) ?? ((req: Request) => askerOf(gate, req));
    // G21, CL8: open archive storage (local/shared POSIX folder, S3, workload-identity HTTPS, or memory).
    let kept: Files;
    const isObjectStore = settings.files !== null && isObjectFilesUrl(settings.files);
    if (settings.files !== null && isS3FilesUrl(settings.files) && settings.s3 !== null && settings.cache !== null) {
      const loc = parseS3FilesUrl(settings.files);
      kept = openS3Files({
        bucket: loc.bucket,
        prefix: loc.prefix,
        endpoint: settings.s3.endpoint,
        region: settings.s3.region,
        accessKeyId: settings.s3.accessKeyId,
        secretAccessKey: settings.s3.secretAccessKey,
        cacheDir: settings.cache,
      });
    } else if (settings.files !== null && isHttpsFilesUrl(settings.files) && settings.workloadIdentity !== null && settings.cache !== null) {
      const loc = parseHttpsFilesUrl(settings.files);
      kept = openWorkloadIdentityFiles({
        baseUrl: loc.baseUrl,
        prefix: loc.prefix,
        tokenUrl: settings.workloadIdentity.tokenUrl,
        tokenHeader: settings.workloadIdentity.tokenHeader,
        cacheDir: settings.cache,
      });
    } else {
      const sharedPosix = settings.files !== null && (pgStore || settings.cache !== null);
      kept = openFiles(
        settings.files,
        sharedPosix ? { ...(settings.cache !== null ? { scratchDir: join(settings.cache, "incoming") } : {}), shared: true } : undefined,
      );
    }
    // GW12, CL8: unpacked gateway files and local flow `running` live under pod-local `AVIOOS_CACHE` when configured, else beside local archives.
    const localCacheRoot = settings.cache ?? (!isObjectStore ? settings.files : null);
    const unpacked = openUnpacked(kept, localCacheRoot, { all: settings.gatewayUnpackedLimit, one: settings.filesUnpackedLimit, free: settings.filesFree, keepMs: KEEP_MINUTES * 60_000, atOnce: AT_ONCE, now: () => Date.now() });
    const archives: Archives = {
      files: {
        ...kept,
        remove(digest) {
          unpacked.drop(digest);
          return kept.remove(digest);
        },
        ...(kept.removeIfOlder
          ? {
              async removeIfOlder(digest: string, olderThanMs: number) {
                unpacked.drop(digest);
                return await kept.removeIfOlder!(digest, olderThanMs);
              },
            }
          : {}),
      },
      limit: settings.filesLimit,
      unpackedLimit: settings.filesUnpackedLimit,
      free: settings.filesFree,
      uploadMs: UPLOAD_MINUTES * 60_000,
      uploading: new Map(),
      now: () => Date.now(),
    };
    if (options.builtinApps !== undefined) {
      registerBuiltinManifest(kernel, options.builtinApps);
    }
    // FL13, FL14, CL8: sync embedded `@avioos/*` apps (uploads archives outside DB lock, then reconciles under `withUpgradeLock`) BEFORE `tidy()` sweeps unreferenced files.
    await syncBuiltinApps(kernel, archives.files, log);
    await tidy(kernel, archives.files, archives.now(), archives.uploadMs);
    // #297: purge expired Bin entries (>30 days) on start in separate size-bounded transactions (DI14: zero idle timers).
    const clock = options.flows?.now ?? (() => Date.now());
    gate.now = clock;
    await purgeExpiredBinOnStart(kernel, clock, log);
    // PT1, PT2: in-memory process records and OS tree follower (0 timers at idle, DI14).
    const processLedger = openProcessLedger();
    const treeFollower = openTreeFollower({ ledger: processLedger, log });
    cleanup.push(() => treeFollower.stop());
    // PT14 (#272): Linux subreaper & targeted main-thread zombie reaper (zero-cost no-op on non-Linux).
    const linuxReaper = openLinuxReaper({
      log,
      now: clock,
      isTrackedDescendant: pid => treeFollower.isTrackedDescendant(pid),
    });
    cleanup.push(() => linuxReaper.stop());
    // PT12: sweep dead-owner crash records ONLY for persistent stores (never `:memory:`), strictly BEFORE `openFlows`'s `F5` `LEFT_MS` folder sweep.
    const persistentCrashRecords = settings.flowRunner === null && settings.store !== ":memory:" && localCacheRoot !== null;
    if (persistentCrashRecords) {
      await sweepCrashLeftovers(join(localCacheRoot, "running"), { log });
    }
    // F5, F6, VT6 to VT8, CL8, CL11, CL12: run flows via remote `avioos runner` when `AVIOOS_FLOW_RUNNER` is set;
    // otherwise run local flow processes under pod-local `AVIOOS_CACHE/running` (or beside local archives).
    const flows: Flows =
      settings.flowRunner !== null
        ? openRemoteFlows({
            url: settings.flowRunner.url,
            secret: settings.flowRunner.secret,
            atomKey: key.key,
            most: settings.flows,
            seconds: settings.flowSeconds,
            unpacked,
            still: (entry, version, digest, file) => kernel.reading(tx => stillRuns(tx, entry, version, digest, file)),
            now: clock,
            log,
            hasSecrets: (entry, version) => kernel.reading(tx => hasVersionSecrets(tx, entry, version)),
            secretRead: (entry, version, name, runId, leg) =>
              readSecretForLeg(kernel, key.key, entry, version, name, runId, leg, clock()),
            recordRead: task => recordSecretRead(kernel, task),
            allowedBy: (entry, version) => kernel.reading(tx => allowedByOf(tx, entry, version)),
          })
        : openFlows({
            most: settings.flows,
            seconds: settings.flowSeconds,
            folder: localCacheRoot,
            crashRecords: persistentCrashRecords,
            unpacked,
            still: (entry, version, digest, file) => kernel.reading(tx => stillRuns(tx, entry, version, digest, file)),
            readyMs: options.flows?.readyMs ?? READY_MS,
            graceMs: options.flows?.graceMs,
            now: clock,
            log,
            hasSecrets: (entry, version) => kernel.reading(tx => hasVersionSecrets(tx, entry, version)),
            secret: (entry, version, name, runId, leg) => readSecretForLeg(kernel, key.key, entry, version, name, runId, leg, clock()),
            recordRead: task => recordSecretRead(kernel, task),
            ledger: processLedger,
            tree: treeFollower,
            allowedBy: (entry, version) => kernel.reading(tx => allowedByOf(tx, entry, version)),
            onRunFinished: () => {
              if (linuxReaper.mode === "linux.pid1") linuxReaper.trigger();
            },
            onProcessExited: () => linuxReaper.trigger(),
          });
    // F6, DI14: hold the flow-pool look timer ONLY while at least one flow process or cooldown is active.
    const flowLookMs = options.flows?.lookMs ?? LOOK_MS;
    let flowTimer: ReturnType<typeof setInterval> | null = null;
    let lookingFlows = false;
    let flowStopped = false;
    let flowLookInFlight: Promise<void> | null = null;
    const syncFlowTimer = () => {
      if (flowStopped) return;
      const snap = flows.snapshot();
      const needed = snap.processes.length > 0 || snap.held.length > 0;
      if (needed && flowTimer === null) {
        flowTimer = setInterval(() => {
          if (lookingFlows) return;
          lookingFlows = true;
          const p = flows
            .look()
            .catch(() => {})
            .finally(() => {
              if (flowLookInFlight === p) flowLookInFlight = null;
              lookingFlows = false;
              linuxReaper.trigger();
              syncFlowTimer();
            });
          flowLookInFlight = p;
        }, flowLookMs);
        flowTimer.unref();
      } else if (!needed && flowTimer !== null) {
        clearInterval(flowTimer);
        flowTimer = null;
      }
    };
    const stopFlowLifecycle = flows.onLifecycle(syncFlowTimer);
    cleanup.push(async () => {
      flowStopped = true;
      stopFlowLifecycle();
      if (flowTimer !== null) {
        clearInterval(flowTimer);
        flowTimer = null;
      }
      if (flowLookInFlight !== null) await flowLookInFlight;
    });
    // CL10: synchronize local flow process/cooldown snapshots to PostgreSQL `process_state` (no-op on SQLite).
    const processStateSync = openProcessStateSync({ kernel, flows, replicaId: settings.replicaId, now: clock, log });
    cleanup.push(() => processStateSync.stop());
    // DI9: daily installation-wide update check (no timer when updates are off or keys unconfigured).
    const updates = openUpdates(settings, log, options.updates);
    cleanup.push(() => updates.stop());
    // RN16, AS4: the runs that wait: made when a first leg waits, and looked after from when Atom has started, with their own change-record cursor (`sync()`).
    const runs = openRuns({ kernel, flows, log, now: clock, most: settings.runs, days: settings.runDays, longest: LONGEST_FIRING_MS, lookMs: options.fires?.lookMs });
    cleanup.push(() => runs.stop());
    // AG9, AG10, DI14: held calls sweeper (0 timers at idle; armed only while calls wait or allow).
    const linkWaker = openLinkWaker(kernel, log, { now: clock });
    cleanup.push(() => linkWaker.stop());
    const heldCalls = openHeldCalls({
      kernel,
      log,
      now: clock,
      lookMs: options.heldCalls?.lookMs,
      beforeStartRun: options.heldCalls?.beforeStartRun,
    });
    cleanup.push(() => heldCalls.stop());
    // AG13, DI14: approximate daily agent read counter (0 timers at idle; flushes at most once a minute).
    const agentReads = openAgentReads({
      kernel,
      log,
      now: clock,
      flushMs: options.agentTrail?.readsFlushMs,
    });
    cleanup.push(() => agentReads.stop());
    // SH22, DI14: buffered session opening tracker for Home Carry on (0 timers at idle).
    const openedTracker = openOpenedTracker({
      kernel,
      log,
      now: clock,
      ...options.opened,
    });
    cleanup.push(() => openedTracker.stop());
    // AG15, DI14: macOS local notification controller (0 timers at idle; local SQLite owner-only).
    const notifications = openMacNotifications({
      kernel,
      runs,
      settings,
      log,
      now: clock,
      options: options.notifications,
    });
    gate.onOwnerSetup = userId => notifications.recordOwner(userId);
    cleanup.push(() => notifications.stop());
    // GW2: the names the gateway may answer, and never one of Atom's own.
    const gateway: Gateway = { names: namesOf(settings.gatewayHosts, ownNames(settings)) };
    const passiveAsking = recordedBy(options.askedBy) ?? ((req: Request) => askerOf(gate, req, true));
    // SR11: shared per-principal search rate limiter across `/api/v1/search`, MCP `atom_search`, and MCP `grep`.
    const searchRate = new SearchRate(options.flows?.now);
    // GR4/GR5: separate per-principal rate limiter for `/api/v1/atoms/:id/{links,backlinks,related}` and MCP `atom_backlinks`/`atom_related`.
    const linksRate = new SearchRate(options.flows?.now);
    // #297: shared 1-at-a-time per-user copy guard across REST `/api/v1/atoms/:id/copy` and MCP `atom_copy`.
    const copyGuard = openCopyGuard();
    // Per-person listing fairness gate shared by HTTP listings, search, and MCP.
    const listGate = options.listGate ?? new ListingGate({ concurrency: listingGateConcurrency(pgStore) });
    // SM6–SM12, DI14: construct meaning-search runtime lazily (started after listen below; 0 timers/RAM/dlopen when off).
    let meaningRef: MeaningController | null = null;
    const vec = openVecRuntime({
      kernel,
      log,
      dataDirPath: settings.cache ?? settings.profileDir ?? dataDir(process.env, process.platform),
      ...options.vec,
      endpoint: options.vec?.endpoint ?? (() => meaningRef?.resolveEndpoint() ?? null),
      ensureEndpointForGen:
        options.vec?.endpoint !== undefined
          ? undefined
          : gen => meaningRef?.ensureEndpointForGen(gen) ?? Promise.resolve(null),
      maxBytes: options.vec?.maxBytes ?? settings.meaningRamBytes,
    });
    const meaning = createMeaningController({
      kernel,
      key: key.key,
      startSetting: settings.meaning,
      vec,
      log,
      now: options.flows?.now,
      localOllamaUrl: options.meaning?.localOllamaUrl,
    });
    meaningRef = meaning;
    // SH1: the shell, made once in a process: its files under the names the bundler gave them.
    const baseShell = await shellOf();
    const shell =
      options.shellPage !== undefined
        ? {
            files: baseShell.files,
            get page() {
              return options.shellPage!(baseShell.page);
            },
          }
        : baseShell;
    const routes = merged(
      atomRoutes(kernel, asking, agentReads, listGate),
      changeRoutes(kernel, asking, gateway, (req, asker) => guarded(gate, req, asker), clock, options.agentTrail?.limits, agentReads, log, copyGuard, options.binLimits, openedTracker),
      binRoutes({ kernel, askerOf: asking, gateway, guard: (req, asker) => guarded(gate, req, asker), now: clock }),
      draftRoutes({ kernel, askerOf: asking, guard: (req, asker) => guarded(gate, req, asker), now: clock }),
      signInRoutes(gate, asking),
      yourRoutes(gate, asking, listGate),
      agentRoutes(gate, clock, gateway, agentReads),
      heldCallRoutes({ gate, askerOf: asking, gateway, flows, runs, flowSeconds: settings.flowSeconds, heldCalls, agentTrailLimits: options.agentTrail?.limits, binLimits: options.binLimits }),
      registryRoutes(kernel, asking, archives, (req, asker) => guarded(gate, req, asker), log),
      gatewayRoutes(kernel, asking, unpacked, flows, gateway.names),
      // TR10: the longest a firing may take on any Atom of the store: unpacking and loading its file, and the longest run the settings let (F6, F10, F14).
      triggerRoutes(kernel, asking, options.flows?.now ?? (() => Date.now()), LONGEST_FIRING_MS),
      recordRoutes(kernel, asking),
      runRoutes({ kernel, key: key.key, askerOf: asking, guard: (req, asker) => guarded(gate, req, asker), runs, now: clock, opened: openedTracker }),
      activityRoutes({
        kernel,
        key: key.key,
        askerOf: asking,
        guard: (req, asker) => guarded(gate, req, asker),
        runs,
        flows,
        plainHttp: req => overPlainHttp(gate, req),
        processReplicaId: () => processStateSync.replicaId,
        log,
        now: clock,
        longest: LONGEST_FIRING_MS,
        agentReads,
        agentTrailLimits: options.agentTrail?.limits,
      }),
      flowRoutes({ kernel, askerOf: asking, guard: (req, asker) => guarded(gate, req, asker), archives, log, proof: (req, user, body) => proven(gate, req, user, body), unpacked }),
      vaultRoutes({
        kernel,
        key: key.key,
        askerOf: asking,
        guard: (req, asker) => guarded(gate, req, asker),
        proof: (req, user, body) => proven(gate, req, user, body),
        plainHttp: req => overPlainHttp(gate, req),
        log,
        now: clock,
      }),
      updateRoutes({
        kernel,
        settings,
        updates,
        askerOf: asking,
        passiveAskerOf: passiveAsking,
        guard: (req, asker) => guarded(gate, req, asker),
        proof: (req, user, body) => proven(gate, req, user, body),
        log,
        options: options.updates,
      }),
      notificationRoutes({
        gate,
        notifications,
        askerOf: asking,
        passiveAskerOf: passiveAsking,
        guard: (req, asker) => guarded(gate, req, asker),
      }),
      meaning.routes({
        askerOf: asking,
        passiveAskerOf: passiveAsking,
        guard: (req, asker) => guarded(gate, req, asker),
        proof: (req, user, body) => proven(gate, req, user, body),
      }),
      appRoutes({ kernel, askerOf: asking, guard: (req, asker) => guarded(gate, req, asker), archives, proof: (req, user, body) => proven(gate, req, user, body), unpacked, now: clock, opened: openedTracker }),
      protectedRoutes({ kernel, key: key.key, askerOf: asking, now: options.flows?.now ?? clock }),
      searchRoutes(kernel, asking, (req, asker) => guarded(gate, req, asker), options.flows?.now, searchRate, agentReads, listGate, vec),
      linkRoutes(kernel, asking, linksRate, agentReads, listGate),
      options.routes ?? {},
    );
    // GW3, GW7: a request under a host of the gateway is asked by its token or by the guest: its cookie is not read.
    const hosting = hostingOf({
      kernel,
      names: gateway.names,
      asking: recordedBy(options.askedOnHost) ?? ((req: Request) => askerOnHost(gate, req)),
      unpacked,
      flows,
      runs,
      flowSeconds: settings.flowSeconds,
      tls: settings.tls !== null,
      now: clock,
      agentReads,
    });
    // LV1, LV2: live-updates WebSocket hub; uses read-only asker resolution (passive = true, never writes `used`).
    const watch = openWatch({
      kernel,
      key: key.key,
      origin: () => gate.origin,
      origins: settings.origins,
      askerOf: recordedBy(options.askedBy) ?? ((req: Request) => askerOf(gate, req, true)),
      flows,
      syntheticSessions: options.askedBy !== undefined,
      log,
      now: clock,
      ...options.watch,
    });
    // MC1–MC12, CL9: MCP Streamable HTTP endpoint (`/mcp`) and sibling LV resource follower.
    const mcp = openMcp({
      kernel,
      log,
      key: key.key,
      ephemeral: gate.ephemeral,
      onTooNew: startingServer !== null ? () => startingServer.markTooNew() : undefined,
      searchRate,
      linksRate,
      gateway,
      flows,
      runs,
      flowSeconds: settings.flowSeconds,
      now: options.mcp?.now ?? clock,
      agentReads,
      agentTrailLimits: options.agentTrail?.limits,
      copyGuard,
      listGate,
      binLimits: options.binLimits,
      vec,
      ...options.mcp,
    });
    cleanup.push(() => mcp.stop());
    const serveOptions: ServeOptions = {
      routes,
      cookie: () => gate.cookie,
      gateway: hosting,
      // SH8, SH9: what lies under an app's frame; SH14: whether a request of no origin carries an app's token.
      frames: (req, path) => framed({ kernel, unpacked, origin: () => gate.origin, now: clock }, req, path),
      byApp: req => byApp(kernel, req, clock()),
      byAppDraft: (req, atomId) => byAppDraft(kernel, req, atomId, clock()),
      // SH1: what is not the API at Atom's own names is the shell.
      shell: (req, path) => answerOfShell(shell, req, path),
      watch,
      mcp,
      testPeerIp: options.testPeerIp,
    };
    let serving: Serving;
    if (startingServer !== null) {
      startingServer.activate(kernel, serveOptions);
      serving = startingServer;
    } else {
      serving = serve(kernel, settings, log, serveOptions);
    }
    gate.origin = serving.origin;
    gate.cookie = cookieNameOf(serving.origin);
    // A10: on this machine over http, a browser keeps cookies apart by name, not by port.
    if (new URL(serving.origin).hostname === "localhost") log.info(`the session cookie is ${gate.cookie}: other servers on localhost receive it, and can set it`);
    if (!pgStore) {
      try {
        await setupCodeFor(gate, settings.store, log, options.terminal ?? Boolean(process.stdout.isTTY), settings.recover, settings.cache);
      } catch (error) {
        await serving.stop();
        stopFlowLifecycle();
        if (flowTimer !== null) clearInterval(flowTimer);
        updates.stop();
        await runs.stop();
        throw error;
      }
    }
    // TR13: firing begins when Atom has started; it has no request behind it.
    const fires = openFires({ kernel, flows, runs, log, now: clock, readMs: options.fires?.readMs, lookMs: options.fires?.lookMs });
    // TR19: and so does following the record of changes, for the triggers by a change.
    const following = openFollows({ kernel, flows, runs, log, now: clock, longest: LONGEST_FIRING_MS, lookMs: options.fires?.lookMs, kept: options.changesKept });
    // SR5: finish any text-index sweep another Atom left, and sweep after future type search-path changes.
    const sweeper = openSweeper(kernel, log);
    // GR3 (d4): finish any link sweep left unfinished or triggered by parser/ST8 change (0 timers at idle).
    const linkSweeper = openLinkSweeper(kernel, log, { now: clock });
    // GR2 (d4), DI14: once-per-day-per-database link round (0 timers while `atom_link_pending` is empty).
    const linkDaily = openLinkDaily(kernel, linkWaker, log, { now: clock });
    // SM6–SM12, DI14: load saved meaning endpoint config (or A47 start setting) and start lazily.
    cleanup.push(() => {
      meaning.stop();
      return vec.stop();
    });
    await meaning.start();
    vec.start();
    await Promise.all([runs.ready, fires.ready, following.ready, heldCalls.ready]);
    return {
      ...serving,
      kernel,
      keyFrom: key.from,
      key: key.key,
      gate,
      archives,
      unpacked,
      flows,
      fires,
      follows: following,
      runs,
      watch,
      mcp,
      sweeper,
      linkWaker,
      linkSweeper,
      linkDaily,
      vec,
      meaning,
      updates,
      processStateSync,
      heldCalls,
      agentReads,
      opened: openedTracker,
      notifications,
      processLedger,
      treeFollower,
      listGate,
      async stop() {
        // CL14, TR13, RN18, SR5, DI9: flip `/health/ready` and `/health` to `503` IMMEDIATELY,
        // stop claiming new trigger firings & waiting-run legs, close WS (1001) & MCP SSE,
        // and drain in-flight HTTP requests up to `AVIOOS_SHUTDOWN_SECONDS` before closing the store.
        serving.beginDrain?.();
        updates.stop();
        await Promise.all([
          sweeper.stop(),
          linkSweeper.stop(),
          linkDaily.stop(),
          linkWaker.stop(),
          vec.stop(),
          fires.stop(),
          following.stop(),
          runs.stop(),
          heldCalls.stop(),
          notifications.stop(),
          serving.stop(settings.shutdownSeconds * 1000),
        ]);
        await agentReads.stop();
        await openedTracker.stop();
        // F6: when Atom stops, every process is ended.
        flowStopped = true;
        stopFlowLifecycle();
        if (flowTimer !== null) {
          clearInterval(flowTimer);
          flowTimer = null;
        }
        if (flowLookInFlight !== null) await flowLookInFlight;
        await flows.stop();
        treeFollower.stop();
        linuxReaper.stop();
        await processStateSync.stop();
        // CL14, ST13: wait briefly if a forced-drain handler is still unwinding a kernel reading/transaction
        // so `kernel.close()` never throws an unhandled `ST13` rejection during `SIGTERM` shutdown.
        const closeDeadline = Date.now() + 2_000;
        for (;;) {
          try {
            await kernel.close();
            break;
          } catch (error) {
            if (error instanceof AtomError && error.code === "input.invalid" && Date.now() < closeDeadline) {
              await new Promise(r => setTimeout(r, 25));
              continue;
            }
            if (error instanceof AtomError && error.code === "input.invalid") {
              log.error("shutdown drain expired with an active store transaction still unwinding; exiting without closing the store handle");
              break;
            }
            throw error;
          }
        }
      },
    };
  } catch (error) {
    for (const fn of cleanup.reverse()) {
      try {
        await fn();
      } catch {
        // Ignore cleanup failure on startup error.
      }
    }
    try {
      await kernel.close();
    } catch {
      // Never mask the startup failure with a cleanup error.
    }
    throw error;
  }
}

/** The routes of several sets as one: the methods of one path together. */
function merged(...sets: Routes[]): Routes {
  const all: Routes = {};
  for (const set of sets) {
    for (const [path, methods] of Object.entries(set)) all[path] = { ...all[path], ...methods };
  }
  return all;
}

/** AG3: who the tests say asks is recorded as Atom records who it finds asking (`recordAsker`); a copy of one is not. */
function recordedBy(of: ((req: Request) => Asker | Promise<Asker>) | undefined): ((req: Request) => Promise<Asker>) | undefined {
  return of === undefined ? undefined : async req => {
    const asker = await of(req);
    return recorded(asker) === null ? recordAsker({ ...asker }) : asker;
  };
}
