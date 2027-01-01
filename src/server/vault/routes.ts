// VT1 to VT4, VT9, VT11 to VT16: the vault's HTTP routes.
// - `GET /api/v1/vault`
// - `GET /api/v1/vault/targets`
// - `PUT /api/v1/vault/:name`
// - `DELETE /api/v1/vault/:name`
// - `DELETE /api/v1/vault/:name/versions/:n`
// - `POST /api/v1/vault/:name/versions/:n/reveal`
//
// Authorization is always checked BEFORE reading `:name`, `:n`, query parameters, or body,
// so no unauthorized caller learns whether a name exists or is valid. No secret value or
// ciphertext is ever echoed, logged, or returned outside `POST .../reveal` to an active
// administrator's session with fresh A27 proof (VT14).

import { AtomError, type Id, type JsonObject, type PageRequest } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { sortByName } from "../../shared/sort-key";
import { askedBy, may, type Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, changing, OTHER_BODY_LIMIT, readBodyStep, type Guard } from "../changes";
import { onlyKeys } from "../registry/asked";
import { heldBy, REGISTRY, SCOPE } from "../registry/places";
import { runsOf as registryRunsOf } from "../registry/runs";
import { answer, type Handler, type Log, type Routes } from "../serve";
import { isActiveAdministrator } from "../activity/access";
import { USER } from "../store/folders";
import { sessionStandsByDigest } from "../store/sessions";
import { allBindings, shownRunSecrets, versionsOfSecret } from "./bindings";
import {
  DECLARED_NAME,
  isReservedSecretName,
  requireVault,
  SECRET_NAME,
  VAULT_KIND,
  VAULT_READ,
  VAULT_SECRET,
  VAULT_VERSION,
  VAULT_WRITE,
  VERSIONS_AT_MOST,
} from "./places";
import { RevealRate } from "./rate";
import { VaultRefusal } from "./refusal";
import { isValidDescription, isValidValue, sealVault, unsealVault } from "./seal";

const PROOF = ["current", "code", "proof"] as const;
const VERSION_PARAM = /^[1-9]\d{0,9}$/;

export interface VaultRoutesAt {
  kernel: Kernel;
  key: Uint8Array;
  askerOf: AskerOf;
  guard: Guard;
  proof: (req: Request, user: Id, body: JsonObject) => Promise<void>;
  plainHttp?: (req: Request) => boolean;
  log?: Log;
  now?: () => number;
  revealRate?: RevealRate;
}

/**
 * VT3: a member of the administrators and nobody else; with a token, an unbound administrator
 * token naming `permission` (`vault.read` or `vault.write`), never an app token or the guest.
 */
export async function requireVaultAdmin(kernel: KernelReader, asker: Asker, permission: typeof VAULT_READ | typeof VAULT_WRITE): Promise<void> {
  const whole =
    asker.how === "session" ||
    (asker.how === "token" && asker.scope !== undefined && asker.scope.atoms === null && asker.scope.permissions.includes(permission));
  if (!whole || !(await isActiveAdministrator(kernel, asker))) {
    throw new AtomError("permission.denied", permission);
  }
}

/** H14, H15: `?limit=` and `?after=` pagination for `GET /api/v1/vault`. */
function pageOf(req: Request): PageRequest {
  const query = new URL(req.url).searchParams;
  const page: PageRequest = {};
  const limit = query.get("limit");
  const after = query.get("after");
  if (limit !== null) page.limit = /^\d{1,9}$/.test(limit) ? Number(limit) : Number.NaN;
  if (after !== null) page.after = after;
  return page;
}

