// OW10: `Door` and `Command` — one shared component for signing in, welcome, recovery,
// expired links, not-set-up, and approving a program.

import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import flatMark from "../../../assets/atom-mark-flat.svg";
import { Button } from "./components";

/**
 * OW10: one shared flat door. Below 900 px a small flat colour mark sits above the title; from
 * 900 px on, a 1fr 1fr split puts the form on the start half and a decorative tone-on-tone panel
 * on the end half with the same flat mark centred on the dividing edge (no line, no shadow).
 */
export function Door({
  title,
  who,
  lead,
  children,
  foot,
  className,
  autoFocus = true,
}: {
  title: string;
  who?: string;
  lead?: ComponentChildren;
  children?: ComponentChildren;
  foot?: ComponentChildren;
  className?: string;
  autoFocus?: boolean;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const panelMarkRef = useRef<HTMLDivElement>(null);
  const [markBroken, setMarkBroken] = useState(false);
  useEffect(() => {
    if (!autoFocus) return;
    headingRef.current?.focus({ preventScroll: true });
    document.title = `${title} – avioos`;
  }, [title, autoFocus]);
  useLayoutEffect(() => {
    const el = panelMarkRef.current;
    if (!el) return;
    const url = `url("${flatMark}")`;
    el.style.setProperty("-webkit-mask-image", url);
    el.style.setProperty("mask-image", url);
  }, []);
  return (
    <main class={className ? `door ${className}` : "door"}>
      <section class="door-form">
        <div class="door-card">
          {markBroken ? null : <img src={flatMark} alt="" class="door-mark" onError={() => setMarkBroken(true)} />}
          <h1 class="door-title" tabIndex={-1} ref={headingRef}>
            {title}
          </h1>
          {who ? <p class="door-who">{who}</p> : null}
          {lead ? <p class="door-lead">{lead}</p> : null}
          <div class="door-body">{children}</div>
          {foot ? <div class="door-foot">{foot}</div> : null}
        </div>
      </section>
      <div class="door-panel" aria-hidden="true">
        <div class="door-panel-mark" ref={panelMarkRef} />
      </div>
    </main>
  );
}

/**
 * OW10: a terminal command shown in `--mono`, selected whole on click, with a quiet Copy control
 * that says "Copied" and selects the text when the clipboard is refused.
 */
export function Command({ text }: { text: string }) {
  const codeRef = useRef<HTMLElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const selectWhole = () => {
    const el = codeRef.current;
    if (!el || typeof window === "undefined") return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };

  const copy = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 2000);
        return;
      }
    } catch {
      // Clipboard refused: select the text so the person can press Cmd/Ctrl+C.
    }
    selectWhole();
  };

  return (
    <div class="door-command">
      <code class="door-command-text" ref={codeRef} onClick={selectWhole}>
        {text}
      </code>
      <Button kind="quiet" onClick={() => void copy()}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}
