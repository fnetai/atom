// ⌘K (SC6, SC7 in the-shell-screens.md): one dialog over any view that finds places, apps and
// atoms by their names. Arrow keys move through the list, Enter opens the chosen item, and Esc,
// Cancel or a click outside closes the box and returns focus where it was. Nothing typed or found
// is kept anywhere, also not in the browser.

import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { go } from "../address";
import { endFocusGone } from "../address-routes";
import { plainShown } from "../announce";
import { api } from "../api";
import { askBadge } from "../asks";
import { levels } from "../first-level";
import { focusedAtomOn, focusShown } from "../focus";
import { DIRECTORY, isFolder, kindLabelOf } from "../kinds";
import { focusViewTitle } from "../live";
import { MY_ATOMS, nameOf, userDirectoriesId } from "../names";
import { apps, chosenApp, closeFind, focusApp, me, stopAllOpen, takeBeforeFind, way, type App } from "../state";
import { ActivityIcon, AtomsIcon, Banner, Button, FolderIcon, HomeIcon, IconButton, SearchIcon, Section, SettingsIcon, SitesIcon, Waiting, WaitingIcon } from "../ui/components";
import { Row } from "../ui/row";
import { Empty } from "../ui/empty-view";
import { AgentIcon } from "../ui/agent-icon";
import { AppIcon, BinIcon, CloseIcon, VaultIcon } from "../ui/icons";
import { said } from "../words";
import { asWords } from "../wording";

interface SearchAtom {
  id: string;
  name: string;
  type: string;
  path: string[];
  names: string[];
  found: "name" | "text" | "near";
  matched: [number, number][];
  passage?: string;
}

interface FindItem {
  key: string;
  group: "places" | "actions" | "apps" | "atoms" | "inside" | "everywhere";
  title: ComponentChildren;
  detail?: ComponentChildren;
  below?: ComponentChildren;
  kind?: "folder" | "document";
  icon?: ComponentChildren;
  open: () => void;
}

const FOUND_WORDS: Record<SearchAtom["found"], string> = {
  name: "in the name",
  text: "in the text",
  near: "near",
};

/** SR9: marks a matched piece of text in search results using its own contrast-checked tokens (UX4). */
function Mark({ children }: { children: ComponentChildren }) {
  return <mark class="mark">{children}</mark>;
}

/**
 * SR9: cuts untrusted text at the server's UTF-16 ranges first, then applies MK13 control/BiDi
 * sign replacement to each piece, wraps matched pieces in `Mark`, and isolates the whole string
 * inside `<bdi dir="auto">`. Nothing of the text is ever markup.
 */
function Marked({ text, ranges }: { text: string; ranges: readonly [number, number][] }) {
  const valid = Array.isArray(ranges)
    ? ranges
        .filter((r): r is [number, number] => Array.isArray(r) && Number.isInteger(r[0]) && Number.isInteger(r[1]))
        .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    : [];
  const pieces: ComponentChildren[] = [];
  let at = 0;
  for (const [rawStart, rawEnd] of valid) {
    const start = Math.max(at, Math.min(text.length, rawStart));
    const end = Math.max(start, Math.min(text.length, rawEnd));
    if (end <= start) continue;
    if (start > at) pieces.push(plainShown(text.slice(at, start)));
    pieces.push(<Mark>{plainShown(text.slice(start, end))}</Mark>);
    at = end;
  }
  if (at < text.length) pieces.push(plainShown(text.slice(at)));
  return <bdi dir="auto">{pieces}</bdi>;
}

const LISTBOX_ID = "find-listbox";
const DEBOUNCE_MS = 120;

/** The id of an item's row: of the item and not of its place, so that `aria-activedescendant` changes when, and only when, another is chosen. */
const optionId = (item: FindItem): string => `find-opt-${item.key}`;

/** Case- and Turkish-i-aware local folding for instant matching of places and apps (SC9, SC7). */
function foldLocal(text: string): string {
  return text.normalize("NFC").replace(/[İIı]/g, "i").toLowerCase();
}

