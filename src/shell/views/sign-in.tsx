// A1 to A28, OW8, OW10, OW11: who has not signed in sees the door — passkey first where the
// device offers one, password if wished, "Can't sign in?", and not-set-up / recovery guidance on
// this machine when no administrator can sign in yet.

import { useEffect, useRef, useState } from "preact/hooks";
import { announce } from "../announce";
import { api } from "../api";
import { getSignInChoice, rememberSignInChoice } from "../door-token";
import { hasPendingSignOut, retrySignOut, waitSignOut } from "../session";
import { expiredWelcome, guestSetup, signedOutNotice, signOutUnconfirmed } from "../state";
import { Banner, Button } from "../ui/components";
import { Command, Door } from "../ui/door";
import { Field } from "../ui/field";
import { getPasskeyResponse, hasPlatformAuthenticator, webAuthnSupported, type RequestOptionsJson } from "../webauthn";
import { DOOR_WORDS, said, terminalName, whereAvioosRuns } from "../words";

/** The door: passkey first when available, password when chosen, and recovery help below. */
export function SignIn({ signedIn }: { signedIn: () => Promise<void> }) {
  const setup = guestSetup.value;
  const [handle, setHandle] = useState<string | null>(null);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [hasPlatform, setHasPlatform] = useState<boolean | null>(null);
  const [mode, setMode] = useState<"passkey" | "password" | null>(() => getSignInChoice());
  const [showHelp, setShowHelp] = useState(() => expiredWelcome.value);
  const [retryingOut, setRetryingOut] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  const [waitingOut, setWaitingOut] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!signOutUnconfirmed.value) setRetryFailed(false);
  }, [signOutUnconfirmed.value]);

  const awaitSignOutWithNote = async () => {
    if (!hasPendingSignOut()) return;
    const timer = setTimeout(() => setWaitingOut(true), 2_000);
    try {
      await waitSignOut();
    } finally {
      clearTimeout(timer);
      setWaitingOut(false);
    }
  };

  // OW11: when avioos isn't set up yet (or no admin can sign in), re-check when returning to this tab.
  useEffect(() => {
    if (setup?.setup !== "none" && setup?.setup !== "recover") return;
    const onVis = () => {
      if (document.visibilityState === "visible") void signedIn();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [setup?.setup, signedIn]);

  // OW11: detect platform authenticator capability and apply last choice once (never clobbering user toggle).
  useEffect(() => {
    void hasPlatformAuthenticator().then(avail => {
      setHasPlatform(avail);
      setMode(prev => {
        if (prev !== null) return prev;
        const last = getSignInChoice();
        if (last === "password") return "password";
        if (last === "passkey" && webAuthnSupported()) return "passkey";
        return avail ? "passkey" : "password";
      });
    });
  }, []);

  // Open "Can't sign in?" automatically when arriving from an expired welcome link (OW11).
  useEffect(() => {
    if (expiredWelcome.value) setShowHelp(true);
  }, [expiredWelcome.value]);

  // OW11: Not set up (on loopback/socket only).
  if (setup?.local && (setup.setup === "none" || setup.setup === "recover")) {
    const where = whereAvioosRuns(setup.platform, true);
    const term = terminalName(setup.platform);
    const isRecover = setup.setup === "recover";
    return (
      <Door
        className="sign-in"
        title={isRecover ? DOOR_WORDS.noOneCanSignInTitle : DOOR_WORDS.notSetUpTitle}
        lead={isRecover ? DOOR_WORDS.noOneCanSignInLead(where, term) : DOOR_WORDS.notSetUpLead(where, term)}
      >
        <Command text={isRecover ? "avioos recover" : "avioos open"} />
      </Door>
    );
  }

  const where = whereAvioosRuns(setup?.platform, setup?.local ?? false);
  const term = terminalName(setup?.platform);
  const canPasskey = webAuthnSupported();

  const submitPasskey = async () => {
    setFailure("");
    signedOutNotice.value = null;
    expiredWelcome.value = false;
    setBusy(true);
    try {
      await awaitSignOutWithNote();
      const challengeRes = await api<RequestOptionsJson & { error?: string }>("/api/v1/sign-in/passkey/challenge", {
        method: "POST",
        body: {},
      });
      if (!challengeRes.ok || challengeRes.data === null) {
        setFailure(said(challengeRes.data?.error));
        return;
      }
      let response: Awaited<ReturnType<typeof getPasskeyResponse>>;
      try {
        response = await getPasskeyResponse(challengeRes.data);
      } catch {
        setFailure(DOOR_WORDS.signInNoPasskey);
        return;
      }
      if (response === null) {
        setFailure(DOOR_WORDS.signInNoPasskey);
        return;
      }
      const res = await api<{ error?: string }>("/api/v1/sign-in/passkey", {
        method: "POST",
        body: response,
      });
      if (res.ok) {
        rememberSignInChoice("passkey");
        await signedIn();
        return;
      }
      setFailure(res.data?.error === "sign_in.too_many" ? said("sign_in.too_many") : said("sign_in.refused"));
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = async (event: Event) => {
    event.preventDefault();
    setFailure("");
    signedOutNotice.value = null;
    expiredWelcome.value = false;
    const values = new FormData(form.current!);
    setBusy(true);
    try {
      await awaitSignOutWithNote();
      const answer =
        handle === null
          ? await api("/api/v1/sign-in/password", { method: "POST", body: { name: values.get("name"), password: values.get("password") } })
          : await api("/api/v1/sign-in/step", { method: "POST", body: { handle, code: values.get("code") } });
      if (answer.ok) {
        rememberSignInChoice("password");
        await signedIn();
        return;
      }
      if (answer.data?.error === "sign_in.step_required") {
        setHandle(answer.data.handle);
        queueMicrotask(() => form.current?.querySelector<HTMLInputElement>('input[name="code"]')?.focus());
        return;
      }
      const errCode = answer.data?.error;
      if (handle !== null && errCode === "sign_in.refused") {
        setFailure("That code doesn't match. Try again, or start over.");
        queueMicrotask(() => {
          const codeEl = form.current?.querySelector<HTMLInputElement>('input[name="code"]');
          codeEl?.focus();
          codeEl?.select();
        });
        return;
      }
      setFailure(errCode === "sign_in.too_many" || errCode === "sign_in.way_off" ? said(errCode) : answer.status === 0 ? said("network.failed") : said("sign_in.refused"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Door
      className="sign-in"
      title={DOOR_WORDS.signInTitle}
      lead={typeof location !== "undefined" ? location.host : undefined}
      foot={
        <>
          {canPasskey && handle === null && mode !== null ? (
            mode === "passkey" ? (
              <Button
                kind="quiet"
                onClick={() => {
                  setFailure("");
                  setMode("password");
                }}
              >
                {DOOR_WORDS.signInUsePassword}
              </Button>
            ) : (
              <Button
                kind="quiet"
                onClick={() => {
                  setFailure("");
                  setMode("passkey");
                }}
              >
                {DOOR_WORDS.signInPasskey}
              </Button>
            )
          ) : null}
          {handle !== null ? (
            <Button
              kind="quiet"
              onClick={() => {
                setHandle(null);
                setFailure("");
                const pwEl = form.current?.querySelector<HTMLInputElement>('input[name="password"]');
                const codeEl = form.current?.querySelector<HTMLInputElement>('input[name="code"]');
                if (pwEl) pwEl.value = "";
                if (codeEl) codeEl.value = "";
                queueMicrotask(() => pwEl?.focus());
              }}
            >
              Start over
            </Button>
          ) : null}
          <Button kind="quiet" expanded={showHelp} onClick={() => setShowHelp(v => !v)}>
            {DOOR_WORDS.cantSignIn}
          </Button>
          {showHelp ? (
            <div class="door-help">
              <p class="door-note">{DOOR_WORDS.cantSignInText(where, term)}</p>
              <Command text="avioos recover" />
            </div>
          ) : null}
        </>
      }
    >
      {expiredWelcome.value ? <Banner tone="info">{DOOR_WORDS.linkExpiredBanner}</Banner> : null}
      {signedOutNotice.value ? <Banner tone="info">{signedOutNotice.value}</Banner> : null}
      {signOutUnconfirmed.value && !busy ? (
        <Banner
          tone="failure"
          action={{
            label: "Try again",
            busy: retryingOut,
            onClick: () => {
              if (retryingOut) return;
              setRetryingOut(true);
              void retrySignOut()
                .then(confirmed => {
                  if (confirmed) {
                    setRetryFailed(false);
                    announce("You are signed out.");
                    document.querySelector<HTMLElement>(".door-title")?.focus();
                  } else {
                    if (retryFailed) announce("Still not confirmed. You may still be signed in on this browser.");
                    setRetryFailed(true);
                  }
                })
                .finally(() => setRetryingOut(false));
            },
          }}
        >
          {retryFailed ? "Still not confirmed. You may still be signed in on this browser." : "You may still be signed in on this browser."}
        </Banner>
      ) : null}
      {waitingOut ? (
        <p class="door-note" role="status">
          Finishing your sign-out first…
        </p>
      ) : null}
      {mode === null && handle === null ? null : mode === "passkey" && handle === null ? (
        <>
          <Button busy={busy} onClick={() => void submitPasskey()}>
            {DOOR_WORDS.signInPasskey}
          </Button>
          {failure ? (
            <p class="door-error" role="alert">
              {failure}
            </p>
          ) : null}
        </>
      ) : (
        <form ref={form} onSubmit={e => void submitPassword(e)}>
          <Field label="Name" name="name" autoComplete={canPasskey ? "username webauthn" : "username"} required />
          <Field label="Password" name="password" type="password" autoComplete="current-password" required />
          <Field label="The code of your second step" name="code" autoComplete="one-time-code" inputMode="numeric" hidden={handle === null} />
          <p class="door-error" role="alert">
            {failure}
          </p>
          <Button type="submit" busy={busy}>
            Sign in
          </Button>
        </form>
      )}
    </Door>
  );
}
