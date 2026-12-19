// A proof of who asks given ahead of the request it proves (A27): by a passkey, or by signing in
// again at a provider. It is a ticket: good once, for five minutes, for the user and the
// session that gave it, and kept in the process by its digest.

import type { Id } from "../../../contract/model";
import { digestOf, newToken, same } from "../secrets";
import type { Gate, Proof } from "./gate";

/** A27: a proof is used within five minutes; at most this many wait, and this many of one user. */
export const PROOF_MINUTES = 5;
const PROOFS_AT_MOST = 10_000;
const PROOFS_OF_ONE_AT_MOST = 10;

/** A27: a ticket for the user and the session, shown once. */
export async function newProof(gate: Gate, user: Id, session: string): Promise<{ proof: string; until: number }> {
  const now = Date.now();
  const proof = newToken();
  const until = now + PROOF_MINUTES * 60_000;
  const entry: Proof = { user, session, until };
  if (gate.ephemeral !== null) {
    await gate.ephemeral.put("proof", digestOf(proof), entry, until, PROOFS_AT_MOST, now);
    return { proof, until };
  }
  for (const [digest, waiting] of gate.proofs) if (now > waiting.until) gate.proofs.delete(digest);
  const theirs = [...gate.proofs].filter(([, waiting]) => waiting.user === user);
  for (const [digest] of theirs.slice(0, Math.max(0, theirs.length - (PROOFS_OF_ONE_AT_MOST - 1)))) gate.proofs.delete(digest);
  while (gate.proofs.size >= PROOFS_AT_MOST) gate.proofs.delete(gate.proofs.keys().next().value!);
  gate.proofs.set(digestOf(proof), entry);
  return { proof, until };
}

/** A27: whether the ticket proves this user in this session now; taken whatever the answer, so that it is good once. */
export async function takeProof(gate: Gate, ticket: string, user: Id, session: string | undefined): Promise<boolean> {
  const digest = digestOf(ticket);
  if (gate.ephemeral !== null) {
    const opened = await gate.ephemeral.consume<Proof>("proof", digest);
    if (opened === null) return false;
    const waiting = opened.data;
    return session !== undefined && Date.now() <= waiting.until && waiting.user === user && same(waiting.session, session);
  }
  const waiting = gate.proofs.get(digest);
  gate.proofs.delete(digest);
  return waiting !== undefined && session !== undefined && Date.now() <= waiting.until && waiting.user === user && same(waiting.session, session);
}
