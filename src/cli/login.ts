// DI8: interactive login (`avioos login`) and token commands (`avioos token ...`).
// Reads username, password, and any 2FA step code from the terminal without echo (never argv or env),
// signs in over the profile's socket/HTTPS origin, creates/manages tokens with A27 proof and A34 session,
// and always signs out the temporary CLI session afterwards.

import { CliError, EXIT_FAIL, EXIT_USAGE } from "./errors";
import { clientFor, mergeCookies, seg, type ProfileClient } from "./client";
import { writeProfileToken, type Profile } from "./profiles";
import type { PromptIO } from "./prompt";

/** DI8: default permissions requested by `avioos login` when `--permissions` is not specified. */
export const DEFAULT_LOGIN_PERMISSIONS = ["atom.get", "atom.list"] as const;

export interface SessionHandle {
  client: ProfileClient;
  cookie: string;
  guard: string;
  password: string;
  hadSecondStep: boolean;
  user: { id: string; name: string };
  signOut(): Promise<void>;
}

/**
 * DI8: prompts interactively for name, password (no echo), and optional 2FA step code (no echo),
 * establishing a temporary session for token creation/management (A27, A34).
 */
export async function interactiveSignIn(profile: Profile, io: PromptIO): Promise<SessionHandle> {
  const client = clientFor(profile);
  const name = (await io.readLine("User name: ", { echo: true })).trim();
  if (name === "") throw new CliError("input.invalid", "user name is required", { exitCode: EXIT_USAGE });
  const password = await io.readLine("Password: ", { echo: false });
  if (password === "") throw new CliError("input.invalid", "password is required", { exitCode: EXIT_USAGE });

  const jar = new Map<string, string>();
  let res = await client.request<{
    user?: { id: string; name: string };
    guard?: string;
    error?: string;
    handle?: string;
    wait?: number;
  }>({
    method: "POST",
    path: "/api/v1/sign-in/password",
    auth: false,
    body: { name, password },
  });
  let cookie = mergeCookies(jar, res.cookies);
  let hadSecondStep = false;

  if (res.status === 401 && res.body?.error === "sign_in.step_required" && typeof res.body.handle === "string") {
    hadSecondStep = true;
    const code = (await io.readLine("Second-step code: ", { echo: false })).trim();
    if (code === "") throw new CliError("input.invalid", "second-step code is required", { exitCode: EXIT_USAGE });
    res = await client.request({
      method: "POST",
      path: "/api/v1/sign-in/step",
      auth: false,
      cookie,
      body: { handle: res.body.handle, code },
    });
    cookie = mergeCookies(jar, res.cookies);
  }

  if (!res.ok || !res.body?.guard || !res.body?.user) {
    const errCode = (res.body?.error ?? "sign_in.refused") as CliError["code"];
    throw new CliError(errCode, res.body?.wait !== undefined ? `wait ${res.body.wait}s` : `HTTP ${res.status}`, {
      exitCode: errCode === "input.invalid" ? EXIT_USAGE : EXIT_FAIL,
      extra: res.body?.wait !== undefined ? { wait: res.body.wait } : undefined,
    });
  }

  const guard = res.body.guard;
  const user = res.body.user;
  return {
    client,
    cookie,
    guard,
    password,
    hadSecondStep,
    user,
    async signOut(): Promise<void> {
      try {
        await client.request({
          method: "POST",
          path: "/api/v1/sign-out",
          auth: false,
          cookie,
          guard,
        });
      } catch {
        // Best effort cleanup of temporary CLI session.
      }
    },
  };
}

export interface LoginOptions {
  permissions?: string[];
  days?: number;
  label?: string;
}

export interface LoginResult {
  profile: string;
  done: true;
  user: string;
  token_id: string;
  permissions: string[];
  ends: string;
}

/**
 * DI8: `avioos login` — signs in interactively without echo, creates a token with A27 proof and A34 session,
 * stores it mode 0600 in the profile's folder, and signs out the temporary session.
 */
