// SH8, SH9, SH11: permanent iframe host outside Preact's children.
// Every opening gets its own `<iframe>`; no `<iframe>` element is ever moved in the DOM,
// `load` is attached and `src` set before `appendChild`, a second `load` tears the frame
// down and leaves it, editing frames stay hidden for 1 second when left so a last draft
// gets out, and at most one spare frame is kept warm for a verified built-in app (never
// created while `document.hidden` is true).

import { go } from "./address";
import { api, currentGuard } from "./api";
import { clearWikiLinkFrame, handleSupersedesPress, handleWikiLinkPress, handleWikiLinksWanted, markWikiLinkFrameDelivered, startWikiLinksForFrame } from "./frame-wiki-links";
import { RETIRE_MS } from "./opening-load";
import { onPanesChanged } from "./panes";
import { prefsLoaded, setShowProperties, showProperties } from "./prefs";
import { classifyChunkFailure, registerStaleBuildHooks, updateReloadNeeded } from "./stale-build";
import { openFindTag } from "./find-tag-open";
import { asking, editFrameActive, finding, frameLeft, hasSpare, me, opened, registerFrameHooks, type App, type Opened, type OpenMode } from "./state";
import { asWords } from "./wording";

/** Hidden retiring grace window for editing frames so a last blur draft can flush. */
export { RETIRE_MS };
/** Maximum `show-properties` messages accepted from a single opening (FL19). */
export const SHOW_PROPERTIES_CAP = 20;
/** Maximum `tag-press` messages accepted from a single opening (GR8). */
export const TAG_PRESS_CAP = 200;

const FRAME_TAG_FORBIDDEN_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]|[\u{E0000}-\u{E007F}]/u;
const FRAME_TAG_COMBINING_RE = /\p{M}/u;
const frameTagUtf8 = new TextEncoder();

/** Validates a tag sent from a built-in Markdown reader iframe before opening Search. */
export function validateFrameTag(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 1024 || !raw.isWellFormed() || FRAME_TAG_FORBIDDEN_RE.test(raw)) return null;
  let cleaned = raw.trim();
  if (cleaned.startsWith("#")) cleaned = cleaned.slice(1).trim();
  if (cleaned === "") return null;
  const display = cleaned.normalize("NFC");
  if (display === "" || FRAME_TAG_FORBIDDEN_RE.test(display)) return null;
  let runMarks = 0;
  let totalMarks = 0;
  for (const ch of display) {
    if (FRAME_TAG_COMBINING_RE.test(ch)) {
      runMarks++;
      totalMarks++;
      if (runMarks > 30 || totalMarks > 64) return null;
    } else {
      runMarks = 0;
    }
  }
  const len = frameTagUtf8.encode(display).byteLength;
  if (len < 1 || len > 64) return null;
  return display;
}

interface FrameEntry {
  frame: string;
  appId: string;
  appVersion: string;
  entryId?: string;
  atomId?: string;
  atomType?: string;
  builtin: boolean;
  mode?: OpenMode;
  state: "spare" | "shown" | "retiring";
  el: HTMLIFrameElement;
  loads: number;
  readyPort: MessagePort | null;
  delivered: boolean;
  pendingProps: Record<string, unknown> | null;
  retireTimer: ReturnType<typeof setTimeout> | null;
  showPropCount: number;
  tagPressCount: number;
}

let shown: FrameEntry | null = null;
let spare: FrameEntry | null = null;
let retiring: FrameEntry | null = null;

function syncEditFrameActive(): void {
  editFrameActive.value = shown?.mode === "edit" || retiring?.mode === "edit";
}

function setShown(next: FrameEntry | null): void {
  shown = next;
  syncEditFrameActive();
}

function setRetiring(next: FrameEntry | null): void {
  retiring = next;
  syncEditFrameActive();
}
let targetBox: HTMLElement | null = null;
let boxObserver: ResizeObserver | null = null;
let hostObserver: ResizeObserver | null = null;
let spareSeq = 0;
let listenersWired = false;
let pendingFocusAtomId: string | null = null;
let pendingFocusOrigin: Element | null = null;
let flushSeq = 0;

function clearPendingFocusRequest(): void {
  pendingFocusAtomId = null;
  pendingFocusOrigin = null;
}

