// SH5: what a version says it would be as an app: `doc.app`, `{ entry, opens, asks, icon? }`,
// written as the doc's `entries` are. Only its shape is asked when the version is published;
// whether its archive holds what it names is asked when it is let open atoms (SH6).

import type { JsonObject } from "../../../contract/model";
import { partsOf } from "../registry/files/paths";
import { AppRefusal } from "./refusal";

/** SH5: what an app may ask to do, and as many types as it may open. */
export const ASKS = ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"] as const;
export type Ask = (typeof ASKS)[number];
export const OPENS_AT_MOST = 64;
/** SH6: the longest icon, in bytes. */
export const ICON_BYTES = 256 * 1024;
/** What the archive lays its files under, which `entries` leave out. */
export const PACKAGE = "package/";

export interface AppSaid {
  entry: string;
  opens: string[];
  asks: Ask[];
  icon?: string;
}

const isList = (value: unknown, each: (item: unknown) => boolean, most: number): value is string[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= most && value.every(each) && new Set(value).size === value.length;
const isPath = (value: unknown): value is string => typeof value === "string" && partsOf(value, false) !== null;
const isTypeName = (value: unknown): boolean => typeof value === "string" && value.length > 0 && value.length <= 255;

/** SH5: `doc.app` as it is written, or nothing where the doc says none; anything else is refused by its field. */
export function appSaid(doc: JsonObject): AppSaid | null {
  if (doc.app === undefined) return null;
  const app = doc.app;
  if (typeof app !== "object" || app === null || Array.isArray(app)) throw new AppRefusal("app");
  const keys = Object.keys(app);
  if (!keys.every(key => key === "entry" || key === "opens" || key === "asks" || key === "icon")) throw new AppRefusal("app");
  const { entry, opens, asks, icon } = app as Record<string, unknown>;
  if (!isPath(entry)) throw new AppRefusal("app.entry");
  if (!isList(opens, isTypeName, OPENS_AT_MOST)) throw new AppRefusal("app.opens");
  if (!isList(asks, ask => (ASKS as readonly unknown[]).includes(ask), ASKS.length)) throw new AppRefusal("app.asks");
  if (icon !== undefined && !(isPath(icon) && /\.(svg|png)$/.test(icon))) throw new AppRefusal("app.icon");
  return { entry, opens, asks: asks as Ask[], ...(icon === undefined ? {} : { icon: icon as string }) };
}
