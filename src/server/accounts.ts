// Ways to sign in, sessions and tokens, as atoms (who-is-asking.md): a user's ways are in a
// folder of its own under `sign-in`, its sessions in one under `sessions`, its tokens in one
// under `tokens`. No request about atoms reaches them (W14); only the requests of signing in
// and of looking after it, which answer what A35 allows.

import { AtomError, type Atom, type Id, type JsonObject } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { digestOf, keyed, newProgramToken, newToken, programTokenShape, seal, unseal } from "./secrets";
import { newRecoveryCodes, recoveryDigest, totpStep } from "./steps";
import type { PasskeyKey } from "./passkeys";
import { createHash } from "node:crypto";

export const PASSWORD = "atom.user.password";
export const TOTP = "atom.user.totp";
export const RECOVERY = "atom.user.recovery";
export const PASSKEY = "atom.user.passkey";
export const SESSION = "atom.user.session";
export const TOKEN = "atom.user.token";
const USER = "atom.user";
const DAY = 24 * 60 * 60 * 1000;

/** A11: argon2id with 64 MiB of memory and two passes, Bun's own settings, named so a hash made otherwise is seen. */
export const HASHING = { algorithm: "argon2id", memoryCost: 65536, timeCost: 2 } as const;
const HASHED_SO = `$argon2id$v=19$m=${HASHING.memoryCost},t=${HASHING.timeCost},p=1$`;

/** A13: what a sign-in that has no password to check checks, so that it takes as long as one that has. Made when the server starts. */
let nothing: Promise<string> | null = null;
export function nothingToCheck(): Promise<string> {
  nothing ??= Bun.password.hash(newToken(), HASHING);
  return nothing;
}

/** The folder of a user under `sign-in`, `sessions` or `tokens`, made when it is first needed. */
export function folderOf(kernel: Kernel, urn: "sign-in" | "sessions" | "tokens", user: Id, make: boolean): Atom | null {
  const folder = kernel.byUrn(urn);
  if (folder === null) throw new AtomError("store.failed", `the store has no ${urn}`);
  const own = kernel.child(folder.id, user);
  if (own !== null || !make) return own;
  return kernel.create({ parent_id: folder.id, doc: { name: user, type: "atom.folder" } });
}

/** A12: at least 10 characters and at most 1,024 bytes; nothing else is asked of it. */
export function checkPassword(password: unknown): string {
  if (typeof password !== "string" || [...password].length < 10 || Buffer.byteLength(password) > 1024) {
    throw new AtomError("password.invalid", "at least 10 characters and at most 1,024 bytes");
  }
  return password;
}

/** A11: the hash of a password; made before the transaction that keeps it, as hashing waits. */
export function hashOf(key: Uint8Array, password: string): Promise<string> {
  return Bun.password.hash(keyed(key, "password", password), HASHING);
}

/** A11: keeps a user's password, made or made again. */
export function keepPassword(kernel: Kernel, user: Id, hash: string): void {
  const folder = folderOf(kernel, "sign-in", user, true)!;
  const doc: JsonObject = { name: "password", type: PASSWORD, hash, at: new Date().toISOString() };
  const there = kernel.child(folder.id, "password");
  if (there === null) kernel.create({ parent_id: folder.id, doc });
  else kernel.update(there.id, { doc });
}

/** The user named so in `users`, or null. */
export function userNamed(kernel: Kernel, name: string): Atom | null {
  const users = kernel.byUrn("users");
  if (users === null || name === "" || Buffer.byteLength(name) > 255) return null;
  const user = kernel.child(users.id, name);
  return user !== null && user.type === USER ? user : null;
}

/** The hash of a user's password, or null. */
export function passwordOf(kernel: Kernel, user: Id): string | null {
  const folder = folderOf(kernel, "sign-in", user, false);
  const password = folder === null ? null : kernel.child(folder.id, "password");
  return password !== null && password.type === PASSWORD && typeof password.doc.hash === "string" ? password.doc.hash : null;
}

/**
 * A13: whether the password is the one kept. The password function runs once whatever the
 * case: a user that is not there, switched off, or without a password is checked against
 * nothing, and is refused all the same.
 */
