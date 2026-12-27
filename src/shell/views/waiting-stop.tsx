// AG14, SH4: lazy ActionMenu and confirmation Sheet for stopping an agent from Waiting's top bar.

import { useState } from "preact/hooks";
import { agentShown } from "../../shared/agent-shown";
import { canGoBackTo, replacePath, show, syncDocumentTitle } from "../address";
import { api } from "../api";
import { activeAsk, activeAskGone, answerError, asksList, waitingId } from "../asks";
import { removeAgentCallsLocal } from "../asks-more";
import { announce } from "../announce";
import { focusViewTitle, nextSurvivingId } from "../live";
import { remoteSignOut } from "../session";
import { me } from "../state";
import { ActionMenu } from "../ui/action-menu";
import { Banner } from "../ui/components";
import { Sheet } from "../ui/sheet";
import { WAITING_WORDS } from "../waiting-words";
import { said } from "../words";

export interface WaitingStopMenuProps {
  agent: { id: string; name: string };
  itemId: string;
  menuOpen: boolean;
  sheetOpen: boolean;
  anchorEl: HTMLButtonElement | null;
  wide: boolean;
  listRef: { current: HTMLElement | null };
  backFromHome: boolean;
  onMenuClose: (restore: boolean) => void;
  onOpenSheet: () => void;
  onCloseSheet: () => void;
}

export function WaitingStopMenu({
  agent,
  itemId,
  menuOpen,
  sheetOpen,
  anchorEl,
  wide,
  listRef,
  backFromHome,
  onMenuClose,
  onOpenSheet,
  onCloseSheet,
}: WaitingStopMenuProps) {
  const [stopBusy, setStopBusy] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);

  const handleStopConfirm = async () => {
    if (stopBusy) return;
    setStopBusy(true);
    setStopError(null);
    const who = me.value?.id;
    const idsBefore = (asksList.value ?? []).map(waitingId);
    const remainingIds = (asksList.value ?? [])
      .filter(a => !(a.kind === "held_call" && a.agent.id === agent.id))
      .map(waitingId);
    const nextFocusId = nextSurvivingId(itemId, idsBefore, remainingIds);

    const res = await api(`/api/v1/me/agents/${encodeURIComponent(agent.id)}/stop`, { method: "POST" });
    if (!who || me.value?.id !== who) return;
    setStopBusy(false);

    if (res.ok) {
      onCloseSheet();
      removeAgentCallsLocal(agent.id);
      announce(WAITING_WORDS.requestStoppedAgent(agentShown(agent.name)));
      if (wide) {
        activeAsk.value = null;
        activeAskGone.value = false;
        replacePath("/waiting", true);
        syncDocumentTitle();
        setTimeout(() => {
          if (nextFocusId !== null) {
            const btn = listRef.current?.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(nextFocusId)}"]`);
            if (btn) {
              btn.focus();
              return;
            }
          }
          const emptyTitle = document.querySelector<HTMLElement>(".waiting-view .empty-title");
          if (emptyTitle) {
            emptyTitle.focus({ preventScroll: true });
            return;
          }
          focusViewTitle();
        });
      } else if (backFromHome || ((history.state as { from?: string } | null)?.from === "/waiting" && canGoBackTo("/waiting"))) {
        history.back();
      } else {
        activeAsk.value = null;
        activeAskGone.value = false;
        replacePath("/waiting", true);
        void show({ place: "waiting", id: null }, {}, true);
      }
      return;
    }
    if (res.status === 401) {
      onCloseSheet();
      remoteSignOut();
      return;
    }
    if (res.status === 404 || res.status === 410) {
      onCloseSheet();
      removeAgentCallsLocal(agent.id);
      activeAskGone.value = true;
      return;
    }
    setStopError(said(answerError(res)));
  };

  return (
    <>
      {menuOpen ? (
        <ActionMenu
          label={`More actions for ${agentShown(agent.name)}`}
          anchor={wide && anchorEl !== null ? { el: anchorEl } : "phone"}
          phoneHeader={{ title: agentShown(agent.name) }}
          groups={[
            {
              id: "agent-actions",
              items: [
                {
                  id: "stop-agent",
                  label: `Stop ${agentShown(agent.name)}…`,
                  danger: true,
                  onSelect: () => {
                    setStopError(null);
                    onOpenSheet();
                  },
                },
              ],
            },
          ]}
          onClose={restore => onMenuClose(restore)}
        />
      ) : null}
      {sheetOpen ? (
        <Sheet
          title={
            <>
              Stop “<bdi dir="auto">{agentShown(agent.name)}</bdi>”?
            </>
          }
          label={agentShown(WAITING_WORDS.stopTitle(agent.name))}
          cancel={WAITING_WORDS.confirmCancel}
          primary={{
            label: WAITING_WORDS.stopConfirm,
            danger: true,
            busy: stopBusy,
            onClick: () => void handleStopConfirm(),
          }}
          onClose={onCloseSheet}
        >
          <p class="held-stop-body">{WAITING_WORDS.stopBody}</p>
          {stopError ? <Banner tone="failure">{stopError}</Banner> : null}
        </Sheet>
      ) : null}
    </>
  );
}
