// SC7 (the-shell-screens.md): commands in ⌘K — matching page buttons verbatim, word-prefix matching
// (with target-name gating and punctuation-only rejection), `>` commands-only mode (zero search
// requests), late `/can/` loading guard, careful commands never auto-chosen outside or inside `>`,
// frozen open-time target with fresh re-check (gone, revoked, moved, navigated away), CommandSheet
// cleared on navigation, single icon/line column, focus restoration/transfer, two-user isolation,
// zero browser storage, phone touch Commands button, light/dark/forced colours, Tab audit, contrast.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { installShellGlobals } from "./testing/shell-globals";
import { keepHeldCall } from "./agents/held";
import { AGENT, ownerFolderOf } from "./agents/kept";
import type { Asker } from "./asker";
import type { Log } from "./serve";
import { hashOf, keepPassword } from "./store/passwords";
import { makeSession } from "./store/sessions";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, goOffline, goOnline, openChrome, pressFindKey, requireChromeInCi, resize, shellReady, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";
import { NETWORK_FAILED } from "../shell/common-words";
import { VIEW_GONE } from "../shell/words";

interface CommandShortcut {
  shown: string;
  spoken: string;
}
interface Command {
  id: string;
  title: string;
  commandWords?: string;
  targetName?: string;
  detail?: string;
  icon: string;
  shortcut?: CommandShortcut;
  group: "atom" | "create" | "view" | "avioos";
  careful?: boolean;
  focusMode: "sheet" | "restore" | "own";
  run: (ctx: { opener: unknown }) => void | Promise<void>;
}
interface CommandSnapshot {
  place: string;
  way: unknown[];
  chosenId: string | null;
  chosenAtom: unknown;
  targets: readonly unknown[];
  atomsOpen: boolean;
  bin: boolean;
  seeking: boolean;
  wide: boolean;
  sideBar: boolean;
  rail: boolean;
  inFocus: boolean;
  focusedFolder: unknown;
  showShortcuts: boolean;
  isMac: boolean;
  directory: string | null;
  atomsView: "columns" | "list" | "tiles" | "explorer";
  showSystemAtoms: boolean;
  infoOpen: boolean;
  activeAgentCount: number;
}

installShellGlobals();
const CMD_MOD = "../shell/commands/command";
const AVIOOS_MOD = "../shell/commands/avioos";
const VIEW_MOD = "../shell/commands/view";
const { foldCommand, matchesCommand } = (await import(CMD_MOD)) as {
  foldCommand: (text: string) => string;
  matchesCommand: (cmd: Command, rawQuery: string, commandOnly: boolean) => boolean;
};
const { avioosCommands } = (await import(AVIOOS_MOD)) as { avioosCommands: (s: CommandSnapshot) => Command[] };
const { viewCommands } = (await import(VIEW_MOD)) as { viewCommands: (s: CommandSnapshot) => Command[] };

const chrome = chromeOf();
requireChromeInCi(chrome, "SC7: CI has no Chrome to check commands in Search");
const log: Log = { info: () => {}, error: () => {} };

const BASE_SNAP: CommandSnapshot = {
  place: "atoms",
  way: [],
  chosenId: null,
  chosenAtom: null,
  targets: [],
  atomsOpen: false,
  bin: false,
  seeking: false,
  wide: true,
  sideBar: true,
  rail: false,
  inFocus: false,
  focusedFolder: null,
  showShortcuts: true,
  isMac: true,
  directory: null,
  atomsView: "explorer",
  showSystemAtoms: false,
  infoOpen: false,
  activeAgentCount: 0,
};

const mkCmd = (over: Partial<Command>): Command => ({
  id: "test:cmd",
  title: "Test command",
  icon: "focus",
  group: "atom",
  focusMode: "own",
  run: () => {},
  ...over,
});

describe("SC7 command matching and registry (unit)", () => {
  test("foldCommand folds Turkish i and NFC identically to search", () => {
    expect(foldCommand("Işık")).toBe(foldCommand("işık"));
    expect(foldCommand("İ")).toBe("i");
    expect(foldCommand("cafe\u0301")).toBe(foldCommand("café"));
  });

  test("matchesCommand matches word starts, strips accents when query has none, and gates targetName", () => {
    const focusThoughts = mkCmd({ id: "atom:focus", title: "Focus on “Thoughts”", commandWords: "Focus on", targetName: "Thoughts", group: "atom" });
    const newFolder = mkCmd({ id: "create:folder", title: "New folder", group: "create" });
    const hideSide = mkCmd({ id: "view:sidebar", title: "Hide side bar", group: "view" });
    const cafe = mkCmd({ id: "atom:cafe", title: "Café note", group: "atom" });

    // Prefix match works; substring inside word fails.
    expect(matchesCommand(focusThoughts, "fo", false)).toBe(true);
    expect(matchesCommand(newFolder, "fo", false)).toBe(true);
    expect(matchesCommand(focusThoughts, "ocus", false)).toBe(false);
    expect(matchesCommand(newFolder, "older", false)).toBe(false);

    // Target name alone never matches unless a command word also matched.
    expect(matchesCommand(focusThoughts, "th", false)).toBe(false);
    expect(matchesCommand(focusThoughts, "thoughts", false)).toBe(false);
    expect(matchesCommand(focusThoughts, "fo th", false)).toBe(true);

    // Group label matches in `>` mode only.
    expect(matchesCommand(hideSide, "vi", false)).toBe(false);
    expect(matchesCommand(hideSide, "vi", true)).toBe(true);

    // Accent stripping when query has no accent; accent kept when query has one.
    expect(matchesCommand(cafe, "cafe", false)).toBe(true);
    expect(matchesCommand(cafe, "café", false)).toBe(true);
    expect(matchesCommand(mkCmd({ title: "Cafe note" }), "café", false)).toBe(false);

    // Punctuation-only queries match no command outside or inside `>`.
    for (const q of ["(", "-", "---", "…"]) {
      expect(matchesCommand(newFolder, q, false)).toBe(false);
      expect(matchesCommand(hideSide, q, true)).toBe(false);
    }
  });

  test("avioosCommands marks careful commands, counts active agents, and never lists agent ask decisions", () => {
    const none = avioosCommands({ ...BASE_SNAP, activeAgentCount: 0 });
    expect(none.map(c => c.id)).toEqual(["avioos:connect-agent", "avioos:sign-out"]);
    expect(none.find(c => c.id === "avioos:sign-out")?.careful).toBe(true);
    expect(none.find(c => c.id === "avioos:connect-agent")?.careful).toBeFalsy();

    const two = avioosCommands({ ...BASE_SNAP, activeAgentCount: 2 });
    const stop = two.find(c => c.id === "avioos:stop-all-agents");
    expect(stop?.detail).toBe("2 active agents");
    expect(stop?.careful).toBe(true);
    const one = avioosCommands({ ...BASE_SNAP, activeAgentCount: 1 });
    expect(one.find(c => c.id === "avioos:stop-all-agents")?.detail).toBe("1 active agent");

    for (const c of two) {
      expect(c.title.toLowerCase()).not.toMatch(/\b(allow|approve|refuse|deny)\b/);
    }
  });

  test("viewCommands respects view, sideBar, Focus, phone, and platform shortcuts", () => {
    const wide = viewCommands(BASE_SNAP);
    expect(wide.map(c => c.title)).toEqual([
      "Show as Columns",
      "Show as List",
      "Show as Tiles",
      "Hide side bar",
      "Show system atoms",
      "Info",
    ]);
    expect(wide.find(c => c.id === "view:sidebar")?.shortcut).toEqual({ shown: "⌃⌘S", spoken: "Control Command S" });
    expect(wide.find(c => c.id === "view:system-atoms")?.shortcut).toEqual({ shown: "⌘⇧.", spoken: "Command Shift Period" });
    expect("aria" in (wide.find(c => c.id === "view:sidebar")?.shortcut ?? {})).toBe(false);

    const openInfo = viewCommands({ ...BASE_SNAP, infoOpen: true });
    expect(openInfo.find(c => c.id === "view:info")?.title).toBe("Hide info");

    const multiFocus = viewCommands({ ...BASE_SNAP, inFocus: true, targets: [{}, {}] });
    expect(multiFocus[0]?.title).toBe("Leave Focus");
    expect(multiFocus.some(c => c.id === "view:sidebar")).toBe(false);

    const win = viewCommands({ ...BASE_SNAP, isMac: false });
    expect(win.find(c => c.id === "view:sidebar")?.shortcut).toBeUndefined();
    expect(win.find(c => c.id === "view:system-atoms")?.shortcut).toBeUndefined();

    const phone = viewCommands({ ...BASE_SNAP, wide: false, sideBar: false, showShortcuts: false });
    expect(phone.map(c => c.title)).toEqual(["Show system atoms"]);

    const focused = viewCommands({ ...BASE_SNAP, inFocus: true });
    expect(focused.some(c => c.id === "view:sidebar")).toBe(false);

    const home = viewCommands({ ...BASE_SNAP, place: "home" });
    expect(home.map(c => c.title)).toEqual(["Hide side bar"]);

    const bin = viewCommands({ ...BASE_SNAP, bin: true });
    expect(bin.map(c => c.title)).toEqual(["Hide side bar"]);
  });
});

