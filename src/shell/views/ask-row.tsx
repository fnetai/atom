// AS12, AG14: a single Waiting row shared by Home's "Waiting for you" section and `/waiting`.
// NEVER shows an agent's `reason` in a row.

import type { ComponentChildren } from "preact";
import { isHeldCall, waitingId, type HeldCallItem, type WaitingItem } from "../asks";
import { askAttribution, askRowTime } from "../when-fully";
import { agentShown } from "../../shared/agent-shown";
import { plainShown } from "../announce";
import { heldAtomLabel, heldCallSentenceParts, heldCallSubline } from "../held-copy";
import { nameOf } from "../names";
import { me } from "../state";
import { Chevron, WaitingIcon } from "../ui/components";
import { AgentIcon } from "../ui/agent-icon";

const iso = (s: string) => <bdi dir="auto">{plainShown(s)}</bdi>;
const agentIso = (s: string) => <bdi dir="auto">{agentShown(s)}</bdi>;

export function heldSub(a: HeldCallItem, d?: string | null) {
  const t = a.touch;
  if (a.action === "move" && t.to) return <>To “{agentIso(heldAtomLabel(t.to, d))}”</>;
  if (a.action === "create" && t.copy) {
    return t.parent ? <>To “{agentIso(heldAtomLabel(t.parent, d))}”</> : <>To a place you can’t see</>;
  }
  if (a.action === "create" && t.parent) return <>In “{agentIso(heldAtomLabel(t.parent, d))}”</>;
  const s = heldCallSubline(a, d);
  return s ? agentIso(s) : null;
}

export function AskRow({
  ask,
  state,
  chevron = true,
  actions,
  itemClass,
  dataHeldRow,
  directory,
  onClick,
}: {
  ask: WaitingItem;
  state?: "on" | "focus";
  chevron?: boolean;
  actions?: ComponentChildren;
  itemClass?: string;
  dataHeldRow?: string;
  directory?: string | null;
  onClick: () => void;
}) {
  const held = isHeldCall(ask);
  const d = held ? (directory !== undefined ? directory : me.value?.directory) : undefined;
  const p = held ? heldCallSentenceParts(ask, d) : null;
  const sub = held ? heldSub(ask, d) : iso(ask.about ? nameOf(ask.about) : askAttribution(ask.from));
  const time = askRowTime(held ? { asked_at: ask.held_at, until: ask.until } : ask);
  const shownWho = p ? agentShown(p.who) : "";
  return (
    <li class={itemClass ?? "row-item"} data-held-row={dataHeldRow}>
      <button class={`row ask-row${state ? ` ${state}` : ""}`} type="button" data-live-id={waitingId(ask)} aria-current={state === "focus" ? "true" : undefined} onClick={onClick}>
        {held ? <AgentIcon kind /> : <WaitingIcon kind />}
        <span class="row-text">
          <span class="ask-row-say">
            {p ? (
              <>
                <span class="held-row-who" title={shownWho}><bdi dir="auto">{shownWho}</bdi></span>{" "}
                <span class="held-row-act">
                  {p.verb} {p.target !== undefined ? <>“{agentIso(p.target)}”</> : p.fallback}
                  {p.suffix ? ` ${p.suffix}` : ""}
                </span>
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
        {chevron ? <Chevron /> : null}
      </button>
      {actions}
    </li>
  );
}
