// AG14 (the-agents.md): the pause after an answer always ends on the screen. The shell's own hooks,
// drawn by Preact on a clock of the test's own: a browser drops the fraction of a millisecond of a
// timer, and may wake it a little early, so a timer can come before the pause is over.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { installShellGlobals } from "./testing/shell-globals";

// Named by a string, so that the server's type check does not take in the browser's types.
const PREACT: string = "preact";
const PAUSE: string = "../shell/answer-guard";
interface PreactParts {
  h(part: (props: { order: string }) => null, props: { order: string }): unknown;
  render(what: unknown, root: unknown): void;
}
interface Pause {
  noteAnswerGiven(): void;
  useCardGuard(key: string, ready: boolean): { cardGuarded: boolean };
  useGlobalAnswerGuard(): boolean;
  useListShiftGuard(order: string, initialized: boolean): { shifted: boolean };
}

const FIRST = 1000.3;
let clock = FIRST;
let early = 0;
let nextId = 0;
let timers: { id: number; at: number; run: () => void }[] = [];

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realNow = performance.now;
let restoreGlobals = () => {};

/** What Preact needs of a page to draw a component that draws nothing. */
const node = (): Record<string, unknown> => ({
  childNodes: [],
  firstChild: null,
  nodeType: 1,
  localName: "div",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  insertBefore() {},
  removeChild() {},
  contains: () => false,
  addEventListener() {},
});

beforeAll(() => {
  performance.now = () => (clock += 0.005);
  // Preact's own short timers go on by the real clock; the pause's are kept here.
  globalThis.setTimeout = ((run: () => void, ms = 0) => {
    if (ms < 100) return realSetTimeout(run, 0);
    timers.push({ id: --nextId, at: clock + Math.trunc(ms) - early, run });
    return nextId;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {
    if (typeof id === "number" && id < 0) timers = timers.filter(t => t.id !== id);
    else realClearTimeout(id);
  }) as unknown as typeof clearTimeout;
  restoreGlobals = installShellGlobals({
    document: { createElement: node, createElementNS: node, createTextNode: node, documentElement: node(), addEventListener() {} },
  });
});

afterAll(() => {
  performance.now = realNow;
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  restoreGlobals();
});

/** Preact has drawn and run its effects. */
const drawn = () => new Promise<void>(done => realSetTimeout(done, 20));

/** Runs every timer that is set, each at its own time, until none is left. */
async function runTimers(): Promise<number> {
  let ran = 0;
  for (; timers.length > 0 && ran < 20; ran++) {
    timers.sort((a, b) => a.at - b.at);
    const next = timers.shift()!;
    clock = Math.max(clock, next.at);
    next.run();
    await drawn();
  }
  return ran;
}

describe("AG14 the pause after an answer", () => {
  for (const [what, by] of [
    ["on its whole millisecond", 0],
    ["a few milliseconds early", 4],
  ] as const) {
    test(`AG14 a pause that is over is drawn as over, with a timer that comes ${what}`, async () => {
      clock = FIRST;
      early = by;
      timers = [];
      const { h, render }: PreactParts = await import(PREACT);
      const { noteAnswerGiven, useCardGuard, useGlobalAnswerGuard, useListShiftGuard }: Pause = await import(PAUSE);
      let shown = { card: false, list: false, answer: false };
      const Probe = ({ order }: { order: string }) => {
        shown = {
          card: useCardGuard("one", true).cardGuarded,
          list: useListShiftGuard(order, true).shifted,
          answer: useGlobalAnswerGuard(),
        };
        return null;
      };
      const root = node();
      render(h(Probe, { order: "a b" }), root);
      await drawn();
      noteAnswerGiven();
      render(h(Probe, { order: "b" }), root);
      await drawn();
      expect(shown).toEqual({ card: true, list: true, answer: true });

      expect(await runTimers()).toBeLessThan(20);
      expect(timers).toEqual([]);
      expect(shown).toEqual({ card: false, list: false, answer: false });
      render(null, root);
    });
  }
});
