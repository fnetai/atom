// SM3, SM9, SM10, SM11, SM12, A27, A45, A47, W2, W9, W11, W13:
// Settings › Search by meaning server routes and Vault-backed endpoint controller.
//
// - Non-secret config lives in `store['vec_endpoint']` (NOT an atom), so PATCH /atoms/:id,
//   move/copy/delete/restore, Undo, /mcp, and agent tokens physically have zero write path.
// - `store['vec_model']`, `store['vec_gen']`, `store['vec_endpoint']`, and the metadata-only
//   durable audit ring buffer (`store['vec_audit']`) commit atomically in ONE transaction.
// - `ST8` exports never include `store['vec_*']` or `vault`, and a copied store with a different
//   installation key fingerprint (or replaced key) resolves to `null` (off, words keep answering).
// - Outside API keys are sealed in Vault under unique `meaning.embed_key.<nonce>` names bound to
//   `new URL(url).origin` (`EmbedderEndpoint.apiKeyOrigin`), never returned to the page, and never
//   logged or written to `store['vec_model']` or `store['vec_audit']`.

import { createHash, randomBytes } from "node:crypto";
import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelWriter } from "../../kernel/kernel";
import { resolveTargets, type EmbedderEndpoint, type EmbedderError, type EmbedderProtocol } from "../../kernel/vec/address";
import { calibrateEndpointModel } from "../../kernel/vec/calibration";
import { checkOllamaModelLocal, embedOnce, listOllamaLocalModels } from "../../kernel/vec/embedder";
import { computePrefixId } from "../../kernel/vec/filler";
import { KNOWN_MODELS, PROBE_SENTENCE, resolveModelSpec } from "../../kernel/vec/models";
import type { VecModelState } from "../../kernel/vec-store";
import { isActiveAdministrator } from "../activity/access";
import { writingAs, type Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, OTHER_BODY_LIMIT, type Guard } from "../changes";
import { fingerprintOf } from "../key";
import { onlyKeys } from "../registry/asked";
import { answer, type Handler, type Log, type Routes } from "../serve";
import type { MeaningStartSetting } from "../settings";
import { stillStands } from "../store/standing";
import { requireVault, RESERVED_SECRET_PREFIX, VAULT_KIND, VAULT_SECRET, VAULT_VERSION } from "../vault/places";
import { sealVault, unsealVault } from "../vault/seal";
import { readMeaningNoticeEpoch, writeMeaningNoticeEpoch } from "../yours/prefs";
import type { VecEndpointConfig, VecRuntime } from "./runtime";

export const LOCAL_OLLAMA_URL = "http://127.0.0.1:11434";
export const RECOMMENDED_OLLAMA_MODEL = "qwen3-embedding:0.6b";
export const RECOMMENDED_OLLAMA_APPROX_MB = 640;
export const MEANING_KEY_PREFIX = RESERVED_SECRET_PREFIX;
const MAX_API_KEY_BYTES = 32 * 1024;
const MAX_MODEL_NAME_CHARS = 200;
const PROBE_TIMEOUT_MS = 5_000;
const CALIBRATE_TIMEOUT_MS = 30_000;
const PROBE_SHOW_LIMIT = 16;
const START_RETRY_BASE_MS = 2_000;
const START_RETRY_MAX_MS = 60_000;
const START_RETRY_LONG_AFTER_MS = 10 * 60_000;
const START_RETRY_LONG_MS = 5 * 60_000;
const INVALID_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Non-secret endpoint record stored in `store['vec_endpoint']` (never an atom, never exported). */
export interface StoredMeaningEndpoint {
  readonly kind: "ollama_local" | "typed";
  readonly protocol: EmbedderProtocol;
  readonly url: string;
  readonly model: string;
  readonly leaves_machine: boolean;
  readonly is_local_other: boolean;
  readonly outside_notice_epoch: number;
  readonly vault_secret_name: string | null;
  readonly api_key_origin: string | null;
  readonly key_fingerprint: string;
  readonly updated_by: string;
  readonly updated_at: string;
}

export interface MeaningControllerAt {
  readonly kernel: Kernel;
  readonly key: Buffer;
  readonly startSetting: MeaningStartSetting | null;
  readonly vec: VecRuntime;
  readonly log: Log;
  readonly now?: () => number;
  /** Optional local Ollama base URL override strictly for tests (defaults to literal `http://127.0.0.1:11434`). */
  readonly localOllamaUrl?: string;
  /** Optional base delay for start-setting retry backoff (tests only). */
  readonly startRetryBaseMs?: number;
}

export interface MeaningController {
  /** Loads saved config (or `A47` start setting) before `vec.start()`. */
  start(): Promise<void>;
  /** Stops background startup calibration and retry timers, if any. */
  stop(): void;
  /** Dynamic resolver passed to `openVecRuntime({ endpoint })`. */
  resolveEndpoint(): VecEndpointConfig | null;
  /** Gen-pinned resolver: reloads from store in one snapshot if `vec_gen` changed; returns `null` if mismatched. */
  ensureEndpointForGen(gen: number): Promise<VecEndpointConfig | null>;
  /** Returns HTTP routes for `/api/v1/system/meaning*`. */
  routes(deps: {
    askerOf: AskerOf;
    passiveAskerOf: AskerOf;
    guard: Guard;
    proof: (req: Request, user: Id, body: JsonObject) => Promise<void>;
  }): Routes;
}

function sanitizeDisplayUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function originOfUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

function isKnownEmbeddingModel(name: string): boolean {
  const base = name.trim().toLowerCase().replace(/:latest$/, "");
  if (Object.hasOwn(KNOWN_MODELS, name.trim().toLowerCase()) || Object.hasOwn(KNOWN_MODELS, base)) return true;
  return base.includes("embed") || base.includes("bge") || base.includes("e5");
}

