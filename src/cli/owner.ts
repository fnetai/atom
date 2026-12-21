// OW5 to OW7, OW9, OW13 to OW15: first-run welcome, terminal setup, recovery,
// and browser-approved login/key commands.

import { hostname } from "node:os";
import { passkeysOffered } from "../server/passkeys";
import { hasControlOrBidi } from "../server/signin/welcome";
import { AGENT_ID_RE, saveStoredAgentKey } from "./agent";
import { clientFor, mergeCookies, type ApiResponse } from "./client";
import { CliError, EXIT_FAIL, EXIT_USAGE } from "./errors";
import { DEFAULT_PROFILE, type EnvMap } from "./paths";
import { readOwnerOnlyFile, writeProfileToken, type LocalProfile, type Profile } from "./profiles";
import type { PromptIO } from "./prompt";
import {
  accountFullName,
  buildSecretLink,
  defaultCommandRunner,
  isDesktopEnvironment,
  openInBrowser,
  openSecretLink,
  validateApprovalCode,
  validateProgramKey,
  type ServiceContext,
} from "./service";
import { CLI_WORDS, whereOnMachine } from "./words";

const DEFAULT_POLL_MS = 5_000;
const APPROVAL_WAIT_MAX_MS = 10 * 60_000 + 30_000;

export interface OwnerContext {
  env: EnvMap;
  platform: NodeJS.Platform;
  serviceCtx: ServiceContext;
  io: PromptIO;
  stdoutIsTTY: boolean;
  stderrIsTTY: boolean;
  /** Optional poll interval override for tests (defaults to 5000 ms). */
  pollIntervalMs?: number;
  /** Optional live status callback (defaults to `writeStderr` / `process.stderr.write`). */
  onNotice?: (line: string) => void;
  /** Optional stderr writer for streaming approval notices (defaults to `process.stderr.write`). */
  writeStderr?: (chunk: string) => void;
  /** Optional hostname override for tests. */
  hostname?: string;
}

export interface GuestSetupProbe {
  setup: "none" | "recover" | "ready";
  platform?: string;
}

/** Probes `GET /api/v1/me` over a local profile's Unix socket; returns null if not answering. */
export async function probeLocalSetupState(
  profile: LocalProfile,
  platform: NodeJS.Platform,
  options: { waitMs?: number } = {},
): Promise<GuestSetupProbe | null> {
  const deadline = Date.now() + (options.waitMs ?? 0);
  for (;;) {
    try {
      const client = clientFor(profile, platform);
      const res = await client.request<{ guest?: boolean; setup?: unknown; platform?: string }>({
        path: "/api/v1/me",
        auth: false,
      });
      if (res.ok && (res.body?.setup === "none" || res.body?.setup === "recover" || res.body?.setup === "ready")) {
        return { setup: res.body.setup, platform: res.body.platform };
      }
      if (res.ok) return { setup: "ready" };
    } catch {
      // Not listening yet.
    }
    if (Date.now() >= deadline) return null;
    await Bun.sleep(100);
  }
}

interface WelcomeResponse {
  token?: unknown;
  until?: unknown;
  purpose?: unknown;
  user?: unknown;
}

async function askWelcomeLink(
  profile: LocalProfile,
  platform: NodeJS.Platform,
  body: { name?: string | null; recover?: string | true },
): Promise<{ url: string; until: string; purpose: "first" | "recover"; user?: string; token: string }> {
  const client = clientFor(profile, platform);
  const res = await client.json<WelcomeResponse>({
    method: "POST",
    path: "/api/v1/welcome",
    auth: false,
    body,
  });
  const url = buildSecretLink(profile.origin, "welcome", res.token);
  const until = typeof res.until === "string" ? res.until : "";
  const purpose = res.purpose === "recover" ? "recover" : "first";
  const user = typeof res.user === "string" ? res.user : undefined;
  if (user !== undefined && hasControlOrBidi(user)) {
    throw new CliError("response.invalid", "server returned an invalid user name", { exitCode: EXIT_FAIL });
  }
  return { url, until, purpose, user, token: String(res.token) };
}

