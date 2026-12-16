// VT1 to VT4, VT9, VT12, VT13: the vault's HTTP routes.
// - `GET /api/v1/vault`
// - `PUT /api/v1/vault/:name`
// - `DELETE /api/v1/vault/:name`
// - `DELETE /api/v1/vault/:name/versions/:n`
//
// Authorization is always checked BEFORE reading `:name`, `:n`, query parameters, or body,
// so no unauthorized caller learns whether a name exists or is valid. No secret value or
// ciphertext is ever echoed, logged, or returned.

import { AtomError, type Id, type JsonObject, type PageRequest } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, changing, OTHER_BODY_LIMIT, type Guard } from "../changes";
import { onlyKeys } from "../registry/asked";
import { answer, type Handler, type Routes } from "../serve";
import { isActiveAdministrator } from "../activity/access";
import { allBindings, versionsOfSecret } from "./bindings";
import {
  requireVault,
  SECRET_NAME,
  VAULT_KIND,
  VAULT_READ,
  VAULT_SECRET,
  VAULT_VERSION,
  VAULT_WRITE,
  VERSIONS_AT_MOST,
} from "./places";
import { VaultRefusal } from "./refusal";
import { isValidDescription, isValidValue, sealVault } from "./seal";

const PROOF = ["current", "code", "proof"] as const;
const VERSION_PARAM = /^[1-9]\d{0,9}$/;

export interface VaultRoutesAt {
  kernel: Kernel;
  key: Uint8Array;
  askerOf: AskerOf;
  guard: Guard;
  proof: (req: Request, user: Id, body: JsonObject) => Promise<void>;
}

/**
 * VT3: a member of the administrators and nobody else; with a token, an unbound administrator
 * token naming `permission` (`vault.read` or `vault.write`), never an app token or the guest.
 */