/** Clears any pending edit-mode focus handover when its opening ends without opening in edit mode (F2). */
export function clearPendingFocusEditFrame(): void {
  clearPendingFocusRequest();
}

function adoptPendingEditOrigin(el: Element): void {
  if (pendingFocusAtomId !== null) pendingFocusOrigin = el;
}
const pendingFlushes = new Map<number, (result: { ok: boolean; reason?: "too_large" }) => void>();
const everMounted = new Set<string>();

function cancelPendingFlushes(): void {
  const active = [...pendingFlushes.values()];
  pendingFlushes.clear();
  for (const finish of active) finish({ ok: false });
}

/** SH22, SH11: flushes any pending draft in a verified built-in edit frame before a user-confirmed Reload. */
async function flushShownDraftForReload(): Promise<{ ok: boolean; reason?: "too_large" }> {
  if (shown === null || !shown.builtin || shown.mode !== "edit" || !shown.delivered || shown.el.contentWindow === null) {
    return { ok: true };
  }
  const id = ++flushSeq;
  return await new Promise<{ ok: boolean; reason?: "too_large" }>(resolve => {
    const timer = setTimeout(() => {
      pendingFlushes.delete(id);
      resolve({ ok: false });
    }, 3_000);
    pendingFlushes.set(id, result => {
      clearTimeout(timer);
      resolve(result);
    });
    try {
      shown!.el.contentWindow!.postMessage({ atom: "flush-draft", id }, "*");
    } catch {
      clearTimeout(timer);
      pendingFlushes.delete(id);
      resolve({ ok: false });
    }
  });
}

registerStaleBuildHooks({ flushDraft: flushShownDraftForReload });

/** Requests focus on the edit iframe once `atomId` opens in edit mode (e.g. right after New file). */
export function requestFocusEditFrame(atomId: string, origin?: Element | null): void {
  pendingFocusAtomId = atomId;
  pendingFocusOrigin = origin !== undefined ? origin : (typeof document !== "undefined" ? document.activeElement : null);
}

function ensureHost(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>(".main > .frame-host");
}

function closePort(port: MessagePort | null): void {
  if (port === null) return;
  try {
    port.close();
  } catch {}
}

/** SH10: notifies the server that a frame was left so its token ends in 10 s (or unused spare is removed). Retries once on failure in the same session. */
export function leaveFrame(frame: string): void {
  const g = currentGuard();
  if (g === null) return;
  const send = () => api("/api/v1/apps/leave", { method: "POST", body: { frame }, keepalive: true });
  void send().then(
    res => {
      if (!res.ok && res.status !== 401 && currentGuard() === g) {
        void send().then(undefined, () => undefined);
      }
    },
    () => {
      if (currentGuard() === g) {
        void send().then(undefined, () => undefined);
      }
    },
  );
}

function isTextEntry(el: Element | null): boolean {
  if (el === null) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return type !== "button" && type !== "submit" && type !== "reset" && type !== "checkbox" && type !== "radio";
  }
  return (el as HTMLElement).isContentEditable === true;
}

function isShellFocusIdle(el: HTMLIFrameElement, origin: Element | null): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (isTextEntry(active)) return false;
  return (
    active === null ||
    active === document.body ||
    active === document.documentElement ||
    active === el ||
    (origin !== null && active === origin)
  );
}

function deliverProps(entry: FrameEntry, port: MessagePort, props: Record<string, unknown>): void {
  entry.delivered = true;
  entry.readyPort = null;
  entry.pendingProps = null;
  const atomId = (props.atom as { id?: string } | undefined)?.id ?? null;
  if (atomId !== null) entry.atomId = atomId;
  // Non-built-in apps keep a single focus try on receipt; verified built-ins hand over once on `editor-ready`.
  const shouldFocusExternal =
    !entry.builtin &&
    entry === shown &&
    entry.mode === "edit" &&
    pendingFocusAtomId !== null &&
    entry.atomId === pendingFocusAtomId;
  // SH11: close the shell's end once the frame page confirms receipt.
  port.onmessage = () => {
    closePort(port);
    if (shouldFocusExternal && shown === entry && entry.atomId === pendingFocusAtomId && entry.el.isConnected) {
      const origin = pendingFocusOrigin;
      clearPendingFocusRequest();
      if (isShellFocusIdle(entry.el, origin)) {
        entry.el.focus({ preventScroll: true });
        if (document.activeElement === entry.el) {
          entry.el.contentWindow?.focus();
        }
      }
    }
  };
  port.postMessage(props);
  if (entry === shown && entry.builtin && entry.mode === "read" && entry.atomType === "atom.file.markdown") {
    markWikiLinkFrameDelivered(entry.frame);
  }
}

