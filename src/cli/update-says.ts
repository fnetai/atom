// DI10: what `avioos update` says to a person while it works, on stderr: stdout holds the result alone. At a terminal the
// download is one line that is written over; elsewhere (a file, a pipe, a dumb terminal) each step is one plain line.

import { CLI_WORDS } from "./words";

export type UpdateStep =
  | { at: "looking" }
  | { at: "found"; version: string; current: string }
  | { at: "downloading"; done: number; total: number }
  | { at: "checking" }
  | { at: "placing" }
  /** `waits`: the command is there until it is done (`launchctl`); systemd goes on by itself. */
  | { at: "restarting"; profile: string; seconds: number; waits: boolean }
  /** `ran`: it runs, as the service manager said; else nobody could say whether it does. */
  | { at: "not_restarted"; profile: string; ran: boolean };

export interface UpdateSayer {
  say(step: UpdateStep): void;
  /** Ends a line that is still written over, so that what comes after it (an error, too) starts on a line of its own. */
  end(): void;
}

export function updateSayer(write: (text: string) => void, terminal: boolean): UpdateSayer {
  let open = "";
  let percent = -1;
  const end = () => {
    if (open !== "") write("\n");
    open = "";
  };
  const line = (text: string) => {
    end();
    write(`${text}\n`);
  };
  return {
    end,
    say(step) {
      switch (step.at) {
        case "looking":
          return line(CLI_WORDS.updateLooking);
        case "found":
          return line(CLI_WORDS.updateFound(step.version, step.current));
        case "downloading": {
          const now = step.total > 0 ? Math.min(100, Math.floor((step.done / step.total) * 100)) : 0;
          if (now === percent) return;
          const first = percent === -1;
          percent = now;
          if (!terminal) {
            if (first) line(CLI_WORDS.updateDownloading(step.total));
            return;
          }
          const text = CLI_WORDS.updateDownloaded(now, step.total);
          write(`\r${text.padEnd(open.length)}`);
          open = text;
          return;
        }
        case "checking":
          return line(CLI_WORDS.updateChecking);
        case "placing":
          return line(CLI_WORDS.updatePlacing);
        case "restarting":
          return line(CLI_WORDS.updateRestarting(step.profile, step.seconds, step.waits));
        case "not_restarted":
          return line(step.ran ? CLI_WORDS.updateNotRestarted(step.profile) : CLI_WORDS.updateUnsure(step.profile));
      }
    },
  };
}