function parseStoredEndpoint(raw: string | null): StoredMeaningEndpoint | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    if (o.kind !== "ollama_local" && o.kind !== "typed") return null;
    if (o.protocol !== "ollama" && o.protocol !== "openai") return null;
    if (typeof o.url !== "string" || o.url.length === 0) return null;
    if (typeof o.model !== "string" || o.model.length === 0) return null;
    if (typeof o.leaves_machine !== "boolean" || typeof o.is_local_other !== "boolean") return null;
    if (typeof o.outside_notice_epoch !== "number" || !Number.isSafeInteger(o.outside_notice_epoch) || o.outside_notice_epoch < 0) return null;
    if (o.vault_secret_name !== null && typeof o.vault_secret_name !== "string") return null;
    if (o.api_key_origin !== null && typeof o.api_key_origin !== "string") return null;
    if (typeof o.key_fingerprint !== "string" || o.key_fingerprint.length === 0) return null;
    return {
      kind: o.kind,
      protocol: o.protocol,
      url: o.url,
      model: o.model,
      leaves_machine: o.leaves_machine,
      is_local_other: o.is_local_other,
      outside_notice_epoch: o.outside_notice_epoch,
      vault_secret_name: o.vault_secret_name,
      api_key_origin: o.api_key_origin,
      key_fingerprint: o.key_fingerprint,
      updated_by: typeof o.updated_by === "string" ? o.updated_by : "",
      updated_at: typeof o.updated_at === "string" ? o.updated_at : "",
    };
  } catch {
    return null;
  }
}

function validateModelName(value: unknown): string {
  if (typeof value !== "string" || !value.isWellFormed()) {
    throw new AtomError("input.invalid", "model: a valid model name is required");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || [...trimmed].length > MAX_MODEL_NAME_CHARS || INVALID_CONTROL_RE.test(trimmed)) {
    throw new AtomError("input.invalid", "model: a valid model name is required");
  }
  return trimmed;
}

const INVALID_API_KEY_CHAR_RE = /[^\x21-\x7e]/;

function validateApiKey(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !value.isWellFormed() || INVALID_API_KEY_CHAR_RE.test(value)) {
    throw new AtomError("input.invalid", "api_key: must be printable ASCII without spaces");
  }
  if (Buffer.byteLength(value, "utf8") > MAX_API_KEY_BYTES) {
    throw new AtomError("input.invalid", "api_key: too long");
  }
  return value;
}

function validateTypedUrl(raw: unknown): { url: string; origin: string } {
  if (typeof raw !== "string" || !raw.isWellFormed()) {
    throw new AtomError("input.invalid", "url: a valid http:// or https:// address is required");
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AtomError("input.invalid", "url: a valid http:// or https:// address is required");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AtomError("input.invalid", "url: only http:// (loopback) or https:// addresses are allowed");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new AtomError("input.invalid", "url: must not contain credentials, query string, or fragment");
  }
  const clean = parsed.toString().replace(/\/+$/, "");
  return { url: clean, origin: parsed.origin };
}

function errorDetail(err: EmbedderError): { kind: EmbedderError["kind"]; status: number | null } {
  return { kind: err.kind, status: err.status ?? null };
}

function failUnavailable(err: EmbedderError): never {
  throw new AtomError("meaning.unavailable", JSON.stringify(errorDetail(err)));
}

function safeModelErrorMessage(code: string, err: EmbedderError): AtomError {
  if (err.kind === "forbidden_address" || err.kind === "policy_denied" || err.kind === "invalid_endpoint") {
    return new AtomError("input.invalid", `url: ${err.kind}`);
  }
  return new AtomError(code as "meaning.unavailable", JSON.stringify(errorDetail(err)));
}

function startSettingLeavesMachine(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === "unix:") return false;
    const h = u.hostname.toLowerCase();
    return !(h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost");
  } catch {
    return true;
  }
}

function startSettingNoticeEpoch(s: MeaningStartSetting, leavesMachine: boolean): number {
  if (!leavesMachine) return 0;
  const h = createHash("sha256").update(`${s.protocol}\0${s.url}\0${s.model}`).digest();
  // Positive 52-bit integer derived deterministically from the start setting.
  return (h.readUInt32BE(0) * 0x100000 + (h.readUInt32BE(4) & 0xfffff)) || 1;
}

async function writeMeaningVaultKey(tx: KernelWriter, key: Uint8Array, plainKey: string, by: Id): Promise<string> {
  const vault = await requireVault(tx);
  const name = `${MEANING_KEY_PREFIX}${randomBytes(6).toString("hex")}`;
  const secret = await tx.create(
    {
      parent_id: vault.id,
      doc: { name, type: VAULT_SECRET, description: "API key for Search by meaning", kind: VAULT_KIND, next: 2 },
    },
    by,
  );
  const sealed = sealVault(key, secret.id, 1, plainKey);
  await tx.create(
    { parent_id: secret.id, doc: { name: "1", type: VAULT_VERSION, version: 1, sealed } },
    by,
  );
  return name;
}

async function readMeaningVaultKey(tx: Parameters<typeof readMeaningNoticeEpoch>[0], key: Uint8Array, secretName: string): Promise<string | null> {
  if (!secretName.startsWith(MEANING_KEY_PREFIX)) return null;
  const vault = await tx.byUrn("vault");
  if (vault === null) return null;
  const secret = await tx.child(vault.id, secretName);
  if (secret === null || secret.type !== VAULT_SECRET) return null;
  const ver = await tx.child(secret.id, "1");
  if (ver === null || ver.type !== VAULT_VERSION || typeof ver.doc.sealed !== "string") return null;
  return unsealVault(key, secret.id, 1, ver.doc.sealed);
}

