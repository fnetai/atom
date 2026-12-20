// AG14 ("What people see"): opened agent request detail (`/waiting/<id>`), lazily loaded with Waiting.
// Renders Atom's own words, W3-filtered touched items/diff/params, delete consequence line,
// isolated agent reason ("<Agent> says") after Atom's words, sticky bottom thumb-reach actions,
// one-press passkey-prefetched A27 confirmation for deletes (with password fallback, never naming
// Touch ID or Face ID), and quiet "Stop <Agent>…" confirmation sheet (focus on Cancel).

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { canGoBackTo, replacePath, show, syncDocumentTitle, up } from "../address";
import { api } from "../api";
import { activeAsk, activeAskGone, answerError, asksList, waitingId, type HeldCallItem, type HeldTouchDiff, type HeldTouchPair } from "../asks";
import { removeAgentCallsLocal, removeHeldCallLocal } from "../asks-more";
import { announce, plainShown } from "../announce";
import { heldAtomLabel, heldCallSentence, heldCallSentenceParts } from "../held-copy";
import { isFolder } from "../kinds";
import { focusViewTitle, nextSurvivingId } from "../live";
import { remoteSignOut } from "../session";
import { me, openFind } from "../state";
import { AgentIcon, Banner, Button, DocumentIcon, FolderIcon, LiveBanner, Pane, TopBar } from "../ui/components";
import { Field } from "../ui/field";
import { sideBar } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { listMyWays } from "../vault-data";
import { heldCallPrimaryLabel, WAITING_WORDS } from "../waiting-words";
import { getPasskeyResponse, webAuthnSupported, type RequestOptionsJson } from "../webauthn";
import { saidUntilFully, saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { said } from "../words";

/** Prefetched passkey challenges stay fresh for 4 min (server TTL is 5 min). */
const PASSKEY_FRESH_MS = 4 * 60_000;
/** Defensive display cap on an agent's reason on the detail page (AG9 caps at 200 code points). */
const REASON_SHOWN_MAX = 200;

function capReason(text: string): string {
  let n = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (n >= REASON_SHOWN_MAX) return `${text.slice(0, i)}…`;
    n++;
    i += step;
  }
  return text;
}

function DetailPane({ split, id, label, children }: { split: boolean; id: string; label: string; children: ComponentChildren }) {
  return split ? (
    <>{children}</>
  ) : (
    <Pane key={id} id={id} label={label} main print>
      {children}
    </Pane>
  );
}

function AtomPill({ atom, fallback }: { atom?: { id: string; name: string; type: string }; fallback: string }) {
  if (!atom) return <span class="held-muted">{fallback}</span>;
  const label = heldAtomLabel(atom, me.value?.directory);
  return (
    <span class="held-atom-ref">
      {isFolder(atom) ? <FolderIcon /> : <DocumentIcon />}
      <bdi dir="auto">{plainShown(label)}</bdi>
    </span>
  );
}

function HeldSentence({ item, myDir }: { item: HeldCallItem; myDir?: string | null }) {
  const p = heldCallSentenceParts(item, myDir);
  return (
    <>
      <bdi dir="auto">{plainShown(p.who)}</bdi> {p.verb}{" "}
      {p.target !== undefined ? (
        <>
          “<bdi dir="auto">{plainShown(p.target)}</bdi>”
        </>
      ) : (
        p.fallback
      )}
    </>
  );
}

function kindLabelOf(typeName: string): string {
  if (isFolder({ id: "", name: "", type: typeName })) return "Folder";
  if (typeName === "atom") return "Document";
  return asWords(typeName);
}

