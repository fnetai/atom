// SH22 (#297): single shared stale-build detector and safe reload flow for all lazy-loaded shell
// and editor chunks (`lazyView`, `useLazyPart`, `loadRoutes`, and verified built-in editor chunk failures).
// - Zero extra requests on normal load (`SH4`): records the opaque `build` tag returned on the
//   signed-in `GET /api/v1/me` response at boot.
// - On a lazy-chunk load failure, probes `GET /api/v1/me` passively:
//     * 401 or guest -> normal sign-out / sign-in flow (`signed_out`), never "reload".
//     * 200 with a different `build` -> `"updated"` (`"avioos was updated. Reload to go on."`, ONE Reload button).
//     * 200 with the same `build` -> `"failed"` (`Try again` stays).
//     * Network error / status 0 -> `"offline"` (normal unreachable message).
// - Never reloads automatically: `reloadAfterUpdate()` flushes any pending editor draft first and
//   refuses to reload if the draft could not be kept so typed text is never lost.

import { signal } from "@preact/signals";
import { api } from "./api";
import { NETWORK_FAILED } from "./common-words";

export const UPDATED_MESSAGE = "avioos was updated. Reload to go on.";
export const CHUNK_FAILED_MESSAGE = "Couldn’t load this view. Try again.";
export const DRAFT_FLUSH_FAILED_MESSAGE = "Your latest changes couldn’t be kept yet. Copy your text or try Reload again.";
export const DRAFT_TOO_LARGE_MESSAGE = "Draft is too large to keep automatically. Save or copy your text first.";

export type ChunkFailureKind = "updated" | "signed_out" | "failed" | "offline";
export type DraftFlushResult = { ok: boolean; reason?: "too_large" };

let bootBuild: string | null = null;
let onSignedOutHandler: (() => void) | null = null;
let isSignedInCheck: (() => boolean) | null = null;
let draftFlushHook: (() => Promise<DraftFlushResult>) | null = null;

/** Top-level reload banner state when an out-of-view chunk (routes or editor) hits a stale build. */
export const updateReloadNeeded = signal(false);
/** Non-null when the user pressed Reload while a pending editor draft could not be flushed. */
export const updateReloadError = signal<string | null>(null);
/** Busy flag while flushing an open editor draft before reloading. */
export const updateReloadBusy = signal(false);

/** Registers the session-ended handler (wired once by `session.ts` to avoid circular imports). */
export function registerStaleBuildHooks(hooks: {
  onSignedOut?: () => void;
  isSignedIn?: () => boolean;
  flushDraft?: () => Promise<DraftFlushResult>;
}): void {
  if (hooks.onSignedOut !== undefined) onSignedOutHandler = hooks.onSignedOut;
  if (hooks.isSignedIn !== undefined) isSignedInCheck = hooks.isSignedIn;
  if (hooks.flushDraft !== undefined) draftFlushHook = hooks.flushDraft;
}

/** Clears update-reload banner state (e.g. on sign-out). */
export function clearStaleBuild(): void {
  updateReloadNeeded.value = false;
  updateReloadError.value = null;
}

/** Captures the build tag of the currently loaded JS bundle on first signed-in `/api/v1/me`. */
export function recordBootBuild(build: unknown): void {
  if (bootBuild === null && typeof build === "string" && build.length > 0) {
    bootBuild = build;
  }
}

/** Classifies a failed dynamic chunk import by passively probing `/api/v1/me`. */
export async function classifyChunkFailure(): Promise<ChunkFailureKind> {
  const res = await api<{ guest?: boolean; build?: string }>("/api/v1/me", { passive: true });
  if (res.status === 0) return "offline";
  if (res.status === 401) {
    updateReloadNeeded.value = false;
    updateReloadError.value = null;
    onSignedOutHandler?.();
    return "signed_out";
  }
  if (res.ok && res.data?.guest === true) {
    if (isSignedInCheck?.() === true) {
      updateReloadNeeded.value = false;
      updateReloadError.value = null;
      onSignedOutHandler?.();
      return "signed_out";
    }
    return "failed";
  }
  if (res.ok && typeof res.data?.build === "string" && res.data.build.length > 0) {
    if (bootBuild !== null && res.data.build !== bootBuild) {
      updateReloadNeeded.value = true;
      return "updated";
    }
    return "failed";
  }
  return "failed";
}

/** Returns user-facing message for a classified chunk failure. */
export function chunkFailureMessage(kind: ChunkFailureKind): string {
  if (kind === "updated") return updateReloadError.value ?? UPDATED_MESSAGE;
  if (kind === "offline") return NETWORK_FAILED;
  return CHUNK_FAILED_MESSAGE;
}

/**
 * User-triggered Reload after an update: flushes any pending editor draft first and only calls
 * `location.reload()` once the draft is safely kept (or no draft is pending).
 */
export async function reloadAfterUpdate(): Promise<void> {
  if (updateReloadBusy.value) return;
  updateReloadBusy.value = true;
  updateReloadError.value = null;
  try {
    if (draftFlushHook !== null) {
      const flushed = await draftFlushHook();
      if (isSignedInCheck?.() === false) return;
      if (!flushed.ok) {
        updateReloadError.value = flushed.reason === "too_large" ? DRAFT_TOO_LARGE_MESSAGE : DRAFT_FLUSH_FAILED_MESSAGE;
        return;
      }
    }
    if (isSignedInCheck?.() === false) return;
    location.reload();
  } finally {
    updateReloadBusy.value = false;
  }
}
