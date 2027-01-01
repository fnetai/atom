// SC2, LV7, SH4: non-Home route loaders (Waiting detail, Sites, Atoms) and live step-up helpers,
// loaded lazily on demand so Home's entry chunk stays well under SH4's 150 KiB budget.

import { batch } from "@preact/signals";
import { addressOf, go, loadChunk, syncDocumentTitle, writeStep, _nav, type Step, type View } from "./address";
import { api } from "./api";
import { activeAsk, activeAskGone, asksList, loadAsks } from "./asks";
import { firstLevel, levels, mineOnly } from "./first-level";
import { focusedAtomOn, focusInside, focusOn, setFocus, type FocusPair } from "./focus";
import { waitingTitle } from "./held-title";
import { isFolder, isProtectedFolder } from "./kinds";
import { focusViewTitle } from "./live";
import { atomsView, ensurePrefs, prefsLoaded } from "./prefs";
import { atomsWide } from "./ui/layout";
import { nameOrUntitled, plainShown } from "../shared/shown";
import { activity, activityTitle, asking, atomsBin, atomsOpen, cancelOpeningsIfLoaded, changedWhileReading, chosenAtom, chosenId, closeShownFrameImmediate, currentVisit, gatewayId, inspecting, looking, me, nameHooks, notice, notifyDrawnClosedIfLoaded, opened, pendingOpenMode, place, seeking, settingsEntry, site, vaultSecret, way, youAgent, youAgentTitle, youEntry, type AtomSeen, type SettingsEntryId, type YouEntryId } from "./state";
import { ASK_LINK_GONE, FOCUS_GONE, LEFT_FOCUS, LINK_GONE, said } from "./words";

const YOU_ENTRY_TITLES: Record<YouEntryId, string> = {
  account: "Who you are",
  sessions: "Where you are signed in",
  agents: "Who works for you",
  shares: "What you share, and with whom",
};

const SETTINGS_ENTRY_TITLES: Record<SettingsEntryId, string> = {
  updates: "Updates",
  meaning: "Search by meaning",
  notifications: "Notifications",
  apps: "Apps",
  storage: "Storage",
  advanced: "Advanced",
};

/** Truncates plain-text `say` cleanly for `document.title` (AS11). */
function titleSay(say: string): string {
  const clean = say.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").trim();
  const chars = [...clean];
  return chars.length <= 60 ? clean : `${chars.slice(0, 59).join("")}…`;
}

/** Computes `document.title` for the current view (loaded lazily from `address.ts` so Home stays lean, SH4). */
export function titleOf(): string {
  const atomName = (a: AtomSeen) => plainShown(nameHooks.nameOf?.(a) ?? (me.value?.directory === a.id ? "My Atoms" : nameOrUntitled(a.name)));
  const last = way.value.at(-1);
  const showingChosenFile =
    chosenAtom.value !== null &&
    (atomsOpen.value || (atomsWide.value && atomsView.value === "explorer" && !isFolder(chosenAtom.value)));
  const name =
    place.value === "home"
      ? "Home"
      : place.value === "waiting"
        ? activeAsk.value !== null
          ? titleSay(waitingTitle(activeAsk.value, me.value?.directory))
          : "Waiting"
        : place.value === "activity"
          ? activity.value.id !== null && activityTitle.value !== null
            ? activityTitle.value
            : activity.value.tab === "triggers"
              ? "Triggers – Activity"
              : activity.value.tab === "agents"
                ? "Agents – Activity"
                : activity.value.tab === "processes"
                  ? "Processes – Activity"
                  : "Activity"
          : place.value === "vault"
            ? vaultSecret.value !== null
              ? `${titleSay(vaultSecret.value)} – Vault`
              : "Vault"
            : place.value === "you"
              ? youAgent.value !== null && youAgentTitle.value !== null
                ? `${titleSay(youAgentTitle.value)} – You`
                : youEntry.value !== null
                  ? `${YOU_ENTRY_TITLES[youEntry.value]} – You`
                  : "You"
              : place.value === "settings"
                ? settingsEntry.value !== null
                  ? `${SETTINGS_ENTRY_TITLES[settingsEntry.value]} – Settings`
                  : "Settings"
                : place.value === "sites"
                  ? (site.value?.name !== undefined ? plainShown(site.value.name) : "Sites")
                  : atomsBin.value
                    ? "Bin"
                    : showingChosenFile
                      ? atomName(chosenAtom.value!)
                      : last === undefined
                        ? "Atoms"
                        : atomName(last);
  const fa = place.value === "atoms" && !atomsBin.value ? focusedAtomOn(way.value) : null;
  const fn = fa ? atomName(fa) : null;
  const full = fn && fa && (showingChosenFile || (last && last.id !== fa.id)) ? `${name} – ${fn}` : (fn ?? name);
  return `${full} – avioos`;
}

