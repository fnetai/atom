// SC2, LV7, SH4: non-Home route loaders (Waiting detail, Sites, Atoms) and live step-up helpers,
// loaded lazily on demand so Home's entry chunk stays well under SH4's 150 KiB budget.

import { addressOf, syncDocumentTitle, _nav, type Step, type View } from "./address";
import { api } from "./api";
import { activeAsk, activeAskGone, asksList, loadAsks } from "./asks";
import { firstLevel, levels, mineOnly } from "./first-level";
import { chunkFailureMessage, classifyChunkFailure } from "./stale-build";
import { isFolder, isProtectedFolder } from "./kinds";
import { focusViewTitle } from "./live";
import { atomsWide } from "./ui/layout";
import { activity, activityTitle, asking, atomsBin, atomsOpen, cancelOpeningsIfLoaded, changedWhileReading, chosenAtom, chosenId, closeShownFrameImmediate, gatewayId, inspecting, looking, me, notice, notifyDrawnClosedIfLoaded, opened, seeking, site, way, type AtomSeen } from "./state";
import { ASK_LINK_GONE, LINK_GONE, said } from "./words";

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

/** AS5, AS13, AS14: deep link to `/waiting/<id>` past page 1 (or cold open). */
export async function showWaitingDetail(
  id: string,
  now: number,
  who: string | null,
  first: boolean,
  finish: (skipFocus: boolean) => void,
  opts?: {
    loader?: () => Promise<typeof import("./asks-more")>;
    classify?: typeof classifyChunkFailure;
  },
): Promise<void> {
  activeAsk.value = null;
  activeAskGone.value = false;
  seeking.value = true;
  let asksMore: typeof import("./asks-more");
  try {
    asksMore = await (opts?.loader ? opts.loader() : import("./asks-more"));
  } catch {
    if (!_nav.isCurrent(now) || me.value === null || me.value.id !== who) return;
    _nav.clearPendingFocus();
    seeking.value = false;
    const kind = await (opts?.classify ? opts.classify() : classifyChunkFailure());
    if (!_nav.isCurrent(now) || me.value === null || me.value.id !== who) return;
    if (kind !== "signed_out") {
      notice.value = { text: kind === "updated" ? chunkFailureMessage(kind) : said("network.failed"), tone: "failure" };
    }
    finish(first);
    return;
  }
  if (!_nav.isCurrent(now) || me.value === null || me.value.id !== who) return;
  const found = await asksMore.fetchAskById(id);
  if (!_nav.isCurrent(now) || me.value === null || me.value.id !== who) return;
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
    history.replaceState({ pos }, "", "/waiting");
    const step = _nav.syncCurrent();
    _nav.recordTrail(step.pos ?? pos, "/waiting", step);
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
    if (!_nav.isCurrent(now) || me.value === null || me.value.id !== who) return;
    _nav.clearPendingFocus();
    seeking.value = false;
    if (found === "unreachable" || found === null) {
      site.value = null;
      if (found === null) history.replaceState({ pos: _nav.position() }, "", "/sites");
      notice.value = found === null ? { text: LINK_GONE, tone: "info" } : { text: said("network.failed"), tone: "failure" };
      finish(first);
      return;
    }
    site.value = found;
  }
  finish(first);
}

