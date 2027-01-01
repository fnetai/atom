// SH2: the shell is a client of the API, as any program is: the session's cookie, and the
// guard on a change (W11).

export interface Answer<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
  retryAfter?: string | null;
  aborted?: boolean;
}

let guard: string | null = null;

/** The guard of the session, which each change carries; null when nobody signed in. */
export function keepGuard(value: string | null): void {
  guard = value;
}

/** The current session guard (read-only), used for the first live-updates WebSocket frame (LV2, SH2). */
export function currentGuard(): string | null {
  return guard;
}

/** True for network errors (`status === 0`) and HTTP failures other than calm `403`/`404` answers. */
export const isRetryableStatus = (status: number): boolean => status === 0 || (status !== 403 && status !== 404);

/** A request of the API: JSON in, JSON out; what is no JSON is null. */
export async function api<T = any>(
  path: string,
  { method = "GET", body, signal, passive, expecting, keepalive, guard: g = guard }: { method?: string; body?: unknown; signal?: AbortSignal; passive?: boolean; expecting?: number; keepalive?: boolean; guard?: string | null } = {},
): Promise<Answer<T>> {
  const headers: Record<string, string> = {};
  // W8: a change that says the revision it read (MK5).
  if (expecting !== undefined) headers["if-match"] = `"${expecting}"`;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && g !== null) headers["x-atom-guard"] = g;
  // LV2, LV6: background refreshes mark read-only GETs passive so they never advance session `used`.
  if (method === "GET" && passive === true) headers["x-atom-passive"] = "1";
  let answer: Response;
  let text: string;
  try {
    answer = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin", signal, ...(keepalive ? { keepalive: true } : {}) });
    text = await answer.text();
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
      return { ok: false, status: -1, data: null, aborted: true };
    }
    // UX5, UX6: Atom could not be reached: said, never waited on without end.
    return { ok: false, status: 0, data: { error: "network.failed" } as T };
  }
  let data: T | null = null;
  try {
    data = text === "" ? null : (JSON.parse(text) as T);
  } catch {
    data = null;
  }
  const retryAfter = answer.headers.get("retry-after");
  return { ok: answer.ok, status: answer.status, data, ...(retryAfter !== null ? { retryAfter } : {}) };
}
