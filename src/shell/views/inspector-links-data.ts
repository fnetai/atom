// Pure types, constants, endpoint definitions, and shaping helpers for Inspector links (d6).

export type EdgeKind = "link" | "ref" | "trigger";
export type SlotKey = "links" | "backlinks" | "related";
export type SlotStatus = "idle" | "pending" | "ok" | "failed";

export interface OutgoingLinkRow {
  key: string;
  id: string;
  name: string;
  path: string[];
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
  links: SlotState<OutgoingLinkRow>;
  backlinks: SlotState<BacklinkRow>;
  related: SlotState<RelatedRow>;
}

export interface ExpandedState {
  atomId: string;
  links: boolean;
  backlinks: boolean;
  related: boolean;
}

export const SLOT_KEYS: readonly SlotKey[] = ["links", "backlinks", "related"];
export const PREVIEW_COUNT = 5;
export const SWITCH_DEBOUNCE_MS = 350;
export const REMOUNT_WINDOW_MS = 50;
export const LOADING_HINT_MS = 1_000;
export const REQUEST_TIMEOUT_MS = 10_000;
export const BACKLINKS_PREVIEW_LIMIT = 6;
export const BACKLINKS_ALL_LIMIT = 100;
export const RELATED_PREVIEW_LIMIT = 6;
export const RELATED_ALL_LIMIT = 50;

const RETRY_AFTER_MIN_MS = 50;
const RETRY_AFTER_DEFAULT_MS = 1_000;
const RETRY_AFTER_MAX_MS = 10_000;

const KIND_PRIORITY: Record<EdgeKind, number> = {
  link: 0,
  ref: 1,
  trigger: 2,
};

interface EndpointSpec {
  allAtOnce: boolean;
  buildUrl: (encodedId: string, full: boolean) => string;
  extract: (raw: unknown) => { items: unknown[]; more: boolean; catchingUp: boolean };
}

/** Single table describing all three relation endpoints so loading logic stays shared. */
export const LINK_ENDPOINTS: Record<SlotKey, EndpointSpec> = {
  links: {
    allAtOnce: true,
    buildUrl: encodedId => `/api/v1/atoms/${encodedId}/links`,
    extract: raw => {
      const data = raw as { links?: OutgoingLinkRow[]; more?: boolean; catching_up?: boolean };
      return {
        items: dedupeOutgoing(data.links ?? []),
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
    links: { ...b.links },
    backlinks: { ...b.backlinks },
    related: { ...b.related },
  };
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

function clampRetryMs(ms: number): number {
  if (!Number.isFinite(ms)) return RETRY_AFTER_DEFAULT_MS;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, Math.round(ms)));
}

/** Parses `Retry-After` (seconds or HTTP-date) with fallback to response body `wait` seconds. */
export function parseRetryAfterMs(header?: string | null, bodyWait?: unknown, nowMs = Date.now()): number {
  if (typeof header === "string" && header.trim() !== "") {
    const trimmed = header.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return clampRetryMs(Number(trimmed) * 1_000);
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) return clampRetryMs(parsedDate - nowMs);
  }
  if (typeof bodyWait === "number" && Number.isFinite(bodyWait) && bodyWait >= 0) {
    return clampRetryMs(bodyWait * 1_000);
  }
  return RETRY_AFTER_DEFAULT_MS;
}
