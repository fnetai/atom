// OW15: every plain-English sentence printed by the CLI's first-minute, recovery, and approval
// commands stays free of failure codes, product name "Atom", "Terminal" off Mac, and internal jargon.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_WORDS, whereOnMachine } from "./words";

const ROOT = join(import.meta.dir, "..", "..");

function allFailureCodes(): string[] {
  const model = readFileSync(join(ROOT, "contract", "model.ts"), "utf8");
  const modelBlock = model.slice(model.indexOf("export type ErrorCode ="), model.indexOf("export class AtomError"));
  const cliErrors = readFileSync(join(ROOT, "src", "cli", "errors.ts"), "utf8");
  const cliBlock = cliErrors.slice(cliErrors.indexOf("export type CliFailureCode ="), cliErrors.indexOf("export type CliErrorCode"));
  const codes = new Set<string>();
  for (const m of modelBlock.matchAll(/"([a-z_]+\.[a-z_]+)"/g)) codes.add(m[1]!);
  for (const m of cliBlock.matchAll(/"([a-z_]+\.[a-z_]+)"/g)) codes.add(m[1]!);
  return [...codes];
}

const FORBIDDEN_RE = /\b(setup code|token|tokens|session|sessions|socket|sockets|administrator|administrators|welcome link|held call|held calls|hold rule|hold rules)\b/i;
const LONG_PATH_RE = /\/(?:Users|home|var|etc|tmp|opt|Library)\/[^\s]+/;

