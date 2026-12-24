// AS5 to AS8: `GET /api/v1/me/asks`, `GET /api/v1/me/asks/<id>`, and
// `POST /api/v1/runs/<id>/answer`. Strictly session-only (A34, no guest, no bearer/app token,
// no `Origin: null`), dynamically evaluating roles, group membership, and RN10 standing inside
// one store snapshot / transaction, with zero existence oracles (W3, W14).

import { collectWaitingHeldHeaders, formatHeldAskItem, getWaitingHeldAsk, type HeldAskHeader } from "../agents/held-asks";
import { parseHeldDoc } from "../agents/held";
import { authorOf } from "../agents/seen";
import { AtomError, PAGE_BYTES, type Atom, type Id, type Json, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader, ReadTx } from "../../kernel/kernel";
import { writingAs, type Asker } from "../asker";
import { out, readable, SECRET_FOLDERS, type AskerOf } from "../atoms";
import { bodyOf, type Guard } from "../changes";
import { directoryOf } from "../directory";
import { marked } from "../registry/places";
import { runsOf as runsMarkOf } from "../registry/runs";
import { seal, unseal } from "../secrets";
import { answer, type Handler } from "../serve";
import { memberOfAdministrators } from "../store/users";
import { answerableNames, isAboutId, validateAnswerData, type AskIssue } from "./ask-schema";
import { stops } from "./goes";
import { byBytes, type Known } from "./memory";
import { isTooLarge, type Runs } from "./open";
import { ID, runOf } from "./places";
import { mayAnswerTargets, principalBounds, readRunRoles, type MatchCache, type RunRoles } from "./roles";
import { DATA_BYTES, docOf, runIn, waits, type Run } from "./said";

/** AS5: page defaults and bounds. */
export const ASKS_PAGE_DEFAULT = 20;
export const ASKS_PAGE_LIMIT = 50;
const SCAN_AT_MOST = 10_000;
const STOPS_AT_MOST = 100;
const LOOKUPS_AT_MOST = 1_000;

/** AS7: answer message name & body cap. */
const NAME = /^[a-z0-9._-]{1,64}$/;
const BODY_BYTES = DATA_BYTES + 1024;

/** AS5, AG14: fixed-length v2 cursor payload: hasUntil(1) + until(8) + askedAt(8) + kind(1) + idLen(1) + id(22) = 41 bytes. */
const CURSOR_BYTES = 41;
const HELD_ID = /^[A-Za-z0-9_-]{1,22}$/;

export type AskKind = "ask" | "held_call";

export interface AskCursor {
  until?: number;
  askedAt: number;
  kind: AskKind;
  id: string;
}

const cursorAad = (user: Id, about: string): string => `atom:asks:v2\0${user}\0${about}`;

function compareCursorOrder(a: AskCursor, b: AskCursor): number {
  const au = a.until ?? Number.POSITIVE_INFINITY;
  const bu = b.until ?? Number.POSITIVE_INFINITY;
  if (au !== bu) return au - bu;
  if (a.askedAt !== b.askedAt) return a.askedAt - b.askedAt;
  const ak = a.kind === "held_call" ? 1 : 0;
  const bk = b.kind === "held_call" ? 1 : 0;
  if (ak !== bk) return ak - bk;
  return byBytes(a.id, b.id);
}

/** AS5, AG14: seals `(until, askedAt, kind, id)` into a fixed-length opaque base64url v2 cursor bound to `(user, about)`. */
export function sealAskCursor(key: Uint8Array, user: Id, about: string, cur: AskCursor): string {
  const plain = Buffer.alloc(CURSOR_BYTES);
  if (cur.until !== undefined) {
    plain[0] = 1;
    plain.writeBigInt64BE(BigInt(Math.trunc(cur.until)), 1);
  } else {
    plain[0] = 0;
    plain.writeBigInt64BE(0n, 1);
  }
  plain.writeBigInt64BE(BigInt(Math.trunc(cur.askedAt)), 9);
  plain[17] = cur.kind === "held_call" ? 1 : 0;
  const idBytes = Buffer.from(cur.id, "ascii");
  if (idBytes.length < 1 || idBytes.length > 22) throw new AtomError("input.invalid", "cursor id");
  plain[18] = idBytes.length;
  idBytes.copy(plain, 19);
  return seal(key, cursorAad(user, about), plain);
}

