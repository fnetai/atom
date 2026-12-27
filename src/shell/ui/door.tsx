// OW10: `Door` and `Command` — one shared component for signing in, welcome, recovery,
// expired links, not-set-up, and approving a program.

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import mark from "../../../assets/atom-mark.svg";
import { Button } from "./components";

/**
 * OW10: the mark, a title that takes focus, at most two short sentences under it in `--soft`,
 * one main control, and quiet secondary controls below.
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
  useEffect(() => {
    if (!autoFocus) return;
    headingRef.current?.focus({ preventScroll: true });
    document.title = `${title} – avioos`;
  }, [title, autoFocus]);
  return (
    <main class={className ? `door ${className}` : "door"}>
      <div class="door-card">
        <img src={mark} alt="" class="door-mark" />
        <h1 class="door-title" tabIndex={-1} ref={headingRef}>
          {title}
        </h1>
        {who ? <p class="door-who">{who}</p> : null}
        {lead ? <p class="door-lead">{lead}</p> : null}
        <div class="door-body">{children}</div>
        {foot ? <div class="door-foot">{foot}</div> : null}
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
