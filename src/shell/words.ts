// UX6, OW14, OW15: what the shell says when something fails, plain-English words for every
// seed permission, and every sentence shown by the doors. Shell-wide Home strings live in
// `common-words.ts` and are re-exported here so Home stays within SH4's 150 KiB budget.

export const TOO_MANY_SORT_SENTENCE = "This folder has more than 1,000 items, so it is ordered by name.";
export const APPS_LOOKUP_FAILED = "Couldn’t find the apps that open this.";
export const LEFT_FOCUS = "You left Focus.";
export const FOCUS_GONE = "Focus ended because that folder is no longer available.";
export const movedElsewhere = (name: string): string => `“${name}” is now in another folder.`;

export { SAID, said } from "../shared/words";
export {
  ASK_ANSWER_SENT,
  ASK_GONE_OPEN,
  ASK_LINK_GONE,
  LINK_GONE,
  LIVE_PAUSED,
  VIEW_GONE,
  appGone,
} from "./common-words";

/** OW8: plain words for where avioos runs, based on server platform and whether the browser is on it. */
export function whereAvioosRuns(platform: string | null | undefined, local: boolean): string {
  if (!local) return "the computer avioos runs on";
  return platform === "darwin" ? "this Mac" : "this computer";
}

/** OW9: recovery Banner sentences shown on Home. */
export const recoveredSelf = (where: string, when: string): string => `You got back into avioos from ${where} ${when}.`;
export const recoveredOther = (name: string, where: string, when: string): string => `${name} got back into avioos from ${where} ${when}.`;
export const bannerOk = "OK";
export const bannerNotMe = "This wasn't me";

/** OW14: plain-English words for every permission in the seed (tested by `shell-words.test.ts`). */
export const PERMISSION_WORDS: Record<string, string> = {
  "address.open": "Open private sites",
  "app.grant": "Let apps open your atoms",
  "atom.create": "Create new atoms",
  "atom.delete": "Delete atoms",
  "atom.edit": "Edit atoms",
  "atom.get": "Read your atoms",
  "atom.list": "See what atoms you have",
  "atom.share": "Share atoms with others",
  "changes.read": "See the history of changes",
  "flow.run": "Run flows",
  "system.create": "Create system items",
  "system.delete": "Delete system items",
  "system.edit": "Edit system items",
  "system.get": "See system settings and items",
  "system.list": "List system folders",
  "system.share": "Share system items",
  "vault.read": "See what secrets you keep (never their values)",
  "vault.write": "Add and update your secrets",
};

/** OW14: translates a permission id to plain words (never exposing raw ids when known). */
export function permissionWords(permission: string): string {
  return (Object.hasOwn(PERMISSION_WORDS, permission) && PERMISSION_WORDS[permission]) || "Use an additional capability";
}

/** OW8, OW15: "Terminal" only where avioos runs on a Mac; "a terminal" elsewhere. */
export function terminalName(platform: string | null | undefined): string {
  return platform === "darwin" ? "Terminal" : "a terminal";
}