/** Reads an optional JSON body on `DELETE` (tokens may omit body; sessions without proof fail with `sign_in.again`). */
async function deleteBodyOf(req: Request): Promise<JsonObject> {
  const contentType = req.headers.get("content-type");
  if (contentType === null) {
    // Reject non-empty body sent without Content-Type.
    const length = req.headers.get("content-length");
    if (length !== null && Number(length) > 0) throw new AtomError("input.invalid", "Content-Type: application/json");
    if (req.body !== null) {
      const reader = req.body.getReader();
      try {
        while (true) {
          const chunk = await readBodyStep(reader);
          if (chunk.done) break;
          if (chunk.value.byteLength > 0) {
            await reader.cancel().catch(() => undefined);
            throw new AtomError("input.invalid", "Content-Type: application/json");
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    return {};
  }
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  onlyKeys(body, [...PROOF]);
  return body;
}

function listSecrets(at: VaultRoutesAt): Handler {
  return async req => {
    const asker = await at.askerOf(req);
    return await at.kernel.reading(async tx => {
      // VT3: who asks is asked first, before query parameters or store contents.
      await requireVaultAdmin(tx, asker, VAULT_READ);
      const vault = await requireVault(tx);
      const page = await tx.children(vault.id, pageOf(req));
      const secretAtoms = page.atoms.filter(atom => atom.type === VAULT_SECRET);
      const onlySecrets = new Set(secretAtoms.map(atom => atom.id));
      const bindingsBySecret = onlySecrets.size > 0 ? await allBindings(tx, { onlySecrets }) : new Map();
      // VT15: resolve `revealed_by` user names inside the same read snapshot, cached per request.
      const userNameCache = new Map<Id, string | null>();
      const resolveUserName = async (id: Id): Promise<string | null> => {
        if (userNameCache.has(id)) return userNameCache.get(id)!;
        const place = await tx.place(id);
        const name = place !== null && place.type === USER ? place.name : null;
        userNameCache.set(id, name);
        return name;
      };

      const secrets = [];
      for (const secret of secretAtoms) {
        const versions = [];
        for (const { atom, version } of (await versionsOfSecret(tx, secret.id)).reverse()) {
          const revealedAt = typeof atom.doc.revealed_at === "string" ? atom.doc.revealed_at : null;
          const revealedById = typeof atom.doc.revealed_by === "string" ? atom.doc.revealed_by : null;
          const revealCount =
            typeof atom.doc.reveal_count === "number" && Number.isSafeInteger(atom.doc.reveal_count) && atom.doc.reveal_count >= 0
              ? atom.doc.reveal_count
              : revealedAt !== null
                ? 1
                : 0;
          versions.push({
            version,
            created_at: atom.created_at,
            created_by: atom.created_by,
            revealed_at: revealedAt,
            revealed_by:
              revealedAt !== null && revealedById !== null
                ? { id: revealedById, name: await resolveUserName(revealedById) }
                : null,
            reveal_count: revealCount,
          });
        }
        const bindings = bindingsBySecret.get(secret.id) ?? [];
        secrets.push({
          name: secret.name,
          description: typeof secret.doc.description === "string" ? secret.doc.description : "",
          kind: typeof secret.doc.kind === "string" ? secret.doc.kind : VAULT_KIND,
          current: versions[0]?.version ?? null,
          versions,
          bindings,
        });
      }
      return answer({ secrets, next: page.next });
    });
  };
}

function putSecret(at: VaultRoutesAt): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    at.guard(req, asker);
    // VT3: who asks is asked first, before `:name` or body is read.
    await at.kernel.reading(async tx => {
      await requireVaultAdmin(tx, asker, VAULT_WRITE);
      await requireVault(tx);
    });
    const name = params.name ?? "";
    if (!SECRET_NAME.test(name) || isReservedSecretName(name)) {
      throw new AtomError("input.invalid", "invalid secret name");
    }
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, ["value", "description", ...PROOF]);
    if (!isValidValue(body.value)) {
      throw new AtomError("input.invalid", "value must be 1 to 32768 bytes of well-formed text");
    }
    if (body.description !== undefined && !isValidDescription(body.description)) {
      throw new AtomError("input.invalid", "description must be plain text of at most 200 characters");
    }
    const plainValue = body.value;
    const givenDescription = body.description;

    if (asker.how === "session") {
      await at.proof(req, asker.user, body);
    }

    return await changing(at.kernel, asker, async tx => {
      await requireVaultAdmin(tx, asker, VAULT_WRITE);
      const vault = await requireVault(tx);
      const existing = await tx.child(vault.id, name);

      if (existing === null) {
        const description = givenDescription ?? "";
        const secret = await tx.create(
          { parent_id: vault.id, doc: { name, type: VAULT_SECRET, description, kind: VAULT_KIND, next: 2 } },
          asker.user,
        );
        const sealed = sealVault(at.key, secret.id, 1, plainValue);
        const ver = await tx.create(
          { parent_id: secret.id, doc: { name: "1", type: VAULT_VERSION, version: 1, sealed } },
          asker.user,
        );
        return answer(
          {
            name,
            description,
            kind: VAULT_KIND,
            version: 1,
            created_at: ver.created_at,
            created_by: ver.created_by,
            holding_older: [],
          },
          201,
        );
      }

      if (existing.type !== VAULT_SECRET) {
        throw new AtomError("store.failed", "unexpected atom under vault");
      }

      const versions = await versionsOfSecret(tx, existing.id);
      const highest = versions.at(-1)?.version ?? 0;
      const storedNext =
        typeof existing.doc.next === "number" && Number.isSafeInteger(existing.doc.next) && existing.doc.next > highest
          ? existing.doc.next
          : highest + 1;
      const bindings = (await allBindings(tx, { onlySecrets: new Set([existing.id]) })).get(existing.id) ?? [];

      if (versions.length >= VERSIONS_AT_MOST) {
        const heldVersions = new Set<number>();
        for (const binding of bindings) {
          if (binding.bound_version !== null) heldVersions.add(binding.bound_version);
        }
        const evict = versions.find(v => !heldVersions.has(v.version));
        if (evict === undefined) {
          throw new VaultRefusal("vault.full", { secret: name });
        }
        await tx.remove(evict.atom.id);
      }

      const description =
        givenDescription !== undefined
          ? givenDescription
          : typeof existing.doc.description === "string"
            ? existing.doc.description
            : "";

      await tx.update(
        existing.id,
        { doc: { name, type: VAULT_SECRET, description, kind: VAULT_KIND, next: storedNext + 1 } },
        asker.user,
      );
      const sealed = sealVault(at.key, existing.id, storedNext, plainValue);
      const ver = await tx.create(
        { parent_id: existing.id, doc: { name: String(storedNext), type: VAULT_VERSION, version: storedNext, sealed } },
        asker.user,
      );

      const holdingOlder = bindings
        .filter(b => b.bound_version !== null && b.bound_version < storedNext)
        .map(b => ({
          entry: b.entry,
          entry_id: b.entry_id,
          version: b.version,
          name: b.name,
          bound_version: b.bound_version,
        }));

      return answer(
        {
          name,
          description,
          kind: VAULT_KIND,
          version: storedNext,
          created_at: ver.created_at,
          created_by: ver.created_by,
          holding_older: holdingOlder,
        },
        200,
      );
    });
  };
}

function deleteSecret(at: VaultRoutesAt): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    at.guard(req, asker);
    // VT3: who asks is asked first, before `:name` or body is read.
    await at.kernel.reading(async tx => {
      await requireVaultAdmin(tx, asker, VAULT_WRITE);
      await requireVault(tx);
    });
    const name = params.name ?? "";
    if (!SECRET_NAME.test(name) || isReservedSecretName(name)) {
      throw new AtomError("input.invalid", "invalid secret name");
    }
    const body = await deleteBodyOf(req);
    if (asker.how === "session") {
      await at.proof(req, asker.user, body);
    }

    return await changing(at.kernel, asker, async tx => {
      await requireVaultAdmin(tx, asker, VAULT_WRITE);
      const vault = await requireVault(tx);
      const secret = await tx.child(vault.id, name);
      if (secret === null || secret.type !== VAULT_SECRET) {
        throw new AtomError("atom.not_found");
      }
      const bindings = (await allBindings(tx, { onlySecrets: new Set([secret.id]), stopAfterFirst: true })).get(secret.id) ?? [];
      if (bindings.length > 0) {
        // VT5: say the secret, never who binds it.
        throw new VaultRefusal("vault.bound", { secret: name });
      }
      await tx.remove(secret.id);
      return answer({ removed: name });
    });
  };
}