/** AS5, AG14: unseals a v2 cursor for `(user, about)`, returning `null` for v1, invalid, foreign, wrong-`about`, or wrong-purpose cursors. */
export function unsealAskCursor(key: Uint8Array, user: Id, about: string, text: string): AskCursor | null {
  if (typeof text !== "string" || text.length === 0 || text.length > 256) return null;
  const plain = unseal(key, cursorAad(user, about), text);
  if (plain === null || plain.length !== CURSOR_BYTES) return null;
  const hasUntil = plain[0];
  if (hasUntil !== 0 && hasUntil !== 1) return null;
  const untilRaw = plain.readBigInt64BE(1);
  const askedAtRaw = plain.readBigInt64BE(9);
  const kindByte = plain[17];
  if (kindByte !== 0 && kindByte !== 1) return null;
  const kind: AskKind = kindByte === 1 ? "held_call" : "ask";
  const idLen = plain[18]!;
  if (idLen < 1 || idLen > 22) return null;
  for (let i = 19 + idLen; i < CURSOR_BYTES; i++) {
    if (plain[i] !== 0) return null;
  }
  const id = plain.subarray(19, 19 + idLen).toString("ascii");
  if (kind === "ask" ? !ID.test(id) : !HELD_ID.test(id)) return null;
  const askedAt = Number(askedAtRaw);
  const until = hasUntil === 1 ? Number(untilRaw) : undefined;
  if (!Number.isSafeInteger(askedAt) || (until !== undefined && !Number.isSafeInteger(until))) return null;
  return { ...(until === undefined ? {} : { until }), askedAt, kind, id };
}

export interface Asking {
  kernel: Kernel;
  key: Uint8Array;
  askerOf: AskerOf;
  guard: Guard;
  runs: Runs;
  now(): number;
}

/** A34, AS5, AS7: strictly browser sessions (never guest, bearer token, or app token). */
function requireSession(asker: Asker): void {
  if (asker.how !== "session") throw new AtomError("session.unknown");
}

/**
 * AS5, AS6, SC10: resolves `aboutId` as `{ id, name, type }` ONLY when the signed-in user can
 * open it in Atoms — outside W14 secret folders, and holding `atom.get` on the atom and every
 * ancestor above it up to `My Atoms` when inside their own directory.
 */
