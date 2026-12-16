// A27, VT9, VT17: reusable proof fields for administrator mutations and secret reveals inside sheets
// and letting a registry version run). Kept strictly in local component state, never persisted.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { me } from "../state";
import { listMyWays, obtainPasskeyProof, type ProofPayload, type UserWay } from "../vault-data";
import { AlertIcon, Button } from "../ui/components";
import { Field } from "../ui/field";

export type ProofErrorTarget = "password" | "code" | "general";

export interface ProofIssue {
  text: string;
  target: ProofErrorTarget;
}

export interface ProofState {
  current: string;
  code: string;
  proof: string | null;
  hasPassword: boolean;
  hasTotp: boolean;
  hasPasskey: boolean;
  hasAnyWay: boolean;
  setCurrent: (v: string) => void;
  setCode: (v: string) => void;
  setProof: (v: string | null) => void;
  clearTicket: () => void;
  clear: () => void;
  payload: () => ProofPayload | null;
  missingIssue: () => ProofIssue | null;
}

export function useProofState(): ProofState {
  const [current, setCurrent] = useState("");
  const [code, setCode] = useState("");
  const [proof, setProof] = useState<string | null>(null);
  const [ways, setWays] = useState<UserWay[] | null>(null);

  useEffect(() => {
    let gone = false;
    void listMyWays().then(res => {
      if (!gone && res.ok && res.data !== null) setWays(res.data.ways);
    });
    return () => {
      gone = true;
      setCurrent("");
      setCode("");
      setProof(null);
    };
  }, []);

  const hasPassword = ways === null || ways.some(w => w.kind === "password");
  const hasTotp = ways !== null && ways.some(w => w.kind === "app");
  const hasPasskey = ways !== null && ways.some(w => w.kind === "passkey");
  const hasAnyWay = ways === null || hasPassword || hasPasskey;

  const clearTicket = () => setProof(null);
  const clear = () => {
    setCurrent("");
    setCode("");
    setProof(null);
  };

  const payload = (): ProofPayload | null => {
    if (proof !== null) return { proof };
    if (current.length === 0) return null;
    return hasTotp || code.trim().length > 0 ? { current, code: code.trim() } : { current };
  };

  const missingIssue = (): ProofIssue | null => {
    if (proof !== null) return null;
    if (hasPassword && current.length === 0) return { text: "Enter your current password to confirm.", target: "password" };
    if (hasTotp && code.trim().length === 0) return { text: "Enter the code from your authenticator app.", target: "code" };
    if (!hasPassword && proof === null) return { text: "Verify your identity before continuing.", target: "general" };
    return null;
  };

  return { current, code, proof, hasPassword, hasTotp, hasPasskey, hasAnyWay, setCurrent, setCode, setProof, clearTicket, clear, payload, missingIssue };
}

/** Routes a proof-related server failure code (`sign_in.again`, `sign_in.step_required`, `sign_in.too_many`) to the right field. */
export function proofIssueForCode(state: ProofState, code: string | undefined, text: string): ProofIssue | null {
  if (code !== "sign_in.again" && code !== "sign_in.step_required" && code !== "sign_in.too_many") return null;
  if (code === "sign_in.step_required") return { text, target: state.hasTotp ? "code" : "general" };
  if (state.hasPassword) return { text, target: "password" };
  return { text, target: "general" };
}

export function ProofFields({
  state,
  issue,
  onClearError,
  disabled,
}: {
  state: ProofState;
  issue?: ProofIssue;
  onClearError: () => void;
  disabled?: boolean;
}) {
  const [checkingPasskey, setCheckingPasskey] = useState(false);
  const [passkeyErr, setPasskeyErr] = useState<string | undefined>();
  const abortRef = useRef<AbortController | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = rootRef.current;
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      // Clear DOM password/code inputs synchronously on unmount so detached nodes never retain credentials.
      const pw = el?.querySelector<HTMLInputElement>("#vault-proof-password");
      if (pw) pw.value = "";
      const otp = el?.querySelector<HTMLInputElement>("#vault-proof-code");
      if (otp) otp.value = "";
    };
  }, []);

  const runPasskey = async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setCheckingPasskey(true);
    setPasskeyErr(undefined);
    onClearError();
    const res = await obtainPasskeyProof(ac.signal);
    if (ac.signal.aborted) return;
    setCheckingPasskey(false);
    if ("error" in res) setPasskeyErr(res.error);
    else state.setProof(res.proof);
  };

  const passwordErr = state.proof === null && state.hasPassword && issue?.target === "password" ? issue.text : undefined;
  const codeErr = state.proof === null && state.hasTotp && issue?.target === "code" ? issue.text : undefined;
  const generalErr =
    issue !== undefined && passwordErr === undefined && codeErr === undefined ? issue.text : undefined;

  return (
    <div class="vault-proof" ref={rootRef}>
      <p class="vault-proof-title">Confirm it’s you</p>
      {state.proof !== null ? (
        <div class="vault-proof-done-row">
          <p class="vault-proof-done" role="status">
            Identity confirmed with passkey.
          </p>
          <Button
            kind="quiet"
            disabled={disabled}
            onClick={() => {
              state.clearTicket();
              onClearError();
            }}
          >
            Use another way
          </Button>
        </div>
      ) : (
        <>
          {state.hasPassword ? (
            <>
              {/* Anchor `current-password` to the signed-in user so password managers never hijack preceding secret text fields. */}
              <input
                type="text"
                autoComplete="username"
                value={me.value?.name ?? ""}
                hidden
                readOnly
                tabIndex={-1}
                aria-hidden="true"
              />
              <Field
                label="Current password"
                id="vault-proof-password"
                type="password"
                value={state.current}
                autoComplete="current-password"
                disabled={disabled}
                error={passwordErr}
                onInput={event => {
                  state.setCurrent((event.target as HTMLInputElement).value);
                  onClearError();
                }}
              />
            </>
          ) : null}
          {state.hasTotp ? (
            <Field
              label="Second step code"
              id="vault-proof-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={state.code}
              disabled={disabled}
              error={codeErr}
              onInput={event => {
                state.setCode((event.target as HTMLInputElement).value);
                onClearError();
              }}
            />
          ) : null}
          {!state.hasAnyWay ? (
            <p class="vault-reveal-note">
              Confirming your identity here requires a password or passkey on your account. Add one under You to continue.
            </p>
          ) : null}
          {state.hasPasskey ? (
            <div class="vault-passkey-row">
              <Button kind="plain" disabled={disabled || checkingPasskey} busy={checkingPasskey} onClick={() => void runPasskey()}>
                Confirm with passkey
              </Button>
              {passkeyErr ? (
                <span class="field-error" role="status" aria-live="polite">
                  <AlertIcon small />
                  <span>{passkeyErr}</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {generalErr ? (
        <span class="field-error" role="status" aria-live="polite">
          <AlertIcon small />
          <span>{generalErr}</span>
        </span>
      ) : null}
    </div>
  );
}