describe("CLI words (OW15)", () => {
  test("OW15: CLI sentences contain no failure codes, no 'Atom', no 'Terminal', no long paths, and no forbidden jargon", () => {
    const codes = allFailureCodes();
    const samples: Array<{ key: string; text: string; macOnly?: boolean }> = [
      { key: "startFirstMac", text: CLI_WORDS.startFirstMac },
      { key: "startFirstMacFallback", text: CLI_WORDS.startFirstMacFallback },
      { key: "startFirstLinux", text: CLI_WORDS.startFirstLinux },
      { key: "startFirstServer", text: CLI_WORDS.startFirstServer("box.local") },
      { key: "startReady", text: CLI_WORDS.startReady("http://localhost:4280", "default") },
      { key: "startReady", text: CLI_WORDS.startReady("http://localhost:4281", "work") },
      { key: "openWelcomeMac", text: CLI_WORDS.openWelcomeMac },
      { key: "openWelcomeLinux", text: CLI_WORDS.openWelcomeLinux },
      { key: "openServerSetup", text: CLI_WORDS.openServerSetup },
      { key: "openReady", text: CLI_WORDS.openReady("http://localhost:4280") },
      { key: "setupDone", text: CLI_WORDS.setupDone("Ada", whereOnMachine("linux")) },
      { key: "setupPasskeyHint", text: CLI_WORDS.setupPasskeyHint("https://avioos.example") },
      { key: "setupStartFirst", text: CLI_WORDS.setupStartFirst },
      { key: "setupNotNeeded", text: CLI_WORDS.setupNotNeeded },
      { key: "setupNamePrompt", text: CLI_WORDS.setupNamePrompt("Ada") },
      { key: "setupPasswordPrompt", text: CLI_WORDS.setupPasswordPrompt },
      { key: "setupPasswordAgainPrompt", text: CLI_WORDS.setupPasswordAgainPrompt },
      { key: "setupPasswordsMismatch", text: CLI_WORDS.setupPasswordsMismatch },
      { key: "setupPasswordTooShort", text: CLI_WORDS.setupPasswordTooShort },
      { key: "recoverMac", text: CLI_WORDS.recoverMac("Ada") },
      { key: "recoverLinux", text: CLI_WORDS.recoverLinux },
      { key: "recoverTerminalDone", text: CLI_WORDS.recoverTerminalDone("Ada") },
      { key: "recoverTerminalStays", text: CLI_WORDS.recoverTerminalStays("Ada", "a passkey") },
      { key: "recoverWayEnabled", text: CLI_WORDS.recoverWayEnabled("password") },
      { key: "recoverWayEnabled", text: CLI_WORDS.recoverWayEnabled("passkey") },
      { key: "recoverNewPasswordPrompt", text: CLI_WORDS.recoverNewPasswordPrompt },
      { key: "approvalMac", text: CLI_WORDS.approvalMac("ABCD-2345") },
      { key: "approvalLinux", text: CLI_WORDS.approvalLinux("ABCD-2345") },
      { key: "approvalDenied", text: CLI_WORDS.approvalDenied },
      { key: "approvalEnded", text: CLI_WORDS.approvalEnded },
      { key: "loginDoneReadOnly", text: CLI_WORDS.loginDoneReadOnly("Ada") },
      { key: "loginDoneCustom", text: CLI_WORDS.loginDoneCustom("Ada", ["atom.get", "atom.edit"]) },
      { key: "keyCreated", text: CLI_WORDS.keyCreated("agent") },
      { key: "keyListEmpty", text: CLI_WORDS.keyListEmpty },
      { key: "keyListHint", text: CLI_WORDS.keyListHint },
      { key: "keyRevoked", text: CLI_WORDS.keyRevoked("abc123") },
      { key: "agentCreated", text: CLI_WORDS.agentCreated("Code Agent", "Ada") },
      { key: "agentNextConnect", text: CLI_WORDS.agentNextConnect("Code Agent", "default") },
      { key: "agentNextConnect", text: CLI_WORDS.agentNextConnect("Code Agent", "work") },
      { key: "agentConnectIntro", text: CLI_WORDS.agentConnectIntro("your MCP host") },
      { key: "agentHostWarning", text: CLI_WORDS.agentHostWarning },
      { key: "agentNotFound", text: CLI_WORDS.agentNotFound("Code Agent") },
      { key: "updateLooking", text: CLI_WORDS.updateLooking },
      { key: "updateFound", text: CLI_WORDS.updateFound("2.0.0", "1.0.0") },
      { key: "updateDownloading", text: CLI_WORDS.updateDownloading(73_969_073) },
      { key: "updateDownloaded", text: CLI_WORDS.updateDownloaded(35, 73_969_073) },
      { key: "updateChecking", text: CLI_WORDS.updateChecking },
      { key: "updatePlacing", text: CLI_WORDS.updatePlacing },
      { key: "updateRestarting", text: CLI_WORDS.updateRestarting("default", 56, true) },
      { key: "updateRestarting", text: CLI_WORDS.updateRestarting("default", 90, false) },
      { key: "updateUnsure", text: CLI_WORDS.updateUnsure("default") },
      { key: "updateNotRestarted", text: CLI_WORDS.updateNotRestarted("default") },
      { key: "rollbackGoingBack", text: CLI_WORDS.rollbackGoingBack("1.0.0", "2.0.0") },
      { key: "rollbackStopping", text: CLI_WORDS.rollbackStopping("default", 56) },
      { key: "rollbackStore", text: CLI_WORDS.rollbackStore("default", new Date(0)) },
      { key: "rollbackChecking", text: CLI_WORDS.rollbackChecking },
      { key: "rollbackNoStore", text: CLI_WORDS.rollbackNoStore },
      { key: "rollbackStoreNewer", text: CLI_WORDS.rollbackStoreNewer("default") },
      { key: "rollbackStoreByHand", text: CLI_WORDS.rollbackStoreByHand("default") },
      { key: "rollbackStoreElsewhere", text: CLI_WORDS.rollbackStoreElsewhere("default") },
      { key: "rollbackStoreStays", text: CLI_WORDS.rollbackStoreStays("default") },
      { key: "rollbackStoreBroken", text: CLI_WORDS.rollbackStoreBroken("default") },
      { key: "rollbackStoreUnread", text: CLI_WORDS.rollbackStoreUnread("default") },
      { key: "rollbackOver", text: Object.values(CLI_WORDS.rollbackOver).join("") },
      { key: "rollbackCopyUnusable", text: CLI_WORDS.rollbackCopyUnusable("default", "atom.db.format-9.copy") },
      { key: "rollbackByHand", text: CLI_WORDS.rollbackByHand("default") },
      { key: "rollbackFromInside", text: CLI_WORDS.rollbackFromInside("default", true) },
      { key: "rollbackFromInside", text: CLI_WORDS.rollbackFromInside("default", false) },
      { key: "rollbackStoreUnsure", text: CLI_WORDS.rollbackStoreUnsure("default", "atom.db", "in use") },
      { key: "rollbackStoreChanged", text: CLI_WORDS.rollbackStoreChanged("default") },
      { key: "rollbackStarting", text: CLI_WORDS.rollbackStarting("default") },
      { key: "stopping", text: CLI_WORDS.stopping("default", 56) },
      { key: "stillStopping", text: CLI_WORDS.stillStopping("default") },
      { key: "serviceUnknown", text: CLI_WORDS.serviceUnknown("default") },
      { key: "noSystemd", text: CLI_WORDS.noSystemd("default") },
      { key: "profilesNewerStore", text: CLI_WORDS.profilesNewerStore(["default", "work"]) },
      { key: "profilesNoCopy", text: CLI_WORDS.profilesNoCopy(["default"]) },
      { key: "profilesByHand", text: CLI_WORDS.profilesByHand(["default"]) },
      { key: "profilesStopped", text: CLI_WORDS.profilesStopped(["default", "work"]) },
      { key: "agentStopped", text: CLI_WORDS.agentStopped("Code Agent") },
      // DI15 macOS-only Finder/Spotlight dialog copy ("Terminal" is macOS's own app name, OW8/OW15).
      { key: "finderDialogTitle", text: CLI_WORDS.finderDialogTitle, macOnly: true },
      { key: "finderStoppedBody", text: CLI_WORDS.finderStoppedBody, macOnly: true },
      { key: "finderButtonCancel", text: CLI_WORDS.finderButtonCancel, macOnly: true },
      { key: "finderButtonStart", text: CLI_WORDS.finderButtonStart, macOnly: true },
      { key: "finderStartFailedBody", text: CLI_WORDS.finderStartFailedBody, macOnly: true },
      { key: "processTrackingFallback", text: CLI_WORDS.processTrackingFallback },
      { key: "finderOpenFailedBody", text: CLI_WORDS.finderOpenFailedBody, macOnly: true },
    ];

    // Ensure every key exported on CLI_WORDS is exercised above.
    const covered = new Set(samples.map(s => s.key));
    for (const k of Object.keys(CLI_WORDS)) expect(covered.has(k)).toBe(true);

    for (const { key, text, macOnly } of samples) {
      const prose = text.replace(/\bavioos\s+[a-z-]+(?:\s+[a-z-]+)?\b/g, "");
      for (const code of codes) {
        expect([key, prose.includes(code)]).toEqual([key, false]);
      }
      expect([key, FORBIDDEN_RE.test(prose)]).toEqual([key, false]);
      expect([key, /\bAtom\b/.test(prose)]).toEqual([key, false]);
      if (!macOnly) {
        expect([key, /\bTerminal\b/.test(prose)]).toEqual([key, false]);
      }
      expect([key, LONG_PATH_RE.test(prose)]).toEqual([key, false]);
    }
  });
});
