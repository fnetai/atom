// Part 6a: Settings — shared List-Detail with Updates, Notifications (where supported),
// Apps, Storage, and Advanced. Only "For this avioos" is marked; "for you" is the usual case.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go, replacePath, replaceView, syncDocumentTitle, up } from "../address";
import { visibleChars } from "../../shared/shown";
import { announce, asShown, plainShown } from "../announce";
import { api } from "../api";
import { AGENT_WORDS } from "../agent-words";
import { signOutIfSessionEnded } from "../session-end";
import { chosenApp, me, notice, settingsEntry, type SettingsEntryId } from "../state";
import { Banner, Button, Section, Waiting } from "../ui/components";
import { Empty } from "../ui/empty-view";
import { Toggle } from "../ui/form-controls";
import { AppIcon, BellIcon, KeyIcon, MeaningIcon, StorageIcon, UpdateIcon } from "../ui/icons";
import { loadMeaningStatus, meaningStateLine, meaningStatus } from "../meaning-data";
import { sideBar } from "../ui/layout";
import { FRESHNESS_NOTICE_TEXT, retrySystemUpdate, useSystemUpdateState } from "../update-data";
import { useUpdateSheetOpener } from "./update-sheet-load";
import { locale } from "../when";
import { asWords } from "../wording";
import { said } from "../words";
import { ListDetail, type ListDetailEntry } from "../ui/list-detail";
import { ensureCss } from "../ui/css";
import { lazyPart } from "../lazy-part";
import meaningSettingsCss from "./meaning-settings.css" with { type: "file" };
import settingsCss from "./settings.css" with { type: "file" };
import { RemoveKeySheet } from "./remove-key-sheet";

const MeaningDetail = lazyPart<{ isAdmin: boolean }>({
  load: () => import("./meaning-settings").then(m => m.MeaningDetail),
  styles: [meaningSettingsCss],
});

/** SH4: loads Settings CSS alongside the lazy view chunk (zero FOUC, keeps compiled Home <= 150 KiB). */
export async function readySettings(): Promise<typeof Settings> {
  await ensureCss(settingsCss);
  return Settings;
}

interface NotificationStatus {
  supported: boolean;
  enabled?: boolean;
  permission?: "allowed" | "not_asked" | "denied";
}

interface ListedApp {
  id: string;
  entry: string;
  name: string;
  scope: string;
  version: string;
  opens: string[];
  grants: string[];
  builtin: boolean;
  icon: string | null;
}

interface AppChoice {
  type: string;
  app: string;
}

interface AppConsent {
  app: string;
  place: string | null;
  grants: string[];
  at: string;
}

interface BinUsage {
  entries: number;
  bytes: number;
  max_entries: number;
  max_bytes: number;
}

interface DraftSummary {
  atom_id: string;
  name: string | null;
  app: string;
  at: string;
  size: number;
  in_bin: boolean;
}

interface KeyItem {
  id: string;
  name: string;
  permissions: string[];
  atoms: string[] | null;
  ends: string;
  made?: string | null;
}

