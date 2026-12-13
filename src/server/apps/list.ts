// SH7, SH12: the apps can be listed: all of them that the one who asks may get, or those that
// open an atom, in the order an atom is opened in them. And an app's icon, as a picture alone.

import { AtomError, type Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import { readable, type AskerOf } from "../atoms";
import type { Unpacked } from "../gateway/unpacked";
import { answer, type Handler } from "../serve";
import { chainOf, typeNamed } from "../types/read";
import { choices } from "./consent";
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
function typesOf(kernel: Kernel, atom: Atom): string[] {
  const own = typeNamed(kernel, atom.type);
  return own === null ? [atom.type] : chainOf(kernel, own).map(def => def.atom.name);
}

/**
 * SH12: of the apps that open the atom's type or one it extends, the nearest type's first; among one type's, the
 * user's own choice (SH15), then the administrator's, then the one let first, by the time of its mark and then by its id.
 */
export function appsFor(kernel: Kernel, apps: App[], atom: Atom, chosen: ReadonlyMap<string, string> = new Map()): App[] {
  const ordered: App[] = [];
  for (const type of typesOf(kernel, atom)) {
    const these = apps.filter(app => app.let.opens.includes(type) && !ordered.includes(app));
    these.sort((a, b) => rank(a, type) - rank(b, type) || a.mark.created_at.localeCompare(b.mark.created_at) || Buffer.compare(Buffer.from(a.mark.id), Buffer.from(b.mark.id)));
    ordered.push(...these);
  }
  return ordered;

  function rank(app: App, type: string): number {
    if (chosen.get(type) === app.mark.id) return 0;
    return app.let.defaults.includes(type) ? 1 : 2;
  }
}

/** SH7: who may get the entry may see its app. */
const gets = (kernel: Kernel, asker: Asker, app: App): boolean => may(kernel, asker, "atom.get", app.entry.id);

/** `GET /api/v1/apps`, and `?for=<atom id>`. */
export function listApps(kernel: Kernel, askerOf: AskerOf): Handler {
  return req => {
    const asker = askerOf(req);
    // SH7: to who has signed in.
    if (asker.how === "guest") throw new AtomError("session.unknown");
    const of = new URL(req.url).searchParams.get("for");
    return kernel.reading(() => {
      const apps = allApps(kernel).filter(app => gets(kernel, asker, app));
      if (of === null) return answer({ apps: apps.map(shown) });
      // W3, W14: an atom that may not be got, one in a secret folder among them, is not there.
      const atom = readable(kernel, asker, kernel.get(of));
      if (atom === null) throw new AtomError("atom.not_found");
      return answer({ apps: appsFor(kernel, apps, atom, choices(kernel, asker.user)).map(shown) });
    });
  };
}

/** `GET /api/v1/apps/<id>/icon`: the picture, with its type, never as a page (SH3, SH7). */
export function appIcon(kernel: Kernel, askerOf: AskerOf, unpacked: Unpacked): Handler {
  return async (req, params) => {
    const asker = askerOf(req);
    const app = kernel.reading(() => {
      const found = appById(kernel, params.id!);
      return found !== null && gets(kernel, asker, found) && found.said.icon !== undefined ? found : null;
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
