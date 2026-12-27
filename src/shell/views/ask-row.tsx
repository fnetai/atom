// AS12, AG14: a single Waiting row shared by Home's "Waiting for you" section and `/waiting`.
// NEVER shows an agent's `reason` in a row.

import { isHeldCall, waitingId, type HeldCallItem, type WaitingItem } from "../asks";
import { askAttribution, askRowTime } from "../when-fully";
import { plainShown } from "../announce";
import { heldAtomLabel, heldCallSentenceParts, heldCallSubline } from "../held-copy";
import { nameOf } from "../names";
import { me } from "../state";
import { Chevron, WaitingIcon } from "../ui/components";
import { AgentIcon } from "../ui/agent-icon";

const iso = (s: string) => <bdi dir="auto">{plainShown(s)}</bdi>;

function heldSub(a: HeldCallItem, d?: string | null) {
  const t = a.touch;
  if (a.action === "move" && t.to) return <>to “{iso(heldAtomLabel(t.to, d))}”</>;
  if (a.action === "create" && t.copy) {
    return t.parent ? <>to “{iso(heldAtomLabel(t.parent, d))}”</> : <>to a place you can’t see</>;
  }
  if (a.action === "create" && t.parent) return <>in “{iso(heldAtomLabel(t.parent, d))}”</>;
  const s = heldCallSubline(a, d);
  return s ? iso(s) : null;
}

export function AskRow({ ask, state, onClick }: { ask: WaitingItem; state?: "on" | "focus"; onClick: () => void }) {
  const held = isHeldCall(ask);
  const d = held ? me.value?.directory : undefined;
  const p = held ? heldCallSentenceParts(ask, d) : null;
  const sub = held ? heldSub(ask, d) : iso(ask.about ? nameOf(ask.about) : askAttribution(ask.from));
  const time = askRowTime(held ? { asked_at: ask.held_at, until: ask.until } : ask);
  return (
    <li class="row-item">
      <button class={`row ask-row${state ? ` ${state}` : ""}`} type="button" data-live-id={waitingId(ask)} aria-current={state === "focus" ? "true" : undefined} onClick={onClick}>
        {held ? <AgentIcon kind /> : <WaitingIcon kind />}
        <span class="row-text">
          <span class="ask-row-say">
            {p ? (
              <>
                {iso(p.who)} {p.verb} {p.target !== undefined ? <>“{iso(p.target)}”</> : p.fallback}
                {p.suffix ? ` ${p.suffix}` : ""}
              </>
            ) : (
              iso((ask as Exclude<WaitingItem, HeldCallItem>).say)
            )}
          </span>
          <span class="row-detail ask-row-meta">
            {sub ? <span class="ask-row-sub">{sub}</span> : null}
            {time ? <span class="ask-row-time">{time}</span> : null}
          </span>
        </span>
        <Chevron />
      </button>
    </li>
  );
}
