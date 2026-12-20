// AG4, AG5, AG11, AG16: modal sheets for creating, editing, extending, starting, and minting keys
// for an agent, plus the one-time key reveal & 8-trigger synchronous wipe sheet.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { announce, plainShown } from "../announce";
import {
  AGENT_PERMISSION_ORDER,
  AGENT_WORDS,
  buildMcpHostSnippet,
  DEFAULT_HOLD_SWITCHES,
  detectPreset,
  DURATION_OPTIONS,
  holdsFromSwitches,
  hostLabel,
  PERMISSION_PRESETS,
  switchesFromHolds,
  type AgentPermission,
  type HoldSwitchState,
  type McpHostKind,
  type PermissionPreset,
} from "../agent-words";
import {
  createMyAgent,
  createMyAgentKey,
  patchMyAgent,
  startMyAgent,
  untilIsoFromDays,
  type AgentDetail,
  type AgentSummary,
  type CreatedAgentResult,
  type MintedAgentKey,
} from "../agents-data";
import { finding, me } from "../state";
import { Banner, Button } from "../ui/components";
import { Field } from "../ui/field";
import { RadioGroup, Toggle } from "../ui/form-controls";
import { Sheet } from "../ui/sheet";
import { permissionWords, said } from "../words";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

/** AG5: auto-wipe deadline (60 seconds) for one-time agent key reveal. */
const KEY_REVEAL_TTL_MS = 60_000;

/**
 * AG5, AG16: one-time agent key reveal sheet with Copy key, Copy settings for MCP hosts (never
 * embedding the key), and 8-trigger synchronous DOM/state wipe (auto-timer, Done/Close/Esc/scrim,
 * window blur, visibilitychange, beforeprint + @media print, pagehide/pageshow, ⌘K open, unmount).
 */