function syncGeometry(target: FrameEntry | null = shown): void {
  if (target === null || targetBox === null) return;
  const host = ensureHost();
  if (host === null) return;
  const boxRect = targetBox.getBoundingClientRect();
  const hostRect = host.getBoundingClientRect();
  let height = boxRect.height;
  // On mobile browsers where the software keyboard overlays the layout viewport without
  // shrinking `100vh`, clamp the editing frame to the live visual viewport so the editor's
  // scroll area ends above the keyboard and the active caret stays visible.
  if (target.mode === "edit" && typeof window !== "undefined" && window.visualViewport != null) {
    const vv = window.visualViewport;
    const clamped = Math.max(0, Math.min(boxRect.bottom, vv.offsetTop + vv.height) - boxRect.top);
    if (clamped < height) height = clamped;
  }
  target.el.style.top = `${boxRect.top - hostRect.top}px`;
  target.el.style.left = `${boxRect.left - hostRect.left}px`;
  target.el.style.width = `${boxRect.width}px`;
  target.el.style.height = `${height}px`;
}

function applyState(entry: FrameEntry): void {
  entry.el.dataset.frameState = entry.state;
  entry.el.style.visibility = "";
  if (entry.state === "shown") {
    entry.el.className = "app-frame";
    entry.el.inert = false;
    entry.el.removeAttribute("aria-hidden");
    entry.el.removeAttribute("tabindex");
    syncGeometry(entry);
    // Flush iframe geometry synchronously so responsive media queries inside an adopted spare
    // read the live viewport width before props are delivered.
    void entry.el.offsetWidth;
  } else {
    entry.el.className = entry.state === "spare" ? "app-frame-spare" : "app-frame-retiring";
    if (typeof document !== "undefined" && document.activeElement === entry.el) {
      entry.el.blur();
    }
    entry.el.inert = true;
    entry.el.setAttribute("aria-hidden", "true");
    entry.el.tabIndex = -1;
    entry.el.style.top = "";
    entry.el.style.left = "";
    entry.el.style.width = "";
    entry.el.style.height = "";
  }
}

function destroyEntry(entry: FrameEntry, sendLeave: boolean): void {
  clearWikiLinkFrame(entry.frame);
  if (entry.retireTimer !== null) {
    clearTimeout(entry.retireTimer);
    entry.retireTimer = null;
  }
  closePort(entry.readyPort);
  entry.readyPort = null;
  entry.pendingProps = null;
  entry.el.remove();
  if (sendLeave) leaveFrame(entry.frame);
}

function setSpare(next: FrameEntry | null): void {
  spare = next;
  hasSpare.value = next !== null;
}

/** SH8, SH11: second load inside a frame tears it down immediately, leaves its token, and notifies the shell. */
function handleSecondLoad(entry: FrameEntry): void {
  clearWikiLinkFrame(entry.frame);
  const wasShown = shown === entry;
  if (shown === entry) setShown(null);
  if (wasShown) clearPendingFocusRequest();
  if (spare === entry) setSpare(null);
  if (retiring === entry) setRetiring(null);
  destroyEntry(entry, true);
  if (wasShown) {
    frameLeft.value = entry.frame;
  }
}

function findByWindow(source: MessageEventSource | null): FrameEntry | null {
  if (source === null) return null;
  if (shown !== null && shown.el.contentWindow === source) return shown;
  if (spare !== null && spare.el.contentWindow === source) return spare;
  if (retiring !== null && retiring.el.contentWindow === source) return retiring;
  return null;
}

