// DI10: what `avioos update` and `avioos rollback` say to a person while they work, on stderr: stdout holds the result alone. At a terminal the
// download is one line that is written over; elsewhere (a file, a pipe, a dumb terminal) each step is one plain line.

import { CLI_WORDS } from "./words";

export type UpdateStep =
  | { at: "looking" }
  | { at: "found"; version: string; current: string }
  | { at: "downloading"; done: number; total: number }
  | { at: "checking" }
  | { at: "placing" }
  | { at: "checking_previous" }
  | { at: "going_back"; version: string; current: string }
  | { at: "stopping"; profile: string; seconds: number }
  /** `copied`: when the copy was made, which may be long before the last update. */
  | { at: "putting_store_back"; profile: string; copied: Date }
  | { at: "starting"; profile: string }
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
        case "checking_previous":
          return line(CLI_WORDS.rollbackChecking);
        case "going_back":
          return line(CLI_WORDS.rollbackGoingBack(step.version, step.current));
        case "stopping":
          return line(CLI_WORDS.rollbackStopping(step.profile, step.seconds));
        case "putting_store_back":
          return line(CLI_WORDS.rollbackStore(step.profile, step.copied));
        case "starting":
          return line(CLI_WORDS.rollbackStarting(step.profile));
        case "restarting":
          return line(CLI_WORDS.updateRestarting(step.profile, step.seconds, step.waits));
        case "not_restarted":
          return line(step.ran ? CLI_WORDS.updateNotRestarted(step.profile) : CLI_WORDS.updateUnsure(step.profile));
      }
    },
  };
}
