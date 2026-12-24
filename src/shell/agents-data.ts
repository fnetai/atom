// AG4, AG5, AG11, AG13: lazily loaded client & state for You › Agents, Agent detail,
// and Stop all agents (registers sign-out cleanup via announce.ts; zero bytes in Home, SH4).

import { signal } from "@preact/signals";
import { onSignOutClean } from "./announce";
import { api, type Answer } from "./api";
import { remoteSignOut } from "./session";
import { me } from "./state";
import type { ProofPayload } from "./vault-data";
import type { HoldRuleItem } from "./agent-words";

export interface AgentKeySummary {
  id: string;
  name: string;
  permissions: string[];
  atoms: string[] | null;
  made: string;
  used: string | null;
  ends: string;
}

export interface AgentPlaceSummary {
  shown: Array<{ id: string; name: string; type: string }>;
  hidden: number;
}

export interface AgentSummary {
  id: string;
  name: string;
  description: string | null;
  permissions: string[];
  atoms: string[] | null;
  places?: AgentPlaceSummary | null;
  holds: HoldRuleItem[];
  until: string;
  made: string;
  widened: string;
  stopped: string | null;
  used: string | null;
}

export interface AgentDetail extends AgentSummary {
  keys: AgentKeySummary[];
}

export interface MintedAgentKey extends AgentKeySummary {
  token: string;
}

export interface CreatedAgentResult extends AgentDetail {
  key?: MintedAgentKey;
}

export const myAgentsList = signal<AgentSummary[] | null>(null);
export const myAgentsError = signal<string | null>(null);
export const myAgentsSeq = signal(0);

let listGen = 0;

onSignOutClean(() => {
  listGen++;
  myAgentsList.value = null;
  myAgentsError.value = null;
  myAgentsSeq.value = 0;
});

export function bumpAgentsChanged(): void {
  myAgentsSeq.value++;
}

/** Confirms a 401 from a session-only route against `/api/v1/me` before calling `remoteSignOut()`. */
export async function signOutIfSessionEnded(code?: string): Promise<boolean> {
  if (code === "sign_in.again") return false;
  const check = await api<{ guest?: boolean; user?: { id: string } }>("/api/v1/me", { passive: true });
  if (check.status === 401 || check.data?.guest === true || check.data?.user == null) {
    remoteSignOut();
    return true;
  }
  return false;
}

export async function loadMyAgents(passive = false): Promise<AgentSummary[] | null> {
  const who = me.value?.id;
  if (!who) return null;
  const gen = ++listGen;
  const res = await api<{ agents: AgentSummary[]; error?: string }>("/api/v1/me/agents", passive ? { passive: true } : {});
  if (gen !== listGen || me.value?.id !== who) return null;
  if (res.status === 401) {
    const ended = await signOutIfSessionEnded(res.data?.error);
    if (!ended && gen === listGen && me.value?.id === who && !passive) {
      myAgentsError.value = null;
      myAgentsList.value = [];
    }
    return null;
  }
  if (!res.ok || res.data === null) {
    if (!passive) myAgentsError.value = res.data?.error ?? "network.failed";
    return null;
  }
  myAgentsError.value = null;
  myAgentsList.value = res.data.agents;
  return res.data.agents;
}

export function fetchMyAgent(id: string, passive = false): Promise<Answer<AgentDetail & { error?: string }>> {
  return api<AgentDetail & { error?: string }>(`/api/v1/me/agents/${encodeURIComponent(id)}`, passive ? { passive: true } : {});
}

export function createMyAgent(
  payload: {
    name: string;
    description?: string;
    permissions: string[];
    atoms?: string[] | null;
    holds?: HoldRuleItem[];
    until: string;
    key_name?: string;
    key_days?: number;
  } & ProofPayload,
): Promise<Answer<CreatedAgentResult & { error?: string; message?: string }>> {
  return api<CreatedAgentResult & { error?: string; message?: string }>("/api/v1/me/agents", {
    method: "POST",
    body: payload,
  });
}

export function patchMyAgent(
  id: string,
  payload: {
    name?: string;
    description?: string;
    permissions?: string[];
    atoms?: string[] | null;
    holds?: HoldRuleItem[];
    until?: string;
  } & Partial<ProofPayload>,
): Promise<Answer<AgentDetail & { error?: string; message?: string }>> {
  return api<AgentDetail & { error?: string; message?: string }>(`/api/v1/me/agents/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: payload,
  });
}

export function stopMyAgent(id: string): Promise<Answer<AgentSummary & { error?: string }>> {
  return api<AgentSummary & { error?: string }>(`/api/v1/me/agents/${encodeURIComponent(id)}/stop`, {
    method: "POST",
    body: {},
  });
}

export function stopAllMyAgents(): Promise<Answer<{ stopped: number; error?: string }>> {
  return api<{ stopped: number; error?: string }>("/api/v1/me/agents/stop", {
    method: "POST",
    body: {},
  });
}

export function startMyAgent(
  id: string,
  payload: { until?: string } & ProofPayload,
): Promise<Answer<AgentSummary & { error?: string; message?: string }>> {
  return api<AgentSummary & { error?: string; message?: string }>(`/api/v1/me/agents/${encodeURIComponent(id)}/start`, {
    method: "POST",
    body: payload,
  });
}

export function removeMyAgent(id: string): Promise<Answer<{ removed: boolean; error?: string }>> {
  return api<{ removed: boolean; error?: string }>(`/api/v1/me/agents/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function createMyAgentKey(
  id: string,
  payload: { name: string; days?: number } & ProofPayload,
): Promise<Answer<MintedAgentKey & { error?: string; message?: string }>> {
  return api<MintedAgentKey & { error?: string; message?: string }>(`/api/v1/me/agents/${encodeURIComponent(id)}/keys`, {
    method: "POST",
    body: payload,
  });
}

export function removeMyAgentKey(id: string, keyId: string): Promise<Answer<{ ended: number; error?: string }>> {
  return api<{ ended: number; error?: string }>(`/api/v1/me/agents/${encodeURIComponent(id)}/keys/${encodeURIComponent(keyId)}`, {
    method: "DELETE",
  });
}

export function stopAnyAgentAsAdmin(id: string): Promise<Answer<{ id: string; name: string; stopped: unknown; error?: string }>> {
  return api<{ id: string; name: string; stopped: unknown; error?: string }>(`/api/v1/agents/${encodeURIComponent(id)}/stop`, {
    method: "POST",
    body: {},
  });
}

export function putBackAgentChange(
  agentId: string,
  changeId: string,
): Promise<Answer<{ put_back: boolean; atom?: unknown; error?: string }>> {
  return api<{ put_back: boolean; atom?: unknown; error?: string }>(
    `/api/v1/me/agents/${encodeURIComponent(agentId)}/changes/${encodeURIComponent(changeId)}/put-back`,
    { method: "POST", body: {} },
  );
}

/** Computes an ISO `until` timestamp `days` from now, capped safely below AG1's 365-day ceiling. */
export function untilIsoFromDays(days: number, now = Date.now()): string {
  const clamped = Math.max(1, Math.min(365, days));
  // Leave a 60-second safety margin at 365 days so server clock skew never triggers `input.invalid`.
  const ms = clamped === 365 ? clamped * 24 * 60 * 60 * 1000 - 60_000 : clamped * 24 * 60 * 60 * 1000;
  return new Date(now + ms).toISOString();
}
