// SC10, SR12, SR13, W14, A33, AG3, MC8: shared search exclusion predicate for HTTP
// `POST /api/v1/search` (including `first_in` target/ancestor checks), MCP `atom_search`, and
// `bench/find-eval/`. Callers must pass `excludeSignIn` explicitly so MCP keeps MC8's
// unconditional `settings/sign-in` ban for all `/mcp` callers while HTTP `POST /api/v1/search`
// restricts it to agents (sessions and tokens alike).

import type { KernelReader, Place } from "../../kernel/kernel";
import type { Scope } from "../asker";
import { SECRET_FOLDERS } from "../atoms";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";

export interface SearchPredicateOptions {
  /** Bearer/token scope (when searching with a token); omitted for session/direct calls. */
  scope?: Scope;
  /** Whether to exclude `settings/sign-in` and its descendants (always `true` for MCP and agents). */
  excludeSignIn: boolean;
}

/**
 * Builds the `also` predicate passed to `KernelReader.findAs`: excludes `SECRET_FOLDERS` and their
 * descendants, `atom.rbac` grant lists governing a secret folder (and their children), optionally
 * `settings/sign-in` and its descendants, and checks `scope.permissions` for `atom.get`/`system.get`.
 */
export async function searchAlso(
  tx: KernelReader,
  options: SearchPredicateOptions,
): Promise<(place: Place) => Promise<boolean>> {
  const secretPlaces: Place[] = [];
  for (const urn of SECRET_FOLDERS) {
    const place = await tx.placeByUrn(urn);
    if (place !== null) secretPlaces.push(place);
  }
  const secretIds = new Set(secretPlaces.map(place => place.id));
  const rbac = await tx.placeByUrn("rbac");
  const signIn = options.excludeSignIn ? await tx.placeByUrn(SIGN_IN_SETTINGS_URN) : null;

  const underSecret = (path: string): boolean =>
    secretPlaces.some(folder => path === folder.path || path.startsWith(`${folder.path}/`));

  const governedSecret = async (place: Place): Promise<boolean> => {
    if (rbac === null) return false;
    const prefix = `${rbac.path}/`;
    if (!place.path.startsWith(prefix)) return false;
    const rest = place.path.slice(prefix.length);
    const listId = rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : rest;
    const list = listId === place.id ? place : await tx.place(listId);
    if (list === null || list.type !== "atom.rbac") return false;
    const target = await tx.place(list.name);
    return target !== null && underSecret(target.path);
  };

  const scope = options.scope;
  return async (place: Place): Promise<boolean> =>
    !secretIds.has(place.id) &&
    !underSecret(place.path) &&
    !(signIn !== null && (place.id === signIn.id || place.path === signIn.path || place.path.startsWith(`${signIn.path}/`))) &&
    !(await governedSecret(place)) &&
    (scope === undefined || scope.permissions.includes(place.system ? "system.get" : "atom.get"));
}
