// SH22, LV8: single shared stale-build detector, passive session check, and safe reload flow for all
// lazy-loaded shell, live-connection (`live-transport.ts`), and editor chunks (`lazyView`,
// `useLazyPart`, `loadRoutes`, and verified built-in editor chunk failures).
// - Zero extra requests on normal load (`SH4`): captures the page's own entry `<script>` and
//   `<link rel="stylesheet">` asset URLs from `document` at boot (before lazy CSS is appended).
// - Because Bun content-hashes every chunk and embeds each lazy import's digest in its importer,
//   changing any lazy JS/CSS chunk or entry asset changes the entry asset list in `/`.
// - On a lazy-chunk load failure:
//     * If currently signed in, passively probes `/api/v1/me` first so expired sessions (`401`,
//       `guest: true` or another user's id) still take the normal sign-out / sign-in flow (`signed_out`), never Reload.
//     * Fetches `/` with `cache: "no-store"` and compares its entry assets against the page's own
//       boot entry assets (works both signed in and signed out, including pages opened signed out
//       before an update and signed in afterward).
//     * Different entry assets -> `"updated"` (`"avioos was updated. Reload to go on."`, calm info
//       banner, one Reload button).
//     * Same entry assets -> `"failed"` (`Try again` stays).
//     * Network error / status 0 -> `"offline"` (normal unreachable message).
// - Never reloads automatically: `reloadAfterUpdate()` flushes any pending verified built-in editor
//   draft first and refuses to reload (switching to failure tone) if the draft could not be kept.

import { signal } from "@preact/signals";
import { api, currentGuard } from "./api";
import { NETWORK_FAILED } from "./common-words";

export const UPDATED_MESSAGE = "avioos was updated. Reload to go on.";
export const CHUNK_FAILED_MESSAGE = "Couldn’t load this view. Try again.";
export const DRAFT_FLUSH_FAILED_MESSAGE = "Your latest changes couldn’t be kept yet. Copy your text or try Reload again.";
export const DRAFT_TOO_LARGE_MESSAGE = "Draft is too large to keep automatically. Save or copy your text first.";

export type ChunkFailureKind = "updated" | "signed_out" | "failed" | "offline";
export type SessionCheckResult = "ok" | "signed_out" | "offline" | "stale";
export type DraftFlushResult = { ok: boolean; reason?: "too_large" };

function entryAssetsFromDocument(doc: Document): string[] {
  const out: string[] = [];
  for (const el of doc.querySelectorAll('script[src^="/"], link[rel="stylesheet"][href^="/"]')) {
    const ref = el.getAttribute("src") ?? el.getAttribute("href");
    if (ref !== null && /\.(?:js|css)$/.test(ref)) out.push(ref);
  }
  return out.sort();
}

const bootEntryAssets: readonly string[] = typeof document !== "undefined" ? entryAssetsFromDocument(document) : [];

let onSignedOutHandler: (() => void) | null = null;
let isSignedInCheck: (() => boolean) | null = null;
let currentUserIdCheck: (() => string | null) | null = null;
let draftFlushHook: (() => Promise<DraftFlushResult>) | null = null;

/** Top-level reload banner state when any lazy chunk hits a stale build while signed in. */
export const updateReloadNeeded = signal(false);
/** Non-null when the user pressed Reload while a pending editor draft could not be flushed. */
export const updateReloadError = signal<string | null>(null);
/** Busy flag while flushing an open editor draft before reloading. */
export const updateReloadBusy = signal(false);

/** Registers lifecycle hooks (wired once by `session.ts` and `frame-host.ts` to avoid circular imports). */
export function registerStaleBuildHooks(hooks: {
  onSignedOut?: () => void;
  isSignedIn?: () => boolean;
  currentUserId?: () => string | null;
  flushDraft?: () => Promise<DraftFlushResult>;
}): void {
  if (hooks.onSignedOut !== undefined) onSignedOutHandler = hooks.onSignedOut;
  if (hooks.isSignedIn !== undefined) isSignedInCheck = hooks.isSignedIn;
  if (hooks.currentUserId !== undefined) currentUserIdCheck = hooks.currentUserId;
  if (hooks.flushDraft !== undefined) draftFlushHook = hooks.flushDraft;
}