export async function loginProfile(profile: Profile, io: PromptIO, options: LoginOptions = {}): Promise<LoginResult> {
  const permissions = options.permissions && options.permissions.length > 0 ? options.permissions : [...DEFAULT_LOGIN_PERMISSIONS];
  const label = options.label ?? `avioos-cli-${profile.name}`;
  const session = await interactiveSignIn(profile, io);
  try {
    let proofCode: string | undefined;
    if (session.hadSecondStep) {
      // A27: TOTP codes are single-use (A21), so creating a token asks for a fresh code or recovery code.
      proofCode = (await io.readLine("Confirmation code: ", { echo: false })).trim();
      if (proofCode === "") throw new CliError("input.invalid", "confirmation code is required", { exitCode: EXIT_USAGE });
    }
    const created = await session.client.json<{
      id: string;
      token: string;
      name: string;
      permissions: string[];
      ends: string;
    }>({
      method: "POST",
      path: "/api/v1/me/tokens",
      auth: false,
      cookie: session.cookie,
      guard: session.guard,
      body: {
        name: label,
        permissions,
        ...(options.days !== undefined ? { days: options.days } : {}),
        current: session.password,
        ...(proofCode !== undefined ? { code: proofCode } : {}),
      },
    });
    writeProfileToken(profile, created.token);
    return {
      profile: profile.name,
      done: true,
      user: session.user.name,
      token_id: created.id,
      permissions: created.permissions,
      ends: created.ends,
    };
  } finally {
    await session.signOut();
  }
}

/** DI8: `avioos token list` — signs in fresh (never uses profile token), lists user's tokens, signs out. */
export async function listUserTokens(profile: Profile, io: PromptIO): Promise<{ tokens: Array<{ id: string; name: string; permissions: string[]; ends: string; last_used?: string | null }> }> {
  const session = await interactiveSignIn(profile, io);
  try {
    return await session.client.json({
      method: "GET",
      path: "/api/v1/me/tokens",
      auth: false,
      cookie: session.cookie,
    });
  } finally {
    await session.signOut();
  }
}

/** DI8: `avioos token create` — signs in fresh (never uses profile token), creates a token, prints it once, signs out. */
export async function createUserToken(
  profile: Profile,
  io: PromptIO,
  options: { name: string; permissions: string[]; days?: number; atoms?: string[] },
): Promise<{ id: string; name: string; token: string; permissions: string[]; ends: string }> {
  const session = await interactiveSignIn(profile, io);
  try {
    let proofCode: string | undefined;
    if (session.hadSecondStep) {
      proofCode = (await io.readLine("Confirmation code: ", { echo: false })).trim();
      if (proofCode === "") throw new CliError("input.invalid", "confirmation code is required", { exitCode: EXIT_USAGE });
    }
    return await session.client.json({
      method: "POST",
      path: "/api/v1/me/tokens",
      auth: false,
      cookie: session.cookie,
      guard: session.guard,
      body: {
        name: options.name,
        permissions: options.permissions,
        ...(options.days !== undefined ? { days: options.days } : {}),
        ...(options.atoms !== undefined ? { atoms: options.atoms } : {}),
        current: session.password,
        ...(proofCode !== undefined ? { code: proofCode } : {}),
      },
    });
  } finally {
    await session.signOut();
  }
}

/** DI8: `avioos token revoke <id>` — signs in fresh (never uses profile token), ends the token, signs out. */
export async function revokeUserToken(profile: Profile, io: PromptIO, tokenId: string): Promise<{ done: true; id: string }> {
  const encodedId = seg(tokenId);
  const session = await interactiveSignIn(profile, io);
  try {
    await session.client.json({
      method: "DELETE",
      path: `/api/v1/me/tokens/${encodedId}`,
      auth: false,
      cookie: session.cookie,
      guard: session.guard,
    });
    return { done: true, id: tokenId };
  } finally {
    await session.signOut();
  }
}
