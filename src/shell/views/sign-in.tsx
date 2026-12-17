// A1 to A28: who has not signed in sees the way to sign in, and nothing else (SH2).

import { useEffect, useRef, useState } from "preact/hooks";
import mark from "../../../assets/atom-mark.svg";
import { api } from "../api";
import { signedOutNotice } from "../state";
import { Banner, Button } from "../ui/components";
import { Field } from "../ui/field";
import { said } from "../words";

/** The form: a name and a password, then the code of a second step where one is asked. */
export function SignIn({ signedIn }: { signedIn: () => Promise<void> }) {
  const [handle, setHandle] = useState<string | null>(null);
  const [failure, setFailure] = useState("");
  const form = useRef<HTMLFormElement>(null);
  // UX4, LV7: focus the Name field on dynamic mount (e.g. after remote 4401 sign-out) so focus never stays on document.body.
  useEffect(() => {
    form.current?.querySelector<HTMLInputElement>('input[name="name"]')?.focus({ preventScroll: true });
  }, []);
  const submit = async (event: Event) => {
    event.preventDefault();
    setFailure("");
    signedOutNotice.value = null;
    const values = new FormData(form.current!);
    const answer =
      handle === null
        ? await api("/api/v1/sign-in/password", { method: "POST", body: { name: values.get("name"), password: values.get("password") } })
        : await api("/api/v1/sign-in/step", { method: "POST", body: { handle, code: values.get("code") } });
    if (answer.ok) return signedIn();
    if (answer.data?.error === "sign_in.step_required") {
      setHandle(answer.data.handle);
      queueMicrotask(() => form.current?.querySelector<HTMLInputElement>('input[name="code"]')?.focus());
      return;
    }
    setFailure(answer.data?.error === "sign_in.too_many" ? said("sign_in.too_many") : said("sign_in.refused"));
  };
  return (
    <main class="sign-in">
      <form ref={form} onSubmit={submit}>
        <img src={mark} alt="" class="sign-in-mark" />
        <h1>Sign in to avioos</h1>
        {signedOutNotice.value ? <Banner tone="info">{signedOutNotice.value}</Banner> : null}
        <Field label="Name" name="name" autocomplete="username" required autofocus />
        <Field label="Password" name="password" type="password" autocomplete="current-password" required />
        <Field label="The code of your second step" name="code" autocomplete="one-time-code" inputmode="numeric" hidden={handle === null} />
        <p class="sign-in-failure" role="alert">
          {failure}
        </p>
        <Button type="submit">Sign in</Button>
      </form>
    </main>
  );
}