function deleteSecretVersion(at: VaultRoutesAt): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    at.guard(req, asker);
    // VT3: who asks is asked first, before `:name`, `:n`, or body is read.
    await at.kernel.reading(async tx => {
      await requireVaultAdmin(tx, asker, VAULT_WRITE);
      await requireVault(tx);
    });
    const name = params.name ?? "";
    const n = params.n ?? "";
    if (!SECRET_NAME.test(name) || isReservedSecretName(name) || !VERSION_PARAM.test(n)) {
      throw new AtomError("input.invalid", "invalid secret name or version");
    }
    const versionNum = Number(n);
    const body = await deleteBodyOf(req);
    if (asker.how === "session") {
      await at.proof(req, asker.user, body);
    }

    return await changing(at.kernel, asker, async tx => {
      await requireVaultAdmin(tx, asker, VAULT_WRITE);
      const vault = await requireVault(tx);
      const secret = await tx.child(vault.id, name);
      if (secret === null || secret.type !== VAULT_SECRET) {
        throw new AtomError("atom.not_found");
      }
      const verAtom = await tx.child(secret.id, String(versionNum));
      if (verAtom === null || verAtom.type !== VAULT_VERSION) {
        throw new AtomError("atom.not_found");
      }
      const versions = await versionsOfSecret(tx, secret.id);
      const current = versions.at(-1)?.version ?? versionNum;
      const bindings = (await allBindings(tx, { onlySecrets: new Set([secret.id]) })).get(secret.id) ?? [];

      // VT3: removing a secret's only version removes the secret, and is refused while bound.
      if (versions.length <= 1) {
        if (bindings.length > 0) {
          throw new VaultRefusal("vault.bound", { secret: name });
        }
        await tx.remove(secret.id);
        return answer({ removed: name, version: versionNum, secret_removed: true });
      }

      // VT5: a version held by a pinned binding cannot be removed.
      if (bindings.some(b => b.bound_version === versionNum)) {
        throw new VaultRefusal("vault.bound", { secret: name });
      }

      // VT3: removing the current version while an unpinned binding follows it is refused.
      if (versionNum === current && bindings.some(b => b.bound_version === null)) {
        throw new VaultRefusal("vault.bound", { secret: name });
      }

      await tx.remove(verAtom.id);
      return answer({ removed: name, version: versionNum, secret_removed: false });
    });
  };
}

