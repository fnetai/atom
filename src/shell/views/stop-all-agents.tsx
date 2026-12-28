// AG11: global "Stop all agents" confirmation sheet reachable from You › Agents and ⌘K.
// Lazily loaded only when opened (0 bytes in Home, SH4). Focus lands on Cancel and Enter never stops.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { announce } from "../announce";
import { loadAsks } from "../asks";
import { bumpAgentsChanged, loadMyAgents, myAgentsList, stopAllMyAgents } from "../agents-data";
import { AGENT_WORDS } from "../agent-words";
import { NETWORK_FAILED } from "../common-words";
import { me, stopAllOpen } from "../state";
import { Banner } from "../ui/components";
import { Sheet } from "../ui/sheet";
import { said } from "../words";

export function StopAllAgentsSheet() {
  const [count, setCount] = useState<number | null>(() => {
    const cached = myAgentsList.value;
    return cached === null ? null : cached.filter(a => a.stopped === null).length;
  });
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const fetchCount = useCallback(async () => {
    const who = me.value?.id;
    if (!who) return;
    setLoadFailed(false);
    const list = await loadMyAgents(true);
    if (!mountedRef.current || me.value?.id !== who) return;
    if (list !== null) {
      setCount(list.filter(a => a.stopped === null).length);
      setLoadFailed(false);
    } else if (myAgentsList.value === null) {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void fetchCount();
    return () => {
      mountedRef.current = false;
    };
  }, [fetchCount]);

  const close = () => {
    if (!busy) stopAllOpen.value = false;
  };

  const confirm = async () => {
    if (busy) return;
    const who = me.value?.id;
    if (!who) return;
    setBusy(true);
    setError(null);
    const res = await stopAllMyAgents();
    if (!mountedRef.current || me.value?.id !== who) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      setError(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    const stopped = res.data.stopped;
    announce(stopped > 0 ? AGENT_WORDS.stopAllDone(stopped) : AGENT_WORDS.stopAllNone);
    bumpAgentsChanged();
    void loadAsks();
    stopAllOpen.value = false;
  };

  const activeCount = count ?? 0;
  const title = count === null ? AGENT_WORDS.stopAllLabel : activeCount === 0 ? AGENT_WORDS.stopAllLabel : AGENT_WORDS.stopAllTitle(activeCount);

  return (
    <Sheet
      title={title}
      label={title}
      cancel={count !== null && activeCount === 0 ? "Close" : "Cancel"}
      primary={
        count === null || activeCount > 0
          ? {
              label: AGENT_WORDS.stopAllConfirm(count ?? 0),
              danger: true,
              busy,
              disabled: count === null && !loadFailed,
              onClick: () => void confirm(),
            }
          : undefined
      }
      onClose={close}
    >
      {count !== null && activeCount === 0 ? (
        <p class="sheet-words">{AGENT_WORDS.stopAllNone}</p>
      ) : activeCount === 1 ? (
        <p class="sheet-words">{AGENT_WORDS.stopOneBody}</p>
      ) : (
        <p class="sheet-words">{AGENT_WORDS.stopAllBody}</p>
      )}
      {loadFailed ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => void fetchCount() }}>
          {NETWORK_FAILED}
        </Banner>
      ) : null}
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}