function onWindowMessage(event: MessageEvent): void {
  if (event.origin !== "null") return;
  const entry = findByWindow(event.source);
  if (entry === null) return;
  // SH11, SH22: only the active verified built-in frame may report a lazy chunk failure or answer pre-reload flush-draft.
  if (event.data?.atom === "chunk-failed") {
    if (entry === shown && entry.builtin) {
      void classifyChunkFailure().then(kind => {
        if (kind === "updated") updateReloadNeeded.value = true;
      });
    }
    return;
  }
  if (event.data?.atom === "flush-draft-result" && typeof event.data.id === "number") {
    if (entry !== shown || !entry.builtin) return;
    const resolver = pendingFlushes.get(event.data.id);
    if (resolver !== undefined) {
      pendingFlushes.delete(event.data.id);
      const reason = event.data.reason === "too_large" ? "too_large" : undefined;
      resolver({
        ok: event.data.ok === true,
        ...(reason !== undefined ? { reason } : {}),
      });
    }
    return;
  }
  if (event.data?.atom === "editor-ready") {
    if (
      entry === shown &&
      entry.builtin &&
      entry.mode === "edit" &&
      pendingFocusAtomId !== null &&
      entry.atomId === pendingFocusAtomId
    ) {
      const origin = pendingFocusOrigin;
      clearPendingFocusRequest();
      if (entry.el.isConnected && isShellFocusIdle(entry.el, origin)) {
        entry.el.focus({ preventScroll: true });
        if (document.activeElement === entry.el) {
          try {
            entry.el.contentWindow?.postMessage({ atom: "focus-editor" }, "*");
          } catch {
            // ignore cross-frame post failure
          }
        }
      }
    }
    return;
  }
  if (event.data?.atom === "show-properties") {
    if (
      entry === shown &&
      entry.builtin &&
      entry.delivered &&
      entry.loads === 1 &&
      entry.mode === "read" &&
      entry.atomType === "atom.file.markdown" &&
      (event.data.on === true || event.data.on === false) &&
      entry.showPropCount < SHOW_PROPERTIES_CAP
    ) {
      entry.showPropCount++;
      setShowProperties(event.data.on);
    }
    return;
  }
  if (event.data?.atom === "wiki-links-wanted") {
    if (
      entry === shown &&
      entry.builtin &&
      entry.delivered &&
      entry.loads === 1 &&
      entry.mode === "read" &&
      entry.atomType === "atom.file.markdown"
    ) {
      void handleWikiLinksWanted(entry.frame);
    }
    return;
  }
  if (event.data?.atom === "wiki-link-press") {
    if (
      entry === shown &&
      entry.builtin &&
      entry.delivered &&
      entry.loads === 1 &&
      entry.mode === "read" &&
      entry.atomType === "atom.file.markdown"
    ) {
      void handleWikiLinkPress(entry.frame, event.data.key, event.data.name);
    }
    return;
  }
  if (event.data?.atom === "supersedes-press") {
    if (
      entry === shown &&
      entry.builtin &&
      entry.delivered &&
      entry.loads === 1 &&
      entry.mode === "read" &&
      entry.atomType === "atom.file.markdown"
    ) {
      handleSupersedesPress(entry.frame, event.data.key);
    }
    return;
  }
  if (event.data?.atom === "tag-press") {
    if (
      entry === shown &&
      entry.builtin &&
      entry.delivered &&
      entry.loads === 1 &&
      entry.mode === "read" &&
      entry.atomType === "atom.file.markdown" &&
      entry.tagPressCount < TAG_PRESS_CAP
    ) {
      entry.tagPressCount++;
      const tag = validateFrameTag(event.data.tag);
      if (tag !== null) {
        openFindTag(tag, null, focusShownTag);
      }
    }
    return;
  }
  if (event.data?.atom !== "frame" || event.ports.length !== 1) return;
  const port = event.ports[0]!;
  if (entry.state === "retiring") {
    closePort(port);
    return;
  }
  if (entry.delivered || entry.readyPort !== null) {
    // SH8, SH11: a second ready handshake from the same frame never receives props and tears it down immediately.
    closePort(port);
    handleSecondLoad(entry);
    return;
  }
  if (entry.pendingProps !== null) {
    deliverProps(entry, port, entry.pendingProps);
  } else {
    // Spare frame finished loading before adoption; hold the port until `open` adopts this exact URL.
    entry.readyPort = port;
  }
}

