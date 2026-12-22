// SH7, SH12: the apps can be listed: all of them that the one who asks may get, or those that
// open an atom, in the order an atom is opened in them. And an app's icon, as a picture alone.

import { AtomError, type Atom } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import { readable, type AskerOf } from "../atoms";
import type { Unpacked } from "../gateway/unpacked";
import { answer, type Handler } from "../serve";
import { chainOf, typeNamed } from "../types/read";
import { choices } from "./consent";
import { manifestFor } from "./builtin";
import { allApps, appById, type App } from "./marks";
import { PACKAGE } from "./said";

/** SH7: an app as it is listed. */
function shown(app: App): Record<string, unknown> {
  return {
    id: app.mark.id,
    name: app.entry.name,
    scope: app.scope.name,
    version: app.version.name,
    opens: app.let.opens,
    grants: app.let.grants,
    icon: app.said.icon === undefined ? null : `/api/v1/apps/${app.mark.id}/icon`,
  };
}

/** T2: the atom's type and what it extends, nearest first. */
async function typesOf(kernel: KernelReader, atom: Atom): Promise<string[]> {
  const own = await typeNamed(kernel, atom.type);
  return own === null ? [atom.type] : (await chainOf(kernel, own)).map(def => def.atom.name);
}

/**
 * SH12, FL14: of the apps that open the atom's type or one it extends, the nearest type's first; among one type's, the
 * user's own choice (SH15), then the administrator's default, then the built-in default (FL14), then the one let first,
 * by the time of its mark and then by its id.
 */
export async function appsFor(kernel: KernelReader, apps: App[], atom: Atom, chosen: ReadonlyMap<string, string> = new Map()): Promise<App[]> {
  const ordered: App[] = [];
  for (const type of await typesOf(kernel, atom)) {
    const these = apps.filter(app => app.let.opens.includes(type) && !ordered.includes(app));
    these.sort((a, b) => rank(a, type) - rank(b, type) || a.mark.created_at.localeCompare(b.mark.created_at) || Buffer.compare(Buffer.from(a.mark.id), Buffer.from(b.mark.id)));
    ordered.push(...these);
  }
  return ordered;

  function rank(app: App, type: string): number {
    if (chosen.get(type) === app.mark.id) return 0;
    if (app.let.defaults.includes(type)) return app.let.builtin === true ? 2 : 1;
    return 3;
  }
}

/** SH7: who may get the entry may see its app. */
const gets = (kernel: KernelReader, asker: Asker, app: App): Promise<boolean> => may(kernel, asker, "atom.get", app.entry.id);

/** `GET /api/v1/apps`, and `?for=<atom id>`. */
export function listApps(kernel: Kernel, askerOf: AskerOf): Handler {
  return async req => {
    const asker = await askerOf(req);
    // SH7: to who has signed in.
    if (asker.how === "guest") throw new AtomError("session.unknown");
    const of = new URL(req.url).searchParams.get("for");
    const manifest = manifestFor(kernel);
    return await kernel.reading(async tx => {
      const apps: App[] = [];
      for (const app of await allApps(tx, manifest)) if (await gets(tx, asker, app)) apps.push(app);
      if (of === null) return answer({ apps: apps.map(shown) });
      // W3, W14: an atom that may not be got, one in a secret folder among them, is not there.
      const atom = await readable(tx, asker, await tx.get(of));
      if (atom === null) throw new AtomError("atom.not_found");
      return answer({ apps: (await appsFor(tx, apps, atom, await choices(tx, asker.user))).map(shown) });
    });
  };
}

/** `GET /api/v1/apps/<id>/icon`: the picture, with its type, never as a page (SH3, SH7). */
export function appIcon(kernel: Kernel, askerOf: AskerOf, unpacked: Unpacked): Handler {
  return async (req, params) => {
    const asker = await askerOf(req);
    const manifest = manifestFor(kernel);
    const app = await kernel.reading(async tx => {
      const found = await appById(tx, params.id!, manifest);
      return found !== null && (await gets(tx, asker, found)) && found.said.icon !== undefined ? found : null;
    });
    if (app === null) throw new AtomError("atom.not_found");
    const digest = ((app.version.doc.files ?? {}) as Record<string, { digest?: unknown }>).build?.digest;
    if (typeof digest !== "string") throw new AtomError("atom.not_found");
    const opened = await unpacked.of(digest, app.scope.name);
    const place = opened.files.get(PACKAGE + app.said.icon);
    if (place === undefined) throw new AtomError("atom.not_found");
    const svg = app.said.icon!.endsWith(".svg");
    return new Response(opened.part(place), {
      headers: {
        "Content-Type": svg ? "image/svg+xml" : "image/png",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        "Cache-Control": "private, max-age=3600",
      },
    });
  };
}
