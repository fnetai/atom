// AS12: a single Waiting row shared by Home's "Waiting for you" section and `/waiting`.
// >= 44 px touch target, WaitingIcon in --accent-ink (--on-accent when focused in split),
// plain-text `say` wrapped in `<bdi dir="auto">` clamped to 2 lines, single metadata line
// with at most 1 context label and 1 time cue, and trailing Chevron.

import { askAttribution, askRowTime, type AskItem } from "../asks";
import { plainShown } from "../changing";
import { nameOf } from "../names";
import { Chevron, WaitingIcon } from "../ui/components";
import "./ask-row.css";

export function AskRow({
  ask,
  state,
  onClick,
}: {
  ask: AskItem;
  state?: "on" | "focus";
  onClick: () => void;
}) {
  const context = ask.about ? nameOf(ask.about) : askAttribution(ask.from);
  const time = askRowTime(ask);
  return (
    <li class="row-item">
      <button
        class={`row ask-row${state ? ` ${state}` : ""}`}
        type="button"
        data-live-id={ask.run.id}
        aria-current={state === "focus" ? "true" : undefined}
        onClick={onClick}
      >
        <WaitingIcon kind />
        <span class="row-text">
          <span class="ask-row-say">
            <bdi dir="auto">{plainShown(ask.say)}</bdi>
          </span>
          <span class="row-detail">
            <bdi dir="auto">{plainShown(context)}</bdi>
            {time ? ` · ${time}` : ""}
          </span>
        </span>
        <Chevron />
      </button>
    </li>
  );
}