function wireListeners(): void {
  if (listenersWired || typeof window === "undefined") return;
  listenersWired = true;
  window.addEventListener("message", onWindowMessage);
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    onShellPageHide();
  });
  window.addEventListener("resize", () => syncGeometry());
  window.visualViewport?.addEventListener("resize", () => syncGeometry());
  window.visualViewport?.addEventListener("scroll", () => syncGeometry());
  onPanesChanged(() => syncGeometry());
}

function createIframeEntry(
  host: HTMLElement,
  init: {
    frame: string;
    appId: string;
    appVersion: string;
    entryId?: string;
    atomId?: string;
    atomType?: string;
    builtin: boolean;
    mode?: OpenMode;
    state: "spare" | "shown";
    title: string;
    pendingProps: Record<string, unknown> | null;
  },
): FrameEntry {
  const el = document.createElement("iframe");
  el.setAttribute("sandbox", "allow-scripts allow-downloads");
  el.referrerPolicy = "no-referrer";
  el.title = init.title;
  const entry: FrameEntry = {
    frame: init.frame,
    appId: init.appId,
    appVersion: init.appVersion,
    entryId: init.entryId,
    atomId: init.atomId,
    atomType: init.atomType,
    builtin: init.builtin,
    mode: init.mode,
    state: init.state,
    el,
    loads: 0,
    readyPort: null,
    delivered: false,
    pendingProps: init.pendingProps,
    retireTimer: null,
    showPropCount: 0,
    tagPressCount: 0,
  };
  applyState(entry);
  // SH8: attach load listener, set src, THEN appendChild (no spurious about:blank load).
  el.addEventListener("load", () => {
    entry.loads++;
    if (entry.loads > 1) {
      handleSecondLoad(entry);
    }
  });
  el.src = init.frame;
  host.appendChild(el);
  return entry;
}

function retireOrRemoveShown(immediate: boolean): void {
  if (shown === null) return;
  const prev = shown;
  clearWikiLinkFrame(prev.frame);
  setShown(null);
  if (!immediate && prev.mode === "edit") {
    // At most one retiring frame at a time: finish any earlier retiring frame first.
    if (retiring !== null) {
      const old = retiring;
      setRetiring(null);
      destroyEntry(old, true);
    }
    prev.state = "retiring";
    // Blur the retiring edit frame explicitly so pending drafts flush immediately even when left via touch/shortcut.
    prev.el.blur();
    applyState(prev);
    setRetiring(prev);
    prev.retireTimer = setTimeout(() => {
      if (retiring === prev) setRetiring(null);
      destroyEntry(prev, true);
    }, RETIRE_MS);
  } else {
    destroyEntry(prev, true);
  }
}

/** Returns the ready spare frame URL for `appId`, if one stands and has not navigated. */
export function spareUrlFor(appId: string): string | null {
  if (spare === null || spare.state !== "spare" || spare.appId !== appId || spare.loads > 1) return null;
  return spare.frame;
}

/** Discards the held spare frame (closing any held port, removing the iframe, and notifying `leave`). */
export function discardSpare(): void {
  spareSeq++;
  if (spare === null) return;
  const old = spare;
  setSpare(null);
  destroyEntry(old, true);
}

/**
 * SH9: warms at most one spare frame for a verified built-in app.
 * Never makes a new spare while `document.hidden === true`, and never discards an existing spare on hide.
 */
export async function warmSpare(app: App): Promise<void> {
  if (app.builtin !== true) return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (spare !== null && spare.appId === app.id && spare.appVersion === app.version && spare.loads <= 1) return;
  const who = me.value?.id ?? null;
  if (who === null) return;
  const host = ensureHost();
  if (host === null) return;
  wireListeners();
  const seq = ++spareSeq;
  const res = await api<{ frame: string; ends: string }>(`/api/v1/apps/${encodeURIComponent(app.id)}/spare`, { method: "POST" });
  if (!res.ok || res.data === null || typeof res.data.frame !== "string") return;
  if (seq !== spareSeq || me.value?.id !== who) {
    leaveFrame(res.data.frame);
    return;
  }
  const currentHost = ensureHost();
  if (currentHost === null) {
    leaveFrame(res.data.frame);
    return;
  }
  if (spare !== null) {
    const old = spare;
    setSpare(null);
    destroyEntry(old, true);
  }
  setSpare(
    createIframeEntry(currentHost, {
      frame: res.data.frame,
      appId: app.id,
      appVersion: app.version,
      entryId: app.entry,
      builtin: true,
      state: "spare",
      title: asWords(app.name),
      pendingProps: null,
    }),
  );
}