export async function passwordHolds(key: Uint8Array, hash: string | null, password: string): Promise<boolean> {
  // A hash that cannot be read, as of a store that was damaged, is no password that holds.
  const held = await Bun.password.verify(keyed(key, "password", password), hash ?? (await nothingToCheck())).catch(() => false);
  return held && hash !== null;
}

/** A11: a hash made with other settings is made again at the next sign-in that succeeds. */
export function madeOtherwise(hash: string): boolean {
  return !hash.startsWith(HASHED_SO);
}

/** A38: a way that signs in alone: a password, a passkey, a provider link. */
export function hasWay(kernel: Kernel, user: Id): boolean {
  const folder = folderOf(kernel, "sign-in", user, false);
  if (folder === null) return false;
  return kernel.children(folder.id, { limit: 1000 }).atoms.some(way => way.type === PASSWORD || way.type === "atom.user.passkey" || way.type === "atom.user.idp");
}

// ---- The second step (A21, A22, A36) ----

/** A21: an app being added is confirmed within ten minutes, or not at all. */
const PENDING_MINUTES = 10;

/** A user's authenticator app, once confirmed; else null. */
export function secondStepOf(kernel: Kernel, user: Id): Atom | null {
  const folder = folderOf(kernel, "sign-in", user, false);
  const totp = folder === null ? null : kernel.child(folder.id, "totp");
  return totp !== null && totp.type === TOTP ? totp : null;
}

/** A36: an app's secret is sealed, bound to its atom and the field. */
function sealedInto(kernel: Kernel, key: Uint8Array, folder: Id, name: string, secret: Uint8Array, more: JsonObject): Atom {
  const made = kernel.create({ parent_id: folder, doc: { name, type: TOTP, ...more } });
  return kernel.update(made.id, { doc: { ...made.doc, secret: seal(key, `${made.id}\nsecret`, secret) } });
}

function secretOf(key: Uint8Array, totp: Atom): Buffer | null {
  return typeof totp.doc.secret === "string" ? unseal(key, `${totp.id}\nsecret`, totp.doc.secret) : null;
}

/** A21: an app being added, in place of one being added before. */
export function keepPendingApp(kernel: Kernel, key: Uint8Array, user: Id, secret: Uint8Array): void {
  const folder = folderOf(kernel, "sign-in", user, true)!;
  const there = kernel.child(folder.id, "totp-pending");
  if (there !== null) kernel.remove(there.id);
  sealedInto(kernel, key, folder.id, "totp-pending", secret, { pending: true, made: iso(Date.now()) });
}

/** The secret of the app being added, while it may be confirmed; else null. */
export function pendingApp(kernel: Kernel, key: Uint8Array, user: Id): Buffer | null {
  const folder = folderOf(kernel, "sign-in", user, false);
  const pending = folder === null ? null : kernel.child(folder.id, "totp-pending");
  if (pending === null || pending.type !== TOTP || !(Date.now() - Date.parse(String(pending.doc.made)) < PENDING_MINUTES * 60_000)) return null;
  return secretOf(key, pending);
}

/**
 * A21, A22: the app being added becomes the user's second step, in place of one it had, with
 * ten new recovery codes, which are answered once. The step of the code that confirmed it is
 * taken.
 */
export function confirmApp(kernel: Kernel, key: Uint8Array, user: Id, secret: Uint8Array, step: number): string[] {
  removeSecondStep(kernel, user);
  const folder = folderOf(kernel, "sign-in", user, true)!;
  sealedInto(kernel, key, folder.id, "totp", secret, { last: step, at: iso(Date.now()) });
  return keepRecovery(kernel, folder.id);
}

/** A22: ten new recovery codes in place of those the user had. */
export function newRecovery(kernel: Kernel, user: Id): string[] {
  const folder = folderOf(kernel, "sign-in", user, true)!;
  const there = kernel.child(folder.id, "recovery");
  if (there !== null) kernel.remove(there.id);
  return keepRecovery(kernel, folder.id);
}

