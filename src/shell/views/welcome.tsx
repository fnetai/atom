// OW4, OW8 to OW12: `/welcome` door — "Make avioos yours" (first run) and "Get back into avioos"
// (recovery), plus post-recovery "These can still sign in as <name>" 60-second removals.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { asShown } from "../announce";
import { api, keepGuard } from "../api";
import { clearWelcomeToken, getWelcomeToken, rememberSignInChoice } from "../door-token";
import { doorRoute, expiredWelcome, guestSetup } from "../state";
import { Banner, Button, Waiting } from "../ui/components";
import { Command, Door } from "../ui/door";
import { Field } from "../ui/field";
import { createPasskeyResponse, hasPlatformAuthenticator, webAuthnSupported, type CreationOptionsJson } from "../webauthn";
import { saidWhen } from "../when";
import { DOOR_WORDS, said, terminalName, whereAvioosRuns } from "../words";

interface WelcomeCheck {
  waiting: boolean;
  purpose?: "first" | "recover";
  name?: string | null;
  until?: string;
  ways?: { passkey: boolean; password: boolean };
  platform?: string;
  profile?: string | null;
}

interface StaysItem {
  id: string;
  name: string | null;
  at?: string | null;
  email?: string | null;
  made?: string | null;
}

interface RecoveryStays {
  userName: string;
  wayEnabled: boolean;
  passkeys: StaysItem[];
  providers: StaysItem[];
  tokens: StaysItem[];
}