/** UX9, SC1, SC2: loads Atoms' first level and/or the way to an atom for `/atoms`, `/atoms/bin`, and `/atoms/<id>`. */
export async function showAtoms(view: { place: "atoms"; id: string | null; bin?: boolean }, step: Step, now: number, who: string | null, first: boolean, finish: (skipFocus: boolean) => void): Promise<void> {
  if (view.bin === true) {
    atomsBin.value = true;
    way.value = [];
    chosenId.value = null;
    chosenAtom.value = null;
    atomsOpen.value = false;
    if (levels.value === null) {
      seeking.value = true;
      await firstLevel();
      if (!_nav.isCurrent(now) || me.value?.id !== who) return;
      _nav.clearPendingFocus();
      seeking.value = false;
    }
    if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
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
    if (!_nav.isCurrent(now) || me.value?.id !== who) return;
    _nav.clearPendingFocus();
    seeking.value = false;
    if (got === "unreachable") {
      way.value = [];
      notice.value = { text: said("network.failed"), tone: "failure" };
      finish(first);
      return;
    }
  }
  if (addressOf(view) !== location.pathname) history.replaceState(history.state, "", addressOf(view));
  if (view.id === null) {
    // My Atoms alone: `/atoms` is what is in it.
    way.value = mineOnly.value ? [levels.value!.mine!] : [];
    const nextChosen = typeof step.chosen === "string" ? step.chosen : null;
    chosenId.value = nextChosen;
    if (chosenAtom.value?.id !== nextChosen) chosenAtom.value = null;
    atomsOpen.value = step.open === true;
    finish(first);
    return;
  }
  const id = view.id;
  let found: AtomSeen[] | null = null;
  const known = way.value.findIndex(atom => atom.id === id);
  if (known !== -1) found = way.value.slice(0, known + 1);
  else {
    seeking.value = true;
    const loaded = await (early ?? wayTo(id));
    // A later showing (another click, back again), or another who signed in, is the one drawn.
    if (!_nav.isCurrent(now) || me.value?.id !== who) return;
    _nav.clearPendingFocus();
    seeking.value = false;
    if (loaded === "unreachable" || loaded === null) {
      // The first level, saying so: where it is My Atoms alone, what is in it (UX9).
      way.value = loaded === null && mineOnly.value ? [levels.value!.mine!] : [];
      chosenId.value = null;
      chosenAtom.value = null;
      atomsOpen.value = false;
      inspecting.value = false;
      looking.value = false;
      if (loaded === null) history.replaceState({ pos: _nav.position() }, "", "/atoms");
      notice.value = loaded === null ? { text: LINK_GONE, tone: "info" } : { text: said("network.failed"), tone: "failure" };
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
  if (directFileLink) {
    // SC1: a direct link to a file opens it for reading with its parent folder as the place, so Back leads to the folder.
    way.value = found.length > 1 ? found.slice(0, -1) : found;
    chosenId.value = target.id;
    chosenAtom.value = target;
    atomsOpen.value = true;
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
  seeking.value = false;
  finish(first);
  if (step.app !== undefined) {
    try {
      const m = await import("./opening");
      if (_nav.isCurrent(now) && me.value?.id === who) await m.reopen(step.app, target, () => _nav.isCurrent(now));
    } catch {
      if (_nav.isCurrent(now) && me.value?.id === who) notice.value = { text: said("network.failed"), tone: "failure" };
    }
  }
}

/**
 * LV7: steps up cleanly when the viewed atom or host disappears or loses access, without leaving
 * the gone entry, any skipped dead ancestors, or any overlay over it behind in Back history.
 */
export function stepUpFromGone(target: View, gone: string | readonly string[], message: string, nextWay?: AtomSeen[]): void {
  const targetAddress = addressOf(target);
  const goneSet = new Set(typeof gone === "string" ? [gone] : gone);
  const nowPos = _nav.nowPos();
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
    if (entry.path === targetAddress && !entry.stepped) {
      delta = nowPos - p;
    }
    break;
  }
  inspecting.value = false;
  looking.value = false;
  closeShownFrameImmediate();
  opened.value = null;
  notifyDrawnClosedIfLoaded();
  changedWhileReading.value = null;
  if (asking.value !== null) {
    asking.value = null;
    cancelOpeningsIfLoaded();
  }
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
    history.go(-delta);
    return;
  }
  if (goneSteps > 0) {
    // Step back to the earliest consecutive gone entry and replace it with `targetAddress` on popstate
    // so neither the gone atom/ancestor nor any overlay over it remains one step behind in Back history.
    _nav.setPendingReplace({ target, message, nextWay });
    _nav.setSuppressNextMove(true);
    history.go(-goneSteps);
    return;
  }
  if (target.place === "atoms" && nextWay === undefined) {
    way.value = target.id === null && mineOnly.value && levels.value?.mine ? [levels.value.mine] : [];
  }
  history.replaceState({ pos: nowPos }, "", targetAddress);
  const step = _nav.syncCurrent();
  _nav.recordTrail(nowPos, targetAddress, step);
  notice.value = { text: message, tone: "info" };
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
  if (now.app !== undefined && prev !== undefined && prev.path === atomAddress && !prev.stepped) {
    _nav.setPendingLiveNotice(message);
    _nav.setSuppressNextMove(true);
    history.back();
    return;
  }
  const clean: Step = { ...now };
  delete clean.app;
  history.replaceState(clean, "", atomAddress);
  const step = _nav.syncCurrent();
  _nav.recordTrail(nowPos, atomAddress, step);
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
  if (now.inside === true && prev !== undefined && prev.path === atomAddress && !prev.stepped) {
    // UX18, LV7: suppress stack slide transition on a live update.
    _nav.setSuppressNextMove(true);
    history.back();
    return;
  }
  const clean: Step = { ...now };
  delete clean.inside;
  history.replaceState(clean, "", atomAddress);
  const step = _nav.syncCurrent();
  _nav.recordTrail(nowPos, atomAddress, step);
}