function PairsBlock({ label, pairs, more }: { label: string; pairs: HeldTouchPair[]; more?: boolean }) {
  if (pairs.length === 0) return null;
  return (
    <div class="held-subblock">
      <p class="held-label">{label}</p>
      <dl class="held-kv">
        {pairs.map(p => (
          <div class="held-kv-row" key={p.key}>
            <dt>
              <bdi dir="auto">{plainShown(asWords(p.key))}</bdi>
            </dt>
            <dd>
              <bdi dir="auto">{plainShown(p.value)}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      {more ? <p class="held-muted">{WAITING_WORDS.andMoreFields}</p> : null}
    </div>
  );
}

function TouchSummary({ item }: { item: HeldCallItem }) {
  const t = item.touch;
  if (item.action === "delete") {
    const items = t.items ?? [];
    const desc = t.descendants ?? 0;
    const extraCount = Math.max(0, desc - items.length);
    return (
      <div class="held-touch">
        <div class="held-touch-head">
          <AtomPill atom={t.atom} fallback={WAITING_WORDS.unreadableAtom} />
        </div>
        {items.length > 0 ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.insideLabel}</p>
            <ul class="held-touch-list">
              {items.map(child => (
                <li class="held-touch-item" key={child.id}>
                  <AtomPill atom={child} fallback={WAITING_WORDS.unreadableAtom} />
                </li>
              ))}
            </ul>
            {t.descendants_more ? (
              <p class="held-muted">{desc >= 10_000 ? WAITING_WORDS.andMoreThanCap : WAITING_WORDS.andMore(extraCount || desc)}</p>
            ) : extraCount > 0 ? (
              <p class="held-muted">{WAITING_WORDS.andMore(extraCount)}</p>
            ) : null}
          </div>
        ) : desc > 0 || t.descendants_more ? (
          <p class="held-muted">{t.descendants_more && desc >= 10_000 ? WAITING_WORDS.andMoreThanCap : WAITING_WORDS.andMore(desc)}</p>
        ) : null}
        <p class="held-consequence">{WAITING_WORDS.deleteConsequence}</p>
      </div>
    );
  }

  if (item.action === "move") {
    return (
      <div class="held-touch">
        <div class="held-touch-head">
          <AtomPill atom={t.atom} fallback={WAITING_WORDS.unreadableAtom} />
        </div>
        <dl class="held-kv">
          <div class="held-kv-row">
            <dt>{WAITING_WORDS.fromPlace}</dt>
            <dd>
              <AtomPill atom={t.from} fallback={WAITING_WORDS.unreadablePlace} />
            </dd>
          </div>
          <div class="held-kv-row">
            <dt>{WAITING_WORDS.toPlace}</dt>
            <dd>
              <AtomPill atom={t.to} fallback={WAITING_WORDS.unreadablePlace} />
            </dd>
          </div>
        </dl>
      </div>
    );
  }

  if (item.action === "create") {
    const pairs = (t.fields ?? []) as HeldTouchPair[];
    return (
      <div class="held-touch">
        <dl class="held-kv">
          <div class="held-kv-row">
            <dt>{WAITING_WORDS.placeLabel}</dt>
            <dd>
              <AtomPill atom={t.parent} fallback={WAITING_WORDS.unreadablePlace} />
            </dd>
          </div>
          {t.type ? (
            <div class="held-kv-row">
              <dt>{WAITING_WORDS.typeLabel}</dt>
              <dd>
                <bdi dir="auto">{plainShown(kindLabelOf(t.type))}</bdi>
              </dd>
            </div>
          ) : null}
        </dl>
        <PairsBlock label={WAITING_WORDS.paramsLabel} pairs={pairs} more={t.fields_more} />
      </div>
    );
  }

  if (item.action === "update") {
    const diffs = (t.fields ?? []) as HeldTouchDiff[];
    return (
      <div class="held-touch">
        <div class="held-touch-head">
          <AtomPill atom={t.atom} fallback={WAITING_WORDS.unreadableAtom} />
        </div>
        {diffs.length > 0 ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.changesLabel}</p>
            <dl class="held-kv">
              {diffs.map(d => (
                <div class="held-kv-row" key={d.key}>
                  <dt>
                    <bdi dir="auto">{plainShown(asWords(d.key))}</bdi>
                  </dt>
                  <dd class="held-diff">
                    {d.before !== undefined ? (
                      <span class="held-diff-before">
                        <bdi dir="auto">{plainShown(d.before)}</bdi>
                      </span>
                    ) : null}
                    {d.before !== undefined && d.after !== undefined ? <span class="held-diff-arrow" aria-hidden="true">→</span> : null}
                    {d.after !== undefined ? (
                      <span class="held-diff-after">
                        <bdi dir="auto">{plainShown(d.after)}</bdi>
                      </span>
                    ) : null}
                  </dd>
                </div>
              ))}
            </dl>
            {t.fields_more ? <p class="held-muted">{WAITING_WORDS.andMoreFields}</p> : null}
          </div>
        ) : null}
      </div>
    );
  }

  if (item.action === "run") {
    const params = t.params ?? [];
    return (
      <div class="held-touch">
        <dl class="held-kv">
          {t.flow ? (
            <div class="held-kv-row">
              <dt>{WAITING_WORDS.flowLabel}</dt>
              <dd>
                <bdi dir="auto">{plainShown(t.flow)}</bdi>
              </dd>
            </div>
          ) : null}
          {t.entry ? (
            <div class="held-kv-row">
              <dt>{WAITING_WORDS.packageLabel}</dt>
              <dd>
                <bdi dir="auto">{plainShown(t.entry)}</bdi>
              </dd>
            </div>
          ) : null}
          {t.version ? (
            <div class="held-kv-row">
              <dt>{WAITING_WORDS.versionLabel}</dt>
              <dd>
                <bdi dir="auto">{plainShown(t.version)}</bdi>
              </dd>
            </div>
          ) : null}
        </dl>
        <PairsBlock label={WAITING_WORDS.paramsLabel} pairs={params} more={t.params_more} />
      </div>
    );
  }

  // action === "message"
  const dataPairs = t.data ?? [];
  return (
    <div class="held-touch">
      <dl class="held-kv">
        {t.flow ? (
          <div class="held-kv-row">
            <dt>{WAITING_WORDS.flowLabel}</dt>
            <dd>
              <bdi dir="auto">{plainShown(t.flow)}</bdi>
            </dd>
          </div>
        ) : null}
        {t.name ? (
          <div class="held-kv-row">
            <dt>{WAITING_WORDS.messageLabel}</dt>
            <dd>
              <bdi dir="auto">{plainShown(t.name)}</bdi>
            </dd>
          </div>
        ) : null}
        {t.entry ? (
          <div class="held-kv-row">
            <dt>{WAITING_WORDS.packageLabel}</dt>
            <dd>
              <bdi dir="auto">{plainShown(t.entry)}</bdi>
            </dd>
          </div>
        ) : null}
      </dl>
      {dataPairs.length > 0 ? (
        <PairsBlock label={WAITING_WORDS.paramsLabel} pairs={dataPairs} more={t.data_more} />
      ) : t.data_text ? (
        <div class="held-subblock">
          <p class="held-label">{WAITING_WORDS.paramsLabel}</p>
          <p class="held-muted">
            <bdi dir="auto">{plainShown(t.data_text)}</bdi>
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function HeldDetail({ item, split, listRef }: { item: HeldCallItem; split: boolean; listRef: { current: HTMLElement | null } }) {
  const id = item.id;
  const [submitting, setSubmitting] = useState<"allow" | "refuse" | null>(null);
  const [topError, setTopError] = useState<string | null>(null);
  const [endedBanner, setEndedBanner] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);

  // Stop agent confirmation sheet state.
  const [stopOpen, setStopOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);

  // A27 proof state for delete: prefetched passkey challenge + password/TOTP fallback.
  const [ways, setWays] = useState<{ ready: boolean; passkey: boolean; password: boolean; totp: boolean }>({
    ready: false,
    passkey: false,
    password: false,
    totp: false,
  });
  const [showPassword, setShowPassword] = useState(false);
  const [passwordNote, setPasswordNote] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [proofError, setProofError] = useState<string | null>(null);

  const titleRef = useRef<HTMLHeadingElement>(null);
  const confirmRef = useRef<HTMLFormElement>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const prefetchedRef = useRef<{ options: RequestOptionsJson; fetchedAt: number } | null>(null);
  const prefetchCtrlRef = useRef<AbortController | null>(null);

  const gone = activeAskGone.value || endedBanner !== null;
  const locked = submitting !== null || stopping || gone;
  const wide = sideBar.value;
  const backFromHome = !split && (history.state as { from?: string } | null)?.from === "/" && canGoBackTo("/");

  const clearConfirmSecrets = () => {
    setShowPassword(false);
    setPassword("");
    setTotp("");
    setProofError(null);
  };

  const fetchPasskeyChallenge = async (who: string | undefined, signal?: AbortSignal): Promise<RequestOptionsJson | null> => {
    if (!who || me.value?.id !== who) return null;
    let activeSignal = signal;
    if (activeSignal === undefined) {
      prefetchCtrlRef.current?.abort();
      const ctrl = new AbortController();
      prefetchCtrlRef.current = ctrl;
      activeSignal = ctrl.signal;
    }
    const res = await api<RequestOptionsJson>("/api/v1/me/proof/passkey/options", { method: "POST", body: {}, signal: activeSignal });
    if (activeSignal.aborted || !mountedRef.current || me.value?.id !== who) return null;
    if (!res.ok || res.data === null || (res.data.allowCredentials?.length ?? 0) === 0) {
      prefetchedRef.current = null;
      return null;
    }
    prefetchedRef.current = { options: res.data, fetchedAt: Date.now() };
    return res.data;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      prefetchedRef.current = null;
      prefetchCtrlRef.current?.abort();
    };
  }, []);

  // Clear password/TOTP/passkey state immediately if the open request ends or disappears live.
  useEffect(() => {
    if (!gone) return;
    prefetchedRef.current = null;
    prefetchCtrlRef.current?.abort();
    clearConfirmSecrets();
  }, [gone]);

  // AG14 ("Confirming it's you"): prefetch user's ways and passkey challenge as soon as a delete request opens
  // so pressing the primary Delete button invokes `navigator.credentials.get()` immediately on one press.
  useEffect(() => {
    prefetchedRef.current = null;
    prefetchCtrlRef.current?.abort();
    const who = me.value?.id;
    if (!who || !item.needs_proof || gone) return;
    const ctrl = new AbortController();
    prefetchCtrlRef.current = ctrl;
    void (async () => {
      const waysRes = await listMyWays();
      if (ctrl.signal.aborted || !mountedRef.current || me.value?.id !== who) return;
      const list = waysRes.ok && waysRes.data ? waysRes.data.ways : [];
      const hasPasskey = list.some(w => w.kind === "passkey") && webAuthnSupported();
      const hasPassword = list.some(w => w.kind === "password");
      const hasTotp = list.some(w => w.kind === "app");
      setWays({ ready: true, passkey: hasPasskey, password: hasPassword, totp: hasTotp });
      if (hasPasskey) {
        await fetchPasskeyChallenge(who, ctrl.signal);
      }
    })();
    return () => ctrl.abort();
  }, [id, item.needs_proof, gone]);

  useEffect(() => {
    if (showPassword) setTimeout(() => confirmRef.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus());
  }, [showPassword]);

  // Keep stack TopBar quiet until the heading scrolls out of view (UX12).
  useEffect(() => {
    if (split) return;
    const el = titleRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    obs.observe(el);
    return () => obs.disconnect();
  }, [split, id]);

  const leaveAfterAction = (nextFocusId: string | null) => {
    if (split) {
      activeAsk.value = null;
      activeAskGone.value = false;
      replacePath("/waiting", true);
      syncDocumentTitle();
      setTimeout(() => {
        if (nextFocusId !== null) {
          const btn = listRef.current?.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(nextFocusId)}"]`);
          if (btn) {
            btn.focus();
            return;
          }
        }
        focusViewTitle();
      });
      return;
    }
    const from = (history.state as { from?: string } | null)?.from;
    if ((from === "/" && canGoBackTo("/")) || (from === "/waiting" && canGoBackTo("/waiting"))) {
      history.back();
    } else {
      activeAsk.value = null;
      activeAskGone.value = false;
      replacePath("/waiting", true);
      void show({ place: "waiting", id: null }, {}, true);
    }
  };

  const dismissGone = () => {
    activeAsk.value = null;
    activeAskGone.value = false;
    if (split) {
      replacePath("/waiting", true);
      syncDocumentTitle();
      focusViewTitle();
      return;
    }
    if (canGoBackTo("/waiting")) {
      history.back();
      return;
    }
    replacePath("/waiting", true);
    syncDocumentTitle();
    void show({ place: "waiting", id: null }, {}, true);
  };

  const submitAnswer = async (choice: "allow" | "refuse", proofBody: { proof?: string; current?: string; code?: string } = {}) => {
    const who = me.value?.id;
    const idsBefore = (asksList.value ?? []).map(waitingId);
    const nextFocusId = nextSurvivingId(id, idsBefore, idsBefore.filter(x => x !== id));

    const res = await api<{ outcome?: string; failure?: string; error?: string }>(
      `/api/v1/held-calls/${encodeURIComponent(id)}/answer`,
      { method: "POST", body: { answer: choice, ...proofBody } },
    );

    if (!who || me.value?.id !== who) return;
    const stillOpen = mountedRef.current && activeAsk.value !== null && waitingId(activeAsk.value) === id;

    if (res.ok) {
      removeHeldCallLocal(id);
      if (mountedRef.current) {
        setSubmitting(null);
        setShowPassword(false);
        setPassword("");
        setTotp("");
      }
      if (choice === "refuse") {
        announce(WAITING_WORDS.requestRefused);
        if (stillOpen) leaveAfterAction(nextFocusId);
        return;
      }
      if (res.data?.outcome === "failed") {
        if (stillOpen) setEndedBanner(said(res.data.failure));
        return;
      }
      announce(WAITING_WORDS.requestAllowed);
      if (stillOpen) leaveAfterAction(nextFocusId);
      return;
    }

    const code = answerError(res);
    if (res.status === 401 && (code === "session.ended" || code === "session.unknown")) {
      remoteSignOut();
      return;
    }
    if (res.status === 401 && (code === "sign_in.again" || code === "sign_in.step_required")) {
      if (stillOpen) {
        setSubmitting(null);
        setShowPassword(true);
        setProofError(said(code));
      }
      return;
    }
    if (res.status === 409 && code === "held_call.stale") {
      removeHeldCallLocal(id);
      if (stillOpen) {
        setSubmitting(null);
        clearConfirmSecrets();
        setEndedBanner(said("held_call.stale"));
      }
      return;
    }
    if (res.status === 404 || res.status === 410) {
      removeHeldCallLocal(id);
      if (stillOpen) {
        setSubmitting(null);
        clearConfirmSecrets();
        activeAskGone.value = true;
      }
      return;
    }
    if (stillOpen) {
      setSubmitting(null);
      setTopError(said(code));
    }
  };

  const handlePrimaryClick = async () => {
    if (busyRef.current || locked) return;
    setTopError(null);
    setProofError(null);

    if (!item.needs_proof) {
      busyRef.current = true;
      setSubmitting("allow");
      try {
        await submitAnswer("allow");
      } finally {
        busyRef.current = false;
      }
      return;
    }

    // Delete requires fresh A27 proof: try prefetched passkey challenge immediately on one press!
    const who = me.value?.id;
    if (!who) return;
    const cached = prefetchedRef.current;
    const freshCached = cached !== null && Date.now() - cached.fetchedAt < PASSKEY_FRESH_MS ? cached.options : null;

    if (freshCached !== null) {
      // Consume and invoke `navigator.credentials.get()` synchronously before any `await` so
      // browser user-gesture activation stays intact (one-press confirmation).
      prefetchedRef.current = null;
      busyRef.current = true;
      setSubmitting("allow");
      try {
        const assertion = await getPasskeyResponse(freshCached);
        if (!mountedRef.current || me.value?.id !== who) return;
        if (assertion === null) {
          void fetchPasskeyChallenge(who);
          if (ways.password) {
            setShowPassword(true);
            setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
          } else {
            setTopError(WAITING_WORDS.confirmPasskeyFallback);
          }
          setSubmitting(null);
          return;
        }
        const verified = await api<{ proof: string; until: string }>("/api/v1/me/proof/passkey", {
          method: "POST",
          body: assertion,
        });
        if (!mountedRef.current || me.value?.id !== who) return;
        if (!verified.ok || verified.data === null) {
          void fetchPasskeyChallenge(who);
          if (ways.password) {
            setShowPassword(true);
            setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
          } else {
            setTopError(said(answerError(verified)));
          }
          setSubmitting(null);
          return;
        }
        await submitAnswer("allow", { proof: verified.data.proof });
      } catch {
        if (!mountedRef.current || me.value?.id !== who) return;
        void fetchPasskeyChallenge(who);
        if (ways.password) {
          setShowPassword(true);
          setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
        } else {
          setTopError(WAITING_WORDS.confirmPasskeyFallback);
        }
        setSubmitting(null);
      } finally {
        busyRef.current = false;
      }
      return;
    }

    // No fresh prefetched passkey challenge: try fetching one if user has passkey + WebAuthn, else password fallback.
    if (ways.passkey && webAuthnSupported()) {
      busyRef.current = true;
      setSubmitting("allow");
      try {
        const options = await fetchPasskeyChallenge(who);
        if (!mountedRef.current || me.value?.id !== who) return;
        if (options !== null) {
          prefetchedRef.current = null;
          const assertion = await getPasskeyResponse(options);
          if (!mountedRef.current || me.value?.id !== who) return;
          if (assertion !== null) {
            const verified = await api<{ proof: string; until: string }>("/api/v1/me/proof/passkey", {
              method: "POST",
              body: assertion,
            });
            if (mountedRef.current && me.value?.id === who && verified.ok && verified.data !== null) {
              await submitAnswer("allow", { proof: verified.data.proof });
              return;
            }
          }
        }
        if (mountedRef.current && me.value?.id === who) {
          if (ways.password) {
            setShowPassword(true);
            setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
          } else {
            setTopError(WAITING_WORDS.confirmPasskeyFallback);
          }
          setSubmitting(null);
        }
      } catch {
        if (mountedRef.current && me.value?.id === who) {
          if (ways.password) {
            setShowPassword(true);
            setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
          } else {
            setTopError(WAITING_WORDS.confirmPasskeyFallback);
          }
          setSubmitting(null);
        }
      } finally {
        busyRef.current = false;
      }
      return;
    }

    // Password fallback (either no passkey enrolled, or WebAuthn not available on this origin).
    if (!ways.ready || ways.password) {
      setPasswordNote(null);
      setShowPassword(true);
      return;
    }
    setTopError(WAITING_WORDS.noConfirmWay);
  };

  const handlePasswordSubmit = async (e: Event) => {
    e.preventDefault();
    if (busyRef.current || locked) return;
    if (!password) {
      setProofError("Enter your password.");
      confirmRef.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      return;
    }
    if (ways.totp && !totp.trim()) {
      setProofError("Enter your authenticator code.");
      return;
    }
    busyRef.current = true;
    setProofError(null);
    setTopError(null);
    setSubmitting("allow");
    try {
      await submitAnswer("allow", {
        current: password,
        ...(ways.totp ? { code: totp.trim() } : {}),
      });
    } finally {
      busyRef.current = false;
    }
  };

  const handleRefuseClick = async () => {
    if (busyRef.current || locked) return;
    busyRef.current = true;
    setTopError(null);
    clearConfirmSecrets();
    setSubmitting("refuse");
    try {
      await submitAnswer("refuse");
    } finally {
      busyRef.current = false;
    }
  };

  const handleStopConfirm = async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    const who = me.value?.id;
    const idsBefore = (asksList.value ?? []).map(waitingId);
    const remainingIds = (asksList.value ?? [])
      .filter(a => !(a.kind === "held_call" && a.agent.id === item.agent.id))
      .map(waitingId);
    const nextFocusId = nextSurvivingId(id, idsBefore, remainingIds);

    const res = await api(`/api/v1/me/agents/${encodeURIComponent(item.agent.id)}/stop`, { method: "POST" });
    if (!who || me.value?.id !== who || !mountedRef.current) return;
    setStopping(false);

    if (res.ok) {
      setStopOpen(false);
      removeAgentCallsLocal(item.agent.id);
      announce(WAITING_WORDS.requestStoppedAgent(plainShown(item.agent.name)));
      leaveAfterAction(nextFocusId);
      return;
    }
    if (res.status === 401) {
      setStopOpen(false);
      remoteSignOut();
      return;
    }
    // AG14: concurrent stop/removal in another tab -> close sheet and show the same calm banner (no error toast).
    if (res.status === 404 || res.status === 410) {
      setStopOpen(false);
      removeAgentCallsLocal(item.agent.id);
      activeAskGone.value = true;
      return;
    }
    setStopError(said(answerError(res)));
  };

  const myDir = me.value?.directory;
  const sentence = heldCallSentence(item, myDir);
  const primaryLabel = heldCallPrimaryLabel(item);
  const Heading = split ? "h2" : "h1";
  const cappedReason = item.reason ? capReason(item.reason) : null;
  const askedRaw = saidWhenFully(item.held_at);
  const askedWhen = askedRaw.startsWith("Today ") || askedRaw.startsWith("Yesterday ") ? `${askedRaw[0]!.toLowerCase()}${askedRaw.slice(1)}` : askedRaw;

  return (
    <>
      {split ? null : (
        <TopBar
          title={scrolled ? <HeldSentence item={item} myDir={myDir} /> : ""}
          heading={false}
          quiet={!scrolled}
          back={{
            label: backFromHome ? "Home" : "Waiting",
            onClick: () => {
              if (backFromHome || canGoBackTo("/waiting")) {
                history.back();
                return;
              }
              up({ place: "waiting", id: null });
            },
          }}
          search={!wide ? openFind : undefined}
        />
      )}
      <DetailPane split={split} id={`waiting:${id}`} label={plainShown(sentence)}>
        <div class="ask-detail held-detail">
          {!split ? <LiveBanner /> : null}
          <div class="ask-header">
            <p class="ask-from held-from">
              <AgentIcon />
              <bdi dir="auto">{plainShown(item.agent.name)}</bdi>
            </p>
            <p class="ask-timing">
              Asked {askedWhen} · Ends {saidUntilFully(item.until)}
            </p>
            <Heading class="ask-title" tabindex={-1} ref={titleRef}>
              <HeldSentence item={item} myDir={myDir} />
            </Heading>
          </div>

          {gone ? (
            <Banner tone="info" action={{ label: "Back to Waiting", onClick: dismissGone }}>
              {endedBanner ?? WAITING_WORDS.requestGone}
            </Banner>
          ) : null}

          <TouchSummary item={item} />

          {cappedReason !== null ? (
            <section class="held-reason" aria-label={plainShown(WAITING_WORDS.agentSays(item.agent.name))}>
              <p class="held-reason-label">
                <bdi dir="auto">{plainShown(item.agent.name)}</bdi> says
              </p>
              <p class="held-reason-text" dir="auto">
                {plainShown(cappedReason)}
              </p>
            </section>
          ) : null}

          {topError ? <Banner tone="failure">{topError}</Banner> : null}

          {showPassword && !gone ? (
            <form class="held-confirm" ref={confirmRef} onSubmit={e => void handlePasswordSubmit(e)} noValidate>
              <p class="held-confirm-title">{WAITING_WORDS.confirmTitle}</p>
              <p class="held-muted">{passwordNote ?? WAITING_WORDS.confirmPasswordHint}</p>
              <Field
                id={`held-pw-${id}`}
                label={WAITING_WORDS.confirmPasswordLabel}
                type="password"
                autocomplete="current-password"
                value={password}
                disabled={locked}
                error={!ways.totp ? proofError ?? undefined : undefined}
                onInput={e => {
                  setPassword((e.target as HTMLInputElement).value);
                  setProofError(null);
                }}
              />
              {ways.totp ? (
                <Field
                  id={`held-code-${id}`}
                  label={WAITING_WORDS.confirmCodeLabel}
                  inputMode="numeric"
                  autocomplete="one-time-code"
                  value={totp}
                  disabled={locked}
                  error={proofError ?? undefined}
                  onInput={e => {
                    setTotp((e.target as HTMLInputElement).value);
                    setProofError(null);
                  }}
                />
              ) : null}
              <div class="held-confirm-actions">
                <Button kind="danger" type="submit" busy={submitting === "allow"} disabled={locked && submitting !== "allow"}>
                  {WAITING_WORDS.confirmSubmit}
                </Button>
                <Button kind="plain" disabled={locked} onClick={clearConfirmSecrets}>
                  {WAITING_WORDS.confirmCancel}
                </Button>
              </div>
            </form>
          ) : null}

          {!(showPassword && !gone) ? (
            <div class={`held-footer${wide ? "" : " over-tabs"}`}>
              <div class="ask-actions few">
                <Button
                  kind={item.needs_proof ? "danger" : "primary"}
                  busy={submitting === "allow"}
                  disabled={locked && submitting !== "allow"}
                  onClick={() => void handlePrimaryClick()}
                >
                  {primaryLabel}
                </Button>
                <Button
                  kind="plain"
                  busy={submitting === "refuse"}
                  disabled={locked && submitting !== "refuse"}
                  onClick={() => void handleRefuseClick()}
                >
                  {WAITING_WORDS.dontAllow}
                </Button>
              </div>
            </div>
          ) : (
            <div class="held-confirm-refuse">
              <Button
                kind="plain"
                busy={submitting === "refuse"}
                disabled={locked && submitting !== "refuse"}
                onClick={() => void handleRefuseClick()}
              >
                {WAITING_WORDS.dontAllow}
              </Button>
            </div>
          )}

          <div class="held-foot-stop">
            <Button kind="quiet" disabled={locked} onClick={() => { setStopError(null); setStopOpen(true); }}>
              <span>
                Stop <bdi dir="auto">{plainShown(item.agent.name)}</bdi>…
              </span>
            </Button>
          </div>
        </div>
      </DetailPane>

      {stopOpen ? (
        <Sheet
          shown
          title={
            <>
              Stop “<bdi dir="auto">{plainShown(item.agent.name)}</bdi>”?
            </>
          }
          label={plainShown(WAITING_WORDS.stopTitle(item.agent.name))}
          focus="cancel"
          cancel={WAITING_WORDS.confirmCancel}
          primary={{
            label: WAITING_WORDS.stopConfirm,
            danger: true,
            busy: stopping,
            onClick: () => void handleStopConfirm(),
          }}
          onClose={() => setStopOpen(false)}
        >
          <p class="held-stop-body">{WAITING_WORDS.stopBody}</p>
          {stopError ? <Banner tone="failure">{stopError}</Banner> : null}
        </Sheet>
      ) : null}
    </>
  );
}
