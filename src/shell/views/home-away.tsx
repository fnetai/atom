// Part 6b (H5, UX12): Home's "While you were away" column, lazily loaded only when
// agent activity groups (or an away-section failure) are present (SH4).

import type { RefObject } from "preact";
import { go } from "../address";
import { plainShown } from "../announce";
import { NETWORK_FAILED } from "../common-words";
import { AgentIcon, Banner, Chevron, List, Section } from "../ui/components";
import { saidWhen } from "../when";

export interface HomeAwayAtom {
  id: string;
  name: string;
  type: string;
}

export interface HomeAwayGroup {
  agent: { id: string; name: string };
  verb: "created" | "changed" | "moved";
  at: string;
  count: number;
  sample: HomeAwayAtom[];
}

export interface HomeAwayPart {
  status: "loading" | "loaded" | "failed";
  groups: HomeAwayGroup[];
  more: boolean;
  error: string | null;
}

const iso = (s: string) => <bdi dir="auto">{plainShown(s)}</bdi>;

function awaySentence(group: HomeAwayGroup) {
  const who = iso(group.agent.name);
  const s = group.sample;
  if (group.count === 1 && s[0] !== undefined) {
    return (
      <>
        {who} {group.verb} “{iso(s[0].name)}”
      </>
    );
  }
  if (group.count === 2 && s[0] !== undefined && s[1] !== undefined) {
    return (
      <>
        {who} {group.verb} “{iso(s[0].name)}” and “{iso(s[1].name)}”
      </>
    );
  }
  return (
    <>
      {who} {group.verb} {group.count.toLocaleString("en")} atoms
    </>
  );
}

function awaySampleText(group: HomeAwayGroup) {
  if (group.count <= 2 || group.sample.length === 0) return null;
  const shown = group.sample.slice(0, 2);
  const rest = Math.max(0, group.count - shown.length);
  return (
    <>
      {shown.map((a, idx) => (
        <>
          {idx > 0 ? ", " : null}“{iso(a.name)}”
        </>
      ))}
      {rest > 0 ? `, and ${rest.toLocaleString("en")} more` : null}
    </>
  );
}

export function HomeAwaySection({
  part,
  awayRef,
  onRetry,
}: {
  part: HomeAwayPart;
  awayRef: RefObject<HTMLDivElement | null>;
  onRetry: () => void;
}) {
  return (
    <aside class="home-aside" ref={awayRef} data-home-part="away" aria-label="While you were away">
      <Section
        id="away-heading"
        title="While you were away"
        action={{ label: "All activity", onClick: () => go({ place: "activity", tab: "agents", id: null }) }}
      >
        {part.status === "failed" ? (
          <Banner tone="failure" action={{ label: "Try again", onClick: onRetry }}>
            {part.error ?? NETWORK_FAILED}
          </Banner>
        ) : (
          <List labelledby="away-heading" inset>
            {part.groups.map((group, idx) => {
              const samples = awaySampleText(group);
              const when = saidWhen(group.at);
              return (
                <li class="row-item" key={`${group.agent.id}:${group.at}:${idx}`}>
                  <button
                    class="row home-away-row"
                    type="button"
                    data-live-id={`away:${group.agent.id}:${idx}`}
                    onClick={() => {
                      if (group.count === 1 && group.sample[0] !== undefined) {
                        go({ place: "atoms", id: group.sample[0].id });
                      } else {
                        go({ place: "activity", tab: "agents", id: null });
                      }
                    }}
                  >
                    <AgentIcon kind />
                    <span class="row-text">
                      <span class="home-away-say">{awaySentence(group)}</span>
                      {samples !== null ? <span class="home-away-samples">{samples}</span> : null}
                      {when ? <span class="home-away-time">{when}</span> : null}
                    </span>
                    <Chevron />
                  </button>
                </li>
              );
            })}
          </List>
        )}
      </Section>
    </aside>
  );
}
