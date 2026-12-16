// A27, VT9: reusable proof fields for administrator mutations inside sheets (vault writes/removes
// and letting a registry version run). Kept strictly in local component state, never persisted.

import { useEffect, useState } from "preact/hooks";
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

  return { current, code, proof, hasPassword, hasTotp, hasPasskey, setCurrent, setCode, setProof, clearTicket, clear, payload, missingIssue };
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

  const runPasskey = async () => {
    setCheckingPasskey(true);
    setPasskeyErr(undefined);
    onClearError();
    const res = await obtainPasskeyProof();
    setCheckingPasskey(false);
    if ("error" in res) setPasskeyErr(res.error);
    else state.setProof(res.proof);
  };

  const passwordErr = state.proof === null && state.hasPassword && issue?.target === "password" ? issue.text : undefined;
  const codeErr = state.proof === null && state.hasTotp && issue?.target === "code" ? issue.text : undefined;
  const generalErr =
    issue !== undefined && passwordErr === undefined && codeErr === undefined ? issue.text : undefined;

  return (
    <div class="vault-proof">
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
