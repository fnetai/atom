// Session expiration guard shared by Agents, Settings, and You without pulling `agents-data.ts`
// into routes that only need the 401 check (SH4).

import { api } from "./api";
import { remoteSignOut } from "./session";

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