/** Display name of a search result atom via `nameOf` (UX9: never an id). */
function atomTitle(atom: SearchAtom): string {
  const parent_id = atom.path.length >= 2 ? atom.path[atom.path.length - 2]! : null;
  return nameOf({ id: atom.id, name: atom.name, type: atom.type, parent_id });
}

/** Ancestor names above `atom`, each MK13-sanitized and isolated in `<bdi dir="auto">` (SC7, UX9, MK13). */
function atomWay(atom: SearchAtom, userDirs: string | null): ComponentChildren | null {
  const parts: string[] = [];
  for (let i = 0; i < atom.path.length - 1; i++) {
    const id = atom.path[i]!;
    const raw = atom.names[i] ?? "";
    if (me.value?.directory === id) {
      parts.push(MY_ATOMS);
    } else if (i === 1 && userDirs !== null && atom.path[0] === userDirs) {
      parts.push(nameOf({ id, name: raw, type: DIRECTORY, parent_id: atom.path[0]! }, true));
    } else {
      parts.push(raw);
    }
  }
  if (parts.length === 0) return null;
  return parts.map((part, idx) => (
    <>
      {idx > 0 ? " › " : null}
      <bdi dir="auto">{plainShown(part)}</bdi>
    </>
  ));
}

export function Find() {
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(0);
  // LV6: freeze the apps list while ⌘K is open so live updates never shift items under the cursor.
  const [frozenApps, setFrozenApps] = useState<App[] | null>(() => apps.value);
  const [activeAgentCount, setActiveAgentCount] = useState<number>(0);
  const [canVault, setCanVault] = useState<boolean>(() => levels.value?.vault === true);
  const [foundAtoms, setFoundAtoms] = useState<SearchAtom[]>([]);
  // The words `foundAtoms` answers: until the answer to what is typed now comes, the atoms of the words before are still shown.
  const [foundFor, setFoundFor] = useState("");
  const [foundInside, setFoundInside] = useState<number | null>(null);
  const [insideMore, setInsideMore] = useState(false);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; retryable: boolean } | null>(null);
  // SC7: the key of the chosen item, never its place: an item that comes later moves places. `null`: none yet for these words, so the first.
  const [chosen, setChosen] = useState<string | null>(null);
  // How it was chosen: with the arrow keys; as the first; or as the first of the atoms still shown of the words before, until the answer to these comes.
  const how = useRef<"keys" | "first" | "older">("first");

  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const beforeRef = useRef<HTMLElement | null>(null);
  const navigatedRef = useRef(false);

  const dismiss = () => {
    closeFind();
  };

  // Focus the input synchronously on mount; restore focus after unmount clears `inert` on `.shell` (SC6).
  useLayoutEffect(() => {
    beforeRef.current = takeBeforeFind() ?? (document.activeElement as HTMLElement | null);
    inputRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const before = beforeRef.current;
      if (!navigatedRef.current) {
        setTimeout(() => {
          if (navigatedRef.current) return;
          if (before !== null && before.isConnected) before.focus();
          else focusViewTitle();
        });
      }
    };
  }, []);

  // Ensure apps are loaded if the user opened ⌘K before visiting Home.
  useEffect(() => {
    if (frozenApps !== null) return;
    const who = me.value?.id ?? null;
    let gone = false;
    void api<{ apps: App[] }>("/api/v1/apps").then(listed => {
      if (gone || me.value === null || me.value.id !== who) return;
      if (listed.ok && listed.data) {
        apps.value = listed.data.apps;
        setFrozenApps(listed.data.apps);
      }
    });
    return () => {
      gone = true;
    };
  }, []);

  // AG11, FL4: check passively for active agents ("Stop all agents") and admin Vault access ("Vault" in Places).
  useEffect(() => {
    const who = me.value?.id ?? null;
    if (!who) return;
    let gone = false;
    void api<{ agents: Array<{ stopped: unknown }> }>("/api/v1/me/agents", { passive: true }).then(res => {
      if (gone || me.value === null || me.value.id !== who) return;
      if (res.ok && res.data !== null) {
        setActiveAgentCount(res.data.agents.filter(a => a.stopped === null).length);
      }
    });
    if (levels.value === null) {
      void api("/api/v1/vault?limit=1", { passive: true }).then(res => {
        if (gone || me.value === null || me.value.id !== who) return;
        setCanVault(res.ok);
      });
    } else {
      setCanVault(levels.value.vault);
    }
    return () => {
      gone = true;
    };
  }, []);

  const trimmed = query.trim();
  const focusedFolder = focusShown.value ? focusedAtomOn(way.value) : null;
  const firstInId = focusedFolder?.id ?? null;
  const [foundFolderName, setFoundFolderName] = useState<string | null>(null);

  // SC7, SR11-SR13: search atoms via POST /api/v1/search after 120 ms rest, aborting any superseded request.
  useEffect(() => {
    if (trimmed === "") {
      setFoundAtoms([]);
      setFoundInside(null);
      setFoundFolderName(null);
      setInsideMore(false);
      setMore(false);
      setBusy(false);
      setError(null);
      return;
    }
    if (trimmed.length > 100 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      setFoundAtoms([]);
      setFoundInside(null);
      setFoundFolderName(null);
      setInsideMore(false);
      setMore(false);
      setBusy(false);
      setError({ text: said("input.invalid"), retryable: false });
      return;
    }
    let gone = false;
    let controller: AbortController | null = null;
    const who = me.value?.id ?? null;
    const searchFirstIn = firstInId;
    const searchFolderName = focusedFolder !== null ? plainShown(nameOf(focusedFolder)) : null;
    setBusy(true);
    setError(null);
    const delay = attempt > 0 ? 0 : DEBOUNCE_MS;
    const timer = setTimeout(() => {
      const activeController = new AbortController();
      controller = activeController;
      const body = searchFirstIn !== null ? { q: trimmed, first_in: searchFirstIn } : { q: trimmed };
      void api<{ atoms: SearchAtom[]; more: boolean; inside?: number; inside_more?: boolean }>("/api/v1/search", {
        method: "POST",
        body,
        signal: activeController.signal,
      }).then(async answer => {
        if (gone || activeController.signal.aborted || answer.aborted || me.value === null || me.value.id !== who) return;
        if (searchFirstIn !== null && answer.status === 404) {
          // SR11: the focused folder is gone or unreadable; end Focus calmly and retry once without `first_in`.
          endFocusGone();
          const retry = await api<{ atoms: SearchAtom[]; more: boolean }>("/api/v1/search", {
            method: "POST",
            body: { q: trimmed },
            signal: activeController.signal,
          });
          if (gone || activeController.signal.aborted || retry.aborted || me.value === null || me.value.id !== who) return;
          setBusy(false);
          setFoundFor(trimmed);
          setFoundInside(null);
          setFoundFolderName(null);
          setInsideMore(false);
          if (retry.ok && retry.data !== null) {
            setFoundAtoms(retry.data.atoms);
            setMore(retry.data.more);
            setError(null);
          } else {
            setFoundAtoms([]);
            setMore(false);
            setError({ text: said((retry.data as { error?: string } | null)?.error), retryable: retry.status === 0 || retry.status === 429 || retry.status >= 500 });
          }
          return;
        }
        setBusy(false);
        setFoundFor(trimmed);
        if (answer.ok && answer.data !== null) {
          setFoundAtoms(answer.data.atoms);
          setMore(answer.data.more);
          setFoundInside(searchFirstIn !== null ? (answer.data.inside ?? 0) : null);
          setFoundFolderName(searchFirstIn !== null ? searchFolderName : null);
          setInsideMore(searchFirstIn !== null && answer.data.inside_more === true);
          setError(null);
        } else {
          setFoundAtoms([]);
          setFoundInside(null);
          setFoundFolderName(null);
          setInsideMore(false);
          setMore(false);
          setError({ text: said((answer.data as { error?: string } | null)?.error), retryable: answer.status === 0 || answer.status === 429 || answer.status >= 500 });
        }
      });
    }, delay);
    return () => {
      gone = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [trimmed, attempt, firstInId]);

  const folded = foldLocal(trimmed);
  const myDir = me.value?.directory ?? null;
  const knownApps = frozenApps ?? [];
  const userDirs = foundAtoms.some(atom => atom.path.length > 1) ? userDirectoriesId() : null;

  // Build flat ordered list across Places, Apps, and Atoms directly in render so `nameOf` signals re-render when resolved.
  const items: FindItem[] = [];
  const { findDetail } = askBadge();
  const placeEntries: Array<{ key: string; title: string; detail?: string; icon: ComponentChildren; open: () => void }> = [
    {
      key: "place:home",
      title: "Home",
      icon: <HomeIcon />,
      open: () => {
        chosenApp.value = null;
        go({ place: "home" });
      },
    },
    { key: "place:waiting", title: "Waiting", detail: findDetail, icon: <WaitingIcon />, open: () => go({ place: "waiting", id: null }) },
    ...(myDir !== null ? [{ key: "place:mine", title: MY_ATOMS, icon: <FolderIcon plain />, open: () => go({ place: "atoms", id: myDir }) }] : []),
    { key: "place:atoms", title: "Atoms", icon: <AtomsIcon />, open: () => go({ place: "atoms", id: null }) },
    { key: "place:bin", title: "Bin", icon: <BinIcon large />, open: () => go({ place: "atoms", id: null, bin: true }) },
    { key: "place:sites", title: "Sites", icon: <SitesIcon />, open: () => go({ place: "sites", id: null }) },
    { key: "place:activity", title: "Activity", icon: <ActivityIcon />, open: () => go({ place: "activity", tab: "runs", id: null }) },
    ...(canVault ? [{ key: "place:vault", title: "Vault", detail: "Secrets for flows", icon: <VaultIcon plain />, open: () => go({ place: "vault", name: null }) }] : []),
    { key: "place:settings", title: "Settings", icon: <SettingsIcon />, open: () => go({ place: "settings", entry: null }) },
  ];
  for (const p of placeEntries) {
    if (folded === "" || foldLocal(p.title).includes(folded)) {
      items.push({ key: p.key, group: "places", title: p.title, detail: p.detail, icon: p.icon, open: p.open });
    }
  }
  if (activeAgentCount > 0) {
    const stopTitle = "Stop all agents";
    if (folded === "" || foldLocal(stopTitle).includes(folded)) {
      items.push({
        key: "action:stop-all-agents",
        group: "actions",
        title: stopTitle,
        detail: activeAgentCount === 1 ? "1 active agent" : `${activeAgentCount} active agents`,
        icon: <AgentIcon />,
        open: () => {
          stopAllOpen.value = true;
        },
      });
    }
  }
  for (const app of knownApps) {
    if (folded === "" || foldLocal(app.name).includes(folded)) {
      items.push({
        key: `app:${app.id}`,
        group: "apps",
        title: asWords(app.name),
        detail: app.scope,
        icon: app.icon ? <img class="find-app-icon" src={app.icon} alt="" /> : <AppIcon />,
        open: () => {
          focusApp(app.entry ?? app.id);
          go({ place: "settings", entry: "apps" }, {}, false);
        },
      });
    }
  }
  if (trimmed !== "") {
    const pushAtom = (atom: SearchAtom, group: "atoms" | "inside" | "everywhere") => {
      const folder = isFolder({ id: atom.id, name: atom.name, type: atom.type });
      const way = atomWay(atom, userDirs);
      const kindWord = kindLabelOf({ id: atom.id, name: atom.name, type: atom.type });
      const shownTitle = atomTitle(atom);
      const markTitle = (atom.found === "name" || atom.found === "near") && shownTitle === atom.name;
      const reason = FOUND_WORDS[atom.found] ?? FOUND_WORDS.name;
      items.push({
        key: `atom:${atom.id}`,
        group,
        title: markTitle ? <Marked text={shownTitle} ranges={atom.matched} /> : <bdi dir="auto">{plainShown(shownTitle)}</bdi>,
        detail: way ? (
          <>
            {kindWord}
            {" · "}
            {way}
          </>
        ) : (
          kindWord
        ),
        below: (
          <>
            <span class="visually-hidden">{` ${reason} `}</span>
            {atom.found === "text" && atom.passage ? (
              <span class="find-passage">
                <Marked text={atom.passage} ranges={atom.matched} />
              </span>
            ) : null}
          </>
        ),
        kind: folder ? "folder" : "document",
        open: () => go({ place: "atoms", id: atom.id }),
      });
    };
    if (foundInside !== null) {
      const split = Math.max(0, Math.min(foundAtoms.length, foundInside));
      for (const atom of foundAtoms.slice(0, split)) pushAtom(atom, "inside");
      for (const atom of foundAtoms.slice(split)) pushAtom(atom, "everywhere");
    } else {
      for (const atom of foundAtoms) pushAtom(atom, "atoms");
    }
  }

  // SC7: what is shown as chosen stays chosen while the list changes around it, also the first that nobody chose with a key: an
  // answer that comes late never takes Enter from it. Only a first atom of the words typed before gives way: to the first atom
  // of the answer to these, and to nothing else. Where the chosen item itself goes, the first is chosen.
  const isAtomGroup = (g: FindItem["group"]) => g === "atoms" || g === "inside" || g === "everywhere";
  const placeOf = (key: string | null) => Math.max(0, items.findIndex(item => item.key === key));
  const safeActive = items.length > 0 ? placeOf(chosen) : -1;
  useLayoutEffect(() => {
    const answered = how.current === "older" && foundFor === trimmed;
    if (chosen !== null && !answered && items.some(item => item.key === chosen)) return;
    const first = (answered ? items.find(item => isAtomGroup(item.group)) : undefined) ?? items[0];
    how.current = first !== undefined && isAtomGroup(first.group) && foundFor !== trimmed ? "older" : "first";
    if ((first?.key ?? null) !== chosen) setChosen(first?.key ?? null);
  });
  const activeId = safeActive >= 0 ? optionId(items[safeActive]!) : undefined;

  // Keep the chosen option in view: when another is chosen, and, where the arrow keys chose it, when others come or go before
  // it. A list scrolled by hand while the first is chosen is not scrolled back to it.
  const shown = useRef<string | undefined>(undefined);
  useEffect(() => {
    const another = shown.current !== activeId;
    shown.current = activeId;
    if (activeId === undefined || (!another && how.current !== "keys")) return;
    document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, safeActive]);

  /** SC7: other words choose the first again. */
  const chooseFirst = () => {
    how.current = "first";
    setChosen(null);
  };

  const choose = (item: FindItem) => {
    navigatedRef.current = true;
    closeFind();
    item.open();
  };

  const onInputKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      if (items.length === 0) return;
      event.preventDefault();
      how.current = "keys";
      setChosen(key => items[(placeOf(key) + 1) % items.length]!.key);
    } else if (event.key === "ArrowUp") {
      if (items.length === 0) return;
      event.preventDefault();
      how.current = "keys";
      setChosen(key => items[(placeOf(key) - 1 + items.length) % items.length]!.key);
    } else if (event.key === "Enter") {
      if (safeActive >= 0 && items[safeActive]) {
        event.preventDefault();
        choose(items[safeActive]!);
      }
    }
  };

  const groups: Array<{ id: FindItem["group"]; label: string; entries: Array<{ item: FindItem; index: number }>; insideMoreNote?: boolean }> = [];
  const groupDefs: ReadonlyArray<readonly [FindItem["group"], string]> =
    foundInside !== null
      ? [
          ["places", "Places"],
          ["actions", "Actions"],
          ["apps", "Apps"],
          ["inside", foundFolderName ?? (focusedFolder !== null ? plainShown(nameOf(focusedFolder)) : "This folder")],
          ["everywhere", "Everywhere"],
        ]
      : [
          ["places", "Places"],
          ["actions", "Actions"],
          ["apps", "Apps"],
          ["atoms", "Atoms"],
        ];
  for (const [id, label] of groupDefs) {
    const entries = items.map((item, index) => ({ item, index })).filter(({ item }) => item.group === id);
    if (entries.length > 0 || (id === "inside" && insideMore)) {
      groups.push({ id, label, entries, insideMoreNote: id === "inside" && insideMore });
    }
  }

  return (
    <div class="find-scrim" onClick={event => event.target === event.currentTarget && dismiss()}>
      <div class="find-box" role="dialog" aria-modal="true" aria-label="Search" ref={boxRef}>
        <div class="find-bar">
          <div class="find-field">
            <SearchIcon />
            <input
              ref={inputRef}
              class="find-input"
              type="search"
              role="combobox"
              list={undefined}
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls={LISTBOX_ID}
              aria-activedescendant={activeId}
              aria-label="Search places, apps and atoms"
              placeholder="Search avioos…"
              maxLength={100}
              autocomplete="off"
              autocorrect="off"
              autocapitalize="off"
              spellcheck={false}
              value={query}
              onInput={event => {
                const typed = (event.target as HTMLInputElement).value;
                setAttempt(0);
                if (typed.trim() !== trimmed) chooseFirst();
                setQuery(typed);
              }}
              onKeyDown={onInputKeyDown}
            />
            {query !== "" ? (
              <IconButton
                label="Clear search"
                onClick={() => {
                  setAttempt(0);
                  chooseFirst();
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                <CloseIcon />
              </IconButton>
            ) : null}
          </div>
          <Button kind="quiet" onClick={dismiss}>
            Cancel
          </Button>
        </div>
        {error ? (
          <Banner tone="failure" action={error.retryable ? { label: "Try again", onClick: () => setAttempt(n => n + 1) } : undefined}>
            {error.text}
          </Banner>
        ) : null}
        <div class="find-body">
          <div id={LISTBOX_ID} role="listbox" aria-label="Search results" class="find-results">
            {groups.map(group => (
              <Section key={group.id} id={`find-group-${group.id}`} title={group.label} options>
                {group.entries.length > 0 ? (
                  <ul class="list" role="presentation">
                    {group.entries.map(({ item, index }) => (
                      <Row
                        key={item.key}
                        id={optionId(item)}
                        option
                        title={item.title}
                        detail={item.detail}
                        below={item.below}
                        kind={item.kind}
                        icon={item.icon}
                        state={index === safeActive ? "focus" : undefined}
                        onClick={() => choose(item)}
                      />
                    ))}
                  </ul>
                ) : null}
                {group.insideMoreNote ? (
                  <p class="find-hint" role="status">
                    More matches may exist in this folder — type a longer name to narrow it down.
                  </p>
                ) : null}
              </Section>
            ))}
          </div>
          {busy ? <Waiting label="Searching" /> : null}
          {!busy && !error && trimmed !== "" && items.length === 0 && !insideMore ? (
            <Empty>
              Nothing matches “<bdi dir="auto">{plainShown(trimmed)}</bdi>”.
            </Empty>
          ) : null}
        </div>
        {!busy && trimmed === "" ? <p class="find-hint">Type a name to search your atoms.</p> : null}
        {!busy && more ? (
          <p class="find-hint" role="status">
            More matches exist — type a longer name to narrow it down.
          </p>
        ) : null}
      </div>
    </div>
  );
}
