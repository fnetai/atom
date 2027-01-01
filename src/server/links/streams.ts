// GR4, GR5 (d5): single merged, index-only keyset stream over `atom_edge_ix_to` per kind,
// shared by `backlinks.ts` and `related.ts` (both step 1 and step 2 bridges).

import type { Id } from "../../../contract/model";
import type { EdgeKind } from "../../kernel/edges";
import type { KernelReader } from "../../kernel/kernel";
import { KIND_RANK, linkBounds } from "./visible";

export interface IncomingRow {
  id: Id;
  kind: EdgeKind;
}

export interface IncomingStreams {
  nextBatch: (maxItems: number) => Promise<{ items: IncomingRow[]; hasMore: boolean }>;
  hasMore: () => boolean;
}

interface KindStream {
  kind: EdgeKind;
  after: string;
  buf: Id[];
  pos: number;
  exhausted: boolean;
  refills: number;
}

/**
 * Opens one keyset stream per requested `kind` over `atom_edge_ix_to` and merges them in ascending
 * `from_id` code-point order, deduplicating `from_id` (`'link'` > `'ref'` > `'trigger'`) and
 * optionally skipping `excludeId`. First page fetches `streamFirstPage` (100), subsequent pages
 * grow to `streamNextPage` (500) so small notes read little and large notes take fewer trips.
 */
export async function openIncomingStreams(
  tx: KernelReader,
  nodeId: Id,
  kinds: readonly EdgeKind[],
  excludeId?: Id,
): Promise<IncomingStreams> {
  const streams: KindStream[] = kinds.map(kind => ({ kind, after: "", buf: [], pos: 0, exhausted: false, refills: 0 }));
  const seenEmitted = new Set<Id>();

  const refill = async (s: KindStream): Promise<void> => {
    if (s.exhausted || s.pos < s.buf.length) return;
    const pageSize = s.refills === 0 ? linkBounds.streamFirstPage : linkBounds.streamNextPage;
    s.refills++;
    const page = await tx.backlinkFromIdsPage(nodeId, s.kind, s.after, pageSize);
    if (page.length === 0) {
      s.exhausted = true;
      s.buf = [];
      s.pos = 0;
      return;
    }
    s.buf = page;
    s.pos = 0;
    s.after = page[page.length - 1]!;
    if (page.length < pageSize) s.exhausted = true;
  };

  for (const s of streams) await refill(s);

  const hasMore = (): boolean => streams.some(s => s.pos < s.buf.length || !s.exhausted);

  const nextBatch = async (maxItems: number): Promise<{ items: IncomingRow[]; hasMore: boolean }> => {
    const items: IncomingRow[] = [];
    while (items.length < maxItems) {
      let minId: string | null = null;
      for (const s of streams) {
        if (s.pos >= s.buf.length) await refill(s);
        if (s.pos < s.buf.length) {
          const id = s.buf[s.pos]!;
          if (minId === null || id < minId) minId = id;
        }
      }
      if (minId === null) break;
      let bestKind: EdgeKind | null = null;
      for (const s of streams) {
        if (s.pos < s.buf.length && s.buf[s.pos] === minId) {
          if (bestKind === null || KIND_RANK[s.kind] < KIND_RANK[bestKind]) bestKind = s.kind;
          s.pos++;
        }
      }
      if (minId !== excludeId && !seenEmitted.has(minId) && bestKind !== null) {
        seenEmitted.add(minId);
        items.push({ id: minId, kind: bestKind });
      }
    }
    return { items, hasMore: hasMore() };
  };

  return { nextBatch, hasMore };
}
