// SM11, SM12: lazy-loaded detail view for Settings › Search by meaning.
// Matches Round-2 pictures + Stopped across desktop/phone, light/dark.
// All numbers come from the server and are rendered in decimal MB.

import { useEffect, useRef, useState } from "preact/hooks";
import { announce } from "../announce";
import { api } from "../api";
import { formatCount, loadMeaningStatus, meaningStatus, type MeaningAdminStatus, type MeaningResponse } from "../meaning-data";
import { Banner, Button, Waiting } from "../ui/components";
import { said } from "../words";
import type { MeaningSheetState, ProbeResult } from "./meaning-sheets";

function formatApproxMb(bytes: number, capitalize = false): string {
  const lead = capitalize ? "About" : "about";
  const less = capitalize ? "Less" : "less";
  if (bytes <= 0) return "0 MB";
  const mb = bytes / 1_000_000;
  if (mb < 1) return `${less} than 1 MB`;
  return `${lead} ${formatCount(Math.round(mb))} MB`;
}

function formatDecimalMb(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  const mb = bytes / 1_000_000;
  if (mb < 1) return "less than 1 MB";
  return `${formatCount(Math.round(mb))} MB`;
}

function formatEta(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 10) return "A few seconds left";
  if (seconds < 60) return `About ${Math.round(seconds / 5) * 5} seconds left`;
  const mins = Math.round(seconds / 60);
  return mins <= 1 ? "About 1 minute left" : `About ${mins} minutes left`;
}

function disclosureLine(disclosure: MeaningResponse["disclosure"]): string {
  if (disclosure === "local_ollama") return "Your text stays in this avioos.";
  if (disclosure === "local_other") {
    return "avioos sends your text only to this computer. What that service does with it is up to its own settings.";
  }
  if (disclosure === "outside") {
    return "Your atoms and what you search for are sent to a service outside this avioos.";
  }
  return "";
}

function configLine(s: MeaningAdminStatus): string {
  const model = s.modelId ?? "";
  if (s.endpointKind === "ollama_local") {
    return `Ollama on this computer · ${model}`;
  }
  if (s.displayUrl) {
    return model ? `${s.displayUrl} · ${model}` : s.displayUrl;
  }
  return model;
}

function unavailableTitle(s: MeaningAdminStatus): string {
  if (s.endpointKind === "ollama_local") return "Ollama is not running on this computer.";
  if (s.lastError?.kind === "http_status" && typeof s.lastError.status === "number") {
    return `The chosen service answered with an error (${s.lastError.status}).`;
  }
  return "The chosen service could not be reached.";
}