/**
 * SC4, SC5: a host under `gateway` that the one who signed in may get; null where none is there,
 * it is not a host under `gateway`, or it may not be seen; "unreachable" where Atom was not.
 */
async function siteTo(id: string): Promise<AtomSeen | null | "unreachable"> {
  const [root, atom] = await Promise.all([api<AtomSeen>("/api/v1/urn/gateway"), api<AtomSeen & { parent_id: string | null }>(`/api/v1/atoms/${encodeURIComponent(id)}`)]);
  if (root.status === 0 || atom.status === 0) return "unreachable";
  if (root.ok && root.data !== null) gatewayId.value = root.data.id;
  if (!root.ok || root.data === null || !atom.ok || atom.data === null) return null;
  if (atom.data.parent_id !== root.data.id) return null;
  return atom.data;
}

/**
 * The way to an atom, from a root down, or from one's own directory for an atom in it (UX9:
 * what is above it is neither drawn nor asked): the atom asked first, for its path, then each
 * above it, together. Null where one is not there or not to be seen; "unreachable" where Atom
 * was not.
 */
export async function wayTo(id: string, passive = false): Promise<AtomSeen[] | null | "unreachable"> {
  const opts = passive ? { passive: true } : {};
  const atom = await api<AtomSeen & { path: string[] }>(`/api/v1/atoms/${encodeURIComponent(id)}`, opts);
  // LV6: passive refreshes treat only 404/403 as gone; transient 429/401/5xx/0 leave the view untouched.
  if (atom.status === 0 || atom.status >= 500 || (passive && atom.status !== 404 && atom.status !== 403 && !atom.ok)) return "unreachable";
  if (!atom.ok || atom.data === null) return null;
  const own = me.value?.directory ?? null;
  const from = own === null ? 0 : Math.max(0, atom.data.path.indexOf(own));
  const above = await Promise.all(atom.data.path.slice(from, -1).map(each => api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(each)}`, opts)));
  if (above.some(one => one.status === 0 || one.status >= 500 || (passive && one.status !== 404 && one.status !== 403 && !one.ok))) return "unreachable";
  if (above.some(one => !one.ok || one.data === null)) return null;
  return [...above.map(one => one.data!), atom.data];
}

/** Returns true when navigation `now` is still active and owned by `who`. */
const isCurrentNav = (now: number, who: string | null): boolean => _nav.isCurrent(now) && me.value?.id === who;

/** AS5, AS13, AS14: deep link to `/waiting/<id>` past page 1 (or cold open). */
export async function showWaitingDetail(
  id: string,
  now: number,
  who: string | null,
  first: boolean,
  finish: (skipFocus: boolean) => void,
  opts?: {
    loader?: () => Promise<typeof import("./asks-more")>;
    classify?: typeof import("./stale-build").classifyChunkFailure;
  },
): Promise<void> {
  activeAsk.value = null;
  activeAskGone.value = false;
  const asksMore = await loadChunk(
    opts?.loader ?? (() => import("./asks-more")),
    now,
    who,
    first,
    finish,
    { onFail: () => _nav.clearPendingFocus(), classify: opts?.classify },
  );
  if (asksMore === null) return;
  const found = await asksMore.fetchAskById(id);
  if (!isCurrentNav(now, who)) return;
  _nav.clearPendingFocus();
  seeking.value = false;
  if (found === "unreachable") {
    // AS14, SC2: keep `/waiting/<id>` URL when Atom is unreachable so "Try again" retries the link.
    notice.value = { text: said("network.failed"), tone: "failure" };
    finish(first);
    return;
  }
  if (found === null) {
    // AS14, SC2: stale deep link replaces URL with `/waiting`, clears any draft, and shows one calm info banner.
    asksMore.clearAskDraftsForRun(id);
    const pos = _nav.position();
    writeStep("replace", "/waiting", { pos });
    if (asksList.value === null) void loadAsks();
    notice.value = { text: ASK_LINK_GONE, tone: "info" };
    finish(first);
    return;
  }
  activeAsk.value = found;
  activeAskGone.value = false;
  finish(first);
}

/** SC4, SC5: loads a host under `gateway` for `/sites/<id>`. */
export async function showSiteDetail(id: string, now: number, who: string | null, first: boolean, finish: (skipFocus: boolean) => void): Promise<void> {
  if (site.value?.id !== id) {
    seeking.value = true;
    const found = await siteTo(id);
    if (!isCurrentNav(now, who)) return;
    _nav.clearPendingFocus();
    seeking.value = false;
    if (found === "unreachable" || found === null) {
      site.value = null;
      if (found === null) writeStep("replace", "/sites", { pos: _nav.position() });
      notice.value = found === null ? { text: LINK_GONE, tone: "info" } : { text: said("network.failed"), tone: "failure" };
      finish(first);
      return;
    }
    site.value = found;
  }
  finish(first);
}

/** Closes any drawn frame and cancels pending openings when a reopen target cannot be loaded. */
function closeStaleFrame(): void {
  cancelOpeningsIfLoaded();
  closeShownFrameImmediate(true);
  opened.value = null;
  notifyDrawnClosedIfLoaded();
  changedWhileReading.value = null;
}

/** Single ending rule for Focus when an Atoms way is known: hold if the focused folder is on it, else end Focus. */
export function reconcileFocusForWay(atomsWay: readonly AtomSeen[], opts?: { silentNotice?: boolean; targetFocus?: FocusPair | null }): void {
  const target = opts?.targetFocus !== undefined ? (opts.targetFocus ? { id: opts.targetFocus[0], who: opts.targetFocus[1] } : null) : focusOn.value;
  if (target === null) {
    setFocus(null);
    return;
  }
  if (atomsWay.some(a => a.id === target.id)) {
    setFocus([target.id, target.who]);
    return;
  }
  const endedId = target.id;
  const endedWho = target.who;
  const returnTo = focusInside.current?.id === endedId ? focusInside.current.place : null;
  const prev = _nav.trail.get(_nav.nowPos() - 1);
  const canBack = prev !== undefined && prev.focus === endedId && prev.path.startsWith("/atoms") && prev.path !== "/atoms/bin";
  setFocus(null);
  writeStep("replace", location.pathname, { ..._nav.stepOf(history.state), focus: null }, location.pathname + location.search + location.hash);
  if (!opts?.silentNotice) {
    notice.value = {
      text: LEFT_FOCUS,
      tone: "info",
      action: {
        label: "Go back",
        onClick: () => {
          const visit = currentVisit();
          void (async () => {
            let useReturn = returnTo !== null && returnTo.id === endedId;
            if (returnTo !== null && returnTo.id !== endedId) {
              const check = await wayTo(returnTo.id);
              if (me.value?.id !== endedWho || currentVisit() !== visit) return;
              useReturn = Array.isArray(check) && check.some(a => a.id === endedId);
            }
            const backTo = useReturn && returnTo !== null ? returnTo : { id: endedId };
            const backPath = addressOf({ place: "atoms", id: backTo.id });
            if (canBack && prev.path === backPath) {
              history.back();
            } else {
              go(
                { place: "atoms", id: backTo.id },
                {
                  ...(useReturn && returnTo?.chosen !== undefined ? { chosen: returnTo.chosen } : {}),
                  ...(useReturn && returnTo?.open !== undefined ? { open: returnTo.open } : {}),
                  focus: [endedId, endedWho],
                },
              );
            }
          })();
        },
      },
    };
  }
}

let openingMod: typeof import("./opening") | null = null;

/** UX9, SC1, SC2: loads Atoms' first level and/or the way to an atom for `/atoms`, `/atoms/bin`, and `/atoms/<id>`. */
export async function showAtoms(view: { place: "atoms"; id: string | null; bin?: boolean }, step: Step, now: number, who: string | null, first: boolean, finish: (skipFocus: boolean) => void, targetFocus?: FocusPair | null): Promise<void> {
  const alive = () => isCurrentNav(now, who);
  if (step.app === undefined) openingMod?.cancelReopen();
  if (view.bin === true) {
    atomsBin.value = true;
    way.value = [];
    chosenId.value = null;
    chosenAtom.value = null;
    atomsOpen.value = false;
    if (levels.value === null) {
      seeking.value = true;
      await firstLevel();
      if (!alive()) return;
      _nav.clearPendingFocus();
      seeking.value = false;
    }
    const target = addressOf(view);
    if (target !== location.pathname) writeStep("replace", target, _nav.stepOf(history.state));
    finish(first);
    return;
  }
  atomsBin.value = false;
  // UX9: Atoms' first level, asked anew where it is shown, and once before an atom of it; the way
  // to that atom asked with it, not after it (UX5).
  let early: Promise<AtomSeen[] | null | "unreachable"> | undefined;
  if (view.id === null || levels.value === null) {
    seeking.value = true;
    if (view.id !== null && way.value.every(atom => atom.id !== view.id)) early = wayTo(view.id);
    const got = await firstLevel();
    if (!alive()) return;
    _nav.clearPendingFocus();
    seeking.value = false;
    if (got === "unreachable") {
      if (opened.value !== null && opened.value.atom.id !== view.id) closeStaleFrame();
      way.value = [];
      notice.value = { text: said("network.failed"), tone: "failure" };
      finish(first);
      return;
    }
  }
  const canonical = addressOf(view);
  if (canonical !== location.pathname) writeStep("replace", canonical, _nav.stepOf(history.state));
  if (view.id === null) {
    // My Atoms alone: `/atoms` is what is in it.
    batch(() => {
      seeking.value = false;
      way.value = mineOnly.value ? [levels.value!.mine!] : [];
      const nextChosen = typeof step.chosen === "string" ? step.chosen : null;
      chosenId.value = nextChosen;
      if (chosenAtom.value?.id !== nextChosen) chosenAtom.value = null;
      atomsOpen.value = step.open === true;
      reconcileFocusForWay(way.value, { targetFocus });
    });
    finish(first);
    return;
  }
  const id = view.id;
  let found: AtomSeen[] | null = null;
  const known = way.value.findIndex(atom => atom.id === id);
  if (known !== -1 && (step.app === undefined || (opened.value !== null && opened.value.embedded !== true && opened.value.app.id === step.app && opened.value.atom.id === id))) {
    found = way.value.slice(0, known + 1);
  }
  else {
    seeking.value = true;
    const loaded = await (early ?? wayTo(id));
    // A later showing (another click, back again), or another who signed in, is the one drawn.
    if (!alive()) return;
    _nav.clearPendingFocus();
    if (loaded === "unreachable" || loaded === null) {
      let nextWay: AtomSeen[] = [];
      let nextPath: string | null = null;
      let nextNotice: { text: string; tone: "info" | "failure" } = { text: said("network.failed"), tone: "failure" };
      let clearFocus = false;
      const active = targetFocus !== undefined ? (targetFocus ? { id: targetFocus[0], who: targetFocus[1] } : null) : focusOn.value;
      if (loaded === null && active !== null && view.id !== active.id) {
        const fallback = await wayTo(active.id);
        if (!alive()) return;
        if (fallback === "unreachable") {
          nextWay = [];
          nextNotice = { text: said("network.failed"), tone: "failure" };
        } else if (fallback !== null) {
          nextWay = fallback;
          nextPath = addressOf({ place: "atoms", id: active.id });
          nextNotice = { text: LINK_GONE, tone: "info" };
        } else {
          nextWay = mineOnly.value ? [levels.value!.mine!] : [];
          nextPath = "/atoms";
          clearFocus = !nextWay.some(a => a.id === active.id);
          nextNotice = { text: clearFocus ? FOCUS_GONE : LINK_GONE, tone: "info" };
        }
      } else if (loaded === null) {
        nextWay = mineOnly.value ? [levels.value!.mine!] : [];
        nextPath = "/atoms";
        clearFocus = active !== null && !nextWay.some(a => a.id === active.id);
        nextNotice = { text: clearFocus ? FOCUS_GONE : LINK_GONE, tone: "info" };
      }
      seeking.value = false;
      pendingOpenMode.value = null;
      if (loaded === null || (opened.value !== null && opened.value.atom.id !== id)) closeStaleFrame();
      // The first level, saying so: where it is My Atoms alone, what is in it (UX9).
      batch(() => {
        way.value = nextWay;
        chosenId.value = null;
        chosenAtom.value = null;
        atomsOpen.value = false;
        inspecting.value = false;
        looking.value = false;
        if (nextPath !== null) {
          if (clearFocus) {
            setFocus(null);
            writeStep("replace", nextPath, { pos: _nav.position(), focus: null });
          } else {
            writeStep("replace", nextPath, { pos: _nav.position() });
            reconcileFocusForWay(nextWay, { targetFocus: active ? [active.id, active.who] : targetFocus, silentNotice: true });
          }
        }
        notice.value = nextNotice;
      });
      finish(first);
      return;
    }
    found = loaded;
  }
  const target = found.at(-1)!;
  const targetParent = found.at(-2);
  const directFileLink =
    !isFolder(target) &&
    !isProtectedFolder(target, targetParent) &&
    step.about !== true &&
    step.inside !== true &&
    step.app === undefined;
  const desktopFileAbout =
    atomsWide.value &&
    !isFolder(target) &&
    !isProtectedFolder(target, targetParent) &&
    step.about === true &&
    step.inside !== true &&
    step.app === undefined;
  const desktopFileReopen =
    !isFolder(target) &&
    !isProtectedFolder(target, targetParent) &&
    step.app !== undefined;
  if (directFileLink && atomsWide.value && !prefsLoaded.value) {
    await ensurePrefs();
    if (!alive()) return;
  }
  batch(() => {
    if (directFileLink) {
      // SC1: a direct link to a file opens it with its parent folder as the place.
      // With Explorer chosen on desktop/tablet, it opens inside Explorer with its tree;
      // List, Columns, Tiles, and Phone use the Open surface.
      way.value = found.length > 1 ? found.slice(0, -1) : found;
      chosenId.value = target.id;
      chosenAtom.value = target;
      atomsOpen.value = !(atomsWide.value && atomsView.value === "explorer");
    } else if (desktopFileAbout) {
      // Part 6a: opening a file's Info on desktop/tablet selects it in its parent folder with Info panel open.
      way.value = found.length > 1 ? found.slice(0, -1) : found;
      chosenId.value = target.id;
      chosenAtom.value = target;
      atomsOpen.value = false;
    } else if (desktopFileReopen) {
      // UX11: keep the file chosen in its parent folder while reopening its app step so the
      // drawn frame and pane remain intact until the new frame actually opens.
      way.value = found.length > 1 ? found.slice(0, -1) : found;
      chosenId.value = target.id;
      chosenAtom.value = target;
      atomsOpen.value = step.open === true || !atomsWide.value;
    } else {
      way.value = found;
      const nextChosen = typeof step.chosen === "string" ? step.chosen : null;
      chosenId.value = nextChosen;
      if (chosenAtom.value?.id !== nextChosen) chosenAtom.value = null;
      atomsOpen.value = step.open === true;
    }
    reconcileFocusForWay(found, { targetFocus });
  });
  if (step.app !== undefined) {
    try {
      const m = (openingMod ??= await import("./opening"));
      if (alive()) m.reopen(step.app, target, () => _nav.isCurrent(now));
    } catch {
      if (alive()) notice.value = { text: said("network.failed"), tone: "failure" };
    }
    if (!alive()) return;
  }
  seeking.value = false;
  finish(first);
}

/**
 * LV7: steps up cleanly when the viewed atom or host disappears or loses access, without leaving
 * the gone entry, any skipped dead ancestors, or any overlay over it behind in Back history.
 */
export function stepUpFromGone(
  target: View,
  gone: string | readonly string[],
  message: string,
  nextWay?: AtomSeen[],
  opts?: { clearFocus?: boolean },
): void {
  const targetAddress = addressOf(target);
  const goneSet = new Set(typeof gone === "string" ? [gone] : gone);
  const nowPos = _nav.nowPos();
  const clearFocus = opts?.clearFocus === true;
  const curFocus = clearFocus ? null : (_nav.stepOf(history.state).focus?.[0] ?? null);
  // Walk back over consecutive gone entries to see if we arrived straight from `targetAddress`,
  // or how many consecutive gone entries lie directly behind the current position.
  let delta = 0;
  let goneSteps = 0;
  for (let p = nowPos - 1; p >= 0; p--) {
    const entry = _nav.trail.get(p);
    if (!entry) break;
    if (goneSet.has(entry.path)) {
      goneSteps++;
      continue;
    }
    if (entry.path === targetAddress && !entry.stepped && entry.focus === curFocus) {
      delta = nowPos - p;
    }
    break;
  }
  inspecting.value = false;
  looking.value = false;
  closeStaleFrame();
  asking.value = null;
  if (target.place === "sites") {
    site.value = null;
  } else if (target.place === "activity") {
    activity.value = { tab: target.tab, id: target.id };
    activityTitle.value = null;
  } else if (target.place === "atoms") {
    chosenId.value = null;
    chosenAtom.value = null;
    atomsOpen.value = false;
    if (nextWay !== undefined) way.value = nextWay;
  }
  if (delta > 0) {
    _nav.setPendingLiveNotice(message);
    _nav.setSuppressNextMove(true);
    _nav.setStepPopPending(true);
    history.go(-delta);
    return;
  }
  if (goneSteps > 0) {
    // Step back to the earliest consecutive gone entry and replace it with `targetAddress` on popstate
    // so neither the gone atom/ancestor nor any overlay over it remains one step behind in Back history.
    _nav.setPendingReplace({ target, message, nextWay, ...(clearFocus ? { focus: null } : {}) });
    _nav.setSuppressNextMove(true);
    _nav.setStepPopPending(true);
    history.go(-goneSteps);
    return;
  }
  if (target.place === "atoms" && nextWay === undefined) {
    way.value = target.id === null && mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
  }
  writeStep("replace", targetAddress, { pos: nowPos, ...(clearFocus ? { focus: null } : {}) });
  if (notice.value?.text !== message || notice.value.tone !== "info" || notice.value.action !== undefined) {
    notice.value = { text: message, tone: "info" };
  }
  syncDocumentTitle();
  focusViewTitle();
}

/**
 * LV7, SH16: closes an open app whose app was revoked or no longer opens its atom, returning to
 * the atom's view without leaving the app step behind in Back history.
 */
export function leaveRevokedApp(atom: AtomSeen, message: string): void {
  const atomAddress = addressOf({ place: "atoms", id: atom.id });
  const now = _nav.stepOf(history.state);
  const nowPos = _nav.nowPos();
  const prev = _nav.trail.get(nowPos - 1);
  closeShownFrameImmediate();
  opened.value = null;
  notifyDrawnClosedIfLoaded();
  inspecting.value = false;
  looking.value = false;
  if (now.app !== undefined && prev !== undefined && prev.path === atomAddress && !prev.stepped && prev.focus === (now.focus?.[0] ?? null)) {
    _nav.setPendingLiveNotice(message);
    _nav.setSuppressNextMove(true);
    history.back();
    return;
  }
  const clean: Step = { ...now };
  delete clean.app;
  writeStep("replace", atomAddress, clean);
  notice.value = { text: message, tone: "info" };
  syncDocumentTitle();
  focusViewTitle();
}

/** LV7: leaves a stack document's `{ inside: true }` list calmly to its inspector when its last child is removed. */
export function leaveEmptyDocumentList(atom: AtomSeen): void {
  const atomAddress = addressOf({ place: "atoms", id: atom.id });
  const now = _nav.stepOf(history.state);
  const nowPos = _nav.nowPos();
  const prev = _nav.trail.get(nowPos - 1);
  looking.value = false;
  if (now.inside === true && prev !== undefined && prev.path === atomAddress && !prev.stepped && prev.focus === (now.focus?.[0] ?? null)) {
    // UX18, LV7: suppress stack slide transition on a live update.
    _nav.setSuppressNextMove(true);
    history.back();
    return;
  }
  const clean: Step = { ...now };
  delete clean.inside;
  writeStep("replace", atomAddress, clean);
}

/** Ends Focus calmly when a focused folder is gone or unreadable (for example, `first_in` returned 404). */
export function endFocusGone(): void {
  if (focusOn.value === null) return;
  setFocus(null);
  writeStep("replace", location.pathname, { ..._nav.stepOf(history.state), focus: null });
  notice.value = { text: FOCUS_GONE, tone: "info" };
  syncDocumentTitle();
}
