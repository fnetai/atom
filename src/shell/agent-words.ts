// AG4, AG5, AG11, AG13, AG16, OW15: plain-English vocabulary for You › Agents, Activity › Agents,
// and Stop all agents. Kept lazily out of Home's entry bundle (SH4) and guarded in shell-words.test.ts.

import { plainShown } from "./announce";

export const AGENT_PERMISSION_ORDER = [
  "atom.get",
  "atom.list",
  "atom.create",
  "atom.edit",
  "atom.delete",
  "system.get",
  "system.list",
  "address.open",
] as const;

export type AgentPermission = (typeof AGENT_PERMISSION_ORDER)[number];

export type PermissionPreset = "read" | "change" | "delete" | "custom";

export const PERMISSION_PRESETS: Record<Exclude<PermissionPreset, "custom">, readonly AgentPermission[]> = {
  read: ["atom.get", "atom.list"],
  change: ["atom.get", "atom.list", "atom.create", "atom.edit"],
  delete: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
};

export interface HoldRuleItem {
  action: "create" | "update" | "move" | "delete" | "run";
  under?: string;
  entry?: string;
  outside?: true;
}

export const DEFAULT_HOLD_SWITCHES = {
  delete: true,
  move: true,
  run: true,
  createOutside: true,
  updateOutside: true,
} as const;

export type HoldSwitchState = {
  delete: boolean;
  move: boolean;
  run: boolean;
  createOutside: boolean;
  updateOutside: boolean;
};

export const DURATION_OPTIONS = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "180", label: "180 days" },
  { value: "365", label: "1 year" },
] as const;

export type McpHostKind = "claude-desktop" | "claude-code" | "generic";

