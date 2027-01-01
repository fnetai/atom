// SM3, SM11, SM12, A27: lazy-loaded modal sheets for Settings › Search by meaning
// (Ollama ready/no-model/missing, Use another service with A27 proof, Stopped confirmation, Turn off).

import { useEffect, useRef, useState } from "preact/hooks";
import { announce } from "../announce";
import { api } from "../api";
import { loadMeaningStatus, type MeaningResponse } from "../meaning-data";
import { Banner, Button } from "../ui/components";
import { Field } from "../ui/field";
import { Sheet } from "../ui/sheet";
import { said } from "../words";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

export interface ProbeModel {
  name: string;
  size_bytes: number | null;
  remote: boolean;
  known_embedding: boolean;
}

export type ProbeResult =
  | { status: "ready"; models: ProbeModel[]; recommended: string; approx_mb: number }
  | { status: "no_model"; recommended: string; approx_mb: number }
  | { status: "not_found" };

export type MeaningSheetState =
  | { kind: "probe"; result: ProbeResult; initialModel?: string }
  | { kind: "outside"; initialProtocol?: "ollama" | "openai"; initialUrl?: string; initialModel?: string; hasExistingKey?: boolean }
  | { kind: "stopped_consent"; model: string }
  | { kind: "turn_off_outside" };

function parseMeaningError(status: number, body: { error?: string; about?: string } | null): string {
  const code = status === 0 ? "network.failed" : body?.error;
  if (code === "meaning.unavailable" && typeof body?.about === "string") {
    try {
      const info = JSON.parse(body.about) as { kind?: string; status?: number | null };
      if (info.kind === "http_status" && typeof info.status === "number") {
        return `The chosen service answered with an error (${info.status}).`;
      }
      if (info.kind === "timeout") {
        return "The chosen service took too long to answer. Search by words still works.";
      }
      if (info.kind === "redirect") {
        return "The chosen service redirected the request, which is not allowed.";
      }
    } catch {
      // Fall through to generic sentence.
    }
  }
  return said(code);
}

export function MeaningSheetHost({
  sheet,
  onClose,
  onSwitchSheet,
  onDone,
}: {
  sheet: MeaningSheetState;
  onClose: () => void;
  onSwitchSheet: (next: MeaningSheetState) => void;
  onDone: (next?: MeaningResponse) => void;
}) {
  if (sheet.kind === "probe") {
    return (
      <ProbeSheet
        result={sheet.result}
        initialModel={sheet.initialModel}
        onClose={onClose}
        onOpenOther={() => onSwitchSheet({ kind: "outside" })}
        onUpdateProbe={result => onSwitchSheet({ kind: "probe", result, initialModel: sheet.initialModel })}
        onOpenStopped={model => onSwitchSheet({ kind: "stopped_consent", model })}
        onDone={onDone}
      />
    );
  }
  if (sheet.kind === "outside") {
    return (
      <OutsideSheet
        initialProtocol={sheet.initialProtocol}
        initialUrl={sheet.initialUrl}
        initialModel={sheet.initialModel}
        hasExistingKey={sheet.hasExistingKey}
        onOpenProbe={result => onSwitchSheet({ kind: "probe", result })}
        onClose={onClose}
        onDone={onDone}
      />
    );
  }
  if (sheet.kind === "stopped_consent") {
    return <StoppedConsentSheet model={sheet.model} onClose={onClose} onDone={onDone} />;
  }
  return <TurnOffOutsideSheet onClose={onClose} onDone={onDone} />;
}