async function navigableAbout(
  kernel: KernelReader,
  asker: Asker,
  aboutId: Id,
  ownDir: Id | null,
  secrets: Awaited<ReturnType<typeof out>>,
): Promise<{ id: Id; name: string; type: string } | null> {
  const atom = await kernel.get(aboutId);
  if (atom === null || (await secrets.ofReach(atom))) return null;
  const start = ownDir !== null ? atom.path.indexOf(ownDir) : -1;
  const check = start === -1 ? atom.path : atom.path.slice(start);
  for (const id of check) {
    const place = await kernel.place(id);
    if (place === null) return null;
    if (!(await kernel.can(asker.user, "atom.get", id))) return null;
  }
  return { id: atom.id, name: atom.name, type: atom.type };
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** AS6: formats one waiting run's ask for `GET /api/v1/me/asks` and `GET /api/v1/me/asks/<id>`. */
async function formatAskItem(
  kernel: KernelReader,
  asker: Asker,
  run: Run,
  ownDir: Id | null,
  secrets: Awaited<ReturnType<typeof out>>,
): Promise<JsonObject> {
  const ask = run.ask!;
  const answers =
    ask.answers !== undefined
      ? ask.answers.map(a => ({
          name: a.name,
          label: a.label,
          form: ask.form !== undefined && a.form !== false,
        }))
      : (run.for ?? []).map(name => ({
          name,
          form: ask.form !== undefined,
        }));

  const about = ask.about !== undefined ? await navigableAbout(kernel, asker, ask.about, ownDir, secrets) : null;

  // AS6: W3-safe attribution (`flow` always; `entry`/`version` only if user holds `atom.get` on entry; `source` only if `atom.get` on source).
  const from: JsonObject = { flow: run.flow };
  const entryAtom = await readable(kernel, asker, await kernel.get(run.entry));
  if (entryAtom !== null) {
    const scopeAtom = entryAtom.parent_id !== null ? await kernel.get(entryAtom.parent_id) : null;
    if (scopeAtom !== null) {
      from.entry = `${scopeAtom.name}/${entryAtom.name}`;
      from.version = run.version;
    }
  }
  const sourceAtom = await readable(kernel, asker, await kernel.get(run.source));
  if (sourceAtom !== null) {
    from.source = sourceAtom.name;
  }

  return {
    kind: "ask",
    run: { id: run.id },
    leg: run.leg,
    say: ask.say,
    asked_at: iso(run.asked_at!),
    ends: iso(run.ends),
    ...(run.until === undefined ? {} : { until: iso(run.until) }),
    answers,
    ...(ask.form === undefined ? {} : { form: ask.form as unknown as Json }),
    ...(about === null ? {} : { about }),
    from,
  };
}

/**
 * AS5: budgeted `stops()` check inside `GET /api/v1/me/asks`, caching `source` existence
 * separately from `(by, entry, version, digest, file, flow)` and counting group-grant lookups
 * against the shared per-page budget. Returns `true` if standing (`stops === null`), `false` if
 * stopped, or `null` if the per-page budget was exhausted.
 */
async function standsBudgeted(
  kernel: KernelReader,
  one: Known,
  state: {
    sources: Map<Id, boolean>;
    versions: Map<string, boolean>;
    stopsLeft: number;
    lookups: { left: number };
    canCache: Map<string, boolean>;
  },
  allowFirst = false,
): Promise<boolean | null> {
  let hasSource = state.sources.get(one.source);
  if (hasSource === undefined) {
    hasSource = (await kernel.place(one.source)) !== null;
    state.sources.set(one.source, hasSource);
  }
  if (!hasSource) return false;

  const vKey = `${one.by}\0${one.entry}\0${one.version}\0${one.digest}\0${one.file}\0${one.flow}`;
  const cached = state.versions.get(vKey);
  if (cached !== undefined) return cached;
  if (state.stopsLeft <= 0) return null;
  state.stopsLeft--;

  const writer = await kernel.get(one.by);
  if (writer === null || writer.type !== "atom.user" || writer.doc.off === true || !(await memberOfAdministrators(kernel, writer.id))) {
    state.versions.set(vKey, false);
    return false;
  }
  const entry = await kernel.place(one.entry);
  if (entry === null) {
    state.versions.set(vKey, false);
    return false;
  }
  // AS5: when `allowFirst` is true (`lastScanned === null`), ensure the very first item on a page
  // can always complete evaluation (even on a 1,000-group-grant entry after group target checks) so
  // pagination never stalls with `{ asks: [], next: null }`.
  let canGet: boolean | null;
  if (allowFirst) {
    canGet = await kernel.can(writer.id, "atom.get", entry.id);
    state.lookups.left = Math.max(0, state.lookups.left - 1);
  } else {
    canGet = await kernel.canBudgeted(writer.id, "atom.get", entry.id, state.lookups, state.canCache);
    if (canGet === null) return null;
  }
  if (!canGet) {
    state.versions.set(vKey, false);
    return false;
  }
  if ((await marked(kernel, entry.id, "withdrawn", one.version)) || (await marked(kernel, entry.id, "yanked", one.version))) {
    state.versions.set(vKey, false);
    return false;
  }
  const mark = await runsMarkOf(kernel, entry.id, one.version);
  // AG12: a mark an agent wrote last gives no authority.
  if (mark === null || authorOf(mark.mark) === null) {
    state.versions.set(vKey, false);
    return false;
  }
  const marker = await kernel.get(authorOf(mark.mark)!);
  if (marker === null || marker.type !== "atom.user" || marker.doc.off === true || !(await memberOfAdministrators(kernel, marker.id))) {
    state.versions.set(vKey, false);
    return false;
  }
  if (mark.runs.file !== one.file || !mark.runs.flows.includes(one.flow)) {
    state.versions.set(vKey, false);
    return false;
  }
  const verAtom = await kernel.child(entry.id, one.version);
  const digest = verAtom === null ? undefined : ((verAtom.doc.files ?? {}) as Record<string, { digest?: unknown }>).build?.digest;
  const ok = digest === one.digest;
  state.versions.set(vKey, ok);
  return ok;
}

/** Binary search: index of first run ask strictly greater than `cursor`. */
function firstAskAfter(sorted: readonly Known[], cursor: AskCursor): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = sorted[mid]!;
    if (compareCursorOrder({ until: item.until, askedAt: item.ask!.at, kind: "ask", id: item.id }, cursor) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Binary search: index of first held call strictly greater than `cursor`. */
function firstHeldAfter(sorted: readonly HeldAskHeader[], cursor: AskCursor): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = sorted[mid]!;
    if (compareCursorOrder({ until: item.untilMs, askedAt: item.heldAtMs, kind: "held_call", id: item.id }, cursor) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * AG15: counts all currently waiting items for `userId` (agent held calls + flow asks together)
 * inside one read snapshot, matching `GET /api/v1/me/asks` eligibility and standing checks.
 */
export async function countWaitingForUser(
  tx: ReadTx,
  runs: Runs,
  userId: Id,
  now: number,
): Promise<number> {
  const asker: Asker = { user: userId, how: "session" };
  await runs.sync(tx);
  const heldHeaders = await collectWaitingHeldHeaders(tx, asker, now, null);
  let total = heldHeaders.length;

  const sorted = runs.sortedAsks();
  if (sorted.length === 0) return total;

  const bounds = await principalBounds(tx);
  const memberCache = new Map<Id, boolean>();
  const rolesCache = new Map<string, RunRoles | null>();
  const lookups = { left: LOOKUPS_AT_MOST };
  let budgetHit = false;

  const matchCache: MatchCache = {
    bounds,
    async isMember(groupId) {
      const hit = memberCache.get(groupId);
      if (hit !== undefined) return hit;
      if (lookups.left <= 0) {
        budgetHit = true;
        return false;
      }
      lookups.left--;
      const held = await tx.isMember(userId, groupId);
      memberCache.set(groupId, held);
      return held;
    },
    async rolesOf(entry, version) {
      const k = `${entry}\0${version}`;
      if (rolesCache.has(k)) return rolesCache.get(k)!;
      const v = await readRunRoles(tx, entry, version);
      rolesCache.set(k, v);
      return v;
    },
  };

  const stopsState = {
    sources: new Map<Id, boolean>(),
    versions: new Map<string, boolean>(),
    stopsLeft: STOPS_AT_MOST,
    lookups,
    canCache: new Map<string, boolean>(),
  };

  let scanned = 0;
  for (const one of sorted) {
    if (scanned >= SCAN_AT_MOST) break;
    scanned++;
    if (one.ask === undefined || !waits(one, now) || one.ends <= now) continue;
    const matched = await mayAnswerTargets(tx, userId, one.entry, one.version, one.ask.of, matchCache);
    if (budgetHit) break;
    if (!matched) continue;
    const stands = await standsBudgeted(tx, one, stopsState, total === heldHeaders.length);
    if (stands === null) break;
    if (!stands) continue;
    total++;
  }
  return total;
}

/** Shared in-transaction ask listing used by both `GET /api/v1/me/asks` and `GET /api/v1/me/home` (AS5, AS6, #297). */
export async function listAsksInTx(
  tx: ReadTx,
  at: Asking,
  asker: Asker,
  opts: {
    limit: number;
    after: AskCursor | null;
    aboutFilter: string | null;
    secrets?: Awaited<ReturnType<typeof out>>;
    ownDir?: Id | null;
    /** Optional badge count cap (e.g. 50 for `/me/home`): counts matched items beyond `limit` without formatting them. */
    countLimit?: number;
  },
): Promise<{ asks: JsonObject[]; next: string | null; count: number; countMore: boolean }> {
  const { limit, after, aboutFilter, countLimit } = opts;
  const secrets = opts.secrets ?? (await out(tx));
  const ownDir = opts.ownDir !== undefined ? opts.ownDir : ((await directoryOf(tx, asker.user))?.id ?? null);

  // AS5 (1): if `?about=` is given and the user cannot navigate to it in Atoms, return empty immediately (zero oracle, zero redaction bypass).
  if (aboutFilter !== null && (await navigableAbout(tx, asker, aboutFilter, ownDir, secrets)) === null) {
    return { asks: [] as JsonObject[], next: null as string | null, count: 0, countMore: false };
  }

  // AS5 (2): advance `Runs` memory to this exact store snapshot (multi-Atom read-after-write consistency)
  // and collect the owner's waiting held calls (AG14) in the same reading.
  await at.runs.sync(tx);
  const now = at.now();
  const sorted = at.runs.sortedAsks();
  const heldHeaders = await collectWaitingHeldHeaders(tx, asker, now, aboutFilter);
  let askIdx = after === null ? 0 : firstAskAfter(sorted, after);
  let heldIdx = after === null ? 0 : firstHeldAfter(heldHeaders, after);
  const secretIds: Id[] = [];
  if (heldHeaders.length > 0) {
    for (const urn of SECRET_FOLDERS) {
      const place = await tx.placeByUrn(urn);
      if (place !== null) secretIds.push(place.id);
    }
  }
  const deleteBudget = { pagesLeft: 60, perItemPages: 2 };

  // Per-request caches and budgets.
  const bounds = await principalBounds(tx);
  const memberCache = new Map<Id, boolean>();
  const rolesCache = new Map<string, RunRoles | null>();
  const lookups = { left: LOOKUPS_AT_MOST };
  let budgetHit = false;

  const matchCache: MatchCache = {
    bounds,
    async isMember(groupId) {
      const hit = memberCache.get(groupId);
      if (hit !== undefined) return hit;
      if (lookups.left <= 0) {
        budgetHit = true;
        return false;
      }
      lookups.left--;
      const held = await tx.isMember(asker.user, groupId);
      memberCache.set(groupId, held);
      return held;
    },
    async rolesOf(entry, version) {
      const k = `${entry}\0${version}`;
      if (rolesCache.has(k)) return rolesCache.get(k)!;
      const v = await readRunRoles(tx, entry, version);
      rolesCache.set(k, v);
      return v;
    },
  };

  const stopsState = {
    sources: new Map<Id, boolean>(),
    versions: new Map<string, boolean>(),
    stopsLeft: STOPS_AT_MOST,
    lookups,
    canCache: new Map<string, boolean>(),
  };

  const asks: JsonObject[] = [];
  let bytes = 0;
  let scanned = 0;
  let totalCount = 0;
  let countMore = false;
  let pageFull = false;
  let lastScanned: AskCursor | null = null;
  let lastMatched: AskCursor | null = null;
  let nextCursor: AskCursor | null = null;

  while (askIdx < sorted.length || heldIdx < heldHeaders.length) {
    if (scanned >= SCAN_AT_MOST) {
      if (lastScanned !== null && nextCursor === null) nextCursor = lastScanned;
      if (countLimit !== undefined && totalCount >= countLimit) countMore = true;
      break;
    }
    const nextAsk = askIdx < sorted.length ? sorted[askIdx]! : null;
    const nextHeld = heldIdx < heldHeaders.length ? heldHeaders[heldIdx]! : null;
    const nextAskCur: AskCursor | null = nextAsk === null ? null : { until: nextAsk.until, askedAt: nextAsk.ask!.at, kind: "ask", id: nextAsk.id };
    const nextHeldCur: AskCursor | null = nextHeld === null ? null : { until: nextHeld.untilMs, askedAt: nextHeld.heldAtMs, kind: "held_call", id: nextHeld.id };

    const takeHeld =
      nextHeldCur !== null && (nextAskCur === null || compareCursorOrder(nextHeldCur, nextAskCur) < 0);

    if (takeHeld) {
      heldIdx++;
      scanned++;
      if (pageFull || asks.length === limit) {
        pageFull = true;
        if (nextCursor === null) nextCursor = lastMatched;
        if (countLimit === undefined) break;
        totalCount++;
        if (totalCount > countLimit) {
          countMore = true;
          break;
        }
        lastScanned = nextHeldCur;
        continue;
      }
      const atom = await tx.get(nextHeld!.id);
      const doc = atom === null ? null : parseHeldDoc(atom);
      if (atom === null || doc === null || doc.state !== "waiting") {
        lastScanned = nextHeldCur;
        continue;
      }
      const item = await formatHeldAskItem(tx, asker, atom, doc, nextHeld!.agentName, deleteBudget, secretIds);
      const itemBytes = Buffer.byteLength(JSON.stringify(item));
      if (asks.length > 0 && bytes + itemBytes > PAGE_BYTES) {
        pageFull = true;
        if (nextCursor === null) nextCursor = lastMatched;
        if (countLimit === undefined) break;
        totalCount++;
        if (totalCount > countLimit) {
          countMore = true;
          break;
        }
        lastScanned = nextHeldCur;
        continue;
      }
      bytes += itemBytes;
      asks.push(item);
      totalCount++;
      lastMatched = nextHeldCur;
      lastScanned = nextHeldCur;
      continue;
    }

    askIdx++;
    const one = nextAsk!;
    const oneCur = nextAskCur!;
    scanned++;
    if (one.ask === undefined || !waits(one, now) || one.ends <= now) {
      lastScanned = oneCur;
      continue;
    }
    if (aboutFilter !== null && one.ask.about !== aboutFilter) {
      lastScanned = oneCur;
      continue;
    }
    // AS5 (4): check dynamic `ask.of` BEFORE calling `stops()`.
    const matched = await mayAnswerTargets(tx, asker.user, one.entry, one.version, one.ask.of, matchCache);
    if (budgetHit) {
      if (lastScanned !== null && nextCursor === null) nextCursor = lastScanned;
      break;
    }
    if (!matched) {
      lastScanned = oneCur;
      continue;
    }
    const stands = await standsBudgeted(tx, one, stopsState, lastScanned === null);
    if (stands === null) {
      if (lastScanned !== null && nextCursor === null) nextCursor = lastScanned;
      break;
    }
    if (!stands) {
      lastScanned = oneCur;
      continue;
    }

    // We already filled the page (`limit` or `PAGE_BYTES`); this next match proves more exist!
    if (pageFull || asks.length === limit) {
      pageFull = true;
      if (nextCursor === null) nextCursor = lastMatched;
      if (countLimit === undefined) break;
      totalCount++;
      if (totalCount > countLimit) {
        countMore = true;
        break;
      }
      lastScanned = oneCur;
      continue;
    }

    // AS5 (6): read full run atom ONLY for matched asks on this page, re-verifying `waits` and `ask`.
    const atom = await tx.get(one.atom);
    if (atom === null) {
      lastScanned = oneCur;
      continue;
    }
    const full = runIn(atom);
    if (full.ask === undefined || full.asked_at === undefined || !waits(full, now) || full.ends <= now) {
      lastScanned = oneCur;
      continue;
    }
    const item = await formatAskItem(tx, asker, full, ownDir, secrets);
    const itemBytes = Buffer.byteLength(JSON.stringify(item));
    if (asks.length > 0 && bytes + itemBytes > PAGE_BYTES) {
      pageFull = true;
      if (nextCursor === null) nextCursor = lastMatched;
      if (countLimit === undefined) break;
      totalCount++;
      if (totalCount > countLimit) {
        countMore = true;
        break;
      }
      lastScanned = oneCur;
      continue;
    }
    bytes += itemBytes;
    asks.push(item);
    totalCount++;
    lastMatched = oneCur;
    lastScanned = oneCur;
  }

  return {
    asks,
    next: nextCursor === null ? null : sealAskCursor(at.key, asker.user, aboutFilter ?? "", nextCursor),
    count: countLimit !== undefined ? Math.min(totalCount, countLimit) : totalCount,
    countMore,
  };
}

/** `GET /api/v1/me/asks` (AS5, AS6). */
export function listAsks(at: Asking): Handler {
  return async req => {
    const asker = await at.askerOf(req);
    requireSession(asker);
    const query = new URL(req.url).searchParams;
    const rawLimit = query.get("limit");
    const rawAfter = query.get("after");
    const rawAbout = query.get("about");

    let limit = ASKS_PAGE_DEFAULT;
    if (rawLimit !== null) {
      if (!/^[1-9][0-9]*$/.test(rawLimit)) throw new AtomError("page.invalid", `limit: 1 to ${ASKS_PAGE_LIMIT}`);
      const n = Number(rawLimit);
      if (n < 1 || n > ASKS_PAGE_LIMIT) throw new AtomError("page.invalid", `limit: 1 to ${ASKS_PAGE_LIMIT}`);
      limit = n;
    }

    let aboutFilter: string | null = null;
    if (rawAbout !== null) {
      if (!isAboutId(rawAbout)) throw new AtomError("input.invalid", "about: a valid atom id");
      aboutFilter = rawAbout;
    }

    let after: AskCursor | null = null;
    if (rawAfter !== null) {
      after = unsealAskCursor(at.key, asker.user, aboutFilter ?? "", rawAfter);
      if (after === null) throw new AtomError("page.invalid", "after: invalid cursor");
    }

    const body = await at.kernel.reading(tx => listAsksInTx(tx, at, asker, { limit, after, aboutFilter }));
    return answer({ asks: body.asks, next: body.next });
  };
}

/** `GET /api/v1/me/asks/:id` (AS5, AS6): single-ask lookup for `/waiting/<id>` deep links at any queue depth. */
export function getAsk(at: Asking): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    requireSession(asker);
    const id = params.id!;
    const item = await at.kernel.reading(async tx => {
      const now = at.now();
      const found = await runOf(tx, id);
      if (found !== null) {
        const run = runIn(found.run);
        if (run.ask === undefined || run.asked_at === undefined || !waits(run, now) || run.ends <= now) {
          throw new AtomError("atom.not_found");
        }
        if ((await stops(tx, run)) !== null) throw new AtomError("atom.not_found");
        if (!(await mayAnswerTargets(tx, asker.user, run.entry, run.version, run.ask.of))) {
          throw new AtomError("atom.not_found");
        }
        const secrets = await out(tx);
        const ownDir = (await directoryOf(tx, asker.user))?.id ?? null;
        return await formatAskItem(tx, asker, run, ownDir, secrets);
      }
      // AG14: fall through to the owner's waiting held calls (12-char IDs skip `runOf` with 0 DB reads).
      const heldItem = await getWaitingHeldAsk(tx, asker, id, now);
      if (heldItem !== null) return heldItem;
      throw new AtomError("atom.not_found");
    });
    return answer({ ask: item });
  };
}

/** Internal exception rolled back out of `writingAs` so `POST /answer` returns `422 ask.invalid` with `issues`. */
class AskInvalidError extends Error {
  constructor(readonly issues: AskIssue[]) {
    super("ask.invalid");
  }
}

/** AS7: body `{ name, data? }` with no extra keys (forbids `by`, `asked`, `key`, etc.). */
function saidAnswer(body: JsonObject): { name: string; data?: Json } {
  const wrong = new AtomError("input.invalid", "an answer: { name, data? }: a name of 1 to 64 of a-z 0-9 . _ -, and optional data of at most 64 KiB as JSON writes it");
  if (!Object.keys(body).every(key => key === "name" || key === "data")) throw wrong;
  const { name, data } = body;
  if (typeof name !== "string" || !NAME.test(name)) throw wrong;
  if (data !== undefined && Buffer.byteLength(JSON.stringify(data)) > DATA_BYTES) throw wrong;
  return { name, ...(data === undefined ? {} : { data }) };
}

/** `POST /api/v1/runs/:id/answer` (AS7, AS8, AS9): session + guard, no wait key, single transaction. */
export function answerAsk(at: Asking): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    requireSession(asker);
    at.guard(req, asker);
    const said = saidAnswer(await bodyOf(req, BODY_BYTES, "request.too_large"));
    const id = params.id!;

    let taken: { atom: Atom; leg: number };
    try {
      taken = await writingAs(at.kernel, asker, async tx => {
        // AS7 (1): lookup directly in SQLite.
        const found = await runOf(tx, id);
        if (found === null) throw new AtomError("atom.not_found");
        const run = runIn(found.run);
        const now = at.now();
        const why = await stops(tx, run);
        if (why === "gone") throw new AtomError("atom.not_found");

        // AS7 (2): check dynamic eligibility against `run.ask?.of ?? run.asked` and `stops === null` (zero oracle).
        const target = run.ask?.of ?? run.asked;
        if (target === undefined || why !== null || !(await mayAnswerTargets(tx, asker.user, run.entry, run.version, target))) {
          throw new AtomError("atom.not_found");
        }

        // AS7 (3): authorized person, check if still waiting on an answerable name.
        if (run.ask === undefined || run.ends <= now || !waits(run, now)) {
          throw new AtomError("run.not_waiting");
        }
        const allowed = answerableNames(run.ask, run.for);
        if (!allowed.includes(said.name)) {
          throw new AtomError("run.not_waiting");
        }

        // AS7 (4) & AS8: validate `data` strictly against `ask.form` inside the transaction.
        const validated = validateAnswerData(run.ask, said.name, said.data);
        if (!validated.ok) throw new AskInvalidError(validated.issues);

        // AS7 (5): end the wait atomically, clearing `for`, `until`, `ask`, `asked_at`, retaining `asked`.
        const { for: _for, until: _until, ask: _ask, asked_at: _askedAt, ...rest } = run;
        const next: Run = {
          ...rest,
          asked: run.ask.of,
          state: "owed",
          leg: run.leg + 1,
          again: 0,
          owed: now,
          message: {
            name: said.name,
            ...(validated.data === undefined ? {} : { data: validated.data }),
            by: asker.user,
            at: now,
            asked: true,
          },
        };
        try {
          return { atom: await tx.update(found.run.id, { doc: docOf(next), expecting: found.run.revision }), leg: next.leg };
        } catch (error) {
          if (isTooLarge(error)) throw new AtomError("input.invalid", "an answer: data nested deeper than a run can hold");
          throw error;
        }
      });
    } catch (error) {
      if (error instanceof AskInvalidError) return answer({ error: "ask.invalid", issues: error.issues }, 422);
      throw error;
    }

    at.runs.wrote(taken.atom);
    return answer({ run: { id }, leg: taken.leg }, 202);
  };
}