export function Welcome({ signedIn }: { signedIn: () => Promise<void> }) {
  const [checked, setChecked] = useState<WelcomeCheck | null>(null);
  const [name, setName] = useState("");
  const nameInitialized = useRef(false);
  const [mode, setMode] = useState<"passkey" | "password" | null>(null);
  const [hasPlatform, setHasPlatform] = useState<boolean | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stays, setStays] = useState<RecoveryStays | null>(null);
  const [staysBusy, setStaysBusy] = useState<string | null>(null);

  const checkLink = useCallback(async () => {
    const token = getWelcomeToken();
    if (!token) {
      setChecked({ waiting: false });
      return;
    }
    const res = await api<WelcomeCheck>("/api/v1/welcome/check", { method: "POST", body: { token } });
    if (!res.ok || res.data === null) {
      setChecked({ waiting: false });
      return;
    }
    if (!res.data.waiting) {
      clearWelcomeToken();
    }
    setChecked(res.data);
    if (res.data.waiting && !nameInitialized.current && res.data.name) {
      setName(res.data.name);
      nameInitialized.current = true;
    }
  }, []);

  // OW4: check when page opens AND whenever tab returns to front before offering any way.
  useEffect(() => {
    void checkLink();
    const onVis = () => {
      if (document.visibilityState === "visible" && stays === null) void checkLink();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [checkLink, stays]);

  // OW11: detect platform authenticator capability.
  useEffect(() => {
    void hasPlatformAuthenticator().then(avail => {
      setHasPlatform(avail);
    });
  }, []);

  // Once both check and platform authenticator probe settle, pick initial mode once.
  useEffect(() => {
    if (checked === null || !checked.waiting || hasPlatform === null) return;
    const passkeyAllowed = checked.ways?.passkey === true && hasPlatform;
    setMode(prev => (prev !== null ? prev : passkeyAllowed ? "passkey" : "password"));
  }, [checked, hasPlatform]);

  // OW11: expired/used link while avioos is already set up (or off-loopback) redirects cleanly to sign-in.
  useEffect(() => {
    if (checked === null || checked.waiting || stays !== null) return;
    const setup = guestSetup.value;
    const isLocalSetupOrRecover = setup?.local === true && (setup.setup === "none" || setup.setup === "recover");
    if (!isLocalSetupOrRecover) {
      clearWelcomeToken();
      expiredWelcome.value = setup?.setup === "ready";
      doorRoute.value = null;
      history.replaceState(null, "", "/");
    }
  }, [checked, stays]);

  const finishToHome = async () => {
    clearWelcomeToken();
    doorRoute.value = null;
    history.replaceState(null, "", "/");
    await signedIn();
  };

  // Post-recovery "These can still sign in as <name>" screen (OW9).
  if (stays !== null) {
    const removeWay = async (kind: "passkey" | "provider", id: string) => {
      setStaysBusy(id);
      setError("");
      const res = await api<{ removed?: boolean; error?: string }>(`/api/v1/me/ways/${encodeURIComponent(id)}`, {
        method: "DELETE",
        body: { recovery: true },
      });
      setStaysBusy(null);
      if (!res.ok) {
        setError(said(res.data?.error));
        return;
      }
      setStays(prev =>
        prev === null
          ? null
          : {
              ...prev,
              passkeys: kind === "passkey" ? prev.passkeys.filter(p => p.id !== id) : prev.passkeys,
              providers: kind === "provider" ? prev.providers.filter(p => p.id !== id) : prev.providers,
            },
      );
    };

    const removeKey = async (id: string) => {
      setStaysBusy(id);
      setError("");
      const res = await api<{ ended?: number; error?: string }>(`/api/v1/me/tokens/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      setStaysBusy(null);
      if (!res.ok) {
        setError(said(res.data?.error));
        return;
      }
      setStays(prev => (prev === null ? null : { ...prev, tokens: prev.tokens.filter(t => t.id !== id) }));
    };

    const removeAllKeys = async () => {
      setStaysBusy("all-keys");
      setError("");
      const res = await api<{ ended?: number; error?: string }>("/api/v1/me/tokens", { method: "DELETE" });
      setStaysBusy(null);
      if (!res.ok) {
        setError(said(res.data?.error));
        return;
      }
      setStays(prev => (prev === null ? null : { ...prev, tokens: [] }));
    };

    const hasStays = stays.passkeys.length > 0 || stays.providers.length > 0 || stays.tokens.length > 0;
    return (
      <Door
        title={hasStays ? DOOR_WORDS.staysTitle(stays.userName) : DOOR_WORDS.recoveryTitle}
        lead={hasStays ? DOOR_WORDS.staysLead : undefined}
      >
        {stays.wayEnabled ? <Banner tone="info">{DOOR_WORDS.wayReenabled}</Banner> : null}
        {error ? (
          <p class="door-error" role="alert">
            {error}
          </p>
        ) : null}
        {hasStays ? (
          <ul class="door-list">
            {stays.passkeys.map(pk => (
              <li class="door-list-item" key={pk.id}>
                <div class="door-list-text">
                  <span class="door-list-title">{pk.name || "Passkey"}</span>
                  {pk.at ? <span class="door-list-detail">{DOOR_WORDS.addedWhen(saidWhen(pk.at))}</span> : null}
                </div>
                <Button
                  kind="danger"
                  label={`Remove passkey “${asShown(pk.name || "Passkey")}”`}
                  busy={staysBusy === pk.id}
                  onClick={() => void removeWay("passkey", pk.id)}
                >
                  {DOOR_WORDS.removeLabel}
                </Button>
              </li>
            ))}
            {stays.providers.map(pr => (
              <li class="door-list-item" key={pr.id}>
                <div class="door-list-text">
                  <span class="door-list-title">{pr.name || "Provider"}</span>
                  {pr.email ? <span class="door-list-detail">{pr.email}</span> : null}
                </div>
                <Button
                  kind="danger"
                  label={`Remove ${asShown(pr.name || "provider")}`}
                  busy={staysBusy === pr.id}
                  onClick={() => void removeWay("provider", pr.id)}
                >
                  {DOOR_WORDS.removeLabel}
                </Button>
              </li>
            ))}
            {stays.tokens.map(tok => (
              <li class="door-list-item" key={tok.id}>
                <div class="door-list-text">
                  <span class="door-list-title">{tok.name || "Key"}</span>
                  {tok.made ? <span class="door-list-detail">{DOOR_WORDS.createdWhen(saidWhen(tok.made))}</span> : null}
                </div>
                <Button
                  kind="danger"
                  label={`Remove key “${asShown(tok.name || "Key")}”`}
                  busy={staysBusy === tok.id}
                  onClick={() => void removeKey(tok.id)}
                >
                  {DOOR_WORDS.removeLabel}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        <div class="door-actions">
          <Button kind="primary" onClick={() => void finishToHome()}>
            {DOOR_WORDS.doneLabel}
          </Button>
          {stays.tokens.length > 0 ? (
            <Button kind="quiet" busy={staysBusy === "all-keys"} onClick={() => void removeAllKeys()}>
              {DOOR_WORDS.removeAllKeys}
            </Button>
          ) : null}
        </div>
      </Door>
    );
  }

  if (checked === null) return <Waiting />;

  // Expired / already-used while avioos is not set up (or in recover state) on this machine (OW11).
  if (!checked.waiting) {
    const setup = guestSetup.value;
    if (!(setup?.local === true && (setup.setup === "none" || setup.setup === "recover"))) {
      return <Waiting />;
    }
    const plat = setup.platform;
    const where = whereAvioosRuns(plat, true);
    const term = terminalName(plat);
    const isRecoverState = setup.setup === "recover";
    return (
      <Door
        title={DOOR_WORDS.linkExpiredTitle}
        lead={isRecoverState ? DOOR_WORDS.linkExpiredRecoverLead(where, term) : DOOR_WORDS.linkExpiredLead(where, term)}
      >
        <Command text={isRecoverState ? "avioos recover" : "avioos open"} />
      </Door>
    );
  }

  if (mode === null) return <Waiting />;

  const welcomeError = (code?: string) => (code === "setup.refused" ? DOOR_WORDS.welcomeSetupRefused : said(code));

  const isRecover = checked.purpose === "recover";
  const where = whereAvioosRuns(checked.platform, true);
  const term = terminalName(checked.platform);
  const isMacServer = checked.platform === "darwin";
  const canPasskey = checked.ways?.passkey === true && webAuthnSupported();

  const submitPasskey = async (event?: Event) => {
    event?.preventDefault();
    setError("");
    const token = getWelcomeToken();
    if (!token) {
      setChecked({ waiting: false });
      return;
    }
    const chosenName = isRecover ? (checked.name ?? "") : name.trim();
    if (!isRecover && chosenName === "") {
      setError(DOOR_WORDS.chooseNameFirst);
      return;
    }
    setBusy(true);
    try {
      const optRes = await api<CreationOptionsJson & { error?: string }>("/api/v1/welcome/passkey/options", {
        method: "POST",
        body: { token, ...(!isRecover ? { name: chosenName } : {}) },
      });
      if (!optRes.ok || optRes.data === null) {
        if (optRes.status === 401) {
          clearWelcomeToken();
          setChecked({ waiting: false });
        } else {
          setError(welcomeError(optRes.data?.error));
        }
        return;
      }
      let response: Awaited<ReturnType<typeof createPasskeyResponse>>;
      try {
        response = await createPasskeyResponse(optRes.data);
      } catch {
        setError(DOOR_WORDS.passkeyNotCreated);
        return;
      }
      if (response === null) {
        setError(DOOR_WORDS.passkeyNotCreated);
        return;
      }
      const takeRes = await api<{
        user?: { id: string; name: string };
        guard?: string;
        stays?: { passkeys?: StaysItem[]; providers?: StaysItem[]; tokens?: StaysItem[] };
        way_enabled?: boolean;
        error?: string;
      }>("/api/v1/welcome/take", {
        method: "POST",
        body: {
          token,
          ...(!isRecover ? { name: chosenName } : {}),
          way: {
            kind: "passkey",
            ...(response.authenticatorAttachment ? { authenticatorAttachment: response.authenticatorAttachment } : {}),
            response: response.response,
          },
        },
      });
      if (!takeRes.ok || takeRes.data === null) {
        if (takeRes.status === 401) {
          clearWelcomeToken();
          setChecked({ waiting: false });
        } else {
          setError(welcomeError(takeRes.data?.error));
        }
        return;
      }
      clearWelcomeToken();
      rememberSignInChoice("passkey");
      if (isRecover && takeRes.data.stays) {
        const s = takeRes.data.stays;
        const passkeys = s.passkeys ?? [];
        const providers = s.providers ?? [];
        const tokens = s.tokens ?? [];
        if (passkeys.length > 0 || providers.length > 0 || tokens.length > 0 || takeRes.data.way_enabled === true) {
          keepGuard(takeRes.data.guard ?? null);
          setStays({
            userName: takeRes.data.user?.name ?? checked.name ?? "",
            wayEnabled: takeRes.data.way_enabled === true,
            passkeys,
            providers,
            tokens,
          });
          return;
        }
      }
      await finishToHome();
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = async (event: Event) => {
    event.preventDefault();
    setError("");
    const token = getWelcomeToken();
    if (!token) {
      setChecked({ waiting: false });
      return;
    }
    const chosenName = isRecover ? (checked.name ?? "") : name.trim();
    if (!isRecover && chosenName === "") {
      setError(DOOR_WORDS.chooseNameFirst);
      return;
    }
    if ([...password].length < 10) {
      setError(DOOR_WORDS.passwordTooShort);
      return;
    }
    if (password !== confirm) {
      setError(DOOR_WORDS.passwordsMismatch);
      return;
    }
    setBusy(true);
    try {
      const takeRes = await api<{
        user?: { id: string; name: string };
        guard?: string;
        stays?: { passkeys?: StaysItem[]; providers?: StaysItem[]; tokens?: StaysItem[] };
        way_enabled?: boolean;
        error?: string;
      }>("/api/v1/welcome/take", {
        method: "POST",
        body: {
          token,
          ...(!isRecover ? { name: chosenName } : {}),
          way: { kind: "password", password },
        },
      });
      if (!takeRes.ok || takeRes.data === null) {
        if (takeRes.status === 401) {
          clearWelcomeToken();
          setChecked({ waiting: false });
        } else {
          setError(welcomeError(takeRes.data?.error));
        }
        return;
      }
      clearWelcomeToken();
      rememberSignInChoice("password");
      if (isRecover && takeRes.data.stays) {
        const s = takeRes.data.stays;
        const passkeys = s.passkeys ?? [];
        const providers = s.providers ?? [];
        const tokens = s.tokens ?? [];
        if (passkeys.length > 0 || providers.length > 0 || tokens.length > 0 || takeRes.data.way_enabled === true) {
          keepGuard(takeRes.data.guard ?? null);
          setStays({
            userName: takeRes.data.user?.name ?? checked.name ?? "",
            wayEnabled: takeRes.data.way_enabled === true,
            passkeys,
            providers,
            tokens,
          });
          return;
        }
      }
      await finishToHome();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Door
      title={isRecover ? DOOR_WORDS.recoveryTitle : DOOR_WORDS.welcomeTitle}
      who={isRecover ? (checked.name ?? undefined) : undefined}
      lead={isRecover ? DOOR_WORDS.recoveryLead(checked.name ?? "") : DOOR_WORDS.welcomeLead(where)}
      foot={
        canPasskey ? (
          mode === "passkey" ? (
            <Button
              kind="quiet"
              onClick={() => {
                setError("");
                setMode("password");
              }}
            >
              {DOOR_WORDS.usePasswordInstead}
            </Button>
          ) : (
            <Button
              kind="quiet"
              onClick={() => {
                setError("");
                setMode("passkey");
              }}
            >
              {hasPlatform ? DOOR_WORDS.usePasskeyInstead : DOOR_WORDS.useExternalPasskey}
            </Button>
          )
        ) : null
      }
    >
      {mode === "passkey" ? (
        <form onSubmit={e => void submitPasskey(e)}>
          {!isRecover ? (
            <Field
              label={DOOR_WORDS.yourNameLabel}
              name="name"
              autoComplete="username"
              hint={DOOR_WORDS.yourNameHint}
              value={name}
              onInput={e => setName((e.target as HTMLInputElement).value)}
              required
            />
          ) : null}
          {error ? (
            <p class="door-error" role="alert">
              {error}
            </p>
          ) : null}
          <Button type="submit" busy={busy}>
            {DOOR_WORDS.createPasskey}
          </Button>
          <p class="door-note">{isMacServer ? DOOR_WORDS.passkeyHintMac : DOOR_WORDS.passkeyHintOther}</p>
          <p class="door-note">{DOOR_WORDS.recoverHintPasskey(where, term)}</p>
        </form>
      ) : (
        <form onSubmit={e => void submitPassword(e)}>
          {!isRecover ? (
            <Field
              label={DOOR_WORDS.yourNameLabel}
              name="name"
              autoComplete="username"
              hint={DOOR_WORDS.yourNameHint}
              value={name}
              onInput={e => setName((e.target as HTMLInputElement).value)}
              required
            />
          ) : null}
          <Field
            label={DOOR_WORDS.passwordLabel}
            name="password"
            type="password"
            autoComplete="new-password"
            hint={DOOR_WORDS.passwordTooShort}
            value={password}
            onInput={e => setPassword((e.target as HTMLInputElement).value)}
            required
          />
          <Field
            label={DOOR_WORDS.confirmPasswordLabel}
            name="confirm"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onInput={e => setConfirm((e.target as HTMLInputElement).value)}
            required
          />
          {error ? (
            <p class="door-error" role="alert">
              {error}
            </p>
          ) : null}
          <Button type="submit" busy={busy}>
            {DOOR_WORDS.continueLabel}
          </Button>
          <p class="door-note">{DOOR_WORDS.recoverHintPassword(where, term)}</p>
        </form>
      )}
    </Door>
  );
}
