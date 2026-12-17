// Shell-wide messages used by Home and the shell frame, kept separate from `words.ts`
// (which re-exports them alongside `DOOR_WORDS` and `PERMISSION_WORDS`) so Home's entry
// bundle stays within SH4's 150 KiB budget.

export { SAID, said } from "../shared/words";

/** SC2: what Atoms says where a link led to an atom that is not there, or that one may not see: the same words for both. */
export const LINK_GONE = "That link doesn’t open anything avioos can show you here. It may have been removed, or you may not have access to it.";

/** LV7: what a view says when what a person was viewing is removed or becomes unreadable: the same words for both (W3, SC2). */
export const VIEW_GONE = "What you were viewing is no longer available.";

/** LV7: what the shell says when an open app (or consent sheet app) is revoked or no longer opens its atom (SH16). */
export const appGone = (name: string): string => `“${name}” is no longer available.`;

/** LV8: what the shell says when a visible tab has been disconnected past 30 seconds or stopped permanently. */
export const LIVE_PAUSED = "Live updates paused — avioos can’t be reached.";

/** AS14: calm info notice when an open ask disappears live or returns 404/409 on submit (W3, LV7). */
export const ASK_GONE_OPEN = "This is no longer waiting. Someone else may have answered it, or it may have expired.";

/** AS14: calm info notice when a deep link `/waiting/<id>` returns 404 (SC2). */
export const ASK_LINK_GONE = "That link doesn’t open anything waiting for you. It may have been answered, expired, or it may not be for you.";

/** AS13: polite announcement when an answer is accepted (202). */
export const ASK_ANSWER_SENT = "Answer sent.";