const ADA_PASSWORD = "ada-commands-pass-12345";
let atom: Started;
let origin: string;
let adaToken: string;
let bobToken: string;
const ids: Record<string, Id> = {};

const signInAs = async (p: Page, token: string) => {
  await p.send("Network.enable");
  await p.send("Network.setCookie", {
    name: `avioos-session-${atom.port}`,
    value: token,
    url: origin,
    httpOnly: true,
    sameSite: "Lax",
  });
};

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  origin = `http://localhost:${atom.port}`;
  const k = atom.kernel;
  const users = (await k.byUrn("users"))!;
  const userdirs = (await k.byUrn("userdirs"))!;
  const rootId = (await k.byUrn("user/root"))!.id;
  ids.ada = rootId;
  ids.adaDir = (await k.child(userdirs.id, rootId))!.id;

  await k.transaction(async tx => {
    ids.bob = (await tx.create({ parent_id: users.id, doc: { name: "bob@atom.test", type: "atom.user" } })).id;
    ids.bobDir = (await tx.create({ parent_id: userdirs.id, doc: { name: ids.bob, type: "atom.user.directory" } })).id;
    ids.thoughts = (await tx.create({ parent_id: ids.adaDir!, doc: { name: "Thoughts", type: "atom.folder" } })).id;
    ids.note1 = (await tx.create({ parent_id: ids.thoughts, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "Alpha" } })).id;
    ids.note2 = (await tx.create({ parent_id: ids.thoughts, doc: { name: "Beta.md", type: "atom.file.markdown", text: "Beta" } })).id;
    ids.note3 = (await tx.create({ parent_id: ids.thoughts, doc: { name: "Gamma.md", type: "atom.file.markdown", text: "Gamma" } })).id;
    ids.bobNote = (await tx.create({ parent_id: ids.bobDir, doc: { name: "BobPrivate.md", type: "atom.file.markdown", text: "Bob" } })).id;

    // Separate shared folder with explicit owner (Ada) and reader (Bob) RBAC grants.
    const rbacRoot = (await tx.byUrn("rbac"))!;
    const rolesRoot = (await tx.byUrn("roles"))!;
    const permsRoot = (await tx.byUrn("permissions"))!;
    const getPerm = (await tx.child(permsRoot.id, "atom.get"))!;
    const listPerm = (await tx.child(permsRoot.id, "atom.list"))!;
    const ownerRole = (await tx.byUrn("role/owner"))!;
    const readerRole = await tx.create({ parent_id: rolesRoot.id, doc: { name: "cmd-reader", type: "atom.role" } });
    await tx.create({ parent_id: readerRole.id, doc: { name: getPerm.id, type: "atom.role.permission" } });
    await tx.create({ parent_id: readerRole.id, doc: { name: listPerm.id, type: "atom.role.permission" } });
    ids.shared = (await tx.create({ parent_id: null, doc: { name: "Shared folder", type: "atom.folder" } })).id;
    const sharedRbac = await tx.create({ parent_id: rbacRoot.id, doc: { name: ids.shared, type: "atom.rbac" } });
    await tx.create({ parent_id: sharedRbac.id, doc: { name: rootId, type: "atom.rbac.user", role_id: ownerRole.id } });
    await tx.create({ parent_id: sharedRbac.id, doc: { name: ids.bob, type: "atom.rbac.user", role_id: readerRole.id } });

    // One active agent with a pending approval request so Stop all agents and Waiting are exercised.
    const folder = await ownerFolderOf(tx, rootId, true);
    const createdAgent = await tx.create({
      parent_id: folder.id,
      doc: {
        name: "pending",
        type: AGENT,
        label: "Desk Helper",
        permissions: ["atom.get", "atom.delete"],
        holds: [{ action: "delete" }],
        made: new Date().toISOString(),
        until: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      },
    });
    const agent = await tx.update(createdAgent.id, { doc: { ...createdAgent.doc, name: createdAgent.id } });
    ids.agent = agent.id;
    const agentAsker: Asker = {
      user: rootId,
      how: "token",
      agent: { id: agent.id, owner: rootId },
      scope: { token: "tok", permissions: ["atom.get", "atom.delete"], atoms: null },
    };
    await keepHeldCall(
      tx,
      agentAsker,
      {
        door: "api",
        action: "delete",
        args: { id: ids.note1 },
        snapshot: { target: { id: ids.note1, name: "Alpha.md", type: "atom.file.markdown" } },
        meta: { reason: "Tidy up old draft", untilMs: Date.now() + 86_400_000 },
      },
      Date.now(),
    );
  }, rootId);
  await keepPassword(k, ids.ada, await hashOf(atom.key, ADA_PASSWORD));
  adaToken = (await makeSession(k, ids.ada, "password")).token;
  bobToken = (await makeSession(k, ids.bob!, "password")).token;
});

const setFormInput = (p: Page, selector: string, value: string) =>
  p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("no " + ${JSON.stringify(selector)});
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);

// Wait for the place's own view and focus to settle before moving focus to Info, so the initial
// loading bar's Info button is never unmounted out from under focus by the real view.
const focusInfo = async (p: Page): Promise<void> => {
  await expectFocus(
    p,
    `document.querySelector('.atoms-bar-actions button[aria-label="Info"]') !== null && ((document.querySelector(".tree-row.selected, .atoms-list-row, .atoms-tiles-grid, .atoms-columns-strip") !== null && document.activeElement !== null && document.activeElement !== document.body && document.activeElement !== document.documentElement) || document.querySelector("iframe.app-frame") !== null)`,
  );
  await p.evaluate(`document.querySelector('.atoms-bar-actions button[aria-label="Info"]').focus()`);
  await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info"`);
};

afterAll(async () => {
  await atom?.stop();
});

