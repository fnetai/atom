// Pure types, constants, endpoint definitions, and shaping helpers for Inspector links (d6).

export type EdgeKind = "link" | "ref" | "trigger" | "quote" | "supersedes";
export type SlotKey = "replacedBy" | "links" | "backlinks" | "related";
export type LinksSectionKey = SlotKey | "takesPlaceOf";
export type SlotStatus = "idle" | "pending" | "ok" | "failed";

export interface OutgoingLinkRow {
  key: string;
  id: string;
  name: string;
  path: string[];
  names?: string[];
  kind: EdgeKind;
}

export interface BacklinkRow {
  id: string;
  name: string;
  path: string[];
  names: string[];
  kind: EdgeKind;
  updated_at: string;
}

export interface RelatedRow {
  id: string;
  name: string;
  path: string[];
  names: string[];
  why: string;
  tag?: string;
  via?: { id: string; name: string; why: string };
}

export interface SlotState<T> {
  status: SlotStatus;
  hasLoaded: boolean;
  items: T[];
  more: boolean;
  catchingUp: boolean;
  loadedAll: boolean;
  expandFailed: boolean;
  expandPending: boolean;
}

export interface LinksBatchState {
  atomId: string;
  committed: boolean;
  loadingHint: boolean;
  replacedBy: SlotState<BacklinkRow>;
  links: SlotState<OutgoingLinkRow>;
  backlinks: SlotState<BacklinkRow>;
  related: SlotState<RelatedRow>;
}

export interface ExpandedState {
  atomId: string;
  replacedBy: boolean;
  takesPlaceOf: boolean;
  links: boolean;
  backlinks: boolean;
  related: boolean;
}

export const SLOT_KEYS: readonly SlotKey[] = ["replacedBy", "links", "backlinks", "related"];
export const PREVIEW_COUNT = 5;
export const SWITCH_DEBOUNCE_MS = 350;
export const LOADING_HINT_MS = 1_000;
export const REQUEST_TIMEOUT_MS = 10_000;
export const BACKLINKS_PREVIEW_LIMIT = 6;
export const BACKLINKS_ALL_LIMIT = 100;
export const RELATED_PREVIEW_LIMIT = 6;
export const RELATED_ALL_LIMIT = 50;

const KIND_PRIORITY: Record<EdgeKind, number> = {
  link: 0,
  quote: 1,
  ref: 2,
  trigger: 3,
  supersedes: 4,
};

interface EndpointSpec {
  allAtOnce: boolean;
  buildUrl: (encodedId: string, full: boolean) => string;
  extract: (raw: unknown) => { items: unknown[]; more: boolean; catchingUp: boolean };
}

/** Single table describing all four relation endpoints so loading logic stays shared. */
export const LINK_ENDPOINTS: Record<SlotKey, EndpointSpec> = {
  replacedBy: {
    allAtOnce: false,
    buildUrl: (encodedId, full) =>
      `/api/v1/atoms/${encodedId}/backlinks?kind=supersedes&limit=${full ? BACKLINKS_ALL_LIMIT : BACKLINKS_PREVIEW_LIMIT}`,
    extract: raw => {
      const data = raw as { backlinks?: BacklinkRow[]; more?: boolean; catching_up?: boolean };
      return {
        items: data.backlinks ?? [],
        more: Boolean(data.more),
        catchingUp: Boolean(data.catching_up),
      };
    },
  },
  links: {
    allAtOnce: true,
    buildUrl: encodedId => `/api/v1/atoms/${encodedId}/links`,
    extract: raw => {
      const data = raw as { links?: OutgoingLinkRow[]; more?: boolean; catching_up?: boolean };
      return {
        items: data.links ?? [],
        more: Boolean(data.more),
        catchingUp: Boolean(data.catching_up),
      };
    },
  },
  backlinks: {
    allAtOnce: false,
    buildUrl: (encodedId, full) =>
      `/api/v1/atoms/${encodedId}/backlinks?limit=${full ? BACKLINKS_ALL_LIMIT : BACKLINKS_PREVIEW_LIMIT}`,
    extract: raw => {
      const data = raw as { backlinks?: BacklinkRow[]; more?: boolean; catching_up?: boolean };
      return {
        items: data.backlinks ?? [],
        more: Boolean(data.more),
        catchingUp: Boolean(data.catching_up),
      };
    },
  },
  related: {
    allAtOnce: false,
    buildUrl: (encodedId, full) =>
      `/api/v1/atoms/${encodedId}/related?beyond=true&limit=${full ? RELATED_ALL_LIMIT : RELATED_PREVIEW_LIMIT}`,
    extract: raw => {
      const data = raw as { related?: RelatedRow[]; more?: boolean; catching_up?: boolean };
      return {
        items: data.related ?? [],
        more: Boolean(data.more),
        catchingUp: Boolean(data.catching_up),
      };
    },
  },
};

