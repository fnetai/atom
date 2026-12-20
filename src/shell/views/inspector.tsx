// The inspector: what an atom is, its fields, its source, and the apps it opens in (SH12). Its
// kind first, Folder or Document, when it changed in full (UX14) and, where Atoms is a stack,
// what is inside it (UX13); its fields in a person's words, the type last and quiet; the source
// asked for, and the other apps in a sheet (UX17); where it may be changed, Rename and Move to…
// after its Open buttons and Delete after its source (MK8).

import type { ComponentType } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { isFolder } from "../kinds";
import { focusViewTitle, onLiveNotice, scheduleRefresh, useListFocus } from "../live";
import { nameOf } from "../names";
import { openIn } from "../opening";
import { changeable } from "../changing";
import { way, type App, type AtomSeen } from "../state";
import { Banner, Button, Chevron, List, Row } from "../ui/components";
import { ensureCss } from "../ui/css";
import { Sheet } from "../ui/sheet";
import { saidDate } from "../when";
import { saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { useActions } from "./changes";
import vaultCss from "./vault.css" with { type: "file" };

/** UX13: where Atoms is a stack, what is inside a document, in words ("3 items"), and the way to its list. */
export interface Inside {
  said: string;
  open: () => void;
}

/** VT11: lazily loaded Flow runs & secrets panel for registry version atoms (`registry/@scope/entry/<version>`). */
let cachedVersionRuns: ComponentType<{ scope: string; entry: string; version: AtomSeen }> | null = null;
function LazyVersionRuns(props: { scope: string; entry: string; version: AtomSeen }) {
  const [Comp, setComp] = useState<ComponentType<{ scope: string; entry: string; version: AtomSeen }> | null>(() => cachedVersionRuns);
  useEffect(() => {
    if (cachedVersionRuns !== null) {
      if (Comp === null) setComp(() => cachedVersionRuns);
      return;
    }
    let gone = false;
    void Promise.all([import("./version-runs"), ensureCss(vaultCss)]).then(
      ([m]) => {
        cachedVersionRuns = m.VersionRuns;
        if (!gone) setComp(() => cachedVersionRuns);
      },
      () => {},
    );
    return () => {
      gone = true;
    };
  }, []);
  return Comp !== null ? <Comp {...props} /> : null;
}

/** Extracts `(scope, entry)` when `atom` is a registry version atom under `System → registry`. */
function registryVersionOf(atom: AtomSeen, path: readonly AtomSeen[]): { scope: string; entry: string } | null {
  if (path.length !== 4 || path[0]?.urn !== "registry" || path[3]?.id !== atom.id) return null;
  if (atom.type !== "registry.version" && !atom.type.endsWith(".version")) return null;
  const scope = path[1]?.name;
  const entry = path[2]?.name;
  return scope && entry ? { scope, entry } : null;
}

/**
 * `stacked`: where Atoms is a stack, the top bar names the atom; the heading is drawn only where
 * the top bar cuts the name, and is kept for readers of the screen either way (UX13).
 */
export function Inspector({ atom, inside, stacked }: { atom: AtomSeen; inside?: Inside; stacked?: boolean }) {
  // UX17: the source is closed for each atom shown (keyed synchronously by atom.id so no post-paint effect can stomp a fast click).
  const [sourceFor, setSourceFor] = useState<string | null>(null);
  const source = sourceFor === atom.id;
  const showSource = (open: boolean) => setSourceFor(open ? atom.id : null);
  const [apps, setApps] = useState<App[]>([]);
  const [choosing, choose] = useState(false);
  const [failure, setFailure] = useState("");
  const [cut, setCut] = useState(true);
  const article = useRef<HTMLElement>(null);
  useEffect(() => {
    let gone = false;
    void api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`).then(found => {
      if (!gone) setApps(found.ok ? found.data!.apps : []);
    });
    // LV6, LV7: refresh apps available for this atom passively on `apps` or `reset` notices.
    const unsub = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !ev.apps && !(ev.atoms?.includes(atom.id) ?? false)) return;
      scheduleRefresh(`inspector-apps:${atom.id}`, async () => {
        if (gone) return;
        const found = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`, { passive: true });
        if (gone || !found.ok || !found.data) return;
        setApps(prev => (JSON.stringify(prev) === JSON.stringify(found.data!.apps) ? prev : found.data!.apps));
      });
    });
    return () => {
      gone = true;
      unsub();
    };
  }, [atom.id]);
  // Close the "Open with" sheet if no other apps remain after a live update.
  useEffect(() => {
    if (choosing && apps.length <= 1) choose(false);
  }, [choosing, apps.length]);
  // MK1, MK2, MK8: what may be done to it, from its way.
  const path = way.value.at(-1)?.id === atom.id ? way.value : [atom];
  const actions = useActions(atom, path, changeable(path));
  const regVersion = registryVersionOf(atom, path);
  // UX13: whether the top bar cuts the atom's name (re-measured on live rename too).
  const displayName = nameOf(atom);
  useLayoutEffect(() => {
    if (!stacked) return;
    const title = document.querySelector<HTMLElement>(".main .top-bar-title");
    const measure = () => setCut(title === null || title.scrollWidth > title.clientWidth + 0.5);
    measure();
    if (title === null) return;
    const watching = new ResizeObserver(measure);
    watching.observe(title);
    return () => watching.disconnect();
  }, [stacked, atom.id, displayName]);
  // UX14: a value that does not fit beside its name goes under it.
  useLayoutEffect(() => {
    const all = article.current;
    if (all === null) return;
    // Written, then read, then written: one layout however many fields an atom holds.
    const place = () => {
      const rows = [...all.querySelectorAll<HTMLElement>(".field-row")];
      for (const row of rows) row.classList.remove("under");
      const under = rows.map(row => {
        const name = row.querySelector("dt");
        const value = row.querySelector("dd");
        return name !== null && value !== null && value.offsetTop > name.offsetTop + 0.5;
      });
      rows.forEach((row, i) => under[i] && row.classList.add("under"));
    };
    place();
    const watching = new ResizeObserver(place);
    watching.observe(all);
    return () => watching.disconnect();
  });
  const open = async (app: App) => setFailure((await openIn(app, atom)) ?? "");
  const [first, ...others] = apps;
  // LV6: recover focus if a focused Inspector control (Inside, Open in, Open with) disappears live.
  const controlIds = [
    ...(inside ? ["inspector:inside"] : []),
    ...(first ? ["inspector:open"] : []),
    ...(others.length > 0 ? ["inspector:others"] : []),
  ];
  useListFocus(article, controlIds, focusViewTitle);
  const fields = Object.entries(atom.doc ?? {}).filter(([key]) => key !== "name" && key !== "type");
  // LV6: keep source string stable when `doc` did not change so text selection stays undisturbed.
  const sourceText = useMemo(() => (atom.doc !== undefined ? JSON.stringify(atom.doc, null, 2) : ""), [atom.doc]);
  // Two apps of one name are told apart by their scope and version.
  const shared = (app: App) => apps.filter(other => other.name === app.name).length > 1;
  const head = (
    <header class="inspector-head">
      <h2 class="inspector-name">{nameOf(atom)}</h2>
    </header>
  );
  const about = (
    <dl class="fields about">
      <div class="field-row">
        <dt>Kind</dt>
        <dd>{isFolder(atom) ? "Folder" : "Document"}</dd>
      </div>
      {atom.updated_at && !isFolder(atom) ? (
        <div class="field-row">
          <dt>Changed</dt>
          <dd>{saidWhenFully(atom.updated_at)}</dd>
        </div>
      ) : null}
      {inside ? (
        <div class="field-row inside">
          <dt>
            <button type="button" class="inside-open" data-live-id="inspector:inside" onClick={inside.open} aria-describedby="inside-said">
              Inside
            </button>
          </dt>
          <dd id="inside-said">
            <span>{inside.said}</span>
            <Chevron />
          </dd>
        </div>
      ) : null}
    </dl>
  );
  const openShown = first ? (
    <div class="inspector-open">
      <Button liveId="inspector:open" onClick={() => void open(first)}>{`Open in ${asWords(first.name)}`}</Button>
      {others.length > 0 ? (
        <Button liveId="inspector:others" kind="plain" onClick={() => choose(true)}>
          Open with…
        </Button>
      ) : null}
    </div>
  ) : null;
  return (
    <article class="inspector" ref={article}>
      {/* Kept for readers of the screen, it takes no room where it is not drawn. */}
      {stacked && !cut ? <h2 class="inspector-name visually-hidden">{nameOf(atom)}</h2> : null}
      {/* UX20: beside the columns, the inspector's name and its Open in stay at the top of its pane as its fields scroll. */}
      {stacked ? (
        <>
          {cut ? head : null}
          {about}
          {openShown}
        </>
      ) : (
        <>
          <div class="inspector-top">
            {head}
            {openShown}
          </div>
          {about}
        </>
      )}
      {failure ? <Banner tone="failure">{failure}</Banner> : null}
      {actions.group}
      {regVersion !== null ? <LazyVersionRuns scope={regVersion.scope} entry={regVersion.entry} version={atom} /> : null}
      <dl class="fields">
        {fields.map(([key, value]) => (
          <div key={key} class="field-row">
            <dt>{asWords(key)}</dt>
            <dd class={typeof value === "object" && value !== null && !plainList(value) ? "inspector-quiet" : undefined}>{shownValue(value)}</dd>
          </div>
        ))}
        {/* UX10: the type, a program's word, last and quiet: the kind above says it in a person's. */}
        <div class="field-row">
          <dt>Type</dt>
          <dd class="inspector-quiet">{atom.type}</dd>
        </div>
      </dl>
      {/* UX17: the source, asked for; an atom listed and not got (W7) has no document, and no source. */}
      {atom.doc !== undefined ? (
        <div class="source-part">
          <Button kind="quiet" expanded={source} onClick={() => showSource(!source)}>
            {source ? "Hide source" : "Show source"}
          </Button>
          {source ? <pre class="source">{sourceText}</pre> : null}
        </div>
      ) : null}
      {actions.danger}
      {actions.sheets}
      {choosing ? (
        <Sheet title="Open with" shown cancel="Cancel" onClose={() => choose(false)}>
          <List label="Open with" inset>
            {others.map(app => (
              <Row
                key={app.id}
                title={asWords(app.name)}
                detail={shared(app) ? `${app.scope} ${app.version}` : undefined}
                onClick={() => {
                  choose(false);
                  void open(app);
                }}
              />
            ))}
          </List>
        </Sheet>
      ) : null}
    </article>
  );
}

/** A list of plain values, shown as they are, one after another. */
const plainList = (value: unknown): value is (string | number | boolean | null)[] => Array.isArray(value) && value.every(each => each === null || typeof each !== "object");

/** A date, and a date and time, as ISO 8601 writes them. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** One plain value as a person reads it (UX17): Yes and No, a date or a time as UX14 says one, other text as it is. */
function plain(value: string | number | boolean | null): string {
  if (value === null) return "—";
  if (value === true) return "Yes";
  if (value === false) return "No";
  if (typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(value))) return saidDate(value);
  if (typeof value === "string" && TIME.test(value) && !Number.isNaN(Date.parse(value))) return saidWhenFully(value);
  return String(value);
}

/** A field's value as a person reads it: a list of plain values joined, what holds more said by its size (its source says it whole). */
function shownValue(value: unknown): string {
  if (plainList(value)) return value.map(plain).join(", ");
  if (Array.isArray(value)) return value.length === 1 ? "1 item" : `${value.length} items`;
  if (value !== null && typeof value === "object") {
    const size = Object.keys(value).length;
    return size === 1 ? "1 field" : `${size} fields`;
  }
  return plain(value as string | number | boolean | null);
}
