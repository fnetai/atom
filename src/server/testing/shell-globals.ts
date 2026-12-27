// Shared stand-in browser globals for server-side unit tests that import `src/shell/*` modules.
// Always defines all four keys (never skipping when a descriptor already exists with `undefined`)
// and restores each saved descriptor — deleting any key that was absent before install so
// `"window" in globalThis` returns `false` afterwards and later test files stay isolated.

const SHELL_GLOBAL_KEYS = ["window", "document", "localStorage", "getComputedStyle"] as const;
export type ShellGlobalKey = (typeof SHELL_GLOBAL_KEYS)[number];

export interface ShellGlobals {
  window: unknown;
  document: unknown;
  localStorage: unknown;
  getComputedStyle: unknown;
}

/** Returns fresh default stand-in values for `window`, `document`, `localStorage`, and `getComputedStyle`. */
export function defaultShellGlobals(): ShellGlobals {
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  return {
    window: {
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: storage,
      location: { pathname: "/", search: "", origin: "http://localhost:4280" },
    },
    document: {
      title: "",
      activeElement: null,
      visibilityState: "visible",
      documentElement: {},
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    localStorage: storage,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
}

/**
 * Installs stand-in browser globals on `globalThis`, overriding all four keys unconditionally so a
 * previously leaked own property set to `undefined` can never shadow the stand-in. Returns an
 * idempotent restore function that puts back saved descriptors and deletes keys that did not exist.
 */
export function installShellGlobals(overrides?: Partial<ShellGlobals>): () => void {
  const target = globalThis as Record<string, unknown>;
  const saved = new Map<ShellGlobalKey, PropertyDescriptor | undefined>();
  const defaults = defaultShellGlobals();

  for (const key of SHELL_GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = overrides !== undefined && key in overrides ? overrides[key] : defaults[key];
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const key of SHELL_GLOBAL_KEYS) {
      const desc = saved.get(key);
      if (desc !== undefined) Object.defineProperty(globalThis, key, desc);
      else delete target[key];
    }
  };
}

const PAGE_WAS_HERE = Symbol.for("avioos.test.shell-page");

/**
 * `installShellGlobals` for a test file that loads the shell's modules on its own page, from its top
 * level. Those modules hold on to the page they were first loaded on, so each such file needs its
 * own copy of them (RT6: `--isolate=modules`); without it the second one says so, not fifty tests.
 */
export function installShellPage(overrides?: Partial<ShellGlobals>): () => void {
  const target = globalThis as Record<symbol, unknown>;
  if (target[PAGE_WAS_HERE] === true) {
    throw new Error("Another test file of this run has loaded the shell on its own page. Run several files with `bun run test`, which gives each its own modules.");
  }
  target[PAGE_WAS_HERE] = true;
  return installShellGlobals(overrides);
}