/** Clears update-reload banner state (e.g. on sign-out). */
export function clearStaleBuild(): void {
  updateReloadNeeded.value = false;
  updateReloadError.value = null;
}

function sameSession(): () => boolean {
  const wasSignedIn = isSignedInCheck?.() === true;
  const id = currentUserIdCheck?.() ?? null;
  const guard = currentGuard();
  return () =>
    wasSignedIn
      ? isSignedInCheck?.() === true && currentGuard() === guard && (id === null || currentUserIdCheck?.() === id)
      : isSignedInCheck?.() !== true;
}

/**
 * LV8, SH22: passively probes `/api/v1/me` while guarding against late responses across sign-out
 * or account switches. Signs out on 401, guest, or another user's id.
 */
export async function checkSessionPassive(): Promise<SessionCheckResult> {
  if (isSignedInCheck?.() !== true) return "stale";
  const same = sameSession();
  const id = currentUserIdCheck?.() ?? null;
  const res = await api<{ guest?: boolean; user?: { id?: string } }>("/api/v1/me", { passive: true });
  if (!same()) return "stale";
  if (res.status === 0) return "offline";
  const uid = typeof res.data?.user?.id === "string" ? res.data.user.id : null;
  if (res.status === 401 || (res.ok && (res.data?.guest === true || (id !== null && uid !== null && uid !== id)))) {
    clearStaleBuild();
    onSignedOutHandler?.();
    return "signed_out";
  }
  return "ok";
}

/** Classifies a failed dynamic chunk import by checking session validity (if signed in) and fresh `/` entry assets. */
export async function classifyChunkFailure(): Promise<ChunkFailureKind> {
  const wasSignedIn = isSignedInCheck?.() === true;
  const same = sameSession();
  if (wasSignedIn) {
    const status = await checkSessionPassive();
    if (status === "offline") return "offline";
    if (status === "signed_out") return "signed_out";
    if (status === "stale") return "failed";
  }
  if (bootEntryAssets.length === 0) return "failed";
  let pageRes: Response;
  try {
    pageRes = await fetch("/", { cache: "no-store", headers: { Accept: "text/html" } });
  } catch {
    return "offline";
  }
  if (!same() || !pageRes.ok) return "failed";
  try {
    const html = await pageRes.text();
    if (!same()) return "failed";
    const fresh = entryAssetsFromDocument(new DOMParser().parseFromString(html, "text/html"));
    if (fresh.length > 0 && (fresh.length !== bootEntryAssets.length || fresh.some((a, i) => a !== bootEntryAssets[i]))) {
      updateReloadNeeded.value = true;
      return "updated";
    }
  } catch {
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
 * User-triggered Reload after an update: flushes any pending editor draft first (when signed in)
 * and only calls `location.reload()` once the draft is safely kept (or no draft is pending).
 */
export async function reloadAfterUpdate(): Promise<void> {
  if (updateReloadBusy.value) return;
  updateReloadBusy.value = true;
  updateReloadError.value = null;
  const wasSignedIn = isSignedInCheck?.() === true;
  try {
    if (wasSignedIn && draftFlushHook !== null) {
      const flushed = await draftFlushHook();
      if (isSignedInCheck?.() === false) return;
      if (!flushed.ok) {
        updateReloadError.value = flushed.reason === "too_large" ? DRAFT_TOO_LARGE_MESSAGE : DRAFT_FLUSH_FAILED_MESSAGE;
        return;
      }
    }
    if (wasSignedIn && isSignedInCheck?.() === false) return;
    location.reload();
  } finally {
    updateReloadBusy.value = false;
  }
}