/** Mounts or updates the currently opened app inside the permanent `.frame-host` (never moving any `<iframe>`). */
export function mountOpened(open: Opened, box: HTMLElement | null): void {
  wireListeners();
  const host = ensureHost();
  if (host === null) return;

  if (targetBox !== box) {
    boxObserver?.disconnect();
    boxObserver = null;
    targetBox = box;
    if (box !== null && typeof ResizeObserver !== "undefined") {
      boxObserver = new ResizeObserver(() => syncGeometry());
      boxObserver.observe(box);
    }
  }
  if (hostObserver === null && typeof ResizeObserver !== "undefined") {
    hostObserver = new ResizeObserver(() => syncGeometry());
    hostObserver.observe(host);
  }

  if (pendingFocusAtomId !== null && (open.atom.id !== pendingFocusAtomId || open.mode !== "edit")) {
    clearPendingFocusRequest();
  }

  const title = `${asWords(open.app.name)}: ${open.atom.name}`;
  if (shown !== null && shown.frame === open.frame) {
    // LV7: live metadata update (e.g. atom renamed) keeps the exact same frame without reloading.
    shown.el.title = title;
    applyState(shown);
    return;
  }

  frameLeft.value = null;
  retireOrRemoveShown(false);
  if (everMounted.size > 64) everMounted.clear();
  everMounted.add(open.frame);

  const isBuiltin = open.builtin === true;
  const passShowProps = isBuiltin && open.mode === "read" && open.atom.type === "atom.file.markdown" && prefsLoaded.value;
  const props: Record<string, unknown> = {
    atom: { id: open.atom.id, type: open.atom.type },
    ...(open.mode !== undefined ? { mode: open.mode } : {}),
    ...(isBuiltin && open.initialCaret !== undefined ? { initialCaret: open.initialCaret } : {}),
    ...(passShowProps ? { show: { properties: showProperties.value } } : {}),
    ...(isBuiltin && open.mode === "read" && open.can_edit === true ? { canEdit: true } : {}),
    token: open.token,
    api: location.origin,
  };

  const trackWikiLinks = isBuiltin && open.mode === "read" && open.atom.type === "atom.file.markdown";
  const bindWikiLinks = (frame: string): void => {
    if (!trackWikiLinks) {
      clearWikiLinkFrame();
      return;
    }
    startWikiLinksForFrame({
      frame,
      atomId: open.atom.id,
      parentId: open.atom.parent_id,
      postState: state => {
        if (shown !== null && shown.frame === frame && shown.builtin && shown.delivered && shown.loads === 1) {
          try {
            shown.el.contentWindow?.postMessage({ atom: "wiki-links", resolved: state.resolved, supersedesResolved: state.supersedesResolved, complete: state.complete }, "*");
          } catch {
            // ignore cross-frame post failure
          }
        }
      },
      onOpen: target => go({ place: "atoms", id: target.id }),
    });
  };

  // SH8, SH9: adopt the spare in place (zero DOM move) ONLY when answered `frame === spare.frame`.
  if (spare !== null && spare.frame === open.frame && spare.loads <= 1) {
    const adopted = spare;
    setSpare(null);
    adopted.state = "shown";
    adopted.atomId = open.atom.id;
    adopted.atomType = open.atom.type;
    adopted.builtin = isBuiltin;
    adopted.mode = open.mode;
    adopted.showPropCount = 0;
    adopted.tagPressCount = 0;
    adopted.el.title = title;
    setShown(adopted);
    applyState(adopted);
    bindWikiLinks(adopted.frame);
    if (adopted.readyPort !== null) {
      deliverProps(adopted, adopted.readyPort, props);
    } else {
      adopted.pendingProps = props;
    }
  } else {
    // If we held a spare for this app that the server did not adopt (stale/evicted), discard it.
    if (spare !== null && spare.appId === open.app.id) {
      discardSpare();
    }
    setShown(
      createIframeEntry(host, {
        frame: open.frame,
        appId: open.app.id,
        appVersion: open.app.version,
        entryId: open.app.entry,
        atomId: open.atom.id,
        atomType: open.atom.type,
        builtin: isBuiltin,
        mode: open.mode,
        state: "shown",
        title,
        pendingProps: props,
      }),
    );
    bindWikiLinks(open.frame);
  }

  // Warm the next spare for verified built-in apps so the next open is instant.
  if (open.app.builtin === true) {
    void warmSpare(open.app);
  }
}