/**
 * OW5, OW15: post-start flow for `avioos start`.
 * If no administrator can sign in yet, opens/prints a welcome link on a desktop or points to `avioos setup` on a server.
 */
export async function finishStartOutput(
  profile: LocalProfile,
  started: { unit: string; lingerWarning?: string },
  json: boolean,
  ctx: OwnerContext,
): Promise<{ stdout: string }> {
  // Wait briefly for the freshly started service when using the real runner; instant single probe for mocked tests.
  const waitMs = ctx.serviceCtx.runner === defaultCommandRunner ? 3_000 : 0;
  const probe = await probeLocalSetupState(profile, ctx.platform, { waitMs });
  const desktop = isDesktopEnvironment(ctx.env, ctx.platform);

  if (probe?.setup === "none") {
    if (json) {
      let welcome: { url: string; until: string } | undefined;
      if (desktop) {
        const suggested = accountFullName(ctx.serviceCtx);
        const link = await askWelcomeLink(profile, ctx.platform, suggested ? { name: suggested } : {});
        welcome = { url: link.url, until: link.until };
      }
      return {
        stdout: `${JSON.stringify({
          profile: profile.name,
          done: true,
          unit: started.unit,
          port: profile.settings.port,
          origin: profile.origin,
          ...(started.lingerWarning ? { linger_warning: started.lingerWarning } : {}),
          ...(welcome ? { welcome } : {}),
        })}\n`,
      };
    }

    const lines: string[] = [];
    if (!desktop || (ctx.platform !== "darwin" && !ctx.stdoutIsTTY)) {
      lines.push(CLI_WORDS.startFirstServer(ctx.hostname ?? hostname()));
    } else {
      const suggested = accountFullName(ctx.serviceCtx);
      const link = await askWelcomeLink(profile, ctx.platform, suggested ? { name: suggested } : {});
      if (ctx.platform === "darwin") {
        openSecretLink(ctx.serviceCtx, link.url);
        lines.push(CLI_WORDS.startFirstMac);
        if (ctx.stdoutIsTTY) {
          lines.push(CLI_WORDS.startFirstMacFallback);
          lines.push(link.url);
        }
      } else {
        lines.push(CLI_WORDS.startFirstLinux);
        lines.push(link.url);
      }
    }
    if (started.lingerWarning) lines.push(`Warning: ${started.lingerWarning}`);
    return { stdout: `${lines.join("\n")}\n` };
  }

  if (json) {
    return {
      stdout: `${JSON.stringify({
        profile: profile.name,
        done: true,
        unit: started.unit,
        port: profile.settings.port,
        origin: profile.origin,
        ...(started.lingerWarning ? { linger_warning: started.lingerWarning } : {}),
      })}\n`,
    };
  }
  const lines = [CLI_WORDS.startReady(profile.origin, profile.name)];
  if (started.lingerWarning) lines.push(`Warning: ${started.lingerWarning}`);
  return { stdout: `${lines.join("\n")}\n` };
}

/**
 * OW5, OW15: `avioos open [--json]`.
 * Opens a welcome link while setup waits (or returns `{ welcome: { url, until } }` with `--json`),
 * or opens the profile's origin once set up (or returns `{ origin }` with `--json`).
 */
export async function runOpenCommand(
  profile: Profile,
  json: boolean,
  ctx: OwnerContext,
): Promise<{ stdout: string }> {
  if (profile.origin.startsWith("unix:")) {
    throw new CliError("input.invalid", "cannot open a unix: tunnel profile in a browser", { exitCode: EXIT_USAGE });
  }
  const desktop = isDesktopEnvironment(ctx.env, ctx.platform);

  if (profile.kind === "local") {
    const probe = await probeLocalSetupState(profile, ctx.platform);
    if (probe?.setup === "none") {
      if (!desktop || (!json && ctx.platform !== "darwin" && !ctx.stdoutIsTTY)) {
        if (json) return { stdout: `${JSON.stringify({ origin: profile.origin, setup: "avioos setup" })}\n` };
        return { stdout: `${CLI_WORDS.openServerSetup}\n` };
      }
      const suggested = accountFullName(ctx.serviceCtx);
      const link = await askWelcomeLink(profile, ctx.platform, suggested ? { name: suggested } : {});
      if (json) {
        return { stdout: `${JSON.stringify({ welcome: { url: link.url, until: link.until } })}\n` };
      }
      if (ctx.platform === "darwin") {
        openSecretLink(ctx.serviceCtx, link.url);
        return { stdout: `${CLI_WORDS.openWelcomeMac}\n` };
      }
      return { stdout: `${CLI_WORDS.openWelcomeLinux}\n${link.url}\n` };
    }
  }

  if (json) {
    return { stdout: `${JSON.stringify({ origin: profile.origin })}\n` };
  }
  openInBrowser(ctx.serviceCtx, profile.origin);
  return { stdout: `${CLI_WORDS.openReady(profile.origin)}\n` };
}

