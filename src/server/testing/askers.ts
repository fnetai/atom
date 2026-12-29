// A28, A32: a request writes only while what it asks with stands, so a test that says who asks
// (`askedBy`) says it with a session or a token that is in the store.

import type { Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { DAY, folderOf, iso, SESSION } from "../store/folders";
import { makeToken } from "../store/tokens";

const made = new WeakMap<Kernel, Map<string, Promise<Id>>>();

function once(kernel: Kernel, key: string, make: () => Promise<Id>): Promise<Id> {
  const known = made.get(kernel) ?? new Map<string, Promise<Id>>();
  made.set(kernel, known);
  const there = known.get(key) ?? make();
  known.set(key, there);
  return there;
}

/** The session a test names by a digest of its own, kept so that a guard made of that name holds. */
const sessionKept = (kernel: Kernel, user: Id, digest: string): Promise<Id> =>
  once(kernel, `session ${digest}`, () =>
    kernel.transaction(async tx => {
      const there = await tx.byUrn(`session/${digest}`);
      if (there !== null) return there.id;
      const now = Date.now();
      const folder = await folderOf(tx, "sessions", user, true);
      return (await tx.create({ parent_id: folder.id, urn: `session/${digest}`, doc: { name: digest.slice(0, 16), type: SESSION, began: iso(now), used: iso(now), ends: iso(now + 30 * DAY), how: "password" } })).id;
    }),
  );

/** A token of the user; what the test's asker may do is what its scope says. */
const tokenKept = (kernel: Kernel, user: Id, name: string): Promise<Id> =>
  once(kernel, `token ${user} ${name}`, async () => (await kernel.transaction(tx => makeToken(tx, user, { label: name, permissions: ["atom.get"], atoms: null, days: 365 }))).atom.id);

/** Who a test says asks, with the session or the token it names there in the store. */
export function standingAskers(of: () => Kernel, tested: (req: Request) => Asker | Promise<Asker>): (req: Request) => Asker {
  return (async (req: Request): Promise<Asker> => {
    const asker = await tested(req);
    const kernel = of();
    if (asker.session !== undefined) await sessionKept(kernel, asker.user, asker.session);
    if (asker.scope === undefined || (await kernel.get(asker.scope.token)) !== null) return asker;
    return { ...asker, scope: { ...asker.scope, token: await tokenKept(kernel, asker.user, asker.scope.token) } };
  }) as unknown as (req: Request) => Asker;
}