const typeInFind = (p: Page, text: string) =>
  p.evaluate(`(() => {
    const input = document.querySelector(".find-input");
    if (!input) throw new Error("no .find-input");
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);

const pressKey = (p: Page, k: string, opts: { shiftKey?: boolean } = {}) =>
  p.evaluate(`(document.activeElement || window).dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, shiftKey: ${Boolean(opts.shiftKey)}, bubbles: true, cancelable: true }))`);

const optionTitles = (p: Page) =>
  p.evaluate<string[]>(`[...document.querySelectorAll('#find-listbox [role="option"] .row-title')].map(e => e.textContent.trim())`);

const groupIds = (p: Page) =>
  p.evaluate<string[]>(`[...document.querySelectorAll('#find-listbox [role="group"] > .section-heading')].map(e => e.id)`);

const openFindBox = async (p: Page) => {
  await pressFindKey(p);
  expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
};

describe.skipIf(chrome === null)("SC7 commands in Search in Chrome", () => {
  test("SC7: commands match page buttons verbatim, `>` sends zero search requests, groups and filters cleanly, and covers Home/Atoms/Waiting/Multi-select/Focus/Bin", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await resize(p, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await signInAs(p, adaToken);
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.__searchHits = 0; const origF = window.fetch.bind(window); window.fetch = (u, o) => { if (String(u).includes("/api/v1/search")) window.__searchHits++; return origF(u, o); };`,
      });
      await p.go(`${origin}/`);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);

      // Compare Home's New note button directly with `>` commands, then Stop all agents on You › Agents.
      expect(await p.until(`[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "New note")`)).toBe(true);
      const homeNewBtn = await p.evaluate<string>(`[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "New note")?.textContent?.trim() ?? ""`);
      expect(homeNewBtn).toBe("New note");
      await openFindBox(p);
      expect(await p.evaluate<string>(`document.querySelector(".find-hint")?.textContent?.trim() ?? ""`)).toBe("Type > for commands, # for tags");
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-group-cmd-create") !== null && document.getElementById("find-opt-cmd:avioos:stop-all-agents") !== null`)).toBe(true);
      const homeCmdTitles = await optionTitles(p);
      expect(homeCmdTitles).toContain(homeNewBtn);
      expect(homeCmdTitles).toContain("Stop all agents");
      expect(homeCmdTitles).not.toContain("Show as Columns");
      expect(await p.evaluate<string[]>(`Object.values(document.querySelectorAll('.find-results [role="group"] > .section-heading')).map(e => e.textContent.trim())`)).toEqual(["Create", "View", "avioos"]);

      // `>` sends zero search requests even past the 120 ms debounce window.
      // timer-wait: past the 120 ms guard confirm `>` does not fire POST /api/v1/search
      await Bun.sleep(220);
      expect(await p.evaluate<number>(`window.__searchHits`)).toBe(0);

      // Backspace over `>` restores normal search groups.
      await typeInFind(p, "");
      expect(await p.until(`document.getElementById("find-group-places") !== null`)).toBe(true);
      await pressKey(p, "Escape");
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);

      // Compare You › Agents live Stop all agents button label with `>` commands.
      await p.go(`${origin}/you/agents`);
      expect(await p.until(`[...document.querySelectorAll('button')].some(b => b.textContent?.trim().startsWith("Stop all agents"))`)).toBe(true);
      const stopBtn = await p.evaluate<string>(`[...document.querySelectorAll('[data-ld-detail="agents"] button')].find(b => b.textContent?.trim().startsWith("Stop all agents"))?.textContent?.trim() ?? ""`);
      await openFindBox(p);
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-opt-cmd:avioos:stop-all-agents") !== null`)).toBe(true);
      const agentsCmdTitles = await optionTitles(p);
      expect(agentsCmdTitles).toContain("Connect an agent");
      expect(agentsCmdTitles).toContain(stopBtn.replace(/…$/, ""));
      await pressKey(p, "Escape");
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);

      // Atoms folder "Thoughts": read labels from live Focus, view switcher, + New menu, and More menu.
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions .segmented-btn") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Thoughts") === true`)).toBe(true);
      const focusBtnLabel = await p.evaluate<string>(`[...document.querySelectorAll(".atoms-bar-actions button")].find(b => b.textContent?.trim() === "Focus")?.textContent?.trim() ?? ""`);
      expect(focusBtnLabel).toBe("Focus");
      const barLabels = await p.evaluate<string[]>(`[...document.querySelectorAll(".atoms-bar-actions .segmented-btn")].map(b => b.textContent.trim())`);

      // Read + New menu labels from the live menu and close it.
      const newMenuOpened = await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions button")].find(b => b.textContent?.trim() === "New")`);
      expect(newMenuOpened).toBe(true);
      expect(await p.until(`document.querySelectorAll('[role="menuitem"]').length >= 2`)).toBe(true);
      const newMenuLabels = await p.evaluate<string[]>(`[...document.querySelectorAll('[role="menuitem"]')].map(e => e.textContent.trim())`);
      await pressKey(p, "Escape");
      expect(await p.until(`document.querySelectorAll('[role="menuitem"]').length === 0`)).toBe(true);

      // Read More menu labels from the live menu and close it.
      const moreOpened = await clickWhen(p, `document.querySelector('.atoms-bar-actions button[aria-label="More"]')`);
      expect(moreOpened).toBe(true);
      expect(await p.until(`document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]').length >= 1`)).toBe(true);
      const moreMenuLabels = await p.evaluate<string[]>(`[...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')].map(e => (e.querySelector('.menu-label, .action-menu-label')?.textContent ?? e.childNodes[0]?.textContent ?? e.textContent).trim()).filter(Boolean)`);
      await pressKey(p, "Escape");
      expect(await p.until(`document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]').length === 0`)).toBe(true);

      await openFindBox(p);
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-group-cmd-atom") !== null && document.getElementById("find-group-cmd-create") !== null && document.getElementById("find-opt-cmd:avioos:stop-all-agents") !== null`)).toBe(true);
      const atomGroups = await groupIds(p);
      expect(atomGroups).toEqual(["find-group-cmd-atom", "find-group-cmd-create", "find-group-cmd-view", "find-group-cmd-avioos"]);
      const atomCmds = await optionTitles(p);
      expect(atomCmds[0]).toBe(`${focusBtnLabel} on “Thoughts”`);
      for (const lbl of newMenuLabels) expect(atomCmds).toContain(lbl);
      for (const lbl of moreMenuLabels) {
        if (lbl === "Focus") expect(atomCmds[0]).toBe(`Focus on “Thoughts”`);
        else if (lbl === "Show system atoms" || lbl === "Hide system atoms") expect(atomCmds).toContain(lbl);
        else expect(atomCmds).toContain(lbl);
      }
      for (const lbl of barLabels) {
        if (lbl !== "Explorer") expect(atomCmds).toContain(`Show as ${lbl}`);
        else expect(atomCmds).not.toContain(`Show as ${lbl}`);
      }
      expect(await p.evaluate<string>(`document.getElementById("find-group-cmd-atom").textContent.trim()`)).toBe("“Thoughts”");
      expect(await p.evaluate<boolean>(`document.querySelector('#find-group-cmd-atom bdi[dir="auto"]')?.textContent === "Thoughts"`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector('#find-listbox [aria-labelledby="find-group-cmd-atom"] .row-title bdi[dir="auto"]')?.textContent === "Thoughts"`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector('#find-listbox [aria-labelledby="find-group-cmd-create"] .row-detail bdi[dir="auto"]')?.textContent === "Thoughts"`)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('#find-listbox [aria-labelledby="find-group-cmd-create"] .row-detail')?.textContent?.trim() ?? ""`)).toBe("in Thoughts");
      expect(await p.evaluate<string>(`document.getElementById("find-opt-cmd:avioos:stop-all-agents")?.querySelector(".row-detail")?.textContent?.trim() ?? ""`)).toBe("1 active agent");
      const atomGroupTitles = await p.evaluate<string[]>(`[...document.querySelectorAll('#find-listbox [aria-labelledby="find-group-cmd-atom"] .row-title')].map(e => e.textContent.trim())`);
      expect(atomGroupTitles.at(-1)).toBe("Move to Bin");

      // `>vi` filters to View commands only; still zero search requests.
      await typeInFind(p, ">vi");
      expect(await p.until(`document.getElementById("find-group-cmd-atom") === null && document.getElementById("find-group-cmd-view") !== null`)).toBe(true);
      expect(await groupIds(p)).toEqual(["find-group-cmd-view"]);

      // Word-start order for "fo": Places, Commands, Apps, Atoms; "ocus" matches no command.
      await typeInFind(p, "fo");
      expect(await p.until(`document.getElementById("find-group-commands") !== null`)).toBe(true);
      const foCmds = await p.evaluate<string[]>(`[...document.querySelectorAll('[aria-labelledby="find-group-commands"] .row-title')].map(e => e.textContent.trim())`);
      expect(foCmds).toEqual(["Focus on “Thoughts”", "New folder"]);
      await typeInFind(p, "re");
      expect(await p.until(`[...document.querySelectorAll('[aria-labelledby="find-group-commands"] .row-title')].some(e => e.textContent.trim() === "Rename")`)).toBe(true);
      expect(await p.evaluate<string>(`[...document.querySelectorAll('[aria-labelledby="find-group-commands"] .row')].find(r => r.querySelector(".row-title")?.textContent?.trim() === "Rename")?.querySelector(".row-detail")?.textContent?.trim() ?? ""`)).toBe("Thoughts");
      await typeInFind(p, "ocus");
      // timer-wait: confirm "ocus" does not match any command after input settles
      await Bun.sleep(60);
      expect(await p.evaluate<boolean>(`document.getElementById("find-group-commands") === null`)).toBe(true);
      await pressKey(p, "Escape");
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);

      // Waiting with a pending agent ask: `>` never includes allow/approve/refuse/deny commands.
      await p.go(`${origin}/waiting`);
      expect(await p.until(`document.body.innerText.includes("Desk Helper") || document.body.innerText.includes("Waiting")`)).toBe(true);
      await openFindBox(p);
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-group-cmd-avioos") !== null`)).toBe(true);
      const waitingTitles = await optionTitles(p);
      for (const title of waitingTitles) {
        expect(title.toLowerCase()).not.toMatch(/\b(allow|approve|refuse|deny)\b/);
      }
      await pressKey(p, "Escape");
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);

      // Focus on “Thoughts” -> focus lands in Focus desk; inside Focus `>` offers Leave Focus and hides Hide side bar.
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions .segmented-btn") !== null`)).toBe(true);
      await openFindBox(p);
      await typeInFind(p, ">focus");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.includes("Focus on"))`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
      await expectFocus(p, `document.querySelector(".focus-desk")?.contains(document.activeElement) === true || document.activeElement?.closest(".focus-desk") !== null || document.activeElement?.getAttribute("aria-label") === "Leave Focus"`);
      await openFindBox(p);
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-group-cmd-atom") !== null`)).toBe(true);
      expect(await optionTitles(p)).toContain("Leave Focus");
      expect(await optionTitles(p)).not.toContain("Hide side bar");
      await typeInFind(p, ">leave focus");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Leave Focus")`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector(".focus-desk.focus-on") === null`)).toBe(true);
      await expectFocus(p, `document.querySelector(".atoms-bar-actions button[aria-label=\\"Focus\\"]") === document.activeElement || [...document.querySelectorAll(".atoms-bar-actions button")].some(b => b.textContent?.trim() === "Focus" && b === document.activeElement) || document.activeElement?.tagName === "H1"`);

      // Bin hides atom, create, and view-mode commands.
      await p.go(`${origin}/atoms/bin`);
      expect(await p.until(`document.querySelector("h1")?.textContent?.includes("Bin") === true`)).toBe(true);
      await openFindBox(p);
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-group-cmd-avioos") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.getElementById("find-group-cmd-atom") === null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.getElementById("find-group-cmd-create") === null`)).toBe(true);
      await pressKey(p, "Escape");

      // Multi-select of 3 files in List view shows "3 atoms" heading.
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions .segmented-btn")].find(b => b.dataset.view === "list")`)).toBe(true);
      expect(await p.until(`document.querySelectorAll('.atoms-list-row').length >= 3`)).toBe(true);
      await p.evaluate(`(() => {
        const rows = [...document.querySelectorAll('.atoms-list-row')].slice(0, 3);
        rows[0].click();
        rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true, ctrlKey: true }));
        rows[2].dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true, ctrlKey: true }));
      })()`);
      expect(await p.until(`document.body.innerText.includes("3 selected")`)).toBe(true);
      await openFindBox(p);
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-group-cmd-atom")?.textContent?.trim() === "3 atoms"`)).toBe(true);
      await typeInFind(p, "move");
      expect(await p.until(`document.getElementById("find-group-commands") !== null`)).toBe(true);
      expect(await p.evaluate<string>(`[...document.querySelectorAll('#find-listbox [aria-labelledby="find-group-commands"] .row')].find(r => r.querySelector(".row-title")?.textContent?.trim() === "Move to…")?.querySelector(".row-detail")?.textContent?.trim() ?? ""`)).toBe("3 atoms");
      await pressKey(p, "Escape");
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);
      // Restore Explorer so later tests start from the default view.
      expect(await clickWhen(p, `[...document.querySelectorAll(".atoms-bar-actions .segmented-btn")].find(b => b.dataset.view === "explorer")`)).toBe(true);
      expect(await p.until(`document.querySelector('.atoms-bar-actions .segmented-btn[data-view="explorer"]')?.getAttribute("aria-pressed") === "true"`)).toBe(true);
    } finally {
      await p.close();
    }
  }, 90_000);

  test("SC7: careful commands are never auto-chosen outside or inside `>`, Enter does nothing, ArrowDown+Enter runs them safely, and stale/removed targets show calm sentences", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await resize(p, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await signInAs(p, adaToken);
      const tempFolder = await atom.kernel.create({ parent_id: ids.adaDir!, doc: { name: "Ephemeral", type: "atom.folder" } });
      const binFolder = await atom.kernel.create({ parent_id: ids.adaDir!, doc: { name: "Disposable", type: "atom.folder" } });
      try {
        await p.go(`${origin}/atoms/${binFolder.id}`);
        expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Disposable") === true`)).toBe(true);
        await focusInfo(p);

        // Outside `>`: "sign out" matches ONLY careful command -> nothing selected, Enter does nothing.
        await openFindBox(p);
        const searchBeforeSignOut = await p.evaluate<number>(`performance.getEntriesByType("resource").length`);
        await typeInFind(p, "sign out");
        expect(await p.until(`document.getElementById("find-group-commands") !== null`)).toBe(true);
        expect(
          await p.until(
            `performance.getEntriesByType("resource").slice(${searchBeforeSignOut}).some(e => e.name.includes("/api/v1/search") && e.responseEnd > 0) && document.querySelector(".find-box .waiting") === null && document.querySelector('.find-hint[role="status"]')?.textContent?.trim() === "Press ↓ to choose, then Enter."`,
          ),
        ).toBe(true);
        expect(await p.evaluate<string | null>(`document.querySelector(".find-input").getAttribute("aria-activedescendant")`)).toBeNull();
        expect(await p.evaluate<string>(`document.querySelector('.find-hint[role="status"]')?.textContent?.trim() ?? ""`)).toBe("Press ↓ to choose, then Enter.");
        await pressKey(p, "Enter");
        expect(await p.evaluate<boolean>(`document.querySelector(".find-box") !== null`)).toBe(true);

        // Outside `>`: "stop all agents" matches ONLY careful command -> ArrowDown + Enter opens confirm sheet with Cancel focused.
        const searchBeforeStop = await p.evaluate<number>(`performance.getEntriesByType("resource").length`);
        await typeInFind(p, "stop all agents");
        expect(await p.until(`document.getElementById("find-opt-cmd:avioos:stop-all-agents") !== null`)).toBe(true);
        expect(
          await p.until(
            `performance.getEntriesByType("resource").slice(${searchBeforeStop}).some(e => e.name.includes("/api/v1/search") && e.responseEnd > 0) && document.querySelector(".find-box .waiting") === null && document.querySelector('.find-hint[role="status"]')?.textContent?.trim() === "Press ↓ to choose, then Enter."`,
          ),
        ).toBe(true);
        expect(await p.evaluate<string | null>(`document.querySelector(".find-input").getAttribute("aria-activedescendant")`)).toBeNull();
        await pressKey(p, "Enter");
        expect(await p.evaluate<boolean>(`document.querySelector("dialog[open] .sheet-title") === null && document.querySelector(".find-box") !== null`)).toBe(true);
        await pressKey(p, "ArrowDown");
        expect(await p.until(`document.querySelector(".find-input").getAttribute("aria-activedescendant") !== null`)).toBe(true);
        await pressKey(p, "Enter");
        expect(await p.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.includes("Stop") === true`)).toBe(true);
        await expectFocus(p, `document.activeElement?.textContent?.trim() === "Cancel"`);
        expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
        expect(await p.until(`document.querySelector('dialog[open]') === null`)).toBe(true);
        await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info"`);

        // Outside `>`: "move to bin" matches ONLY careful command -> ArrowDown + Enter moves to Bin and shows Undo toast.
        await openFindBox(p);
        const searchBeforeBin = await p.evaluate<number>(`performance.getEntriesByType("resource").length`);
        await typeInFind(p, "move to bin");
        expect(await p.until(`document.getElementById("find-group-commands") !== null`)).toBe(true);
        expect(
          await p.until(
            `performance.getEntriesByType("resource").slice(${searchBeforeBin}).some(e => e.name.includes("/api/v1/search") && e.responseEnd > 0) && document.querySelector(".find-box .waiting") === null && document.querySelector('.find-hint[role="status"]')?.textContent?.trim() === "Press ↓ to choose, then Enter."`,
          ),
        ).toBe(true);
        expect(await p.evaluate<string | null>(`document.querySelector(".find-input").getAttribute("aria-activedescendant")`)).toBeNull();
        await pressKey(p, "ArrowDown");
        await pressKey(p, "Enter");
        expect(await p.until(`document.body.innerText.includes("Undo")`)).toBe(true);

        // Frozen target while open: delete `tempFolder` remotely while `⌘K` is open -> heading stays frozen, Rename says VIEW_GONE, writes nothing, restores focus.
        await p.go(`${origin}/atoms/${tempFolder.id}`);
        expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Ephemeral") === true`)).toBe(true);
        await focusInfo(p);
        await openFindBox(p);
        await typeInFind(p, ">rename");
        expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Rename")`)).toBe(true);
        await atom.kernel.remove(tempFolder.id);
        // timer-wait: confirm open box does not shift the frozen heading
        await Bun.sleep(100);
        expect(await p.evaluate<string>(`document.getElementById("find-group-cmd-atom")?.textContent?.trim() ?? ""`)).toBe("“Ephemeral”");
        await pressKey(p, "Enter");
        expect(await p.until(`document.body.innerText.includes(${JSON.stringify(VIEW_GONE)})`)).toBe(true);
        expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
        // Deleting the open folder steps up to My Atoms via live update, so focus lands on Info or My Atoms's heading.
        await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info" || (document.activeElement?.tagName === "H1" && document.activeElement?.textContent?.includes("My Atoms"))`);

        // Inside `>`: `>sign out` matches only careful command -> nothing selected, Enter keeps box open and user signed in; ArrowDown + Enter signs out.
        const disposable = (await makeSession(atom.kernel, ids.ada!, "password")).token;
        await signInAs(p, disposable);
        await p.go(`${origin}/atoms/${ids.thoughts}`);
        expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null`)).toBe(true);
        await openFindBox(p);
        await typeInFind(p, ">sign out");
        expect(await p.until(`document.getElementById("find-opt-cmd:avioos:sign-out") !== null`)).toBe(true);
        expect(await p.evaluate<string | null>(`document.querySelector(".find-input").getAttribute("aria-activedescendant")`)).toBeNull();
        await pressKey(p, "Enter");
        expect(await p.evaluate<boolean>(`document.querySelector(".find-box") !== null`)).toBe(true);
        await pressKey(p, "ArrowDown");
        expect(await p.until(`document.querySelector(".find-input").getAttribute("aria-activedescendant") === "find-opt-cmd:avioos:sign-out"`)).toBe(true);
        await pressKey(p, "Enter");
        expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
        await signInAs(p, adaToken);
      } finally {
        if ((await atom.kernel.get(tempFolder.id)) !== null) await atom.kernel.remove(tempFolder.id);
        if ((await atom.kernel.get(binFolder.id)) !== null) await atom.kernel.remove(binFolder.id);
      }
    } finally {
      await p.close();
    }
  }, 90_000);

  test("SC7: focus returns after sheet & immediate commands, Focus/View put focus properly, announcements fire, permission-scoped users see only allowed commands, and nothing is kept in browser storage", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await resize(p, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await signInAs(p, adaToken);
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions .segmented-btn") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Thoughts") === true`)).toBe(true);
      await focusInfo(p);

      // Immediate command ("Hide side bar") restores focus to Info button.
      await openFindBox(p);
      await typeInFind(p, ">hide side bar");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Hide side bar")`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector(".shell.rail") !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info"`);
      await p.evaluate(`document.querySelector('.side-toggle')?.click()`);
      expect(await p.until(`document.querySelector(".shell.rail") === null`)).toBe(true);

      // Immediate command ("Show system atoms") restores focus and updates view.
      await focusInfo(p);
      await openFindBox(p);
      await typeInFind(p, ">show system atoms");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Show system atoms")`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info"`);

      // Immediate command ("Info") restores focus and opens inspector.
      await openFindBox(p);
      await typeInFind(p, ">info");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Info")`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector(".atoms-bar-actions button[aria-label=\\"Info\\"]")?.getAttribute("aria-pressed") === "true"`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info"`);

      // Immediate command ("Copy link") restores focus and announces.
      await openFindBox(p);
      await typeInFind(p, ">copy link");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Copy link")`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info"`);
      expect(await p.until(`[...document.querySelectorAll('[aria-live="polite"], [role="status"]')].some(e => e.textContent.trim() === "Link copied.")`)).toBe(true);

      // Sheet commands ("Rename", "New folder", "Connect an agent") return focus to Info button on Cancel.
      for (const [cmdQuery, dialogWord] of [[">rename", "Rename"], [">new folder", "New folder"], [">connect an agent", "New agent"]] as const) {
        await focusInfo(p);
        await openFindBox(p);
        await typeInFind(p, cmdQuery);
        expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim().toLowerCase().includes(${JSON.stringify(cmdQuery.slice(1))}))`)).toBe(true);
        await pressKey(p, "Enter");
        expect(await p.until(`document.querySelector('dialog[open]')?.textContent?.includes(${JSON.stringify(dialogWord)}) === true`)).toBe(true);
        expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
        expect(await p.until(`document.querySelector('dialog[open]') === null`)).toBe(true);
        await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info"`);
      }

      // View command ("Show as List") lands focus on the List switcher button (matching keyboard switching).
      await openFindBox(p);
      await typeInFind(p, ">show as list");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Show as List")`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector(".atoms-list-row") !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("data-view") === "list"`);

      // Nothing typed or found is stored in browser storage.
      const keys = await p.evaluate<{ ls: string[]; ss: string[] }>(`({ ls: Object.keys(localStorage), ss: Object.keys(sessionStorage) })`);
      expect(keys.ls.filter(k => k !== "atom.side-bar")).toEqual([]);
      expect(keys.ss.filter(k => k !== "atom.focus")).toEqual([]);

      // Second user (Bob, read-only on Shared folder): read-only actions allowed, no Create/Rename/Move/Duplicate/Bin, no Thoughts.
      await signInAs(p, bobToken);
      await p.go(`${origin}/atoms/${ids.shared}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Shared folder") === true`)).toBe(true);
      await openFindBox(p);
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-group-cmd-atom") !== null`)).toBe(true);
      const bobCmds = await optionTitles(p);
      expect(bobCmds).toContain("Focus on “Shared folder”");
      expect(bobCmds).toContain("Copy link");
      expect(bobCmds).not.toContain("New file");
      expect(bobCmds).not.toContain("New folder");
      expect(bobCmds).not.toContain("Rename");
      expect(bobCmds).not.toContain("Move to…");
      expect(bobCmds).not.toContain("Duplicate");
      expect(bobCmds).not.toContain("Move to Bin");
      expect(bobCmds.some(t => t.includes("Thoughts"))).toBe(false);
    } finally {
      await p.close();
    }
  }, 90_000);

  test("SC7: desktop fine-pointer Mac shortcuts, Tab audit, WCAG contrast on shortcuts, light/dark/forced colours, and phone 44 px rows with no keys", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await p.send("Emulation.setUserAgentOverride", {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        platform: "MacIntel",
      });
      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await resize(p, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await signInAs(p, adaToken);
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Thoughts") === true`)).toBe(true);
      await openFindBox(p);
      await typeInFind(p, ">");
      expect(await p.until(`document.querySelector(".find-shortcut") !== null`)).toBe(true);
      const macShortcuts = await p.evaluate<Array<{ text: string; aria: string | null; spoken: string }>>(`[...document.querySelectorAll('#find-listbox [role="option"]')].map(o => ({ text: o.querySelector('.find-shortcut')?.textContent ?? "", aria: o.getAttribute("aria-keyshortcuts"), spoken: o.querySelector('.visually-hidden')?.textContent ?? "" })).filter(x => x.text !== "")`);
      expect(macShortcuts.every(s => s.aria === null)).toBe(true);
      expect(macShortcuts.some(s => s.text === "⌥F" && s.spoken.includes("Option F"))).toBe(true);
      expect(macShortcuts.some(s => s.text === "F2" && s.spoken.includes("F2"))).toBe(true);
      expect(macShortcuts.some(s => s.text === "⌘⌫" && s.spoken.includes("Command Delete"))).toBe(true);
      expect(macShortcuts.some(s => s.text === "⌃⌘S" && s.spoken.includes("Control Command S"))).toBe(true);
      expect(macShortcuts.some(s => s.text === "⌘⇧." && s.spoken.includes("Command Shift Period"))).toBe(true);

      // Tab audit inside open Find dialog: .shell is inert so Tab never escapes behind the backdrop,
      // and focus stays within .find-box or cycles through the document root back to .find-box.
      for (let i = 0; i < 6; i++) {
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        const state = await p.evaluate<{ inShell: boolean; inBox: boolean; isBody: boolean }>(`({
          inShell: document.querySelector(".shell")?.contains(document.activeElement) ?? false,
          inBox: document.querySelector(".find-box")?.contains(document.activeElement) ?? false,
          isBody: document.activeElement === document.body,
        })`);
        expect(state.inShell).toBe(false);
        expect(state.inBox || state.isBody).toBe(true);
      }

      // WCAG contrast check on .find-shortcut against --raised and --selected-row in light and dark modes.
      const contrastFn = `(() => {
        const parse = (s) => {
          const m = s.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
          return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
        };
        const lum = ([r, g, b]) => {
          const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (a, b) => {
          const l1 = lum(a), l2 = lum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const kbd = document.querySelector(".find-shortcut");
        const fg = parse(getComputedStyle(kbd).color);
        const probe = document.createElement("span");
        document.body.append(probe);
        probe.style.background = "var(--raised)";
        const raised = parse(getComputedStyle(probe).backgroundColor);
        probe.style.background = "var(--selected-row)";
        const selected = parse(getComputedStyle(probe).backgroundColor);
        probe.remove();
        return { raised: ratio(fg, raised), selected: ratio(fg, selected) };
      })()`;
      const lightContrast = await p.evaluate<{ raised: number; selected: number }>(contrastFn);
      expect(lightContrast.raised).toBeGreaterThanOrEqual(4.5);
      expect(lightContrast.selected).toBeGreaterThanOrEqual(4.5);

      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
      const darkContrast = await p.evaluate<{ raised: number; selected: number }>(contrastFn);
      expect(darkContrast.raised).toBeGreaterThanOrEqual(4.5);
      expect(darkContrast.selected).toBeGreaterThanOrEqual(4.5);

      // Dark + forced colors keep box visible with no horizontal overflow.
      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "forced-colors", value: "active" }] });
      expect(await p.evaluate<boolean>(`(() => { const b = document.querySelector(".find-box"); return b.scrollWidth <= b.clientWidth + 1; })()`)).toBe(true);
      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }, { name: "forced-colors", value: "none" }] });
      await pressKey(p, "Escape");
      expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);

      // Phone 390 px touch: >= 44 px rows, zero shortcuts drawn, quiet Commands button writes `>` and keeps focus in input.
      await resize(p, { width: 390, height: 844, mobile: true }, shellReady(844));
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await p.until(`document.querySelector('[data-pane="phone:list:${ids.thoughts}"]') !== null && document.querySelector('button[aria-label="Search"]') !== null`)).toBe(true);
      await clickWhen(p, `document.querySelector('button[aria-label="Search"]')`);
      expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      const touchBtn = await p.evaluate<{ found: boolean; height: number; bottom: number; textLeft: number; headingLeft: number; fontSize: string; cancelFontSize: string }>(`(() => {
        const b = [...document.querySelectorAll(".find-hint-touch button")].find(el => el.textContent?.trim() === "Commands");
        const cancel = [...document.querySelectorAll(".find-bar button")].find(el => el.textContent?.trim() === "Cancel");
        const h = document.getElementById("find-group-places");
        if (!b || !cancel || !h) return { found: false, height: 0, bottom: 9999, textLeft: 0, headingLeft: 99, fontSize: "", cancelFontSize: "x" };
        const range = document.createRange();
        range.selectNodeContents(b);
        const hr = document.createRange();
        hr.selectNodeContents(h);
        return {
          found: true,
          height: b.getBoundingClientRect().height,
          bottom: b.getBoundingClientRect().bottom,
          textLeft: range.getBoundingClientRect().left,
          headingLeft: hr.getBoundingClientRect().left,
          fontSize: getComputedStyle(b).fontSize,
          cancelFontSize: getComputedStyle(cancel).fontSize,
        };
      })()`);
      expect(touchBtn.found).toBe(true);
      expect(touchBtn.height).toBeGreaterThanOrEqual(44);
      expect(touchBtn.bottom).toBeLessThan(844 / 2);
      expect(Math.abs(touchBtn.textLeft - touchBtn.headingLeft)).toBeLessThanOrEqual(1);
      expect(touchBtn.fontSize).toBe(touchBtn.cancelFontSize);
      expect(await clickWhen(p, `[...document.querySelectorAll(".find-hint-touch button")].find(el => el.textContent?.trim() === "Commands")`)).toBe(true);
      expect(await p.until(`document.querySelector(".find-input")?.value === ">"`)).toBe(true);
      await expectFocus(p, `document.activeElement?.classList.contains("find-input") === true`);
      expect(await p.until(`document.getElementById("find-group-cmd-atom") !== null`)).toBe(true);
      const phone = await p.evaluate<{ shortcutCount: number; minHeight: number }>(`(() => {
        const rows = [...document.querySelectorAll('#find-listbox [role="option"] .row')];
        return {
          shortcutCount: document.querySelectorAll(".find-shortcut").length,
          minHeight: Math.min(...rows.map(r => r.getBoundingClientRect().height)),
        };
      })()`);
      expect(phone.shortcutCount).toBe(0);
      expect(phone.minHeight).toBeGreaterThanOrEqual(44);
    } finally {
      await p.close();
    }
  }, 90_000);

  test("SC7: non-Mac platform shows Delete on Move to Bin and F2 on Rename, hiding Apple-only shortcuts", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await p.send("Emulation.setUserAgentOverride", {
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        platform: "Linux",
      });
      await resize(p, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await signInAs(p, adaToken);
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Thoughts") === true`)).toBe(true);
      await p.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }))`);
      expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await typeInFind(p, ">");
      expect(await p.until(`document.getElementById("find-group-cmd-atom") !== null`)).toBe(true);
      const linuxShortcuts = await p.evaluate<Array<{ title: string; text: string; aria: string | null; spoken: string }>>(`[...document.querySelectorAll('#find-listbox [role="option"]')].map(o => ({ title: o.querySelector('.row-title')?.textContent?.trim() ?? "", text: o.querySelector('.find-shortcut')?.textContent ?? "", aria: o.getAttribute("aria-keyshortcuts"), spoken: o.querySelector('.visually-hidden')?.textContent ?? "" })).filter(x => x.text !== "")`);
      expect(linuxShortcuts.every(s => s.aria === null)).toBe(true);
      expect(linuxShortcuts.some(s => s.title === "Move to Bin" && s.text === "Delete" && s.spoken.includes("Delete"))).toBe(true);
      expect(linuxShortcuts.some(s => s.title === "Rename" && s.text === "F2" && s.spoken.includes("F2"))).toBe(true);
      expect(linuxShortcuts.some(s => s.text === "⌥F" || s.text === "⌃⌘S" || s.text === "⌘⇧.")).toBe(false);
    } finally {
      await p.close();
    }
  }, 90_000);

  test("SC7: late /can/ answer holds `>` empty with Waiting and Enter inert, and outside `>` keeps the chosen row put", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    let readmeId: Id | null = null;
    try {
      readmeId = (await atom.kernel.create({ parent_id: ids.thoughts!, doc: { name: "Readme.md", type: "atom.file.markdown", text: "Readme" } })).id;
      await resize(p, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await signInAs(p, adaToken);
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const orig = window.fetch.bind(window);
          const pending = [];
          window.__holdCan = false;
          window.__forceMore = false;
          window.__searchAnsweredAt = null;
          window.__holdObs = { sawSearching: false, sawMoreWhileHeld: false, atomShownAt: null };
          let activeObs = null;
          window.__watchHold = (atomId) => {
            activeObs?.disconnect();
            window.__searchAnsweredAt = null;
            window.__holdObs = { sawSearching: false, sawMoreWhileHeld: false, atomShownAt: null };
            const check = () => {
              if (window.__holdObs.atomShownAt !== null) return;
              if (atomId && document.getElementById("find-opt-atom:" + atomId)) {
                window.__holdObs.atomShownAt = performance.now();
                return;
              }
              if (document.querySelector(".find-body .waiting")?.textContent?.includes("Searching")) {
                window.__holdObs.sawSearching = true;
              }
              if (document.body.innerText.includes("More matches exist")) {
                window.__holdObs.sawMoreWhileHeld = true;
              }
            };
            const target = document.querySelector(".find-box") ?? document.body;
            activeObs = new MutationObserver(check);
            activeObs.observe(target, { childList: true, subtree: true, characterData: true });
            check();
          };
          window.__canHeld = () => pending.length;
          window.__releaseCan = () => {
            window.__holdCan = false;
            while (pending.length > 0) pending.shift()();
          };
          window.fetch = (url, init) => {
            const s = String(url);
            if (window.__holdCan && s.includes("/can/")) {
              return new Promise(resolve => {
                pending.push(() => resolve(orig(url, init)));
              });
            }
            if (s.includes("/api/v1/search")) {
              return orig(url, init).then(async resp => {
                if (window.__forceMore && resp.ok) {
                  const data = await resp.clone().json();
                  const headers = new Headers(resp.headers);
                  headers.delete("content-length");
                  window.__searchAnsweredAt = performance.now();
                  return new Response(JSON.stringify({ ...data, more: true }), { status: resp.status, statusText: resp.statusText, headers });
                }
                window.__searchAnsweredAt = performance.now();
                return resp;
              });
            }
            return orig(url, init);
          };
        })();`,
      });
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Thoughts") === true`)).toBe(true);

      // Ensure Info panel is open (List view at 1440 opens Info by default) so we verify `>info` never flashes stale "Info" before /can/ settles.
      expect(await p.until(`document.querySelectorAll(".atoms-list-row, .explorer-row, [data-live-id]").length > 0`)).toBe(true);
      const infoAlreadyOpen = await p.evaluate<boolean>(`document.querySelector('.atoms-bar-actions button[aria-label="Info"]')?.getAttribute("aria-pressed") === "true"`);
      if (!infoAlreadyOpen) {
        expect(await clickWhen(p, `document.querySelector('.atoms-bar-actions button[aria-label="Info"]')`)).toBe(true);
      }
      expect(await p.until(`document.querySelector('.atoms-bar-actions button[aria-label="Info"]')?.getAttribute("aria-pressed") === "true"`)).toBe(true);

      try {
        // Inside `>` while `/can/` is held: zero groups, nothing chosen, no "Nothing matches", Waiting visible, Enter does nothing.
        await p.evaluate(`window.__holdCan = true`);
        await openFindBox(p);
        await typeInFind(p, ">info");
        expect(await p.until(`window.__canHeld() > 0`)).toBe(true);
        expect(await p.until(`document.querySelector(".find-body .waiting") !== null`)).toBe(true);
        expect(await p.evaluate<number>(`document.querySelectorAll('#find-listbox [role="group"]').length`)).toBe(0);
        expect(await p.evaluate<string | null>(`document.querySelector(".find-input").getAttribute("aria-activedescendant")`)).toBeNull();
        expect(await p.evaluate<boolean>(`document.body.innerText.includes("Nothing matches")`)).toBe(false);
        await pressKey(p, "Enter");
        expect(await p.evaluate<boolean>(`document.querySelector(".find-box") !== null && document.querySelector("dialog[open]") === null`)).toBe(true);

        // Release `/can/`: groups appear and "Hide info" (matching the open panel) is chosen.
        await p.evaluate(`window.__releaseCan()`);
        expect(await p.until(`document.getElementById("find-group-cmd-view") !== null`)).toBe(true);
        expect(await optionTitles(p)).toEqual(["Hide info"]);
        expect(await p.until(`document.querySelector(".find-input").getAttribute("aria-activedescendant") !== null`)).toBe(true);
        await pressKey(p, "Escape");
        expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);

        // Reload so `/can/` is uncached again, then outside `>`: typing "re" picks atom "Readme.md";
        // releasing `/can/` inserts "Rename" ABOVE it in Commands, yet "Readme.md" MUST stay chosen.
        await p.reload();
        expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Thoughts") === true`)).toBe(true);
        await p.evaluate(`window.__holdCan = true; window.__forceMore = true;`);
        await openFindBox(p);
        await p.evaluate(`window.__watchHold(${JSON.stringify(readmeId)})`);
        await typeInFind(p, "re");
        // Wait for both search response and atom row appearance; MutationObserver measures exact hold independent of runner pauses.
        expect(await p.until(`window.__holdObs.atomShownAt !== null && window.__searchAnsweredAt !== null`)).toBe(true);
        const holdStats = await p.evaluate<{ sawSearching: boolean; sawMoreWhileHeld: boolean; elapsed: number }>(`({
          sawSearching: window.__holdObs.sawSearching,
          sawMoreWhileHeld: window.__holdObs.sawMoreWhileHeld,
          elapsed: window.__holdObs.atomShownAt - window.__searchAnsweredAt,
        })`);
        expect(holdStats.sawSearching).toBe(true);
        expect(holdStats.sawMoreWhileHeld).toBe(false);
        expect(holdStats.elapsed).toBeGreaterThanOrEqual(499);
        expect(await p.until(`document.body.innerText.includes("More matches exist")`)).toBe(true);
        // After the 500 ms hold elapses, Readme.md appears and is chosen; releasing /can/ inserts Rename above it without shifting choice.
        expect(await p.until(`document.querySelector(".find-input").getAttribute("aria-activedescendant") === ${JSON.stringify(`find-opt-atom:${readmeId}`)}`)).toBe(true);
        expect(await p.evaluate<number>(`window.__canHeld()`)).toBeGreaterThan(0);
        await p.evaluate(`window.__releaseCan()`);
        expect(await p.until(`document.getElementById("find-group-commands") !== null`)).toBe(true);
        expect(await p.evaluate<string | null>(`document.querySelector(".find-input").getAttribute("aria-activedescendant")`)).toBe(`find-opt-atom:${readmeId}`);
        await pressKey(p, "Enter");
        expect(await p.until(`location.pathname === ${JSON.stringify(`/atoms/${readmeId}`)} && document.querySelector("dialog[open]") === null`)).toBe(true);

        // Reload so `/can/` is uncached again, then verify "s" (which shows Places rows immediately) still shows "Searching" while held.
        await p.go(`${origin}/atoms/${ids.thoughts}`);
        expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Thoughts") === true`)).toBe(true);
        await p.evaluate(`window.__holdCan = true; window.__forceMore = false;`);
        await openFindBox(p);
        await p.evaluate(`window.__watchHold(null)`);
        await typeInFind(p, "s");
        expect(await p.until(`window.__canHeld() > 0 && document.getElementById("find-group-places") !== null && document.querySelector(".find-body .waiting")?.textContent?.includes("Searching") === true`)).toBe(true);
        expect(await p.evaluate<boolean>(`window.__canHeld() > 0`)).toBe(true);

        // Words nothing matches: the hold is long over and `/can/` still has no answer, so the box goes on saying "Searching".
        await p.evaluate(`window.__watchHold(null)`);
        await typeInFind(p, "zzqx");
        expect(await p.until(`window.__searchAnsweredAt !== null && performance.now() - window.__searchAnsweredAt > 600`)).toBe(true);
        expect(await p.until(`document.querySelectorAll('#find-listbox [role="option"]').length === 0`)).toBe(true);
        expect(await p.evaluate(`({
          searching: document.querySelector(".find-body .waiting")?.textContent?.includes("Searching") === true,
          nothing: document.body.innerText.includes("Nothing matches"),
          held: window.__canHeld() > 0,
        })`)).toEqual({ searching: true, nothing: false, held: true });
        await p.evaluate(`window.__releaseCan()`);
        expect(await p.until(`document.body.innerText.includes("Nothing matches") && document.querySelector(".find-body .waiting") === null`)).toBe(true);
        await p.evaluate(`window.__releaseCan()`);
      } finally {
        await p.evaluate(`window.__releaseCan?.()`).catch(() => {});
      }
    } finally {
      if (readmeId) await atom.kernel.remove(readmeId).catch(() => {});
      await p.close();
    }
  }, 90_000);

  test("SC7: CommandSheet clears on navigation (one-time agent key on Back, New note lands in Edit with no leftover dialog)", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    let createdNoteId: string | null = null;
    let createdAgentId: string | null = null;
    try {
      await resize(p, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await signInAs(p, adaToken);
      await p.go(`${origin}/sites`);
      expect(await p.until(`document.querySelector(".sites-view, h1") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Home")`)).toBe(true);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);

      // Connect an agent from Home via ⌘K -> reveal key -> real Back clears dialog and key field.
      await openFindBox(p);
      await typeInFind(p, ">connect an agent");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Connect an agent")`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector("dialog[open] #agent-create-name") !== null`)).toBe(true);
      await setFormInput(p, "dialog[open] #agent-create-name", "Palette Agent");
      await setFormInput(p, "dialog[open] #vault-proof-password", ADA_PASSWORD);
      await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
      expect(await p.until(`document.querySelector("dialog[open] #agent-revealed-key") !== null`)).toBe(true);
      await p.evaluate(`history.back()`);
      expect(await p.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector("#agent-revealed-key")?.value ?? ""`)).toBe("");

      // Find created agent for cleanup.
      const folder = await ownerFolderOf(atom.kernel, ids.ada!);
      if (folder !== null) {
        const kids = (await atom.kernel.children(folder.id, { limit: 100 })).atoms;
        createdAgentId = kids.find(c => (c.doc as { label?: string }).label === "Palette Agent")?.id ?? null;
      }

      // New note from Home via ⌘K -> submit lands in Edit mode with no leftover dialog.
      await p.go(`${origin}/`);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      await openFindBox(p);
      await typeInFind(p, ">new note");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "New note")`)).toBe(true);
      await pressKey(p, "Enter");
      expect(await p.until(`document.querySelector("dialog[open] input") !== null`)).toBe(true);
      await setFormInput(p, "dialog[open] input", "PaletteNote.md");
      await p.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
      expect(await p.until(`location.pathname.startsWith("/atoms/") && document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p.until(`[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent?.trim() === "Done")`)).toBe(true);
      createdNoteId = await p.evaluate<string>(`location.pathname.split("/").pop() ?? ""`);

      // Offline / network failure on New note shows the network sentence (not "You can no longer change this.") and opens no sheet.
      await p.go(`${origin}/`);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      await openFindBox(p);
      await typeInFind(p, ">new note");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "New note")`)).toBe(true);
      await goOffline(p);
      try {
        await pressKey(p, "Enter");
        expect(await p.until(`document.body.innerText.includes(${JSON.stringify(NETWORK_FAILED)})`)).toBe(true);
        expect(await p.evaluate<boolean>(`document.body.innerText.includes("You can no longer change this.")`)).toBe(false);
        expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
        expect(await p.until(`[...document.querySelectorAll('[aria-live="polite"], [role="status"]')].some(e => e.textContent.includes(${JSON.stringify(NETWORK_FAILED)}))`)).toBe(true);
      } finally {
        await goOnline(p).catch(() => {});
      }
    } finally {
      if (createdNoteId) await atom.kernel.remove(createdNoteId).catch(() => {});
      if (createdAgentId) await atom.kernel.remove(createdAgentId).catch(() => {});
      await p.close();
    }
  }, 90_000);

  test("SC7: moved atom refuses Duplicate with calm message, revoked right refuses Rename, and navigating away while atom GET is held cancels Rename", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    let folderA: Id | null = null;
    let folderB: Id | null = null;
    let movable: Id | null = null;
    let bobRoleId: Id | null = null;
    let bobSharedFolder: Id | null = null;
    let bobSharedRbac: Id | null = null;
    let bobSharedNote: Id | null = null;
    let permUpdateGrant: Id | null = null;
    try {
      folderA = (await atom.kernel.create({ parent_id: ids.adaDir!, doc: { name: "FolderA", type: "atom.folder" } })).id;
      folderB = (await atom.kernel.create({ parent_id: ids.adaDir!, doc: { name: "FolderB", type: "atom.folder" } })).id;
      movable = (await atom.kernel.create({ parent_id: folderA, doc: { name: "Moved.md", type: "atom.file.markdown", text: "hi" } })).id;

      await resize(p, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await signInAs(p, adaToken);
      await p.go(`${origin}/atoms/${movable}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("Moved.md") === true`)).toBe(true);
      await focusInfo(p);

      // Move atom from FolderA to FolderB while ⌘K is open -> Duplicate refuses cleanly with zero copies anywhere.
      await openFindBox(p);
      await typeInFind(p, ">duplicate");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Duplicate")`)).toBe(true);
      await atom.kernel.move(movable, folderB);
      await pressKey(p, "Enter");
      expect(await p.until(`document.body.innerText.includes("This was moved. Open Search again.")`)).toBe(true);
      expect((await atom.kernel.children(folderA, { limit: 50 })).atoms.length).toBe(0);
      expect((await atom.kernel.children(folderB, { limit: 50 })).atoms.length).toBe(1);
      // Live update may step up from the moved file to FolderA's empty pane, so focus lands on Info, FolderA's pane, or the view heading (never lost to body).
      await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info" || document.activeElement?.classList.contains("atoms-list-pane") === true || document.activeElement?.tagName === "H1"`);

      // Navigation while GET /api/v1/atoms/:id is held cancels Rename dialog.
      await p.go(`${origin}/atoms/${ids.note1}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null`)).toBe(true);
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        const pending = [];
        window.__holdAtom = false;
        window.__atomHeld = () => pending.length;
        window.__releaseAtom = () => {
          window.__holdAtom = false;
          while (pending.length > 0) pending.shift()();
        };
        window.fetch = (url, init) => {
          if (window.__holdAtom && String(url).includes(${JSON.stringify(`/api/v1/atoms/${ids.note1}`)})) {
            return new Promise(resolve => {
              pending.push(() => resolve(orig(url, init)));
            });
          }
          return orig(url, init);
        };
      })()`);
      try {
        await openFindBox(p);
        await typeInFind(p, ">rename");
        expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Rename")`)).toBe(true);
        await p.evaluate(`window.__holdAtom = true`);
        await pressKey(p, "Enter");
        expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);
        expect(await p.until(`window.__atomHeld() > 0`)).toBe(true);
        await p.evaluate(`history.pushState({}, "", "/sites"); window.dispatchEvent(new PopStateEvent("popstate"));`);
        await p.evaluate(`window.__releaseAtom()`);
        // timer-wait: confirm late atom answer does not open Rename dialog after navigating away
        await Bun.sleep(150);
        expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
      } finally {
        await p.evaluate(`window.__releaseAtom?.()`).catch(() => {});
      }

      // Permission revoked while ⌘K is open -> Rename refuses with exact sentence, writes nothing, restores focus.
      await atom.kernel.transaction(async tx => {
        const rbacRoot = (await tx.byUrn("rbac"))!;
        const rolesRoot = (await tx.byUrn("roles"))!;
        const permsRoot = (await tx.byUrn("permissions"))!;
        const getPerm = (await tx.child(permsRoot.id, "atom.get"))!;
        const updatePerm = (await tx.child(permsRoot.id, "atom.edit"))!;
        const role = await tx.create({ parent_id: rolesRoot.id, doc: { name: "cmd-temp-editor", type: "atom.role" } });
        bobRoleId = role.id;
        const listPerm = (await tx.child(permsRoot.id, "atom.list"))!;
        const ownerRole = (await tx.byUrn("role/owner"))!;
        await tx.create({ parent_id: role.id, doc: { name: getPerm.id, type: "atom.role.permission" } });
        await tx.create({ parent_id: role.id, doc: { name: listPerm.id, type: "atom.role.permission" } });
        permUpdateGrant = (await tx.create({ parent_id: role.id, doc: { name: updatePerm.id, type: "atom.role.permission" } })).id;
        bobSharedFolder = (await tx.create({ parent_id: null, doc: { name: "SharedEdit", type: "atom.folder" } })).id;
        bobSharedNote = (await tx.create({ parent_id: bobSharedFolder, doc: { name: "RevokeMe.md", type: "atom.file.markdown", text: "ok" } })).id;
        bobSharedRbac = (await tx.create({ parent_id: rbacRoot.id, doc: { name: bobSharedFolder, type: "atom.rbac" } })).id;
        await tx.create({ parent_id: bobSharedRbac, doc: { name: ids.ada!, type: "atom.rbac.user", role_id: ownerRole.id } });
        await tx.create({ parent_id: bobSharedRbac, doc: { name: ids.bob!, type: "atom.rbac.user", role_id: role.id } });
      }, ids.ada);
      await signInAs(p, bobToken);
      await p.go(`${origin}/atoms/${bobSharedNote}`);
      expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null && document.querySelector(".atoms-bar-lead")?.textContent?.includes("RevokeMe.md") === true`)).toBe(true);
      await focusInfo(p);
      await openFindBox(p);
      await typeInFind(p, ">rename");
      expect(await p.until(`[...document.querySelectorAll('#find-listbox .row-title')].some(e => e.textContent.trim() === "Rename")`)).toBe(true);
      await atom.kernel.remove(permUpdateGrant!);
      permUpdateGrant = null;
      await pressKey(p, "Enter");
      expect(await p.until(`document.body.innerText.includes("You can no longer change this.")`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(((await atom.kernel.get(bobSharedNote!))?.doc as { name: string }).name).toBe("RevokeMe.md");
      await expectFocus(p, `document.activeElement?.getAttribute("aria-label") === "Info"`);
    } finally {
      if (bobSharedRbac) await atom.kernel.remove(bobSharedRbac).catch(() => {});
      if (bobSharedNote) await atom.kernel.remove(bobSharedNote).catch(() => {});
      if (bobSharedFolder) await atom.kernel.remove(bobSharedFolder).catch(() => {});
      if (bobRoleId) await atom.kernel.remove(bobRoleId).catch(() => {});
      if (movable) await atom.kernel.remove(movable).catch(() => {});
      if (folderA) await atom.kernel.remove(folderA).catch(() => {});
      if (folderB) await atom.kernel.remove(folderB).catch(() => {});
      await p.close();
    }
  }, 90_000);

  test("SC7: single icon and hairline column across `>`, `fo`, and `s` at 390, 820, and 1440", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await signInAs(p, adaToken);
      for (const [width, height, mobile] of [[1440, 900, false], [820, 1024, false], [390, 844, true]] as const) {
        await resize(p, { width, height, mobile }, shellReady(height));
        if (width === 1440) {
          await p.go(`${origin}/atoms/${ids.thoughts}`);
        } else {
          await p.reload();
        }
        expect(await p.until(`document.querySelector(".atoms-bar-actions") !== null || document.querySelector('button[aria-label="Search"]') !== null`)).toBe(true);
        if (mobile) {
          await clickWhen(p, `document.querySelector('button[aria-label="Search"]')`);
        } else {
          await pressFindKey(p);
        }
        expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
        const allTitles: number[] = [];
        const allLines: number[] = [];
        for (const q of [">", "fo", "s"]) {
          await typeInFind(p, q);
          expect(await p.until(`document.querySelectorAll('#find-listbox [role="option"]').length >= 2`)).toBe(true);
          if (q !== ">") {
            // timer-wait: past the 120 ms guard so atom results join commands and places
            await Bun.sleep(240);
          }
          const metrics = await p.evaluate<{ titles: number[]; lines: number[] }>(`(() => {
            const items = [...document.querySelectorAll('#find-listbox .row-item')];
            const titles = [];
            const lines = [];
            for (const item of items) {
              const title = item.querySelector(".row-title");
              if (title) titles.push(title.getBoundingClientRect().left);
              const before = getComputedStyle(item, "::before");
              if (before.content !== "none" && before.display !== "none") {
                lines.push(parseFloat(before.left) || parseFloat(before.insetInlineStart) || 0);
              }
            }
            return { titles, lines };
          })()`);
          allTitles.push(...metrics.titles);
          allLines.push(...metrics.lines);
        }
        const spread = (xs: number[]) => (xs.length <= 1 ? 0 : Math.max(...xs) - Math.min(...xs));
        expect(spread(allTitles), `title spread across >, fo, s at ${width}`).toBeLessThanOrEqual(1);
        expect(spread(allLines), `line spread across >, fo, s at ${width}`).toBeLessThanOrEqual(1);
        await pressKey(p, "Escape");
        expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);
      }
    } finally {
      await p.close();
    }
  }, 90_000);

  test("SC7: opening Search on phone while folder is still loading populates folder commands once loaded", async () => {
    const p = await openChrome(chrome!, { finePointer: false });
    try {
      await signInAs(p, adaToken);
      await p.go(`${origin}/`);
      await resize(p, { width: 390, height: 844, mobile: true }, shellReady(844));
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const orig = window.fetch.bind(window);
          const pending = [];
          window.__folderHeld = 0;
          window.__holdFolder = ${JSON.stringify(ids.thoughts)};
          window.__releaseFolder = () => {
            window.__holdFolder = null;
            while (pending.length > 0) pending.shift()();
          };
          window.fetch = (...args) => {
            const url = String(args[0]?.url ?? args[0]);
            if (window.__holdFolder && url.includes("/api/v1/atoms/" + window.__holdFolder)) {
              window.__folderHeld++;
              return new Promise(resolve => pending.push(() => resolve(orig(...args))));
            }
            return orig(...args);
          };
        })()`,
      });
      await p.go(`${origin}/atoms/${ids.thoughts}`);
      expect(await p.until(`window.__folderHeld >= 1 && document.querySelector('button[aria-label="Search"]') !== null`)).toBe(true);
      await clickWhen(p, `document.querySelector('button[aria-label="Search"]')`);
      expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll(".find-hint-touch button")].find(el => el.textContent?.trim() === "Commands")`)).toBe(true);
      expect(await p.until(`document.querySelector(".find-input")?.value === ">"`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.getElementById("find-group-cmd-atom") === null`)).toBe(true);

      await p.evaluate(`window.__releaseFolder()`);
      expect(await p.until(`document.getElementById("find-group-cmd-atom") !== null`)).toBe(true);
    } finally {
      await p.close();
    }
  }, 90_000);
});