function revealSecret(at: VaultRoutesAt, rate: RevealRate): Handler {
  const clock = at.now ?? (() => Date.now());
  return async (req, params) => {
    // VT14 (1) Origin: null is blocked before auth in serve.ts (`VAULT_PATH`, W13).
    // VT14 (2) Refuse non-loopback plain HTTP before askerOf (A43).
    if (at.plainHttp?.(req)) {
      throw new AtomError("sign_in.way_off");
    }
    // VT14 (3) Session-only (A8, A34, W10): invalid/ended bearer fails token.unknown/token.ended inside askerOf;
    // valid bearer tokens (even admin vault.read/vault.write) and guest fail with 401 session.unknown.
    const asker = await at.askerOf(req);
    if (asker.how !== "session") {
      throw new AtomError("session.unknown");
    }
    // VT14 (4) CSRF guard (W11).
    at.guard(req, asker);
    // VT14 (5) Active administrator + vault folder before reading :name, :n, rate limit, or body.
    await at.kernel.reading(async tx => {
      if (!(await isActiveAdministrator(tx, asker))) {
        throw new AtomError("permission.denied", VAULT_READ);
      }
      await requireVault(tx);
    });
    // VT14 (6) Validate :name, :n, Content-Type: application/json, W9 64 KiB body limit, and proof keys only.
    const name = params.name ?? "";
    const n = params.n ?? "";
    if (!SECRET_NAME.test(name) || isReservedSecretName(name) || !VERSION_PARAM.test(n)) {
      throw new AtomError("input.invalid", "invalid secret name or version");
    }
    const versionNum = Number(n);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    onlyKeys(body, [...PROOF]);

    // VT14 (7), VT16: reserve an in-flight slot before spending A27 proof; released on any pre-commit failure.
    const slot = rate.reserve(asker.user);
    try {
      // VT14 (8) Fresh A27 proof (never cached across reveals).
      await at.proof(req, asker.user, body);

      // VT14 (9), VT15: single BEGIN IMMEDIATE transaction directly (NOT changing(), so serve.ts
      // emits Set-Cookie clear on session.ended and Retry-After + wait on vault.too_many).
      const revealed = await at.kernel.transaction(async tx => {
        // Wall-clock session standing check (matches makeSession), fail closed if session digest missing.
        if (asker.session === undefined || !(await sessionStandsByDigest(tx, asker.session))) {
          throw new AtomError("session.ended");
        }
        if (!(await isActiveAdministrator(tx, asker))) {
          throw new AtomError("permission.denied", VAULT_READ);
        }
        const vault = await requireVault(tx);
        // VT16: commit rate-limit slot before existence/unseal checks so 404/410 count toward 10/min.
        slot.commit();

        const secret = await tx.child(vault.id, name);
        if (secret === null || secret.type !== VAULT_SECRET) {
          throw new AtomError("atom.not_found");
        }
        const verAtom = await tx.child(secret.id, String(versionNum));
        if (verAtom === null || verAtom.type !== VAULT_VERSION) {
          throw new AtomError("atom.not_found");
        }
        const sealed = typeof verAtom.doc.sealed === "string" ? verAtom.doc.sealed : "";
        const value = unsealVault(at.key, secret.id, versionNum, sealed);
        if (value === null) {
          throw new AtomError("vault.gone");
        }

        const revealedAt = new Date(clock()).toISOString();
        const prevCount =
          typeof verAtom.doc.reveal_count === "number" && Number.isSafeInteger(verAtom.doc.reveal_count) && verAtom.doc.reveal_count >= 0
            ? verAtom.doc.reveal_count
            : typeof verAtom.doc.revealed_at === "string"
              ? 1
              : 0;
        const revealCount = prevCount + 1;

        await tx.update(
          verAtom.id,
          {
            doc: {
              ...verAtom.doc,
              revealed_at: revealedAt,
              revealed_by: asker.user,
              reveal_count: revealCount,
            },
          },
          asker.user,
        );

        const place = await tx.place(asker.user);
        const byName = place !== null && place.type === USER ? place.name : null;

        return {
          value,
          revealed_at: revealedAt,
          revealed_by: { id: asker.user, name: byName },
          reveal_count: revealCount,
        };
      }, askedBy(asker));

      // VT14 (10), VT15: metadata-only log line after commit — never logs value, ciphertext, or proof.
      at.log?.info(`vault secret revealed: secret=${JSON.stringify(name)} version=${versionNum} by=${asker.user}`);
      return answer({
        name,
        version: versionNum,
        value: revealed.value,
        revealed_at: revealed.revealed_at,
        revealed_by: revealed.revealed_by,
        reveal_count: revealed.reveal_count,
      });
    } finally {
      slot.release();
    }
  };
}

