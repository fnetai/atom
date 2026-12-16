// DI3, DI8: terminal prompts (with no-echo mode for passwords, 2FA codes, and vault secrets)
// and bounded stdin reading for piped secret values (<= 32,768 bytes, stripping at most one trailing newline).

import { StringDecoder } from "node:string_decoder";
import { CliError, EXIT_USAGE } from "./errors";

/** VT2, DI8: maximum UTF-8 byte length of a vault secret value read from stdin. */
export const VAULT_VALUE_LIMIT = 32_768;

export interface PromptIO {
  /** Whether stdin is an interactive terminal. */
  isTTY: boolean;
  /** Reads a line of input. When `echo` is false, never echoes typed characters to the terminal. */
  readLine(prompt: string, options: { echo: boolean }): Promise<string>;
  /** Reads raw bytes from stdin when non-interactive (capped at `maxBytes` + 2 to detect oversize). */
  readAll(maxBytes: number): Promise<Buffer>;
}

// Preserves trailing bytes after `\n` across sequential non-raw `readLine` calls (e.g. piped/multi-line input).
let bufferedStdin = "";

function readLineFromTty(prompt: string, echo: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    stderr.write(prompt);

    if (echo || !stdin.isTTY) {
      const existingNl = bufferedStdin.indexOf("\n");
      if (existingNl !== -1) {
        const line = bufferedStdin.slice(0, existingNl).replace(/\r$/, "");
        bufferedStdin = bufferedStdin.slice(existingNl + 1);
        resolve(line);
        return;
      }
      const decoder = new StringDecoder("utf8");
      const onData = (chunk: Buffer | string) => {
        bufferedStdin += typeof chunk === "string" ? chunk : decoder.write(chunk);
        const nl = bufferedStdin.indexOf("\n");
        if (nl !== -1) {
          const line = bufferedStdin.slice(0, nl).replace(/\r$/, "");
          bufferedStdin = bufferedStdin.slice(nl + 1);
          cleanup();
          resolve(line);
        }
      };
      const onEnd = () => {
        bufferedStdin += decoder.end();
        const line = bufferedStdin.replace(/\r?\n$/, "");
        bufferedStdin = "";
        cleanup();
        resolve(line);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        stdin.off("data", onData);
        stdin.off("end", onEnd);
        stdin.off("error", onError);
        stdin.pause();
      };
      stdin.resume();
      stdin.on("data", onData);
      stdin.on("end", onEnd);
      stdin.on("error", onError);
      return;
    }

    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let value = "";
    let inEscape = false;
    const decoder = new StringDecoder("utf8");
    const restoreRaw = () => {
      try {
        stdin.setRawMode(Boolean(wasRaw));
      } catch {
        // Ignore if stream closed.
      }
    };
    const onSignal = () => {
      stderr.write("\n");
      cleanup();
      reject(new CliError("input.invalid", "interrupted", { exitCode: EXIT_USAGE }));
    };
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      process.off("exit", restoreRaw);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSignal);
      restoreRaw();
      stdin.pause();
    };
    process.once("exit", restoreRaw);
    process.once("SIGTERM", onSignal);
    process.once("SIGHUP", onSignal);
    const onData = (chunk: Buffer) => {
      const text = decoder.write(chunk);
      for (const ch of text) {
        if (inEscape) {
          // Consume CSI/SS3 escape sequence bytes (e.g. arrow keys) until final byte.
          if ((ch >= "@" && ch <= "~") || ch === "\u001b") inEscape = false;
          continue;
        }
        if (ch === "\u001b") {
          inEscape = true;
          continue;
        }
        if (ch === "\u0003") {
          // Ctrl+C
          stderr.write("\n");
          cleanup();
          reject(new CliError("input.invalid", "interrupted", { exitCode: EXIT_USAGE }));
          return;
        }
        if (ch === "\u0004") {
          // Ctrl+D (EOF)
          stderr.write("\n");
          cleanup();
          resolve(value);
          return;
        }
        if (ch === "\r" || ch === "\n") {
          stderr.write("\n");
          cleanup();
          resolve(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          // Remove last Unicode code point.
          const chars = [...value];
          chars.pop();
          value = chars.join("");
          continue;
        }
        value += ch;
      }
    };
    const onEnd = () => {
      stderr.write("\n");
      cleanup();
      resolve(value);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
  });
}

async function readAllFromStdin(maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes + 2) {
      throw new CliError("input.invalid", `input exceeds ${maxBytes} bytes`, { exitCode: EXIT_USAGE });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function systemPromptIO(): PromptIO {
  return {
    isTTY: Boolean(process.stdin.isTTY),
    readLine: (prompt, options) => readLineFromTty(prompt, options.echo),
    readAll: maxBytes => readAllFromStdin(maxBytes),
  };
}

/**
 * DI8: reads a vault secret value — at a terminal without echo, otherwise from stdin up to
 * 32,768 bytes stripping at most one final `\n` (or `\r\n`). Never echoes or includes value in errors.
 */
export async function readVaultSecretValue(io: PromptIO): Promise<string> {
  let raw: string;
  if (io.isTTY) {
    raw = await io.readLine("Secret value: ", { echo: false });
  } else {
    const bytes = await io.readAll(VAULT_VALUE_LIMIT);
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new CliError("input.invalid", "secret value must be valid UTF-8", { exitCode: EXIT_USAGE });
    }
    if (raw.endsWith("\r\n")) raw = raw.slice(0, -2);
    else if (raw.endsWith("\n")) raw = raw.slice(0, -1);
  }
  if (raw.length === 0) {
    throw new CliError("input.invalid", "secret value must not be empty", { exitCode: EXIT_USAGE });
  }
  if (Buffer.byteLength(raw, "utf8") > VAULT_VALUE_LIMIT) {
    throw new CliError("input.invalid", `secret value exceeds ${VAULT_VALUE_LIMIT} bytes`, { exitCode: EXIT_USAGE });
  }
  return raw;
}