/** OW8 to OW15: every sentence shown by the doors and recovery banner. */
export const DOOR_WORDS = {
  // Welcome (first run)
  welcomeTitle: "Make avioos yours",
  welcomeLead: (where: string) => `avioos runs on ${where}. Choose your name and how you'll sign in.`,
  yourNameLabel: "Your name",
  yourNameHint: "You'll sign in with it.",
  createPasskey: "Create a passkey",
  passkeyHintMac: "Sign in with Touch ID or your Mac's password. Nothing to remember.",
  passkeyHintOther: "Sign in with your fingerprint, face or screen lock. Nothing to remember.",
  usePasswordInstead: "Use a password instead",
  usePasskeyInstead: "Use a passkey instead",
  useExternalPasskey: "Use a passkey on your phone or a security key",
  passwordLabel: "Password",
  confirmPasswordLabel: "Confirm password",
  passwordTooShort: "Use at least 10 characters.",
  passwordsMismatch: "The passwords don't match.",
  continueLabel: "Continue",
  chooseNameFirst: "Choose a name first.",
  welcomeSetupRefused: "This link can't be used here. Open it on the computer where avioos runs.",
  passkeyNotCreated: "The passkey wasn't created. Try again, or use a password instead.",
  recoverHintPasskey: (where: string, term: string) =>
    `If you ever lose your passkey, you can always get back in from ${where} by running avioos recover in ${term}.`,
  recoverHintPassword: (where: string, term: string) =>
    `If you ever forget your password, you can always get back in from ${where} by running avioos recover in ${term}.`,

  // Recovery
  recoveryTitle: "Get back into avioos",
  recoveryLead: (name: string) => `Choose a new way to sign in as ${name}. You'll be signed out everywhere else.`,
  staysTitle: (name: string) => `These can still sign in as ${name}`,
  staysLead: "Remove anything you don't recognize.",
  addedWhen: (when: string) => `Added ${when}`,
  createdWhen: (when: string) => `Created ${when}`,
  removeLabel: "Remove",
  removeAllKeys: "Remove all keys",
  doneLabel: "Done",
  wayReenabled: "That way of signing in was turned off and is now turned back on.",

  // Recovery Banner (OW9)
  recoveredSelf,
  recoveredOther,
  bannerOk,
  bannerNotMe,

  // Sign-in
  signInTitle: "Sign in to avioos",
  signInPasskey: "Sign in with a passkey",
  signInUsePassword: "Use your password instead",
  signInNoPasskey: "No passkey was used. Try again, or use your password instead.",
  cantSignIn: "Can't sign in?",
  cantSignInText: (where: string, term: string) =>
    `You can always get back in from ${where} by running this in ${term}:`,

  // Link & setup states
  linkExpiredBanner: "This link has expired or was already used.",
  linkExpiredTitle: "This link has expired",
  linkExpiredLead: (where: string, term: string) =>
    `Links to set up avioos work once, for 10 minutes. To get a new one, run this in ${term} on ${where}:`,
  linkExpiredRecoverLead: (where: string, term: string) =>
    `To get a new link to get back in, run this in ${term} on ${where}:`,
  notSetUpTitle: "avioos isn't set up yet",
  notSetUpLead: (where: string, term: string) => `To set it up, run this in ${term} on ${where}:`,
  noOneCanSignInTitle: "No one can sign in to avioos right now",
  noOneCanSignInLead: (where: string, term: string) => `To get back in, run this in ${term} on ${where}:`,

  // Approval door (OW11, OW13, OW14, OW15, AG6, AG16)
  approveLoginTitle: "Allow the command line?",
  approveKeyTitle: (name: string) => `Give "${name}" a key?`,
  approveKeyListTitle: "Let the command line list your keys?",
  approveKeyRevokeTitle: (name: string) => `Remove key "${name}"?`,
  approveAgentTitle: (name: string) => `Create agent "${name}" and give it a key?`,
  approveSourceSocket: (where: string, when: string) => `Asked from the command line on ${where}, ${when}.`,
  approveSourceSameNetwork: (when: string) => `Asked from this browser's network, ${when}.`,
  approveSourceOtherNetwork: (when: string) => `Asked from a different network, ${when}.`,
  approveSourceUnknown: "avioos can't tell where this request came from.",
  approveOffSocketBanner:
    "Only allow a request you started yourself, just now. avioos never asks you to allow one someone sent you.",
  approveCodeLabel: "Code",
  approveCodeHint: (command: string) => `It's in the terminal where you ran ${command}.`,
  approveWrongCode: "That code doesn't match. Check your terminal and try again.",
  approveSectionTitle: "This key can",
  approveAgentSectionTitle: "This agent can",
  approveOnlyIn: (places: string) => `Only in: ${places}`,
  approveSelectedItem: "Selected item",
  approveConfirmYou: "Confirm it's you before continuing.",
  approveNotAnAgent:
    "This is a key for a program, not an agent. Nothing it does asks you first, and its changes are recorded as yours.",
  approveAgentAsksFirst:
    "By default, it asks you first before deleting, moving, running a flow, or changing shared places.",
  approveCantSignIn: "It can't change how anyone signs in or reveal your secrets.",
  approveWorksUntil: (date: string) => `It works until ${date}. You can take it back in Settings › Advanced.`,
  approveAgentWorksUntil: (date: string) => `It works until ${date}. You can stop it anytime in You › Who works for you.`,
  approveAllow: "Allow",
  approveDeny: "Don't Allow",
  approveDone: "Done. You can go back to your terminal.",
  approveDenied: "Nothing was allowed. You can close this page.",
  approveExpired: (command: string) => `This request has expired. Run ${command} again.`,
} as const;