function shouldKeepEditFocusForConsent(): boolean {
  return asking.value?.mode === "edit" && (shown === null || shown.mode !== "edit");
}

/** Detaches an unmounting `AppView` box; if no opening remains, retires or removes the shown frame. */
export function detachBox(box: HTMLElement): void {
  if (targetBox === box) {
    boxObserver?.disconnect();
    boxObserver = null;
    targetBox = null;
  }
  if (opened.value === null) {
    if (!shouldKeepEditFocusForConsent()) clearPendingFocusRequest();
    retireOrRemoveShown(false);
  }
}

/** SH8, SH10: retires or removes any shown frame when `opened` is cleared regardless of Preact unmount order. */
export function retireShown(): void {
  clearPendingFocusRequest();
  retireOrRemoveShown(false);
}

/** UX11: hides the shown frame without ending it while another atom's waiting sign is shown. */
export function setShownHidden(hidden: boolean): void {
  if (shown === null) return;
  if (hidden || (opened.value !== null && !opened.value.embedded && opened.value.frame !== shown.frame)) {
    if (typeof document !== "undefined" && document.activeElement === shown.el) {
      shown.el.blur();
    }
    shown.el.style.visibility = "hidden";
    shown.el.inert = true;
    shown.el.setAttribute("aria-hidden", "true");
    shown.el.tabIndex = -1;
  } else {
    applyState(shown);
  }
}

/** SH8, SH10: ensures every frame that ends is retired or left, including frames whose view never mounted. */
export function endDrawnFrame(frame: string, reason: "closed" | "replaced"): void {
  const mounted = shown?.frame === frame || retiring?.frame === frame || everMounted.has(frame);
  if (reason === "closed") {
    if (!shouldKeepEditFocusForConsent()) clearPendingFocusRequest();
    retireOrRemoveShown(false);
  }
  if (!mounted) {
    if (spare !== null && spare.frame === frame) discardSpare();
    else leaveFrame(frame);
  }
}

/** SH8, SH16, LV7: immediately removes the shown frame (and retiring frame unless `keepRetiringEdit` preserves an edit frame's grace second). */
export function closeShownImmediate(keepRetiringEdit = false): void {
  cancelPendingFlushes();
  clearPendingFocusRequest();
  const revokedAppId = shown?.appId ?? null;
  if (shown !== null) {
    retireOrRemoveShown(true);
  }
  if (retiring !== null && !(keepRetiringEdit && retiring.mode === "edit")) {
    const r = retiring;
    setRetiring(null);
    destroyEntry(r, true);
  }
  if (revokedAppId !== null && spare !== null && spare.appId === revokedAppId) {
    discardSpare();
  }
}

/** SH9, SH16: discards any held spare or retiring frame whose app was revoked, version-changed, or superseded. */
export function syncSpareWithApps(listed: readonly App[]): void {
  if (retiring !== null) {
    const retiringMatch = listed.find(a => a.id === retiring!.appId);
    if (retiringMatch === undefined || retiringMatch.version !== retiring.appVersion) {
      const r = retiring;
      setRetiring(null);
      destroyEntry(r, true);
    }
  }
  if (spare === null) return;
  const match = listed.find(a => a.id === spare!.appId);
  const superseded = spare.entryId !== undefined && listed.some(a => a.entry === spare!.entryId && a.id !== spare!.appId);
  if (match === undefined || match.version !== spare.appVersion || superseded) {
    discardSpare();
  }
}

function detachEntryForPageHide(entry: FrameEntry): void {
  if (entry.retireTimer !== null) {
    clearTimeout(entry.retireTimer);
    entry.retireTimer = null;
  }
  closePort(entry.readyPort);
  entry.readyPort = null;
  entry.pendingProps = null;
  // SH8, FL15: keep editing iframes attached during tab pagehide so the browser dispatches
  // each child iframe's own `pagehide` and its keepalive draft flush can go out before teardown.
  if (entry.mode !== "edit") {
    entry.el.remove();
  }
  leaveFrame(entry.frame);
}