export const AGENT_WORDS = {
  sectionTitle: "Agents",
  keysForProgramsTitle: "Keys for programs",
  newAgent: "New agent…",
  noAgents: "No agents yet.",
  noProgramKeys: "No keys for programs.",
  stopAllButton: "Stop all agents…",
  stopAllLabel: "Stop all agents",
  stopAllTitle: (n: number) => (n === 1 ? "Stop this agent?" : `Stop all ${n} agents?`),
  stopAllBody: "Every key of these agents will stop working right away and any waiting requests won’t be allowed. You can start an agent again later with a new key.",
  stopAllConfirm: (n: number) => (n === 1 ? "Stop" : "Stop All"),
  stopAllNone: "No active agents to stop.",
  stopAllDone: (n: number) => (n === 1 ? "Stopped 1 agent." : `Stopped all ${n} agents.`),
  stopOneTitle: (name: string) => `Stop “${name}”?`,
  stopOneBody: "Its keys will stop working right away and any waiting requests won’t be allowed. You can start it again later with a new key.",
  stopOneConfirm: "Stop",
  stopOneDone: (name: string) => `${name} was stopped.`,
  removeTitle: (name: string) => `Remove “${name}”?`,
  removeBody: "Its keys, history, and waiting requests will be removed. This can’t be undone.",
  removeConfirm: "Remove",
  removeDone: (name: string) => `${name} was removed.`,
  removeKeyTitle: (name: string) => `Remove key “${name}”?`,
  removeKeyBody: "Programs using it stop working now.",
  removeKeyConfirm: "Remove",
  startTitle: (name: string) => `Start “${name}” again`,
  startBody: "Starting it again doesn’t bring back old keys. Make a new key after starting it.",
  startConfirm: "Start again",
  startDone: (name: string) => `${name} is working again.`,
  extendTitle: (name: string) => `Extend “${name}”`,
  extendConfirm: "Extend",
  extendDone: (name: string) => `${name} was extended.`,
  statusActive: "Active",
  statusStopped: "Stopped",
  neverUsed: "Never used",
  lastUsed: (when: string) => `Last used ${when}`,
  worksUntil: (date: string) => `Works until ${date}`,
  stopsWorkingSoon: (when: string) => `Stops working ${when}`,
  extendButton: "Extend",
  whatItCanDo: "What it can do",
  asksYouFirst: "Asks you first",
  keysHeading: "Keys",
  newKeyButton: "New key…",
  noKeys: "No active keys.",
  noKeysStopped: "Stopped agents have no active keys.",
  whatItDid: "What it did",
  openInActivity: "Open in Activity",
  whatItDidDetail: "Changes, requests, and reads",
  manageInYou: "Manage in You",
  presetRead: "Read only",
  presetChange: "Read and change",
  presetDelete: "Read, change and delete",
  presetCustom: "Choose…",
  scopeAll: "Everything you can reach",
  scopeMine: "Only My Atoms",
  holdDelete: "Deleting atoms",
  holdMove: "Moving atoms",
  holdRun: "Running flows",
  holdCreateOutside: "Creating outside My Atoms",
  holdUpdateOutside: "Changing outside My Atoms",
  asksNothing: "Doesn’t ask before acting within its permissions.",
  keyRevealTitle: "Save this key now",
  keyRevealLead: "This key is shown once and never stored in plain text. Copy it now before closing.",
  keyRevealTimer: (secs: number) => `Shown once. Clears in ${secs} seconds.`,
  keyCleared: "Key cleared.",
  copyKey: "Copy key",
  copiedKey: "Copied key.",
  copyFallbackHint: "Clipboard access was blocked. Select the key below and copy it manually.",
  copySettingsFor: "Copy settings for…",
  copiedSettings: (host: string) => `Copied settings for ${host}.`,
  settingsNote: "Settings run avioos on your computer and never include the key itself.",
  keyDone: "Done",
  hostClaudeDesktop: "Claude Desktop",
  hostClaudeCode: "Claude Code",
  hostGeneric: "Other MCP host",
  aboutReads: (n: number) => (n === 1 ? "About 1 read in the last 30 days" : `About ${n} reads in the last 30 days`),
  aboutReadsShort: (n: number) => (n === 1 ? "About 1 read" : `About ${n} reads`),
  changesHeading: "Changes",
  requestsHeading: "Requests",
  noChanges: "No changes in the last 30 days.",
  noRequests: "No requests yet.",
  unreadableAtom: "an atom you can’t see",
  allowedByYou: "You allowed this",
  allowedByOwner: "Allowed by owner",
  putBack: "Put back",
  putBackDone: "Put back.",
  putBackChanged: "Changed since the agent wrote it, so it wasn’t put back.",
  notAllowedByYou: "You didn’t allow it",
  notAllowedOther: "Not allowed",
  requestDone: "Done",
  requestWaiting: "Waiting",
  requestExpired: "Timed out",
  requestStale: "Changed before it ran",
  requestFailed: "Didn’t finish",
  requestLost: "Interrupted",
  trailFullBanner: "Your 30-day agent history is full, so agents can’t make more changes until older records clear.",
  agentsUnavailable: "Agents activity is shown once you have an agent.",
  agentGone: "That agent is no longer here.",
  notificationsTitle: "Notifications",
  notifyOnThisMac: "Notify me on this Mac",
  notifyOnThisMacDesc: "Show a notification when a request is waiting for you.",
  notifyDeniedHint: "Notifications are turned off in System Settings.",
  notifyTurnedOn: "Notifications are on for this Mac.",
  notifyTurnedOff: "Notifications are off for this Mac.",
  notifyRequestFailed: "macOS couldn’t turn on notifications for avioos. Try again, check System Settings › Notifications, or reinstall avioos.",
} as const;

export function detectPreset(permissions: readonly string[]): PermissionPreset {
  const sorted = [...new Set(permissions)].sort();
  const same = (target: readonly string[]) => sorted.length === target.length && sorted.every((p, i) => p === [...target].sort()[i]);
  if (same(PERMISSION_PRESETS.read)) return "read";
  if (same(PERMISSION_PRESETS.change)) return "change";
  if (same(PERMISSION_PRESETS.delete)) return "delete";
  return "custom";
}

export function switchesFromHolds(holds: readonly HoldRuleItem[]): HoldSwitchState {
  const has = (fn: (h: HoldRuleItem) => boolean) => holds.some(fn);
  return {
    delete: has(h => h.action === "delete" && h.under === undefined && !h.outside),
    move: has(h => h.action === "move" && h.under === undefined && !h.outside),
    run: has(h => h.action === "run" && h.entry === undefined),
    createOutside: has(h => h.action === "create" && h.outside === true),
    updateOutside: has(h => h.action === "update" && h.outside === true),
  };
}