export function emptySlot<T>(): SlotState<T> {
  return {
    status: "idle",
    hasLoaded: false,
    items: [],
    more: false,
    catchingUp: false,
    loadedAll: false,
    expandFailed: false,
    expandPending: false,
  };
}

export function emptyBatch(atomId: string): LinksBatchState {
  return {
    atomId,
    committed: false,
    loadingHint: false,
    replacedBy: emptySlot<BacklinkRow>(),
    links: emptySlot<OutgoingLinkRow>(),
    backlinks: emptySlot<BacklinkRow>(),
    related: emptySlot<RelatedRow>(),
  };
}

export function cloneBatch(b: LinksBatchState): LinksBatchState {
  return {
    atomId: b.atomId,
    committed: b.committed,
    loadingHint: b.loadingHint,
    replacedBy: { ...b.replacedBy },
    links: { ...b.links },
    backlinks: { ...b.backlinks },
    related: { ...b.related },
  };
}

/**
 * Splits outgoing link rows into `Takes the place of` (`supersedes`, deduplicated by `id`),
 * `Links to` (deduplicated with `link > quote > ref > trigger`, omitting any note already in
 * `Takes the place of`), and a key-indexed map for linking head `supersedes` values.
 */
export function splitOutgoingLinks(rows: readonly OutgoingLinkRow[]): {
  takesPlaceOf: OutgoingLinkRow[];
  linksTo: OutgoingLinkRow[];
  supersedesByKey: Map<string, OutgoingLinkRow>;
} {
  const takesPlaceOf: OutgoingLinkRow[] = [];
  const takesIds = new Set<string>();
  const supersedesByKey = new Map<string, OutgoingLinkRow>();
  for (const row of rows) {
    if (row.kind !== "supersedes") continue;
    if (row.key !== "" && !supersedesByKey.has(row.key)) supersedesByKey.set(row.key, row);
    if (!takesIds.has(row.id)) {
      takesIds.add(row.id);
      takesPlaceOf.push(row);
    }
  }
  const linksTo = dedupeOutgoing(rows.filter(r => r.kind !== "supersedes" && !takesIds.has(r.id)));
  return { takesPlaceOf, linksTo, supersedesByKey };
}

export function dedupeOutgoing(rows: readonly OutgoingLinkRow[]): OutgoingLinkRow[] {
  const bestById = new Map<string, { row: OutgoingLinkRow; index: number }>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const prev = bestById.get(row.id);
    if (prev === undefined) {
      bestById.set(row.id, { row, index: i });
    } else if (KIND_PRIORITY[row.kind] < KIND_PRIORITY[prev.row.kind]) {
      bestById.set(row.id, { row, index: prev.index });
    }
  }
  return [...bestById.values()].sort((a, b) => a.index - b.index).map(entry => entry.row);
}

export function duplicateNames(rows: readonly { name: string }[]): Set<string> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  const dupes = new Set<string>();
  for (const [name, count] of counts) {
    if (count > 1) dupes.add(name);
  }
  return dupes;
}

export function parentNameOf(names: readonly string[]): string | null {
  const parent = names.at(-2);
  return typeof parent === "string" && parent !== "" ? parent : null;
}