function ProbeSheet({
  result,
  initialModel,
  onClose,
  onOpenOther,
  onUpdateProbe,
  onOpenStopped,
  onDone,
}: {
  result: ProbeResult;
  initialModel?: string;
  onClose: () => void;
  onOpenOther: () => void;
  onUpdateProbe: (next: ProbeResult) => void;
  onOpenStopped: (model: string) => void;
  onDone: (next?: MeaningResponse) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  const pickModel = (res: ProbeResult, preferred?: string) => {
    if (res.status !== "ready") return "qwen3-embedding:0.6b";
    if (preferred && res.models.some(m => m.name === preferred)) return preferred;
    return res.models[0]?.name ?? res.recommended;
  };
  const [selectedModel, setSelectedModel] = useState(() => pickModel(result, initialModel));
  const abortRef = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (result.status === "ready") {
      setSelectedModel(pickModel(result, initialModel));
    }
  }, [result, initialModel]);

  const checkAgain = async () => {
    if (busy) return;
    setBusy(true);
    setErr("");
    const ac = new AbortController();
    abortRef.current = ac;
    const res = await api<ProbeResult & { error?: string }>("/api/v1/system/meaning/probe", {
      method: "POST",
      body: {},
      signal: ac.signal,
    });
    if (!mounted.current || ac.signal.aborted) return;
    setBusy(false);
    if (!res.ok || !res.data) {
      setErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    onUpdateProbe(res.data);
  };

  const turnOnLocal = async () => {
    if (busy || result.status !== "ready") return;
    const chosen = result.models.find(m => m.name === selectedModel);
    if (chosen?.remote) {
      onOpenStopped(selectedModel);
      return;
    }
    setBusy(true);
    setErr("");
    const ac = new AbortController();
    abortRef.current = ac;
    const res = await api<{ ok?: boolean; error?: string; about?: string }>("/api/v1/system/meaning", {
      method: "POST",
      body: { action: "enable_local_ollama", model: selectedModel },
      signal: ac.signal,
    });
    if (!mounted.current || ac.signal.aborted) return;
    setBusy(false);
    if (!res.ok) {
      if (res.data?.error === "meaning.needs_consent") {
        onOpenStopped(selectedModel);
        return;
      }
      setErr(parseMeaningError(res.status, res.data));
      return;
    }
    announce("Search by meaning is turning on.");
    onDone();
  };

  const closeAndAbort = () => {
    const wasBusy = busy || abortRef.current !== null;
    abortRef.current?.abort();
    onClose();
    if (wasBusy) void loadMeaningStatus(true);
  };

  if (result.status === "ready") {
    const models = result.models;
    const selectedRemote = (models.length === 1 ? models[0]?.remote : models.find(m => m.name === selectedModel)?.remote) === true;
    return (
      <Sheet
        title="Use Ollama on this computer"
        focus="cancel"
        cancel="Cancel"
        primary={{
          label: selectedRemote ? (busy ? "Turning on…" : "Continue…") : busy ? "Turning on…" : "Turn on",
          onClick: () => void turnOnLocal(),
          busy,
          closable: true,
        }}
        onClose={closeAndAbort}
      >
        {err ? <Banner tone="failure">{err}</Banner> : null}
        {models.length === 1 ? (
          <div class="meaning-readonly-box">
            <span class="meaning-readonly-label">Model</span>
            <span class="meaning-readonly-value">{models[0]!.name}</span>
          </div>
        ) : (
          <div class="field">
            <div class="field-head">
              <label class="field-label" for="meaning-ollama-model">Model</label>
            </div>
            <select
              id="meaning-ollama-model"
              class="meaning-model-select"
              value={selectedModel}
              disabled={busy}
              onChange={e => setSelectedModel((e.currentTarget as HTMLSelectElement).value)}
            >
              {models.map(m => (
                <option key={m.name} value={m.name}>
                  {m.remote ? `${m.name} (sends outside)` : m.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <p class="meaning-sheet-note">
          {selectedRemote
            ? "This model sends your atoms and what you search for to a service outside this avioos."
            : "Your text stays in this avioos."}
        </p>
        <div class="meaning-sheet-link">
          <Button kind="quiet" disabled={busy} onClick={onOpenOther}>
            Use another service…
          </Button>
        </div>
      </Sheet>
    );
  }

  if (result.status === "no_model") {
    const cmd = `ollama pull ${result.recommended}`;
    const copyCmd = async () => {
      try {
        await navigator.clipboard.writeText(cmd);
        setCopied(true);
        announce("Copied command.");
      } catch {
        setCopied(false);
      }
    };
    return (
      <Sheet
        title="Add a model to Ollama"
        focus="cancel"
        cancel="Cancel"
        primary={{ label: busy ? "Checking…" : "Check again", onClick: () => void checkAgain(), busy, closable: true }}
        onClose={closeAndAbort}
      >
        {err ? <Banner tone="failure">{err}</Banner> : null}
        <p class="meaning-sheet-note">
          {`Ollama is running on this computer, but has no model for search by meaning yet. Run this command to add one (about ${result.approx_mb} MB):`}
        </p>
        <div class="meaning-code-box">
          <code class="meaning-code">{cmd}</code>
          <Button kind="plain" size="small" onClick={() => void copyCmd()}>
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
        <div class="meaning-sheet-link">
          <Button kind="quiet" disabled={busy} onClick={onOpenOther}>
            Use another service…
          </Button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet
      title="No model found on this computer"
      focus="cancel"
      cancel="Cancel"
      primary={{ label: busy ? "Checking…" : "Check again", onClick: () => void checkAgain(), busy, closable: true }}
      onClose={closeAndAbort}
    >
      {err ? <Banner tone="failure">{err}</Banner> : null}
      <p class="meaning-sheet-note">
        Search by meaning needs a small model running on this computer, for example Ollama. Install and start Ollama, then check again.
      </p>
      <div>
        <Button kind="quiet" disabled={busy} onClick={onOpenOther}>
          Use another service…
        </Button>
      </div>
    </Sheet>
  );
}

function OutsideSheet({
  initialProtocol,
  initialUrl,
  initialModel,
  hasExistingKey,
  onOpenProbe,
  onClose,
  onDone,
}: {
  initialProtocol?: "ollama" | "openai";
  initialUrl?: string;
  initialModel?: string;
  hasExistingKey?: boolean;
  onOpenProbe: (result: ProbeResult) => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const proof = useProofState();
  const [url, setUrl] = useState(initialUrl ?? "");
  const [model, setModel] = useState(initialModel ?? "");
  const [apiKey, setApiKey] = useState("");
  const [protocol, setProtocol] = useState<"ollama" | "openai">(initialProtocol ?? "openai");
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState("");
  const [issue, setIssue] = useState<ProofIssue | undefined>(undefined);
  const abortRef = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abortRef.current?.abort();
      setApiKey("");
      proof.clear();
    };
  }, []);

  const submit = async () => {
    if (busy) return;
    const cleanUrl = url.trim();
    const cleanModel = model.trim();
    if (cleanUrl === "") {
      setFormErr("Enter the address of the service.");
      return;
    }
    if (cleanModel === "") {
      setFormErr("Enter the model name to use.");
      return;
    }
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const proofPayload = proof.payload();
    if (proofPayload === null) return;

    setBusy(true);
    setFormErr("");
    setIssue(undefined);
    const ac = new AbortController();
    abortRef.current = ac;
    const res = await api<{ ok?: boolean; error?: string; about?: string }>("/api/v1/system/meaning", {
      method: "POST",
      body: {
        action: "enable_typed",
        protocol,
        url: cleanUrl,
        model: cleanModel,
        ...(apiKey !== "" ? { api_key: apiKey } : hasExistingKey ? { keep_api_key: true } : {}),
        ...proofPayload,
      },
      signal: ac.signal,
    });
    if (!mounted.current || ac.signal.aborted) return;
    setBusy(false);
    if (res.ok) {
      setApiKey("");
      proof.clear();
      announce("Search by meaning is turning on.");
      onDone();
      return;
    }
    if (res.status > 0 && proofPayload.proof !== undefined) proof.clearTicket();
    const code = res.status === 0 ? "network.failed" : res.data?.error;
    const text = parseMeaningError(res.status, res.data);
    const pErr = proofIssueForCode(proof, code, text);
    if (pErr !== null) setIssue(pErr);
    else setFormErr(text);
  };

  const openLocalOllama = async () => {
    if (busy) return;
    setBusy(true);
    setFormErr("");
    const ac = new AbortController();
    abortRef.current = ac;
    const res = await api<ProbeResult & { error?: string }>("/api/v1/system/meaning/probe", {
      method: "POST",
      body: {},
      signal: ac.signal,
    });
    if (!mounted.current || ac.signal.aborted) return;
    setBusy(false);
    if (!res.ok || !res.data) {
      setFormErr(parseMeaningError(res.status, res.data));
      return;
    }
    setApiKey("");
    proof.clear();
    onOpenProbe(res.data);
  };

  const closeAndAbort = () => {
    const wasBusy = busy || abortRef.current !== null;
    abortRef.current?.abort();
    setApiKey("");
    proof.clear();
    onClose();
    if (wasBusy) void loadMeaningStatus(true);
  };

  return (
    <Sheet
      title="Use another service"
      focus="cancel"
      cancel="Cancel"
      primary={{ label: busy ? "Connecting…" : "Send and turn on", onClick: () => void submit(), busy, closable: true }}
      onClose={closeAndAbort}
    >
      <Banner tone="info">
        Your atoms and what you search for will be sent to a service outside this avioos. Each signed-in person will be told once.
      </Banner>
      {formErr ? <Banner tone="failure">{formErr}</Banner> : null}
      <div class="meaning-sheet-fields">
        <Field
          id="meaning-typed-url"
          label="Address"
          type="url"
          placeholder="https://embed.example.com/v1"
          value={url}
          disabled={busy}
          autoComplete="off"
          onInput={e => {
            setUrl(e.currentTarget.value);
            setFormErr("");
          }}
        />
        <Field
          id="meaning-typed-model"
          label="Model"
          type="text"
          placeholder="text-embedding-3-small"
          value={model}
          disabled={busy}
          autoComplete="off"
          onInput={e => {
            setModel(e.currentTarget.value);
            setFormErr("");
          }}
        />
        <Field
          id="meaning-typed-key"
          label="Key"
          optional
          type="password"
          placeholder={hasExistingKey ? "Kept for the same address" : "Enter key"}
          value={apiKey}
          disabled={busy}
          autoComplete="off"
          onInput={e => setApiKey(e.currentTarget.value)}
        />
        <div class="field">
          <div class="field-head">
            <label class="field-label" for="meaning-typed-protocol">Protocol</label>
            <span class="field-optional">Optional</span>
          </div>
          <select
            id="meaning-typed-protocol"
            class="meaning-model-select"
            value={protocol}
            disabled={busy}
            onChange={e => setProtocol((e.currentTarget as HTMLSelectElement).value as "ollama" | "openai")}
          >
            <option value="openai">OpenAI-compatible (/v1/embeddings)</option>
            <option value="ollama">Ollama (/api/embed)</option>
          </select>
        </div>
        <ProofFields
          state={proof}
          issue={issue}
          disabled={busy}
          onClearError={() => {
            setIssue(undefined);
            setFormErr("");
          }}
        />
        <div class="meaning-sheet-link">
          <Button kind="quiet" disabled={busy} onClick={() => void openLocalOllama()}>
            Use Ollama on this computer…
          </Button>
        </div>
      </div>
    </Sheet>
  );
}

function StoppedConsentSheet({
  model,
  onClose,
  onDone,
}: {
  model: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const proof = useProofState();
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState("");
  const [issue, setIssue] = useState<ProofIssue | undefined>(undefined);
  const abortRef = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abortRef.current?.abort();
      proof.clear();
    };
  }, []);

  const submit = async () => {
    if (busy) return;
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const proofPayload = proof.payload();
    if (proofPayload === null) return;
    setBusy(true);
    setFormErr("");
    setIssue(undefined);
    const ac = new AbortController();
    abortRef.current = ac;
    const res = await api<{ ok?: boolean; error?: string; about?: string }>("/api/v1/system/meaning", {
      method: "POST",
      body: {
        action: "enable_typed",
        protocol: "ollama",
        url: "http://127.0.0.1:11434",
        model,
        ...proofPayload,
      },
      signal: ac.signal,
    });
    if (!mounted.current || ac.signal.aborted) return;
    setBusy(false);
    if (res.ok) {
      proof.clear();
      announce("Search by meaning is turning on.");
      onDone();
      return;
    }
    if (res.status > 0 && proofPayload.proof !== undefined) proof.clearTicket();
    const code = res.status === 0 ? "network.failed" : res.data?.error;
    const text = parseMeaningError(res.status, res.data);
    const pErr = proofIssueForCode(proof, code, text);
    if (pErr !== null) setIssue(pErr);
    else setFormErr(text);
  };

  return (
    <Sheet
      title="Send text to this model?"
      focus="cancel"
      cancel="Cancel"
      primary={{ label: busy ? "Connecting…" : "Send and turn on", onClick: () => void submit(), busy, closable: true }}
      onClose={() => {
        const wasBusy = busy || abortRef.current !== null;
        abortRef.current?.abort();
        proof.clear();
        onClose();
        if (wasBusy) void loadMeaningStatus(true);
      }}
    >
      <Banner tone="info">
        This model now sends your atoms and what you search for to a service outside this avioos. Each signed-in person will be told once.
      </Banner>
      {formErr ? <Banner tone="failure">{formErr}</Banner> : null}
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setFormErr("");
        }}
      />
    </Sheet>
  );
}

function TurnOffOutsideSheet({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setErr("");
    const res = await api<{ ok?: boolean; error?: string }>("/api/v1/system/meaning", {
      method: "POST",
      body: { action: "disable" },
    });
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok) {
      setErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    announce("Search by meaning is off.");
    onDone();
  };

  return (
    <Sheet
      title="Turn off search by meaning?"
      focus="cancel"
      cancel="Cancel"
      primary={{ label: busy ? "Turning off…" : "Turn off", onClick: () => void confirm(), busy }}
      onClose={onClose}
    >
      {err ? <Banner tone="failure">{err}</Banner> : null}
      <p class="meaning-sheet-note">
        Search by words keeps working. What avioos prepared is deleted; turning it on again reads everything again. Anything already sent to an outside service stays with that service.
      </p>
    </Sheet>
  );
}