/** Merges the 5 standard switch states back with any custom `under`/`entry` rules so editing never silently drops them. */
export function holdsFromSwitches(switches: HoldSwitchState, existing: readonly HoldRuleItem[] = []): HoldRuleItem[] {
  const isStandard = (h: HoldRuleItem) =>
    (h.action === "delete" && h.under === undefined && !h.outside) ||
    (h.action === "move" && h.under === undefined && !h.outside) ||
    (h.action === "run" && h.entry === undefined) ||
    (h.action === "create" && h.outside === true) ||
    (h.action === "update" && h.outside === true);
  const custom = existing.filter(h => !isStandard(h));
  const next: HoldRuleItem[] = [];
  if (switches.delete) next.push({ action: "delete" });
  if (switches.move) next.push({ action: "move" });
  if (switches.run) next.push({ action: "run" });
  if (switches.createOutside) next.push({ action: "create", outside: true });
  if (switches.updateOutside) next.push({ action: "update", outside: true });
  return [...next, ...custom];
}

export function describeHolds(holds: readonly HoldRuleItem[]): string[] {
  if (holds.length === 0) return [AGENT_WORDS.asksNothing];
  const out: string[] = [];
  for (const h of holds) {
    if (h.action === "delete" && !h.under) out.push(AGENT_WORDS.holdDelete);
    else if (h.action === "move" && !h.under && !h.outside) out.push(AGENT_WORDS.holdMove);
    else if (h.action === "run" && !h.entry) out.push(AGENT_WORDS.holdRun);
    else if (h.action === "create" && h.outside) out.push(AGENT_WORDS.holdCreateOutside);
    else if (h.action === "update" && h.outside) out.push(AGENT_WORDS.holdUpdateOutside);
    else if (h.action === "run" && h.entry) out.push(`Running ${plainShown(h.entry)}`);
    else if (h.under) out.push(`${h.action === "delete" ? "Deleting" : h.action === "move" ? "Moving" : h.action === "create" ? "Creating" : "Changing"} in a chosen folder`);
    else if (h.outside) out.push(`${h.action === "move" ? "Moving" : h.action === "create" ? "Creating" : "Changing"} outside My Atoms`);
    else out.push(`${h.action === "create" ? "Creating" : h.action === "update" ? "Changing" : "Acting on"} atoms`);
  }
  return [...new Set(out)];
}

/** AG16: builds pasteable MCP host JSON (strictly command + args, NEVER embedding the secret key). */
export function buildMcpHostSnippet(host: McpHostKind, agentName: string): string {
  const args = ["mcp", "--agent", agentName];
  if (host === "claude-code") {
    return JSON.stringify({ mcpServers: { avioos: { type: "stdio", command: "avioos", args } } }, null, 2);
  }
  return JSON.stringify({ mcpServers: { avioos: { command: "avioos", args } } }, null, 2);
}

export function hostLabel(host: McpHostKind): string {
  if (host === "claude-desktop") return AGENT_WORDS.hostClaudeDesktop;
  if (host === "claude-code") return AGENT_WORDS.hostClaudeCode;
  return AGENT_WORDS.hostGeneric;
}

export function heldOutcomeLabel(state: string, outcome: string | undefined, isOwner: boolean): string {
  if (state === "waiting") return AGENT_WORDS.requestWaiting;
  if (outcome === "done" || outcome === "started") return AGENT_WORDS.requestDone;
  if (outcome === "not_allowed") return isOwner ? AGENT_WORDS.notAllowedByYou : AGENT_WORDS.notAllowedOther;
  if (outcome === "expired") return AGENT_WORDS.requestExpired;
  if (outcome === "stale") return AGENT_WORDS.requestStale;
  if (outcome === "lost") return AGENT_WORDS.requestLost;
  if (outcome === "failed") return AGENT_WORDS.requestFailed;
  return AGENT_WORDS.requestDone;
}

export function isExpiringWithinDays(untilIso: string | null | undefined, days = 7, now = Date.now()): boolean {
  if (!untilIso) return false;
  const ms = Date.parse(untilIso);
  if (Number.isNaN(ms)) return false;
  return ms > now && ms - now <= days * 24 * 60 * 60 * 1000;
}

/** Plain-English summary of a 30-day change row in Activity › Agents. */
export function changeVerb(kind: "created" | "updated" | "moved" | "removed"): string {
  if (kind === "created") return "Created";
  if (kind === "updated") return "Changed";
  if (kind === "moved") return "Moved";
  return "Deleted";
}