/**
 * DI15, OW5: opens a running local profile in the default browser from Finder/Spotlight launch.
 * - When `waitMs` is provided (after starting a stopped service), waits briefly for readiness.
 * - If setup is `"none"`, requests a welcome link and opens it via `openSecretLink`, throwing if opening fails.
 * - Otherwise opens `profile.origin` via `openInBrowser` (throwing on failure).
 */
export async function openProfileForFinder(
  profile: LocalProfile,
  ctx: OwnerContext,
  opts?: { waitMs?: number },
): Promise<void> {
  const probe = await probeLocalSetupState(profile, ctx.platform, opts);
  if (probe?.setup === "none") {
    const suggested = accountFullName(ctx.serviceCtx);
    const link = await askWelcomeLink(profile, ctx.platform, suggested ? { name: suggested } : {});
    const res = openSecretLink(ctx.serviceCtx, link.url);
    if (!res.opened) {
      throw new CliError("server.failed", "could not open avioos welcome link in your browser", {
        exitCode: EXIT_FAIL,
      });
    }
    return;
  }
  openInBrowser(ctx.serviceCtx, profile.origin);
}

async function promptPasswordTwice(io: PromptIO, prompt: string): Promise<string> {
  const first = await io.readLine(prompt, { echo: false });
  if ([...first].length < 10) {
    throw new CliError("password.invalid", CLI_WORDS.setupPasswordTooShort, { exitCode: EXIT_FAIL });
  }
  const second = await io.readLine(CLI_WORDS.setupPasswordAgainPrompt, { echo: false });
  if (first !== second) {
    throw new CliError("input.invalid", CLI_WORDS.setupPasswordsMismatch, { exitCode: EXIT_USAGE });
  }
  return first;
}

async function readPasswordFromStdin(io: PromptIO): Promise<string> {
  const bytes = await io.readAll(1024);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
  if ([...text].length < 10) {
    throw new CliError("password.invalid", CLI_WORDS.setupPasswordTooShort, { exitCode: EXIT_FAIL });
  }
  return text;
}

/**
 * OW7: `avioos setup [--json] [--password-stdin] [--name <name>]`.
 * Reads `<store>.setup` itself and calls `POST /api/v1/setup` over the socket (or loopback ONLY
 * when start settings name no socket, e.g. a container). Never prints the setup code.
 */