function keepRecovery(kernel: Kernel, folder: Id): string[] {
  const { codes, digests } = newRecoveryCodes();
  kernel.create({ parent_id: folder, doc: { name: "recovery", type: RECOVERY, codes: digests, at: iso(Date.now()) } });
  return codes;
}

/** Whether the user had a second step, which is gone with its recovery codes and an app being added. */
export function removeSecondStep(kernel: Kernel, user: Id): boolean {
  const folder = folderOf(kernel, "sign-in", user, false);
  if (folder === null) return false;
  let had = false;
  for (const name of ["totp", "recovery", "totp-pending"]) {
    const there = kernel.child(folder.id, name);
    if (there === null) continue;
    if (name === "totp") had = true;
    kernel.remove(there.id);
  }
  return had;
}

/**
 * A22: whether the code is the user's second step, and how: a code of its app, after the last
 * one taken, or one of its recovery codes; either is taken, so that it is good once. Asked in
 * the transaction that does what the step lets in.
 */
export function takeStep(kernel: Kernel, key: Uint8Array, user: Id, code: string): "totp" | "recovery" | null {
  const totp = secondStepOf(kernel, user);
  if (totp === null) return null;
  const secret = secretOf(key, totp);
  const last = typeof totp.doc.last === "number" ? totp.doc.last : 0;
  const step = secret === null ? null : totpStep(secret, code.trim(), last);
  if (step !== null) {
    kernel.update(totp.id, { doc: { ...totp.doc, last: step } });
    return "totp";
  }
  const recovery = kernel.child(totp.parent_id!, "recovery");
  const codes = recovery !== null && Array.isArray(recovery.doc.codes) ? recovery.doc.codes.map(String) : [];
  const digest = recoveryDigest(code);
  if (recovery === null || !codes.includes(digest)) return null;
  kernel.update(recovery.id, { doc: { ...recovery.doc, codes: codes.filter(kept => kept !== digest) } });
  return "recovery";
}

// ---- Passkeys (A18 to A20) ----

/**
 * A18: a passkey of a user, in its folder under `sign-in`, found by the id the device gives it:
 * its urn is `passkey/<the SHA-256 of that id, in hex>`, so that one id is one user's passkey.
 */
export function keepPasskey(kernel: Kernel, user: Id, passkey: { id: Uint8Array; key: PasskeyKey; counter: number; label: string }): Atom {
  const digest = createHash("sha256").update(passkey.id).digest("hex");
  if (kernel.byUrn(`passkey/${digest}`) !== null) throw new AtomError("input.invalid", "a passkey Atom keeps already");
  const folder = folderOf(kernel, "sign-in", user, true)!;
  return kernel.create({
    parent_id: folder.id,
    doc: { name: `passkey-${digest.slice(0, 16)}`, type: PASSKEY, label: passkey.label, credential: Buffer.from(passkey.id).toString("base64url"), key: passkey.key.jwk, alg: passkey.key.alg, counter: passkey.counter, at: iso(Date.now()), used: null },
    urn: `passkey/${digest}`,
  });
}

/** A18: the passkey a device names by its id, and its user; only one in a user's folder under `sign-in`; else null. */
export function passkeyOf(kernel: Kernel, id: Uint8Array): { passkey: Atom; user: Atom; key: PasskeyKey } | null {
  const passkey = kernel.byUrn(`passkey/${createHash("sha256").update(id).digest("hex")}`);
  if (passkey === null || passkey.type !== PASSKEY) return null;
  const folder = passkey.parent_id === null ? null : kernel.get(passkey.parent_id);
  const user = folder === null || folder.parent_id !== kernel.byUrn("sign-in")?.id ? null : kernel.get(folder.name);
  if (user === null || user.type !== USER) return null;
  return { passkey, user, key: { jwk: passkey.doc.key as Record<string, string>, alg: passkey.doc.alg as PasskeyKey["alg"] } };
}

/**
 * A19: a counter that is not zero has to grow; a counter of zero, kept and given, is a device
 * that does not count. Asked in the transaction that signs in, and kept with when it was used.
 */
