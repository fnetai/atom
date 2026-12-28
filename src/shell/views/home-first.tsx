// Part 6b: lazy-loaded First Day welcome view for Home (drawn only when own directory is empty,
// no agent is connected, and nothing is waiting). Zero bytes in steady-state Home.

import { plainShown } from "../announce";
import { Button } from "../ui/components";
import { DocumentIcon } from "../ui/folder-icon";
import { AgentIcon } from "../ui/agent-icon";

function firstNameOf(name: string | undefined): string {
  return (name ?? "").replace(/@.*/, "").trim();
}

export function HomeFirstDay({
  name,
  canCreate,
  onWriteNote,
  onConnectAgent,
  onAllActivity,
}: {
  name: string | undefined;
  canCreate: boolean;
  onWriteNote: () => void;
  onConnectAgent: () => void;
  onAllActivity: () => void;
}) {
  const firstName = firstNameOf(name);
  return (
    <div class="home-first" data-home-first="1">
      <div class="home-first-intro">
        <h2 class="home-first-title">
          {firstName ? (
            <>
              This is your place, <bdi dir="auto">{plainShown(firstName)}</bdi>.
            </>
          ) : (
            "This is your place."
          )}
        </h2>
        <p class="home-first-lead">In avioos everything is an atom: a note, a list, a folder.</p>
      </div>
      <div class="home-first-cards">
        {canCreate ? (
          <div class="home-first-card">
            <div class="home-first-card-row">
              <span class="home-first-card-icon">
                <DocumentIcon />
              </span>
              <p class="home-first-card-body">Start with a note in My Atoms. You can write in plain text or Markdown and keep everything organised in folders.</p>
            </div>
            <div class="home-first-card-action">
              <Button kind="primary" onClick={onWriteNote}>
                Write a note
              </Button>
            </div>
          </div>
        ) : null}
        <div class="home-first-card">
          <div class="home-first-card-row">
            <span class="home-first-card-icon">
              <AgentIcon />
            </span>
            <p class="home-first-card-body">Give an agent a place to read or work, with rules for what it can do and what waits for your answer.</p>
          </div>
          <div class="home-first-card-action">
            <Button kind="plain" onClick={onConnectAgent}>
              Connect an agent
            </Button>
          </div>
        </div>
      </div>
      <div class="home-foot">
        <Button kind="quiet" onClick={onAllActivity}>
          All activity
        </Button>
      </div>
    </div>
  );
}
