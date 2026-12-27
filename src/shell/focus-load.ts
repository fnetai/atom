// SH4, SH22: single shared loader for the lazy Focus chunk (`views/atoms-focus.tsx`) and `focus.css`.
// Never leaks an unhandled rejection; reports offline/stale chunk errors using the shell's shared
// messages and, on reload or Back/Forward, clears Focus so full Atoms renders with the banner.

import { focusHead, focusLoading, setFocus } from "./focus";
import { chunkFailureMessage, classifyChunkFailure } from "./stale-build";
import { currentVisit, me, notice } from "./state";

type AtomsFocusModule = typeof import("./views/atoms-focus");

export interface FocusActionGuard {
  readonly visit: number;
  readonly who: string | null;
}

/** Returns whether navigation and signed-in person are unchanged since `guard` was captured. */
export function isFocusActionCurrent(guard: FocusActionGuard): boolean {
  return currentVisit() === guard.visit && (me.value?.id ?? null) === guard.who;
}

let pending: Promise<AtomsFocusModule> | null = null;

/** Loads `views/atoms-focus.tsx` and its stylesheet together (deduplicated across callers). */
export function loadFocusChunk(): Promise<AtomsFocusModule> {
  pending ??= import("./views/atoms-focus")
    .then(async m => {
      await m.prepareFocus();
      return m;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

/** Handles a Focus chunk load failure using SH22 messages; optionally falls back to unfocused Atoms. */
async function handleFocusChunkFailure(fallbackToUnfocused: boolean, guard: FocusActionGuard): Promise<void> {
  if (fallbackToUnfocused) {
    focusLoading.value = false;
    setFocus(null);
  }
  const kind = await classifyChunkFailure();
  if (!isFocusActionCurrent(guard)) return;
  if (kind !== "signed_out" && kind !== "updated") {
    notice.value = { text: chunkFailureMessage(kind), tone: "failure" };
  }
}

/** Loads Focus chunk and runs `action`; only the load is caught into the shared failure banner. */
export async function runFocusAction(
  action: (mod: AtomsFocusModule, guard: FocusActionGuard) => void | Promise<void>,
  opts?: { fallbackToUnfocused?: boolean },
): Promise<boolean> {
  const guard: FocusActionGuard = { visit: currentVisit(), who: me.value?.id ?? null };
  let mod: AtomsFocusModule;
  try {
    mod = await loadFocusChunk();
  } catch {
    if (isFocusActionCurrent(guard)) {
      await handleFocusChunkFailure(opts?.fallbackToUnfocused === true, guard);
    }
    return false;
  }
  if (!isFocusActionCurrent(guard)) return false;
  await action(mod, guard);
  return true;
}

/** Loads Focus head for reload or Back/Forward; if it fails, shows full Atoms with the banner. */
export async function ensureFocusReady(): Promise<boolean> {
  if (focusHead.value !== null) return true;
  return await runFocusAction(() => {}, { fallbackToUnfocused: true });
}
