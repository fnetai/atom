// UX1, SC1, AC8, OW14: the place of who signed in: their name, how they sign in (passkeys,
// password, providers, and keys of the command line and agents, each removable), updates, and
// the way out.

import { useCallback, useEffect, useState } from "preact/hooks";
import { up } from "../address";
import { api } from "../api";
import { levels } from "../first-level";
import { signOut } from "../session";
import { me, openFind } from "../state";
import { Avatar, Banner, Button, Empty, LiveBanner, Pane, Section, TopBar } from "../ui/components";
import { Field } from "../ui/field";
import { sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { FRESHNESS_NOTICE_TEXT, UpdateSheet, useSystemUpdate } from "../update-data";
import { createPasskeyResponse, webAuthnSupported, type CreationOptionsJson } from "../webauthn";
import { locale, saidWhen } from "../when";
import { permissionWords, said } from "../words";
import { ProofFields, proofIssueForCode, useProofState, type ProofIssue } from "./proof-fields";

interface WayItem {
  id: string;
  kind: "password" | "passkey" | "provider" | "app" | "recovery";
  name?: string | null;
  email?: string | null;
  at?: string | null;
  used?: string | null;
}

interface KeyItem {
  id: string;
  name: string;
  permissions: string[];
  ends: string;
  made?: string | null;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

function RemoveWaySheet({
  way,
  onClose,
  onRemoved,
}: {
  way: WayItem;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const proof = useProofState();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<ProofIssue | undefined>();
  const [error, setError] = useState("");

  const label =
    way.kind === "password" ? "your password" : way.kind === "passkey" ? `passkey "${way.name || "Passkey"}"` : (way.name || "this provider");

  const confirm = async () => {
    setIssue(undefined);
    setError("");
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setIssue({ text: "Confirm it's you before continuing.", target: "general" });
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ removed?: boolean; error?: string }>(`/api/v1/me/ways/${encodeURIComponent(way.id)}`, {
        method: "DELETE",
        body: payload,
      });
      if (res.ok) {
        proof.clear();
        onRemoved();
        return;
      }
      const err = res.data?.error;
      const pi = proofIssueForCode(proof, err, said(err));
      if (pi !== null) {
        proof.clearTicket();
        setIssue(pi);
        return;
      }
      setError(said(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={`Remove ${label}?`}
      onClose={onClose}
      cancel="Cancel"
      primary={{ label: "Remove", danger: true, busy, onClick: () => void confirm() }}
    >
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setError("");
        }}
      />
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}

function AddPasskeySheet({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const proof = useProofState();
  const [label, setLabel] = useState("Passkey");
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<ProofIssue | undefined>();
  const [error, setError] = useState("");

  const add = async () => {
    setIssue(undefined);
    setError("");
    const missing = proof.missingIssue();
    if (missing !== null) {
      setIssue(missing);
      return;
    }
    const payload = proof.payload();
    if (payload === null) {
      setIssue({ text: "Confirm it's you before continuing.", target: "general" });
      return;
    }
    setBusy(true);
    try {
      const optRes = await api<CreationOptionsJson & { error?: string }>("/api/v1/me/ways/passkey/options", {
        method: "POST",
        body: payload,
      });
      if (!optRes.ok || optRes.data === null) {
        const err = optRes.data?.error;
        const pi = proofIssueForCode(proof, err, said(err));
        if (pi !== null) {
          proof.clearTicket();
          setIssue(pi);
        } else {
          setError(said(err));
        }
        return;
      }
      let created: Awaited<ReturnType<typeof createPasskeyResponse>>;
      try {
        created = await createPasskeyResponse(optRes.data);
      } catch {
        setError("The passkey wasn't created. Try again.");
        return;
      }
      if (created === null) {
        setError("The passkey wasn't created. Try again.");
        return;
      }
      const saveRes = await api<{ id?: string; error?: string }>("/api/v1/me/ways/passkey", {
        method: "POST",
        body: { name: label.trim() || "Passkey", response: created.response },
      });
      if (!saveRes.ok) {
        setError(said(saveRes.data?.error));
        return;
      }
      proof.clear();
      onAdded();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Add a passkey"
      onClose={onClose}
      cancel="Cancel"
      primary={{ label: "Create a passkey", busy, onClick: () => void add() }}
    >
      <Field label="Name" name="passkey-name" value={label} onInput={e => setLabel((e.target as HTMLInputElement).value)} />
      <ProofFields
        state={proof}
        issue={issue}
        disabled={busy}
        onClearError={() => {
          setIssue(undefined);
          setError("");
        }}
      />
      {error ? <Banner tone="failure">{error}</Banner> : null}
    </Sheet>
  );
}

export function You() {
  const wide = sideBar.value;
  const update = useSystemUpdate(levels.value === null || levels.value.vault);
  const [updating, setUpdating] = useState(false);
  const [ways, setWays] = useState<WayItem[] | null>(null);
  const [keys, setKeys] = useState<KeyItem[] | null>(null);
  const [removingWay, setRemovingWay] = useState<WayItem | null>(null);
  const [addingPasskey, setAddingPasskey] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState("");

  const loadSignIn = useCallback(async () => {
    const [wRes, tRes] = await Promise.all([
      api<{ ways: WayItem[] }>("/api/v1/me/ways", { passive: true }),
      api<{ tokens: KeyItem[] }>("/api/v1/me/tokens", { passive: true }),
    ]);
    if (wRes.ok && wRes.data) setWays(wRes.data.ways);
    if (tRes.ok && tRes.data) setKeys(tRes.data.tokens);
  }, []);

  useEffect(() => {
    void loadSignIn();
  }, [loadSignIn]);

  const signInWays = (ways ?? []).filter(w => w.kind === "passkey" || w.kind === "password" || w.kind === "provider");
  const canRemoveAlone = signInWays.length > 1;

  const removeKey = async (id: string) => {
    setBusyKey(id);
    setError("");
    const res = await api<{ ended?: number; error?: string }>(`/api/v1/me/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    setBusyKey(null);
    if (!res.ok) {
      setError(said(res.data?.error));
      return;
    }
    setKeys(prev => (prev === null ? null : prev.filter(k => k.id !== id)));
  };

  return (
    <>
      <TopBar title="You" back={wide ? undefined : { label: "Home", onClick: () => up({ place: "home" }, true) }} search={wide ? undefined : openFind} />
      <LiveBanner />
      <Pane id="you" label="You" main print>
        <div class="you">
          <Avatar name={me.value?.name} />
          <p class="you-name">{me.value?.name}</p>
          <Button kind="plain" onClick={() => void signOut()}>
            Sign out
          </Button>

          <div class="you-sections">
            <Section
              id="you-signing-in"
              title="Signing in"
              action={webAuthnSupported() ? { label: "Add a passkey", onClick: () => setAddingPasskey(true) } : undefined}
            >
              {error ? <Banner tone="failure">{error}</Banner> : null}
              <ul class="you-list" aria-labelledby="you-signing-in">
                {signInWays.map(way => {
                  const title =
                    way.kind === "password" ? "Password" : way.kind === "passkey" ? (way.name || "Passkey") : (way.name || "Provider");
                  const detail =
                    way.kind === "provider" && way.email
                      ? way.email
                      : way.at
                        ? `${way.kind === "password" ? "Set" : "Added"} ${saidWhen(way.at)}`
                        : undefined;
                  return (
                    <li class="you-list-item" key={way.id}>
                      <div class="you-list-text">
                        <span class="you-list-title">{title}</span>
                        {detail ? <span class="you-list-detail">{detail}</span> : null}
                      </div>
                      {canRemoveAlone ? (
                        <Button kind="danger" onClick={() => setRemovingWay(way)}>
                          Remove
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {keys !== null ? (
                keys.length === 0 ? (
                  <Empty>No keys for programs or agents.</Empty>
                ) : (
                  <ul class="you-list" aria-label="Keys">
                    {keys.map(k => (
                      <li class="you-list-item" key={k.id}>
                        <div class="you-list-text">
                          <span class="you-list-title">{k.name}</span>
                          <span class="you-list-detail">
                            {`${k.permissions.map(permissionWords).join(", ")} · Works until ${formatDate(k.ends)}`}
                          </span>
                        </div>
                        <Button kind="danger" busy={busyKey === k.id} onClick={() => void removeKey(k.id)}>
                          Remove
                        </Button>
                      </li>
                    ))}
                  </ul>
                )
              ) : null}
            </Section>
          </div>

          {update?.available || update?.notice === "release.expired" || update?.notice === "system.too_old" ? (
            <div class="you-foot">
              {update.available ? (
                <>
                  <p>{`Update available: avioos ${update.available.version}`}</p>
                  <Button kind="plain" onClick={() => setUpdating(true)}>
                    Update
                  </Button>
                </>
              ) : null}
              {update.notice === "release.expired" ? <p>{FRESHNESS_NOTICE_TEXT}</p> : null}
              {update.notice === "system.too_old" && update.message ? <Banner tone="info">{update.message}</Banner> : null}
            </div>
          ) : null}
        </div>
      </Pane>
      {removingWay ? (
        <RemoveWaySheet
          way={removingWay}
          onClose={() => setRemovingWay(null)}
          onRemoved={() => {
            setRemovingWay(null);
            void loadSignIn();
          }}
        />
      ) : null}
      {addingPasskey ? (
        <AddPasskeySheet
          onClose={() => setAddingPasskey(false)}
          onAdded={() => {
            setAddingPasskey(false);
            void loadSignIn();
          }}
        />
      ) : null}
      {updating && update?.available ? <UpdateSheet available={update.available} notice={update.notice} onClose={() => setUpdating(false)} /> : null}
    </>
  );
}
