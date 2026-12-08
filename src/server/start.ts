// What happens when Atom starts as a server, in order: the store is opened, given the seed
// when it has never been started as a server (A52), its key is found (A45), and then it
// answers (A40, A41). Nothing is answered before the store and its key are known.

import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { asModel, Kernel } from "../kernel/kernel";
import { keyOfStore, type KeyFrom } from "./key";
import { guest, type Asker } from "./asker";
import { atomRoutes } from "./atoms";
import { changeRoutes } from "./changes";
import { serve, type Log, type Routes, type ServeOptions, type Serving } from "./serve";
import type { StartSettings } from "./settings";

/** The seed, beside the code that loads it. */
export const SEED = new URL("../../seed/system.yaml", import.meta.url).pathname;

export interface Started extends Serving {
  kernel: Kernel;
  /** How the key was had, for the log. The key itself is kept by what needs it, never shown. */
  keyFrom: KeyFrom;
}

/**
 * Starts Atom on `settings`. What stops it from starting leaves as a failure with its name
 * (`settings.invalid`, `store.key`, `store.*`), and nothing is left open behind it.
 */
export interface StartOptions extends ServeOptions {
  /** For tests: who asks a request, in place of the guest. Nothing else sets it. */
  askedBy?: (req: Request) => Asker;
}

export async function start(settings: StartSettings, log: Log, options: StartOptions = {}): Promise<Started> {
  const kernel = Kernel.open(settings.store);
  try {
    // A52: a store that no server has started yet has no fingerprint. Loading the seed
    // again creates only what is missing (S3), so a start stopped half way is finished
    // by the next one; once the store has a fingerprint, the seed is not loaded again.
    if (kernel.keyFingerprint() === null) {
      const loaded = await loadSnapshot(asModel(kernel), await readSnapshot(SEED));
      if (loaded.created + loaded.updated > 0) log.info(`the seed: ${loaded.created} atoms made, ${loaded.updated} changed`);
    }

    const key = keyOfStore(kernel, settings);
    if (key.from === "made") log.info(`a key was made for this store: ${settings.keyFile}`);
    if (key.from === "memory") log.info("the store is in memory, and so is its key");
    if (key.forgotten > 0) log.info(`the key was replaced: ${key.forgotten} passwords, second steps and provider secrets are gone`);

    const askerOf = options.askedBy ?? (() => guest(kernel));
    const serving = serve(kernel, settings, log, { routes: merged(atomRoutes(kernel, askerOf), changeRoutes(kernel, askerOf), options.routes ?? {}) });
    return {
      ...serving,
      kernel,
      keyFrom: key.from,
      async stop() {
        await serving.stop();
        kernel.close();
      },
    };
  } catch (error) {
    kernel.close();
    throw error;
  }
}

/** The routes of several sets as one: the methods of one path together. */
function merged(...sets: Routes[]): Routes {
  const all: Routes = {};
  for (const set of sets) {
    for (const [path, methods] of Object.entries(set)) all[path] = { ...all[path], ...methods };
  }
  return all;
}
