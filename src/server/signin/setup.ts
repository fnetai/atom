// The setup code (A38, A39), and an administrator let back in from this machine (A55).

import { chmodSync, closeSync, openSync, rmSync, writeSync } from "node:fs";
import { type Atom, AtomError, type Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { bodyOf, OTHER_BODY_LIMIT, welcome } from "../changes";
import { digestOf, newCode, same } from "../secrets";
import { addressOf, type Handler, type Log } from "../serve";
import { isLoopback } from "../settings";
import { everyOne, folderOf, SESSION, TOKEN } from "../store/folders";
import { checkPassword, hashOf, keepPassword, passwordOf } from "../store/passwords";
import { removeSecondStep, secondStepOf } from "../store/second-step";
import { endSession } from "../store/sessions";
import { tokenEndedAt } from "../store/tokens";
import { administrators, nobodyCanSignIn, userNamed } from "../store/users";
import { addressKey, triesOf } from "../throttle";
import { fromAtom, type Gate, overPlainHttp } from "./gate";
import { signedIn } from "./session";

/** A38: the setup code is good for an hour. */
const SETUP_HOURS = 1;

/** A39: the administrator named so, or the first user, made in the administrators and in `authenticated`. */
function setupUser(kernel: Kernel, name: string): Id {
  const there = userNamed(kernel, name);
  if (there !== null) {
    if (!administrators(kernel).includes(there.id)) throw new AtomError("setup.refused");
    return there.id;
  }
  const users = kernel.byUrn("users")!;
  const user = kernel.create({ parent_id: users.id, doc: { name, type: "atom.user" } });
  welcome(kernel, user, { user: user.id, how: "session" });
  kernel.create({ parent_id: kernel.byUrn("group/administrators/members")!.id, doc: { name: user.id, type: "atom.group.member" } });
  return user.id;
}

/**
 * A55: what letting an administrator back in leaves as it was, for it to look at: its tokens
 * on, and its passkeys, either of which whoever took its account may have made.
 */
function staysOf(kernel: Kernel, user: Id): { tokens: { id: Id; name: unknown; made: unknown }[]; passkeys: { id: Id; name: unknown; at: unknown }[] } {
  const tokens = everyOne(kernel, "tokens", user, TOKEN)
    .filter(token => tokenEndedAt(token) === null)
    .map(token => ({ id: token.id, name: token.doc.label, made: token.doc.made }));
  const folder = folderOf(kernel, "sign-in", user, false);
  const passkeys = (folder === null ? [] : kernel.children(folder.id, { limit: 1000 }).atoms)
    .filter(way => way.type === "atom.user.passkey")
    .map(way => ({ id: way.id, name: way.doc.label, at: way.doc.at }));
  return { tokens, passkeys };
}

/**
 * A55, DI2: what `AVIOOS_RECOVER` says of the administrator it names, past its name: the first 16 hex
 * digits of a digest of how it signs in now, so that the value is good for that state alone,
 * and one left behind after it was taken gives nothing.
 */
export function recoveryStamp(kernel: Kernel, user: Id): string {
  const now = `${user}\n${passwordOf(kernel, user) ?? ""}\n${secondStepOf(kernel, user)?.doc.at ?? ""}`;
  return digestOf(`atom recover\n${now}`).slice(0, 16);
}

/**
 * A38: while no administrator has a way to sign in, a setup code: written to `<store>.setup`
 * for its owner alone, said in the log when Atom's output is a terminal; for a store in
 * memory, only said. A new start gives a new one.
 */
export function setupCodeFor(gate: Gate, store: string, log: Log, terminal = Boolean(process.stdout.isTTY), recover: string | null = null): void {
  // A55: an administrator who lost its second step is let back in from this machine, said for one
  // start, as `<name>:<stamp>`; said by its name alone, Atom says the stamp and does not start.
  let recovering: Atom | null = null;
  if (recover !== null) {
    // A name that has a colon in it is a name alone when it is a user's name as it is.
    const whole = gate.kernel.reading(() => userNamed(gate.kernel, recover)) !== null;
    const colon = whole ? -1 : recover.lastIndexOf(":");
    const name = colon < 0 ? recover : recover.slice(0, colon);
    const said = colon < 0 ? null : recover.slice(colon + 1);
    const user = gate.kernel.reading(() => userNamed(gate.kernel, name));
    const administrator = user !== null && gate.kernel.reading(() => administrators(gate.kernel)).includes(user.id);
    const stamp = administrator ? gate.kernel.reading(() => recoveryStamp(gate.kernel, user!.id)) : null;
    if (said === null) {
      if (stamp === null) throw new AtomError("settings.invalid", "AVIOOS_RECOVER names no administrator");
      throw new AtomError("settings.invalid", `AVIOOS_RECOVER is said with how ${name} signs in now: start once with AVIOOS_RECOVER=${name}:${stamp}`);
    }
    // One left behind, or said for a state that is no longer, gives nothing, and stops nothing.
    if (stamp === null || !same(said, stamp)) log.info("AVIOOS_RECOVER is said for what the store no longer has: nothing is given");
    else recovering = user;
  }
  const file = store === ":memory:" ? null : `${store}.setup`;
  if (recovering === null && !gate.kernel.reading(() => nobodyCanSignIn(gate.kernel))) {
    // A code of a start before, not taken, is no code now: its file goes.
    if (file !== null) rmSync(file, { force: true });
    return;
  }
  const code = newCode();
  if (file !== null) {
    rmSync(file, { force: true });
    const handle = openSync(file, "wx", 0o600);
    try {
      writeSync(handle, `${code}\n`);
    } finally {
      closeSync(handle);
    }
    chmodSync(file, 0o600);
  }
  gate.setup = { code, until: Date.now() + SETUP_HOURS * 3600_000, file, ...(recovering === null ? {} : { for: recovering.id }) };
  const why = recovering === null ? "no administrator can sign in" : `${recovering.name} is let back in from this machine`;
  if (file !== null) log.info(`${why}: the setup code is in ${file}, good for an hour`);
  if (file === null || terminal) log.info(`the setup code: ${code}`);
}

/** A38, A39, A55: the setup code, a name and a password: the first administrator, or one let back in. */
export const setUp = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  fromAtom(gate, req);
  if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  // A39: only on this machine: a loopback address, and a loopback name in Host.
  if (!isLoopback(addressOf(req)) || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(req.headers.get("host") ?? "")) {
    throw new AtomError("setup.refused");
  }
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const settings = kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc);
  gate.addresses.begin(`setup ${addressKey(addressOf(req))}`, triesOf(settings));
  const setup = gate.setup;
  if (setup === null || Date.now() > setup.until) throw new AtomError("setup.refused");
  if (typeof body.code !== "string" || !same(body.code, setup.code)) throw new AtomError("sign_in.refused");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name === "") throw new AtomError("input.invalid", "name");
  const password = checkPassword(body.password);
  const hash = await hashOf(gate.key, password);
  return signedIn(gate, null, "setup", 201, () => {
    // One transaction: a second one, or one after an administrator has a way, is refused.
    if (gate.setup !== setup) throw new AtomError("setup.refused");
    if (setup.for !== undefined) {
      // A55: the code lets one administrator back in: a new password, its second step
      // gone with its recovery codes, its sessions ended.
      const user = userNamed(kernel, name);
      if (user === null || user.id !== setup.for || !administrators(kernel).includes(user.id)) throw new AtomError("setup.refused");
      keepPassword(kernel, user.id, hash);
      removeSecondStep(kernel, user.id);
      // As a new password does (A28): its sessions end, its tokens stay.
      for (const session of everyOne(kernel, "sessions", user.id, SESSION)) endSession(kernel, session, "let back in");
      return user.id;
    }
    if (!nobodyCanSignIn(kernel)) throw new AtomError("setup.refused");
    const user = setupUser(kernel, name);
    keepPassword(kernel, user, hash);
    return user;
  }, () => {
    // Once the transaction holds: the code is taken, and its file goes.
    gate.setup = null;
    if (setup.file !== null) rmSync(setup.file, { force: true });
  }, undefined, who => (setup.for === undefined ? {} : { stays: staysOf(kernel, who) }));
};