export function AgentKeyRevealSheet({
  agentName,
  keyValue,
  onClose,
}: {
  agentName: string;
  keyValue: string;
  onClose: () => void;
}) {
  const [liveKey, setLiveKey] = useState<string>(keyValue);
  const [remainingSecs, setRemainingSecs] = useState(Math.ceil(KEY_REVEAL_TTL_MS / 1000));
  const [status, setStatus] = useState("");
  const [copyBlocked, setCopyBlocked] = useState(false);
  const keyRef = useRef<HTMLTextAreaElement>(null);
  const closedRef = useRef(false);
  const mountedRef = useRef(true);
  const deadlineRef = useRef(Date.now() + KEY_REVEAL_TTL_MS);
  const isFinding = finding.value;

  const sayInSheet = (text: string) => {
    setStatus("");
    queueMicrotask(() => {
      if (mountedRef.current && !closedRef.current) setStatus(text);
    });
  };

  const wipeAndClose = (sayCleared: boolean) => {
    if (closedRef.current) return;
    closedRef.current = true;
    const el = keyRef.current ?? document.querySelector<HTMLTextAreaElement>("dialog[open] #agent-revealed-key");
    if (el !== null) el.value = "";
    setLiveKey("");
    if (sayCleared) announce(AGENT_WORDS.keyCleared);
    onClose();
  };

  const wipeRef = useRef(wipeAndClose);
  wipeRef.current = wipeAndClose;

  // Synchronous DOM wipe on unmount / route change + immediate listener arming (zero-frame gap).
  useLayoutEffect(() => {
    mountedRef.current = true;
    closedRef.current = false;
    const mountedEl = keyRef.current;
    const deadline = Date.now() + KEY_REVEAL_TTL_MS;
    deadlineRef.current = deadline;
    if (document.hidden) {
      wipeRef.current(false);
      return () => {
        mountedRef.current = false;
        if (mountedEl !== null) mountedEl.value = "";
      };
    }
    const expireTimer = setTimeout(() => wipeRef.current(true), KEY_REVEAL_TTL_MS);
    const tick = setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemainingSecs(left);
    }, 1000);
    const onBlur = () => wipeRef.current(true);
    const onVisibility = () => {
      if (document.hidden) wipeRef.current(true);
    };
    const onBeforePrint = () => wipeRef.current(true);
    const onPageHide = () => wipeRef.current(false);
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) wipeRef.current(false);
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeprint", onBeforePrint);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      mountedRef.current = false;
      clearTimeout(expireTimer);
      clearInterval(tick);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeprint", onBeforePrint);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      if (mountedEl !== null) mountedEl.value = "";
      const el = keyRef.current ?? document.querySelector<HTMLTextAreaElement>("dialog[open] #agent-revealed-key");
      if (el !== null) el.value = "";
    };
  }, []);

  // Opening ⌘K immediately wipes and closes the key reveal sheet.
  useLayoutEffect(() => {
    if (isFinding) wipeRef.current(true);
  }, [isFinding]);

  const copySecret = async () => {
    if (!liveKey || closedRef.current || Date.now() >= deadlineRef.current) return;
    try {
      await navigator.clipboard.writeText(liveKey);
      if (!mountedRef.current || closedRef.current) return;
      setCopyBlocked(false);
      sayInSheet(AGENT_WORDS.copiedKey);
    } catch {
      if (!mountedRef.current || closedRef.current) return;
      setCopyBlocked(true);
      sayInSheet(AGENT_WORDS.copyFallbackHint);
    }
  };

  const copyHost = async (host: McpHostKind) => {
    const snippet = buildMcpHostSnippet(host, agentName);
    try {
      await navigator.clipboard.writeText(snippet);
      sayInSheet(AGENT_WORDS.copiedSettings(hostLabel(host)));
    } catch {
      sayInSheet("Clipboard access was blocked.");
    }
  };

  return (
    <Sheet
      shown
      title={AGENT_WORDS.keyRevealTitle}
      under={<bdi dir="auto">{plainShown(agentName)}</bdi>}
      focus="cancel"
      cancel={AGENT_WORDS.keyDone}
      onClose={() => wipeAndClose(true)}
    >
      <div class="agent-sheet-fields">
        <p class="sheet-words">{AGENT_WORDS.keyRevealLead}</p>
        <p class="agent-note">{AGENT_WORDS.keyRevealTimer(remainingSecs)}</p>
        <div class="field">
          <div class="agent-revealed-head">
            <label class="field-label" for="agent-revealed-key">
              Key
            </label>
            <Button kind="quiet" onClick={() => void copySecret()}>
              {AGENT_WORDS.copyKey}
            </Button>
          </div>
          <textarea
            ref={keyRef}
            id="agent-revealed-key"
            class="agent-revealed-key"
            value={liveKey}
            readOnly
            rows={3}
            autoComplete="off"
            spellcheck={false}
            autoCorrect="off"
            autoCapitalize="off"
          />
        </div>
        {copyBlocked ? <p class="agent-note">{AGENT_WORDS.copyFallbackHint}</p> : null}
        <div class="agent-settings-box">
          <p class="agent-sheet-heading">{AGENT_WORDS.copySettingsFor}</p>
          <div class="agent-actions-row">
            {(["claude-desktop", "claude-code", "generic"] as const).map(host => (
              <Button key={host} kind="plain" onClick={() => void copyHost(host)}>
                {hostLabel(host)}
              </Button>
            ))}
          </div>
          <p class="agent-note">{AGENT_WORDS.settingsNote}</p>
        </div>
        {status ? (
          <p class="agent-note" role="status" aria-live="polite">
            {status}
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}

function HoldsSwitches({
  value,
  disabled,
  onChange,
}: {
  value: HoldSwitchState;
  disabled: boolean;
  onChange: (next: HoldSwitchState) => void;
}) {
  return (
    <div class="agent-sheet-group">
      <p class="agent-sheet-heading">{AGENT_WORDS.asksYouFirst}</p>
      <Toggle
        id="agent-hold-delete"
        label={AGENT_WORDS.holdDelete}
        checked={value.delete}
        disabled={disabled}
        onChange={v => onChange({ ...value, delete: v })}
      />
      <Toggle
        id="agent-hold-move"
        label={AGENT_WORDS.holdMove}
        checked={value.move}
        disabled={disabled}
        onChange={v => onChange({ ...value, move: v })}
      />
      <Toggle
        id="agent-hold-run"
        label={AGENT_WORDS.holdRun}
        checked={value.run}
        disabled={disabled}
        onChange={v => onChange({ ...value, run: v })}
      />
      <Toggle
        id="agent-hold-create-outside"
        label={AGENT_WORDS.holdCreateOutside}
        checked={value.createOutside}
        disabled={disabled}
        onChange={v => onChange({ ...value, createOutside: v })}
      />
      <Toggle
        id="agent-hold-update-outside"
        label={AGENT_WORDS.holdUpdateOutside}
        checked={value.updateOutside}
        disabled={disabled}
        onChange={v => onChange({ ...value, updateOutside: v })}
      />
    </div>
  );
}

function PermissionChoices({
  preset,
  customPerms,
  disabled,
  error,
  onPreset,
  onToggleCustom,
}: {
  preset: PermissionPreset;
  customPerms: readonly AgentPermission[];
  disabled: boolean;
  error?: string;
  onPreset: (next: PermissionPreset) => void;
  onToggleCustom: (perm: AgentPermission, checked: boolean) => void;
}) {
  return (
    <div class="agent-sheet-group">
      <RadioGroup
        id="agent-perms-preset"
        name="agent-perms-preset"
        label={AGENT_WORDS.whatItCanDo}
        options={[
          { value: "read", label: AGENT_WORDS.presetRead },
          { value: "change", label: AGENT_WORDS.presetChange },
          { value: "delete", label: AGENT_WORDS.presetDelete },
          { value: "custom", label: AGENT_WORDS.presetCustom },
        ]}
        value={preset}
        disabled={disabled}
        error={error}
        onChange={val => {
          if (val) onPreset(val as PermissionPreset);
        }}
      />
      {preset === "custom" ? (
        <div class="agent-sheet-group">
          {AGENT_PERMISSION_ORDER.map(perm => (
            <Toggle
              key={perm}
              id={`agent-perm-${perm.replace(".", "-")}`}
              label={permissionWords(perm)}
              checked={customPerms.includes(perm)}
              disabled={disabled}
              onChange={checked => onToggleCustom(perm, checked)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** AG4, AG5, A27: walk-through sheet creating an agent and its first key under one A27 proof. */
export function CreateAgentSheet({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (created: CreatedAgentResult) => void;
}) {
  const proof = useProofState();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [preset, setPreset] = useState<PermissionPreset>("change");
  const [customPerms, setCustomPerms] = useState<AgentPermission[]>([...PERMISSION_PRESETS.change]);
  const myDir = me.value?.directory ?? null;
  const [scope, setScope] = useState<"all" | "mine">(myDir !== null ? "mine" : "all");
  const [holds, setHolds] = useState<HoldSwitchState>({ ...DEFAULT_HOLD_SWITCHES });
  const [days, setDays] = useState<string>("90");
  const [keyName, setKeyName] = useState("Default key");
  const [nameErr, setNameErr] = useState<string | undefined>();
  const [permErr, setPermErr] = useState<string | undefined>();
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolvedPermissions = (): AgentPermission[] =>
    preset === "custom" ? customPerms : [...PERMISSION_PRESETS[preset]];

  const submit = async () => {
    if (busy) return;
    const who = me.value?.id;
    if (!who) return;
    const cleanName = name.trim();
    const perms = resolvedPermissions();
    const nErr = cleanName === "" ? "Enter a name for this agent." : undefined;
    const pErr = perms.length === 0 ? "Choose at least one permission." : undefined;
    const pIssue = proof.missingIssue();
    setNameErr(nErr);
    setPermErr(pErr);
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (nErr || pErr || pIssue) return;
    const auth = proof.payload();
    if (auth === null) return;

    const cleanKeyName = keyName.trim();
    const daysNum = Number(days) || 90;
    setBusy(true);
    const res = await createMyAgent({
      name: cleanName,
      description: description.trim(),
      permissions: perms,
      atoms: scope === "mine" && myDir !== null ? [myDir] : null,
      holds: holdsFromSwitches(holds),
      until: untilIsoFromDays(daysNum),
      ...(cleanKeyName !== "" ? { key_name: cleanKeyName, key_days: daysNum } : {}),
      ...auth,
    });
    if (!mountedRef.current || me.value?.id !== who) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      const code = res.status === 0 ? "network.failed" : res.data?.error;
      const text = said(code);
      const pi = proofIssueForCode(proof, code, text);
      if (pi !== null) setProofIssue(pi);
      else if (code === "agent.exists") setNameErr(text);
      else setFormErr(text);
      return;
    }
    proof.clear();
    onCreated(res.data);
  };

  return (
    <Sheet
      shown
      tall
      title="New agent"
      focus="field"
      cancel="Cancel"
      primary={{ label: "Create agent", busy, onClick: () => void submit() }}
      onClose={() => {
        proof.clear();
        onClose();
      }}
    >
      <div class="agent-sheet-fields">
        {formErr ? <Banner tone="failure">{formErr}</Banner> : null}
        <Field
          id="agent-create-name"
          label="Name"
          value={name}
          error={nameErr}
          disabled={busy}
          onInput={e => {
            setName((e.target as HTMLInputElement).value);
            setNameErr(undefined);
            setFormErr(undefined);
          }}
        />
        <Field
          id="agent-create-desc"
          label="What it’s for"
          optional
          value={description}
          disabled={busy}
          onInput={e => {
            setDescription((e.target as HTMLInputElement).value);
            setFormErr(undefined);
          }}
        />
        <PermissionChoices
          preset={preset}
          customPerms={customPerms}
          disabled={busy}
          error={permErr}
          onPreset={next => {
            setPreset(next);
            if (next !== "custom") setCustomPerms([...PERMISSION_PRESETS[next]]);
            setPermErr(undefined);
          }}
          onToggleCustom={(perm, checked) => {
            setCustomPerms(prev => (checked ? [...new Set([...prev, perm])] : prev.filter(p => p !== perm)));
            setPermErr(undefined);
          }}
        />
        {myDir !== null ? (
          <RadioGroup
            id="agent-create-scope"
            name="agent-create-scope"
            label="Where it can work"
            options={[
              { value: "mine", label: AGENT_WORDS.scopeMine },
              { value: "all", label: AGENT_WORDS.scopeAll },
            ]}
            value={scope}
            disabled={busy}
            onChange={val => {
              if (val === "mine" || val === "all") setScope(val);
            }}
          />
        ) : null}
        <HoldsSwitches value={holds} disabled={busy} onChange={setHolds} />
        <RadioGroup
          id="agent-create-until"
          name="agent-create-until"
          label="Works until"
          options={DURATION_OPTIONS}
          value={days}
          disabled={busy}
          onChange={val => {
            if (val) setDays(val);
          }}
        />
        <Field
          id="agent-create-key-name"
          label="First key name"
          optional
          hint="Creates a key right away so you can connect immediately."
          value={keyName}
          disabled={busy}
          onInput={e => setKeyName((e.target as HTMLInputElement).value)}
        />
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}

/** Checks whether proposed agent changes widen permissions, scope, hold rules, or `until` (AG4). */
function draftWidens(
  agent: AgentSummary,
  nextPerms: readonly string[],
  nextAtoms: string[] | null,
  nextSwitches: HoldSwitchState,
): boolean {
  for (const p of nextPerms) {
    if (!agent.permissions.includes(p)) return true;
  }
  if (agent.atoms !== null) {
    if (nextAtoms === null) return true;
    for (const a of nextAtoms) {
      if (!agent.atoms.includes(a)) return true;
    }
  }
  const prevSwitches = switchesFromHolds(agent.holds);
  if (
    (prevSwitches.delete && !nextSwitches.delete) ||
    (prevSwitches.move && !nextSwitches.move) ||
    (prevSwitches.run && !nextSwitches.run) ||
    (prevSwitches.createOutside && !nextSwitches.createOutside) ||
    (prevSwitches.updateOutside && !nextSwitches.updateOutside)
  ) {
    return true;
  }
  return false;
}

/** AG4: edits an agent; narrowing saves with no proof, widening asks for A27 proof. */
export function EditAgentSheet({
  agent,
  onClose,
  onSaved,
}: {
  agent: AgentDetail;
  onClose: () => void;
  onSaved: (updated: AgentDetail) => void;
}) {
  const proof = useProofState();
  const myDir = me.value?.directory ?? null;
  const [name, setName] = useState(agent.name);
  const [description, setDescription] = useState(agent.description ?? "");
  const [preset, setPreset] = useState<PermissionPreset>(() => detectPreset(agent.permissions));
  const [customPerms, setCustomPerms] = useState<AgentPermission[]>(() =>
    agent.permissions.filter((p): p is AgentPermission => (AGENT_PERMISSION_ORDER as readonly string[]).includes(p)),
  );
  const initialMine = myDir !== null && agent.atoms !== null && agent.atoms.length === 1 && agent.atoms[0] === myDir;
  const initialCustomAtoms = agent.atoms !== null && !initialMine;
  const [scope, setScope] = useState<"all" | "mine" | "keep">(initialMine ? "mine" : initialCustomAtoms ? "keep" : "all");
  const [holds, setHolds] = useState<HoldSwitchState>(() => switchesFromHolds(agent.holds));
  const [serverNeedsProof, setServerNeedsProof] = useState(false);
  const [nameErr, setNameErr] = useState<string | undefined>();
  const [permErr, setPermErr] = useState<string | undefined>();
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolvedPermissions = (): AgentPermission[] =>
    preset === "custom" ? customPerms : [...PERMISSION_PRESETS[preset]];
  const resolvedAtoms = (): string[] | null =>
    scope === "keep" ? agent.atoms : scope === "mine" && myDir !== null ? [myDir] : null;

  const needsProof = serverNeedsProof || draftWidens(agent, resolvedPermissions(), resolvedAtoms(), holds);

  const submit = async () => {
    if (busy) return;
    const who = me.value?.id;
    if (!who) return;
    const cleanName = name.trim();
    const perms = resolvedPermissions();
    const nErr = cleanName === "" ? "Enter a name for this agent." : undefined;
    const pErr = perms.length === 0 ? "Choose at least one permission." : undefined;
    const pIssue = needsProof ? proof.missingIssue() : null;
    setNameErr(nErr);
    setPermErr(pErr);
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (nErr || pErr || pIssue) return;
    const auth = needsProof ? proof.payload() : null;
    if (needsProof && auth === null) return;

    setBusy(true);
    const res = await patchMyAgent(agent.id, {
      name: cleanName,
      description: description.trim(),
      permissions: perms,
      atoms: resolvedAtoms(),
      holds: holdsFromSwitches(holds, agent.holds),
      ...(auth ?? {}),
    });
    if (!mountedRef.current || me.value?.id !== who) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      if (res.status > 0 && auth?.proof !== undefined) proof.clearTicket();
      const code = res.status === 0 ? "network.failed" : res.data?.error;
      const text = said(code);
      const pi = proofIssueForCode(proof, code, text);
      if (pi !== null) {
        setServerNeedsProof(true);
        setProofIssue(pi);
      } else if (code === "agent.exists") setNameErr(text);
      else setFormErr(text);
      return;
    }
    proof.clear();
    onSaved(res.data);
  };

  return (
    <Sheet
      shown
      tall
      title={
        <>
          Edit “<bdi dir="auto">{plainShown(agent.name)}</bdi>”
        </>
      }
      label={`Edit “${plainShown(agent.name)}”`}
      focus="field"
      cancel="Cancel"
      primary={{ label: "Save", busy, onClick: () => void submit() }}
      onClose={() => {
        proof.clear();
        onClose();
      }}
    >
      <div class="agent-sheet-fields">
        {formErr ? <Banner tone="failure">{formErr}</Banner> : null}
        <Field
          id="agent-edit-name"
          label="Name"
          value={name}
          error={nameErr}
          disabled={busy}
          onInput={e => {
            setName((e.target as HTMLInputElement).value);
            setNameErr(undefined);
          }}
        />
        <Field
          id="agent-edit-desc"
          label="What it’s for"
          optional
          value={description}
          disabled={busy}
          onInput={e => setDescription((e.target as HTMLInputElement).value)}
        />
        <PermissionChoices
          preset={preset}
          customPerms={customPerms}
          disabled={busy}
          error={permErr}
          onPreset={next => {
            setPreset(next);
            if (next !== "custom") setCustomPerms([...PERMISSION_PRESETS[next]]);
            setPermErr(undefined);
          }}
          onToggleCustom={(perm, checked) => {
            setCustomPerms(prev => (checked ? [...new Set([...prev, perm])] : prev.filter(p => p !== perm)));
            setPermErr(undefined);
          }}
        />
        {myDir !== null ? (
          <RadioGroup
            id="agent-edit-scope"
            name="agent-edit-scope"
            label="Where it can work"
            options={[
              ...(initialCustomAtoms ? [{ value: "keep", label: "Keep chosen folders" }] : []),
              { value: "mine", label: AGENT_WORDS.scopeMine },
              { value: "all", label: AGENT_WORDS.scopeAll },
            ]}
            value={scope}
            disabled={busy}
            onChange={val => {
              if (val === "mine" || val === "all" || val === "keep") setScope(val);
            }}
          />
        ) : null}
        <HoldsSwitches value={holds} disabled={busy} onChange={setHolds} />
        {needsProof ? (
          <ProofFields
            state={proof}
            issue={proofIssue}
            disabled={busy}
            onClearError={() => {
              setProofIssue(undefined);
              setFormErr(undefined);
            }}
          />
        ) : null}
      </div>
    </Sheet>
  );
}

/** AG4: extends an agent's `until` date with A27 proof. */
export function ExtendAgentSheet({
  agent,
  onClose,
  onExtended,
}: {
  agent: AgentSummary;
  onClose: () => void;
  onExtended: (updated: AgentDetail) => void;
}) {
  const proof = useProofState();
  const [days, setDays] = useState("90");
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async () => {
    if (busy) return;
    const who = me.value?.id;
    if (!who) return;
    const pIssue = proof.missingIssue();
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (pIssue) return;
    const auth = proof.payload();
    if (auth === null) return;
    setBusy(true);
    const res = await patchMyAgent(agent.id, { until: untilIsoFromDays(Number(days) || 90), ...auth });
    if (!mountedRef.current || me.value?.id !== who) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      const code = res.status === 0 ? "network.failed" : res.data?.error;
      const text = said(code);
      const pi = proofIssueForCode(proof, code, text);
      if (pi !== null) setProofIssue(pi);
      else setFormErr(text);
      return;
    }
    proof.clear();
    announce(AGENT_WORDS.extendDone(plainShown(agent.name)));
    onExtended(res.data);
  };

  return (
    <Sheet
      shown
      title={
        <>
          Extend “<bdi dir="auto">{plainShown(agent.name)}</bdi>”
        </>
      }
      label={AGENT_WORDS.extendTitle(plainShown(agent.name))}
      cancel="Cancel"
      primary={{ label: AGENT_WORDS.extendConfirm, busy, onClick: () => void submit() }}
      onClose={() => {
        proof.clear();
        onClose();
      }}
    >
      <div class="agent-sheet-fields">
        {formErr ? <Banner tone="failure">{formErr}</Banner> : null}
        <RadioGroup
          id="agent-extend-until"
          name="agent-extend-until"
          label="Works until"
          options={DURATION_OPTIONS}
          value={days}
          disabled={busy}
          onChange={val => {
            if (val) setDays(val);
          }}
        />
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}

/** AG11: starts a stopped agent again with A27 proof (never brings old keys back). */
export function StartAgentSheet({
  agent,
  onClose,
  onStarted,
}: {
  agent: AgentSummary;
  onClose: () => void;
  onStarted: () => void;
}) {
  const proof = useProofState();
  const [days, setDays] = useState("90");
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async () => {
    if (busy) return;
    const who = me.value?.id;
    if (!who) return;
    const pIssue = proof.missingIssue();
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (pIssue) return;
    const auth = proof.payload();
    if (auth === null) return;
    setBusy(true);
    const res = await startMyAgent(agent.id, { until: untilIsoFromDays(Number(days) || 90), ...auth });
    if (!mountedRef.current || me.value?.id !== who) return;
    setBusy(false);
    if (!res.ok) {
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      const code = res.status === 0 ? "network.failed" : res.data?.error;
      const text = said(code);
      const pi = proofIssueForCode(proof, code, text);
      if (pi !== null) setProofIssue(pi);
      else setFormErr(text);
      return;
    }
    proof.clear();
    announce(AGENT_WORDS.startDone(plainShown(agent.name)));
    onStarted();
  };

  return (
    <Sheet
      shown
      title={
        <>
          Start “<bdi dir="auto">{plainShown(agent.name)}</bdi>” again
        </>
      }
      label={AGENT_WORDS.startTitle(plainShown(agent.name))}
      cancel="Cancel"
      primary={{ label: AGENT_WORDS.startConfirm, busy, onClick: () => void submit() }}
      onClose={() => {
        proof.clear();
        onClose();
      }}
    >
      <div class="agent-sheet-fields">
        <p class="sheet-words">{AGENT_WORDS.startBody}</p>
        {formErr ? <Banner tone="failure">{formErr}</Banner> : null}
        <RadioGroup
          id="agent-start-until"
          name="agent-start-until"
          label="Works until"
          options={DURATION_OPTIONS}
          value={days}
          disabled={busy}
          onChange={val => {
            if (val) setDays(val);
          }}
        />
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}

/** AG5: creates a new key for an active agent with A27 proof. */
export function NewAgentKeySheet({
  agent,
  onClose,
  onMinted,
}: {
  agent: AgentSummary;
  onClose: () => void;
  onMinted: (minted: MintedAgentKey) => void;
}) {
  const proof = useProofState();
  const [name, setName] = useState("");
  const [days, setDays] = useState("90");
  const [nameErr, setNameErr] = useState<string | undefined>();
  const [proofIssue, setProofIssue] = useState<ProofIssue | undefined>();
  const [formErr, setFormErr] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async () => {
    if (busy) return;
    const who = me.value?.id;
    if (!who) return;
    const cleanName = name.trim();
    const nErr = cleanName === "" ? "Enter a name for this key." : undefined;
    const pIssue = proof.missingIssue();
    setNameErr(nErr);
    setProofIssue(pIssue ?? undefined);
    setFormErr(undefined);
    if (nErr || pIssue) return;
    const auth = proof.payload();
    if (auth === null) return;
    setBusy(true);
    const res = await createMyAgentKey(agent.id, { name: cleanName, days: Number(days) || 90, ...auth });
    if (!mountedRef.current || me.value?.id !== who) return;
    setBusy(false);
    if (!res.ok || res.data === null) {
      if (res.status > 0 && auth.proof !== undefined) proof.clearTicket();
      const code = res.status === 0 ? "network.failed" : res.data?.error;
      const text = said(code);
      const pi = proofIssueForCode(proof, code, text);
      if (pi !== null) setProofIssue(pi);
      else setFormErr(text);
      return;
    }
    proof.clear();
    onMinted(res.data);
  };

  return (
    <Sheet
      shown
      title="New key"
      under={<bdi dir="auto">{plainShown(agent.name)}</bdi>}
      focus="field"
      cancel="Cancel"
      primary={{ label: "Create key", busy, onClick: () => void submit() }}
      onClose={() => {
        proof.clear();
        onClose();
      }}
    >
      <div class="agent-sheet-fields">
        {formErr ? <Banner tone="failure">{formErr}</Banner> : null}
        <Field
          id="agent-new-key-name"
          label="Key name"
          value={name}
          error={nameErr}
          disabled={busy}
          onInput={e => {
            setName((e.target as HTMLInputElement).value);
            setNameErr(undefined);
          }}
        />
        <RadioGroup
          id="agent-new-key-days"
          name="agent-new-key-days"
          label="Works until"
          options={DURATION_OPTIONS}
          value={days}
          disabled={busy}
          onChange={val => {
            if (val) setDays(val);
          }}
        />
        <ProofFields
          state={proof}
          issue={proofIssue}
          disabled={busy}
          onClearError={() => {
            setProofIssue(undefined);
            setFormErr(undefined);
          }}
        />
      </div>
    </Sheet>
  );
}
