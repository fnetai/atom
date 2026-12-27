// Part 6b (UX12): Home's "While you were away" column, lazily loaded only when
// agent activity groups are present (SH4).

import { Fragment, type RefObject } from "preact";
import { go } from "../address";
import { isAnswerGuarded } from "../answer-guard-core";
import { plainShown } from "../announce";
import { Chevron, List, Section } from "../ui/components";
import { AgentIcon } from "../ui/agent-icon";
import { sideBar } from "../ui/layout";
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
  count_more?: boolean;
  sample: HomeAwayAtom[];
}

export interface HomeAwayPart {
  groups: HomeAwayGroup[];
  more: boolean;
}

const iso = (s: string) => <bdi dir="auto">{plainShown(s)}</bdi>;

function awaySentence(group: HomeAwayGroup) {
  const who = iso(group.agent.name);
  const s = group.sample;
  if (group.count_more === true) {
    return (
      <>
        {who} {group.verb} at least {group.count.toLocaleString("en")} {group.count === 1 ? "atom" : "atoms"}
      </>
    );
  }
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
  if ((group.count <= 2 && group.count_more !== true) || group.sample.length === 0) return null;
  const shown = group.sample.slice(0, 2);
  const rest = Math.max(0, group.count - shown.length);
  return (
    <>
      {shown.map((a, idx) => (
        <Fragment key={a.id}>
          {idx > 0 ? ", " : null}“{iso(a.name)}”
        </Fragment>
      ))}
      {group.count_more === true ? ", and more" : rest > 0 ? `, and ${rest.toLocaleString("en")} more` : null}
    </>
  );
}

export function HomeAwaySection({
  part,
  awayRef,
}: {
  part: HomeAwayPart;
  awayRef: RefObject<HTMLDivElement | null>;
}) {
  const openAgentsActivity = () => go({ place: "activity", tab: "agents", id: null }, {}, true, !sideBar.value ? "down" : null);
  return (
    <aside class="home-aside" ref={awayRef} data-home-part="away" aria-label="While you were away">
      <Section
        id="away-heading"
        title="While you were away"
        action={{ label: "All activity", onClick: openAgentsActivity }}
      >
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
                    if (isAnswerGuarded()) return;
                    if (group.count === 1 && group.count_more !== true && group.sample[0] !== undefined) {
                      go({ place: "atoms", id: group.sample[0].id });
                    } else {
                      openAgentsActivity();
                    }
                  }}
                >
                  <AgentIcon kind />
                  <span class="row-text">
                    <span class="home-away-say">
                      {!/\bagent\b/i.test(group.agent.name) ? <span class="visually-hidden">agent </span> : null}
                      {awaySentence(group)}
                    </span>
                    {samples !== null ? <span class="home-away-samples">{samples}</span> : null}
                    {when ? <span class="home-away-time">{when}</span> : null}
                  </span>
                  <Chevron />
                </button>
              </li>
            );
          })}
        </List>
      </Section>
    </aside>
  );
}