const TARGETS_LIMIT = 200;
const TARGETS_SCAN_ENTRIES_AT_MOST = 2_000;
const SECRETS_SAID_MAX = 200;

/**
 * VT11: `GET /api/v1/vault/targets` — lists runnable, non-withdrawn registry package versions
 * that declare at least one valid secret name (`doc.secrets`), together with their current
 * `runs` (`file`, `flows`) and secret bindings, so the Vault shell can bind secrets directly.
 * Gated identically to `GET /api/v1/vault` (`requireVaultAdmin(VAULT_READ)`) plus `W3` `atom.get`
 * on each entry.
 */
function listTargets(at: VaultRoutesAt): Handler {
  return async req => {
    const asker = await at.askerOf(req);
    return await at.kernel.reading(async tx => {
      await requireVaultAdmin(tx, asker, VAULT_READ);
      await requireVault(tx);

      const registry = await tx.placeByUrn(REGISTRY);
      if (registry === null) return answer({ targets: [], truncated: false });

      const targets: JsonObject[] = [];
      let truncated = false;
      let scannedEntries = 0;

      // Walk scopes -> entries in H14 name order using doc-free `placesOfChildren` & `heldBy`.
      outer: for (let scopeAfter: string | undefined; ; ) {
        const scopes = await tx.placesOfChildren(registry.id, 100, scopeAfter, { order: "sort" });
        if (scopes.length === 0) break;
        for (const scope of scopes) {
          if (scope.type !== SCOPE) continue;
          for (let entryAfter: string | undefined; ; ) {
            const entries = await tx.placesOfChildren(scope.id, 100, entryAfter, { order: "sort" });
            if (entries.length === 0) break;
            for (const entry of entries) {
              if (scannedEntries >= TARGETS_SCAN_ENTRIES_AT_MOST) {
                truncated = true;
                break outer;
              }
              scannedEntries++;
              // W3: only include entries the administrator may read.
              if (!(await may(tx, asker, "atom.get", entry.id))) continue;
              const held = await heldBy(tx, entry.id);
              if (held.runs.size === 0) continue;
              for (const { name: versionName } of held.versions) {
                if (!held.runs.has(versionName) || held.withdrawn.has(versionName)) continue;
                const verAtom = await tx.child(entry.id, versionName);
                if (verAtom === null) continue;
                const rawDeclared = verAtom.doc.secrets;
                if (!Array.isArray(rawDeclared) || rawDeclared.length === 0) continue;
                const declared: string[] = [];
                const seen = new Set<string>();
                for (const item of rawDeclared) {
                  if (typeof item === "string" && DECLARED_NAME.test(item) && !seen.has(item)) {
                    seen.add(item);
                    declared.push(item);
                  }
                }
                if (declared.length === 0) continue;
                const runsInfo = (await registryRunsOf(tx, entry.id, versionName))?.runs ?? null;
                if (runsInfo === null) continue;

                if (targets.length >= TARGETS_LIMIT) {
                  truncated = true;
                  break outer;
                }

                const rawSaid = verAtom.doc.secretsSaid;
                const secretsSaid: Record<string, string> = {};
                if (typeof rawSaid === "object" && rawSaid !== null && !Array.isArray(rawSaid)) {
                  for (const name of declared) {
                    if (!Object.hasOwn(rawSaid, name)) continue;
                    const note = (rawSaid as Record<string, unknown>)[name];
                    if (typeof note !== "string") continue;
                    const trimmed = note.trim();
                    if (trimmed === "") continue;
                    const chars = [...trimmed];
                    secretsSaid[name] = chars.length > SECRETS_SAID_MAX ? chars.slice(0, SECRETS_SAID_MAX).join("") : trimmed;
                  }
                }
                const bound = await shownRunSecrets(tx, entry.id, versionName);
                targets.push({
                  scope: scope.name,
                  entry_name: entry.name,
                  entry: `${scope.name}/${entry.name}`,
                  entry_id: entry.id,
                  version: versionName,
                  file: runsInfo.file,
                  flows: [...runsInfo.flows],
                  declared,
                  secrets_said: secretsSaid,
                  secrets: (bound ?? {}) as unknown as JsonObject,
                });
              }
            }
            if (entries.length < 100) break;
            entryAfter = entries.at(-1)!.name;
          }
        }
        if (scopes.length < 100) break;
        scopeAfter = scopes.at(-1)!.name;
      }

      // Stable sorts keep `heldBy`'s newest-version-first order within each entry while computing each key once.
      sortByName(targets, t => String(t.entry_name));
      sortByName(targets, t => String(t.scope));

      return answer({ targets, truncated });
    });
  };
}

export function vaultRoutes(at: VaultRoutesAt): Routes {
  const rate = at.revealRate ?? new RevealRate(at.now);
  return {
    "/api/v1/vault": { GET: listSecrets(at) },
    "/api/v1/vault/targets": { GET: listTargets(at) },
    "/api/v1/vault/:name": { PUT: putSecret(at), DELETE: deleteSecret(at) },
    "/api/v1/vault/:name/versions/:n": { DELETE: deleteSecretVersion(at) },
    "/api/v1/vault/:name/versions/:n/reveal": { POST: revealSecret(at, rate) },
  };
}