/** Releases frames on real tab pagehide without cutting off an active edit frame's own pagehide draft flush. */
function onShellPageHide(): void {
  clearWikiLinkFrame();
  spareSeq++;
  clearPendingFocusRequest();
  if (shown !== null) {
    const s = shown;
    setShown(null);
    detachEntryForPageHide(s);
  }
  if (retiring !== null) {
    const r = retiring;
    setRetiring(null);
    detachEntryForPageHide(r);
  }
  if (spare !== null) {
    const sp = spare;
    setSpare(null);
    destroyEntry(sp, true);
  }
  boxObserver?.disconnect();
  boxObserver = null;
  hostObserver?.disconnect();
  hostObserver = null;
  targetBox = null;
  frameLeft.value = null;
  everMounted.clear();
}

/** Immediately tears down every frame (shown, retiring, spare) on sign-out or user switch. */
export function teardownFramesSync(): void {
  clearWikiLinkFrame();
  cancelPendingFlushes();
  spareSeq++;
  clearPendingFocusRequest();
  if (shown !== null) {
    const s = shown;
    setShown(null);
    destroyEntry(s, true);
  }
  if (retiring !== null) {
    const r = retiring;
    setRetiring(null);
    destroyEntry(r, true);
  }
  if (spare !== null) {
    const sp = spare;
    setSpare(null);
    destroyEntry(sp, true);
  }
  boxObserver?.disconnect();
  boxObserver = null;
  hostObserver?.disconnect();
  hostObserver = null;
  targetBox = null;
  frameLeft.value = null;
  everMounted.clear();
}

/** Returns keyboard focus to the last pressed wiki-link button inside the active built-in Markdown reader frame. */
export function focusShownWikiLink(): void {
  if (typeof document === "undefined") return;
  if (document.querySelector("dialog[open]") !== null) return;
  if (finding.value || asking.value !== null) return;
  if (
    shown === null ||
    !shown.builtin ||
    !shown.delivered ||
    shown.loads !== 1 ||
    shown.mode !== "read" ||
    shown.atomType !== "atom.file.markdown" ||
    !shown.el.isConnected
  ) {
    return;
  }
  shown.el.focus({ preventScroll: true });
  if (document.activeElement === shown.el) {
    try {
      shown.el.contentWindow?.postMessage({ atom: "wiki-link-focus" }, "*");
    } catch {
      // ignore cross-frame post failure
    }
  }
}

/** Returns keyboard focus to the last pressed tag chip button inside the active built-in Markdown reader frame. */
export function focusShownTag(): void {
  if (typeof document === "undefined") return;
  if (document.querySelector("dialog[open]") !== null) return;
  if (finding.value || asking.value !== null) return;
  if (
    shown === null ||
    !shown.builtin ||
    !shown.delivered ||
    shown.loads !== 1 ||
    shown.mode !== "read" ||
    shown.atomType !== "atom.file.markdown" ||
    !shown.el.isConnected
  ) {
    return;
  }
  shown.el.focus({ preventScroll: true });
  if (document.activeElement === shown.el) {
    try {
      shown.el.contentWindow?.postMessage({ atom: "tag-focus" }, "*");
    } catch {
      // ignore cross-frame post failure
    }
  }
}

/** Nudges scroll offset inside the active Markdown reader when a Read-mode strip appears above it. */
export function compensateShownReadScroll(delta: number): void {
  if (!Number.isFinite(delta) || delta <= 0 || delta > 200) return;
  if (
    shown === null ||
    !shown.builtin ||
    !shown.delivered ||
    shown.loads !== 1 ||
    shown.mode !== "read" ||
    shown.atomType !== "atom.file.markdown" ||
    !shown.el.isConnected
  ) {
    return;
  }
  syncGeometry(shown);
  try {
    shown.el.contentWindow?.postMessage({ atom: "compensate-scroll", delta }, "*");
  } catch {
    // ignore cross-frame post failure
  }
}

registerFrameHooks({
  teardown: teardownFramesSync,
  closeShownImmediate,
  syncSpare: syncSpareWithApps,
  hasPendingEditFocus: () => pendingFocusAtomId !== null,
  adoptPendingEditOrigin,
});
