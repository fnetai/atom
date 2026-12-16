// UX6: what the shell says when something fails, in a person's words: what happened, and what
// one can do. Every failure of the contract (failures.md) has its sentence here, so that the
// shell never shows a failure's name alone; src/server/shell-words.test.ts holds the two equal.

export const SAID: Record<string, string> = {
  "atom.not_found": "That is not there, or you may not see it.",
  "atom.parent_not_found": "The place it was to go in is not there any more.",
  "atom.name_taken": "Something there already has that name. Choose another.",
  "atom.urn_taken": "That urn is another's already.",
  "atom.name_required": "It needs a name.",
  "atom.type_required": "It needs a type.",
  "atom.name_invalid": "That name cannot be used: it is too long, or not well-formed text.",
  "atom.type_invalid": "That type cannot be used.",
  "atom.urn_invalid": "That urn cannot be used.",
  "atom.too_large": "It holds too much to be kept as one atom.",
  "atom.too_deep": "It would lie too deep: move it higher up.",
  "atom.too_many": "That place holds as many as it may.",
  "atom.cycle": "Something cannot be moved into itself.",
  "atom.changed": "Someone changed it meanwhile. Look at it again, then try once more.",
  "grant.fixed": "Who may do what there is fixed, and cannot be changed this way.",
  "atom.kept": "Atom keeps that as it is: it cannot be changed or removed.",
  "input.invalid": "Something in what was sent was not right. Check it and try again.",
  "page.invalid": "The list could not go on from there. Open it again.",
  "permission.unknown": "That permission does not exist.",
  "store.too_new": "This Atom is older than its store. Start the newer Atom.",
  "store.unsupported": "This system cannot hold Atom's store. Atom needs a newer one.",
  "system.unsupported": "Atom does not run on this system.",
  "store.busy": "Atom is busy. Try again in a moment.",
  "store.closed": "Atom is stopping. Try again once it has started.",
  "store.failed": "Atom could not read or write its store. Try again; if it goes on, look at Atom's log.",
  "store.key": "Atom could not find the key of its store.",
  "settings.invalid": "Atom's settings are not right.",
  "request.misdirected": "That address is not this Atom's.",
  "path.unknown": "There is nothing at that address.",
  "method.unknown": "That cannot be done there.",
  "permission.denied": "You may not do that here. Ask whoever looks after this Atom.",
  "request.too_large": "That is too large to send.",
  "session.ended": "You were signed out. Sign in again.",
  "session.unknown": "You are not signed in. Sign in again.",
  "token.ended": "That key has ended. Make a new one.",
  "token.unknown": "That key is not known.",
  "token.too_many": "You have as many keys as you may. Remove one first.",
  "sign_in.refused": "That did not sign you in. Check the name and the password.",
  "sign_in.again": "Sign in again to do that.",
  "sign_in.step_required": "Enter the code of your second step.",
  "sign_in.too_many": "Too many tries. Wait a moment, then try again.",
  "sign_in.way_off": "That way of signing in is turned off.",
  "provider.unreachable": "The service you sign in with could not be reached. Try again.",
  "type.unknown": "That type is not known here.",
  "type.refused": "That does not fit what its type says.",
  "version.exists": "That version is published already.",
  "registry.kind_unknown": "That kind of package is not known.",
  "registry.kind_mismatch": "That package is of another kind.",
  "files.unknown": "Those files are not here.",
  "files.invalid": "Those files could not be read.",
  "files.too_many": "There are too many files.",
  "files.too_large": "The files are too large.",
  "files.withdrawn": "That version was withdrawn.",
  "files.busy": "The files are being kept just now. Try again in a moment.",
  "files.no_space": "Atom has no room left to keep them.",
  "address.refused": "That address cannot be used.",
  "address.unknown": "There is no site at that address.",
  "range.unsatisfiable": "That part of the file is not there.",
  "trigger.refused": "That trigger cannot be used.",
  "flow.unfit": "That flow cannot be run here.",
  "flow.unloadable": "That flow could not be started.",
  "flow.failed": "That flow failed.",
  "flow.timeout": "That flow took too long.",
  "flow.busy": "That flow is busy. Try again in a moment.",
  "run.not_waiting": "That run is not waiting for this.",
  "run.over": "This run has already ended.",
  "run.too_many": "Atom keeps as many runs as it may.",
  "ask.invalid": "Some fields need checking. Review the form and try again.",
  "app.refused": "That app cannot be let do that.",
  "app.unconsented": "Allow the app first.",
  "watch.too_many": "Too many live connections are open right now. Wait a moment, then try again.",
  "search.too_many": "Too many searches just now. Wait a moment, then try again.",
  "vault.full": "This secret already has ten versions and every one is held by a flow. Move a flow off an older version first.",
  "vault.bound": "A flow is still using this secret. Remove its binding before deleting it.",
  "vault.gone": "This secret version can no longer be opened with this Atom's key. Write a new version to replace it.",
  "vault.too_many": "Too many secret reveals just now. Wait a moment, then try again.",
  "update.homebrew": "This avioos was installed with Homebrew. Run brew upgrade avioos to update it.",
  "update.managed": "This avioos is updated by the container or service that runs it.",
  "update.remote": "Updates from the browser are only for an avioos reached on this machine. Run avioos update on the server.",
  "password.invalid": "That password cannot be used: choose a longer one.",
  "setup.refused": "That setup code does not set Atom up.",
  "request.forged": "That did not come from this Atom's own page. Reload it and try again.",
  "request.forwarded": "That came the wrong way to this Atom.",
  "network.failed": "Atom can’t be reached. Check your connection, then try again.",
  "server.failed": "Something went wrong in Atom. Try again; if it goes on, look at Atom's log.",
};

/** SC2: what Atoms says where a link led to an atom that is not there, or that one may not see: the same words for both. */
export const LINK_GONE = "That link doesn’t open anything Atom can show you here. It may have been removed, or you may not have access to it.";

/** LV7: what a view says when what a person was viewing is removed or becomes unreadable: the same words for both (W3, SC2). */
export const VIEW_GONE = "What you were viewing is no longer available.";

/** LV7: what the shell says when an open app (or consent sheet app) is revoked or no longer opens its atom (SH16). */
export const appGone = (name: string): string => `“${name}” is no longer available.`;

/** LV8: what the shell says when a visible tab has been disconnected past 30 seconds or stopped permanently. */
export const LIVE_PAUSED = "Live updates paused — Atom can’t be reached.";

/** AS14: calm info notice when an open ask disappears live or returns 404/409 on submit (W3, LV7). */
export const ASK_GONE_OPEN = "This is no longer waiting. Someone else may have answered it, or it may have expired.";

/** AS14: calm info notice when a deep link `/waiting/<id>` returns 404 (SC2). */
export const ASK_LINK_GONE = "That link doesn’t open anything waiting for you. It may have been answered, expired, or it may not be for you.";

/** AS13: polite announcement when an answer is accepted (202). */
export const ASK_ANSWER_SENT = "Answer sent.";

/** What the shell says of a failure: its sentence, or a sentence that something went wrong. */
export function said(name: string | undefined): string {
  return (name !== undefined && Object.hasOwn(SAID, name) && SAID[name]) || "Something went wrong. Try again.";
}
