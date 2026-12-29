// The settings of sign-in, for the administrators (A7, A15, A44, W4): seen as they are in effect,
// and changed with the permission on `settings/sign-in` and proof of the one who asks.

import { AtomError, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { writingAs } from "../asker";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { sessionNumbers } from "../store/sessions";
import { TRIES_RANGE, triesOf } from "../throttle";
import { keepsAWay, WAYS, waysOn } from "./kept";
import { proven } from "./proof";
import { mayOn, withSession } from "./shared";


/** A44, A7, A15: the settings as they are in effect: a way is on only when it is said to be, a number not set is its default. */
async function settingsOf(kernel: KernelReader) {
  const doc = (await kernel.byUrn("settings/sign-in"))!.doc;
  const { idleDays, latestDays } = await sessionNumbers(kernel);
  const tries = triesOf(doc);
  return {
    ways: await waysOn(kernel),
    session: { idle_days: idleDays, latest_days: latestDays },
    tries: { free: tries.free, first_wait_seconds: tries.firstWaitSeconds, longest_wait_seconds: tries.longestWaitSeconds },
  };
}

/** What a part of the body says: an object of the fields named, each as `check` takes it, or nothing. */
function part<T>(body: JsonObject, name: string, fields: readonly string[], check: (field: string, value: unknown) => T): Partial<Record<string, T>> {
  const value = body[name];
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AtomError("input.invalid", `${name}: an object`);
  const said: Partial<Record<string, T>> = {};
  for (const [field, given] of Object.entries(value)) {
    if (!fields.includes(field)) throw new AtomError("input.invalid", `${name}: ${field} is not a setting`);
    said[field] = check(field, given);
  }
  return said;
}

function whole(name: string, least: number, most: number) {
  return (field: string, value: unknown): number => {
    if (!Number.isInteger(value) || (value as number) < least || (value as number) > most) throw new AtomError("input.invalid", `${name}.${field}: a whole number from ${least} to ${most}`);
    return value as number;
  };
}

/** A44, W4: the settings of sign-in, with system.get on them. */
export const seeSignInSettings = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, false);
  return kernel.reading(async tx => {
    await mayOn(tx, asker, "system.get", "settings/sign-in");
    return answer(await settingsOf(tx));
  });
};

/**
 * A44, A7, A15, A27, W4: the settings of sign-in changed, with system.edit on them and proof:
 * what is said replaces what is in effect, what is not said stays; one way that signs in alone
 * the one who asks keeps (A38), and a try waits at least a second, never less the second time than the first.
 */
export const setSignInSettings = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  await kernel.reading(tx => mayOn(tx, asker, "system.edit", "settings/sign-in"));
  for (const key of Object.keys(body)) if (!["ways", "session", "tries", "current", "code"].includes(key)) throw new AtomError("input.invalid", `${key} is not a setting`);
  const ways = part(body, "ways", WAYS, (field, value) => {
    if (typeof value !== "boolean") throw new AtomError("input.invalid", `ways.${field}: true or false`);
    return value;
  });
  const session = part(body, "session", ["idle_days", "latest_days"], whole("session", 1, 3650));
  const tries = part(body, "tries", ["free", "first_wait_seconds", "longest_wait_seconds"], (field, value) => {
    const [least, most] = TRIES_RANGE[field as keyof typeof TRIES_RANGE];
    return whole("tries", least, most)(field, value);
  });
  // A38: the one who changes them keeps a way of its own that signs in alone, so that a change shuts nobody out who could set it back;
  // asked before the proof, so that a refused change takes no code, and again as it changes.
  const checked = async (tx: KernelReader) => {
    const now = await settingsOf(tx);
    const next = { ways: { ...now.ways, ...ways }, session: { ...now.session, ...session }, tries: { ...now.tries, ...tries } };
    await keepsAWay(gate, asker.user, next.ways, {}, true, tx);
    if (next.tries.first_wait_seconds > next.tries.longest_wait_seconds) throw new AtomError("input.invalid", "tries: the first wait is not longer than the longest");
    return next;
  };
  await kernel.reading(checked);
  await proven(gate, req, asker.user, body);
  const changed = await writingAs(kernel, asker, async tx => {
    await mayOn(tx, asker, "system.edit", "settings/sign-in");
    const atom = (await tx.byUrn("settings/sign-in"))!;
    const next = await checked(tx);
    await tx.update(atom.id, { doc: { ...atom.doc, ...next } });
    return settingsOf(tx);
  });
  return answer(changed);
};