export function requireVaultAdmin(kernel: Kernel, asker: Asker, permission: typeof VAULT_READ | typeof VAULT_WRITE): void {
  const whole =
    asker.how === "session" ||
    (asker.how === "token" && asker.scope !== undefined && asker.scope.atoms === null && asker.scope.permissions.includes(permission));
  if (!whole || !isActiveAdministrator(kernel, asker.user)) {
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
          const chunk = await reader.read();
          if (chunk.done) break;
          if (chunk.value.byteLength > 0) {
            await reader.cancel();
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
  return req => {
    const asker = at.askerOf(req);
    return at.kernel.reading(() => {
      // VT3: who asks is asked first, before query parameters or store contents.
      requireVaultAdmin(at.kernel, asker, VAULT_READ);
      const vault = requireVault(at.kernel);
      const page = at.kernel.children(vault.id, pageOf(req));
      const secretAtoms = page.atoms.filter(atom => atom.type === VAULT_SECRET);
      const onlySecrets = new Set(secretAtoms.map(atom => atom.id));
      const bindingsBySecret = onlySecrets.size > 0 ? allBindings(at.kernel, { onlySecrets }) : new Map();

      const secrets = secretAtoms.map(secret => {
          const versions = versionsOfSecret(at.kernel, secret.id)
            .reverse()
            .map(({ atom, version }) => ({
              version,
              created_at: atom.created_at,
              created_by: atom.created_by,
            }));
          const bindings = bindingsBySecret.get(secret.id) ?? [];
          return {
            name: secret.name,
            description: typeof secret.doc.description === "string" ? secret.doc.description : "",
            kind: typeof secret.doc.kind === "string" ? secret.doc.kind : VAULT_KIND,
            current: versions[0]?.version ?? null,
            versions,
            bindings,
          };
        });
      return answer({ secrets, next: page.next });
    });
  };
}

function putSecret(at: VaultRoutesAt): Handler {
  return async (req, params) => {
    const asker = at.askerOf(req);
    at.guard(req, asker);
    // VT3: who asks is asked first, before `:name` or body is read.
    at.kernel.reading(() => {
      requireVaultAdmin(at.kernel, asker, VAULT_WRITE);
      requireVault(at.kernel);
    });
    const name = params.name ?? "";
    if (!SECRET_NAME.test(name)) {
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

    return changing(at.kernel, asker, () => {
      requireVaultAdmin(at.kernel, asker, VAULT_WRITE);
      const vault = requireVault(at.kernel);
      const existing = at.kernel.child(vault.id, name);

      if (existing === null) {
        const description = givenDescription ?? "";
        const secret = at.kernel.create(
          { parent_id: vault.id, doc: { name, type: VAULT_SECRET, description, kind: VAULT_KIND, next: 2 } },
          asker.user,
        );
        const sealed = sealVault(at.key, secret.id, 1, plainValue);
        const ver = at.kernel.create(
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

      const versions = versionsOfSecret(at.kernel, existing.id);
      const highest = versions.at(-1)?.version ?? 0;
      const storedNext =
        typeof existing.doc.next === "number" && Number.isSafeInteger(existing.doc.next) && existing.doc.next > highest
          ? existing.doc.next
          : highest + 1;
      const bindings = allBindings(at.kernel, { onlySecrets: new Set([existing.id]) }).get(existing.id) ?? [];

      if (versions.length >= VERSIONS_AT_MOST) {
        const heldVersions = new Set<number>();
        for (const binding of bindings) {
          if (binding.bound_version !== null) heldVersions.add(binding.bound_version);
        }
        const evict = versions.find(v => !heldVersions.has(v.version));
        if (evict === undefined) {
          throw new VaultRefusal("vault.full", { secret: name });
        }
        at.kernel.remove(evict.atom.id);
      }

      const description =
        givenDescription !== undefined
          ? givenDescription
          : typeof existing.doc.description === "string"
            ? existing.doc.description
            : "";

      at.kernel.update(
        existing.id,
        { doc: { name, type: VAULT_SECRET, description, kind: VAULT_KIND, next: storedNext + 1 } },
        asker.user,
      );
      const sealed = sealVault(at.key, existing.id, storedNext, plainValue);
      const ver = at.kernel.create(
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
    const asker = at.askerOf(req);
    at.guard(req, asker);
    // VT3: who asks is asked first, before `:name` or body is read.
    at.kernel.reading(() => {
      requireVaultAdmin(at.kernel, asker, VAULT_WRITE);
      requireVault(at.kernel);
    });
    const name = params.name ?? "";
    if (!SECRET_NAME.test(name)) {
      throw new AtomError("input.invalid", "invalid secret name");
    }
    const body = await deleteBodyOf(req);
    if (asker.how === "session") {
      await at.proof(req, asker.user, body);
    }

    return changing(at.kernel, asker, () => {
      requireVaultAdmin(at.kernel, asker, VAULT_WRITE);
      const vault = requireVault(at.kernel);
      const secret = at.kernel.child(vault.id, name);
      if (secret === null || secret.type !== VAULT_SECRET) {
        throw new AtomError("atom.not_found");
      }
      const bindings = allBindings(at.kernel, { onlySecrets: new Set([secret.id]), stopAfterFirst: true }).get(secret.id) ?? [];
      if (bindings.length > 0) {
        // VT5: say the secret, never who binds it.
        throw new VaultRefusal("vault.bound", { secret: name });
      }
      at.kernel.remove(secret.id);
      return answer({ removed: name });
    });
  };
}

function deleteSecretVersion(at: VaultRoutesAt): Handler {
  return async (req, params) => {
    const asker = at.askerOf(req);
    at.guard(req, asker);
    // VT3: who asks is asked first, before `:name`, `:n`, or body is read.
    at.kernel.reading(() => {
      requireVaultAdmin(at.kernel, asker, VAULT_WRITE);
      requireVault(at.kernel);
    });
    const name = params.name ?? "";
    const n = params.n ?? "";
    if (!SECRET_NAME.test(name) || !VERSION_PARAM.test(n)) {
      throw new AtomError("input.invalid", "invalid secret name or version");
    }
    const versionNum = Number(n);
    const body = await deleteBodyOf(req);
    if (asker.how === "session") {
      await at.proof(req, asker.user, body);
    }

    return changing(at.kernel, asker, () => {
      requireVaultAdmin(at.kernel, asker, VAULT_WRITE);
      const vault = requireVault(at.kernel);
      const secret = at.kernel.child(vault.id, name);
      if (secret === null || secret.type !== VAULT_SECRET) {
        throw new AtomError("atom.not_found");
      }
      const verAtom = at.kernel.child(secret.id, String(versionNum));
      if (verAtom === null || verAtom.type !== VAULT_VERSION) {
        throw new AtomError("atom.not_found");
      }
      const versions = versionsOfSecret(at.kernel, secret.id);
      const current = versions.at(-1)?.version ?? versionNum;
      const bindings = allBindings(at.kernel, { onlySecrets: new Set([secret.id]) }).get(secret.id) ?? [];

      // VT3: removing a secret's only version removes the secret, and is refused while bound.
      if (versions.length <= 1) {
        if (bindings.length > 0) {
          throw new VaultRefusal("vault.bound", { secret: name });
        }
        at.kernel.remove(secret.id);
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

      at.kernel.remove(verAtom.id);
      return answer({ removed: name, version: versionNum, secret_removed: false });
    });
  };
}

export function vaultRoutes(at: VaultRoutesAt): Routes {
  return {
    "/api/v1/vault": { GET: listSecrets(at) },
    "/api/v1/vault/:name": { PUT: putSecret(at), DELETE: deleteSecret(at) },
    "/api/v1/vault/:name/versions/:n": { DELETE: deleteSecretVersion(at) },
  };
}