export function MeaningDetail({ isAdmin }: { isAdmin: boolean }) {
  const snap = meaningStatus.value;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [sheetMod, setSheetMod] = useState<typeof import("./meaning-sheets") | null>(null);
  const [activeSheet, setActiveSheet] = useState<MeaningSheetState | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Poll gently strictly while preparing (zero timers in every other state, DI14).
  const state = snap.data?.status?.state;
  useEffect(() => {
    if (!isAdmin || state !== "preparing") return;
    const timer = setInterval(() => {
      void loadMeaningStatus(true);
    }, 2_000);
    return () => clearInterval(timer);
  }, [isAdmin, state]);

  const ensureSheets = async () => {
    if (sheetMod !== null) return sheetMod;
    const mod = await import("./meaning-sheets");
    if (mounted.current) setSheetMod(mod);
    return mod;
  };

  const openProbeSheet = async (initialModel?: string) => {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      await ensureSheets();
      const res = await api<ProbeResult & { error?: string }>("/api/v1/system/meaning/probe", {
        method: "POST",
        body: {},
      });
      if (!mounted.current) return;
      if (!res.ok || !res.data) {
        setErr(said(res.status === 0 ? "network.failed" : res.data?.error));
        return;
      }
      setActiveSheet({ kind: "probe", result: res.data, initialModel });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const openChangeSheet = async (data: MeaningResponse) => {
    if (busy) return;
    const s = data.status;
    if (s?.endpointKind === "ollama_local") {
      await openProbeSheet(s.modelId ?? undefined);
      return;
    }
    setBusy(true);
    setErr("");
    try {
      await ensureSheets();
      if (!mounted.current) return;
      setActiveSheet({
        kind: "outside",
        initialProtocol: s?.endpointProtocol ?? "openai",
        initialUrl: s?.displayUrl ?? "",
        initialModel: s?.modelId ?? "",
        hasExistingKey: data.has_api_key === true,
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const openStoppedSheet = async (model: string) => {
    await ensureSheets();
    if (mounted.current) setActiveSheet({ kind: "stopped_consent", model });
  };

  const turnOff = async (isOutside: boolean) => {
    if (isOutside) {
      await ensureSheets();
      if (mounted.current) setActiveSheet({ kind: "turn_off_outside" });
      return;
    }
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
    await loadMeaningStatus(true);
  };

  const retryNow = async () => {
    if (busy) return;
    setBusy(true);
    setErr("");
    const res = await api<{ ok?: boolean; error?: string }>("/api/v1/system/meaning", {
      method: "POST",
      body: { action: "retry" },
    });
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok) {
      setErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    await loadMeaningStatus(true);
  };

  const rebuild = async () => {
    if (busy) return;
    setBusy(true);
    setErr("");
    const res = await api<{ ok?: boolean; error?: string }>("/api/v1/system/meaning", {
      method: "POST",
      body: { action: "rebuild" },
    });
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok) {
      setErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    announce("Rebuilding search by meaning.");
    await loadMeaningStatus(true);
  };

  if (snap.status === "loading" && snap.data === null) return <Waiting />;
  const data = snap.data;
  if (data === null) return <Banner tone="failure">{said("network.failed")}</Banner>;

  // Non-admin view: strictly plain disclosure line, zero URL/model/key/numbers.
  if (!isAdmin) {
    let text = "Search by meaning is off.";
    if (data.enabled) {
      if (data.disclosure === "local_ollama") text = "Search by meaning is on. Your text stays in this avioos.";
      else if (data.disclosure === "local_other") text = `Search by meaning is on. ${disclosureLine("local_other")}`;
      else if (data.disclosure === "outside") {
        text = "Search by meaning is on. Your atoms and what you search for are sent to a service outside this avioos.";
      }
    }
    return (
      <div class="meaning-card">
        <p class="meaning-title">{text}</p>
      </div>
    );
  }

  const s = data.status;
  const locked = data.locked_by_start_setting === true || s?.lockedByStartSetting === true;
  const isOutside = data.disclosure === "outside";
  const renderConfigRow = () =>
    s && (s.modelId || s.displayUrl) ? (
      <>
        <hr class="meaning-divider" />
        <div class="meaning-config-row">
          <span class="meaning-config-text">{configLine(s)}</span>
          {!locked ? (
            <Button kind="quiet" disabled={busy} onClick={() => void openChangeSheet(data)}>
              Change…
            </Button>
          ) : null}
        </div>
      </>
    ) : null;

  const renderCard = () => {
    if (!s || s.state === "off") {
      return (
        <div class="meaning-card">
          <p class="meaning-title">Search by meaning is off.</p>
          <p class="meaning-line">It needs a small model on this computer, or a service you choose.</p>
          {locked ? (
            <p class="meaning-line">Managed in start settings.</p>
          ) : (
            <div class="meaning-actions">
              <Button kind="primary" busy={busy} onClick={() => void openProbeSheet()}>
                Turn on
              </Button>
            </div>
          )}
        </div>
      );
    }

    if (s.state === "preparing") {
      const progress =
        s.ready !== null && s.total !== null
          ? `${formatCount(s.ready)} of ${formatCount(s.total)} atoms done`
          : "Preparing atoms";
      const eta = formatEta(s.etaSeconds);
      const line1 = eta ? `${progress} · ${eta}` : progress;
      const diskLine = s.diskBytes > 0 ? `${formatApproxMb(s.diskBytes, true)} on disk` : null;
      return (
        <div class="meaning-card">
          <p class="meaning-title">Preparing atoms for search by meaning. Search by words works normally meanwhile.</p>
          <p class="meaning-line">{line1}</p>
          {diskLine ? <p class="meaning-line">{diskLine}</p> : null}
          {s.nearlyFull ? <p class="meaning-line">Nearly full.</p> : null}
          <p class="meaning-line">{disclosureLine(data.disclosure)}</p>
          {!s.calibrated ? (
            <p class="meaning-line">Certainty could not be measured for this model, so meaning-only matches stay marked low.</p>
          ) : null}
          {renderConfigRow()}
          {!locked ? (
            <div class="meaning-actions">
              <Button kind="plain" busy={busy} onClick={() => void turnOff(isOutside)}>
                {isOutside ? "Turn off…" : "Turn off"}
              </Button>
            </div>
          ) : null}
        </div>
      );
    }

    if (s.state === "needs_consent") {
      return (
        <div class="meaning-card">
          <p class="meaning-title">Search by meaning has stopped. The model now sends text to a service outside this avioos.</p>
          <p class="meaning-line">Search by words still works.</p>
          {renderConfigRow()}
          {!locked ? (
            <div class="meaning-actions">
              <Button kind="primary" disabled={busy} onClick={() => void openStoppedSheet(s.modelId ?? "")}>
                Send and turn on
              </Button>
              <Button kind="plain" busy={busy} onClick={() => void turnOff(true)}>
                Turn off…
              </Button>
            </div>
          ) : null}
        </div>
      );
    }

    if (s.state === "oom") {
      const needed = s.memoryNeededBytes !== null ? formatDecimalMb(s.memoryNeededBytes) : "more memory";
      const cap = s.memoryCapBytes !== null ? formatDecimalMb(s.memoryCapBytes) : "the limit";
      return (
        <div class="meaning-card">
          <p class="meaning-title">
            {`Search by meaning needs about ${needed} of memory, more than the ${cap} set aside on this avioos. Search by words still works.`}
          </p>
          <p class="meaning-line">Raise the memory limit in this avioos’s start settings and restart to use search by meaning again.</p>
          {renderConfigRow()}
          {!locked ? (
            <div class="meaning-actions">
              <Button kind="plain" busy={busy} onClick={() => void turnOff(isOutside)}>
                {isOutside ? "Turn off…" : "Turn off"}
              </Button>
            </div>
          ) : null}
        </div>
      );
    }

    if (s.state === "unavailable") {
      return (
        <div class="meaning-card">
          <p class="meaning-title">{unavailableTitle(s)}</p>
          <p class="meaning-line">Search by words still works.</p>
          {renderConfigRow()}
          <div class="meaning-actions">
            <Button kind="plain" busy={busy} onClick={() => void retryNow()}>
              Check again
            </Button>
            {!locked ? (
              <Button kind="plain" busy={busy} onClick={() => void turnOff(isOutside)}>
                {isOutside ? "Turn off…" : "Turn off"}
              </Button>
            ) : null}
          </div>
        </div>
      );
    }

    if (s.state === "model_changed") {
      return (
        <div class="meaning-card">
          <p class="meaning-title">The model changed. Rebuild search by meaning to use the new model.</p>
          <p class="meaning-line">Search by words still works.</p>
          {renderConfigRow()}
          {!locked ? (
            <div class="meaning-actions">
              <Button kind="primary" busy={busy} onClick={() => void rebuild()}>
                Rebuild
              </Button>
              <Button kind="plain" busy={busy} onClick={() => void turnOff(isOutside)}>
                {isOutside ? "Turn off…" : "Turn off"}
              </Button>
            </div>
          ) : null}
        </div>
      );
    }

    // `on` (On)
    const headline =
      data.disclosure === "outside"
        ? "Search by meaning is on. Your atoms and what you search for are sent to a service outside this avioos."
        : data.disclosure === "local_other"
          ? `Search by meaning is on. ${disclosureLine("local_other")}`
          : "Search by meaning is on. Your text stays in this avioos.";
    const readyCount = s.ready !== null ? `${formatCount(s.ready)} ${s.ready === 1 ? "atom" : "atoms"} ready` : null;
    const sizeLine = `${formatApproxMb(s.diskBytes, true)} on disk · ${formatApproxMb(s.memoryBytes)} in memory`;
    return (
      <div class="meaning-card">
        <p class="meaning-title">{headline}</p>
        {readyCount ? <p class="meaning-line">{readyCount}</p> : null}
        <p class="meaning-line">{s.nearlyFull ? `${sizeLine} · Nearly full` : sizeLine}</p>
        {!s.calibrated ? (
          <p class="meaning-line">Certainty could not be measured for this model, so meaning-only matches stay marked low.</p>
        ) : null}
        {renderConfigRow()}
        {!locked ? (
          <div class="meaning-actions">
            <Button kind="plain" busy={busy} onClick={() => void turnOff(isOutside)}>
              {isOutside ? "Turn off…" : "Turn off"}
            </Button>
          </div>
        ) : null}
      </div>
    );
  };

  const SheetHost = sheetMod?.MeaningSheetHost ?? null;
  return (
    <>
      {err ? <Banner tone="failure">{err}</Banner> : null}
      {renderCard()}
      {SheetHost !== null && activeSheet !== null ? (
        <SheetHost
          sheet={activeSheet}
          onClose={() => setActiveSheet(null)}
          onSwitchSheet={next => setActiveSheet(next)}
          onDone={() => {
            setActiveSheet(null);
            void loadMeaningStatus(true);
          }}
        />
      ) : null}
    </>
  );
}
