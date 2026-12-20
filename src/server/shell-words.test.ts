// OW14, OW15: every seed permission has plain-English words in `src/shell/words.ts`,
// and every door sentence stays in plain person's English without internal terms or failure codes.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { snapshotOf } from "../../contract/snapshot";
import { AGENT_WORDS, changeVerb, describeHolds, heldOutcomeLabel } from "../shell/agent-words";
import { heldCallSentence, heldCallSubline } from "../shell/held-copy";
import { heldCallPrimaryLabel, WAITING_WORDS } from "../shell/waiting-words";
import { DOOR_WORDS, PERMISSION_WORDS, terminalName, whereAvioosRuns } from "../shell/words";

const ROOT = join(import.meta.dir, "..", "..");

function contractFailureCodes(): string[] {
  const model = readFileSync(join(ROOT, "contract", "model.ts"), "utf8");
  const block = model.slice(model.indexOf("export type ErrorCode ="), model.indexOf("export class AtomError"));
  return [...block.matchAll(/"([a-z_]+\.[a-z_]+)"/g)].map(m => m[1]!);
}

function collectDoorSentences(): Array<{ key: string; text: string; nonMac?: boolean }> {
  const out: Array<{ key: string; text: string; nonMac?: boolean }> = [];
  for (const [k, v] of Object.entries(DOOR_WORDS)) {
    if (typeof v === "string") {
      out.push({ key: k, text: v });
    } else if (typeof v === "function") {
      // Sample both Mac and non-Mac phrasing where functions accept platform/where/terminal.
      const fn = v as (...args: string[]) => string;
      const samples: Array<{ args: string[]; nonMac?: boolean }> = [
        { args: ["this Mac", "Terminal", "today at 21:20"], nonMac: false },
        { args: ["this computer", "a terminal", "today at 21:20"], nonMac: true },
        { args: ["ada", "this computer", "on Friday at 23:20"], nonMac: true },
      ];
      for (const s of samples) {
        out.push({ key: `${k}(${s.nonMac ? "non-mac" : "mac"})`, text: fn(...s.args), nonMac: s.nonMac });
      }
    }
  }
  for (const [perm, text] of Object.entries(PERMISSION_WORDS)) {
    out.push({ key: `permission:${perm}`, text });
  }
  for (const [k, v] of Object.entries(WAITING_WORDS)) {
    if (typeof v === "string") {
      out.push({ key: `waiting:${k}`, text: v });
    } else if (typeof v === "function") {
      const fn = v as (...args: unknown[]) => string;
      const sample = k === "requestRefusedAll" || k === "waitingCount" || k === "andMore" ? [4] : ["Code Agent"];
      out.push({ key: `waiting:${k}`, text: fn(...sample) });
    }
  }
  const sampleHeld = [
    { kind: "held_call" as const, id: "hc0", action: "delete" as const, agent: { id: "a1", name: "Code Agent" }, held_at: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z", needs_proof: true, touch: { atom: { id: "x", name: "Note", type: "atom" }, descendants: 0 } },
    { kind: "held_call" as const, id: "hc1", action: "delete" as const, agent: { id: "a1", name: "Code Agent" }, held_at: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z", needs_proof: true, touch: { atom: { id: "x", name: "Invoices", type: "atom.folder" }, descendants: 3 } },
    { kind: "held_call" as const, id: "hc2", action: "move" as const, agent: { id: "a1", name: "Code Agent" }, held_at: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z", needs_proof: false, touch: { atom: { id: "x", name: "Draft", type: "atom" }, to: { id: "y", name: "Team", type: "atom.folder" } } },
    { kind: "held_call" as const, id: "hc3", action: "create" as const, agent: { id: "a1", name: "Code Agent" }, held_at: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z", needs_proof: false, touch: { name: "Notes", parent: { id: "y", name: "Team", type: "atom.folder" } } },
    { kind: "held_call" as const, id: "hc4", action: "update" as const, agent: { id: "a1", name: "Code Agent" }, held_at: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z", needs_proof: false, touch: { atom: { id: "x", name: "Notes", type: "atom" }, fields: [{ key: "body", changed: "changed" as const, before: "a", after: "b" }] } },
    { kind: "held_call" as const, id: "hc5", action: "run" as const, agent: { id: "a1", name: "Code Agent" }, held_at: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z", needs_proof: false, touch: { flow: "Deploy", version: "1.0.0" } },
    { kind: "held_call" as const, id: "hc6", action: "message" as const, agent: { id: "a1", name: "Code Agent" }, held_at: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z", needs_proof: false, touch: { flow: "Deploy", name: "go" } },
  ];
  for (const hc of sampleHeld) {
    out.push({ key: `held:sentence:${hc.action}`, text: heldCallSentence(hc) });
    out.push({ key: `held:subline:${hc.action}`, text: heldCallSubline(hc) });
    out.push({ key: `held:primary:${hc.action}`, text: heldCallPrimaryLabel(hc) });
  }
  for (const [k, v] of Object.entries(AGENT_WORDS)) {
    if (typeof v === "string") {
      out.push({ key: `agent:${k}`, text: v });
    } else if (typeof v === "function") {
      const fn = v as (...args: unknown[]) => string;
      const sample =
        k === "stopAllTitle" || k === "stopAllDone" || k === "keyRevealTimer" || k === "aboutReads" || k === "aboutReadsShort"
          ? [3]
          : ["Code Agent"];
      out.push({ key: `agent:${k}`, text: fn(...sample) });
    }
  }
  for (const line of describeHolds([{ action: "delete" }, { action: "move" }, { action: "run" }, { action: "create", outside: true }, { action: "update", outside: true }])) {
    out.push({ key: "agent:describeHolds", text: line });
  }
  for (const [state, outcome] of [
    ["waiting", undefined],
    ["ended", "done"],
    ["ended", "not_allowed"],
    ["ended", "expired"],
    ["ended", "stale"],
    ["ended", "lost"],
    ["ended", "failed"],
  ] as const) {
    out.push({ key: `agent:outcome:${state}:${outcome ?? ""}`, text: heldOutcomeLabel(state, outcome, true) });
    out.push({ key: `agent:outcome-admin:${state}:${outcome ?? ""}`, text: heldOutcomeLabel(state, outcome, false) });
  }
  for (const kind of ["created", "updated", "moved", "removed"] as const) {
    out.push({ key: `agent:verb:${kind}`, text: changeVerb(kind) });
  }
  return out;
}

const FORBIDDEN_RE = /\b(setup code|token|tokens|session|sessions|socket|sockets|administrator|administrators|welcome link|held call|held calls|hold rule|hold rules|allowing)\b|atom\.held_call|atom\.agent/i;
const WAITING_FORBIDDEN_RE = /\b(Touch ID|Face ID)\b/i;
const LONG_PATH_RE = /\/(?:Users|home|var|etc|tmp|opt|Library)\/[^\s]+/;

describe("shell words and permissions (OW14, OW15)", () => {
  test("OW14: every permission in seed/system.yaml has plain-English words in src/shell/words.ts", () => {
    const snap = snapshotOf(readFileSync(join(ROOT, "seed", "system.yaml"), "utf8"), "seed/system.yaml");
    const seedPerms = snap.atoms
      .filter(a => a.doc.type === "atom.permission")
      .map(a => String(a.doc.name))
      .sort();
    expect(seedPerms.length).toBeGreaterThan(0);
    for (const perm of seedPerms) {
      expect(PERMISSION_WORDS[perm]).toBeTruthy();
      expect(PERMISSION_WORDS[perm]).not.toContain(perm);
    }
  });

  test("OW15: door sentences say no failure names, no product 'Atom', no 'Terminal' off Mac, and no forbidden jargon", () => {
    const codes = contractFailureCodes();
    const sentences = collectDoorSentences();
    for (const { key, text, nonMac } of sentences) {
      // Strip inline CLI command examples (exempt per OW15).
      const prose = text.replace(/\bavioos\s+[a-z-]+(?:\s+[a-z-]+)?\b/g, "");
      for (const code of codes) {
        expect([key, prose.includes(code)]).toEqual([key, false]);
      }
      expect([key, FORBIDDEN_RE.test(prose)]).toEqual([key, false]);
      if (key.startsWith("waiting:") || key.startsWith("held:") || key.startsWith("agent:")) {
        expect([key, WAITING_FORBIDDEN_RE.test(prose)]).toEqual([key, false]);
      }
      // Product name is "avioos", never "Atom" (lowercase "atoms" as the noun for items is fine).
      expect([key, /\bAtom\b/.test(prose)]).toEqual([key, false]);
      expect([key, LONG_PATH_RE.test(prose)]).toEqual([key, false]);
      if (nonMac) {
        expect([key, /\bTerminal\b/.test(prose)]).toEqual([key, false]);
      }
    }
    expect(terminalName("darwin")).toBe("Terminal");
    expect(terminalName("linux")).toBe("a terminal");
    expect(whereAvioosRuns("darwin", true)).toBe("this Mac");
    expect(whereAvioosRuns("linux", true)).toBe("this computer");
    expect(whereAvioosRuns("darwin", false)).toBe("the computer avioos runs on");
  });
});