export function passkeyUsed(kernel: Kernel, passkey: Atom, counter: number): void {
  const kept = typeof passkey.doc.counter === "number" ? passkey.doc.counter : 0;
  if ((kept !== 0 || counter !== 0) && !(counter > kept)) throw new AtomError("sign_in.refused");
  kernel.update(passkey.id, { doc: { ...passkey.doc, counter, used: iso(Date.now()) } });
}

/** The ids of a user's passkeys, as the device gave them, so that a device does not make a second one. */
export function passkeyIdsOf(kernel: Kernel, user: Id): string[] {
  const folder = folderOf(kernel, "sign-in", user, false);
  if (folder === null) return [];
  return kernel.children(folder.id, { limit: 1000 }).atoms.filter(way => way.type === PASSKEY && typeof way.doc.credential === "string").map(way => String(way.doc.credential));
}

/** The administrators, by the members of `group/administrators`. */
export function administrators(kernel: Kernel): Id[] {
  const members = kernel.byUrn("group/administrators/members");
  if (members === null) return [];
  const found: Id[] = [];
  let after: string | undefined;
  do {
    const page = kernel.children(members.id, { limit: 1000, after });
    for (const member of page.atoms) if (kernel.get(member.name)?.type === USER) found.push(member.name);
    after = page.next ?? undefined;
  } while (after !== undefined);
  return found;
}

/** A38: whether no administrator has a way to sign in. */
export function nobodyCanSignIn(kernel: Kernel): boolean {
  return !administrators(kernel).some(user => hasWay(kernel, user));
}

// ---- Sessions (A6 to A8) ----

export interface SessionNumbers {
  idleDays: number;
  latestDays: number;
}

/** A7: the numbers of `settings/sign-in`, 14 and 90 days unless set. */
export function sessionNumbers(kernel: Kernel): SessionNumbers {
  const session = (kernel.byUrn("settings/sign-in")?.doc.session ?? {}) as JsonObject;
  const days = (value: unknown, otherwise: number) => (typeof value === "number" && value > 0 && value <= 3650 ? value : otherwise);
  return { idleDays: days(session.idle_days, 14), latestDays: days(session.latest_days, 90) };
}

/** A8: an ended session is remembered this long, so that it is told from one never given. */
const REMEMBERED_DAYS = 90;

/** A53: a user has at most this many sessions on. */
export const SESSIONS_AT_MOST = 100;

/**
 * A7: when a session ended — when it was ended, at its latest end, or when it was not used
 * for the idle time — or null while it is on.
 */
export function endedAt(session: Atom, idleDays: number, now = Date.now()): number | null {
  if (typeof session.doc.ended === "string") return Date.parse(session.doc.ended);
  const lapsed = Math.min(Date.parse(String(session.doc.ends)), Date.parse(String(session.doc.used)) + idleDays * DAY);
  return now < lapsed ? null : lapsed;
}

