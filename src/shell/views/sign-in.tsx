// A1 to A28: who has not signed in sees the way to sign in, and nothing else (SH2).

import mark from "../../../assets/atom-mark.svg";
import { api } from "../api";
import { h } from "../jsx";
import "./sign-in.css";

/** The form: a name and a password, then the code of a second step where one is asked. */
export function SignIn({ signedIn }: { signedIn: () => void }): Node {
  let handle: string | null = null;
  let name!: HTMLInputElement, password!: HTMLInputElement, code!: HTMLInputElement, codeField!: HTMLElement, error!: HTMLElement;
  const submit = async (event: Event) => {
    event.preventDefault();
    error.textContent = "";
    const answer =
      handle === null
        ? await api("/api/v1/sign-in/password", { method: "POST", body: { name: name.value, password: password.value } })
        : await api("/api/v1/sign-in/step", { method: "POST", body: { handle, code: code.value } });
    if (answer.ok) return signedIn();
    if (answer.data?.error === "sign_in.step_required") {
      handle = answer.data.handle;
      codeField.hidden = false;
      code.focus();
      return;
    }
    error.textContent = answer.data?.error === "sign_in.too_many" ? "Too many tries: wait a moment." : "That did not sign you in.";
  };
  const view = (
    <main className="signin">
      <form onSubmit={submit}>
        <img src={mark} alt="Atom" />
        <h1>Sign in to Atom</h1>
        <label className="field">
          <span>Name</span>
          <input name="name" autocomplete="username" required ref={(node: HTMLInputElement) => (name = node)} />
        </label>
        <label className="field">
          <span>Password</span>
          <input name="password" type="password" autocomplete="current-password" required ref={(node: HTMLInputElement) => (password = node)} />
        </label>
        <label className="field" hidden ref={(node: HTMLElement) => (codeField = node)}>
          <span>The code of your second step</span>
          <input name="code" autocomplete="one-time-code" inputmode="numeric" ref={(node: HTMLInputElement) => (code = node)} />
        </label>
        <div className="error" role="alert" ref={(node: HTMLElement) => (error = node)} />
        <button className="button" type="submit">
          Sign in
        </button>
      </form>
    </main>
  );
  queueMicrotask(() => name.focus());
  return view;
}
