// OW15: every plain-English sentence said by the CLI's first-minute, recovery, and approval
// commands (`start`, `open`, `setup`, `recover`, `login`, `key create|list|revoke`).
// Kept here so `src/cli/words.test.ts` can verify them directly against OW15.

import { DEFAULT_PROFILE } from "./paths";

/** Plain words for where avioos runs (never "Terminal" outside a Mac, OW8/OW15). */
export function whereOnMachine(platform: NodeJS.Platform, host?: string): string {
  if (host) return host;
  return platform === "darwin" ? "this Mac" : "this computer";
}

/** Quotes a CLI argument when it contains whitespace or shell metacharacters so suggested commands copy-paste cleanly. */
function quoteArg(value: string): string {
  return /[\s"'\\$`|&;<>()!*?[\]{}~#]/.test(value) ? JSON.stringify(value) : value;
}

/** A download's size as a person reads it. */
function megabytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

export const CLI_WORDS = {
  // PT16: plain human fallback line in `avioos status` when full process tracking is unavailable
  processTrackingFallback: "On this computer avioos may miss a program that a flow leaves in the background.",
  // DI5: a service that takes its time to stop
  stopping: (name: string, seconds: number) => `avioos (${name}) is finishing what it is doing. This can take up to ${seconds} seconds.`,
  stillStopping: (name: string) => `avioos (${name}) has not stopped yet. Try again in a moment.`,
  serviceUnknown: (name: string) => `This computer does not say whether avioos (${name}) is running, so nothing was changed. Log in to this computer as yourself and try again.`,
  noSystemd: (name: string) => `avioos start needs systemd, which this computer does not use. Run this instead: avioos serve --profile ${name}`,
  profilesNewerStore: (names: string[]) => `Stopped now, because their data is from the newer version: ${names.join(", ")}. To put back the copy from before it: avioos rollback --store`,
  profilesNoCopy: (names: string[]) => `Stopped now, because their data is from the newer version and there is no copy from before it: ${names.join(", ")}. Update avioos to use them again.`,
  profilesByHand: (names: string[]) => `Started by hand, and still running as the newer version: ${names.join(", ")}. Stop it where you started it, and start it again there.`,
  profilesStopped: (names: string[]) => `Stopped now: ${names.join(", ")}. To start one: avioos start --profile ${names[0]!}`,
  // DI10: `avioos update`, while it works
  updateLooking: "Looking for a newer avioos.",
  updateFound: (version: string, current: string) => `avioos ${version} is out. You have ${current}.`,
  updateDownloading: (bytes: number) => `Downloading ${megabytes(bytes)}.`,
  updateDownloaded: (percent: number, bytes: number) => `Downloading: ${percent}% of ${megabytes(bytes)}`,
  updateChecking: "Checking that it is the real avioos.",
  updatePlacing: "Putting it in place.",
  updateRestarting: (name: string, seconds: number, waits: boolean) =>
    `Restarting avioos (${name}). It finishes what it is doing first, which can take up to ${seconds} seconds${waits ? "." : " and goes on after this command ends."}`,
  updateNotRestarted: (name: string) => `avioos (${name}) was not restarted. Restart it with: avioos start --profile ${name}`,
  updateUnsure: (name: string) =>
    `This computer does not say whether avioos (${name}) is running. If it is, restart it with: avioos start --profile ${name}`,
  // DI10: `avioos rollback`, while it works
  rollbackChecking: "Checking the avioos that was here before.",
  rollbackGoingBack: (version: string, current: string) => `Going back to avioos ${version}. You have ${current}.`,
  rollbackStopping: (name: string, seconds: number) =>
    `Stopping avioos (${name}). It finishes what it is doing first, which can take up to ${seconds} seconds.`,
  rollbackStore: (name: string, copied: Date) =>
    `Putting back the copy of the data of avioos (${name}) from ${copied.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
  rollbackNoStore: "No data is put back. Only avioos itself goes back to the version before.",
  rollbackStoreStays: (name: string) => `  - ${name}: the data stays as it is, because it was not changed to a newer format`,
  rollbackStoreNewer: (name: string) =>
    `  - ${name}: the data is from the newer version and there is no copy from before it, so this avioos stays off until you update again`,
  rollbackStoreBroken: (name: string) => `  - ${name}: the data there cannot be opened by any avioos, and there is no copy of it`,
  rollbackStoreUnread: (name: string) => `  - ${name}: the data could not be read, so it is left as it is`,
  rollbackStoreByHand: (name: string) => `  - ${name}: it was started by hand and is still running, so it is left as it is, with its data`,
  rollbackStoreElsewhere: (name: string) => `  - ${name}: the data is in PostgreSQL and is not changed here`,
  rollbackOver: { newer: "", broken: " (the data there now cannot be opened by any avioos)", gone: " (there is no data now)" },
  rollbackStoreUnsure: (name: string, file: string, why: string) =>
    `The data of avioos (${name}) could not be read, so nothing was changed: ${file} (${why}). Try again in a moment, and check that you may read this file. To go back without touching any data: avioos rollback`,
  rollbackCopyUnusable: (name: string, copy: string) =>
    `The copy of the data of avioos (${name}) cannot be used, so nothing was changed: ${copy}. Move it away and run this again.`,
  rollbackByHand: (name: string) =>
    `avioos (${name}) was started by hand and is still running, so nothing was changed. Stop it where you started it, and run this again.`,
  rollbackFromInside: (name: string, restoreStore: boolean) =>
    `This command was started from inside avioos (${name}), which it would stop, so nothing was changed. Run ${restoreStore ? "avioos rollback --store" : "avioos rollback"} from a shell of your own, outside avioos.`,
  rollbackStoreChanged: (name: string) =>
    `The data of avioos (${name}) has changed since you were asked, so nothing was changed. Run this again: avioos rollback --store`,
  rollbackStarting: (name: string) => `Starting avioos (${name}).`,
  // OW15: `avioos start`
  startFirstMac: "avioos is running. Finish setting it up in your browser.",
  startFirstMacFallback: "If the page didn't open, use this link. It works once, for 10 minutes:",
  startFirstLinux: "avioos is running. To finish setting it up, open this link in your browser. It works once, for 10 minutes:",
  startFirstServer: (host: string) => `avioos is running on ${host}. Set it up here with: avioos setup`,
  startReady: (origin: string, profile?: string) =>
    profile && profile !== DEFAULT_PROFILE ? `avioos (${profile}) is running at ${origin}.` : `avioos is running at ${origin}.`,

  // OW15: `avioos open`
  openWelcomeMac: "Opened avioos in your browser to finish setting it up.",
  openWelcomeLinux: "To finish setting up avioos, open this link in your browser. It works once, for 10 minutes:",
  openServerSetup: "Set up avioos here with: avioos setup",
  openReady: (origin: string) => `Opened ${origin}`,

  // OW7, OW15: `avioos setup`
  setupDone: (name: string, where: string) =>
    `avioos is yours, ${name}. If you ever forget your password, run avioos recover on ${where}.`,
  setupPasskeyHint: (origin: string) =>
    `To sign in with a passkey, open ${origin} and add one in You › Who you are.`,
  setupStartFirst: "avioos isn't running yet. Start it first with: avioos start",
  setupNotNeeded: "avioos is already set up.",
  setupNamePrompt: (suggested: string | null) => (suggested ? `Your name (${suggested}): ` : "Your name: "),
  setupPasswordPrompt: "Password (at least 10 characters): ",
  setupPasswordAgainPrompt: "Confirm password: ",
  setupPasswordsMismatch: "The passwords don't match.",
  setupPasswordTooShort: "Use at least 10 characters.",

  // OW9, OW15: `avioos recover`
  recoverMac: (name: string) => `Opened avioos in your browser. Choose a new way to sign in as ${name}.`,
  recoverLinux: "To get back in, open this link in your browser. It works once, for 10 minutes:",
  recoverTerminalDone: (name: string) => `You can now sign in as ${name} with your new password.`,
  recoverTerminalStays: (name: string, list: string) =>
    `These can still sign in as ${name}: ${list}. Remove passkeys and sign-in providers in You › Who you are, and keys in Settings › Advanced.`,
  recoverWayEnabled: (way: "password" | "passkey") =>
    way === "password"
      ? "Signing in with a password was turned off and is now turned back on."
      : "Signing in with a passkey was turned off and is now turned back on.",
  recoverNewPasswordPrompt: "New password (at least 10 characters): ",

  // OW13, OW15: `avioos login` and `avioos key`
  approvalMac: (code: string) => `Opened avioos in your browser. Type this code there: ${code}`,
  approvalLinux: (code: string) => `Open this link in your browser and type this code there: ${code}`,
  approvalDenied: "The request wasn't allowed.",
  approvalEnded: "This request has expired. Run the command again.",
  loginDoneReadOnly: (name: string) =>
    `The command line is signed in as ${name}. It can see what you can, and change nothing.`,
  loginDoneCustom: (name: string, permissions: readonly string[]) =>
    `The command line is signed in as ${name} (${permissions.join(", ")}).`,
  keyCreated: (name: string) => `Here is the key for "${name}". It's shown only once:`,
  keyListEmpty: "You have no keys.",
  keyListHint: "View and manage your keys in avioos in Settings › Advanced, or run: avioos key list --approve (or --password)",
  keyRevoked: (id: string) => `Removed key ${id}.`,

  // AG6, AG16: `avioos agent create`, `avioos agent connect`, and `avioos mcp --agent`
  agentCreated: (name: string, user: string) => `Created agent "${name}" for ${user} and saved its key.`,
  agentNextConnect: (name: string, profile?: string) =>
    profile && profile !== DEFAULT_PROFILE
      ? `Connect it to a host with: avioos --profile ${quoteArg(profile)} agent connect ${quoteArg(name)}`
      : `Connect it to a host with: avioos agent connect ${quoteArg(name)}`,
  agentConnectIntro: (host: string) => `Paste these settings into ${host}:`,
  agentHostWarning:
    "Warning: A host running under your user account can do anything your account can, and avioos's checks end there. Run the host in a sandbox or under a separate user account.",
  agentNotFound: (name: string) =>
    `No agent named "${name}" is saved for this profile. Create it first with: avioos agent create ${quoteArg(name)}`,
  agentStopped: (name: string) =>
    `Agent "${name}" is stopped. Start it again and make a new key before connecting.`,

  // DI15, OW15: macOS Finder/Spotlight launch dialogs (passed as static AppleScript literals on stdin)
  finderDialogTitle: "avioos",
  finderStoppedBody:
    'avioos isn\'t running.\n\nStart avioos to run it in the background on this Mac and open it in your browser. You can stop it anytime by running "avioos stop" in Terminal.',
  finderButtonCancel: "Not Now",
  finderButtonStart: "Start avioos",
  finderStartFailedBody:
    'avioos couldn\'t start.\n\nOpen Terminal and run "avioos start" to see what went wrong.',
  finderOpenFailedBody:
    'avioos couldn\'t open in your browser.\n\nOpen Terminal and run "avioos open" to see what went wrong.',
} as const;