/** A6: a session, and its token, shown once; only its digest is kept, as its urn. */
export function makeSession(kernel: Kernel, user: Id, how: string): { token: string; session: Atom } {
  const token = newToken();
  const digest = digestOf(token);
  const now = Date.now();
  const { latestDays, idleDays } = sessionNumbers(kernel);
  const folder = folderOf(kernel, "sessions", user, true)!;
  // A8: what ended longer ago than it is remembered goes; A53: past a hundred on, the one used
  // longest ago ends, and past a hundred ended, the one that ended longest ago goes.
  const on: Atom[] = [];
  const gone: { session: Atom; ended: number }[] = [];
  let after: string | undefined;
  do {
    const page = kernel.children(folder.id, { limit: 1000, after });
    for (const session of page.atoms) {
      if (session.type !== SESSION) continue;
      const ended = endedAt(session, idleDays, now);
      if (ended === null) on.push(session);
      else if (now - ended > REMEMBERED_DAYS * DAY) kernel.remove(session.id);
      else gone.push({ session, ended });
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
  on.sort((a, b) => String(a.doc.used).localeCompare(String(b.doc.used)));
  for (const session of on.slice(0, Math.max(0, on.length - (SESSIONS_AT_MOST - 1)))) {
    endSession(kernel, session, "too many sessions");
    gone.push({ session, ended: now });
  }
  gone.sort((a, b) => a.ended - b.ended);
  for (const { session } of gone.slice(0, Math.max(0, gone.length - SESSIONS_AT_MOST))) kernel.remove(session.id);
  const session = kernel.create({
    parent_id: folder.id,
    doc: { name: digest.slice(0, 16), type: SESSION, began: iso(now), used: iso(now), ends: iso(now + latestDays * DAY), how },
    urn: `session/${digest}`,
  });
  return { token, session };
}

export type Found = { state: "on"; user: Atom; session: Atom; digest: string } | { state: "ended"; session?: Atom } | { state: "unknown" };

/**
 * A7, A8: the session a token is the token of. It has ended when it was ended, when it was
 * not used for the idle time, at its latest end, or when its user is switched off; it is
 * unknown when Atom never gave it, or its user was removed with it.
 */
export function sessionOf(kernel: Kernel, token: string): Found {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return { state: "unknown" };
  const digest = digestOf(token);
  const session = kernel.byUrn(`session/${digest}`);
  if (session === null || session.type !== SESSION) return { state: "unknown" };
  // Only what lies in a user's folder under `sessions` is a session.
  const folder = session.parent_id === null ? null : kernel.get(session.parent_id);
  const owner = folder === null || folder.parent_id !== kernel.byUrn("sessions")?.id ? null : kernel.get(folder.name);
  if (owner === null || owner.type !== USER) return { state: "unknown" };
  if (typeof session.doc.ended === "string") return { state: "ended" };
  // A4: a session of a user found switched off is ended there and then (askerOf writes it): on again, it stays ended.
  if (owner.doc.off === true) return { state: "ended", session };
  if (endedAt(session, sessionNumbers(kernel).idleDays) !== null) return { state: "ended" };
  return { state: "on", user: owner, session, digest };
}

/** A30: when a session or a token was last used is written at most once a minute. */
export function used(kernel: Kernel, atom: Atom): void {
  const now = Date.now();
  if (now - Date.parse(String(atom.doc.used)) < 60_000) return;
  kernel.update(atom.id, { doc: { ...atom.doc, used: iso(now) } });
}

/**
 * A7: a session ends; it is remembered as ended (A8). Whether it ended one: one that was ended
 * is left as it is, and one that lapsed is written as ended when it lapsed, so that A8 and A53
 * count from then, and a longer idle time set later does not bring it back.
 */
export function endSession(kernel: Kernel, session: Atom, why: string): boolean {
  if (typeof session.doc.ended === "string") return false;
  const lapsed = endedAt(session, sessionNumbers(kernel).idleDays);
  const at = lapsed === null || Number.isNaN(lapsed) ? Date.now() : lapsed;
  kernel.update(session.id, { doc: { ...session.doc, ended: iso(at), why } });
  return lapsed === null;
}

/** A4: every session and every token of a user ends, as when it is switched off. */
export function endAllOf(kernel: Kernel, user: Id, why: string): void {
  for (const session of everyOne(kernel, "sessions", user, SESSION)) endSession(kernel, session, why);
  for (const token of everyOne(kernel, "tokens", user, TOKEN)) endToken(kernel, token, why);
}

/** Every atom of a type in a user's folder under `sessions` or `tokens`. */
export function everyOne(kernel: Kernel, urn: "sessions" | "tokens", user: Id, type: string): Atom[] {
  const folder = folderOf(kernel, urn, user, false);
  if (folder === null) return [];
  const found: Atom[] = [];
  let after: string | undefined;
  do {
    const page = kernel.children(folder.id, { limit: 1000, after });
    found.push(...page.atoms.filter(atom => atom.type === type));
    after = page.next ?? undefined;
  } while (after !== undefined);
  return found;
}

// ---- Tokens (A31 to A34, A54) ----

/** A54: a user has at most this many tokens on, and keeps at most this many ended. */
export const TOKENS_AT_MOST = 100;

/** A32: a token ends a year after it is made at the latest. */
export const TOKEN_DAYS_AT_MOST = 365;

/** What a token may do (A33): permissions by name, and, when it names atoms, only on them and below them. */
export interface TokenSpec {
  label: string;
  permissions: string[];
  atoms: Id[] | null;
  days: number;
}

/** A32: when a token ended — when it was ended, or at its end — or null while it is on. */
export function tokenEndedAt(token: Atom, now = Date.now()): number | null {
  if (typeof token.doc.ended === "string") return Date.parse(token.doc.ended);
  const ends = Date.parse(String(token.doc.ends));
  return now < ends ? null : ends;
}

/**
 * A31, A32, A54: a token for the user, shown once; only its digest is kept, as its urn. What
 * ended longer ago than it is remembered goes, and past a hundred ended, the one that ended
 * longest ago; with a hundred on, no other is made.
 */
export function makeToken(kernel: Kernel, user: Id, spec: TokenSpec): { token: string; atom: Atom } {
  const now = Date.now();
  const folder = folderOf(kernel, "tokens", user, true)!;
  let on = 0;
  const gone: { token: Atom; ended: number }[] = [];
  for (const token of everyOne(kernel, "tokens", user, TOKEN)) {
    const ended = tokenEndedAt(token, now);
    if (ended === null) on++;
    else if (now - ended > REMEMBERED_DAYS * DAY || Number.isNaN(ended)) kernel.remove(token.id);
    else gone.push({ token, ended });
  }
  if (on >= TOKENS_AT_MOST) throw new AtomError("token.too_many", String(TOKENS_AT_MOST));
  gone.sort((a, b) => a.ended - b.ended);
  for (const { token } of gone.slice(0, Math.max(0, gone.length - TOKENS_AT_MOST))) kernel.remove(token.id);
  const token = newProgramToken();
  const digest = digestOf(token);
  const atom = kernel.create({
    parent_id: folder.id,
    doc: { name: digest.slice(0, 16), type: TOKEN, label: spec.label, permissions: spec.permissions, atoms: spec.atoms, made: iso(now), used: null, ends: iso(now + spec.days * DAY) },
    urn: `token/${digest}`,
  });
  return { token, atom };
}

export type FoundToken = { state: "on"; user: Atom; token: Atom } | { state: "ended"; token?: Atom } | { state: "unknown" };

/**
 * A31, A32: the token text is the token of. One whose shape or check fails is unknown before
 * anything is looked up; one that was ended, is past its end, or whose user is switched off
 * has ended.
 */
export function tokenOf(kernel: Kernel, text: string): FoundToken {
  if (!programTokenShape(text)) return { state: "unknown" };
  const token = kernel.byUrn(`token/${digestOf(text)}`);
  if (token === null || token.type !== TOKEN) return { state: "unknown" };
  const folder = token.parent_id === null ? null : kernel.get(token.parent_id);
  const owner = folder === null || folder.parent_id !== kernel.byUrn("tokens")?.id ? null : kernel.get(folder.name);
  if (owner === null || owner.type !== USER) return { state: "unknown" };
  // A4: a token of a user found switched off is ended there and then (askerOf writes it).
  if (owner.doc.off === true && typeof token.doc.ended !== "string") return { state: "ended", token };
  if (tokenEndedAt(token) !== null) return { state: "ended" };
  return { state: "on", user: owner, token };
}

/** A32: a token ends, and is remembered as ended. Whether it ended one; one past its end is written as ended then. */
export function endToken(kernel: Kernel, token: Atom, why: string): boolean {
  if (typeof token.doc.ended === "string") return false;
  const lapsed = tokenEndedAt(token);
  const at = lapsed === null || Number.isNaN(lapsed) ? Date.now() : lapsed;
  kernel.update(token.id, { doc: { ...token.doc, ended: iso(at), why } });
  return lapsed === null;
}

/** A4: a user that is removed takes its ways, its sessions and its tokens with it. */
export function forgetUser(kernel: Kernel, user: Id): void {
  for (const urn of ["sign-in", "sessions", "tokens"] as const) {
    const folder = folderOf(kernel, urn, user, false);
    if (folder !== null) kernel.remove(folder.id);
  }
}

function iso(time: number): string {
  return new Date(time).toISOString();
}