export async function runSetupCommand(
  profile: LocalProfile | null,
  options: { json: boolean; passwordStdin: boolean; nameFlag?: string },
  ctx: OwnerContext,
): Promise<{ stdout: string }> {
  // Determine store path, origin, and transport (socket vs container loopback).
  let storePath: string;
  let origin: string;
  let postSetup: (body: { code: string; name: string; password: string }) => Promise<ApiResponse<{ user?: { id: string; name: string }; guard?: string; error?: string }>>;
  let postSignOut: (cookie: string, guard: string) => Promise<void>;

  if (profile !== null) {
    storePath = profile.settings.store;
    origin = profile.origin;
    const client = clientFor(profile, ctx.platform);
    postSetup = async body => {
      try {
        return await client.request({ method: "POST", path: "/api/v1/setup", auth: false, body });
      } catch (err) {
        if (err instanceof CliError && err.code === "store.closed") {
          throw new CliError("store.closed", CLI_WORDS.setupStartFirst, { exitCode: EXIT_FAIL, cause: err });
        }
        throw err;
      }
    };
    postSignOut = async (cookie, guard) => {
      try {
        await client.request({ method: "POST", path: "/api/v1/sign-out", auth: false, cookie, guard });
      } catch {
        // Best-effort cleanup of temporary setup session.
      }
    };
  } else {
    // Container mode (DI12 / OW7): AVIOOS_STORE set and AVIOOS_SOCKET unset.
    storePath = ctx.env.AVIOOS_STORE!;
    const rawPort = (ctx.env.AVIOOS_PORT ?? "").trim() || "4280";
    if (!/^\d{1,5}$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
      throw new CliError("settings.invalid", "invalid AVIOOS_PORT", { exitCode: EXIT_FAIL });
    }
    const port = rawPort;
    origin = (ctx.env.AVIOOS_ORIGIN ?? "").trim() || `http://localhost:${port}`;
    const hostHeader = `localhost:${port}`;
    const base = `http://127.0.0.1:${port}`;
    postSetup = async body => {
      let response: Response;
      try {
        response = await fetch(`${base}/api/v1/setup`, {
          method: "POST",
          headers: { host: hostHeader, "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "manual",
        });
      } catch (err) {
        throw new CliError("store.closed", CLI_WORDS.setupStartFirst, { exitCode: EXIT_FAIL, cause: err });
      }
      const parsed = (await response.json().catch(() => ({}))) as { user?: { id: string; name: string }; guard?: string; error?: string };
      return { status: response.status, ok: response.ok, body: parsed, cookies: response.headers.getSetCookie(), headers: response.headers };
    };
    postSignOut = async (cookie, guard) => {
      try {
        await fetch(`${base}/api/v1/sign-out`, {
          method: "POST",
          headers: { host: hostHeader, cookie, "x-atom-guard": guard },
          redirect: "manual",
        });
      } catch {
        // Best-effort cleanup.
      }
    };
  }

  const setupPath = `${storePath}.setup`;
  const rawCode = readOwnerOnlyFile(setupPath, "setup code file");
  if (rawCode === null || rawCode.trim() === "") {
    throw new CliError("setup.refused", CLI_WORDS.setupNotNeeded, { exitCode: EXIT_FAIL });
  }
  const code = rawCode.trim();

  const suggested = accountFullName(ctx.serviceCtx);
  let name = options.nameFlag?.trim() ?? "";
  let password: string;
  if (options.passwordStdin) {
    if (name === "") name = suggested ?? ctx.serviceCtx.user;
    password = await readPasswordFromStdin(ctx.io);
  } else {
    if (name === "") {
      const entered = (await ctx.io.readLine(CLI_WORDS.setupNamePrompt(suggested), { echo: true })).trim();
      name = entered !== "" ? entered : (suggested ?? "");
    }
    if (name === "") throw new CliError("input.invalid", "name is required", { exitCode: EXIT_USAGE });
    password = await promptPasswordTwice(ctx.io, CLI_WORDS.setupPasswordPrompt);
  }

  const res = await postSetup({ code, name, password });
  if (!res.ok || !res.body?.user) {
    const errCode = (res.body?.error ?? "setup.refused") as CliError["code"];
    throw new CliError(errCode, `HTTP ${res.status}`, { exitCode: errCode === "input.invalid" ? EXIT_USAGE : EXIT_FAIL });
  }
  const jar = new Map<string, string>();
  const cookie = mergeCookies(jar, res.cookies);
  if (cookie && res.body.guard) await postSignOut(cookie, res.body.guard);

  const user = res.body.user;
  if (options.json) {
    return { stdout: `${JSON.stringify({ done: true, user, origin })}\n` };
  }
  const where = whereOnMachine(ctx.platform, isDesktopEnvironment(ctx.env, ctx.platform) ? undefined : (ctx.hostname ?? hostname()));
  const lines = [CLI_WORDS.setupDone(user.name, where)];
  try {
    if (passkeysOffered(origin)) lines.push(CLI_WORDS.setupPasskeyHint(origin));
  } catch {
    // Ignore malformed AVIOOS_ORIGIN after setup has already succeeded.
  }
  return { stdout: `${lines.join("\n")}\n` };
}

interface StaysPayload {
  passkeys?: Array<{ id: string; name?: string | null; at?: string | null }>;
  providers?: Array<{ id: string; name?: string | null; email?: string | null }>;
  tokens?: Array<{ id: string; name?: string | null }>;
}

function summarizeStays(stays: StaysPayload): string | null {
  const parts: string[] = [];
  for (const pk of stays.passkeys ?? []) parts.push(pk.name ? `passkey "${pk.name}"` : "a passkey");
  for (const pr of stays.providers ?? []) parts.push(pr.name ? `${pr.name}${pr.email ? ` (${pr.email})` : ""}` : "a linked provider");
  for (const tok of stays.tokens ?? []) parts.push(tok.name ? `key "${tok.name}"` : "a key");
  return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * OW9, OW15: `avioos recover [--user <name>] [--json] [--password-stdin]`.
 * On a desktop, opens/prints a welcome recovery link; on a server (or `--password-stdin`),
 * sets a new password over the socket and lists every other way that stays.
 */
export async function runRecoverCommand(
  profile: LocalProfile,
  options: { user?: string; json: boolean; passwordStdin: boolean },
  ctx: OwnerContext,
): Promise<{ stdout: string }> {
  const desktop = isDesktopEnvironment(ctx.env, ctx.platform);
  const recoverArg: string | true = options.user !== undefined ? options.user : true;

  // Desktop link mode (OW5, OW9): never mint links over SSH/headless, and on Linux only when stdout is a TTY (or --json).
  if (!options.passwordStdin && desktop && (options.json || ctx.platform === "darwin" || ctx.stdoutIsTTY)) {
    const link = await askWelcomeLink(profile, ctx.platform, { recover: recoverArg });
    if (options.json) {
      return { stdout: `${JSON.stringify({ welcome: { url: link.url, until: link.until }, user: link.user })}\n` };
    }
    if (ctx.platform === "darwin") {
      openSecretLink(ctx.serviceCtx, link.url);
      return { stdout: `${CLI_WORDS.recoverMac(link.user ?? "your account")}\n` };
    }
    return { stdout: `${CLI_WORDS.recoverLinux}\n${link.url}\n` };
  }

  // Headless / SSH with `--json` requires `--password-stdin` (never minting an unreachable link).
  if (!options.passwordStdin && options.json) {
    throw new CliError("input.invalid", "use --password-stdin with --json on a server or SSH session", { exitCode: EXIT_USAGE });
  }

  // Server / headless / `--password-stdin` terminal recovery over the socket.
  const password = options.passwordStdin
    ? await readPasswordFromStdin(ctx.io)
    : await promptPasswordTwice(ctx.io, CLI_WORDS.recoverNewPasswordPrompt);

  const link = await askWelcomeLink(profile, ctx.platform, { recover: recoverArg });
  const client = clientFor(profile, ctx.platform);
  const taken = await client.request<{
    user?: { id: string; name: string };
    guard?: string;
    stays?: StaysPayload;
    way_enabled?: boolean;
    error?: string;
  }>({
    method: "POST",
    path: "/api/v1/welcome/take",
    auth: false,
    body: { token: link.token, way: { kind: "password", password } },
  });
  if (!taken.ok || !taken.body?.user) {
    const errCode = (taken.body?.error ?? "sign_in.refused") as CliError["code"];
    throw new CliError(errCode, `HTTP ${taken.status}`, { exitCode: errCode === "input.invalid" ? EXIT_USAGE : EXIT_FAIL });
  }
  const jar = new Map<string, string>();
  const cookie = mergeCookies(jar, taken.cookies);
  if (cookie && taken.body.guard) {
    try {
      await client.request({ method: "POST", path: "/api/v1/sign-out", auth: false, cookie, guard: taken.body.guard });
    } catch {
      // Best-effort sign-out of temporary recovery session.
    }
  }

  const stays = taken.body.stays ?? { passkeys: [], providers: [], tokens: [] };
  if (options.json) {
    return {
      stdout: `${JSON.stringify({
        done: true,
        user: taken.body.user,
        stays,
        ...(taken.body.way_enabled ? { way_enabled: true } : {}),
      })}\n`,
    };
  }
  const lines = [CLI_WORDS.recoverTerminalDone(taken.body.user.name)];
  if (taken.body.way_enabled) lines.push(CLI_WORDS.recoverWayEnabled("password"));
  const staysSummary = summarizeStays(stays);
  if (staysSummary !== null) lines.push(CLI_WORDS.recoverTerminalStays(taken.body.user.name, staysSummary));
  return { stdout: `${lines.join("\n")}\n` };
}

export type ApprovalCommand =
  | { kind: "login"; name: string; permissions?: string[]; days?: number }
  | { kind: "key"; name: string; permissions: string[]; days?: number; atoms?: string[] }
  | { kind: "key_list" }
  | { kind: "key_revoke"; tokenId: string }
  | { kind: "agent"; name: string; description?: string; permissions?: string[]; days?: number; atoms?: string[] };

interface CreatedApproval {
  id?: unknown;
  secret?: unknown;
  code?: unknown;
  until?: unknown;
}

interface ApprovedResult {
  status?: string;
  user?: { id: string; name: string };
  agent?: { id?: unknown; name?: unknown; permissions?: unknown; atoms?: unknown; until?: unknown };
  token?: unknown;
  id?: string;
  name?: string;
  permissions?: string[];
  atoms?: string[] | null;
  ends?: string;
  tokens?: Array<{ id: string; name: string; permissions: string[]; ends: string }>;
  ended?: number;
  error?: string;
  wait?: number;
}

/**
 * OW13 to OW15: browser approval flow for `avioos login` and `avioos key create|list|revoke`.
 * Validates server `id`, `code`, and A31 `token` strictly (`response.invalid`, exit 1 on hostile values)
 * and never passes the link, id, secret, or key in any process argument (OW6).
 */
export async function runApprovalFlow(
  profile: Profile,
  command: ApprovalCommand,
  json: boolean,
  ctx: OwnerContext,
): Promise<{ stdout: string; stderr?: string }> {
  if (profile.origin.startsWith("unix:")) {
    throw new CliError("input.invalid", "browser approval requires an http or https origin; use --password instead", { exitCode: EXIT_USAGE });
  }
  const client = clientFor(profile, ctx.platform);

  const reqBody: Record<string, unknown> = { kind: command.kind };
  if (command.kind === "login") {
    reqBody.name = command.name;
    if (command.permissions !== undefined) reqBody.permissions = command.permissions;
    if (command.days !== undefined) reqBody.days = command.days;
  } else if (command.kind === "key") {
    reqBody.name = command.name;
    reqBody.permissions = command.permissions;
    if (command.days !== undefined) reqBody.days = command.days;
    if (command.atoms !== undefined) reqBody.atoms = command.atoms;
  } else if (command.kind === "key_revoke") {
    reqBody.token_id = command.tokenId;
  } else if (command.kind === "agent") {
    reqBody.name = command.name;
    if (command.description !== undefined) reqBody.description = command.description;
    if (command.permissions !== undefined) reqBody.permissions = command.permissions;
    if (command.days !== undefined) reqBody.days = command.days;
    if (command.atoms !== undefined) reqBody.atoms = command.atoms;
  }

  const created = await client.json<CreatedApproval>({
    method: "POST",
    path: "/api/v1/approvals",
    auth: false,
    body: reqBody,
  });

  // OW5, OW6, OW13: validate BEFORE opening or printing anything!
  const link = buildSecretLink(profile.origin, "approve", created.id);
  const code = validateApprovalCode(created.code);
  if (typeof created.secret !== "string" || created.secret.length < 16 || created.secret.length > 128) {
    throw new CliError("response.invalid", "server returned an invalid approval secret", { exitCode: EXIT_FAIL });
  }
  const approvalId = String(created.id);
  const secret = created.secret;

  const desktop = isDesktopEnvironment(ctx.env, ctx.platform);
  const noticeLines: string[] = [];
  if (desktop && ctx.platform === "darwin") {
    openSecretLink(ctx.serviceCtx, link);
    noticeLines.push(CLI_WORDS.approvalMac(code));
  } else {
    noticeLines.push(CLI_WORDS.approvalLinux(code));
    // OW5: only print `/approve#<id>` when stderr itself is a TTY so redirecting stderr (`2>log`) never records the link.
    if (ctx.stderrIsTTY) noticeLines.push(link);
  }
  const noticeText = `${noticeLines.join("\n")}\n`;
  // OW5, AG16 (#190): always write the approval notice (code, and link where permitted) to stderr,
  // TTY or not, so scripts and agents can relay the non-secret verification code to the person.
  if (ctx.onNotice) {
    ctx.onNotice(noticeText);
  } else if (ctx.writeStderr) {
    ctx.writeStderr(noticeText);
  } else {
    process.stderr.write(noticeText);
  }

  // Poll until approved, denied, or ended.
  const intervalMs = ctx.pollIntervalMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + APPROVAL_WAIT_MAX_MS;
  let approved: ApprovedResult | null = null;
  let firstPoll = true;
  while (Date.now() < deadline) {
    if (!firstPoll && intervalMs > 0) await Bun.sleep(intervalMs);
    firstPoll = false;
    const res = await client.request<ApprovedResult>({
      method: "POST",
      path: `/api/v1/approvals/${approvalId}/poll`,
      auth: false,
      body: { secret },
    });
    if (res.status === 202) continue;
    if (res.status === 429 && res.body?.error === "approval.slow_down") {
      const waitSec = typeof res.body.wait === "number" && res.body.wait > 0 ? res.body.wait : 5;
      if (ctx.pollIntervalMs === undefined) await Bun.sleep(waitSec * 1000);
      continue;
    }
    if (res.status === 403 && res.body?.error === "approval.denied") {
      throw new CliError("approval.denied", CLI_WORDS.approvalDenied, { exitCode: EXIT_FAIL });
    }
    if (res.status === 410 && res.body?.error === "approval.ended") {
      throw new CliError("approval.ended", CLI_WORDS.approvalEnded, { exitCode: EXIT_FAIL });
    }
    if (!res.ok) {
      const errCode = (res.body?.error ?? "server.failed") as CliError["code"];
      throw new CliError(errCode, `HTTP ${res.status}`, { exitCode: EXIT_FAIL });
    }
    approved = res.body;
    break;
  }

  if (approved === null || approved.status !== "approved") {
    throw new CliError("approval.ended", CLI_WORDS.approvalEnded, { exitCode: EXIT_FAIL });
  }

  const userName = approved.user?.name ?? "";
  if (hasControlOrBidi(userName)) {
    throw new CliError("response.invalid", "server returned an invalid user name", { exitCode: EXIT_FAIL });
  }

  const safeText = (value: unknown, field: string, maxLen?: number): string => {
    if (typeof value !== "string" || hasControlOrBidi(value) || (maxLen !== undefined && [...value].length > maxLen)) {
      throw new CliError("response.invalid", `server returned an invalid ${field}`, { exitCode: EXIT_FAIL });
    }
    return value;
  };
  const safePerms = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return [];
    return raw.map(p => safeText(p, "permission", 64));
  };

  if (command.kind === "login") {
    const key = validateProgramKey(approved.token);
    const perms = safePerms(approved.permissions);
    const ends = approved.ends === undefined ? "" : safeText(approved.ends, "ends", 64);
    const tokenId = approved.id === undefined ? "" : safeText(approved.id, "id", 128);
    writeProfileToken(profile, key);
    const out = {
      profile: profile.name,
      done: true as const,
      user: userName,
      token_id: tokenId,
      permissions: perms,
      ends,
    };
    if (json) return { stdout: `${JSON.stringify(out)}\n` };
    const isDefaultReadOnly = perms.length === 2 && perms.includes("atom.get") && perms.includes("atom.list");
    const doneLine = isDefaultReadOnly ? CLI_WORDS.loginDoneReadOnly(userName) : CLI_WORDS.loginDoneCustom(userName, perms);
    return { stdout: `${doneLine}\n` };
  }

  if (command.kind === "key") {
    const key = validateProgramKey(approved.token);
    const keyName = approved.name === undefined ? command.name : safeText(approved.name, "key name", 64);
    const perms = approved.permissions === undefined ? command.permissions : safePerms(approved.permissions);
    const ends = approved.ends === undefined ? "" : safeText(approved.ends, "ends", 64);
    const tokenId = approved.id === undefined ? "" : safeText(approved.id, "id", 128);
    const out = {
      id: tokenId,
      name: keyName,
      token: key,
      permissions: perms,
      ...(approved.atoms ? { atoms: approved.atoms.map(a => safeText(a, "atom id", 255)) } : {}),
      ends,
    };
    if (json) return { stdout: `${JSON.stringify(out)}\n` };
    // #203: keep the human notice on stderr so stdout holds only the raw key value.
    return { stdout: `${key}\n`, stderr: `${CLI_WORDS.keyCreated(out.name)}\n` };
  }

  if (command.kind === "key_list") {
    const rawTokens = Array.isArray(approved.tokens) ? approved.tokens : [];
    const tokens = rawTokens.map(t => ({
      id: safeText(t.id, "key id", 128),
      name: safeText(t.name, "key name", 64),
      permissions: safePerms(t.permissions),
      ends: safeText(t.ends, "key expiry", 64),
    }));
    if (json) return { stdout: `${JSON.stringify({ tokens })}\n` };
    if (tokens.length === 0) return { stdout: `${CLI_WORDS.keyListEmpty}\n` };
    const rows = tokens.map(t => `${t.id}\t${t.name}\t${t.permissions.join(",")}\t${t.ends}`).join("\n");
    return { stdout: `${rows}\n` };
  }

  if (command.kind === "agent") {
    const key = validateProgramKey(approved.token);
    const rawAgent = approved.agent;
    const agentId = typeof rawAgent?.id === "string" && AGENT_ID_RE.test(rawAgent.id) ? rawAgent.id : null;
    if (agentId === null) {
      throw new CliError("response.invalid", "server returned an invalid agent id", { exitCode: EXIT_FAIL });
    }
    const agentName = rawAgent?.name === undefined ? command.name : safeText(rawAgent.name, "agent name", 64);
    if (agentName.trim() === "") {
      throw new CliError("response.invalid", "server returned an invalid agent name", { exitCode: EXIT_FAIL });
    }
    const perms = safePerms(rawAgent?.permissions ?? approved.permissions);
    const rawAtoms = rawAgent?.atoms ?? approved.atoms;
    const atoms = Array.isArray(rawAtoms) ? rawAtoms.map(a => safeText(a, "atom id", 255)) : null;
    const until = rawAgent?.until === undefined ? "" : safeText(rawAgent.until, "until", 64);
    const ends = approved.ends === undefined ? until : safeText(approved.ends, "ends", 64);
    const keyId = approved.id === undefined ? "" : safeText(approved.id, "id", 128);
    // AG16: keep the key in the profile's folder, mode 0600, named by the agent's id (never printing it).
    saveStoredAgentKey(profile, agentId, agentName, key);
    const sameAccount = profile.kind === "local";
    const out = {
      profile: profile.name,
      done: true as const,
      user: userName,
      agent: {
        id: agentId,
        name: agentName,
        permissions: perms,
        ...(atoms !== null ? { atoms } : {}),
        until,
      },
      key_id: keyId,
      ends,
      ...(sameAccount ? { warning: CLI_WORDS.agentHostWarning } : {}),
    };
    if (json) return { stdout: `${JSON.stringify(out)}\n` };
    const lines = [
      CLI_WORDS.agentCreated(agentName, userName),
      CLI_WORDS.agentNextConnect(agentName, profile.name),
    ];
    if (sameAccount) lines.push("", CLI_WORDS.agentHostWarning);
    return { stdout: `${lines.join("\n")}\n` };
  }

  // key_revoke
  const out = { done: true as const, id: command.tokenId };
  if (json) return { stdout: `${JSON.stringify(out)}\n` };
  return { stdout: `${CLI_WORDS.keyRevoked(command.tokenId)}\n` };
}
