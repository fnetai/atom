// DI1: command-line failure codes (kept apart from Model's `ErrorCode`) and exit codes.

import { AtomError, type ErrorCode } from "../../contract/model";

/** DI1: failures owned by the command line, named in `failures.md` under "The command line". */
export type CliFailureCode =
  | "profile.invalid"
  | "profile.exists"
  | "profile.not_found"
  | "remote.insecure"
  | "release.unsigned"
  | "release.not_newer"
  | "release.channel"
  | "release.digest"
  | "confirm.missing"
  | "token.missing"
  | "response.invalid";

export type CliCode = CliFailureCode | ErrorCode;

/** DI1: command exit codes. */
export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
/** DI1: `avioos status` when the profile is not running (not a failure). */
export const EXIT_STOPPED = 3;

export class CliError extends Error {
  readonly code: CliCode;
  readonly exitCode: 1 | 2;
  readonly detail?: string;
  readonly extra?: Record<string, unknown>;

  constructor(code: CliCode, detail?: string, options: { exitCode?: 1 | 2; extra?: Record<string, unknown>; cause?: unknown } = {}) {
    super(detail ? `${code}: ${detail}` : code, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CliError";
    this.code = code;
    this.exitCode = options.exitCode ?? (code === "input.invalid" ? EXIT_USAGE : EXIT_FAIL);
    this.detail = detail;
    this.extra = options.extra;
  }
}

export function asCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof AtomError) {
    return new CliError(error.code, error.about, {
      exitCode: error.code === "input.invalid" ? EXIT_USAGE : EXIT_FAIL,
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new CliError("server.failed", message, { exitCode: EXIT_FAIL, cause: error });
}
