// AG14: shared submission path for answering a held call from Waiting (`/waiting/<id>`) or Home.
// Kept out of `asks.ts` so Home's entry chunk stays lean (SH4) until Waiting items are shown.

import { api } from "./api";
import { answerError } from "./asks";
import { removeHeldCallLocal } from "./asks-more";
import { me } from "./state";

export type HeldCallAnswerOutcome =
  | { kind: "allowed" }
  | { kind: "refused" }
  | { kind: "failed"; failure?: string }
  | { kind: "session_ended" }
  | { kind: "needs_proof"; code: string }
  | { kind: "stale" }
  | { kind: "gone" }
  | { kind: "error"; code?: string };

/**
 * Answers a held call from Waiting (`/waiting/<id>`) or Home.
 * Keeps double-submit semantics, status handling, and local removal identical across both views.
 */
export async function submitHeldCallAnswer(
  id: string,
  choice: "allow" | "refuse",
  proofBody: { proof?: string; current?: string; code?: string } = {},
): Promise<HeldCallAnswerOutcome | null> {
  const who = me.value?.id;
  if (!who) return null;
  const res = await api<{ outcome?: string; failure?: string; error?: string }>(
    `/api/v1/held-calls/${encodeURIComponent(id)}/answer`,
    { method: "POST", body: { answer: choice, ...proofBody } },
  );
  if (me.value?.id !== who) return null;
  if (res.ok) {
    removeHeldCallLocal(id);
    if (choice === "refuse") return { kind: "refused" };
    if (res.data?.outcome === "failed") return { kind: "failed", failure: res.data.failure };
    return { kind: "allowed" };
  }
  const code = answerError(res);
  if (res.status === 401 && (code === "session.ended" || code === "session.unknown")) {
    return { kind: "session_ended" };
  }
  if (res.status === 401 && (code === "sign_in.again" || code === "sign_in.step_required")) {
    return { kind: "needs_proof", code };
  }
  if (res.status === 409 && code === "held_call.stale") {
    removeHeldCallLocal(id);
    return { kind: "stale" };
  }
  if (res.status === 404 || res.status === 410) {
    removeHeldCallLocal(id);
    return { kind: "gone" };
  }
  return { kind: "error", code };
}