type LoadState<T> = { status: "loading" | "loaded" | "failed"; data: T | null };

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib < 10 ? kib.toFixed(1) : Math.round(kib)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib < 10 ? mib.toFixed(1) : Math.round(mib)} MiB`;
  const gib = mib / 1024;
  return `${gib.toFixed(1)} GiB`;
}

function opensTypeWord(type: string): string {
  switch (type) {
    case "atom.file.markdown":
      return "notes";
    case "atom.file.text":
      return "plain text";
    case "atom.file.json":
      return "JSON";
    case "atom.file.yaml":
      return "YAML";
    case "atom.file.code":
      return "code";
    case "atom.file.csv":
      return "tables";
    case "atom.file.image":
      return "images";
    case "atom.file.pdf":
      return "PDFs";
    case "atom.file.html":
      return "web pages";
    case "atom.file":
      return "files";
    case "atom.folder":
      return "folders";
    default:
      return type.startsWith("atom.file.") ? asShown(type.slice(10)) : asShown(type);
  }
}

function joinAnd(items: readonly string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function opensWords(opens: readonly string[]): string {
  if (opens.length === 0) return "atoms";
  const words = [...new Set(opens.map(opensTypeWord))];
  return joinAnd(words);
}

/** Natural-English capability sentence for apps and keys (e.g. "May read and change your atoms." or "May read 1 place you chose."). */
function permissionsSentence(
  perms: readonly string[],
  emptyFallback = "May read the atom you open.",
  atoms: readonly string[] | null = null,
): string {
  const atomTarget =
    atoms !== null && atoms.length > 0 ? (atoms.length === 1 ? "1 place you chose" : `${atoms.length} places you chose`) : "your atoms";
  if (perms.length === 0) return emptyFallback;
  const set = new Set(perms);
  const atomVerbs: string[] = [];
  if (set.has("atom.get") || set.has("atom.list")) atomVerbs.push("read");
  if (set.has("atom.create") || set.has("atom.edit")) atomVerbs.push("change");
  if (set.has("atom.delete")) atomVerbs.push("delete");
  if (set.has("atom.share")) atomVerbs.push("share");

  const clauses: string[] = [];
  if (atomVerbs.length > 0) clauses.push(`${joinAnd(atomVerbs)} ${atomTarget}`);

  const sysVerbs: string[] = [];
  if (set.has("system.get") || set.has("system.list")) sysVerbs.push("read");
  if (set.has("system.edit") || set.has("system.delete")) sysVerbs.push("change");
  if (sysVerbs.length > 0) clauses.push(`${joinAnd(sysVerbs)} system settings`);

  if (set.has("flow.run")) clauses.push("run flows");
  if (set.has("address.open")) clauses.push("open addresses");
  if (set.has("app.grant")) clauses.push("manage apps");

  for (const p of set) {
    if (
      p === "atom.get" ||
      p === "atom.list" ||
      p === "atom.create" ||
      p === "atom.edit" ||
      p === "atom.delete" ||
      p === "atom.share" ||
      p === "system.get" ||
      p === "system.list" ||
      p === "system.edit" ||
      p === "system.delete" ||
      p === "flow.run" ||
      p === "address.open" ||
      p === "app.grant"
    ) {
      continue;
    }
    clauses.push(`use ${asShown(p)}`);
  }

  if (clauses.length === 0) return emptyFallback;
  return `May ${joinAnd(clauses)}.`;
}

function letterOf(name: string): string {
  const vis = visibleChars(name);
  if (vis === "") return "?";
  const first = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(vis)][0]?.segment ?? "?";
  return first.toLocaleUpperCase("en");
}

function AppTile({ app }: { app: ListedApp }) {
  const [failed, setFailed] = useState(false);
  if (app.icon && !failed) {
    return (
      <span class="settings-app-tile" aria-hidden="true">
        <img src={app.icon} alt="" onError={() => setFailed(true)} />
      </span>
    );
  }
  return (
    <span class="settings-app-tile" aria-hidden="true">
      {letterOf(asWords(app.name))}
    </span>
  );
}

export function Settings() {
  const wide = sideBar.value;
  const selected = settingsEntry.value;
  const user = me.value;
  const isAdmin = user?.admin === true;
  const noticeVal = notice.value;
  const mountedRef = useRef(true);

  const updateState = useSystemUpdateState(true);
  const updateSheet = useUpdateSheetOpener(selected);
  const meaningSnap = meaningStatus.value;

  const [notifState, setNotifState] = useState<LoadState<NotificationStatus>>({ status: "loading", data: null });
  const [notifBusy, setNotifBusy] = useState(false);
  const [notifError, setNotifError] = useState("");

  const [appsState, setAppsState] = useState<LoadState<{ apps: ListedApp[]; chosen: AppChoice[]; consents: AppConsent[] }>>({
    status: "loading",
    data: null,
  });
  const [revokingAppId, setRevokingAppId] = useState<string | null>(null);
  const [appErr, setAppErr] = useState("");

  const [storageState, setStorageState] = useState<LoadState<{ usage: BinUsage; drafts: DraftSummary[] }>>({
    status: "loading",
    data: null,
  });

  const [keysState, setKeysState] = useState<LoadState<KeyItem[]>>({ status: "loading", data: null });
  const [removingKey, setRemovingKey] = useState<KeyItem | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadNotifications = useCallback(async () => {
    const who = me.value?.id;
    if (!who) return;
    const res = await api<NotificationStatus & { error?: string }>("/api/v1/system/notifications", { passive: true });
    if (!mountedRef.current || me.value?.id !== who) return;
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (res.ok && res.data) {
      setNotifState({ status: "loaded", data: res.data });
      if (res.data.permission === "allowed" || res.data.permission === "denied") {
        setNotifError("");
      }
    } else {
      setNotifState({ status: "failed", data: null });
    }
  }, []);

  const loadApps = useCallback(async () => {
    const who = me.value?.id;
    if (!who) return;
    setAppsState(prev => (prev.status === "loaded" ? prev : { status: "loading", data: null }));
    const [allRes, mineRes] = await Promise.all([
      api<{ apps: ListedApp[]; error?: string }>("/api/v1/apps", { passive: true }),
      api<{ chosen: AppChoice[]; consents: AppConsent[]; error?: string }>("/api/v1/me/apps", { passive: true }),
    ]);
    if (!mountedRef.current || me.value?.id !== who) return;
    if (allRes.status === 401 || mineRes.status === 401) {
      await signOutIfSessionEnded(allRes.data?.error ?? mineRes.data?.error);
      return;
    }
    if (allRes.ok && allRes.data && mineRes.ok && mineRes.data) {
      setAppsState({
        status: "loaded",
        data: { apps: allRes.data.apps, chosen: mineRes.data.chosen, consents: mineRes.data.consents },
      });
    } else {
      setAppsState({ status: "failed", data: null });
    }
  }, []);

  const loadStorage = useCallback(async () => {
    const who = me.value?.id;
    if (!who) return;
    setStorageState(prev => (prev.status === "loaded" ? prev : { status: "loading", data: null }));
    const [binRes, draftsRes] = await Promise.all([
      api<{ usage: BinUsage; error?: string }>("/api/v1/me/bin?limit=1", { passive: true }),
      api<{ drafts: DraftSummary[]; error?: string }>("/api/v1/me/drafts", { passive: true }),
    ]);
    if (!mountedRef.current || me.value?.id !== who) return;
    if (binRes.status === 401 || draftsRes.status === 401) {
      await signOutIfSessionEnded(binRes.data?.error ?? draftsRes.data?.error);
      return;
    }
    if (binRes.ok && binRes.data && draftsRes.ok && draftsRes.data) {
      setStorageState({ status: "loaded", data: { usage: binRes.data.usage, drafts: draftsRes.data.drafts } });
    } else {
      setStorageState({ status: "failed", data: null });
    }
  }, []);

  const loadKeys = useCallback(async () => {
    const who = me.value?.id;
    if (!who) return;
    setKeysState(prev => (prev.status === "loaded" ? prev : { status: "loading", data: null }));
    const res = await api<{ tokens: KeyItem[]; error?: string }>("/api/v1/me/tokens", { passive: true });
    if (!mountedRef.current || me.value?.id !== who) return;
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (res.ok && res.data) {
      setKeysState({ status: "loaded", data: res.data.tokens });
    } else {
      setKeysState({ status: "failed", data: null });
    }
  }, []);

  useEffect(() => {
    void loadNotifications();
    void loadApps();
    void loadStorage();
    void loadKeys();
    void loadMeaningStatus(true);
  }, [loadNotifications, loadApps, loadStorage, loadKeys]);

  const toggleNotifications = async (next: boolean) => {
    if (notifBusy) return;
    const who = me.value?.id;
    setNotifBusy(true);
    setNotifError("");
    const res = await api<NotificationStatus & { request_failed?: boolean; error?: string }>("/api/v1/system/notifications", {
      method: "POST",
      body: { enabled: next },
    });
    if (!mountedRef.current || !who || me.value?.id !== who) return;
    setNotifBusy(false);
    if (!res.ok || !res.data) {
      setNotifError(said(res.data?.error));
      return;
    }
    setNotifState({ status: "loaded", data: res.data });
    if (next && (res.data.request_failed || res.data.permission === "not_asked")) {
      setNotifError(AGENT_WORDS.notifyRequestFailed);
      return;
    }
    if (res.data.enabled && res.data.permission === "denied") {
      announce(AGENT_WORDS.notifyDeniedHint);
    } else if (res.data.enabled && res.data.permission === "allowed") {
      announce(AGENT_WORDS.notifyTurnedOn);
    } else {
      announce(AGENT_WORDS.notifyTurnedOff);
    }
  };

  const stopAllowingApp = async (app: ListedApp) => {
    if (revokingAppId !== null) return;
    const who = me.value?.id;
    if (!who) return;
    setRevokingAppId(app.entry);
    setAppErr("");
    const res = await api<{ app?: string; error?: string }>(`/api/v1/me/apps/${encodeURIComponent(app.entry)}`, {
      method: "DELETE",
    });
    if (!mountedRef.current || me.value?.id !== who) return;
    setRevokingAppId(null);
    if (res.status === 401) {
      await signOutIfSessionEnded(res.data?.error);
      return;
    }
    if (!res.ok) {
      setAppErr(said(res.status === 0 ? "network.failed" : res.data?.error));
      return;
    }
    announce("Stopped allowing app.");
    const hadFocus = document.activeElement instanceof HTMLElement && document.activeElement.closest(`[data-app-entry="${CSS.escape(app.entry)}"]`) !== null;
    await loadApps();
    if (!mountedRef.current || me.value?.id !== who) return;
    if (hadFocus || document.activeElement === document.body) {
      setTimeout(() => {
        const nextBtn = document.querySelector<HTMLElement>('[data-ld-detail="apps"] button.danger');
        if (nextBtn) {
          nextBtn.focus({ preventScroll: true });
          return;
        }
        const heading =
          document.querySelector<HTMLElement>('[data-ld-detail="apps"] .ld-detail-title') ??
          document.querySelector<HTMLElement>(".main h1.top-bar-title");
        heading?.focus({ preventScroll: true });
      });
    }
  };

  const removeKey = async (id: string): Promise<string | null> => {
    const who = me.value?.id;
    if (!who) return null;
    const res = await api<{ ended?: number; error?: string }>(`/api/v1/me/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!mountedRef.current || me.value?.id !== who) return null;
    if (res.status === 401) {
      const ended = await signOutIfSessionEnded(res.data?.error);
      if (!mountedRef.current || me.value?.id !== who) return null;
      return ended ? null : said(res.data?.error);
    }
    if (!res.ok) {
      return said(res.status === 0 ? "network.failed" : res.data?.error);
    }
    setKeysState(prev =>
      prev.status === "loaded" && prev.data !== null ? { status: "loaded", data: prev.data.filter(k => k.id !== id) } : prev,
    );
    return null;
  };

  // Updates state line
  const upd = updateState.data;
  const updateLine =
    updateState.status === "loaded" && upd !== null
      ? isAdmin && upd.available
        ? `${upd.available.version} is ready`
        : isAdmin && upd.updates_off
          ? "Updates off"
          : isAdmin && upd.notice === "release.expired"
            ? "Could not check"
            : isAdmin && !upd.checked_at
              ? "Could not check"
              : isAdmin
                ? "Up to date"
                : upd.current
                  ? `avioos ${upd.current}`
                  : "avioos"
      : "";

  // Notifications state line (entry omitted completely when unsupported)
  const notif = notifState.data;
  const showNotifications = notifState.status === "loaded" && notif?.supported === true;

  // Replace `/settings/notifications` URL & title cleanly when notifications are unsupported on this system.
  useEffect(() => {
    if (selected !== "notifications" || notifState.status !== "loaded" || showNotifications) return;
    const fallbackEntry: SettingsEntryId | null = wide ? "updates" : null;
    settingsEntry.value = fallbackEntry;
    replacePath(fallbackEntry ? `/settings/${fallbackEntry}` : "/settings");
    syncDocumentTitle();
  }, [selected, notifState.status, showNotifications, wide]);
  const notifLine =
    notif?.enabled && notif.permission === "denied"
      ? "Blocked in System Settings"
      : notif?.enabled && notif.permission === "allowed"
        ? "On this Mac"
        : "Off";

  // Apps grouping & state line (deduplicate by entry ID, keeping first/newest mark)
  const allApps = appsState.data?.apps ?? [];
  const uniqueApps: ListedApp[] = [];
  const seenEntries = new Set<string>();
  for (const app of allApps) {
    if (seenEntries.has(app.entry)) continue;
    seenEntries.add(app.entry);
    uniqueApps.push(app);
  }
  const builtinApps = uniqueApps.filter(a => a.builtin);
  const outsideApps = uniqueApps.filter(a => !a.builtin);
  const appsLine =
    appsState.status === "loaded"
      ? uniqueApps.length === 0
        ? "No apps"
        : outsideApps.length === 0
          ? `${builtinApps.length} built in`
          : builtinApps.length === 0
            ? `${outsideApps.length} from outside`
            : `${builtinApps.length} built in, ${outsideApps.length} from outside`
      : "";

  // Storage state line
  const storage = storageState.data;
  const storageLine =
    storageState.status === "loaded" && storage !== null
      ? storage.usage.entries === 0
        ? "Bin is empty"
        : `Bin: ${storage.usage.entries} ${storage.usage.entries === 1 ? "item" : "items"}, ${formatBytes(storage.usage.bytes)}`
      : "";

  // Advanced state line
  const keys = keysState.data;
  const advancedLine =
    keysState.status === "loaded" && keys !== null
      ? keys.length === 0
        ? "No keys"
        : keys.length === 1
          ? "1 key for programs"
          : `${keys.length} keys for programs`
      : "";

  const entries: ListDetailEntry<SettingsEntryId>[] = [
    {
      id: "updates",
      icon: <UpdateIcon />,
      title: "Updates",
      scope: "For this avioos",
      stateLine: updateLine,
      loading: updateState.status === "loading",
      failed: updateState.status === "failed",
      onRetry: retrySystemUpdate,
      sentence: "Updates keep this avioos current with fixes and new features.",
      renderDetail: () =>
        updateState.status === "loading" ? (
          <Waiting />
        ) : (
          <div class="settings-version-card">
            {isAdmin && upd?.available ? (
              <>
                <p class="settings-version-line">{`avioos ${upd.available.version} is ready`}</p>
                <p class="ld-note">
                  {upd.current ? `You have ${upd.current}.` : "An update is ready."}
                  {upd.managed === "homebrew" ? " Run brew upgrade avioos, then avioos start." : ""}
                </p>
                {upd.available.changes.trim() !== "" ? <p class="settings-changes">{upd.available.changes}</p> : null}
                {upd.managed === "homebrew" || upd.can_update ? (
                  <>
                    <div class="ld-actions">
                      <Button kind={upd.managed === "homebrew" ? "plain" : "primary"} busy={updateSheet.loading} onClick={updateSheet.open}>
                        {upd.managed === "homebrew" ? "What’s new" : "Update"}
                      </Button>
                    </div>
                    {updateSheet.error !== null ? (
                      <div ref={updateSheet.bannerRef}>
                        <Banner tone="failure">{updateSheet.error}</Banner>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <p class="ld-note">This avioos is updated where it is hosted.</p>
                )}
                {upd.notice === "release.expired" ? <Banner tone="info">{FRESHNESS_NOTICE_TEXT}</Banner> : null}
                {upd.notice === "system.too_old" && upd.message ? <Banner tone="info">{upd.message}</Banner> : null}
              </>
            ) : (
              <>
                <p class="settings-version-line">{upd?.current ? `avioos ${upd.current}` : "avioos"}</p>
                {!isAdmin ? (
                  <p class="ld-note">Updates are installed by whoever looks after this avioos.</p>
                ) : (
                  <>
                    <p class="ld-note">
                      {upd?.updates_off
                        ? "Updates are turned off."
                        : upd?.checked_at
                          ? "Up to date."
                          : "Could not check for updates."}
                    </p>
                    {upd?.notice === "release.expired" ? <Banner tone="info">{FRESHNESS_NOTICE_TEXT}</Banner> : null}
                    {upd?.notice === "system.too_old" && upd.message ? <Banner tone="info">{upd.message}</Banner> : null}
                  </>
                )}
              </>
            )}
          </div>
        ),
    },
    {
      id: "meaning",
      icon: <MeaningIcon />,
      title: "Search by meaning",
      scope: "For this avioos",
      stateLine: meaningSnap.status === "loaded" ? meaningStateLine(meaningSnap.data, isAdmin) : "",
      loading: meaningSnap.status === "loading",
      failed: meaningSnap.status === "failed",
      onRetry: () => void loadMeaningStatus(true),
      sentence: "Search by meaning helps you find atoms that say the same thing in different words. Search by words always works without it.",
      renderDetail: () => <MeaningDetail isAdmin={isAdmin} />,
    },
    ...(showNotifications
      ? [
          {
            id: "notifications" as const,
            icon: <BellIcon />,
            title: "Notifications",
            stateLine: notifLine,
            sentence: "Notifications tell you on this Mac when an agent is waiting for your answer.",
            renderDetail: () => (
              <div class="settings-toggle-box">
                <Toggle
                  id="settings-notify-mac"
                  label={AGENT_WORDS.notifyOnThisMac}
                  description={
                    notif?.enabled && notif.permission === "denied"
                      ? AGENT_WORDS.notifyDeniedHint
                      : AGENT_WORDS.notifyOnThisMacDesc
                  }
                  checked={notif?.enabled === true && notif.permission !== "not_asked"}
                  busy={notifBusy}
                  error={notifError || undefined}
                  onChange={next => void toggleNotifications(next)}
                />
              </div>
            ),
          },
        ]
      : []),
    {
      id: "apps",
      icon: <AppIcon />,
      title: "Apps",
      stateLine: appsLine,
      loading: appsState.status === "loading",
      failed: appsState.status === "failed",
      onRetry: () => void loadApps(),
      sentence: "An app shows and edits one kind of atom. Built-in apps are part of avioos; an app from outside asks you before it reads.",
      renderDetail: () =>
        appsState.status === "loading" ? (
          <Waiting />
        ) : (
          <>
            {appErr ? <Banner tone="failure">{appErr}</Banner> : null}
            {builtinApps.length === 0 && outsideApps.length === 0 ? (
              <Empty>No apps.</Empty>
            ) : (
              <>
                {builtinApps.length > 0 ? (
                  <Section id="settings-apps-builtin" title="Built in">
                    <ul class="ld-card-list" aria-labelledby="settings-apps-builtin">
                      {builtinApps.map(app => {
                        const isChosen = chosenApp.value !== null && (chosenApp.value.id === app.entry || chosenApp.value.id === app.id);
                        return (
                          <li
                            class={isChosen ? "ld-card chosen" : "ld-card"}
                            key={app.entry}
                            data-app-entry={app.entry}
                            data-app-id={app.id}
                            tabIndex={-1}
                            aria-current={isChosen ? "true" : undefined}
                          >
                            <div class="settings-app-head">
                              <AppTile app={app} />
                              <div class="ld-card-text">
                                <span class="ld-card-title">
                                  <bdi dir="auto">{plainShown(asWords(app.name))}</bdi>
                                </span>
                                <span class="ld-card-detail">{`Opens ${opensWords(app.opens)}.`}</span>
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </Section>
                ) : null}

                {outsideApps.length > 0 ? (
                  <Section id="settings-apps-outside" title="From outside">
                    <ul class="ld-card-list" aria-labelledby="settings-apps-outside">
                      {outsideApps.map(app => {
                        const markIds = new Set(allApps.filter(a => a.entry === app.entry).map(a => a.id));
                        const consents = (appsState.data?.consents ?? []).filter(c => c.app === app.entry || markIds.has(c.app));
                        const hasChoice = (appsState.data?.chosen ?? []).some(c => c.app === app.entry || markIds.has(c.app));
                        const allowed = consents.length > 0 || hasChoice;
                        const grantedPerms = [...new Set([...consents.flatMap(c => c.grants), ...app.grants])];
                        const consentedPlaces = [...new Set(consents.map(c => c.place).filter((p): p is string => typeof p === "string" && p !== ""))];
                        const appDisplayName = plainShown(asWords(app.name));
                        const detailSentence = `Opens ${opensWords(app.opens)}. ${permissionsSentence(grantedPerms, "May read the atom you open.", consentedPlaces.length > 0 ? consentedPlaces : null)}`;
                        const isChosen = chosenApp.value !== null && (chosenApp.value.id === app.entry || chosenApp.value.id === app.id);
                        return (
                          <li
                            class={isChosen ? "ld-card chosen" : "ld-card"}
                            key={app.entry}
                            data-app-entry={app.entry}
                            data-app-id={app.id}
                            tabIndex={-1}
                            aria-current={isChosen ? "true" : undefined}
                          >
                            <div class="settings-app-head">
                              <AppTile app={app} />
                              <div class="ld-card-text">
                                <span class="ld-card-title">
                                  <bdi dir="auto">{appDisplayName}</bdi>
                                </span>
                                <span class="ld-card-detail">{detailSentence}</span>
                              </div>
                            </div>
                            {allowed ? (
                              <Button
                                kind="danger"
                                label={`Stop allowing ${appDisplayName}`}
                                busy={revokingAppId === app.entry}
                                onClick={() => void stopAllowingApp(app)}
                              >
                                Stop allowing
                              </Button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </Section>
                ) : null}
              </>
            )}
          </>
        ),
    },
    {
      id: "storage",
      icon: <StorageIcon />,
      title: "Storage",
      stateLine: storageLine,
      loading: storageState.status === "loading",
      failed: storageState.status === "failed",
      onRetry: () => void loadStorage(),
      sentence: "Deleted atoms stay in the Bin for 30 days, and unsaved edits stay as drafts until you save or discard them.",
      renderDetail: () =>
        storageState.status === "loading" || storage === null ? (
          <Waiting />
        ) : (
          <>
            <div class="ld-card">
              <div class="ld-card-text">
                <span class="ld-card-title">Bin</span>
                <span class="ld-card-detail">
                  {storage.usage.entries === 0
                    ? `Empty · Limit ${formatBytes(storage.usage.max_bytes)}`
                    : `${storage.usage.entries} ${storage.usage.entries === 1 ? "item" : "items"} · ${formatBytes(storage.usage.bytes)} of ${formatBytes(storage.usage.max_bytes)}`}
                </span>
              </div>
              <Button kind="plain" onClick={() => go({ place: "atoms", id: null, bin: true })}>
                Open Bin
              </Button>
            </div>

            <div class="ld-card">
              <div class="ld-card-text">
                <span class="ld-card-title">Unsaved drafts</span>
                <span class="ld-card-detail">
                  {storage.drafts.length === 0
                    ? "No unsaved drafts"
                    : storage.drafts.length === 1
                      ? "1 unsaved draft"
                      : `${storage.drafts.length} unsaved drafts`}
                </span>
              </div>
              {storage.drafts.length > 0 ? (
                <Button kind="plain" onClick={() => go({ place: "home" })}>
                  Carry on
                </Button>
              ) : null}
            </div>
          </>
        ),
    },
    {
      id: "advanced",
      icon: <KeyIcon />,
      title: "Advanced",
      stateLine: advancedLine,
      loading: keysState.status === "loading",
      failed: keysState.status === "failed",
      onRetry: () => void loadKeys(),
      sentence: "Keys let scripts and command-line programs reach your atoms without signing in from a browser.",
      renderDetail: () =>
        keysState.status === "loading" || keys === null ? (
          <Waiting />
        ) : keys.length === 0 ? (
          <Empty>{AGENT_WORDS.noProgramKeys}</Empty>
        ) : (
          <Section id="settings-program-keys" title={AGENT_WORDS.keysForProgramsTitle}>
            <ul class="ld-card-list" aria-labelledby="settings-program-keys">
              {keys.map(k => (
                <li class="ld-card" key={k.id}>
                  <div class="ld-card-text">
                    <span class="ld-card-title">
                      <bdi dir="auto">{plainShown(k.name)}</bdi>
                    </span>
                    <span class="ld-card-detail">
                      {`${permissionsSentence(k.permissions, "Has custom permissions.", k.atoms)} Works until ${formatDate(k.ends)}.`}
                    </span>
                  </div>
                  <Button kind="danger" label={`Remove key ${plainShown(k.name)}`} onClick={() => setRemovingKey(k)}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          </Section>
        ),
    },
  ];

  // If `/settings/notifications` was opened on a system without notifications, fall back cleanly to Updates once loaded.
  const waitingNotifications = selected === "notifications" && notifState.status === "loading";
  const effectiveSelected: SettingsEntryId | null =
    selected === "notifications" && notifState.status === "loaded" && !showNotifications ? (wide ? "updates" : null) : selected;
  const chosen = chosenApp.value;

  // SC7: Enter on an app in ⌘K opens Settings › Apps with that app focused and in view (also on repeat selection).
  useLayoutEffect(() => {
    if (chosen === null || effectiveSelected !== "apps" || appsState.status !== "loaded") return;
    const escaped = CSS.escape(chosen.id);
    const el =
      document.querySelector<HTMLElement>(`li[data-app-entry="${escaped}"]`) ??
      document.querySelector<HTMLElement>(`li[data-app-id="${escaped}"]`);
    if (el !== null) {
      el.scrollIntoView({ block: "nearest" });
      el.focus({ preventScroll: true });
    }
  }, [chosen?.id, chosen?.seq, effectiveSelected, appsState.status]);

  return (
    <>
      <ListDetail
        placeId="settings"
        placeTitle="Settings"
        entries={entries}
        selectedId={effectiveSelected}
        deferFocus={waitingNotifications || (effectiveSelected === "apps" && chosen !== null)}
        onSelect={(id, replace) =>
          replace
            ? replaceView({ place: "settings", entry: id }, {}, false)
            : go({ place: "settings", entry: id }, {}, !wide, wide ? null : "down")
        }
        onBackToList={() => up({ place: "settings", entry: null }, true)}
        phoneRootBack={{ label: "You", onClick: () => up({ place: "you", entry: null, agent: null }, true) }}
        topBanner={noticeVal ? <Banner tone={noticeVal.tone}>{noticeVal.text}</Banner> : null}
      />
      {removingKey ? (
        <RemoveKeySheet
          keyName={removingKey.name}
          onClose={() => setRemovingKey(null)}
          onConfirm={() => removeKey(removingKey.id)}
        />
      ) : null}
      {updateSheet.Sheet !== null && upd?.available ? (
        <updateSheet.Sheet
          available={upd.available}
          notice={upd.notice}
          managed={upd.managed}
          onClose={updateSheet.close}
        />
      ) : null}
    </>
  );
}