async function sweepMeaningVaultKeys(tx: KernelWriter, keepName: string | null): Promise<number> {
  const vault = await tx.byUrn("vault");
  if (vault === null) return 0;
  let removed = 0;
  let after: string | undefined;
  do {
    const page = await tx.children(vault.id, { limit: 100, ...(after ? { after } : {}) });
    for (const atom of page.atoms) {
      if (atom.type === VAULT_SECRET && atom.name.startsWith(MEANING_KEY_PREFIX) && atom.name !== keepName) {
        await tx.remove(atom.id);
        removed++;
      }
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
  return removed;
}

async function buildVecModelState(
  endpoint: EmbedderEndpoint,
  signal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly modelState: VecModelState; readonly leavesMachine: boolean }
  | { readonly ok: false; readonly error: EmbedderError }
> {
  const spec = resolveModelSpec(endpoint.model);
  const probeRes = await embedOnce(endpoint, [PROBE_SENTENCE], { timeoutMs: CALIBRATE_TIMEOUT_MS, signal });
  if (!probeRes.ok) return { ok: false, error: probeRes.error };
  const probeVec = Array.from(probeRes.vectors[0]!);
  const cal = await calibrateEndpointModel({ ...endpoint, expectedDim: probeVec.length }, endpoint.model, {
    timeoutMs: CALIBRATE_TIMEOUT_MS,
    signal,
  });
  if (!cal.ok) return { ok: false, error: cal.error };
  const modelState: VecModelState = {
    model_id: endpoint.model,
    dim: probeVec.length,
    quant: "int8",
    prefix_id: computePrefixId(spec),
    digest: null,
    probe_vec: probeVec,
    sure_high: cal.levels.calibrated ? cal.levels.sureHigh : null,
    sure_mid: cal.levels.calibrated ? cal.levels.sureMid : null,
    sure_margin_floor: cal.levels.calibrated ? (cal.levels.sureMarginFloor ?? null) : null,
    sure_margin_gap: cal.levels.calibrated ? (cal.levels.sureMarginGap ?? null) : null,
    door_mid: cal.levels.calibrated ? (cal.levels.doorMid ?? null) : null,
    door_spread: cal.levels.calibrated ? (cal.levels.doorSpread ?? null) : null,
    calibrated: cal.levels.calibrated,
  };
  return { ok: true, modelState, leavesMachine: probeRes.leavesMachine };
}

function supportsEmbeddingCapability(capabilities: readonly string[] | null): boolean {
  // Older Ollama versions omit `capabilities` entirely; keep them. When present, require `"embedding"`.
  return capabilities === null || capabilities.includes("embedding");
}

function linkSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  if (a.aborted || b.aborted) {
    ctrl.abort();
    return { signal: ctrl.signal, dispose: () => {} };
  }
  a.addEventListener("abort", abort, { once: true });
  b.addEventListener("abort", abort, { once: true });
  return {
    signal: ctrl.signal,
    dispose: () => {
      a.removeEventListener("abort", abort);
      b.removeEventListener("abort", abort);
    },
  };
}

export function createMeaningController(at: MeaningControllerAt): MeaningController {
  const now = at.now ?? Date.now;
  const localUrl = (at.localOllamaUrl ?? LOCAL_OLLAMA_URL).replace(/\/+$/, "");
  const myKeyFp = fingerprintOf(at.key);
  const startRetryBaseMs = Math.max(10, at.startRetryBaseMs ?? START_RETRY_BASE_MS);

  let activeConfig: VecEndpointConfig | null = null;
  let activeStored: StoredMeaningEndpoint | null = null;
  let lastLoadedGen: number | null = null;
  let pendingRefresh: Promise<void> | null = null;
  let inFlight = false;
  let activeOpCtrl: AbortController | null = null;
  let disableEpoch = 0;
  let startupCtrl: AbortController | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let startupAttempts = 0;
  let startupFirstFailAt: number | null = null;
  let startupInFlight = false;
  let startSettingRemoteResolved: boolean | null = null;
  let stopped = false;

  const buildStartSettingConfig = (s: MeaningStartSetting, leavesOverride?: boolean): VecEndpointConfig => {
    const leavesMachine = leavesOverride ?? startSettingRemoteResolved ?? startSettingLeavesMachine(s.url);
    return {
      kind: "typed",
      lockedByStartSetting: true,
      leavesMachine,
      isLocalOther: !leavesMachine && s.protocol !== "ollama",
      endpoint: {
        protocol: s.protocol,
        url: s.url,
        model: s.model,
        ...(s.apiKey !== null ? { apiKey: s.apiKey, apiKeyOrigin: originOfUrl(s.url) ?? undefined } : {}),
        allowPrivateHttp: true,
        allowRemoteHttps: s.allowRemoteHttps,
      },
    };
  };

  const refreshFromStore = async (): Promise<void> => {
    if (at.startSetting !== null) {
      const snap = await at.kernel.reading(async tx => ({
        meta: await tx.vecMeta(),
        cfg: await tx.vecMeaningConfig(),
      }));
      const stored = parseStoredEndpoint(snap.cfg.endpoint);
      if (stored !== null && startSettingMatchesConfig(at.startSetting, stored)) {
        startSettingRemoteResolved = stored.leaves_machine;
        activeStored = stored;
      }
      activeConfig = buildStartSettingConfig(at.startSetting);
      lastLoadedGen = snap.meta.gen;
      return;
    }
    if (pendingRefresh !== null) {
      await pendingRefresh;
      return;
    }
    const run = (async () => {
      const loaded = await at.kernel.reading(async tx => {
        const meta = await tx.vecMeta();
        const cfg = await tx.vecMeaningConfig();
        const stored = parseStoredEndpoint(cfg.endpoint);
        if (stored === null) return { gen: meta.gen, stored: null, apiKey: null as string | null, valid: false };
        // SM11, A47: removing AVIOOS_MEANING_* must stop sending immediately; never load a start_settings record as manual config.
        if (stored.updated_by === "start_settings") {
          return { gen: meta.gen, stored: null, apiKey: null as string | null, valid: false };
        }
        if (stored.key_fingerprint !== myKeyFp) {
          // Copied store opened with a different key: refuse to send anything.
          return { gen: meta.gen, stored: null, apiKey: null as string | null, valid: false };
        }
        if (stored.vault_secret_name !== null) {
          const expectedOrigin = originOfUrl(stored.url);
          if (expectedOrigin === null || stored.api_key_origin !== expectedOrigin) {
            return { gen: meta.gen, stored: null, apiKey: null as string | null, valid: false };
          }
          const apiKey = await readMeaningVaultKey(tx, at.key, stored.vault_secret_name);
          if (apiKey === null) {
            return { gen: meta.gen, stored: null, apiKey: null as string | null, valid: false };
          }
          return { gen: meta.gen, stored, apiKey, valid: true };
        }
        return { gen: meta.gen, stored, apiKey: null as string | null, valid: true };
      });
      lastLoadedGen = loaded.gen;
      if (!loaded.valid || loaded.stored === null) {
        activeConfig = null;
        activeStored = null;
        return;
      }
      const s = loaded.stored;
      activeStored = s;
      activeConfig = {
        kind: s.kind,
        leavesMachine: s.leaves_machine,
        isLocalOther: s.is_local_other,
        lockedByStartSetting: false,
        endpoint: {
          protocol: s.protocol,
          url: s.url,
          model: s.model,
          ...(loaded.apiKey !== null ? { apiKey: loaded.apiKey, apiKeyOrigin: s.api_key_origin ?? undefined } : {}),
          allowPrivateHttp: false,
          allowRemoteHttps: s.leaves_machine,
        },
      };
    })().finally(() => {
      pendingRefresh = null;
    });
    pendingRefresh = run;
    await run;
  };

  const ensureEndpointForGen = async (gen: number): Promise<VecEndpointConfig | null> => {
    if (at.startSetting !== null) {
      if (activeConfig === null) activeConfig = buildStartSettingConfig(at.startSetting);
      return activeConfig;
    }
    if (lastLoadedGen === gen) return activeConfig;
    if (pendingRefresh !== null) {
      await pendingRefresh;
      if (lastLoadedGen === gen) return activeConfig;
    }
    await refreshFromStore();
    return lastLoadedGen === gen ? activeConfig : null;
  };

  const sweepVaultBestEffort = async (asker: Asker, keepSecretName: string | null): Promise<void> => {
    try {
      await writingAs(at.kernel, asker, tx => sweepMeaningVaultKeys(tx, keepSecretName));
    } catch (err) {
      at.log.error(`meaning: post-commit vault sweep failed (${err instanceof Error ? err.name : "error"})`);
    }
  };

  const requireAdminSession = async (req: Request, askerOf: AskerOf, guard: Guard): Promise<Asker> => {
    const asker = await askerOf(req);
    if (asker.how !== "session") throw new AtomError("session.unknown");
    guard(req, asker);
    const admin = await at.kernel.reading(tx => isActiveAdministrator(tx, asker));
    if (!admin) throw new AtomError("permission.denied", "system.edit");
    return asker;
  };

  const currentNoticeEpoch = (): number => {
    if (at.startSetting !== null) {
      const leaves = startSettingRemoteResolved ?? startSettingLeavesMachine(at.startSetting.url);
      return activeStored?.outside_notice_epoch ?? startSettingNoticeEpoch(at.startSetting, leaves);
    }
    return activeStored?.outside_notice_epoch ?? 0;
  };

  const isOutsideActive = async (): Promise<boolean> => {
    const pub = await at.vec.publicStatus();
    return pub.disclosure === "outside";
  };

  const runExclusive = async <T>(reqSignal: AbortSignal, fn: (opSignal: AbortSignal, myDisableEpoch: number) => Promise<T>): Promise<T> => {
    if (inFlight) throw new AtomError("meaning.busy");
    inFlight = true;
    const opCtrl = new AbortController();
    activeOpCtrl = opCtrl;
    const myDisableEpoch = disableEpoch;
    const linked = linkSignals(reqSignal, opCtrl.signal);
    try {
      return await fn(linked.signal, myDisableEpoch);
    } finally {
      linked.dispose();
      if (activeOpCtrl === opCtrl) activeOpCtrl = null;
      inFlight = false;
    }
  };

  const assertStillAllowed = (opSignal: AbortSignal, myDisableEpoch: number): void => {
    if (opSignal.aborted || disableEpoch !== myDisableEpoch) {
      throw new AtomError("meaning.busy", "operation cancelled or disabled");
    }
  };

  const clearStartupTimer = () => {
    if (startupTimer !== null) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
  };

  const scheduleStartupRetry = () => {
    if (stopped || at.startSetting === null || startupTimer !== null) return;
    const t = now();
    if (startupFirstFailAt === null) startupFirstFailAt = t;
    const elapsed = t - startupFirstFailAt;
    const delay =
      elapsed >= START_RETRY_LONG_AFTER_MS && at.startRetryBaseMs === undefined
        ? START_RETRY_LONG_MS
        : Math.min(START_RETRY_MAX_MS, startRetryBaseMs * Math.pow(2, Math.min(startupAttempts, 6)));
    startupAttempts++;
    const timer = setTimeout(() => {
      startupTimer = null;
      void ensureStartSettingModel().catch(() => {});
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
    startupTimer = timer;
  };

  const startSettingMatchesConfig = (s: MeaningStartSetting, stored: StoredMeaningEndpoint | null): boolean => {
    if (stored === null) return false;
    return (
      stored.kind === "typed" &&
      stored.updated_by === "start_settings" &&
      stored.protocol === s.protocol &&
      stored.url === s.url &&
      stored.model === s.model
    );
  };

  const resolveStartSettingLeavesMachine = async (
    s: MeaningStartSetting,
    signal: AbortSignal,
  ): Promise<{ readonly ok: true; readonly leavesMachine: boolean } | { readonly ok: false; readonly error: EmbedderError }> => {
    if (startSettingLeavesMachine(s.url)) return { ok: true, leavesMachine: true };
    if (s.protocol === "ollama") {
      const show = await checkOllamaModelLocal({ url: s.url, model: s.model, timeoutMs: PROBE_TIMEOUT_MS, signal });
      if (!show.ok) return show;
      return { ok: true, leavesMachine: show.remote };
    }
    return { ok: true, leavesMachine: false };
  };

  const ensureStartSettingModel = async (): Promise<void> => {
    if (at.startSetting === null || stopped || startupInFlight) return;
    startupInFlight = true;
    clearStartupTimer();
    const s = at.startSetting;
    const ctrl = new AbortController();
    startupCtrl = ctrl;
    try {
      const snap = await at.kernel.reading(async tx => ({
        meta: await tx.vecMeta(),
        cfg: await tx.vecMeaningConfig(),
      }));
      const stored = parseStoredEndpoint(snap.cfg.endpoint);
      const urlLeaves = startSettingLeavesMachine(s.url);

      // Check whether a loopback Ollama start setting forwards remotely (even when stored config matches).
      const remoteCheck = await resolveStartSettingLeavesMachine(s, ctrl.signal);
      if (stopped || ctrl.signal.aborted) return;
      if (!remoteCheck.ok) {
        if (remoteCheck.error.kind !== "aborted") {
          at.log.info(`meaning start setting remote check failed (${remoteCheck.error.kind}${remoteCheck.error.status ? ` ${remoteCheck.error.status}` : ""})`);
          scheduleStartupRetry();
        }
        return;
      }
      const leavesMachine = remoteCheck.leavesMachine || urlLeaves;
      startSettingRemoteResolved = leavesMachine;

      if (snap.meta.model !== null && startSettingMatchesConfig(s, stored) && stored!.leaves_machine === leavesMachine) {
        activeStored = stored;
        activeConfig = buildStartSettingConfig(s, leavesMachine);
        lastLoadedGen = snap.meta.gen;
        startupAttempts = 0;
        startupFirstFailAt = null;
        return;
      }
      const cfg = buildStartSettingConfig(s, leavesMachine);
      const built = await buildVecModelState(cfg.endpoint, ctrl.signal);
      if (stopped || ctrl.signal.aborted) return;
      if (!built.ok) {
        if (built.error.kind !== "aborted") {
          at.log.info(`meaning start setting probe failed (${built.error.kind}${built.error.status ? ` ${built.error.status}` : ""})`);
          scheduleStartupRetry();
        }
        return;
      }
      const finalLeaves = built.leavesMachine || leavesMachine;
      startSettingRemoteResolved = finalLeaves;
      const atIso = new Date(now()).toISOString();
      const startStored: StoredMeaningEndpoint = {
        kind: "typed",
        protocol: s.protocol,
        url: s.url,
        model: s.model,
        leaves_machine: finalLeaves,
        is_local_other: !finalLeaves && s.protocol !== "ollama",
        outside_notice_epoch: startSettingNoticeEpoch(s, finalLeaves),
        vault_secret_name: null,
        api_key_origin: null,
        key_fingerprint: myKeyFp,
        updated_by: "start_settings",
        updated_at: atIso,
      };
      const committed = await at.kernel.vecSetModel(built.modelState, {
        endpoint: JSON.stringify(startStored),
        expectedGen: snap.meta.gen,
        auditEntry: {
          at: atIso,
          by: "start_settings",
          action: "start_setting_enable",
          protocol: s.protocol,
          display_url: sanitizeDisplayUrl(s.url),
          model: built.modelState.model_id,
          leaves_machine: startStored.leaves_machine,
        },
      });
      activeStored = startStored;
      activeConfig = { ...cfg, leavesMachine: startStored.leaves_machine };
      lastLoadedGen = committed.gen;
      startupAttempts = 0;
      startupFirstFailAt = null;
      at.vec.notifyModelChanged(built.modelState);
    } catch (err) {
      if (!stopped && !ctrl.signal.aborted) {
        at.log.info(`meaning start setting retry scheduled (${err instanceof Error ? err.name : "error"})`);
        scheduleStartupRetry();
      }
    } finally {
      if (startupCtrl === ctrl) startupCtrl = null;
      startupInFlight = false;
    }
  };

  const getStatus: (askerOf: AskerOf) => Handler = askerOf => async req => {
    const asker = await askerOf(req);
    if (asker.how !== "session") throw new AtomError("session.unknown");
    const meta = await at.kernel.vecMeta();
    if (lastLoadedGen === null || meta.gen !== lastLoadedGen) {
      await refreshFromStore();
    }
    const { isAdmin, seenEpoch } = await at.kernel.reading(async tx => ({
      isAdmin: await isActiveAdministrator(tx, asker),
      seenEpoch: await readMeaningNoticeEpoch(tx, asker.user),
    }));
    const pub = await at.vec.publicStatus();
    const epoch = currentNoticeEpoch();
    const noticePending = pub.disclosure === "outside" && epoch > 0 && seenEpoch !== epoch;
    if (!isAdmin) {
      return answer({
        enabled: pub.enabled,
        disclosure: pub.disclosure,
        notice_pending: noticePending,
      });
    }
    const status = await at.vec.adminStatus(now());
    const hasApiKey = activeStored?.vault_secret_name !== null && activeStored?.vault_secret_name !== undefined;
    return answer({
      enabled: pub.enabled,
      disclosure: pub.disclosure,
      notice_pending: noticePending,
      calibrated: status.calibrated,
      has_api_key: hasApiKey || at.startSetting?.apiKey != null,
      endpoint_protocol: status.endpointProtocol,
      model_id: status.modelId,
      display_url: status.displayUrl,
      leaves_machine: status.leavesMachine,
      locked_by_start_setting: at.startSetting !== null,
      in_flight: inFlight,
      status,
    });
  };

  const postProbe: (askerOf: AskerOf, guard: Guard) => Handler = (askerOf, guard) => async req => {
    await requireAdminSession(req, askerOf, guard);
    if (at.startSetting !== null) throw new AtomError("meaning.locked");
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, []);

    const tags = await listOllamaLocalModels({ url: localUrl, timeoutMs: PROBE_TIMEOUT_MS, signal: req.signal });
    if (!tags.ok) {
      return answer({ status: "not_found" });
    }
    if (tags.models.length === 0) {
      return answer({ status: "no_model", recommended: RECOMMENDED_OLLAMA_MODEL, approx_mb: RECOMMENDED_OLLAMA_APPROX_MB });
    }
    // Prefer qwen3-embedding:0.6b, then known embedding models, then remaining installed models.
    const sorted = [...tags.models].sort((a, b) => {
      const ar = a.name === RECOMMENDED_OLLAMA_MODEL ? 0 : isKnownEmbeddingModel(a.name) ? 1 : 2;
      const br = b.name === RECOMMENDED_OLLAMA_MODEL ? 0 : isKnownEmbeddingModel(b.name) ? 1 : 2;
      return ar - br || a.name.localeCompare(b.name);
    });
    const checked: Array<{ name: string; size_bytes: number | null; remote: boolean; known_embedding: boolean }> = [];
    for (const m of sorted.slice(0, PROBE_SHOW_LIMIT)) {
      if (req.signal.aborted) break;
      // Filter out models that explicitly advertise capabilities without `"embedding"` (chat/vision/etc.).
      if (!supportsEmbeddingCapability(m.capabilities)) continue;
      let remote = m.remote;
      if (!remote) {
        const show = await checkOllamaModelLocal({ url: localUrl, model: m.name, timeoutMs: PROBE_TIMEOUT_MS, signal: req.signal });
        if (show.ok && !supportsEmbeddingCapability(show.capabilities)) continue;
        remote = !show.ok || show.remote;
      }
      checked.push({
        name: m.name,
        size_bytes: m.sizeBytes,
        remote,
        known_embedding: m.name === RECOMMENDED_OLLAMA_MODEL || isKnownEmbeddingModel(m.name),
      });
    }
    if (checked.length === 0) {
      return answer({ status: "no_model", recommended: RECOMMENDED_OLLAMA_MODEL, approx_mb: RECOMMENDED_OLLAMA_APPROX_MB });
    }
    return answer({
      status: "ready",
      models: checked,
      recommended: RECOMMENDED_OLLAMA_MODEL,
      approx_mb: RECOMMENDED_OLLAMA_APPROX_MB,
    });
  };

  const postAction: (
    askerOf: AskerOf,
    guard: Guard,
    proof: (req: Request, user: Id, body: JsonObject) => Promise<void>,
  ) => Handler = (askerOf, guard, proof) => async req => {
    const asker = await requireAdminSession(req, askerOf, guard);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    const action = body.action;

    // SM11: Check again (retry) is allowed even under start settings — it changes no config.
    if (action === "retry") {
      onlyKeys(body, ["action"]);
      at.vec.retryNow();
      if (at.startSetting !== null) {
        clearStartupTimer();
        void ensureStartSettingModel().catch(() => {});
      }
      return answer({ ok: true, status: await at.vec.adminStatus(now()) });
    }

    // SM11, A47: Rebuild is allowed under start settings (same address, same model, new gen after same-name replacement).
    if (action === "rebuild") {
      onlyKeys(body, ["action"]);
      return await runExclusive(req.signal, async (opSignal, myDisableEpoch) => {
        const startGen = (await at.kernel.vecMeta()).gen;
        if (at.startSetting !== null) {
          const s = at.startSetting;
          const remoteCheck = await resolveStartSettingLeavesMachine(s, opSignal);
          if (!remoteCheck.ok) failUnavailable(remoteCheck.error);
          const leavesMachine = remoteCheck.leavesMachine || startSettingLeavesMachine(s.url);
          startSettingRemoteResolved = leavesMachine;
          const cfg = buildStartSettingConfig(s, leavesMachine);
          const built = await buildVecModelState(cfg.endpoint, opSignal);
          if (!built.ok) throw safeModelErrorMessage("meaning.unavailable", built.error);
          assertStillAllowed(opSignal, myDisableEpoch);
          const finalLeaves = built.leavesMachine || leavesMachine;
          startSettingRemoteResolved = finalLeaves;
          const atIso = new Date(now()).toISOString();
          const startStored: StoredMeaningEndpoint = {
            kind: "typed",
            protocol: s.protocol,
            url: s.url,
            model: s.model,
            leaves_machine: finalLeaves,
            is_local_other: !finalLeaves && s.protocol !== "ollama",
            outside_notice_epoch: startSettingNoticeEpoch(s, finalLeaves),
            vault_secret_name: null,
            api_key_origin: null,
            key_fingerprint: myKeyFp,
            updated_by: "start_settings",
            updated_at: atIso,
          };
          const committed = await writingAs(at.kernel, asker, async tx => {
            await stillStands(tx, asker);
            if (!(await isActiveAdministrator(tx, asker))) throw new AtomError("permission.denied", "system.edit");
            assertStillAllowed(opSignal, myDisableEpoch);
            return await tx.vecSetModel(built.modelState, {
              endpoint: JSON.stringify(startStored),
              expectedGen: startGen,
              auditEntry: {
                at: atIso,
                by: asker.user,
                action: "rebuild",
                model: built.modelState.model_id,
                calibrated: built.modelState.calibrated,
                leaves_machine: finalLeaves,
              },
            });
          });
          activeStored = startStored;
          activeConfig = { ...cfg, leavesMachine: finalLeaves };
          lastLoadedGen = committed.gen;
          clearStartupTimer();
          startupAttempts = 0;
          startupFirstFailAt = null;
          at.vec.notifyModelChanged(built.modelState);
          at.log.info(`meaning: rebuilt (start settings) model=${built.modelState.model_id} calibrated=${built.modelState.calibrated} by=${asker.user}`);
          return answer({ ok: true, calibrated: built.modelState.calibrated, status: await at.vec.adminStatus(now()) });
        }

        if (lastLoadedGen !== startGen) await refreshFromStore();
        if (activeConfig === null || activeStored === null) {
          throw new AtomError("input.invalid", "no model is configured");
        }
        if (
          activeConfig.kind === "ollama_local" ||
          (activeConfig.endpoint.protocol === "ollama" && !activeStored.leaves_machine && !startSettingLeavesMachine(activeConfig.endpoint.url))
        ) {
          const show = await checkOllamaModelLocal({
            url: activeConfig.endpoint.url,
            model: activeConfig.endpoint.model,
            timeoutMs: PROBE_TIMEOUT_MS,
            signal: opSignal,
          });
          if (!show.ok) failUnavailable(show.error);
          if (show.remote) throw new AtomError("meaning.needs_consent");
        }
        const built = await buildVecModelState(activeConfig.endpoint, opSignal);
        if (!built.ok) throw safeModelErrorMessage("meaning.unavailable", built.error);
        assertStillAllowed(opSignal, myDisableEpoch);
        const atIso = new Date(now()).toISOString();
        const committed = await writingAs(at.kernel, asker, async tx => {
          await stillStands(tx, asker);
          if (!(await isActiveAdministrator(tx, asker))) throw new AtomError("permission.denied", "system.edit");
          assertStillAllowed(opSignal, myDisableEpoch);
          return await tx.vecSetModel(built.modelState, {
            expectedGen: startGen,
            auditEntry: {
              at: atIso,
              by: asker.user,
              action: "rebuild",
              model: built.modelState.model_id,
              calibrated: built.modelState.calibrated,
              leaves_machine: activeStored!.leaves_machine,
            },
          });
        });
        lastLoadedGen = committed.gen;
        at.vec.notifyModelChanged(built.modelState);
        at.log.info(`meaning: rebuilt model=${built.modelState.model_id} calibrated=${built.modelState.calibrated} by=${asker.user}`);
        return answer({ ok: true, calibrated: built.modelState.calibrated, status: await at.vec.adminStatus(now()) });
      });
    }

    if (at.startSetting !== null) throw new AtomError("meaning.locked");

    // SM11, SM12: Turning off always wins — abort any in-flight enable/rebuild immediately.
    if (action === "disable") {
      onlyKeys(body, ["action"]);
      disableEpoch++;
      activeOpCtrl?.abort();
      const atIso = new Date(now()).toISOString();
      const prevOutside = await isOutsideActive();
      const committed = await writingAs(at.kernel, asker, async tx => {
        await stillStands(tx, asker);
        if (!(await isActiveAdministrator(tx, asker))) throw new AtomError("permission.denied", "system.edit");
        return await tx.vecSetModel(null, {
          endpoint: null,
          auditEntry: { at: atIso, by: asker.user, action: "disable", leaves_machine: prevOutside },
        });
      });
      activeConfig = null;
      activeStored = null;
      lastLoadedGen = committed.gen;
      at.vec.notifyModelChanged(null);
      // SM12: sweep all sealed meaning API keys from Vault after commit (non-fatal if sweep fails).
      await sweepVaultBestEffort(asker, null);
      at.log.info(`meaning: disabled by=${asker.user}`);
      return answer({ ok: true, enabled: false, disclosure: "off", status: await at.vec.adminStatus(now()) });
    }

    if (action === "enable_local_ollama") {
      onlyKeys(body, ["action", "model"]);
      const model = validateModelName(body.model);
      return await runExclusive(req.signal, async (opSignal, myDisableEpoch) => {
        const startGen = (await at.kernel.vecMeta()).gen;
        // SM11: validate live against literal 127.0.0.1 /api/tags and /api/show (fail closed!).
        const tags = await listOllamaLocalModels({ url: localUrl, timeoutMs: PROBE_TIMEOUT_MS, signal: opSignal });
        if (!tags.ok) failUnavailable(tags.error);
        const tag = tags.models.find(m => m.name === model);
        if (!tag) {
          throw new AtomError("input.invalid", "model: not installed in local Ollama");
        }
        if (!supportsEmbeddingCapability(tag.capabilities)) {
          throw new AtomError("input.invalid", "model: does not support embeddings");
        }
        if (tag.remote) throw new AtomError("meaning.needs_consent");
        const show = await checkOllamaModelLocal({ url: localUrl, model, timeoutMs: PROBE_TIMEOUT_MS, signal: opSignal });
        if (!show.ok) failUnavailable(show.error);
        if (!supportsEmbeddingCapability(show.capabilities)) {
          throw new AtomError("input.invalid", "model: does not support embeddings");
        }
        if (show.remote) throw new AtomError("meaning.needs_consent");

        const endpoint: EmbedderEndpoint = {
          protocol: "ollama",
          url: localUrl,
          model,
          allowPrivateHttp: false,
          allowRemoteHttps: false,
        };
        const built = await buildVecModelState(endpoint, opSignal);
        if (!built.ok) throw safeModelErrorMessage("meaning.unavailable", built.error);
        assertStillAllowed(opSignal, myDisableEpoch);

        const atIso = new Date(now()).toISOString();
        const stored: StoredMeaningEndpoint = {
          kind: "ollama_local",
          protocol: "ollama",
          url: localUrl,
          model,
          leaves_machine: false,
          is_local_other: false,
          outside_notice_epoch: activeStored?.outside_notice_epoch ?? 0,
          vault_secret_name: null,
          api_key_origin: null,
          key_fingerprint: myKeyFp,
          updated_by: asker.user,
          updated_at: atIso,
        };

        const committed = await writingAs(at.kernel, asker, async tx => {
          await stillStands(tx, asker);
          if (!(await isActiveAdministrator(tx, asker))) throw new AtomError("permission.denied", "system.edit");
          assertStillAllowed(opSignal, myDisableEpoch);
          return await tx.vecSetModel(built.modelState, {
            endpoint: JSON.stringify(stored),
            expectedGen: startGen,
            auditEntry: {
              at: atIso,
              by: asker.user,
              action: "enable_local_ollama",
              model,
              calibrated: built.modelState.calibrated,
              leaves_machine: false,
            },
          });
        });

        activeStored = stored;
        lastLoadedGen = committed.gen;
        activeConfig = {
          kind: "ollama_local",
          leavesMachine: false,
          isLocalOther: false,
          lockedByStartSetting: false,
          endpoint,
        };
        at.vec.notifyModelChanged(built.modelState);
        // Clean up any prior outside Vault key after atomic commit (non-fatal).
        await sweepVaultBestEffort(asker, null);
        at.log.info(`meaning: enabled local_ollama model=${model} calibrated=${built.modelState.calibrated} by=${asker.user}`);
        return answer({ ok: true, enabled: true, disclosure: "local_ollama", calibrated: built.modelState.calibrated, status: await at.vec.adminStatus(now()) });
      });
    }

    if (action === "enable_typed") {
      onlyKeys(body, ["action", "protocol", "url", "model", "api_key", "keep_api_key", "current", "code", "proof"]);
      const protocol = body.protocol;
      if (protocol !== "ollama" && protocol !== "openai") {
        throw new AtomError("input.invalid", "protocol: must be ollama or openai");
      }
      const { url, origin } = validateTypedUrl(body.url);
      const model = validateModelName(body.model);
      const newApiKey = validateApiKey(body.api_key);
      const keepApiKey = body.keep_api_key === true;

      // Check busy lock before consuming single-use A27 proof (TOTP code or passkey ticket).
      if (inFlight) throw new AtomError("meaning.busy");

      // SM11: A27 proof required for every typed/outside address change.
      await proof(req, asker.user, body);
      // Re-verify active administrator standing and unlocked state after argon2id proof yield.
      const stillAdmin = await at.kernel.reading(async tx => {
        await stillStands(tx, asker);
        return await isActiveAdministrator(tx, asker);
      });
      if (!stillAdmin) throw new AtomError("permission.denied", "system.edit");
      if (at.startSetting !== null) throw new AtomError("meaning.locked");

      return await runExclusive(req.signal, async (opSignal, myDisableEpoch) => {
        const startGen = (await at.kernel.vecMeta()).gen;
        // Resolve & validate target BEFORE sending any key or calibration text (refuses private plain HTTP & metadata!).
        const preTarget = await resolveTargets(
          { protocol, url, model, allowPrivateHttp: false, allowRemoteHttps: true },
          Date.now() + PROBE_TIMEOUT_MS,
          opSignal,
        );
        if (!preTarget.ok) throw safeModelErrorMessage("meaning.unavailable", preTarget.error);
        const target = preTarget.targets[0]!;
        let isLocalOther = false;
        let leavesMachine = target.leavesMachine;
        if (!target.leavesMachine && target.addressClass === "loopback") {
          if (protocol === "ollama") {
            const show = await checkOllamaModelLocal({ url, model, timeoutMs: PROBE_TIMEOUT_MS, signal: opSignal });
            if (!show.ok) failUnavailable(show.error);
            if (show.remote) leavesMachine = true;
          } else {
            isLocalOther = true;
          }
        }

        // Only reuse an existing sealed Vault key when `keep_api_key` is set AND the origin matches exactly.
        let effectiveApiKey: string | null = newApiKey;
        let reusedSecretName: string | null = null;
        if (effectiveApiKey === null && keepApiKey && activeStored?.vault_secret_name && activeStored.api_key_origin === origin) {
          effectiveApiKey = await at.kernel.reading(tx => readMeaningVaultKey(tx, at.key, activeStored!.vault_secret_name!));
          if (effectiveApiKey !== null) reusedSecretName = activeStored.vault_secret_name;
        }

        const endpoint: EmbedderEndpoint = {
          protocol,
          url,
          model,
          ...(effectiveApiKey !== null ? { apiKey: effectiveApiKey, apiKeyOrigin: origin } : {}),
          allowPrivateHttp: false,
          allowRemoteHttps: leavesMachine,
        };
        const built = await buildVecModelState(endpoint, opSignal);
        if (!built.ok) throw safeModelErrorMessage("meaning.unavailable", built.error);
        if (built.leavesMachine) leavesMachine = true;
        // Abort check right BEFORE any Vault write or commit so Cancel/disable never writes secrets or state.
        assertStillAllowed(opSignal, myDisableEpoch);

        // Write any new Vault secret BEFORE the atomic config tx; a crash before commit leaves at most
        // one unused sealed secret that the next change or disable sweeps automatically.
        let vaultSecretName: string | null = reusedSecretName;
        if (newApiKey !== null) {
          vaultSecretName = await writingAs(at.kernel, asker, tx => writeMeaningVaultKey(tx, at.key, newApiKey, asker.user));
        }

        const prevEpoch = activeStored?.outside_notice_epoch ?? 0;
        const sameOutsideTarget =
          activeStored !== null &&
          activeStored.leaves_machine &&
          activeStored.protocol === protocol &&
          activeStored.url === url &&
          activeStored.model === model;
        const tsEpoch = Math.floor(now());
        const nextEpoch = leavesMachine
          ? sameOutsideTarget
            ? prevEpoch
            : tsEpoch !== prevEpoch
              ? tsEpoch
              : prevEpoch + 1
          : prevEpoch;
        const atIso = new Date(now()).toISOString();
        const stored: StoredMeaningEndpoint = {
          kind: "typed",
          protocol,
          url,
          model,
          leaves_machine: leavesMachine,
          is_local_other: isLocalOther && !leavesMachine,
          outside_notice_epoch: nextEpoch,
          vault_secret_name: vaultSecretName,
          api_key_origin: vaultSecretName !== null ? origin : null,
          key_fingerprint: myKeyFp,
          updated_by: asker.user,
          updated_at: atIso,
        };

        assertStillAllowed(opSignal, myDisableEpoch);
        const committed = await writingAs(at.kernel, asker, async tx => {
          await stillStands(tx, asker);
          if (!(await isActiveAdministrator(tx, asker))) throw new AtomError("permission.denied", "system.edit");
          assertStillAllowed(opSignal, myDisableEpoch);
          return await tx.vecSetModel(built.modelState, {
            endpoint: JSON.stringify(stored),
            expectedGen: startGen,
            auditEntry: {
              at: atIso,
              by: asker.user,
              action: "enable_typed",
              protocol,
              display_url: sanitizeDisplayUrl(url),
              model,
              calibrated: built.modelState.calibrated,
              leaves_machine: leavesMachine,
              has_api_key: vaultSecretName !== null,
            },
          });
        });

        activeStored = stored;
        lastLoadedGen = committed.gen;
        activeConfig = {
          kind: "typed",
          leavesMachine,
          isLocalOther: stored.is_local_other,
          lockedByStartSetting: false,
          endpoint,
        };
        at.vec.notifyModelChanged(built.modelState);
        // Sweep any previous/orphan Vault secrets (non-fatal if sweep fails).
        await sweepVaultBestEffort(asker, vaultSecretName);
        const disclosure = leavesMachine ? "outside" : stored.is_local_other ? "local_other" : "local_ollama";
        at.log.info(
          `meaning: enabled typed protocol=${protocol} model=${model} leaves_machine=${leavesMachine} calibrated=${built.modelState.calibrated} by=${asker.user}`,
        );
        return answer({
          ok: true,
          enabled: true,
          disclosure,
          calibrated: built.modelState.calibrated,
          status: await at.vec.adminStatus(now()),
        });
      });
    }

    throw new AtomError("input.invalid", "action: unknown action");
  };

  const postNotice: (askerOf: AskerOf, guard: Guard) => Handler = (askerOf, guard) => async req => {
    const asker = await askerOf(req);
    if (asker.how !== "session") throw new AtomError("session.unknown");
    guard(req, asker);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, []);
    const epoch = currentNoticeEpoch();
    await writingAs(at.kernel, asker, async tx => {
      await stillStands(tx, asker);
      if (epoch > 0) await writeMeaningNoticeEpoch(tx, asker.user, epoch);
    });
    return answer({ ok: true, notice_pending: false });
  };

  return {
    async start() {
      await refreshFromStore();
      if (at.startSetting === null) {
        // SM11, A47: if AVIOOS_MEANING_* was removed since the previous start, clear the stored
        // start_settings record so the store is cleanly off (0 sends, Turn on offered again).
        const snap = await at.kernel.reading(async tx => ({
          meta: await tx.vecMeta(),
          cfg: await tx.vecMeaningConfig(),
        }));
        const stored = parseStoredEndpoint(snap.cfg.endpoint);
        if (stored?.updated_by === "start_settings") {
          await at.kernel.vecSetModel(null, {
            endpoint: null,
            expectedGen: snap.meta.gen,
            auditEntry: {
              at: new Date(now()).toISOString(),
              by: "start_settings_removed",
              action: "disable",
              leaves_machine: stored.leaves_machine,
            },
          }).catch(() => {});
          activeConfig = null;
          activeStored = null;
          lastLoadedGen = null;
          at.vec.notifyModelChanged(null);
        }
        return;
      }
      void ensureStartSettingModel().catch(() => {});
    },
    stop() {
      stopped = true;
      clearStartupTimer();
      startupCtrl?.abort();
      startupCtrl = null;
      activeOpCtrl?.abort();
      activeOpCtrl = null;
    },
    resolveEndpoint() {
      return activeConfig;
    },
    ensureEndpointForGen,
    routes(deps) {
      return {
        "/api/v1/system/meaning": {
          GET: getStatus(deps.passiveAskerOf),
          POST: postAction(deps.askerOf, deps.guard, deps.proof),
        },
        "/api/v1/system/meaning/probe": {
          POST: postProbe(deps.askerOf, deps.guard),
        },
        "/api/v1/system/meaning/notice": {
          POST: postNotice(deps.askerOf, deps.guard),
        },
      };
    },
  };
}
