// AG14 ("What people see"): plain-English copy for Waiting agent requests, loaded lazily with
// Waiting. Tested by `src/server/shell-words.test.ts` (never says "held call", "hold rule",
// "token", "allowing", "Atom", "Touch ID", "Face ID", or failure codes).

import type { HeldCallItem } from "./held-copy";

/** AG14: primary action button wording naming the act ("Delete 4 Atoms", "Delete", "Move", etc.). */
export function heldCallPrimaryLabel(item: HeldCallItem): string {
  switch (item.action) {
    case "delete": {
      const desc = item.touch.descendants ?? 0;
      if (item.touch.descendants_more) return "Delete Atoms";
      const total = 1 + desc;
      return total === 1 ? "Delete" : `Delete ${total.toLocaleString("en")} Atoms`;
    }
    case "move":
      return "Move";
    case "create":
      return "Create";
    case "update":
      return "Update";
    case "run":
      return "Run";
    case "message":
      return "Send Message";
  }
}

export const WAITING_WORDS = {
  emptyTitle: "Nothing is waiting for you",
  emptySubtitle: "Approvals from flows and requests from agents will appear here.",
  requestAllowed: "Allowed.",
  requestRefused: "You didn’t allow it.",
  requestRefusedAll: (n: number) => (n === 1 ? "You didn’t allow 1 request." : `You didn’t allow ${n} requests.`),
  requestStoppedAgent: (name: string) => `Stopped ${name}.`,
  requestGone: "This request is no longer waiting.",
  deleteConsequence: "Deleted atoms can’t be brought back.",
  dontAllow: "Don’t Allow",
  dontAllowAll: "Don’t Allow All",
  showRequests: "Show requests",
  hideRequests: "Hide requests",
  waitingCount: (n: number) => `${n} waiting`,
  stopAction: (name: string) => `Stop ${name}…`,
  stopTitle: (name: string) => `Stop “${name}”?`,
  stopBody: "Its keys will stop working for good, and its waiting requests won’t be allowed.",
  stopConfirm: "Stop",
  agentSays: (name: string) => `${name} says`,
  unreadableAtom: "An atom you can’t see",
  unreadablePlace: "A place you can’t see",
  andMore: (n: number) => `and ${n.toLocaleString("en")} more`,
  andMoreThanCap: "and more than 10,000 more",
  andMoreFields: "and more fields",
  confirmTitle: "Confirm it’s you",
  confirmPasswordHint: "Enter your password to confirm this delete.",
  confirmPasswordLabel: "Password",
  confirmCodeLabel: "Authenticator code",
  confirmPasskeyFallback: "Couldn’t confirm with your passkey. Use your password instead.",
  confirmCancel: "Cancel",
  confirmSubmit: "Confirm and Delete",
  noConfirmWay: "No way to confirm is set up on this account.",
  fromPlace: "From",
  toPlace: "To",
  placeLabel: "Where",
  typeLabel: "Kind",
  flowLabel: "Flow",
  versionLabel: "Version",
  packageLabel: "Package",
  messageLabel: "Message",
  paramsLabel: "Details",
  changesLabel: "Changes",
  insideLabel: "Inside",
  notifyPrompt: "Get a notification on this Mac when something is waiting for you.",
  notifyTurnOn: "Turn on",
  notifyTryAgain: "Try again",
  notifyNotNow: "Not now",
  notifyOk: "OK",
  notifyManageInSettings: "Manage in Settings",
  notifyOff: "Notifications are off for this Mac. Turn them on in Settings › Notifications.",
  notifyEnabled: "Notifications are on for this Mac.",
  notifyDenied: "Notifications for avioos are turned off in System Settings › Notifications.",
  notifyRequestFailed: "macOS couldn’t turn on notifications for avioos. Check System Settings › Notifications, or reinstall avioos.",
} as const;
